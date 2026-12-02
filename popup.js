// 툴바 팝업: 이 탭에서 감지한 영상 목록. 고른 것을 서버에 보낸다(서버가 먼저 받고, 못 받으면 브라우저가 받아 올린다).
const $ = (id) => document.getElementById(id);
const size = (n) => (n >= 1 << 30 ? (n / (1 << 30)).toFixed(2) + ' GB' : n >= 1 << 20 ? (n / (1 << 20)).toFixed(1) + ' MB' : n ? Math.ceil(n / 1024) + ' KB' : '');

$('options').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });

(async () => {
  const { detect, server, blocked = [] } = await chrome.storage.local.get(['detect', 'server', 'blocked']);
  // ?tab= 은 팝업을 탭으로 열어 볼 때(시험) 대상 탭을 정한다.
  const forced = Number(new URLSearchParams(location.search).get('tab'));
  const [tab] = forced ? [await chrome.tabs.get(forced)] : await chrome.tabs.query({ active: true, currentWindow: true });
  const key = 'tab:' + tab?.id;
  let list = tab ? ((await chrome.storage.session.get(key))[key] || []) : [];
  if (!server) return empty('먼저 설정에서 서버 주소와 계정을 넣으세요.');
  if (!detect) return empty("영상 감지가 꺼져 있습니다. 설정에서 '영상 감지 사용'을 켜면 페이지의 영상이 여기에 모입니다.");
  const allSites = await chrome.permissions.contains({ origins: ['*://*/*'] }).catch(() => false);
  const seen = tab ? ((await chrome.storage.session.get('seen:' + tab.id))['seen:' + tab.id] || 0) : 0;
  // 요청을 지켜보지 못하는 브라우저(휴대폰)나 권한이 없는 때: 페이지에게 지금까지 불러온 주소를 직접 묻는다. 아이콘을 누른 탭이라 권한 없이 된다.
  let asked = '';
  if (tab && /^https?:/.test(tab.url || '') && !list.some((item) => String(item.key || '').startsWith('naver:'))) {
    try {
      const frames = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () => {
        const names = performance.getEntriesByType('resource').map((e) => e.name);
        try { performance.setResourceTimingBufferSize(3000); } catch { /* 늘리지 못해도 그대로 */ }   // 조각이 목록에서 밀려나지 않게
        return names.slice(-1500);
      } });
      const found = scanResources(frames.flatMap((f) => f.result || []));
      const origin = new URL(tab.url).origin, title = (tab.title || '영상').replace(/\s*[:|-]\s*네이버\s*(카페|블로그|TV)\s*$/, '').replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 120) || '영상';
      const headers = { Referer: origin + '/', Origin: origin, 'User-Agent': navigator.userAgent };
      if (found.playback && allSites) {   // 최고 화질: 재생 정보를 받을 권한이 있을 때만
        await chrome.runtime.sendMessage({ type: 'naver', tabId: tab.id, url: found.playback, page: tab.url });
        list = (await chrome.storage.session.get(key))[key] || [];
      }
      if (found.playing && !list.some((item) => String(item.key || '').startsWith('naver')))
        list.push({ kind: 'hls', name: title + '.mp4', size: 0, type: '네이버 · 재생 중인 화질', url: found.playing.url, headers, page: tab.url, title, at: Date.now(), key: 'naver-playing:' + found.playing.id });
      if (!seen) for (const m of found.media) if (!list.some((item) => item.url === m.url)) list.push({ ...m, size: 0, type: '페이지에서 찾음', headers, page: tab.url, title, at: Date.now() });
      asked = '페이지에서 찾음 ' + (found.playing ? '네이버 조각 있음' : found.playback ? '네이버 재생 정보만 있음(영상을 재생한 채 몇 초 뒤 다시 열어 보세요)' : '없음');
    } catch (e) { asked = '페이지에 물어보지 못함(' + (e?.message || e).slice(0, 80) + ')'; }
  }
  const why = tab ? (await chrome.storage.session.get('note:' + tab.id))['note:' + tab.id] : '';
  $('why').hidden = false;
  $('why').textContent = (why ? why + '\n' : '') + `확장 ${chrome.runtime.getManifest().version} · 사이트 권한 ${allSites ? '있음' : '없음'} · 이 탭에서 본 요청 ${seen}개` + (asked ? ' · ' + asked : '');
  if (!allSites) {
    const grant = document.createElement('button'); grant.textContent = '모든 사이트 접근 권한 허용'; grant.style.cssText = 'display:block;margin-top:8px';
    grant.addEventListener('click', async () => { if (await chrome.permissions.request({ origins: ['*://*/*'] })) location.reload(); });
    $('why').append(grant);
  }
  if (!list.length) return empty('이 탭에서 감지한 영상이 없습니다. 영상을 재생한 뒤 다시 열어 보세요.');
  $('count').textContent = list.length + '개';
  for (const item of list.slice().reverse()) {
    const box = document.createElement('div'); box.className = 'item';
    const host = new URL(item.url).hostname;
    box.innerHTML = '<div class="name"></div><div class="meta"></div><div class="row"><button class="primary">서버에 저장</button><button>장치에 저장</button><button>서버 + 장치에 저장</button><button>주소 복사</button><button>이 사이트 감지 안 함</button></div><div class="note" role="status"></div>';
    box.querySelector('.name').textContent = item.kind === 'hls' ? (item.title || item.name) : (item.name || item.title);
    box.querySelector('.meta').textContent = [item.kind === 'hls' ? (item.key ? item.type + ' · ' : '') + 'HLS(조각을 모아 mp4로 저장)' : (item.type || '파일'), size(item.size), host].filter(Boolean).join(' · ');
    const [save, here, both, copy, block] = box.querySelectorAll('button'); const note = box.querySelector('.note');
    const say = (text, bad) => { note.textContent = text; note.className = 'note ' + (bad ? 'bad' : 'ok'); };
    const toServer = async () => {
      save.disabled = both.disabled = true; say('서버에 보내는 중…');
      const result = await chrome.runtime.sendMessage({ type: 'save', item });
      if (result?.ok) { say('등록했습니다. 서버가 받지 못하면 브라우저가 대신 받아 올립니다.'); return true; }
      say('등록 실패: ' + (result?.error || '응답 없음'), true); save.disabled = both.disabled = false; return false;
    };
    // 장치 저장은 새 탭이 맡는다: 팝업은 다른 곳을 누르면 닫혀 버린다.
    const toDevice = async () => {
      const result = await chrome.runtime.sendMessage({ type: 'device', item });
      if (!result?.ok) say('장치 저장을 시작하지 못했습니다: ' + (result?.error || '응답 없음'), true);
      return !!result?.ok;
    };
    save.addEventListener('click', toServer);
    here.addEventListener('click', toDevice);
    both.addEventListener('click', async () => { if (await toServer()) await toDevice(); });
    copy.addEventListener('click', async () => { await navigator.clipboard.writeText(item.url); say('주소를 복사했습니다.'); });
    block.addEventListener('click', async () => {
      const site = new URL(item.page || item.url).hostname.replace(/^www\./, '');
      await chrome.storage.local.set({ blocked: [...new Set([...blocked, site])] });
      say(`${site} 에서는 감지하지 않습니다. 설정에서 되돌릴 수 있습니다.`);
    });
    $('list').append(box);
  }
})();

function empty(text) { $('empty').hidden = false; $('empty').textContent = text; }
