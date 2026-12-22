// Hitomi Web 브라우저 확장 · Chromium과 Firefox 공용 (Manifest V3, chrome.* 프로미스 API).
// 우클릭 메뉴의 주소를 서버 /api/jobs 에 바로 등록한다. X·YouTube·네이버 로그인 쿠키는 설정 페이지의
// '쿠키 등록' 버튼을 눌렀을 때만 서버의 사이트별 쿠키 프로필에 올린다 (서버 site_cookies.py 의 DOMAINS 와 같은 목록).
const COOKIE_SITES = {
  x: ['x.com', 'twitter.com', 't.co'],
  youtube: ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'google.com'],
  chzzk: ['naver.com', 'naver.net'],
};
const MENUS = { link: '링크 주소 Hitomi Web에 등록', page: '이 페이지 Hitomi Web에 등록', selection: '선택한 글의 주소 Hitomi Web에 등록' };
const RETRYABLE = new Set(['failed', 'partial', 'paused', 'removed']);
const PENDING_ALARM = 'pending';   // 서버가 응답하지 않아 보관한 주소를 1분마다 다시 보내 본다
const PENDING_BATCH = 50;          // 보관 주소를 한 번에 보내는 수
let flushing = null;               // 진행 중인 보관분 전송. 알람 · 브라우저 시작 · 새 등록이 모두 부르므로 한 번에 하나만
let csrf = '';
let signingIn = null;      // 진행 중인 로그인 { key, promise }. 동시에 온 요청은 이 결과를 같이 쓴다
let loginFailed = null;    // 서버(또는 프록시)가 로그인을 거절한 기록 { key, at, error }
const LOGIN_REST = 60000;  // 거절당한 뒤 자동 로그인을 쉬는 시간
if (typeof importScripts === 'function') importScripts('detect.js');   // Chromium 서비스 워커. Firefox 는 manifest 의 scripts 로 먼저 읽힌다.

chrome.runtime.onInstalled.addListener(() => {
  for (const [id, title] of Object.entries(MENUS)) chrome.contextMenus.create({ id, title, contexts: [id] });
});

chrome.contextMenus.onClicked.addListener(async (info) => {
  const found = info.menuItemId === 'link' ? [info.linkUrl] : info.menuItemId === 'page' ? [info.pageUrl]
    : (info.selectionText || '').match(/https?:\/\/[^\s<>"'ㄱ-힝]+/g) || [];
  const urls = [...new Set(found)];
  if (!urls.length) return notify('등록할 주소가 없습니다', '선택한 글에 http:// 또는 https:// 주소가 없습니다.');
  try { notify(...await register(urls)); }
  catch (e) {
    if (!unreachable(e)) return notify('Hitomi Web 등록 실패', e.message);
    const total = await defer(urls);
    notify('나중에 등록합니다', `서버가 응답하지 않아 주소 ${urls.length}개를 보관했습니다 (대기 ${total}개). 연결되면 자동으로 등록합니다.`);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => { if (alarm.name === PENDING_ALARM) flushPending(); if (alarm.name === MEDIA_ALARM) watchMedia(); });
chrome.runtime.onStartup.addListener(flushPending);

function flushPending() {
  return flushing ||= sendPending().finally(() => { flushing = null; });
}

/**
 * 보관 주소를 50개씩 보낸다 (1.3.4). 서버가 답한 주소는 바로 보관함에서 빼므로 수가 줄어드는 것이 보이고, 중간에 끊겨도
 * 처음부터 다시 보내지 않는다. 서버가 받지 않는 주소(400)만 버린다. 응답이 없거나 로그인이 안 되면 아무것도 버리지 않고
 * 다음 알람에 이어서 보낸다. 전에는 한 번에 전부 보냈고, 하나라도 거절되면 전부 버렸다.
 * skip_listed (서버 1.63.0+): 먼저 보낸 요청이 답 없이 늦게 처리됐어도 같은 주소가 두 번 등록되지 않는다.
 */
async function sendPending() {
  const { pending = [] } = await chrome.storage.local.get('pending');
  if (!pending.length) return chrome.alarms.clear(PENDING_ALARM);
  chrome.alarms.create(PENDING_ALARM, { periodInMinutes: 1 });   // Firefox 는 브라우저를 닫으면 알람을 잊는다: 남은 것이 있으면 다시 건다
  let added = 0, done = 0, reason = '', stopped = null; const refused = [];
  try {
    const s = await settings();
    for (let i = 0; i < pending.length; i += PENDING_BATCH) {
      const kept = (await chrome.storage.local.get('pending')).pending || [];   // 그사이 설정에서 '지우기'로 비운 것은 보내지 않는다
      const batch = pending.slice(i, i + PENDING_BATCH).filter((u) => kept.includes(u)), answered = [];
      if (!batch.length) continue;
      const send = async (urls) => {
        try {
          const { ids } = await call(s, '/api/jobs', { urls: urls.join('\n'), engine: 'auto', quality: 'best', playlist: false, skip_listed: true });
          added += ids.length; answered.push(...urls);
        } catch (e) {
          if (e?.status !== 400) throw e;
          if (urls.length === 1) { refused.push(urls[0]); reason = e.message; answered.push(urls[0]); return; }
          for (const url of urls) await send([url]);   // 묶음에 잘못된 주소가 하나 있으면 서버는 하나도 받지 않는다: 하나씩 보낸다
        }
      };
      try {
        const known = (await call(s, '/api/jobs/known', { urls: batch })).known.filter((k) => !RETRYABLE.has(k.status)).map((k) => k.input);
        answered.push(...batch.filter((u) => known.includes(u)));
        const fresh = batch.filter((u) => !known.includes(u));
        if (fresh.length) await send(fresh);
      } finally {
        // 답을 받은 주소만 뺀다. 그사이 새로 보관된 주소는 남는다.
        const now = (await chrome.storage.local.get('pending')).pending || [];
        await chrome.storage.local.set({ pending: now.filter((u) => !answered.includes(u)) });
        done += answered.length;
      }
    }
  } catch (e) { stopped = e; }
  const left = ((await chrome.storage.local.get('pending')).pending || []).length;
  if (!left) chrome.alarms.clear(PENDING_ALARM);
  const listed = done - added - refused.length;
  if (done) notify(refused.length ? '기다리던 주소 등록 결과' : 'Hitomi Web에 등록됨', `기다리던 주소 — ${added}개 등록` + (listed ? ` · ${listed}개는 이미 있음` : '')
    + (refused.length ? ` · 서버가 받지 않는 주소 ${refused.length}개는 뺌 (${refused[0]} · ${reason})` : '') + (left ? ` · 남은 ${left}개는 이어서 보냄` : ''));
  // 서버가 답은 하는데 받지 못하는 경우(로그인 실패 등): 1분마다 같은 알림이 뜨지 않게, 사유가 바뀔 때만 알린다.
  const trouble = stopped && !unreachable(stopped) ? stopped.message : '';
  const { pendingTrouble = '' } = await chrome.storage.local.get('pendingTrouble');
  if (trouble !== pendingTrouble) await chrome.storage.local.set({ pendingTrouble: trouble });
  if (trouble && trouble !== pendingTrouble) notify('기다리던 주소를 아직 보내지 못했습니다', `${trouble} · 주소 ${left}개는 그대로 보관합니다.`);
}

async function defer(urls) {
  const { pending = [] } = await chrome.storage.local.get('pending');
  const all = [...new Set([...pending, ...urls])];
  await chrome.storage.local.set({ pending: all });
  chrome.alarms.create(PENDING_ALARM, { periodInMinutes: 1 });
  return all.length;
}

/** 서버 자체가 답하지 않은 경우: 연결 실패·시간 초과, 또는 프록시가 대신 답한 502/503/504. 서버가 답한 오류(잘못된 주소, 로그인)는 아님. */
function unreachable(e) {
  return e instanceof TypeError || e?.name === 'TimeoutError' || e?.name === 'AbortError' || [502, 503, 504].includes(e?.status);
}

// ---- 영상 감지 ---------------------------------------------------------------------------------------------------
// 페이지가 주고받는 응답 가운데 영상(HLS 재생 목록 · mp4 등)을 탭별로 모아 두고, 팝업에서 고른 것을 서버에 보낸다.
// 서버가 먼저 받고, 서버가 거부당하면(만료 · 접속 위치에 묶인 주소) transfer.html 이 브라우저에서 받아 서버로 올린다.
const MEDIA_ALARM = 'media';
const PER_TAB = 30;
const requestHeaders = new Map();   // requestId → 보낸 헤더 (응답이 올 때까지만)
let detectSettings = null;

async function detection() {
  if (!detectSettings) {
    const s = await chrome.storage.local.get(['detect', 'minKB', 'blocked']);
    detectSettings = { on: s.detect === true, minBytes: (s.minKB ?? 500) * 1024, blocked: s.blocked || [] };
  }
  return detectSettings;
}
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && (changes.detect || changes.minKB || changes.blocked)) detectSettings = null; });

const WATCHED = { urls: ['http://*/*', 'https://*/*'], types: ['media', 'xmlhttprequest', 'object', 'other'] };
// Chromium 은 Cookie 같은 헤더를 extraHeaders 를 줘야 보여 준다. Firefox 는 이 값을 모른다(주면 오류).
const withExtra = (list) => (chrome.webRequest.OnBeforeSendHeadersOptions?.EXTRA_HEADERS ? [...list, 'extraHeaders'] : list);

chrome.webRequest.onBeforeSendHeaders.addListener((d) => {
  if (d.tabId < 0) return;
  requestHeaders.set(d.requestId, d.requestHeaders);
  if (requestHeaders.size > 2000) requestHeaders.delete(requestHeaders.keys().next().value);
}, WATCHED, withExtra(['requestHeaders']));
chrome.webRequest.onErrorOccurred.addListener((d) => requestHeaders.delete(d.requestId), WATCHED);
chrome.webRequest.onCompleted.addListener((d) => requestHeaders.delete(d.requestId), WATCHED);

// 이 탭에서 본 응답 수: 팝업이 "브라우저가 요청을 알려 주고 있는지"를 보여 주는 데 쓴다(휴대폰 브라우저는 알려 주지 않는 것이 있다).
const seenCount = new Map(); let seenTimer = null;
function countSeen(tabId) {
  seenCount.set(tabId, (seenCount.get(tabId) || 0) + 1);
  if (seenTimer) return;
  seenTimer = setTimeout(() => { seenTimer = null; const all = {}; for (const [id, n] of seenCount) all['seen:' + id] = n; chrome.storage.session.set(all).catch(() => {}); }, 1000);
}

chrome.webRequest.onResponseStarted.addListener(async (d) => {
  if (d.tabId < 0) return;
  countSeen(d.tabId);
  const sent = requestHeaders.get(d.requestId);   // 기다리기 전에 꺼낸다: 응답이 끝나면 지워진다
  const settings = await detection();
  if (!settings.on) return;
  if (naverPlayback(d.url) && d.statusCode === 200) { naverVideo(d, sent, settings).catch((e) => tell(d.tabId, '네이버 재생 정보를 읽는 중 오류: ' + (e?.message || e))); return; }
  const piece = naverSegmentList(d.url);
  if (piece && d.statusCode >= 200 && d.statusCode < 300) { naverPlaying(d, piece, sent, settings).catch(() => {}); return; }
  const found = classify(d, settings.minBytes);
  if (!found || hostBlocked(d.url, settings.blocked) || hostBlocked(d.initiator || d.documentUrl || d.originUrl || '', settings.blocked)) return;
  let tab = null;
  try { tab = await chrome.tabs.get(d.tabId); } catch { return; }
  if (hostBlocked(tab.url || '', settings.blocked)) return;
  await remember(d.tabId, { ...found, url: d.url, headers: keepHeaders(sent), page: tab.url || '', title: tab.title || '', at: Date.now() });
}, WATCHED, withExtra(['responseHeaders']));

/**
 * 네이버 플레이어의 재생 정보를 같은 주소로 한 번 더 받아(응답 본문은 관찰만으로는 읽을 수 없다) 가장 높은 화질을 목록에 올린다.
 * 페이지가 보낸 Referer · Origin · Cookie 를 그대로 붙인다. 규칙은 이 주소에만 걸고 받자마자 지운다.
 */
const NAVER_RULE = 900;
async function naverVideo(d, sent, settings) {
  let tab = null;
  try { tab = await chrome.tabs.get(d.tabId); } catch { return; }
  if (hostBlocked(tab.url || '', settings.blocked)) return;
  const find = (name) => (sent || []).find((h) => h.name.toLowerCase() === name)?.value;
  const requestHeaders = [['Referer', find('referer') || tab.url], ['Origin', find('origin')], ['Cookie', find('cookie')]]
    .filter(([, value]) => value).map(([header, value]) => ({ header, operation: 'set', value }));
  let text = '', why = '';
  try {
    // 헤더 규칙을 못 걸어도(브라우저가 거절) 요청은 해 본다: 쿠키는 credentials 로도 간다.
    if (requestHeaders.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [NAVER_RULE], addRules: [{ id: NAVER_RULE, priority: 1,
      action: { type: 'modifyHeaders', requestHeaders }, condition: { urlFilter: '|' + d.url.split('?')[0], resourceTypes: ['xmlhttprequest'] } }] }).catch((e) => { why = '헤더 규칙 실패(' + (e?.message || e) + ') · '; });
    const r = await fetch(d.url, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(15000) });
    if (r.ok) text = await r.text(); else why += 'HTTP ' + r.status;
  } catch (e) { why += e?.name === 'TimeoutError' ? '시간 초과' : '연결 실패(' + (e?.message || e) + ')'; }
  finally { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [NAVER_RULE] }).catch(() => {}); }
  const best = pickNaver(text);
  // 실패는 팝업에 남긴다: 이때는 재생 중인 화질(naverPlaying)만 목록에 오른다.
  if (!best) { await tell(d.tabId, '네이버 재생 정보를 다시 받지 못해 최고 화질을 고르지 못했습니다 · ' + (text ? '응답에 영상 주소가 없음 (' + text.length + '자)' : why || '빈 응답') + '. 재생 중인 화질만 목록에 오릅니다.'); return; }
  await tell(d.tabId, '');
  const title = (tab.title || '네이버 영상').replace(/\s*[:|-]\s*네이버\s*(카페|블로그|TV)\s*$/, '').replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 120) || '네이버 영상';
  const length = best.seconds ? ` · ${Math.floor(best.seconds / 60)}분 ${best.seconds % 60}초` : '';
  // 영상 서버는 쿠키 없이 주소의 인증 값으로 준다: 네이버 로그인 쿠키는 서버로 보내지 않는다.
  const headers = keepHeaders((sent || []).filter((h) => h.name.toLowerCase() !== 'cookie'));
  await remember(d.tabId, { kind: best.kind, name: `${title} ${best.height}p.mp4`, size: 0, type: `네이버 ${best.height}p${length}`, url: best.url, headers,
    page: tab.url || '', title: `${title} ${best.height}p`, at: Date.now(), key: 'naver:' + new URL(d.url).pathname.split('/').pop() });
}

/** 재생 중인 조각에서 만든 재생 목록. 최고 화질(naverVideo)이 이미 올라 있으면 올리지 않는다. 화질마다 한 번만. */
const playingSeen = new Set();
async function naverPlaying(d, piece, sent, settings) {
  const mark = d.tabId + ':' + piece.id;
  if (playingSeen.has(mark)) return;
  playingSeen.add(mark); if (playingSeen.size > 500) playingSeen.delete(playingSeen.values().next().value);
  let tab = null;
  try { tab = await chrome.tabs.get(d.tabId); } catch { return; }
  if (hostBlocked(tab.url || '', settings.blocked)) return;
  const key = 'tab:' + d.tabId;
  if (((await chrome.storage.session.get(key))[key] || []).some((old) => String(old.key || '').startsWith('naver:'))) return;
  const title = (tab.title || '네이버 영상').replace(/\s*[:|-]\s*네이버\s*(카페|블로그|TV)\s*$/, '').replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 120) || '네이버 영상';
  await remember(d.tabId, { kind: 'hls', name: `${title}.mp4`, size: 0, type: '네이버 · 재생 중인 화질', url: piece.url, headers: keepHeaders((sent || []).filter((h) => h.name.toLowerCase() !== 'cookie')),
    page: tab.url || '', title, at: Date.now(), key: 'naver-playing:' + piece.id });
}

/** 팝업 아래에 보여 줄 한 줄(왜 안 잡혔는지). 빈 글이면 지운다. */
function tell(tabId, text) {
  const key = 'note:' + tabId;
  return (text ? chrome.storage.session.set({ [key]: text }) : chrome.storage.session.remove(key)).catch(() => {});
}

// 탭 목록은 세션 저장소에 둔다: 서비스 워커가 잠들었다 깨어도 남고, 브라우저를 닫으면 사라진다.
let writing = Promise.resolve();
function remember(tabId, item) {
  writing = writing.then(async () => {
    const key = 'tab:' + tabId;
    let list = (await chrome.storage.session.get(key))[key] || [];
    if (list.some((old) => old.url === item.url)) return;
    if (item.key) list = list.filter((old) => old.key !== item.key);   // 같은 영상을 다시 재생하면 새 주소(새 인증 값)로 바꾼다
    if (String(item.key || '').startsWith('naver:')) list = list.filter((old) => !String(old.key || '').startsWith('naver-playing:'));   // 최고 화질이 잡히면 '재생 중인 화질'은 뺀다
    list.push(item);
    await chrome.storage.session.set({ [key]: list.slice(-PER_TAB) });
    badge(tabId, Math.min(list.length, PER_TAB));
  }).catch(() => {});
  return writing;
}
function badge(tabId, count) {
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#087cf0' }).catch(() => {});
}
function forgetTab(tabId) { seenCount.delete(tabId); writing = writing.then(() => chrome.storage.session.remove(['tab:' + tabId, 'note:' + tabId, 'seen:' + tabId])).catch(() => {}); badge(tabId, 0); }
// 탭이 다른 페이지로 가거나 닫히면 그 탭의 목록을 비운다.
chrome.webRequest.onBeforeRequest.addListener((d) => { if (d.tabId >= 0) forgetTab(d.tabId); }, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] });
chrome.tabs.onRemoved.addListener(forgetTab);

/** 감지한 항목 하나를 서버에 등록하고, 끝날 때까지 지켜볼 목록에 넣는다. */
async function saveMedia(item) {
  const s = await settings();
  const { id } = await call(s, '/api/extensions/media', { url: item.url, kind: item.kind, name: item.name, page: item.page, title: item.title, headers: item.headers });
  const { media = {} } = await chrome.storage.local.get('media');
  const { Cookie, cookie, ...headers } = item.headers || {};   // 브라우저가 받을 때는 브라우저의 쿠키가 붙으므로 보관하지 않는다
  media[id] = { url: item.url, kind: item.kind, name: item.name, page: item.page, title: item.title, headers, size: item.size, state: 'server', at: Date.now() };
  await chrome.storage.local.set({ media });
  chrome.alarms.create(MEDIA_ALARM, { periodInMinutes: 0.5 });
  for (const wait of [3000, 8000, 15000]) setTimeout(watchMedia, wait);   // 서버가 바로 거부당하면 알람을 기다리지 않고 넘어간다
  return id;
}

/** 지켜보는 작업들의 상태를 묻는다: 끝났으면 알리고, 서버가 못 받으면 전송 탭을 연다. */
let watching = false;
async function watchMedia() {
  if (watching) return;
  watching = true;
  try {
    const { media = {} } = await chrome.storage.local.get('media');
    let changed = false;
    for (const [id, entry] of Object.entries(media)) {
      if (entry.state === 'browser' && Date.now() - entry.at < 6 * 3600e3) continue;   // 전송 탭이 맡고 있다
      let state;
      try { state = await status(await settings(), id); }
      catch (e) { if (e?.status === 404 || Date.now() - entry.at > 24 * 3600e3) { delete media[id]; changed = true; } continue; }
      if (state.status === 'completed') { notify('서버에 저장됨', entry.name || state.name); delete media[id]; changed = true; }
      else if (state.fallback) {
        entry.state = 'browser'; entry.at = Date.now(); entry.reason = state.reason; changed = true;
        chrome.tabs.create({ url: chrome.runtime.getURL('transfer.html?job=' + id), active: false });
        notify('브라우저에서 받아 올립니다', `${entry.name || state.name} — 서버가 받지 못했습니다. 전송 탭을 닫지 마세요.`);
      } else if (state.status === 'failed' || state.status === 'paused') { notify('서버 저장 실패', `${entry.name || state.name} — ${state.detail || ''}`.slice(0, 200)); delete media[id]; changed = true; }
    }
    if (changed) await chrome.storage.local.set({ media });
    if (!Object.keys(media).length) chrome.alarms.clear(MEDIA_ALARM);
  } finally { watching = false; }
}

async function status(s, id, retry = true) {
  if (!csrf) await login(s);
  const used = csrf;
  const r = await fetch(s.server + '/api/extensions/media?id=' + id, { credentials: 'include', signal: AbortSignal.timeout(20000) });
  if (r.status === 401 && retry) { if (csrf === used) csrf = ''; return status(s, id, false); }
  return json(r);
}

// 설정 페이지: '연결 확인'과 '쿠키 등록' · 팝업: 저장 · 전송 탭: 로그인 토큰
chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  if (message?.type === 'naver') {   // 팝업이 페이지의 주소 목록에서 찾은 재생 정보 주소: 최고 화질을 골라 목록에 올린다
    (async () => {
      try {
        if (!naverPlayback(message.url) || !Number.isInteger(message.tabId)) throw new Error('주소를 확인하세요.');
        const origin = new URL(message.page).origin;
        await naverVideo({ tabId: message.tabId, url: message.url }, [{ name: 'Referer', value: origin + '/' }, { name: 'Origin', value: origin }], await detection());
        reply({ ok: true });
      } catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
  if (message?.type === 'save') {
    (async () => {
      try { reply({ ok: true, id: await saveMedia(message.item) }); }
      catch (e) { reply({ ok: false, error: e?.status === 404 ? '서버를 1.30.0 이상으로 업데이트하세요.' : e.message }); }
    })();
    return true;
  }
  if (message?.type === 'device') {   // 장치에 저장: 전송 탭이 이 브라우저로 받아 다운로드 폴더에 넣는다(서버를 거치지 않는다)
    (async () => {
      try {
        const id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        await chrome.storage.session.set({ ['device:' + id]: message.item });
        await chrome.tabs.create({ url: chrome.runtime.getURL('transfer.html?device=' + id), active: true });
        reply({ ok: true });
      } catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
  if (message?.type === 'session') {   // 전송 탭이 서버를 직접 부를 때 쓴다 (fresh: 다시 로그인)
    (async () => {
      try { const s = await settings(); if (message.fresh || !csrf) { csrf = ''; await login(s); } reply({ ok: true, server: s.server, csrf }); }
      catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
  if (message?.type === 'transferred') {   // 전송 탭이 끝냈다(성공이든 실패든): 서버 쪽 결과는 다음 확인에서 알린다
    (async () => {
      const { media = {} } = await chrome.storage.local.get('media');
      if (media[message.id]) { if (message.ok) { media[message.id].state = 'server'; media[message.id].at = Date.now(); } else delete media[message.id]; await chrome.storage.local.set({ media }); }
      if (message.ok) { chrome.alarms.create(MEDIA_ALARM, { periodInMinutes: 0.5 }); setTimeout(watchMedia, 5000); }
      reply({ ok: true });
    })();
    return true;
  }
  if (message?.type === 'test') {
    (async () => {
      try { csrf = ''; const body = await login(message.settings, true); reply({ ok: true, version: body.version || '' }); }
      catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
  if (message?.type === 'cookies') {
    (async () => {
      try { reply({ ok: true, count: await uploadCookies(await settings(), message.site) }); }
      catch (e) { reply({ ok: false, error: e.message }); }
    })();
    return true;
  }
});

async function register(urls) {
  const s = await settings();
  const { pending = [] } = await chrome.storage.local.get('pending');
  if (pending.length && !urls.every((u) => pending.includes(u))) await flushPending();   // 먼저 보관분부터, 순서대로
  const known = (await call(s, '/api/jobs/known', { urls })).known.filter((k) => !RETRYABLE.has(k.status));
  const fresh = urls.filter((u) => !known.some((k) => k.input === u));
  const note = known.length ? ` · ${known.length}개는 이미 있음` : '';
  if (!fresh.length) return ['이미 등록된 주소', `${urls.length}개 모두 작업 목록에 있습니다.`];
  const { ids } = await call(s, '/api/jobs', { urls: fresh.join('\n'), engine: 'auto', quality: 'best', playlist: false });
  return ['Hitomi Web에 등록됨', `${ids.length}개 등록${note}`];
}

/** 이 브라우저의 해당 사이트 쿠키를 Netscape 형식으로 서버 프로필(x / youtube / chzzk)에 올린다. 올린 쿠키 수를 돌려준다. */
async function uploadCookies(s, site) {
  const domains = COOKIE_SITES[site];
  if (!domains) throw new Error('모르는 사이트입니다.');
  const lines = [];
  for (const domain of domains) {
    let cookies = [];
    try { cookies = await chrome.cookies.getAll({ domain }); }
    catch { throw new Error(`${domain} 쿠키를 읽을 권한이 없습니다. '연결 확인 후 저장'을 눌러 권한을 허용하세요.`); }
    for (const c of cookies) {
      const host = c.domain.startsWith('.') ? c.domain : (c.hostOnly ? c.domain : '.' + c.domain);
      lines.push(`${c.httpOnly ? '#HttpOnly_' : ''}${host}\t${host.startsWith('.') ? 'TRUE' : 'FALSE'}\t${c.path}\t${c.secure ? 'TRUE' : 'FALSE'}\t${Math.floor(c.expirationDate || 0)}\t${c.name}\t${c.value}`);
    }
  }
  if (!lines.length) throw new Error('이 브라우저에 해당 사이트 쿠키가 없습니다. 먼저 그 사이트에 로그인하세요.');
  await call(s, '/api/cookies', { site, content: '# Netscape HTTP Cookie File\n' + lines.join('\n') + '\n' });
  return lines.length;
}

async function settings() {
  const s = await chrome.storage.local.get(['server', 'user', 'password']);
  if (!s.server || !s.user) throw new Error('확장 설정에서 서버 주소와 계정을 먼저 넣으세요.');
  return s;
}

/**
 * 서버로 보내는 요청. 연결 자체가 안 되면(브라우저가 TypeError 로 알린다) 두 번 더 해 본다:
 * 기기의 광고 차단 · VPN 앱이 첫 연결을 끊고 그다음부터 통과시키는 경우가 있다.
 */
async function reach(url, options) {
  for (let attempt = 1; ; attempt++) {
    try { return await fetch(url, { ...options, signal: AbortSignal.timeout(options.timeout || 20000) }); }
    catch (e) {
      if (!(e instanceof TypeError)) throw e;
      if (attempt >= 3) throw new TypeError(`서버에 연결하지 못했습니다 (${e.message}). 주소를 확인하고, 광고 차단 · VPN 앱(AdGuard 등)을 쓴다면 서버 주소를 그 앱의 예외에 넣어 보세요.`);
      await new Promise((r) => setTimeout(r, 700 * attempt));
    }
  }
}

/**
 * 로그인은 한 번에 하나만. 서버는 로그인할 때마다 세션 쿠키와 CSRF 값을 새 짝으로 주므로, 동시에 두 번 하면
 * 브라우저에 남은 쿠키와 여기 남은 CSRF 값이 서로 다른 로그인의 것이 될 수 있다 (그 뒤 모든 POST 가 403).
 * 거절당한 뒤에는 1분 쉰다: 프록시가 이 IP 를 막은 동안 페이지마다 로그인을 두드리면 차단만 길어진다.
 * asked: 사용자가 직접 누른 '연결 확인'은 쉬지 않고 바로 해 본다.
 */
function login(s, asked = false) {
  const key = [s.server, s.user, s.password].join('\n');
  if (signingIn?.key === key) return signingIn.promise;
  if (!asked && loginFailed?.key === key && Date.now() - loginFailed.at < LOGIN_REST) return Promise.reject(loginFailed.error);
  const promise = signIn(s).then((body) => { loginFailed = null; return body; }, (error) => {
    if (error?.status) loginFailed = { key, at: Date.now(), error };   // 연결 자체가 안 된 경우(status 없음)는 쉬지 않는다
    throw error;
  }).finally(() => { if (signingIn?.promise === promise) signingIn = null; });
  signingIn = { key, promise };
  return promise;
}

async function signIn(s) {
  const r = await reach(s.server + '/api/login', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: s.user, password: s.password }) });
  const body = await json(r);
  if (!body?.csrf) throw new Error('로그인 응답에 토큰이 없습니다.');
  csrf = body.csrf;
  const session = await json(await reach(s.server + '/api/session', { credentials: 'include' }));
  return { ...body, version: session?.version };
}

async function call(s, path, body, retry = true) {
  if (!csrf) await login(s);
  const used = csrf;
  const r = await reach(s.server + path, { method: 'POST', credentials: 'include', timeout: 60000,
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': used }, body: JSON.stringify(body) });
  // 401 은 세션 만료. 403 은 쿠키와 CSRF 값이 어긋난 경우다 (같은 브라우저의 웹 화면에서 로그인하면 쿠키가 바뀐다).
  // 둘 다 한 번 다시 로그인한다. 그사이 다른 요청이 이미 다시 로그인했으면 그 값을 그대로 쓴다.
  if ((r.status === 401 || r.status === 403) && retry) { if (csrf === used) csrf = ''; return call(s, path, body, false); }
  return json(r);
}

async function json(r) {
  const text = await r.text(); let data = null;
  try { data = JSON.parse(text); } catch { /* HTML 오류 페이지 등 */ }
  // 서버는 오류를 JSON 으로 준다. JSON 이 아닌 403 은 서버 앞의 프록시(WAF · 차단 IP)가 대신 답한 것이다.
  if (!r.ok) throw Object.assign(new Error(data?.error || (r.status === 403 ? '서버 앞의 프록시가 요청을 막았습니다 (HTTP 403). 프록시의 차단 IP 목록과 WAF 기록을 확인하세요.' : `서버 오류 HTTP ${r.status}`)), { status: r.status });
  return data;
}

function notify(title, message) {
  chrome.notifications.create({ type: 'basic', iconUrl: chrome.runtime.getURL('icons/128.png'), title, message });
}
