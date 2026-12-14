// 전송 탭: 서버가 받지 못한 영상을 브라우저가 받아(이 브라우저의 쿠키 · 위치 그대로) 서버로 올린다.
// 파일은 받는 대로 8 MiB씩, HLS는 재생 목록 · 조각 · 키를 그대로 올리고 서버의 FFmpeg가 합친다.
const $ = (id) => document.getElementById(id);
const job = new URLSearchParams(location.search).get('job');
const device = new URLSearchParams(location.search).get('device');   // 장치에 저장: 서버 없이 이 브라우저의 다운로드 폴더로
const MiB = (n) => (n / 1048576).toFixed(1) + ' MiB';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let server = '', csrf = '', ruleId = 0;

function say(text, kind) { $('status').textContent = text; $('status').className = kind || ''; }

async function session(fresh) {
  const r = await chrome.runtime.sendMessage({ type: 'session', fresh });
  if (!r?.ok) throw new Error(r?.error || '서버 로그인 정보를 읽지 못했습니다.');
  server = r.server; csrf = r.csrf;
}

/** 서버 호출. 연결 실패 · 429 · 5xx 는 기다렸다 다시, 401 · 403(쿠키와 CSRF 값이 어긋남)은 다시 로그인. 409 는 그대로 돌려준다(이어 올릴 위치). */
async function api(path, body, raw) {
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch(server + path, { method: 'POST', credentials: 'include', body: raw ?? JSON.stringify(body),
        headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', 'X-CSRF-Token': csrf } });
    } catch (e) { if (attempt >= 8) throw new Error('서버에 연결하지 못했습니다.'); await sleep(1500 * (attempt + 1)); continue; }
    if ((r.status === 401 || r.status === 403) && attempt < 2) { await session(true); continue; }
    if ([429, 502, 503, 504].includes(r.status) && attempt < 8) { await sleep(1500 * (attempt + 1)); continue; }
    let data = null; try { data = await r.json(); } catch { /* 본문 없음 */ }
    if (!r.ok && r.status !== 409) throw new Error(data?.error || `서버 오류 HTTP ${r.status}`);
    return { status: r.status, data };
  }
}

/** 파일 하나의 다음 조각을 올린다. 서버가 가진 크기와 다르면 서버 기준으로 맞춘다. 올라간 뒤의 크기를 돌려준다. */
async function push(upload, file, offset, bytes) {
  const { status, data } = await api(`/api/extensions/media-upload/chunk?upload=${upload}&file=${file}&offset=${offset}`, null, bytes);
  if (status === 409) {
    if (data.size >= offset + bytes.byteLength) return data.size;   // 응답만 잃어버린 경우: 이미 올라가 있다
    if (data.size > offset) return push(upload, file, data.size, bytes.slice(data.size - offset));
    throw new Error('서버에 올라간 내용이 어긋났습니다. 다시 저장해 주세요.');
  }
  return data.size;
}

/**
 * 미디어 서버에서 받기: 이 탭의 요청에 원래 페이지의 Referer · Origin 을 붙인다(규칙은 끝나면 지운다).
 * 장치 저장은 페이지가 받는 것처럼 쿠키 없이 먼저 받고, 거절되면 쿠키를 붙여 한 번 더 받는다. 서버로 올릴 때는 지금처럼 쿠키를 붙인다.
 * 거절되면 무엇을(what) 어느 서버가 어떤 응답으로 거절했는지 그대로 알린다.
 */
async function media(url, tries = 3, what = '영상') {
  let refused = null;
  for (const credentials of device ? ['omit', 'include'] : ['include']) {
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(url, { credentials, cache: 'no-store' });
        if (r.ok) return r;
        let said = ''; try { said = (await r.text()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120); } catch { /* 본문 없음 */ }
        throw Object.assign(new Error(`${what} 요청을 미디어 서버(${new URL(url).hostname})가 HTTP ${r.status} 로 거절했습니다` + (said ? ` · 응답: ${said}` : '')), { final: [400, 401, 403, 404, 410].includes(r.status), status: r.status });
      } catch (e) {
        if (e.final) { refused = e; break; }   // 다시 해도 같은 답: 쿠키를 바꿔 보거나 그만둔다
        if (attempt >= tries) throw e instanceof TypeError ? new Error(`${what}: 미디어 서버에 연결하지 못했습니다 (CORS 또는 네트워크).`) : e;
        await sleep(1000 * attempt);
      }
    }
  }
  throw refused;
}

async function addHeaderRule(entry) {
  const tab = await chrome.tabs.getCurrent();
  const find = (name) => Object.entries(entry.headers || {}).find(([k]) => k.toLowerCase() === name)?.[1];
  const referer = find('referer') || entry.page, origin = find('origin');
  const requestHeaders = [];
  if (referer) requestHeaders.push({ header: 'Referer', operation: 'set', value: referer });
  requestHeaders.push(origin ? { header: 'Origin', operation: 'set', value: origin } : { header: 'Origin', operation: 'remove' });
  ruleId = 1000 + (tab.id % 100000);
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId], addRules: [{ id: ruleId, priority: 1,
    action: { type: 'modifyHeaders', requestHeaders },
    condition: { tabIds: [tab.id], resourceTypes: ['xmlhttprequest'], ...(server ? { excludedRequestDomains: [new URL(server).hostname] } : {}) } }] });
}
const removeHeaderRule = () => (ruleId ? chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] }).catch(() => {}) : null);
addEventListener('pagehide', removeHeaderRule);

async function sendFile(entry) {
  const response = await media(entry.url);
  const total = Number(response.headers.get('content-length')) || 0;
  if (!total) throw new Error('미디어 서버가 파일 크기를 알려 주지 않아 올릴 수 없습니다.');
  const { data: started } = await api('/api/extensions/media-upload', { id: job, files: [{ name: 'file.mp4', size: total }] });
  const reader = response.body.getReader();
  let pending = new Uint8Array(0), sent = 0;
  const flush = async (bytes) => { sent = await push(started.upload, 0, sent, bytes); $('bar').value = sent / total; say(`올리는 중 · ${MiB(sent)} / ${MiB(total)}`); };
  for (;;) {
    const { done, value } = await reader.read();
    if (value) { const joined = new Uint8Array(pending.length + value.length); joined.set(pending); joined.set(value, pending.length); pending = joined; }
    while (pending.length >= started.chunk) { await flush(pending.slice(0, started.chunk)); pending = pending.slice(started.chunk); }
    if (done) break;
  }
  if (pending.length) await flush(pending);
  if (sent !== total) throw new Error('받은 크기가 미디어 서버가 알려 준 크기와 다릅니다.');
  await api('/api/extensions/media-upload/finish', { upload: started.upload, sizes: [sent] });
}

async function sendHls(entry) {
  say('재생 목록 읽는 중…');
  let videoUrl = entry.url, text = await (await media(videoUrl)).text(), audioUrl = null;
  const master = pickVariant(text, videoUrl);
  if (master) { videoUrl = master.video; audioUrl = master.audio; text = await (await media(videoUrl)).text(); }
  const plans = [{ name: 'v.m3u8', plan: planMedia(text, videoUrl, 'v') }];
  if (audioUrl) plans.push({ name: 'a.m3u8', plan: planMedia(await (await media(audioUrl)).text(), audioUrl, 'a') });
  const files = [];   // [{name, bytes 또는 url}] : 재생 목록 먼저, 그다음 조각과 키
  const encoder = new TextEncoder();
  for (const p of plans) files.push({ name: p.name, bytes: encoder.encode(p.plan.playlist) });
  for (const p of plans) files.push(...p.plan.files);
  const { data: started } = await api('/api/extensions/media-upload', { id: job, files: files.map((f) => ({ name: f.name, size: null })), playlists: plans.map((p) => p.name) });
  const sizes = new Array(files.length).fill(0);
  let next = 0, finished = 0, bytesSent = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= files.length) return;
      const bytes = files[index].bytes || new Uint8Array(await (await media(files[index].url)).arrayBuffer());
      if (!bytes.length) throw new Error('빈 조각을 받았습니다.');
      for (let offset = 0; offset < bytes.length;) offset = await push(started.upload, index, offset, bytes.slice(offset, offset + started.chunk));
      sizes[index] = bytes.length; bytesSent += bytes.length; finished++;
      $('bar').value = finished / files.length; say(`조각 ${finished} / ${files.length} · ${MiB(bytesSent)} 올림`);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));   // 조각 4개씩 동시에
  await api('/api/extensions/media-upload/finish', { upload: started.upload, sizes });
}

// ---- 장치에 저장 ----
/** 응답을 끝까지 받아 Blob 으로. 32 MiB 마다 Blob 으로 접어 두어(브라우저가 디스크로 넘긴다) 큰 파일도 메모리에 쌓이지 않게 한다. */
async function collect(response, onBytes) {
  const reader = response.body.getReader(), folded = []; let loose = [], held = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (value) { loose.push(value); held += value.length; onBytes(value.length); }
    if (held >= 32 * 1048576 || (done && loose.length)) { folded.push(new Blob(loose)); loose = []; held = 0; }
    if (done) return new Blob(folded);
  }
}

function deviceName(entry, ext) {
  const base = String(entry.name || entry.title || '영상').replace(/\.(mp4|m3u8|ts|webm|mkv|mov)$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || '영상';
  return base + '.' + ext;
}

/** 다운로드 폴더에 넣는다. 확장의 다운로드 기능이 없는 브라우저에서는 링크를 누른 것처럼 저장한다. */
async function keep(blob, filename) {
  const url = URL.createObjectURL(blob);   // 이 탭이 열려 있는 동안만 산다: 저장이 끝나기 전에 지우지 않는다
  if (chrome.downloads?.download) {
    try {
      const id = await chrome.downloads.download({ url, filename, saveAs: false });
      await new Promise((resolve, reject) => {
        const watch = (change) => {
          if (change.id !== id || !change.state) return;
          if (change.state.current === 'complete') { chrome.downloads.onChanged.removeListener(watch); resolve(); }
          if (change.state.current === 'interrupted') { chrome.downloads.onChanged.removeListener(watch); reject(new Error('브라우저가 저장을 중단했습니다.')); }
        };
        chrome.downloads.onChanged.addListener(watch);
      });
      return;
    } catch (e) { if (e.message === '브라우저가 저장을 중단했습니다.') throw e; }   // 기능이 없거나 거절: 아래 방법으로
  }
  const link = document.createElement('a'); link.href = url; link.download = filename; document.body.append(link); link.click();
}

/**
 * 네이버: 재생 목록이 열리지 않을 때 -000000.ts 부터 번호 순서대로 받는다. 서버가 "없다"고 답하는 번호가 끝이다.
 * 4개씩 함께 받고, 처음부터 거절되면 재생 목록이 거절된 이유와 함께 알린다.
 */
async function deviceNaverPieces(entry, listError) {
  const parts = []; let got = 0, end = '';
  for (let index = 0; !end; index += 4) {
    const batch = await Promise.all([0, 1, 2, 3].map(async (step) => {
      try { return await (await media(naverSegmentUrl(entry.url, index + step), 3, `조각 ${index + step + 1}`)).blob(); }
      catch (e) { if (e.final) return e; throw e; }
    }));
    for (const piece of batch) {
      if (piece instanceof Error) { end = `HTTP ${piece.status}`; if (!parts.length) throw new Error(`${listError.message} / ${piece.message}`); break; }
      if (!piece.size) throw new Error('빈 조각을 받았습니다.');
      parts.push(piece); got += piece.size;
    }
    say(`조각 ${parts.length}개 · ${MiB(got)} 받음 (재생 목록 없이 번호 순서로)`);
  }
  return { blob: new Blob(parts, { type: 'video/mp2t' }), name: deviceName(entry, 'ts'), note: ` · 조각 ${parts.length}개(끝 ${end})` };
}

async function deviceFile(entry) {
  const response = await media(entry.url, 3, '영상 파일');
  const total = Number(response.headers.get('content-length')) || 0; let got = 0;
  const blob = await collect(response, (n) => { got += n; if (total) $('bar').value = got / total; say(`받는 중 · ${MiB(got)}${total ? ' / ' + MiB(total) : ''}`); });
  if (total && got !== total) throw new Error('받은 크기가 미디어 서버가 알려 준 크기와 다릅니다.');
  const ext = ((new URL(entry.url).pathname.match(/\.(mp4|webm|mkv|mov|flv|mp3|m4a)$/i) || [])[1] || 'mp4').toLowerCase();
  return { blob, name: deviceName(entry, ext) };
}

/** HLS: 조각을 순서대로 이어 붙인다. 브라우저에는 mp4 로 바꾸는 도구가 없어 .ts(조각이 mp4 꼴이면 .mp4)로 저장한다. */
async function deviceHls(entry) {
  say('재생 목록 읽는 중…');
  let videoUrl = entry.url, text;
  try { text = await (await media(videoUrl, 3, '재생 목록')).text(); }
  catch (e) { if (naverSegmentUrl(videoUrl, 0)) return deviceNaverPieces(entry, e); throw e; }
  const master = pickVariant(text, videoUrl);
  if (master) {
    if (master.audio) throw new Error('소리가 따로 오는 영상은 장치에 바로 저장할 수 없습니다. "서버에 저장"을 쓰세요.');
    videoUrl = master.video; text = await (await media(videoUrl)).text();
  }
  if (/^#EXT-X-KEY:(?!.*METHOD=NONE)/m.test(text)) throw new Error('암호화된 영상은 장치에 바로 저장할 수 없습니다. "서버에 저장"을 쓰세요.');
  const files = planMedia(text, videoUrl, 'v').files, parts = new Array(files.length);
  let next = 0, finished = 0, got = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= files.length) return;
      parts[index] = await (await media(files[index].url, 3, `조각 ${index + 1}`)).blob();
      if (!parts[index].size) throw new Error('빈 조각을 받았습니다.');
      got += parts[index].size; finished++;
      $('bar').value = finished / files.length; say(`조각 ${finished} / ${files.length} · ${MiB(got)} 받음`);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  const ext = files.some((f) => /^vi\d/.test(f.name)) ? 'mp4' : files.every((f) => f.name.endsWith('.aac')) ? 'aac' : 'ts';
  return { blob: new Blob(parts, { type: ext === 'ts' ? 'video/mp2t' : ext === 'aac' ? 'audio/aac' : 'video/mp4' }), name: deviceName(entry, ext) };
}

if (device) (async () => {
  try {
    $('about').textContent = '이 브라우저가 영상을 받아 다운로드 폴더에 저장합니다. 끝날 때까지 이 탭을 닫지 마세요.';
    const key = 'device:' + device, entry = (await chrome.storage.session.get(key))[key];
    if (!entry) throw new Error('저장할 영상 정보를 찾지 못했습니다. 팝업에서 다시 눌러 주세요.');
    $('name').textContent = entry.name || entry.title || '영상';
    try { await addHeaderRule(entry); } catch (e) { console.warn('Referer 규칙을 넣지 못했습니다', e); }
    const { blob, name, note = '' } = entry.kind === 'hls' ? await deviceHls(entry) : await deviceFile(entry);
    say(`저장하는 중 · ${MiB(blob.size)}`);
    await keep(blob, name);
    await chrome.storage.session.remove(key);
    $('bar').value = 1; say(`장치에 저장했습니다 · ${name} (${MiB(blob.size)}${note}). 다운로드 폴더를 확인하세요. 저장이 끝난 뒤 이 탭을 닫아도 됩니다.`, 'ok');
  } catch (e) { say('저장 실패: ' + e.message, 'bad'); }
  finally { await removeHeaderRule(); }
})();
else (async () => {
  let ok = false;
  try {
    const { media: watched = {} } = await chrome.storage.local.get('media');
    const entry = watched[job];
    if (!entry) throw new Error('이 전송의 정보를 찾지 못했습니다. 팝업에서 다시 저장해 주세요.');
    $('name').textContent = entry.name || entry.title || '영상';
    await session(false);
    try { await addHeaderRule(entry); } catch (e) { console.warn('Referer 규칙을 넣지 못했습니다', e); }   // 없어도 받히는 사이트가 많다
    if (entry.kind === 'hls') await sendHls(entry); else await sendFile(entry);
    ok = true;
    $('bar').value = 1; say('서버로 올렸습니다. 서버가 파일을 정리하면 알림이 옵니다. 이 탭은 닫아도 됩니다.', 'ok');
  } catch (e) { say('전송 실패: ' + e.message, 'bad'); }
  finally {
    await removeHeaderRule();
    chrome.runtime.sendMessage({ type: 'transferred', id: job, ok }).catch(() => {});
  }
})();
