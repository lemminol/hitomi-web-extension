// 영상 감지 판별 (순수 함수 · background.js 와 node 테스트가 같이 씀).
// 기준: 응답 Content-Type 과 주소의 확장자. HLS 조각(.ts · .m4s)은 목록을 뒤덮으므로 뺀다.
const MEDIA_EXT = { m3u8: 'hls', m3u: 'hls', mp4: 'file', webm: 'file', mkv: 'file', flv: 'file', mov: 'file', avi: 'file', '3gp': 'file', mp3: 'file', wav: 'file', ogg: 'file' };
const HLS_TYPES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];
const SEGMENT_TYPES = ['video/mp2t', 'video/iso.segment', 'audio/aac', 'audio/aacp'];
// 서버(또는 브라우저)가 스스로 붙이는 헤더와 조각 요청용 헤더는 보내지 않는다. 나머지(Cookie · Referer · Origin · User-Agent …)는 받을 때 다시 붙인다.
const DROP_HEADERS = ['range', 'content-length', 'content-type', 'accept-encoding', 'accept', 'accept-language', 'host', 'connection', 'if-range', 'if-none-match', 'if-modified-since'];

function headerValue(headers, name) {
  const found = (headers || []).find((h) => h.name.toLowerCase() === name);
  return found ? (found.value || '') : '';
}

/** 응답 하나가 저장할 만한 영상·소리인지. {kind: 'hls'|'file', name, size, type} 또는 null. */
function classify(details, minBytes = 500 * 1024) {
  if (details.statusCode < 200 || details.statusCode > 300) return null;
  let address;
  try { address = new URL(details.url); } catch { return null; }
  if (!/^https?:$/.test(address.protocol)) return null;
  const type = headerValue(details.responseHeaders, 'content-type').split(';')[0].trim().toLowerCase();
  let last = address.pathname.split('/').pop() || '';
  try { last = decodeURIComponent(last); } catch { /* 깨진 % 표기: 그대로 */ }
  const ext = ((last.match(/\.([a-z0-9]{2,4})$/i) || [])[1] || '').toLowerCase();
  if (SEGMENT_TYPES.includes(type) || ext === 'ts' || ext === 'm4s') return null;
  let kind = null;
  if (HLS_TYPES.includes(type)) kind = 'hls';
  else if (type.startsWith('video/') || type.startsWith('audio/')) kind = 'file';
  else if (type === 'text/plain' && last === 'master.txt') kind = 'hls';
  else if (MEDIA_EXT[ext] && !type.startsWith('text/html') && !type.startsWith('image/')) kind = MEDIA_EXT[ext];   // octet-stream 이나 틀린 종류로 주는 서버
  if (!kind) return null;
  const range = headerValue(details.responseHeaders, 'content-range').match(/\/(\d+)\s*$/);
  const size = range ? Number(range[1]) : Number(headerValue(details.responseHeaders, 'content-length')) || 0;
  if (kind === 'file' && size && size < minBytes) return null;
  const disposition = headerValue(details.responseHeaders, 'content-disposition');
  let name = '';
  const star = disposition.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/);
  if (star) { try { name = decodeURIComponent(star[1].trim()); } catch { /* 아래로 */ } }
  if (!name) name = ((disposition.match(/filename\s*=\s*"([^"]*)"/) || disposition.match(/filename\s*=\s*([^;]+)/) || [])[1] || '').trim();
  return { kind, name: (name || last).slice(0, 200), size, type };
}

/** 요청 헤더 배열 → 받을 때 다시 붙일 것만 남긴 객체. */
function keepHeaders(requestHeaders) {
  const kept = {};
  for (const h of requestHeaders || []) {
    const name = h.name.toLowerCase();
    if (DROP_HEADERS.includes(name) || name.startsWith('sec-') || name.startsWith('proxy-') || typeof h.value !== 'string') continue;
    kept[h.name] = h.value;
  }
  return kept;
}

function hostBlocked(url, blocked) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return (blocked || []).some((b) => host === b || host.endsWith('.' + b));
}

// ---- 네이버 플레이어 (카페 · 블로그 · 네이버 TV) ----
// 이 플레이어는 재생 목록(.m3u8)을 받지 않는다: 재생 정보 문서 하나에 화질별 mp4 · HLS 주소가 들어 있고, 곧바로 .ts 조각을 받는다.
// 그래서 위의 판별로는 아무것도 잡히지 않는다. 재생 정보 요청을 알아보고, 그 문서에서 가장 높은 화질을 고른다.
function naverPlayback(url) {
  try { const u = new URL(url); return u.hostname === 'apis.naver.com' && /^\/neonplayer\/vodplay\/v\d+\/playback\/[0-9A-Za-z]+$/.test(u.pathname); } catch { return false; }
}

const unescapeXml = (s) => s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" })[n]);
const xmlAttr = (tag, name) => { const m = tag.match(new RegExp('[\\s:]' + name + '="([^"]*)"')); return m ? unescapeXml(m[1]) : ''; };
const better = (a, b) => !b || a.height > b.height || (a.height === b.height && (a.bandwidth > b.bandwidth || (a.bandwidth === b.bandwidth && a.kind === 'file' && b.kind !== 'file')));

/**
 * 재생 정보 문서(XML MPD, 또는 같은 내용의 JSON)에서 가장 높은 화질 하나: {kind: 'file'|'hls', url, height, width, bandwidth, seconds} 또는 null.
 * 화질 이름을 정해 두지 않고 세로 크기로 고르므로 1080p · 4K 가 생기면 그대로 그것이 뽑힌다. 같은 화질이면 통짜 mp4 를 HLS 보다 앞세운다.
 */
function pickNaver(text) {
  let best = null, seconds = 0;
  const offer = (o) => { if (/^https:\/\//.test(o.url) && better(o, best)) best = o; };
  const trimmed = String(text || '').trim();
  if (trimmed.startsWith('{')) {
    // shortcut: JSON 모양(v1 · v2 로 알려진 것)은 실제 응답으로 확인하지 못했다. 안 잡히면 그 응답을 보고 고친다.
    let data; try { data = JSON.parse(trimmed); } catch { return null; }
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      const size = { height: Number(node.height) || 0, width: Number(node.width) || 0, bandwidth: Number(node.bandwidth) || 0 };
      if (size.height) {
        for (const base of [].concat(node.baseURL || node.BaseURL || [])) { const url = typeof base === 'string' ? base : base && base.value; if (/\.mp4(\?|$)/.test(url || '')) offer({ kind: 'file', url, ...size }); }
        const list = (node.otherAttributes && node.otherAttributes.m3u) || node.m3u; if (typeof list === 'string') offer({ kind: 'hls', url: list, ...size });
      }
      Object.values(node).forEach(walk);
    };
    walk(data);
  } else {
    const duration = trimmed.match(/mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"/);
    if (duration) seconds = Math.round((Number(duration[1]) || 0) * 3600 + (Number(duration[2]) || 0) * 60 + (Number(duration[3]) || 0));
    for (const m of trimmed.matchAll(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g)) {
      const tag = ' ' + m[1], size = { height: Number(xmlAttr(tag, 'height')) || 0, width: Number(xmlAttr(tag, 'width')) || 0, bandwidth: Number(xmlAttr(tag, 'bandwidth')) || 0 };
      if (!size.height) continue;
      const base = (m[2].match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1], list = xmlAttr(tag, 'm3u');
      if (base && /\.mp4(\?|$)/.test(unescapeXml(base.trim()))) offer({ kind: 'file', url: unescapeXml(base.trim()), ...size });
      if (list) offer({ kind: 'hls', url: list, ...size });
    }
  }
  return best && { ...best, seconds };
}

/**
 * 네이버 영상 서버의 조각 주소(…/hls/<번호>-000012.ts?인증값) → 그 화질의 재생 목록 {id, url}, 아니면 null.
 * 재생 목록은 조각과 같은 인증 값을 쓴다. 재생 정보를 다시 받지 못한 브라우저에서도 지켜본 요청만으로 재생 중인 화질을 받을 수 있다.
 */
function naverSegmentList(url) {
  let u; try { u = new URL(url); } catch { return null; }
  const m = u.pathname.match(/^(.*\/hls\/)([0-9a-f-]{20,})-\d{6}\.ts$/i);
  if (u.protocol !== 'https:' || !/(^|[.-])naver-vod\.(pstatic\.net|akamaized\.net)$/.test(u.hostname) || !m || !u.searchParams.get('_lsu_sa_')) return null;
  return { id: m[2], url: u.origin + m[1] + m[2] + '.m3u8' + u.search };
}

/**
 * 페이지가 불러온 주소 목록(Resource Timing)에서 받을 만한 것: 요청을 지켜볼 수 없는 브라우저(휴대폰)에서 쓴다.
 * {playing: 가장 최근에 받은 네이버 조각의 재생 목록 {id, url} | null, playback: 네이버 재생 정보 주소 | '', media: 그 밖의 재생 목록 · 영상 파일 [{kind, url, name}]}
 */
function scanResources(names) {
  let playing = null, playback = '';
  const media = [], seen = new Set();
  for (const name of names || []) {
    if (typeof name !== 'string') continue;
    const piece = naverSegmentList(name);
    if (piece) { playing = piece; continue; }   // 뒤에 나온 것이 지금 재생 중인 화질
    if (naverPlayback(name)) { playback = name; continue; }
    let u; try { u = new URL(name); } catch { continue; }
    const ext = ((u.pathname.match(/\.([a-z0-9]{2,4})$/i) || [])[1] || '').toLowerCase();
    if (!/^https?:$/.test(u.protocol) || !['m3u8', 'mp4', 'webm'].includes(ext) || seen.has(name)) continue;
    seen.add(name);
    let last = u.pathname.split('/').pop(); try { last = decodeURIComponent(last); } catch { /* 그대로 */ }
    media.push({ kind: ext === 'm3u8' ? 'hls' : 'file', url: name, name: last.slice(0, 200) });
  }
  return { playing, playback, media: media.slice(-10) };
}

/** naverSegmentList 가 만든 재생 목록 주소 → 그 화질의 n번째 조각 주소(재생 목록이 열리지 않을 때 조각을 차례로 받는다). 아니면 null. */
function naverSegmentUrl(listUrl, index) {
  let u; try { u = new URL(listUrl); } catch { return null; }
  if (!/(^|[.-])naver-vod\.(pstatic\.net|akamaized\.net)$/.test(u.hostname) || !/\/hls\/[0-9a-f-]{20,}\.m3u8$/i.test(u.pathname) || !Number.isInteger(index) || index < 0 || index > 999999) return null;
  return u.origin + u.pathname.replace(/\.m3u8$/i, '-' + String(index).padStart(6, '0') + '.ts') + u.search;
}

if (typeof module !== 'undefined') module.exports = { classify, keepHeaders, hostBlocked, naverPlayback, pickNaver, naverSegmentList, naverSegmentUrl, scanResources };
