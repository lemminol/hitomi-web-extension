const test = require('node:test');
const assert = require('node:assert');
const { classify, keepHeaders, hostBlocked, naverPlayback, pickNaver, naverSegmentList, naverSegmentUrl, scanResources } = require('../detect.js');
const { pickVariant, planMedia } = require('../hlsplan.js');

const response = (url, headers, statusCode = 200) => ({ url, statusCode, responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })) });

test('what counts as a video', () => {
  assert.deepEqual(classify(response('https://cdn.x/a/master.m3u8?t=1', { 'Content-Type': 'application/vnd.apple.mpegURL; charset=utf-8' })), { kind: 'hls', name: 'master.m3u8', size: 0, type: 'application/vnd.apple.mpegurl' });
  assert.equal(classify(response('https://cdn.x/a/list.m3u8', { 'content-type': 'text/plain' })).kind, 'hls');
  assert.equal(classify(response('https://cdn.x/a/master.txt', { 'content-type': 'text/plain' })).kind, 'hls');
  assert.equal(classify(response('https://cdn.x/a/notes.txt', { 'content-type': 'text/plain' })), null);
  const file = classify(response('https://cdn.x/v/clip%20one.mp4', { 'content-type': 'video/mp4', 'content-range': 'bytes 0-99/5000000', 'content-length': '100' }, 206));
  assert.deepEqual([file.kind, file.name, file.size], ['file', 'clip one.mp4', 5000000]);
  assert.equal(classify(response('https://cdn.x/v/small.mp4', { 'content-type': 'video/mp4', 'content-length': '2000' })), null, 'under the size limit');
  assert.equal(classify(response('https://cdn.x/v/small.mp4', { 'content-type': 'video/mp4', 'content-length': '2000' }), 1000).kind, 'file');
  assert.equal(classify(response('https://cdn.x/get?id=1', { 'content-type': 'application/octet-stream' })), null);
  assert.equal(classify(response('https://cdn.x/get/movie.mkv', { 'content-type': 'application/octet-stream', 'content-length': '9000000' })).kind, 'file');
  assert.equal(classify(response('https://cdn.x/seg/00012.ts', { 'content-type': 'video/mp2t', 'content-length': '900000' })), null, 'HLS segments are not listed');
  assert.equal(classify(response('https://cdn.x/seg/12.m4s', { 'content-type': 'video/mp4', 'content-length': '900000' })), null);
  assert.equal(classify(response('https://cdn.x/v/clip.mp4', { 'content-type': 'video/mp4' }, 403)), null);
  assert.equal(classify(response('https://cdn.x/page.mp4', { 'content-type': 'text/html' })), null);
  assert.equal(classify(response('https://cdn.x/dl', { 'content-type': 'video/mp4', 'content-disposition': "attachment; filename*=UTF-8''%EC%98%81%EC%83%81.mp4" })).name, '영상.mp4');
  assert.equal(classify(response('https://cdn.x/dl', { 'content-type': 'video/mp4', 'content-disposition': 'attachment; filename="my clip.mp4"' })).name, 'my clip.mp4');
});

test('which request headers are sent on, and blocked sites', () => {
  const kept = keepHeaders([{ name: 'Cookie', value: 'a=1' }, { name: 'Referer', value: 'https://site/' }, { name: 'Range', value: 'bytes=0-' },
    { name: 'Sec-Fetch-Mode', value: 'cors' }, { name: 'Accept', value: '*/*' }, { name: 'User-Agent', value: 'UA' }, { name: 'X-Token', value: 't' }]);
  assert.deepEqual(kept, { Cookie: 'a=1', Referer: 'https://site/', 'User-Agent': 'UA', 'X-Token': 't' });
  assert.equal(hostBlocked('https://ads.example.com/a.mp4', ['example.com']), true);
  assert.equal(hostBlocked('https://notexample.com/a.mp4', ['example.com']), false);
});

test('master playlist: best picture, its own sound track', () => {
  const master = ['#EXTM3U', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="ko",DEFAULT=YES,URI="audio/ko.m3u8"', '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="other",URI="audio/x.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"', '360/list.m3u8', '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,AUDIO="aud"', '1080/list.m3u8'].join('\n');
  assert.deepEqual(pickVariant(master, 'https://cdn.x/v/master.m3u8'), { video: 'https://cdn.x/v/1080/list.m3u8', audio: 'https://cdn.x/v/audio/ko.m3u8' });
  assert.equal(pickVariant('#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST', 'https://cdn.x/v/list.m3u8'), null);
});

test('media playlist becomes local file names only', () => {
  const text = ['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.x/k?id=1",IV=0x01', '#EXTINF:4,', 'seg/0.png?sig=a', '#EXTINF:4,', '/abs/1.ts', '#EXT-X-ENDLIST'].join('\n');
  const plan = planMedia(text, 'https://cdn.x/v/1080/list.m3u8', 'v');
  assert.deepEqual(plan.files, [{ name: 'vk0.key', url: 'https://keys.x/k?id=1' }, { name: 'vs0.ts', url: 'https://cdn.x/v/1080/seg/0.png?sig=a' }, { name: 'vs1.ts', url: 'https://cdn.x/abs/1.ts' }]);
  assert.equal(plan.playlist, '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI="vk0.key",IV=0x01\n#EXTINF:4,\nvs0.ts\n#EXTINF:4,\nvs1.ts\n#EXT-X-ENDLIST\n');
  const ranged = planMedia('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-BYTERANGE:100@0\nall.m4s\n#EXT-X-BYTERANGE:100@100\nall.m4s\n#EXT-X-ENDLIST', 'https://cdn.x/a.m3u8', 'a');
  assert.deepEqual(ranged.files.map((f) => f.name), ['ai0.mp4', 'as0.m4s'], 'one address, fetched once');
  assert.throws(() => planMedia('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST', 'https://cdn.x/a.m3u8', 'v'), /DRM/);
  assert.throws(() => planMedia('#EXTM3U\n#EXTINF:4,\na.ts', 'https://cdn.x/a.m3u8', 'v'), /생방송/);
  // 재생 목록 주소의 인증 값: 이름만 적힌 같은 서버의 조각에 붙는다. 자기 값이 있는 조각과 다른 서버의 주소는 그대로.
  const signed = planMedia('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.x/k"\n#EXTINF:4,\nid-000000.ts\n#EXTINF:4,\nid-000001.ts?own=1\n#EXT-X-ENDLIST', 'https://b01-kr-naver-vod.pstatic.net/a/hls/id.m3u8?_lsu_sa_=abc', 'v');
  assert.deepEqual(signed.files.map((f) => f.url), ['https://keys.x/k', 'https://b01-kr-naver-vod.pstatic.net/a/hls/id-000000.ts?_lsu_sa_=abc', 'https://b01-kr-naver-vod.pstatic.net/a/hls/id-000001.ts?own=1']);
  assert.equal(pickVariant('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n720/list.m3u8', 'https://cdn.x/m.m3u8?t=9').video, 'https://cdn.x/720/list.m3u8?t=9');
});

test('naver player: the playback document gives the highest quality, whatever it is called', () => {
  assert.equal(naverPlayback('https://apis.naver.com/neonplayer/vodplay/v3/playback/2563A579666F4295?key=K&sid=5'), true);
  assert.equal(naverPlayback('https://apis.naver.com/rmcnmv/rmcnmv/PlayCount.json?vid=1'), false);
  assert.equal(naverPlayback('https://evil.example/neonplayer/vodplay/v3/playback/2563A579'), false);
  const rep = (id, w, h, bw, inner, extra = '') => `<Representation id="${id}" bandwidth="${bw}" width="${w}" height="${h}" frameRate="30" codecs="avc1"${extra}><nvod:Label kind="resolution">${h}</nvod:Label>${inner}</Representation>`;
  const pd = (name) => `<BaseURL>https://b01-kr-naver-vod.pstatic.net/cafe/VID/pd/1/${name}.mp4?_lsu_sa_=TOKEN&amp;ratio=280</BaseURL>`;
  const hls = (id) => ` nvod:m3u="https://b01-kr-naver-vod.pstatic.net/cafe/hls/${id}.m3u8?_lsu_sa_=TOKEN"`;
  const segments = '<BaseURL>https://b01-kr-naver-vod.pstatic.net/cafe/hls/</BaseURL><SegmentTemplate media="$RepresentationID$-$Number%06d$.ts?_lsu_sa_=TOKEN" startNumber="0"/>';
  const doc = (mp4, lists) => `<?xml version="1.0"?><MPD mediaPresentationDuration="PT3M18.891S"><Period><AdaptationSet maxHeight="720" mimeType="video/mp4">${mp4}</AdaptationSet>`
    + `<AdaptationSet mimeType="video/mp2t" nvod:m3u="https://b01-kr-naver-vod.pstatic.net/cafe/hls/master.m3u8?_lsu_sa_=TOKEN">${lists}</AdaptationSet></Period></MPD>`;
  // What the cafe returned: 480p, 720p and 270p, each as one mp4 and as HLS. The mp4 of the tallest wins.
  const seen = pickNaver(doc(rep('PD_480P_01', 854, 480, 470000, pd('a')) + rep('PD_720P_01', 1280, 720, 599000, pd('b')) + rep('PD_270P_01', 480, 270, 268000, pd('c')),
    rep('u1', 854, 480, 470000, segments, hls('u1')) + rep('u2', 1280, 720, 599000, segments, hls('u2'))));
  assert.deepEqual(seen, { kind: 'file', url: 'https://b01-kr-naver-vod.pstatic.net/cafe/VID/pd/1/b.mp4?_lsu_sa_=TOKEN&ratio=280', height: 720, width: 1280, bandwidth: 599000, seconds: 199 });
  // A quality nobody listed here by name (4K), and one that exists only as HLS: still the tallest.
  assert.equal(pickNaver(doc(rep('PD_1080P_01', 1920, 1080, 3000000, pd('f')) + rep('PD_2160P_01', 3840, 2160, 9000000, pd('k')) + rep('PD_720P_01', 1280, 720, 599000, pd('b')), '')).height, 2160);
  const onlyList = pickNaver(doc(rep('PD_720P_01', 1280, 720, 599000, pd('b')), rep('u9', 1920, 1080, 3000000, segments, hls('u9'))));
  assert.deepEqual([onlyList.kind, onlyList.height, onlyList.url], ['hls', 1080, 'https://b01-kr-naver-vod.pstatic.net/cafe/hls/u9.m3u8?_lsu_sa_=TOKEN']);
  assert.equal(pickNaver(doc(rep('a', 1280, 720, 500000, pd('lo')) + rep('b', 1280, 720, 900000, pd('hi')), '')).url.includes('/hi.mp4'), true, 'same size: the higher bitrate');
  // The same content as JSON, and things that are not a playback document.
  const json = JSON.stringify({ period: [{ adaptationSet: [{ representation: [{ width: 854, height: 480, bandwidth: 1, baseURL: [{ value: 'https://v.pstatic.net/a.mp4?t=1' }] },
    { width: 1920, height: 1080, bandwidth: 2, baseURL: [{ value: 'https://v.pstatic.net/b.mp4?t=1' }], otherAttributes: { m3u: 'https://v.pstatic.net/b.m3u8' } }] }] }] });
  assert.deepEqual([pickNaver(json).height, pickNaver(json).url], [1080, 'https://v.pstatic.net/b.mp4?t=1']);
  for (const junk of ['', '<html>로그인</html>', '{"error":1}', '{broken', doc('', ''), doc(rep('x', 1280, 720, 1, '<BaseURL>javascript:alert(1)//.mp4</BaseURL>'), '')]) assert.equal(pickNaver(junk), null);
});

test('naver player: a playing segment gives the playlist of that quality', () => {
  const piece = 'https://b01-kr-naver-vod.pstatic.net/cafe/a/read/v2/VOD_ALPHA/cafe_2026_12_02_3040/hls/f65ff262-ee0b-11f1-a791-80615f0bce9c-000017.ts?_lsu_sa_=TOKEN';
  assert.deepEqual(naverSegmentList(piece), { id: 'f65ff262-ee0b-11f1-a791-80615f0bce9c',
    url: 'https://b01-kr-naver-vod.pstatic.net/cafe/a/read/v2/VOD_ALPHA/cafe_2026_12_02_3040/hls/f65ff262-ee0b-11f1-a791-80615f0bce9c.m3u8?_lsu_sa_=TOKEN' });
  assert.equal(naverSegmentList(piece.replace('000017', '000000')).url, naverSegmentList(piece).url, 'every segment of one quality gives the same list');
  for (const other of [piece.replace('?_lsu_sa_=TOKEN', ''), piece.replace('b01-kr-naver-vod.pstatic.net', 'cdn.example'), piece.replace('naver-vod.pstatic.net', 'naver-vod.pstatic.net.evil.example'),
    piece.replace('https:', 'http:'), piece.replace('/hls/', '/pd/'), piece.replace('.ts', '.mp4'), 'not a url']) assert.equal(naverSegmentList(other), null, other);
});

test('what a page loaded: the quality playing now, the playback document, other media', () => {
  const seg = (id, n) => `https://b01-kr-naver-vod.pstatic.net/cafe/hls/${id}-00000${n}.ts?_lsu_sa_=T`;
  const low = 'e8f4bc17-ee0b-11f1-b58f-a0369ffdad7c', high = 'f65ff262-ee0b-11f1-a791-80615f0bce9c';
  const found = scanResources(['https://ca-fe.pstatic.net/app.js', 'https://apis.naver.com/neonplayer/vodplay/v3/playback/2563A579?key=K', seg(low, 0), seg(low, 1), seg(high, 2), seg(high, 3),
    'https://cdn.x/ad/intro.mp4?x=1', 'https://cdn.x/ad/intro.mp4?x=1', 'https://cdn.x/live/master.m3u8', 'https://cdn.x/pic.jpg', 'javascript:void(0)//a.mp4', null]);
  assert.equal(found.playing.id, high, 'the quality switched to last');
  assert.equal(found.playback, 'https://apis.naver.com/neonplayer/vodplay/v3/playback/2563A579?key=K');
  assert.deepEqual(found.media, [{ kind: 'file', url: 'https://cdn.x/ad/intro.mp4?x=1', name: 'intro.mp4' }, { kind: 'hls', url: 'https://cdn.x/live/master.m3u8', name: 'master.m3u8' }]);
  assert.deepEqual(scanResources([]), { playing: null, playback: '', media: [] });
});

test('naver player: segments by number when the playlist does not open', () => {
  const piece = 'https://b01-kr-naver-vod.pstatic.net/cafe/a/hls/f65ff262-ee0b-11f1-a791-80615f0bce9c-000017.ts?_lsu_sa_=TOKEN';
  const list = naverSegmentList(piece).url;
  assert.equal(naverSegmentUrl(list, 17), piece, 'the way back from the playlist address');
  assert.equal(naverSegmentUrl(list, 0), piece.replace('000017', '000000'));
  assert.equal(naverSegmentUrl(list, 123456).includes('-123456.ts?_lsu_sa_=TOKEN'), true);
  for (const bad of [[list, -1], [list, 1.5], [list, 1000000], ['https://cdn.example/hls/f65ff262-ee0b-11f1-a791-80615f0bce9c.m3u8', 0], [piece, 0], ['x', 0]]) assert.equal(naverSegmentUrl(...bad), null);
});
