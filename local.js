/* 음성 → TXT — 기기 안 음성인식(화면 쪽)
   - 이 기기가 할 수 있는 일 확인(GPU 가속, 줄기 수)
   - 모델 목록과 보관 상태, 일꾼(local-worker.js) 부르기
   - 말소리 구간 묶기(Packer): 말소리 감지(VAD) 결과로 말이 없는 곳을 빼고, 쉼에서 잘라 한 번에 받아 적을 분량으로 묶는다
   녹음은 이 기기 밖으로 나가지 않는다. 인터넷은 모델 파일을 처음 받을 때만 쓴다. */
(function (root) {
  'use strict';

  var SR = 16000, WIN = 512;
  var HF = 'https://huggingface.co/';
  var LOAD_FLAG = 'vt-local-loading', CRASH_KEY = 'vt-local-crashed';
  var IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  /* ---------- 모델 목록 ---------- */

  var SENSE_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
  var SENSE_REV = '2365baeacb507f821a0c8120fcee3d484dba7a07';
  var WHISPER_REPO = 'onnx-community/whisper-large-v3-turbo';
  // 정밀 엔진은 판을 고정하지 않고 main을 쓴다: Transformers.js 4.3.2가 토크나이저 파일이 있는지 물을 때 늘 main을 보기 때문에,
  // 다른 판을 지정하면 인터넷이 없을 때 받아 둔 모델을 올리지 못한다. 크기를 확인한 판은 360ebcde2559d60bb474678be3c1de9ef347d01a.
  var WHISPER_REV = 'main';

  function hfUrl(repo, rev, path) { return HF + repo + '/resolve/' + rev + '/' + path; }

  // 정밀 엔진의 설정·토크나이저 파일 다섯 개 크기(아래 모델 목록보다 먼저 정해져 있어야 한다)
  var WHISPER_SMALL_BYTES = 1332 + 3897 + 340 + 2480617 + 282843;

  var MODELS = {
    sense: {
      key: 'sense', kind: 'sense', label: '빠른 엔진', product: 'SenseVoice Small', bytes: 239233841 + 315894,
      files: [
        { url: hfUrl(SENSE_REPO, SENSE_REV, 'model.int8.onnx'), bytes: 239233841, sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51' },
        { url: hfUrl(SENSE_REPO, SENSE_REV, 'tokens.txt'), bytes: 315894 }
      ],
      // 말이 1.3초 넘게 끊긴 곳마다(2초 넘게 모였으면) 잘라 한 마디씩 받아 적는다: 마디 끝에 마침표가 붙고 줄이 나뉜다
      maxSec: 22, softSec: 2
    },
    // 정밀 엔진: 기기에 따라 넷 중 하나. 크기는 위에 적은 판의 Hugging Face 파일 크기(바이트).
    'whisper-gpu-full': whisperModel('whisper-gpu-full', 'webgpu', { encoder_model: 'fp16', decoder_model_merged: 'q4' }, ['encoder_model_fp16', 'decoder_model_merged_q4'], 1274342603 + 334147222),
    'whisper-gpu-light': whisperModel('whisper-gpu-light', 'webgpu', { encoder_model: 'q4f16', decoder_model_merged: 'q4' }, ['encoder_model_q4f16', 'decoder_model_merged_q4'], 369974078 + 334147222),
    'whisper-gpu-light32': whisperModel('whisper-gpu-light32', 'webgpu', { encoder_model: 'q4', decoder_model_merged: 'q4' }, ['encoder_model_q4', 'decoder_model_merged_q4'], 424942775 + 334147222),
    'whisper-cpu': whisperModel('whisper-cpu', 'wasm', { encoder_model: 'q8', decoder_model_merged: 'q8' }, ['encoder_model_quantized', 'decoder_model_merged_quantized'], 644822195 + 439936716)
  };

  function whisperModel(key, device, dtype, onnx, onnxBytes) {
    var small = ['config.json', 'generation_config.json', 'preprocessor_config.json', 'tokenizer.json', 'tokenizer_config.json'];
    return {
      key: key, kind: 'whisper', label: '정밀 엔진', product: 'Whisper large-v3-turbo', repo: WHISPER_REPO, rev: WHISPER_REV,
      // 인코더는 두 이름으로 적는다: Transformers.js가 받을 파일 크기를 미리 알아볼 때는 ‘model’, 실제로 올릴 때는 ‘encoder_model’로 찾는다.
      // (한쪽만 적으면 쓰지도 않을 원본 인코더 파일의 크기를 물으러 간다)
      device: device, dtype: Object.assign({ model: dtype.encoder_model }, dtype), bytes: onnxBytes + WHISPER_SMALL_BYTES,
      urls: onnx.map(function (n) { return hfUrl(WHISPER_REPO, WHISPER_REV, 'onnx/' + n + '.onnx'); }).concat(small.map(function (n) { return hfUrl(WHISPER_REPO, WHISPER_REV, n); })),
      bigUrls: onnx.map(function (n) { return hfUrl(WHISPER_REPO, WHISPER_REV, 'onnx/' + n + '.onnx'); }),
      maxSec: 28, softSec: 18
    };
  }

  // 시험용: 내 컴퓨터(127.0.0.1)에서 열었을 때만 작은 모델로 바꿔 끼울 수 있다
  (function testOverride() {
    if (!/^(127\.0\.0\.1|localhost)$/.test(location.hostname)) return;
    try {
      var o = JSON.parse(localStorage.getItem('vt-test-models') || 'null');
      if (!o) return;
      Object.keys(o).forEach(function (k) { if (MODELS[k]) Object.assign(MODELS[k], o[k]); });
    } catch (e) { /* 무시 */ }
  })();

  function modelUrls(m) { return m.kind === 'sense' ? m.files.map(function (f) { return f.url; }) : m.urls; }
  function bigUrls(m) { return m.kind === 'sense' ? [m.files[0].url] : m.bigUrls; }

  /* ---------- 일꾼 ---------- */

  var W = { w: null, ready: null, pend: {}, seq: 0, engine: null, loaded: null, loading: null };
  var capsP = null;

  function abortErr() { var e = new Error('중지했습니다'); e.name = 'AbortError'; return e; }

  function spawn(script) {
    var w = new Worker(script || 'local-worker.js', { type: 'module' });
    var st = { w: w, pend: {}, dead: false };
    st.ready = new Promise(function (res, rej) {
      st.onReady = res;
      st.onFail = rej;
    });
    st.ready.catch(function () { /* 기다리던 쪽에서 따로 알린다 */ });
    w.onmessage = function (e) {
      var d = e.data || {};
      if (d.ev === 'ready') { st.onReady(); return; }
      if (d.ev === 'progress') { var pp = st.pend[d.id]; if (pp && pp.onProgress) pp.onProgress(d.p); return; }
      var p = st.pend[d.id];
      if (!p) return;
      delete st.pend[d.id];
      if (d.ok) p.res(d.result);
      else { var er = new Error(d.error && d.error.message || '오류'); er.code = d.error && d.error.code; er.detail = d.error && d.error.detail; er.device = d.error && d.error.device; p.rej(er); }
    };
    w.onerror = function (e) {
      // 일꾼이 통째로 멈춤(메모리 부족 등): 기다리던 일을 모두 실패로 돌린다
      var er = new Error('음성인식 일꾼이 멈췄습니다' + (e && e.message ? ' (' + e.message + ')' : '') + '. 메모리가 모자랐을 수 있습니다.');
      er.code = 'worker-died';
      failAll(st, er);
      if (W.cur === st) { W.cur = null; W.loaded = null; W.engine = null; }
    };
    return st;
  }

  function failAll(st, err) {
    st.dead = true;
    st.onFail(err);
    var p = st.pend; st.pend = {};
    Object.keys(p).forEach(function (k) { p[k].rej(err); });
    try { st.w.terminate(); } catch (e) { /* 무시 */ }
  }

  function call(st, cmd, args, transfer, onProgress) {
    return st.ready.then(function () {
      return new Promise(function (res, rej) {
        if (st.dead) { rej(abortErr()); return; }
        var id = ++W.seq;
        st.pend[id] = { res: res, rej: rej, onProgress: onProgress };
        st.w.postMessage(Object.assign({ id: id, cmd: cmd }, args || {}), transfer || []);
      });
    });
  }

  /** 지금 일꾼을 끝낸다(중지 버튼, 엔진 바꾸기). 올려 둔 모델은 메모리에서 내려간다(파일은 기기에 남는다). */
  function kill() {
    var st = W.cur;
    W.cur = null; W.loaded = null; W.engine = null; W.loading = null;
    if (st && !st.dead) failAll(st, abortErr());
    clearLoadFlag();
    killSpacing();
  }
  /** 음성인식 일꾼만 끝낸다(메모리를 비워 띄어쓰기 다듬기에 넘겨줄 때) */
  function unload() {
    var st = W.cur;
    W.cur = null; W.loaded = null; W.engine = null; W.loading = null;
    if (st && !st.dead) failAll(st, abortErr());
    clearLoadFlag();
  }

  /** 기기 확인만 하는 가벼운 일꾼(모델을 올리지 않는다) */
  function caps() {
    if (!capsP) {
      capsP = (async function () {
        var st = spawn(), c;
        try { c = await call(st, 'caps'); }
        catch (e) { c = { coi: !!root.crossOriginIsolated, cores: navigator.hardwareConcurrency || 1, mem: navigator.deviceMemory || 0, gpu: { ok: false, f16: false, reason: 'worker' }, wasm: typeof WebAssembly === 'object', workerError: String(e && e.message || e) }; }
        try { st.w.terminate(); } catch (e) { /* 무시 */ }
        st.dead = true;
        c.mobile = IS_MOBILE;
        c.threads = threadsFor(c);
        return c;
      })();
    }
    return capsP;
  }

  /** 계산에 쓸 줄기 수: 교차 출처 격리가 되어야 여러 줄기를 쓸 수 있다. 휴대폰은 큰 코어 수(보통 4)를 넘기지 않는다. */
  function threadsFor(c) {
    if (!c.coi) return 1;
    var n = c.cores || 1;
    if (n >= 8) return 4;
    if (n >= 4) return Math.min(4, n - 1);
    return Math.max(1, n);
  }

  /* ---------- 엔진 고르기 ---------- */

  /** 정밀 엔진을 이 기기에서 어떤 형태로 돌릴지. pref: auto | gpu-full | gpu-light | cpu */
  function whisperKey(c, pref) {
    var gpu = c.gpu && c.gpu.ok;
    if (pref === 'cpu' || !gpu) return 'whisper-cpu';
    var light = c.gpu.f16 ? 'whisper-gpu-light' : 'whisper-gpu-light32';
    if (pref === 'gpu-light') return light;
    if (pref === 'gpu-full') return c.gpu.f16 ? 'whisper-gpu-full' : light;
    // 자동: PC는 검증된 조합(인코더 fp16), 휴대폰은 메모리를 덜 쓰는 조합
    if (c.mobile || (c.mem && c.mem < 8)) return light;
    return c.gpu.f16 ? 'whisper-gpu-full' : light;
  }

  /** 설정(kind: sense | whisper, variant)에서 실제 모델 정보를 고른다 */
  function resolve(c, kind, variant) {
    if (kind === 'whisper') return MODELS[whisperKey(c, variant || 'auto')];
    return MODELS.sense;
  }

  /* ---------- 올리다 탭이 죽었는지 기억하기 ---------- */

  function setLoadFlag(key) { try { localStorage.setItem(LOAD_FLAG, JSON.stringify({ key: key, t: Date.now() })); } catch (e) { /* 무시 */ } }
  function clearLoadFlag() { try { localStorage.removeItem(LOAD_FLAG); } catch (e) { /* 무시 */ } }
  function crashed() { try { return JSON.parse(localStorage.getItem(CRASH_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function forgetCrash(key) { var c = crashed(); delete c[key]; try { localStorage.setItem(CRASH_KEY, JSON.stringify(c)); } catch (e) { /* 무시 */ } }
  /** 앱을 열 때 한 번: 지난번에 모델을 올리던 중 화면이 꺼졌다면(메모리 부족으로 탭이 죽음) 그 모델을 적어 둔다. */
  function checkCrash() {
    var out = null;
    try {
      var v = JSON.parse(localStorage.getItem(LOAD_FLAG) || 'null');
      if (v && v.key && Date.now() - v.t < 6 * 3600 * 1000) {
        var c = crashed(); c[v.key] = Date.now();
        localStorage.setItem(CRASH_KEY, JSON.stringify(c));
        out = v.key;
      }
      localStorage.removeItem(LOAD_FLAG);
    } catch (e) { /* 무시 */ }
    return out;
  }

  /* ---------- 모델 받기·올리기 ---------- */

  var CACHES = ['voice-txt-models-v1', 'transformers-cache'];

  /** 보관함에서 주소로 찾는다(보관한 쪽이 주소를 조금 다르게 적었을 수 있어 뒤쪽 경로로도 맞춰 본다) */
  async function findCached(urls) {
    var hits = [];
    if (!('caches' in root)) return hits;
    for (var i = 0; i < CACHES.length; i++) {
      var has = false;
      try { has = await caches.has(CACHES[i]); } catch (e) { has = false; }
      if (!has) continue;
      var c = await caches.open(CACHES[i]), keys = await c.keys();
      keys.forEach(function (k) {
        for (var j = 0; j < urls.length; j++) {
          var tail = urls[j].replace(HF, '');
          if (k.url === urls[j] || k.url.slice(-tail.length) === tail) { hits.push({ cache: c, key: k, url: urls[j] }); break; }
        }
      });
    }
    return hits;
  }

  /** 모델의 큰 파일이 모두 기기에 있는지와 그 크기 */
  async function status(model) {
    try {
      var big = bigUrls(model), hits = await findCached(big), seen = {}, bytes = 0;
      for (var i = 0; i < hits.length; i++) {
        if (seen[hits[i].url]) continue;
        seen[hits[i].url] = 1;
        var r = await hits[i].cache.match(hits[i].key);
        if (r) { var b = await r.blob(); bytes += b.size; }
      }
      var n = Object.keys(seen).length;
      return { cached: n >= big.length, bytes: bytes, files: n };
    } catch (e) { return { cached: false, bytes: 0, files: 0 }; }
  }

  async function remove(model) {
    if (W.loaded && W.loaded.key === model.key) kill();
    var hits = await findCached(modelUrls(model)), n = 0;
    for (var i = 0; i < hits.length; i++) { try { if (await hits[i].cache.delete(hits[i].key)) n++; } catch (e) { /* 무시 */ } }
    forgetCrash(model.key);
    return n;
  }

  async function storageRoom() {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        var e = await navigator.storage.estimate();
        if (e && e.quota) return e.quota - (e.usage || 0);
      }
    } catch (e2) { /* 무시 */ }
    return null;
  }

  /**
   * 모델을 (필요하면 받아서) 메모리에 올린다. 이미 올라와 있으면 바로 끝난다.
   * onProgress({ phase: 'download'|'init', loaded, total })
   */
  var forceOneThread = false;   // 이 화면을 연 동안: 여러 줄기로 올리지 못한 적이 있으면 한 줄기로만 쓴다

  function ensure(model, onProgress) {
    if (W.loaded && W.loaded.key === model.key && W.cur && !W.cur.dead) return Promise.resolve(W.loaded.info);
    if (W.loading && W.loading.key === model.key) return W.loading.p;
    kill();
    var st = spawn();
    W.cur = st; W.engine = model.kind;
    var mine = { key: model.key, p: null };
    var p = (async function () {
      var c = await caps();
      var threads = forceOneThread ? 1 : c.threads;
      try {
        for (;;) {
          try {
            await call(st, 'init', { threads: threads, engine: model.kind });
            // 메모리에 올리는 동안 화면이 꺼지면(메모리 부족) 다음에 알 수 있게 표시해 둔다. 받는 중에 앱을 닫은 것과 헷갈리지 않게, 올리는 단계에서만 표시한다.
            if ((await status(model)).cached) setLoadFlag(model.key);
            var info = await call(st, 'load', { model: model }, null, function (pr) {
              if (pr && pr.phase === 'init') setLoadFlag(model.key);
              if (onProgress) onProgress(pr);
            });
            info.key = model.key;
            if (threads === 1 && c.threads > 1) info.oneThread = true;
            W.loaded = { key: model.key, info: info };
            forgetCrash(model.key);
            try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () { /* 무시 */ }); } catch (e) { /* 무시 */ }
            return info;
          } catch (e) {
            // 여러 줄기로는 올리지 못하는 기기가 있다(메모리를 한꺼번에 크게 잡지 못함). 한 줄기로 한 번 더 해 본다.
            var stillMine = W.cur === st || (W.cur == null && e && e.code === 'worker-died');   // 중지(kill)로 끝난 것이 아닐 때만
            var again = threads > 1 && stillMine && e && e.name !== 'AbortError' && e.device !== 'webgpu'
              && (e.code === 'init' || e.code === 'error' || e.code === 'worker-died');
            if (!again) throw e;
            threads = 1; forceOneThread = true;
            try { st.w.terminate(); } catch (e2) { /* 무시 */ }
            st.dead = true;
            st = spawn();
            W.cur = st; W.engine = model.kind;
            if (onProgress) onProgress({ phase: 'init' });
          }
        }
      } finally {
        clearLoadFlag();
        if (W.loading === mine) W.loading = null;
      }
    })();
    mine.p = p;
    W.loading = mine;
    p.catch(function () { if (W.cur === st) { W.cur = null; W.loaded = null; try { st.w.terminate(); } catch (e) { /* 무시 */ } st.dead = true; } });
    return p;
  }

  function vad(pcm, reset, final) {
    if (!W.cur) return Promise.reject(abortErr());
    return call(W.cur, 'vad', { pcm: pcm, reset: !!reset, final: !!final }, [pcm.buffer]);
  }

  function transcribe(pcm, opt) {
    if (!W.cur || !W.loaded) return Promise.reject(abortErr());
    return call(W.cur, 'asr', { engine: W.engine, pcm: pcm, opt: opt || {} }, [pcm.buffer]);
  }

  /* ---------- 말소리 구간 묶기 ---------- */

  var ON = 0.4, OFF = 0.25;   // 말소리로 보는 확률(시작 / 이어짐)
  var PAD = 10;               // 말소리 앞뒤로 남기는 여유: 10창 = 0.32초
  var BRIDGE = 40;            // 이보다 짧은 쉼(1.28초)은 그대로 둔다
  var LOOK = BRIDGE + 1;

  /**
   * 16 kHz 소리를 이어 받아 말소리만 골라 한 번에 받아 적을 분량(maxSec 이하)으로 묶어 넘긴다.
   * - 말이 없는 긴 구간은 뺀다(엉뚱한 글이 만들어지는 것을 막고 시간을 아낀다).
   * - 묶음은 말이 끊긴 곳에서 자른다. softSec를 넘긴 뒤 쉼을 만나면 거기서, maxSec에 닿으면 가장 가까운 쉼이나 가장 조용한 곳에서.
   * opt: { maxSec, softSec, vad(pcm, reset, final) → 확률들, onChunk({ pcm, start, end }) , findQuiet(x, from, to) }
   */
  function Packer(opt) {
    this.opt = opt;
    this.max = Math.round(opt.maxSec * SR);
    this.soft = Math.round(opt.softSec * SR);
    this.audio = new Float32Array(SR * 8);   // 아직 판정하지 않은 소리. audio[0]의 전체 위치는 base
    this.alen = 0; this.base = 0;
    this.sent = 0;                           // 말소리 감지에 보낸 표본 수(전체 위치)
    this.probs = [];                         // 창마다 확률(판정이 끝난 앞부분은 버린다). probs[0]의 창 번호는 pbase
    this.pbase = 0; this.sp = [];            // sp: 말소리 여부(이어짐 판단 포함)
    this.nwin = 0;                           // 지금까지 받은 창 수
    this.k = 0;                              // 다음에 판정할 창 번호
    this.prevS = -1e9;                       // k 이전의 마지막 말소리 창
    this.inSp = false;
    this.lastKept = -2;
    this.buf = new Float32Array(this.max + WIN * 4);
    this.len = 0; this.pieces = []; this.cuts = [];
    this.first = true; this.level = 0; this.total = 0; this.speech = 0;
  }

  Packer.prototype._appendAudio = function (x) {
    if (this.alen + x.length > this.audio.length) {
      var nb = new Float32Array(Math.max(this.audio.length * 2, this.alen + x.length));
      nb.set(this.audio.subarray(0, this.alen));
      this.audio = nb;
    }
    this.audio.set(x, this.alen);
    this.alen += x.length;
  };

  Packer.prototype.push = async function (x) {
    this._appendAudio(x);
    this.total += x.length;
    // 2초 이상 모이면 말소리 감지에 보낸다
    if (this.base + this.alen - this.sent >= SR * 2) await this._detect(false);
  };

  Packer.prototype._detect = async function (final) {
    var from = this.sent - this.base, n = this.alen - from;
    var block = this.audio.slice(from, from + n);
    this.sent += n;
    // 작게 녹음된 소리는 감지용으로만 키운다(감지기가 작은 소리를 놓치지 않게). 받아 적을 소리는 따로 다듬는다.
    var st = speechLevel(block);
    this.level = Math.max(this.level * 0.9, st);
    var g = this.level > 1e-4 ? Math.min(8, Math.max(1, 0.08 / this.level)) : 1;
    if (g > 1.05) for (var i = 0; i < block.length; i++) { var v = block[i] * g; block[i] = v > 1 ? 1 : v < -1 ? -1 : v; }
    var p = await this.opt.vad(block, this.first, final);
    this.first = false;
    for (var j = 0; j < p.length; j++) {
      var pr = p[j];
      this.inSp = pr >= ON || (this.inSp && pr >= OFF);
      this.probs.push(pr); this.sp.push(this.inSp ? 1 : 0);
    }
    this.nwin += p.length;
    await this._decide(final);
  };

  /** 20 ms 틀 크기의 상위 5% 값(말소리 크기 어림) */
  function speechLevel(x) {
    var F = 320, nf = Math.floor(x.length / F);
    if (!nf) return 0;
    var r = new Float32Array(nf);
    for (var f = 0; f < nf; f++) { var s = 0, o = f * F; for (var k = 0; k < F; k++) { var v = x[o + k]; s += v * v; } r[f] = Math.sqrt(s / F); }
    r.sort();
    return r[Math.min(nf - 1, Math.floor(0.95 * (nf - 1)))];
  }

  Packer.prototype._decide = async function (final) {
    var limit = final ? this.nwin : this.nwin - LOOK;
    while (this.k < limit) {
      var k = this.k, i = k - this.pbase;
      var isSp = this.sp[i] === 1;
      if (isSp) this.prevS = k;
      var keep = isSp || (k - this.prevS <= PAD);
      if (!keep) {
        // 뒤쪽에 말소리가 곧 나오는지(앞 여유), 앞뒤 말소리 사이의 짧은 쉼인지
        var lim = Math.min(this.nwin - 1, k + LOOK), next = -1;
        for (var q = k + 1; q <= lim; q++) { if (this.sp[q - this.pbase] === 1) { next = q; break; } }
        if (next >= 0 && (next - k <= PAD || (this.prevS > -1e8 && next - this.prevS - 1 <= BRIDGE))) keep = true;
      }
      if (keep) await this._keep(k);
      this.k++;
      // 판정이 끝난 앞부분을 버린다
      if (this.k - this.pbase > 4096) {
        var drop = this.k - this.pbase - LOOK - 2;
        if (drop > 0) { this.probs.splice(0, drop); this.sp.splice(0, drop); this.pbase += drop; }
      }
    }
    // 판정이 끝난 소리를 버린다
    var done = this.k * WIN - this.base;
    if (done > 0) {
      done = Math.min(done, this.alen);
      this.audio.copyWithin(0, done, this.alen);
      this.alen -= done; this.base += done;
    }
  };

  Packer.prototype._keep = async function (k) {
    var abs = k * WIN, from = abs - this.base;
    var n = Math.min(WIN, this.alen - from);
    if (n <= 0) return;
    if (k !== this.lastKept + 1) {
      // 말이 끊겼다 다시 이어지는 곳: 묶음이 충분히 찼으면 여기서 자른다
      if (this.len >= this.soft) await this._emit(this.len);
      if (this.len > 0) this.cuts.push({ pos: this.len, gap: k - this.lastKept - 1 });
      this.pieces.push({ off: this.len, abs: abs, len: 0 });
    }
    this.buf.set(this.audio.subarray(from, from + n), this.len);
    this.len += n;
    this.pieces[this.pieces.length - 1].len += n;
    this.lastKept = k;
    this.speech += n;
    if (this.len >= this.max) await this._hardCut();
  };

  Packer.prototype._hardCut = async function () {
    // 가까운 쉼(묶음의 35% 뒤에 있는 마지막 쉼)에서 자르고, 없으면 뒤쪽 30%에서 가장 조용한 곳을 찾는다
    var pos = -1;
    for (var i = this.cuts.length - 1; i >= 0; i--) { if (this.cuts[i].pos >= this.max * 0.35) { pos = this.cuts[i].pos; break; } }
    if (pos < 0) {
      pos = this.opt.findQuiet ? this.opt.findQuiet(this.buf, Math.floor(this.len - this.max * 0.3), this.len) : this.len;
      if (!(pos > this.max * 0.35 && pos <= this.len)) pos = this.len;
    }
    await this._emit(pos);
  };

  /** 묶음의 앞 pos 표본을 넘기고, 나머지는 다음 묶음의 앞부분으로 남긴다 */
  Packer.prototype._emit = async function (pos) {
    if (pos <= 0) return;
    var pcm = this.buf.slice(0, pos);
    var start = this.pieces[0].abs, end = start;
    var rest = [];
    for (var i = 0; i < this.pieces.length; i++) {
      var p = this.pieces[i];
      if (p.off + p.len <= pos) { end = p.abs + p.len; continue; }
      if (p.off >= pos) { rest.push({ off: p.off - pos, abs: p.abs, len: p.len }); continue; }
      var head = pos - p.off;
      end = p.abs + head;
      rest.push({ off: 0, abs: p.abs + head, len: p.len - head });
    }
    this.buf.copyWithin(0, pos, this.len);
    this.len -= pos;
    this.pieces = rest;
    this.cuts = this.cuts.filter(function (c) { return c.pos > pos; }).map(function (c) { return { pos: c.pos - pos, gap: c.gap }; });
    if (pcm.length >= SR * 0.25) await this.opt.onChunk({ pcm: pcm, start: start / SR, end: end / SR });
  };

  Packer.prototype.finish = async function () {
    await this._detect(true);
    if (this.len > 0) await this._emit(this.len);
    return { seconds: this.total / SR, speechSeconds: this.speech / SR };
  };

  /* ---------- 받아 적은 글 고쳐 쓰기 ---------- */

  /** ‘틀린 말 → 맞는 말’ 목록(한 줄에 하나). →, ->, => 를 구분 기호로 쓴다. */
  function parseFixes(text) {
    var out = [];
    String(text || '').split(/\n+/).forEach(function (line) {
      var m = /^(.*?)\s*(?:→|->|=>|⇒)\s*(.*)$/.exec(line.trim());
      if (!m) return;
      var a = m[1].trim(), b = m[2].trim();
      if (a && a !== b) out.push([a, b]);
    });
    return out.slice(0, 300);
  }
  function applyFixes(text, fixes) {
    if (!fixes || !fixes.length || !text) return text;
    for (var i = 0; i < fixes.length; i++) text = text.split(fixes[i][0]).join(fixes[i][1]);
    return text;
  }

  /* ---------- 띄어쓰기 다듬기(Kiwi) ---------- */

  var SPACE_FLAG = 'vt-spacing-run';
  // cong.mdl(93 MB)은 24 MB 조각 넷으로 나눠 두었다(GitHub 웹 올리기 한도). 일꾼이 이어 붙여 쓴다.
  var KIWI_DATA = ['cong.mdl.part0', 'cong.mdl.part1', 'cong.mdl.part2', 'cong.mdl.part3', 'multi.dict', 'nounchr.mdl', 'sj.morph', 'default.dict', 'extract.mdl', 'combiningRule.txt', 'dialect.dict', 'contraction.dict', 'typo.dict']
    .map(function (n) { return 'models/kiwi/' + n; });
  var KIWI_FILES = KIWI_DATA.concat(['vendor/kiwi/kiwi-wasm.wasm']);
  var KIWI_BYTES = 126408683 + 5712161;
  var SP = { cur: null };

  function killSpacing() {
    var st = SP.cur;
    SP.cur = null;
    if (st && !st.dead) failAll(st, abortErr());
    try { localStorage.removeItem(SPACE_FLAG); } catch (e) { /* 무시 */ }
  }

  /** 띄어쓰기 다듬기에 쓰는 파일이 모두 기기에 있는지(서비스 워커의 큰 파일 보관함을 본다) */
  async function spacingStatus() {
    try {
      if (!('caches' in root)) return { cached: false };
      var names = (await caches.keys()).filter(function (k) { return k.indexOf('voice-txt-lib-') === 0; });
      var have = 0;
      for (var i = 0; i < KIWI_FILES.length; i++) {
        var abs = new URL(KIWI_FILES[i], location.href).pathname, hit = false;
        for (var j = 0; j < names.length && !hit; j++) { var c = await caches.open(names[j]); hit = !!(await c.match(abs)); }
        if (hit) have++;
      }
      return { cached: have === KIWI_FILES.length, files: have };
    } catch (e) { return { cached: false }; }
  }

  /** 띄어쓰기 사전 파일을 미리 받아 둔다(서비스 워커가 보관한다). 메모리에 쌓지 않고 흘려보낸다. */
  async function prefetchSpacing(onProgress, signal) {
    var got = 0, last = 0;
    for (var i = 0; i < KIWI_FILES.length; i++) {
      var res = await fetch(KIWI_FILES[i], { signal: signal });
      if (!res.ok) throw new Error('띄어쓰기 사전 파일을 받지 못했습니다(HTTP ' + res.status + ').');
      if (!res.body || !res.body.getReader) { got += (await res.arrayBuffer()).byteLength; continue; }
      var rd = res.body.getReader();
      for (;;) {
        var r = await rd.read();
        if (r.done) break;
        got += r.value.length;
        var now = Date.now();
        if (onProgress && now - last > 200) { last = now; onProgress({ phase: 'download', what: 'spacing', loaded: got, total: KIWI_BYTES }); }
      }
    }
    if (onProgress) onProgress({ phase: 'download', what: 'spacing', loaded: KIWI_BYTES, total: KIWI_BYTES });
  }

  /**
   * 여러 줄의 띄어쓰기를 고쳐 돌려준다(글자는 바꾸지 않는다). words: 쪼개지면 안 되는 낱말(이름·용어).
   * 메모리를 많이 쓰므로 끝나면 바로 일꾼을 끝낸다.
   */
  async function respace(lines, words, onProgress) {
    killSpacing();
    var st = spawn('spacing-worker.js');
    SP.cur = st;
    try { localStorage.setItem(SPACE_FLAG, String(Date.now())); } catch (e) { /* 무시 */ }
    try {
      return await call(st, 'respace', { lines: lines, words: words || [] }, null, function (p) { if (onProgress) onProgress(Object.assign({ what: 'spacing' }, p)); });
    } finally {
      if (SP.cur === st) SP.cur = null;
      st.dead = true;
      try { st.w.terminate(); } catch (e) { /* 무시 */ }
      try { localStorage.removeItem(SPACE_FLAG); } catch (e) { /* 무시 */ }
    }
  }

  /** 앱을 열 때 한 번: 지난번에 띄어쓰기를 다듬다가 화면이 꺼졌는지 */
  function checkSpacingCrash() {
    try {
      var v = Number(localStorage.getItem(SPACE_FLAG) || 0);
      localStorage.removeItem(SPACE_FLAG);
      return v > 0 && Date.now() - v < 6 * 3600 * 1000;
    } catch (e) { return false; }
  }

  root.VTLocal = {
    MODELS: MODELS, IS_MOBILE: IS_MOBILE,
    caps: caps, resolve: resolve, whisperKey: whisperKey, status: status, remove: remove, storageRoom: storageRoom,
    ensure: ensure, kill: kill, unload: unload, vad: vad, transcribe: transcribe,
    respace: respace, spacingStatus: spacingStatus, prefetchSpacing: prefetchSpacing, checkSpacingCrash: checkSpacingCrash, KIWI_BYTES: KIWI_BYTES,
    loaded: function () { return W.loaded ? W.loaded.info : null; },
    checkCrash: checkCrash, crashed: crashed, forgetCrash: forgetCrash,
    Packer: Packer, parseFixes: parseFixes, applyFixes: applyFixes,
    _: { threadsFor: threadsFor, modelUrls: modelUrls, bigUrls: bigUrls }
  };
})(typeof self !== 'undefined' ? self : this);
