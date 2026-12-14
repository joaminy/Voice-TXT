/* 음성 → TXT — 서비스 워커.
   앱 파일(화면·소리 처리 코드·아이콘)을 기기에 보관해 빨리 열리게 한다.
   음성인식 요청(Google·OpenAI 주소)은 이 워커를 거치지 않고 화면에서 바로 나간다.
   예외: Android ‘공유 → 음성→TXT’로 받은 녹음은 앱이 열릴 때까지 기기 안 임시 보관함에 잠깐 두고, 앱이 꺼내는 즉시 지운다. */
'use strict';
const VERSION = '376042547406';
const PREFIX = 'voice-txt-app-';
const CACHE = PREFIX + VERSION;
const SHARE_CACHE = 'voice-txt-share';
// 설치할 때 모두 받는 파일 [경로, 내용 해시]
const FILES = [
[
"./",
"75087b3b6dba661e"
],
[
"./index.html",
"75087b3b6dba661e"
],
[
"./app.js",
"b585243caa58a8dc"
],
[
"./audio.js",
"d9edb1d1126baea0"
],
[
"./stt.js",
"d2c8072aa36b4b93"
],
[
"./app.css",
"5607235c1d35e79d"
],
[
"./manifest.webmanifest",
"d062f56728ed1085"
],
[
"./icons/apple-touch-icon.png",
"a1516d598394e2f7"
],
[
"./icons/favicon-32.png",
"a8983a6bbfa95cfd"
],
[
"./icons/icon-192.png",
"44645f05277f4a61"
],
[
"./icons/icon-512.png",
"f55e61a174f0b114"
],
[
"./icons/icon-maskable-512.png",
"8f8bfb5772db3d3a"
]
];
const HASH = new Map(FILES.map(([p, h]) => [new URL(p, self.location.href).pathname, h]));

/** 합성 응답에는 형식만 남긴다(압축·길이 머리글이 실제 내용과 어긋나지 않게) */
function plainHeaders(h) {
  return { 'Content-Type': (h && h.get('content-type')) || 'application/octet-stream' };
}

async function sha16(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let s = '';
  for (let i = 0; i < 8; i++) s += d[i].toString(16).padStart(2, '0');
  return s;
}

// 새 버전 설치: 내용이 같은 파일은 기기에 있던 것을 옮기고, 바뀐 파일만 받는다.
// 받은 파일의 해시도 확인해, 서버에 아직 옛 파일이 남아 있으면 설치를 미루고 다음에 다시 시도한다.
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const oldNames = (await caches.keys()).filter((k) => k.startsWith(PREFIX) && k !== CACHE);
    const olds = await Promise.all(oldNames.map((k) => caches.open(k)));
    async function reuse(path, hash) {
      const have = await cache.match(path);
      if (have && (await sha16(await have.arrayBuffer())) === hash) return true;
      for (const oc of olds) {
        const r = await oc.match(path);
        if (!r) continue;
        const buf = await r.arrayBuffer();
        if ((await sha16(buf)) === hash) {
          await cache.put(path, new Response(buf, { headers: plainHeaders(r.headers) }));
          return true;
        }
      }
      return false;
    }
    let next = 0;
    async function worker() {
      while (next < FILES.length) {
        const [path, hash] = FILES[next++];
        if (await reuse(path, hash)) continue;
        const res = await fetch(new Request(path, { cache: 'reload' }));
        if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + path);
        const buf = await res.clone().arrayBuffer();
        if ((await sha16(buf)) !== hash) throw new Error('아직 옛 파일: ' + path);
        await cache.put(path, res);
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    await self.skipWaiting();
  })());
});

// 보관함이 비었을 때 인터넷이 되면 이 버전의 파일로 다시 채운다.
let healing = null;
function heal() {
  if (!healing) {
    healing = (async () => {
      const cache = await caches.open(CACHE);
      for (const [path, hash] of FILES) {
        if (await cache.match(path)) continue;
        let res;
        try { res = await fetch(new Request(path, { cache: 'reload' })); } catch (e) { return; }
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        if ((await sha16(buf)) === hash) await cache.put(path, new Response(buf, { headers: plainHeaders(res.headers) }));
      }
    })().catch(() => {}).finally(() => { healing = null; });
  }
  return healing;
}

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // 이 앱의 옛 버전 보관함만 지운다(같은 주소의 다른 앱 보관함은 건드리지 않는다)
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // 음성인식 요청 등 다른 주소는 건드리지 않는다
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== 'GET') return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const page = await cache.match('./index.html');
      if (page) return page;
    }
    try {
      const res = await fetch(req);
      if (res.ok && HASH.has(url.pathname)) {
        try { event.waitUntil(heal()); } catch (e) { heal(); }
      }
      return res;
    } catch (e) {
      return new Response('오프라인 상태입니다.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});

// 다른 앱에서 ‘공유 → 음성→TXT’로 보낸 녹음을 기기 안 임시 보관함에 넣고 앱을 연다 (Android)
async function receiveShare(req) {
  try {
    const form = await req.formData();
    const files = form.getAll('audio').filter((f) => f && typeof f === 'object' && f.size > 0);
    const cache = await caches.open(SHARE_CACHE);
    let i = 0;
    for (const f of files) {
      await cache.put(
        new Request('./__shared__/' + Date.now() + '-' + (i++)),
        new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'shared-audio') } })
      );
    }
  } catch (e) { /* 받지 못하면 그냥 앱을 연다 */ }
  return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
}
