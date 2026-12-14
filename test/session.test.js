// 1.3.3: 서버 로그인. background.js 를 가짜 chrome · fetch 로 그대로 돌린다.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SETTINGS = { server: 'https://hitomi.example', user: 'me', password: 'pw' };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** 서버 흉내: 로그인마다 세션 쿠키와 CSRF 값을 새 짝으로 주고, POST 는 쿠키의 세션과 CSRF 값이 맞아야 받는다. */
function world({ proxyBlocks = false } = {}) {
  const state = { cookie: '', sessions: {}, logins: 0, posts: 0, requests: 0, now: 1_000_000, proxyBlocks, offline: false };
  const reply = (status, body, delay = 0) => ({
    status, ok: status >= 200 && status < 300,
    text: async () => { if (delay) await sleep(delay); return typeof body === 'string' ? body : JSON.stringify(body); },
  });
  async function fetch(url, options = {}) {
    state.requests++;
    if (state.offline) throw new state.TypeError('NetworkError when attempting to fetch resource.');   // the page's own TypeError, as a browser throws
    await sleep(1);
    if (state.proxyBlocks) return reply(403, '<html><h1>403 Forbidden</h1></html>');
    const route = new URL(url).pathname;
    if (route === '/api/login') {
      const n = ++state.logins;
      state.sessions['s' + n] = 'csrf' + n;
      state.cookie = 's' + n;                      // 브라우저의 쿠키: 응답이 도착한 순서대로 덮인다
      return reply(200, { csrf: 'csrf' + n }, 30 - n * 8);   // 본문은 나중 로그인일수록 먼저 읽힌다 (예전 코드에서 값이 어긋나던 순서)
    }
    if (route === '/api/session') return reply(200, { version: '1.48.1' });
    const csrf = state.sessions[state.cookie];
    if (!csrf) return reply(401, { error: '로그인이 필요합니다.' });
    if (options.method === 'POST') {
      state.posts++;
      if (options.headers['X-CSRF-Token'] !== csrf) return reply(403, { error: '새로고침 후 다시 시도하세요.' });
      return reply(200, { known: [], path: route });
    }
    return reply(200, { id: 'x', status: 'completed' });
  }
  const nothing = () => new Proxy(function () {}, { get: (_t, key) => (key === 'then' ? undefined : nothing()), apply: () => nothing() });
  class Clock extends Date { static now() { return state.now; } }
  const context = vm.createContext({ chrome: nothing(), fetch, AbortSignal, URL, console, Date: Clock, setTimeout: (run) => setImmediate(run), clearTimeout() {} });
  state.TypeError = vm.runInContext('TypeError', context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8'), context);
  return { state, call: context.call, login: context.login, status: context.status };
}

test('requests that arrive together share one login', async () => {
  const { state, call } = world();
  const answers = await Promise.all([1, 2, 3].map((n) => call(SETTINGS, '/api/jobs/known', { urls: [n] })));
  assert.equal(state.logins, 1, 'three logins at once left the cookie and the CSRF value from different logins');
  assert.deepEqual(answers.map((a) => a.path), ['/api/jobs/known', '/api/jobs/known', '/api/jobs/known']);
  await call(SETTINGS, '/api/jobs', { url: 'x' });
  assert.equal(state.logins, 1, 'and the login is kept for the next request');
});

test('a cookie replaced by the web page (CSRF 403) is answered by one new login, not an error', async () => {
  const { state, call } = world();
  await call(SETTINGS, '/api/jobs', { url: 'a' });
  state.sessions.web = 'csrf-web'; state.cookie = 'web';    // the same browser logged in on the site
  const answers = await Promise.all([call(SETTINGS, '/api/jobs', { url: 'b' }), call(SETTINGS, '/api/jobs/known', { urls: [] })]);
  assert.equal(state.logins, 2, 'one new login for both requests');
  assert.deepEqual(answers.map((a) => a.path), ['/api/jobs', '/api/jobs/known']);
});

test('an expired session (401) still logs in again', async () => {
  const { state, call, status } = world();
  await call(SETTINGS, '/api/jobs', { url: 'a' });
  state.cookie = '';
  assert.equal((await call(SETTINGS, '/api/jobs', { url: 'b' })).path, '/api/jobs');
  state.cookie = '';
  assert.equal((await status(SETTINGS, 'x')).status, 'completed');
  assert.equal(state.logins, 3);
});

test('a server that keeps answering 403 gets one new login, then the error is shown', async () => {
  const { state, call } = world();
  await call(SETTINGS, '/api/jobs', { url: 'a' });
  state.sessions = new Proxy({}, { get: () => 'never-matches', set: () => true });   // every POST is refused
  await assert.rejects(call(SETTINGS, '/api/jobs', { url: 'b' }), /새로고침 후 다시 시도하세요/);
  assert.equal(state.logins, 2);
  assert.equal(state.posts, 3, 'the refused request is sent again once, not in a loop');
});

test('a proxy that blocks this IP: said in words, and not knocked on again for a minute', async () => {
  const { state, call, login } = world({ proxyBlocks: true });
  await assert.rejects(call(SETTINGS, '/api/jobs/known', { urls: [] }), /프록시가 요청을 막았습니다 \(HTTP 403\)/);
  const sent = state.requests;
  for (let n = 0; n < 20; n++) await assert.rejects(call(SETTINGS, '/api/jobs/known', { urls: [n] }), /프록시가 요청을 막았습니다/);
  assert.equal(state.requests, sent, 'twenty more pages, no request: knocking only lengthens the block');
  await assert.rejects(login(SETTINGS, true), /프록시/);
  assert.equal(state.requests, sent + 1, "the user's own 연결 확인 is tried at once");
  state.now += 61_000;
  await assert.rejects(call(SETTINGS, '/api/jobs/known', { urls: [] }), /프록시/);
  assert.equal(state.requests, sent + 2, 'after the rest it is tried once more');
  state.proxyBlocks = false; state.now += 61_000;
  assert.equal((await call(SETTINGS, '/api/jobs/known', { urls: [] })).path, '/api/jobs/known', 'and works again once the block is lifted');
  await assert.rejects(login({ ...SETTINGS, user: 'other' }).then(() => { throw new Error('reached the server'); }), /reached the server/, 'another account is not held back');
});

test('a server that cannot be reached is not rested on: the next request tries at once', async () => {
  const { state, call } = world();
  state.offline = true;
  await assert.rejects(call(SETTINGS, '/api/jobs', { url: 'a' }), /서버에 연결하지 못했습니다/);
  state.offline = false;
  assert.equal((await call(SETTINGS, '/api/jobs', { url: 'a' })).path, '/api/jobs');
});

test('the transfer tab logs in again on 403 as on 401', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'transfer.js'), 'utf8');
  assert.match(source, /if \(\(r\.status === 401 \|\| r\.status === 403\) && attempt < 2\) \{ await session\(true\); continue; \}/);
});
