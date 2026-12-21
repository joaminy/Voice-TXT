/* 음성 → TXT — 서비스 워커.
   1) 앱 파일(화면·소리 처리 코드·아이콘)을 기기에 보관해 빨리 열리고, 인터넷 없이도 열리게 한다.
   2) 기기 안 음성인식에 쓰는 큰 실행 파일(vendor/, models/)은 처음 쓸 때 보관한다.
   3) 이 앱의 응답에 ‘교차 출처 격리’ 머리글을 붙인다. 그래야 기기 안 음성인식이 CPU 여러 줄기를 쓸 수 있다.
   4) 일꾼에는 따로 통신 제한을 건다: 음성인식 일꾼(local-worker.js)은 자기 파일과 모델 받는 곳(Hugging Face)만,
      띄어쓰기 일꾼(spacing-worker.js)은 자기 파일만 읽을 수 있다.
   다른 주소로 가는 요청(모델 받기, 온라인 음성인식)은 이 워커를 거치지 않는다.
   예외: Android ‘공유 → 음성→TXT’로 받은 녹음은 앱이 열릴 때까지 기기 안 임시 보관함에 잠깐 두고, 앱이 꺼내는 즉시 지운다. */
'use strict';
const VERSION = 'd326ea24cb89';
const PREFIX = 'voice-txt-app-';
const CACHE = PREFIX + VERSION;
const LIB_PREFIX = 'voice-txt-lib-';
const LIB_CACHE = LIB_PREFIX + 'v1';     // 큰 파일은 한곳에 두고 파일마다 해시로 새것인지 가린다(앱을 고칠 때마다 다시 받지 않게)
const SHARE_CACHE = 'voice-txt-share';
// 설치할 때 모두 받는 파일 [경로, 내용 해시]
const FILES = [
[
"./",
"5d3438624cb55403"
],
[
"./index.html",
"5d3438624cb55403"
],
[
"./app.js",
"915a7f13f46221ce"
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
"./local.js",
"0ddb912fe000ab92"
],
[
"./tidy.js",
"bfcb88e4aeb79718"
],
[
"./local-dsp.js",
"5ecd5cfa2c50e3b2"
],
[
"./local-worker.js",
"12a9280a84733cc2"
],
[
"./spacing-worker.js",
"1192e4e4458bbb0a"
],
[
"./app.css",
"a1e326c10bb01c14"
],
[
"./manifest.webmanifest",
"2caf931689dbc9ca"
],
[
"./models/sensevoice-meta.json",
"7829abe8b8473eb4"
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
// 처음 쓸 때 받아 보관하는 큰 파일 [경로, 내용 해시]
const LAZY = [
[
"./vendor/ort/ort.wasm.min.mjs",
"c21d9c326d453a4a"
],
[
"./vendor/ort/ort-wasm-simd-threaded.mjs",
"30ed0b5cd1182ede"
],
[
"./vendor/ort/ort-wasm-simd-threaded.wasm",
"4b884c203b0fa48d"
],
[
"./vendor/tf/transformers.min.js",
"8b5a3171f8876bab"
],
[
"./vendor/tf/ort-wasm-simd-threaded.asyncify.mjs",
"0966b6105cd93674"
],
[
"./vendor/tf/ort-wasm-simd-threaded.asyncify.wasm.part0",
"6824a2e493309c6b"
],
[
"./vendor/tf/ort-wasm-simd-threaded.asyncify.wasm.part1",
"5952c43620b635ba"
],
[
"./models/silero_vad_16k.onnx",
"b8918bcf4e9e1387"
],
[
"./vendor/kiwi/index.js",
"bc6639f3788a6de3"
],
[
"./vendor/kiwi/build-args.js",
"49bfbc0d7089c32e"
],
[
"./vendor/kiwi/kiwi-builder.js",
"9a4e5fbdfce29e7a"
],
[
"./vendor/kiwi/kiwi.js",
"5d492138aa4051a7"
],
[
"./vendor/kiwi/build/kiwi-wasm.js",
"377f8265589c1e23"
],
[
"./vendor/kiwi/kiwi-wasm.wasm",
"5a02565479414789"
],
[
"./models/kiwi/cong.mdl.part0",
"4c6e51bc8c37e9cd"
],
[
"./models/kiwi/cong.mdl.part1",
"054a82722a5a00f3"
],
[
"./models/kiwi/cong.mdl.part2",
"53ba21b0ca44c929"
],
[
"./models/kiwi/cong.mdl.part3",
"604b6bf1b88b97a3"
],
[
"./models/kiwi/multi.dict",
"e9eff7712d163b21"
],
[
"./models/kiwi/nounchr.mdl",
"4b687e36836dd60d"
],
[
"./models/kiwi/sj.morph",
"88c52a41fccdd2a1"
],
[
"./models/kiwi/default.dict",
"a9dddf06a6e45cde"
],
[
"./models/kiwi/extract.mdl",
"a0c92ffc051e43ae"
],
[
"./models/kiwi/combiningRule.txt",
"1112352ac7880268"
],
[
"./models/kiwi/dialect.dict",
"bb6f0ab37dbfcc0f"
],
[
"./models/kiwi/contraction.dict",
"12e0e65c682d78e3"
],
[
"./models/kiwi/typo.dict",
"aa15e48fcd328864"
]
];
const abs = (p) => new URL(p, self.location.href).pathname;
const HASH = new Map(FILES.map(([p, h]) => [abs(p), h]));
const LAZY_HASH = new Map(LAZY.map(([p, h]) => [abs(p), h]));
// 일꾼마다 통신 제한: 음성인식 일꾼은 자기 파일과 모델 받는 곳만, 띄어쓰기 일꾼은 자기 파일만
const CSP_TAIL = "; worker-src 'self' blob:; img-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'";
const WORKER_CSP = new Map([
  [abs('./local-worker.js'), "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; connect-src 'self' blob: data: https://huggingface.co https://*.huggingface.co https://*.hf.co" + CSP_TAIL],
  [abs('./spacing-worker.js'), "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob:; connect-src 'self' blob: data:" + CSP_TAIL]
]);

/** 합성 응답에는 형식만 남긴다(압축·길이 머리글이 실제 내용과 어긋나지 않게) */
function plainHeaders(h) {
  return { 'Content-Type': (h && h.get('content-type')) || 'application/octet-stream' };
}

/** 교차 출처 격리 머리글을 붙인 응답으로 바꾼다 */
function isolated(res, path) {
  if (!res || res.type === 'opaque' || res.type === 'opaqueredirect' || res.status === 0) return res;
  const h = new Headers(res.headers);
  // 본문은 이미 압축이 풀린 상태로 넘어온다: 압축·길이 머리글이 실제 내용과 어긋나지 않게 뺀다
  h.delete('Content-Encoding');
  h.delete('Content-Length');
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'credentialless');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  if (WORKER_CSP.has(path)) h.set('Content-Security-Policy', WORKER_CSP.get(path));
  // 모듈 스크립트와 WebAssembly는 형식(MIME)이 정확해야 실행된다. 서버가 어떻게 주든 확장자에 맞춰 바로잡는다.
  if (res.ok) {
    const ext = (/\.([a-z0-9]+)$/i.exec(path) || [])[1];
    if (ext === 'mjs' || ext === 'js') h.set('Content-Type', 'text/javascript; charset=utf-8');
    else if (ext === 'wasm') h.set('Content-Type', 'application/wasm');
  }
  const noBody = res.status === 204 || res.status === 205 || res.status === 304;
  return new Response(noBody ? null : res.body, { status: res.status, statusText: res.statusText, headers: h });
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
    // 이 앱의 옛 버전 보관함만 지운다(같은 주소의 다른 앱 보관함, 받아 둔 음성인식 모델은 건드리지 않는다)
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => (k.startsWith(PREFIX) && k !== CACHE) || (k.startsWith(LIB_PREFIX) && k !== LIB_CACHE)).map((k) => caches.delete(k)));
    // 큰 파일 보관함에서 이제 쓰지 않거나 내용이 바뀐 파일을 지운다
    try {
      const lib = await caches.open(LIB_CACHE);
      for (const req of await lib.keys()) {
        const p = new URL(req.url).pathname, r = await lib.match(req);
        if (!LAZY_HASH.has(p) || !r || r.headers.get('X-VT-Hash') !== LAZY_HASH.get(p)) await lib.delete(req);
      }
    } catch (e) { /* 무시 */ }
    await self.clients.claim();
  })());
});

/** 큰 실행 파일: 보관함에 있으면 그것을, 없으면 받아서 보관하고 준다 */
async function lazyFile(event, req, path) {
  const lib = await caches.open(LIB_CACHE);
  const want = LAZY_HASH.get(path);
  const hit = await lib.match(path);
  if (hit && hit.headers.get('X-VT-Hash') === want) return hit;
  let res;
  try { res = await fetch(new Request(req.url, { cache: 'no-cache' })); }
  catch (e) { if (hit) return hit; throw e; }       // 인터넷이 없으면 옛 파일이라도 쓴다
  if (res.ok) {
    const copy = res.clone();
    const keep = (async () => {
      try {
        const buf = await copy.arrayBuffer();
        if ((await sha16(buf)) === want) {
          const h = plainHeaders(copy.headers);
          h['X-VT-Hash'] = want;
          await lib.put(path, new Response(buf, { headers: h }));
        }
      } catch (e) { /* 보관하지 못해도 이번 요청은 그대로 쓴다 */ }
    })();
    try { event.waitUntil(keep); } catch (e) { /* 무시 */ }
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // 모델 받기·온라인 음성인식 등 다른 주소는 건드리지 않는다
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(receiveShare(req));
    return;
  }
  if (req.method !== 'GET') return;
  const path = url.pathname;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return isolated(hit, path);
    if (req.mode === 'navigate') {
      const page = await cache.match('./index.html');
      if (page) return isolated(page, path);
    }
    try {
      if (LAZY_HASH.has(path)) return isolated(await lazyFile(event, req, path), path);
      const res = await fetch(req);
      if (res.ok && HASH.has(path)) {
        try { event.waitUntil(heal()); } catch (e) { heal(); }
      }
      return isolated(res, path);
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
