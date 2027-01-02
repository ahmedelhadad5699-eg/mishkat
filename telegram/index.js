// مشكاة - بوت تيليجرام للفريق (Cloudflare Worker)
// البوت بيستقبل الرسايل من تيليجرام، وبينادي الأعضاء على الريلاي الموجود،
// وكل رد بيتكتب باسم العضو اللي فعلاً ردّ. مفيش مفاتيح موديلات هنا.

export const RELAY_URL = 'https://agents-team-relay.alaqadelrateb-eg.workers.dev';
const CALL_TIMEOUT_MS = 25000;
const MAX_CALLS = 6; // أقصى عدد ردود موديلات لكل رسالة من المستخدم
const MAX_ROUNDS = 3; // أقصى عدد جولات (كل دور متحدّث = جولة في وضع التحويل)
const CONTEXT_SIZE = 12; // آخر ١٢ رسالة في سياق الجروب
const ENTRY_CLIP = 600; // أقصى طول للرسالة داخل السياق
const MAX_INPUT = 2000; // أقصى طول لرسالة المستخدم
const MAX_REPLY = 12000; // أقصى طول لرد العضو قبل التقسيم
const TG_LIMIT = 3900; // حد تيليجرام 4096، بنسيب مساحة للبادئة
const MAX_CHUNKS = 4; // أقصى عدد رسايل لرد واحد
const RUN_TTL = 3600; // ثانية

const DEFAULT_LEAD = 'groq-qwen';

// الأعضاء اللي بيردوا فعلاً على الريلاي (من MEMBERS في index.html على فرع members-talk).
// الترتيب ده هو ترتيب وضع "all".
export const MEMBERS = [
  { id: 'groq-qwen', emoji: '🟢', name: 'Qwen Groq', note: 'ترجمة وكود بسرعة فائقة' },
  { id: 'groq', emoji: '🟠', name: 'Groq', note: 'رد سريع وكتابة' },
  { id: 'groq-allam', emoji: '🟡', name: 'ALLaM', note: 'الكتابة بالعربي' },
  { id: 'nv-nano', emoji: '🔵', name: 'Nemotron Nano', note: 'مراجعة سريعة' },
  { id: 'nv-laguna', emoji: '🟣', name: 'Laguna', note: 'كود' },
  { id: 'holo', emoji: '🔴', name: 'Holo', note: 'تنفيذ مهام متسلسلة' },
  { id: 'or-ultra', emoji: '⚪', name: 'or-ultra', note: 'تحليل عام' },
  { id: 'nv-ultra', emoji: '🟤', name: 'Nemotron Ultra', note: 'تحليل عميق' },
  { id: 'nv-qwen', emoji: '🔷', name: 'Qwen', note: 'ترجمة' },
  { id: 'nv-super-vl', emoji: '🔶', name: 'Nemotron Super VL', note: 'صور وتحليل' },
];

// وكلاء حقيقيين: بالاسم بس، مش بيتنادوا تلقائي.
export const REAL_AGENTS = ['إنستنكت', 'موسى', 'هايڤ'];

const MEMBER_BY_ID = Object.fromEntries(MEMBERS.map((m) => [m.id, m]));
const MEMBER_IDS = MEMBERS.map((m) => m.id);
const ALL_ORDER = MEMBERS.map((m) => m.id);

const SYSTEM_TAG = '🤖 مشكاة';

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') {
      return new Response('ok', { status: 200 });
    }
    if (!env.TELEGRAM_TOKEN || !env.WEBHOOK_SECRET || !env.ROOM_KV) {
      return new Response('not configured', { status: 500 });
    }
    const got = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!timingSafeEqual(got, env.WEBHOOK_SECRET)) {
      return new Response('unauthorized', { status: 401 });
    }
    let update;
    try {
      update = await request.json();
    } catch {
      return new Response('bad request', { status: 400 });
    }
    // نرد على تيليجرام فورًا، والشغل الطويل يكمل في الخلفية.
    ctx.waitUntil(
      handleUpdate(update, env).catch(() => {
        // مش بنطبع الخطأ نفسه: ممكن يحمل عنوان فيه التوكن.
        console.log('update processing failed');
      })
    );
    return new Response('ok', { status: 200 });
  },
};

// ---------- helpers ----------

export function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function clean(s) {
  return String(s || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
}

function clip(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

export function splitText(s, max) {
  const out = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    // ما نقطعش زوج surrogate (إيموجي)
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length) out.push(rest);
  return out;
}

export function findHandoff(text, current) {
  const re = /@([a-z0-9][a-z0-9-]*)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const h = m[1].toLowerCase();
    if (h !== current && MEMBER_BY_ID[h]) return h; // مش بيحيل لنفسه ولا لنفس العضو مرتين ورا بعض
  }
  return null;
}

export function reasonFor(code, status) {
  const c = String(code || '');
  if (c === 'timeout' || status === 504) return 'السيرفر اتأخر ومردّش في الوقت';
  if (status === 429 || /rate|limit|quota/i.test(c)) return 'وصل لحد الاستخدام المؤقت، جرّب بعد شوية';
  if (/unknown_provider|bad_model|model/i.test(c)) return 'الموديل ده مش متاح دلوقتي';
  if (/key/i.test(c)) return 'الموديل ده محتاج مفتاح مش متوصّل';
  return 'حصل خطأ مؤقت، جرّب تاني بعد شوية';
}

export function systemFor(m) {
  return (
    `انت "${m.id}" عضو في فريق مشكاة على تيليجرام. ردّ بالعربي المصري البسيط وباختصار، ومن غير مقدمات. ` +
    `الرسائل الجاية فيها سجل الغرفة؛ ردّ على آخر رسالة بس. ` +
    `لو عايز تحيل الكلام لعضو تاني اكتب اسمه بالشكل @اسمه في آخر ردك، واختار من: ${MEMBER_IDS.join(', ')}. ` +
    `متقولش إنك موديل أو شركة تانية، ومتتكلمش باسم عضو تاني.`
  );
}

const runKey = (chatId) => `run:${chatId}`;
const ctxKey = (chatId) => `ctx:${chatId}`;

async function loadCtx(env, chatId) {
  const raw = await env.ROOM_KV.get(ctxKey(chatId));
  if (!raw) return [];
  try {
    const a = JSON.parse(raw);
    return Array.isArray(a) ? a.slice(-CONTEXT_SIZE) : [];
  } catch {
    return [];
  }
}

async function saveCtx(env, chatId, entries) {
  await env.ROOM_KV.put(ctxKey(chatId), JSON.stringify(entries.slice(-CONTEXT_SIZE)));
}

function pushEntry(entries, who, text) {
  entries.push({ who, text: clip(text, ENTRY_CLIP) });
  while (entries.length > CONTEXT_SIZE) entries.shift();
}

async function stillRunning(env, chatId, runId) {
  return (await env.ROOM_KV.get(runKey(chatId))) === runId;
}

// ---------- Telegram ----------

async function tgSend(env, chatId, text) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  if (!r.ok) console.log('sendMessage failed: ' + r.status);
}

// نص عادي بس (من غير parse_mode)، والرد الطويل بيتقسم، وكل جزء باسم العضو
async function sendLabelled(env, chatId, label, text) {
  const prefix = label + ': ';
  const body = clean(text) || '(رد فاضي)';
  const parts = splitText(body, TG_LIMIT - prefix.length - 12);
  const shown = parts.slice(0, MAX_CHUNKS);
  for (let i = 0; i < shown.length; i++) {
    const tag = shown.length > 1 ? `(${i + 1}/${shown.length}) ` : '';
    let out = prefix + tag + shown[i];
    if (i === shown.length - 1 && parts.length > MAX_CHUNKS) out += '…';
    await tgSend(env, chatId, out);
  }
}

const say = (env, chatId, text) => sendLabelled(env, chatId, SYSTEM_TAG, text);

// ---------- relay ----------

export async function callRelay(env, provider, messages, system) {
  const base = env.RELAY_URL || RELAY_URL;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
  try {
    const r = await fetch(base + '/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider, messages, system }),
      signal: ctrl.signal,
    });
    let data = null;
    try {
      data = await r.json();
    } catch {
      data = null;
    }
    if (data && typeof data.text === 'string' && data.text.trim()) {
      return { ok: true, text: data.text };
    }
    if (data && data.error) {
      return { ok: false, reason: reasonFor(data.error.code, r.status) };
    }
    if (r.ok) return { ok: false, reason: 'الرد جه فاضي' };
    return { ok: false, reason: reasonFor('', r.status) };
  } catch (e) {
    if (e && e.name === 'AbortError') return { ok: false, reason: reasonFor('timeout', 504) };
    return { ok: false, reason: 'ما وصلناش للسيرفر دلوقتي' };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- routing ----------

async function handleUpdate(update, env) {
  const msg = update && update.message;
  if (!msg || typeof msg.text !== 'string' || !msg.chat) return;
  if (msg.from && msg.from.is_bot) return; // نتجاهل البوتات

  const chatId = String(msg.chat.id);
  const allowed = String(env.ALLOWED_CHATS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (allowed.length) {
    if (!allowed.includes(chatId)) {
      console.log('ignored chat not in ALLOWED_CHATS: ' + chatId);
      return;
    }
  } else {
    // مفيش جروبات مسموحة: بنرد في الخاص بس بتنبيه، ومش بنشغل أي موديل
    if (msg.chat.type === 'private') {
      await say(env, chatId, 'البوت ده شغال في جروب الفريق بس. ضيفه للجروب وحط رقم الجروب في ALLOWED_CHATS.');
    } else {
      console.log('group not in ALLOWED_CHATS: ' + chatId);
    }
    return;
  }

  const text = clean(msg.text).slice(0, MAX_INPUT);
  if (!text) return;
  const sender = clip(clean((msg.from && msg.from.first_name) || 'عضو').replace(/\s+/g, ' '), 30);
  await route(env, chatId, text, sender);
}

export async function route(env, chatId, text, sender) {
  const cmd = text.match(/^\/([a-z_]+)(?:@[a-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (cmd) {
    const name = cmd[1].toLowerCase();
    const rest = (cmd[2] || '').trim();
    if (name === 'stop') {
      await env.ROOM_KV.delete(runKey(chatId));
      return say(env, chatId, 'اتوقف أي رد شغال. ابعت رسالة جديدة لما تحب.');
    }
    if (name === 'members') return say(env, chatId, membersText());
    if (name === 'start' || name === 'help') return say(env, chatId, helpText());
    if (name === 'all') {
      if (!rest) return say(env, chatId, 'اكتب الطلب بعد /all');
      return runChain(env, chatId, { mode: 'all', text: rest, sender });
    }
    return say(env, chatId, 'الأوامر: /members و/all و/stop و/help');
  }

  const lead = text.match(/^@([a-z0-9][a-z0-9-]*)(?=\s|$)/i);
  if (lead) {
    const h = lead[1].toLowerCase();
    const rest = text.slice(lead[0].length).trim();
    if (h === 'all') {
      if (!rest) return say(env, chatId, 'اكتب الطلب بعد @all');
      return runChain(env, chatId, { mode: 'all', text: rest, sender });
    }
    if (MEMBER_BY_ID[h]) {
      if (!rest) return say(env, chatId, `اكتب سؤالك بعد @${h}`);
      return runChain(env, chatId, { mode: 'handoff', start: h, text: rest, sender });
    }
  }

  const real = REAL_AGENTS.find((n) => text.includes('@' + n));
  if (real) {
    return say(env, chatId, `${real} وكيل حقيقي ومش بيرد تلقائي هنا. الطلب ده محتاج يتبعت من القناة الحقيقية.`);
  }

  return runChain(env, chatId, { mode: 'handoff', start: DEFAULT_LEAD, text, sender });
}

function membersText() {
  const lines = MEMBERS.map((m) => `${m.emoji} ${m.id} — ${m.note}`);
  return (
    'الأعضاء اللي بيردوا هنا:\n' +
    lines.join('\n') +
    '\n\nوكلاء حقيقيين بالاسم بس (مش بيردوا تلقائي): إنستنكت، موسى، هايڤ'
  );
}

function helpText() {
  return (
    'الأوامر:\n' +
    '/members — الأعضاء\n' +
    '@الاسم سؤالك — تسأل عضو بعينه (مثلاً @holo)\n' +
    '/all سؤالك — الأعضاء يردوا بالترتيب\n' +
    '/stop — يوقف الرد اللي شغال\n' +
    'رسالة عادية — يرد عضو، ويحيل لعضو تاني لو احتاج\n' +
    `الحد: ${MAX_CALLS} ردود و${MAX_ROUNDS} جولات لكل رسالة.`
  );
}

// ---------- the chain ----------

export async function runChain(env, chatId, { mode, start, text, sender }) {
  const runId = crypto.randomUUID();
  await env.ROOM_KV.put(runKey(chatId), runId, { expirationTtl: RUN_TTL });

  const entries = await loadCtx(env, chatId);
  pushEntry(entries, sender, text);

  let calls = 0;
  try {
    if (mode === 'all') {
      for (const id of ALL_ORDER) {
        if (calls >= MAX_CALLS) break;
        if (!(await stillRunning(env, chatId, runId))) break;
        calls++;
        await speak(env, chatId, runId, id, entries); // كل عضو باسمه، الفشل مش بيتحوّل لعضو تاني
      }
    } else {
      let cur = start;
      let rounds = 0;
      while (cur && calls < MAX_CALLS && rounds < MAX_ROUNDS) {
        if (!(await stillRunning(env, chatId, runId))) break;
        rounds++;
        calls++;
        const res = await speak(env, chatId, runId, cur, entries);
        if (!res.posted || !res.ok) break;
        cur = findHandoff(res.text, cur);
      }
    }
  } finally {
    await saveCtx(env, chatId, entries);
  }
}

async function speak(env, chatId, runId, id, entries) {
  const m = MEMBER_BY_ID[id];
  const label = `${m.emoji} ${m.id}`;
  const transcript = entries.map((e) => `${e.who}: ${e.text}`).join('\n');
  const messages = [
    { role: 'user', content: transcript + `\n\nردّ دلوقتي بصفتك ${m.id} على آخر رسالة، باختصار.` },
  ];
  const r = await callRelay(env, m.id, messages, systemFor(m));

  if (!(await stillRunning(env, chatId, runId))) return { posted: false, ok: false };

  if (r.ok) {
    const text = clean(r.text).slice(0, MAX_REPLY);
    pushEntry(entries, label, text);
    await sendLabelled(env, chatId, label, text);
    return { posted: true, ok: true, text };
  }
  // الفشل بيتقال بصراحة باسم العضو اللي فشل، من غير تفاصيل خام ومن غير بديل
  const note = `تعذّر الرد: ${r.reason}`;
  pushEntry(entries, label, note);
  await sendLabelled(env, chatId, label, note);
  return { posted: true, ok: false };
}
