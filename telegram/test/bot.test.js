// اختبارات بوت مشكاة: fetch و KV وهميين، من غير أي اتصال حقيقي.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { splitText, findHandoff, timingSafeEqual, RELAY_URL } from '../index.js';

const TOKEN = 'TEST-TOKEN-123456:ABCDEF-not-real';
const SECRET = 'test-webhook-secret-value';
const CHAT = '-1001234';

function fakeKV() {
  const m = new Map();
  return {
    _m: m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, String(v)); },
    async delete(k) { m.delete(k); },
  };
}

// يسجّل كل نداء للريلاي وتيليجرام، والرد على الريلاي بيجي من script
function installFetch(relayScript) {
  const calls = { relay: [], tg: [] };
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith(RELAY_URL)) {
      const body = JSON.parse(opts.body);
      calls.relay.push(body);
      const out = await relayScript(body, calls);
      return new Response(JSON.stringify(out.body), {
        status: out.status || 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (u.startsWith('https://api.telegram.org/')) {
      calls.tg.push({ url: u, body: JSON.parse(opts.body) });
      return new Response('{"ok":true}', { status: 200 });
    }
    throw new Error('unexpected fetch target');
  };
  return calls;
}

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

function env(extra = {}) {
  return {
    TELEGRAM_TOKEN: TOKEN,
    WEBHOOK_SECRET: SECRET,
    ALLOWED_CHATS: CHAT,
    ROOM_KV: fakeKV(),
    ...extra,
  };
}

function update(text, { chatId = CHAT, type = 'supergroup', isBot = false, name = 'أحمد' } = {}) {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      text,
      chat: { id: Number(chatId), type },
      from: { id: 99, is_bot: isBot, first_name: name },
    },
  };
}

// يبعت webhook ويستنى كل الشغل الخلفي
async function send(e, upd, secret = SECRET) {
  const pending = [];
  const headers = { 'content-type': 'application/json' };
  if (secret !== null) headers['X-Telegram-Bot-Api-Secret-Token'] = secret;
  const req = new Request('https://worker.example/webhook', {
    method: 'POST',
    headers,
    body: JSON.stringify(upd),
  });
  const res = await worker.fetch(req, e, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return res;
}

const textsOf = (calls) => calls.tg.map((c) => c.body.text);

test('secret check: wrong or missing header is refused, nothing is called', async () => {
  const calls = installFetch(() => ({ body: { text: 'x' } }));
  const e = env();
  assert.equal((await send(e, update('مرحبا'), 'wrong')).status, 401);
  assert.equal((await send(e, update('مرحبا'), null)).status, 401);
  assert.equal(calls.relay.length, 0);
  assert.equal(calls.tg.length, 0);
});

test('secret check: correct header is accepted', async () => {
  installFetch(() => ({ body: { text: 'تمام' } }));
  const res = await send(env(), update('مرحبا'));
  assert.equal(res.status, 200);
});

test('timingSafeEqual basics', () => {
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
  assert.equal(timingSafeEqual('abc', 'ab'), false);
  assert.equal(timingSafeEqual('', ''), true);
});

test('ignores messages from bots and non-text updates', async () => {
  const calls = installFetch(() => ({ body: { text: 'x' } }));
  await send(env(), update('مرحبا', { isBot: true }));
  await send(env(), { update_id: 2, edited_message: { text: 'x', chat: { id: -1001234, type: 'supergroup' }, from: {} } });
  assert.equal(calls.relay.length, 0);
  assert.equal(calls.tg.length, 0);
});

test('only allowed chats get answers; empty list means private hint only', async () => {
  const calls = installFetch(() => ({ body: { text: 'x' } }));
  await send(env(), update('مرحبا', { chatId: '-999' }));
  assert.equal(calls.relay.length, 0);
  assert.equal(calls.tg.length, 0);

  const e2 = env({ ALLOWED_CHATS: '' });
  await send(e2, update('مرحبا', { chatId: '-1001234' }));
  assert.equal(calls.relay.length, 0, 'no model call in an unconfigured group');
  assert.equal(calls.tg.length, 0, 'no reply in an unconfigured group');

  await send(e2, update('مرحبا', { chatId: '55', type: 'private' }));
  assert.equal(calls.relay.length, 0, 'no model call in private when list is empty');
  assert.equal(calls.tg.length, 1);
  assert.match(calls.tg[0].body.text, /ALLOWED_CHATS/);
});

test('plain message: default lead answers with its own label', async () => {
  const calls = installFetch((body) => ({ body: { text: 'أهلا يا أحمد' } }));
  await send(env(), update('ازيك'));
  assert.equal(calls.relay.length, 1);
  assert.equal(calls.relay[0].provider, 'groq-qwen');
  assert.equal(textsOf(calls)[0], '🟢 groq-qwen: أهلا يا أحمد');
});

test('handoff: a reply that mentions @name hands over to that member', async () => {
  const calls = installFetch((body) => {
    if (body.provider === 'groq-qwen') return { body: { text: 'ده شغل @holo يتنفذ' } };
    return { body: { text: 'تم التنفيذ' } };
  });
  await send(env(), update('نفذ الخطوة'));
  assert.deepEqual(calls.relay.map((c) => c.provider), ['groq-qwen', 'holo']);
  assert.equal(textsOf(calls)[1], '🔴 holo: تم التنفيذ');
});

test('caps: handoff stops after 3 rounds (3 speakers)', async () => {
  const calls = installFetch((body) => {
    // كل واحد بيحيل للتاني على طول
    const next = body.provider === 'holo' ? 'groq' : 'holo';
    return { body: { text: `كمل @${next}` } };
  });
  await send(env(), update('ابدأ'));
  assert.equal(calls.relay.length, 3);
  assert.deepEqual(calls.relay.map((c) => c.provider), ['groq-qwen', 'holo', 'groq']);
});

test('no self-repeat: a member mentioning itself does not get called again', async () => {
  const calls = installFetch(() => ({ body: { text: 'أنا @groq-qwen وبكلم نفسي' } }));
  await send(env(), update('ابدأ'));
  assert.equal(calls.relay.length, 1);
});

test('all mode: calls are capped at 6 and members answer in order', async () => {
  const calls = installFetch(() => ({ body: { text: 'ردّي' } }));
  await send(env(), update('/all اشرح الفكرة'));
  assert.equal(calls.relay.length, 6);
  assert.equal(new Set(calls.relay.map((c) => c.provider)).size, 6);
  assert.equal(calls.relay[0].provider, 'groq-qwen');
});

test('leading @name talks to that one member only', async () => {
  const calls = installFetch(() => ({ body: { text: 'تمام' } }));
  await send(env(), update('@nv-laguna اكتب دالة جمع'));
  assert.deepEqual(calls.relay.map((c) => c.provider), ['nv-laguna']);
  assert.equal(calls.relay[0].messages[0].content.includes('اكتب دالة جمع'), true);
});

test('/stop in the middle of a chain stops it before the next model call', async () => {
  const e = env();
  const calls = installFetch(async (body) => {
    if (body.provider === 'groq-qwen') {
      // المستخدم يبعت /stop وإحنا في نص النداء الأول
      await send(e, update('/stop'));
      return { body: { text: 'كمل @holo' } };
    }
    return { body: { text: 'ردّ' } };
  });
  await send(e, update('ابدأ'));
  assert.equal(calls.relay.length, 1);
  // الرد اللي اتولد بعد الـstop مش بيتبعت
  assert.equal(calls.tg.some((c) => c.body.text.startsWith('🟢 groq-qwen')), false);
  assert.ok(textsOf(calls).some((t) => t.includes('اتوقف')));
});

test('failure is reported honestly under the real member, with no other model and no raw error', async () => {
  const calls = installFetch((body) => ({
    status: 504,
    body: { error: { code: 'timeout', message: 'RAW-SECRET-DETAIL https://x.example/key=abc' } },
  }));
  await send(env(), update('ابدأ'));
  assert.equal(calls.relay.length, 1, 'no fallback to another provider');
  assert.equal(calls.relay[0].provider, 'groq-qwen');
  const t = textsOf(calls)[0];
  assert.match(t, /^🟢 groq-qwen: تعذّر الرد: /);
  assert.equal(t.includes('RAW-SECRET'), false);
  assert.equal(t.includes('http'), false);
});

test('failure with unknown provider shows a plain reason', async () => {
  const calls = installFetch(() => ({
    status: 400,
    body: { error: { code: 'unknown_provider', message: 'مفيش مزوّد بالاسم ده: groq-qwen' } },
  }));
  await send(env(), update('ابدأ'));
  assert.equal(textsOf(calls)[0], '🟢 groq-qwen: تعذّر الرد: الموديل ده مش متاح دلوقتي');
});

test('long replies are split into parts under the Telegram limit, each labelled', async () => {
  const long = Array.from({ length: 400 }, (_, i) => `سطر رقم ${i} من الرد الطويل جدًا`).join('\n');
  const calls = installFetch(() => ({ body: { text: long } }));
  await send(env(), update('ابدأ'));
  const t = textsOf(calls);
  assert.ok(t.length >= 3, 'split into several messages');
  for (const x of t) {
    assert.ok(x.length <= 4096, 'each message within 4096');
    assert.ok(x.startsWith('🟢 groq-qwen'), 'each part labelled');
  }
});

test('splitText keeps all text and respects max length', () => {
  const s = 'ا'.repeat(5000);
  const parts = splitText(s, 3000);
  assert.equal(parts.join('').length, 5000);
  assert.ok(parts.every((p) => p.length <= 3000));
});

test('findHandoff ignores unknown names and itself', () => {
  assert.equal(findHandoff('@ahmed hi', 'holo'), null);
  assert.equal(findHandoff('@holo hi', 'holo'), null);
  assert.equal(findHandoff('نكمل @GROQ', 'holo'), 'groq');
});

test('real agents are name-only: mention gets a hint, no model call', async () => {
  const calls = installFetch(() => ({ body: { text: 'x' } }));
  await send(env(), update('@إنستنكت افتح الملف'));
  assert.equal(calls.relay.length, 0);
  assert.match(textsOf(calls)[0], /وكيل حقيقي/);
});

test('token never appears in console output, even when sending fails', async () => {
  const logs = [];
  const saved = { log: console.log, error: console.error, warn: console.warn };
  const capture = (...a) => logs.push(a.map(String).join(' '));
  console.log = capture;
  console.error = capture;
  console.warn = capture;
  try {
    const relayCalls = installFetch(() => ({ status: 500, body: { error: { code: 'x', message: 'boom ' + TOKEN } } }));
    const sendFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).startsWith('https://api.telegram.org/')) {
        return new Response('nope', { status: 500 }); // فشل الإرسال عمدًا
      }
      return sendFetch(url, opts);
    };
    await send(env(), update('ابدأ'));
    assert.equal(relayCalls.relay.length, 1);
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    console.warn = saved.warn;
  }
  assert.equal(logs.join('\n').includes(TOKEN), false);
  assert.ok(logs.some((l) => l.includes('sendMessage failed')));
});
