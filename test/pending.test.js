// 1.3.4: 서버가 응답하지 않아 보관한 주소를 다시 보내는 부분. background.js 를 가짜 chrome · fetch 로 그대로 돌린다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const urls = (n, from = 0) => Array.from({ length: n }, (_v, i) => `https://a.test/${from + i}`);

/** known(urls) → [{ input, status }], add(urls, body) → 등록한 수 | { status, error } | throw. */
function world({ pending = [], known = () => [], add = (list) => list.length, login = () => ({ status: 200, body: { csrf: 'c' } }) } = {}) {
  const store = { server: 'https://hitomi.example', user: 'me', password: 'pw', pending: [...pending] };
  const state = { store, alarms: new Map(), notes: [], adds: [], known, add, login, offline: false };
  const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) });
  async function fetch(url, options = {}) {
    if (state.offline) throw new state.TypeError('NetworkError when attempting to fetch resource.');
    await new Promise((r) => setImmediate(r));
    const route = new URL(url).pathname, body = options.body ? JSON.parse(options.body) : {};
    if (route === '/api/login') { const r = state.login(); return reply(r.status, r.body); }
    if (route === '/api/session') return reply(200, { version: '1.63.0' });
    if (route === '/api/jobs/known') return reply(200, { known: state.known(body.urls) });
    if (route === '/api/jobs') {
      const list = body.urls.split('\n'); state.adds.push({ urls: list, skip_listed: body.skip_listed });
      const result = await state.add(list, body);
      return typeof result === 'number' ? reply(201, { ids: Array.from({ length: result }, (_v, i) => 'id' + i) }) : reply(result.status, { error: result.error });
    }
    return reply(404, { error: 'not found' });
  }
  const nothing = () => new Proxy(function () {}, { get: (_t, key) => (key === 'then' ? undefined : nothing()), apply: () => nothing() });
  const pick = (keys) => Object.fromEntries((typeof keys === 'string' ? [keys] : keys).filter((k) => k in store).map((k) => [k, structuredClone(store[k])]));
  const fake = {
    storage: { local: { get: async (keys) => pick(keys), set: async (values) => { Object.assign(store, structuredClone(values)); } }, onChanged: { addListener() {} } },
    alarms: { create: (name, options) => state.alarms.set(name, options), clear: (name) => state.alarms.delete(name), onAlarm: { addListener() {} } },
    notifications: { create: (note) => state.notes.push(`${note.title} | ${note.message}`) },
  };
  const chrome = new Proxy(fake, { get: (target, key) => (key in target ? target[key] : nothing()) });
  const context = vm.createContext({ chrome, fetch, AbortSignal, URL, console, Date, setTimeout: (run) => setImmediate(run), clearTimeout() {} });
  state.TypeError = vm.runInContext('TypeError', context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8'), context);
  return { state, store, flush: context.flushPending, defer: context.defer };
}
const timeout = () => { throw Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' }); };

test('fifty at a time; what the server answered for is out of the store, the rest waits for the next alarm', async () => {
  let calls = 0;
  const w = world({ pending: urls(120), known: (list) => list.filter((u) => u.endsWith('/7') || u.endsWith('/8')).map((u) => ({ input: u, status: u.endsWith('/7') ? 'completed' : 'failed' })),
    add: (list) => (++calls === 3 ? timeout() : list.length) });
  await w.flush();
  assert.deepStrictEqual(w.state.adds.map((a) => a.urls.length), [49, 50, 20]);   // /7 is there already; /8 failed before, so it is sent again
  assert.ok(w.state.adds.every((a) => a.skip_listed === true));
  assert.deepStrictEqual(w.store.pending, urls(20, 100));
  assert.ok(w.state.alarms.has('pending'));
  assert.deepStrictEqual(w.state.notes, ['Hitomi Web에 등록됨 | 기다리던 주소 — 99개 등록 · 1개는 이미 있음 · 남은 20개는 이어서 보냄']);
  await w.flush();                                                                // the next alarm: the server answers again
  assert.deepStrictEqual(w.store.pending, []);
  assert.strictEqual(w.state.alarms.has('pending'), false);
  assert.strictEqual(w.state.notes[1], 'Hitomi Web에 등록됨 | 기다리던 주소 — 20개 등록');
});

test('an address the server refuses is the only one dropped', async () => {
  const bad = 'https://a.test/2';
  const w = world({ pending: urls(5), add: (list) => (list.includes(bad) ? { status: 400, error: '공개 인터넷 주소만 등록할 수 있습니다.' } : list.length) });
  await w.flush();
  assert.deepStrictEqual(w.state.adds.map((a) => a.urls.length), [5, 1, 1, 1, 1, 1]);   // none of the batch was taken: one by one
  assert.deepStrictEqual(w.store.pending, []);
  assert.strictEqual(w.state.alarms.has('pending'), false);
  assert.deepStrictEqual(w.state.notes, [`기다리던 주소 등록 결과 | 기다리던 주소 — 4개 등록 · 서버가 받지 않는 주소 1개는 뺌 (${bad} · 공개 인터넷 주소만 등록할 수 있습니다.)`]);
});

test('no login, or any answer that is not about the address: everything is kept, and it is said once', async () => {
  let refuse = true;
  const w = world({ pending: urls(3), login: () => (refuse ? { status: 401, body: { error: '아이디 또는 비밀번호가 맞지 않습니다.' } } : { status: 200, body: { csrf: 'c' } }) });
  await w.flush(); await w.flush(); await w.flush();
  assert.deepStrictEqual(w.store.pending, urls(3));
  assert.ok(w.state.alarms.has('pending'));
  assert.deepStrictEqual(w.state.notes, ['기다리던 주소를 아직 보내지 못했습니다 | 아이디 또는 비밀번호가 맞지 않습니다. · 주소 3개는 그대로 보관합니다.']);
  const busy = world({ pending: urls(3), add: () => ({ status: 500, error: '서버 오류' }) });
  await busy.flush(); await busy.flush();
  assert.deepStrictEqual(busy.store.pending, urls(3));
  assert.strictEqual(busy.state.notes.length, 1);
  busy.state.add = (list) => list.length;
  await busy.flush();
  assert.deepStrictEqual(busy.store.pending, []);
  assert.strictEqual(busy.store.pendingTrouble, '');   // said again if it happens again
});

test('after the browser was closed (Firefox forgets its alarms) the retry is set again while something waits', async () => {
  const w = world({ pending: urls(2) });
  w.state.offline = true;
  await w.flush();                       // what runtime.onStartup calls
  assert.ok(w.state.alarms.has('pending'));
  assert.deepStrictEqual(w.store.pending, urls(2));
  assert.deepStrictEqual(w.state.notes, []);
  w.state.offline = false;
  await w.flush();
  assert.deepStrictEqual(w.store.pending, []);
  assert.strictEqual(w.state.alarms.has('pending'), false);
});

test('one round at a time: the alarm does not send the same addresses beside a round that still waits for its answer', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const w = world({ pending: urls(3), add: async (list) => { await gate; return list.length; } });
  const first = w.flush(), second = w.flush();
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(w.state.adds.length, 1);
  release(); await Promise.all([first, second]);
  assert.strictEqual(w.state.adds.length, 1);
  assert.deepStrictEqual(w.store.pending, []);
});

test('cleared in the settings meanwhile: nothing more is sent; an address kept meanwhile is not lost', async () => {
  const cleared = world({ pending: urls(120) });
  cleared.state.add = (list) => { cleared.store.pending = []; return list.length; };
  await cleared.flush();
  assert.strictEqual(cleared.state.adds.length, 1);
  const w = world({ pending: urls(3) });
  w.state.add = async (list) => { await w.defer(['https://b.test/new']); return list.length; };
  await w.flush();
  assert.deepStrictEqual(w.store.pending, ['https://b.test/new']);
  assert.ok(w.state.alarms.has('pending'));
});
