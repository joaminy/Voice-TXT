/* 음성 → TXT — 기기 안 음성인식 일꾼(Web Worker, 모듈)
   녹음은 이 기기 밖으로 나가지 않는다. 인터넷은 음성인식 모델 파일을 처음 한 번 받을 때만 쓴다(Hugging Face).
   엔진
   - sense   : SenseVoice Small(8비트 양자화 ONNX) — onnxruntime-web(WASM, CPU)으로 직접 돌린다. 빠르다.
   - whisper : Whisper large-v3-turbo — Transformers.js로 돌린다(WebGPU가 되면 GPU, 아니면 CPU). 정확하지만 무겁다.
   공통: Silero VAD로 말소리 구간을 찾는다(화면 쪽 local.js가 구간을 묶어 보낸다). */
import { fbank, lfrCmvn, ctcGreedy, parseTokens, senseText, findLoop, attachParticles, dedupeParticles } from './local-dsp.js';

const BASE = new URL('./', self.location.href).href;
const MODEL_CACHE = 'voice-txt-models-v1';

let cfg = null;            // 화면에서 받은 설정 { threads, engine, ... }
let ort = null;            // onnxruntime-web(WASM 전용)
let tf = null;             // Transformers.js
let vad = null;            // { session, h, c, ctx, left }
let sense = null;          // { session, tokens, meta }
let whisper = null;        // { model, processor, tokenizer, device, dtype, ids }

function post(msg, transfer) { self.postMessage(msg, transfer || []); }
function progress(id, p) { post({ ev: 'progress', id: id, p: p }); }

class LocalError extends Error {
  constructor(code, message, extra) { super(message || code); this.code = code; if (extra) Object.assign(this, extra); }
}

/* ---------- 실행기 불러오기 ---------- */

async function loadOrt(threads) {
  if (ort) return ort;
  let m;
  try { m = await import('./vendor/ort/ort.wasm.min.mjs'); }
  catch (e) { throw new LocalError('network', '기기 안 엔진의 실행 파일을 받지 못했습니다(인터넷 연결을 확인하세요).', { detail: String(e && e.message || e).slice(0, 200) }); }
  m.env.wasm.wasmPaths = BASE + 'vendor/ort/';
  m.env.wasm.numThreads = threads;
  m.env.logLevel = 'error';
  ort = m;
  return ort;
}

// 정밀 엔진의 실행 파일(WebAssembly, 27 MB)은 24 MB 조각 둘로 나눠 두었다(GitHub 웹 올리기 한도). 이어 붙여서 넘긴다.
const TF_WASM = { name: 'vendor/tf/ort-wasm-simd-threaded.asyncify.wasm', parts: 2, bytes: 26861777 };

async function fetchParts(f) {
  const out = new Uint8Array(f.bytes);
  let off = 0;
  for (let i = 0; i < f.parts; i++) {
    const res = await fetch(BASE + f.name + '.part' + i);
    if (!res.ok) throw new LocalError('network', '정밀 엔진의 실행 파일을 받지 못했습니다(HTTP ' + res.status + ').');
    const b = new Uint8Array(await res.arrayBuffer());
    if (off + b.length > f.bytes) throw new LocalError('model-bad', '정밀 엔진의 실행 파일 크기가 맞지 않습니다.');
    out.set(b, off);
    off += b.length;
  }
  if (off !== f.bytes) throw new LocalError('model-bad', '정밀 엔진의 실행 파일 크기가 맞지 않습니다.');
  return out.buffer;
}

async function loadTf(threads) {
  if (tf) return tf;
  let m, bin;
  try {
    m = await import('./vendor/tf/transformers.min.js');
    bin = await fetchParts(TF_WASM);
  } catch (e) {
    if (e instanceof LocalError) throw e;
    throw new LocalError('network', '정밀 엔진의 실행 파일을 받지 못했습니다(인터넷 연결을 확인하세요).', { detail: String(e && e.message || e).slice(0, 200) });
  }
  m.env.allowLocalModels = false;
  m.env.useBrowserCache = true;
  m.env.backends.onnx.wasm.wasmPaths = BASE + 'vendor/tf/';
  m.env.backends.onnx.wasm.wasmBinary = bin;
  m.env.backends.onnx.wasm.numThreads = threads;
  try { m.env.backends.onnx.logLevel = 'error'; } catch (e) { /* 무시 */ }
  tf = m;
  return tf;
}

/* ---------- 이 기기가 할 수 있는 일 ---------- */

async function gpuInfo() {
  const out = { ok: false, f16: false, vendor: '', arch: '', reason: '' };
  if (!self.navigator || !navigator.gpu) { out.reason = 'no-api'; return out; }
  try {
    const a = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!a) { out.reason = 'no-adapter'; return out; }
    out.ok = true;
    out.f16 = a.features.has('shader-f16');
    const info = a.info || (a.requestAdapterInfo ? await a.requestAdapterInfo() : null);
    if (info) { out.vendor = info.vendor || ''; out.arch = info.architecture || ''; out.desc = info.description || ''; }
    out.maxBuffer = a.limits ? a.limits.maxBufferSize : 0;
  } catch (e) { out.reason = String(e && e.message || e).slice(0, 120); }
  return out;
}

async function caps() {
  return {
    coi: !!self.crossOriginIsolated,
    cores: (self.navigator && navigator.hardwareConcurrency) || 1,
    mem: (self.navigator && navigator.deviceMemory) || 0,
    gpu: await gpuInfo(),
    wasm: typeof WebAssembly === 'object'
  };
}

/* ---------- 모델 파일 받기·보관 ---------- */

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function sha256Hex(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  let s = '';
  for (let i = 0; i < d.length; i++) s += d[i].toString(16).padStart(2, '0');
  return s;
}

/**
 * 모델 파일을 기기 보관함(Cache Storage)에서 꺼내고, 없으면 받아서 넣는다.
 * 받는 동안에는 메모리에 쌓지 않고 보관함으로 바로 흘려 넣는다. 끊기면 세 번까지 처음부터 다시 받는다.
 * f: { url, bytes?, sha256? }
 */
async function getModelFile(f, onProgress, as) {
  const cache = await caches.open(MODEL_CACHE);
  let fromNet = false;
  for (let attempt = 0; ; attempt++) {
    let res = await cache.match(f.url);
    if (!res) {
      fromNet = true;
      let r;
      try {
        r = await fetch(f.url, { mode: 'cors', credentials: 'omit', redirect: 'follow' });
      } catch (e) {
        if (attempt >= 2) throw new LocalError('network', '모델 파일을 받지 못했습니다(인터넷 연결을 확인하세요).', { detail: String(e && e.message || e) });
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (!r.ok || !r.body) {
        if (r.status === 404) throw new LocalError('model-gone', '모델 파일을 찾을 수 없습니다(HTTP 404).');
        if (attempt >= 2) throw new LocalError('network', '모델 파일을 받지 못했습니다(HTTP ' + r.status + ').');
        await sleep(1500 * (attempt + 1));
        continue;
      }
      const total = f.bytes || Number(r.headers.get('content-length')) || 0;
      let got = 0, last = 0;
      const counter = new TransformStream({
        transform(chunk, ctl) {
          got += chunk.byteLength;
          const now = Date.now();
          if (now - last > 200) { last = now; onProgress(got, total); }
          ctl.enqueue(chunk);
        }
      });
      try {
        await cache.put(f.url, new Response(r.body.pipeThrough(counter), { headers: { 'Content-Type': 'application/octet-stream' } }));
      } catch (e) {
        await cache.delete(f.url).catch(() => {});
        if (e && (e.name === 'QuotaExceededError' || /quota/i.test(String(e.message)))) throw new LocalError('storage', '기기 저장 공간이 모자라 모델을 보관하지 못했습니다.');
        if (attempt >= 2) throw new LocalError('network', '모델 파일을 받다가 끊겼습니다. 다시 시도해 주세요.', { detail: String(e && e.message || e) });
        await sleep(1500 * (attempt + 1));
        continue;
      }
      if (total && got !== total) {
        await cache.delete(f.url).catch(() => {});
        if (attempt >= 2) throw new LocalError('network', '모델 파일이 끝까지 받아지지 않았습니다. 다시 시도해 주세요.');
        continue;
      }
      onProgress(got, total || got);
      res = await cache.match(f.url);
      if (!res) throw new LocalError('storage', '받은 모델 파일을 기기에 보관하지 못했습니다(저장 공간 또는 사생활 보호 모드 확인).');
    }
    if (as === 'text') return res.text();
    const buf = await res.arrayBuffer();
    const sizeOk = !f.bytes || buf.byteLength === f.bytes;
    // 받은 직후 한 번만 해시를 확인한다(바뀐 파일·깨진 파일 거르기)
    const hashOk = !sizeOk || !f.sha256 || !fromNet || (await sha256Hex(buf)) === f.sha256;
    if (sizeOk && hashOk) return buf;
    await cache.delete(f.url).catch(() => {});
    if (attempt >= 1) throw new LocalError('model-bad', '받은 모델 파일이 기대한 것과 다릅니다. 잠시 뒤 다시 시도해 주세요.');
  }
}

/* ---------- 말소리 찾기(Silero VAD) ---------- */

async function vadInit(threads) {
  if (vad) return;
  const o = await loadOrt(threads);
  const res = await fetch(BASE + 'models/silero_vad_16k.onnx');
  if (!res.ok) throw new LocalError('vad', '말소리 감지 파일을 읽지 못했습니다(HTTP ' + res.status + ').');
  const session = await o.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  vad = { session: session, h: null, c: null, ctx: new Float32Array(64), left: new Float32Array(0) };
  vadReset();
}

function vadReset() {
  if (!vad) return;
  vad.h = new ort.Tensor('float32', new Float32Array(128), [1, 1, 128]);
  vad.c = new ort.Tensor('float32', new Float32Array(128), [1, 1, 128]);
  vad.ctx = new Float32Array(64);
  vad.left = new Float32Array(0);
}

/** 소리를 이어 받아 512표본(32 ms) 창마다 말소리일 확률을 준다. 창에 못 미친 나머지는 다음 호출로 넘긴다(final이면 0으로 채워 마저 낸다). */
async function vadRun(pcm, final) {
  let x = pcm;
  if (vad.left.length) { x = new Float32Array(vad.left.length + pcm.length); x.set(vad.left); x.set(pcm, vad.left.length); }
  let n = Math.floor(x.length / 512);
  let rest = x.length - n * 512;
  if (final && rest) { const y = new Float32Array((n + 1) * 512); y.set(x); x = y; n++; rest = 0; }
  if (!n) { vad.left = x.slice(); return new Float32Array(0); }
  const rows = new Float32Array(n * 576);
  for (let k = 0; k < n; k++) {
    const o = k * 576, s = k * 512;
    if (k === 0) rows.set(vad.ctx, o); else rows.set(x.subarray(s - 64, s), o);
    rows.set(x.subarray(s, s + 512), o + 64);
  }
  const out = await vad.session.run({ input: new ort.Tensor('float32', rows, [n, 576]), h: vad.h, c: vad.c });
  vad.h = out.hn; vad.c = out.cn;
  vad.ctx = x.slice(n * 512 - 64, n * 512);
  vad.left = rest ? x.slice(n * 512) : new Float32Array(0);
  return new Float32Array(out.speech_probs.data);
}

/* ---------- SenseVoice ---------- */

async function senseLoad(m, id) {
  const o = await loadOrt(cfg.threads);
  const files = m.files;
  const total = files.reduce((a, f) => a + (f.bytes || 0), 0);
  const done = {};
  const report = (f) => (got) => { done[f.url] = got; progress(id, { phase: 'download', loaded: Object.values(done).reduce((a, b) => a + b, 0), total: total }); };
  const metaRes = await fetch(BASE + 'models/sensevoice-meta.json');
  if (!metaRes.ok) throw new LocalError('model-bad', '모델 설정 파일을 읽지 못했습니다.');
  const meta = await metaRes.json();
  const tokText = await getModelFile(files[1], report(files[1]), 'text');
  const tokens = parseTokens(tokText);
  if (tokens.length !== meta.vocab_size) throw new LocalError('model-bad', '토큰 파일이 모델과 맞지 않습니다(' + tokens.length + '개).');
  let buf = await getModelFile(files[0], report(files[0]));
  progress(id, { phase: 'init' });
  let session;
  try {
    session = await o.InferenceSession.create(new Uint8Array(buf), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  } catch (e) {
    throw new LocalError('init', '모델을 메모리에 올리지 못했습니다(' + String(e && e.message || e).slice(0, 160) + '). 다른 앱을 닫고 다시 시도해 주세요.');
  }
  buf = null;
  sense = {
    session: session, tokens: tokens, meta: meta,
    negMean: Float32Array.from(meta.neg_mean), invStd: Float32Array.from(meta.inv_stddev)
  };
  return { engine: 'sense', device: 'wasm', threads: o.env.wasm.numThreads };
}

async function senseRun(pcm, opt) {
  const t0 = performance.now();
  const fb = fbank(pcm);
  if (fb.frames < 8) return { text: '', ms: 0 };
  const lf = lfrCmvn(fb.data, fb.frames, sense.negMean, sense.invStd, sense.meta.lfr_m, sense.meta.lfr_n);
  const lang = sense.meta.lang[opt.lang] != null ? sense.meta.lang[opt.lang] : sense.meta.lang.ko;
  const feeds = {
    x: new ort.Tensor('float32', lf.data, [1, lf.frames, lf.dim]),
    x_length: new ort.Tensor('int32', Int32Array.from([lf.frames]), [1]),
    language: new ort.Tensor('int32', Int32Array.from([lang]), [1]),
    text_norm: new ort.Tensor('int32', Int32Array.from([opt.itn === false ? sense.meta.without_itn : sense.meta.with_itn]), [1])
  };
  const out = await sense.session.run(feeds);
  const lg = out.logits;
  const r = ctcGreedy(lg.data, lg.dims[1], lg.dims[2]);
  let text = senseText(r.ids, sense.tokens);
  if (opt.spacing) text = dedupeParticles(attachParticles(text));
  return { text: text, ms: Math.round(performance.now() - t0) };
}

/* ---------- Whisper (Transformers.js) ---------- */

async function whisperLoad(m, id) {
  const t = await loadTf(cfg.threads);
  const seen = {};
  const cb = (p) => {
    if (!p || !p.file) return;
    if (p.status === 'progress' || p.status === 'done') {
      seen[p.file] = { loaded: p.status === 'done' ? (p.total || (seen[p.file] && seen[p.file].total) || 0) : (p.loaded || 0), total: p.total || (seen[p.file] && seen[p.file].total) || 0 };
      let l = 0;
      for (const k in seen) l += seen[k].loaded;
      progress(id, { phase: 'download', loaded: l, total: m.bytes || 0 });
    }
  };
  const opts = { revision: m.rev || 'main', progress_callback: cb };
  let tokenizer, processor, model;
  try {
    tokenizer = await t.AutoTokenizer.from_pretrained(m.repo, opts);
    processor = await t.AutoProcessor.from_pretrained(m.repo, opts);
    progress(id, { phase: 'download', loaded: 0, total: m.bytes || 0 });
    model = await t.WhisperForConditionalGeneration.from_pretrained(m.repo, Object.assign({ dtype: m.dtype, device: m.device }, opts));
  } catch (e) {
    const msg = String(e && e.message || e);
    if (/quota/i.test(msg)) throw new LocalError('storage', '기기 저장 공간이 모자라 모델을 보관하지 못했습니다.');
    if (/Failed to fetch|NetworkError|network|fetch/i.test(msg) && !/session|webgpu|wasm/i.test(msg)) throw new LocalError('network', '모델 파일을 받지 못했습니다(인터넷 연결을 확인하세요).', { detail: msg.slice(0, 200) });
    throw new LocalError('init', '정밀 엔진을 이 기기에 올리지 못했습니다(' + msg.slice(0, 200) + ').', { device: m.device });
  }
  progress(id, { phase: 'init' });
  const g = model.generation_config || {};
  const tokId = (s) => { const v = tokenizer.convert_tokens_to_ids ? tokenizer.convert_tokens_to_ids(s) : null; return Array.isArray(v) ? v[0] : v; };
  whisper = {
    model: model, processor: processor, tokenizer: tokenizer, device: m.device, dtype: m.dtype,
    ids: {
      sot: g.decoder_start_token_id, prev: tokId('<|startofprev|>'), nots: g.no_timestamps_token_id,
      transcribe: g.task_to_id ? g.task_to_id.transcribe : tokId('<|transcribe|>'),
      lang: (code) => (g.lang_to_id && g.lang_to_id['<|' + code + '|>']) || tokId('<|' + code + '|>')
    }
  };
  // 첫 실행은 셰이더를 준비하느라 느리다. 짧은 무음으로 한 번 돌려 둔다(실패해도 본 작업에서 다시 확인된다).
  if (m.device === 'webgpu') {
    try { await whisperRun(new Float32Array(16000), { lang: 'ko', warm: true }); } catch (e) {
      whisper = null;
      try { await model.dispose(); } catch (e2) { /* 무시 */ }
      throw new LocalError('init', '이 기기의 GPU로는 정밀 엔진을 돌리지 못했습니다(' + String(e && e.message || e).slice(0, 160) + ').', { device: 'webgpu' });
    }
  }
  return { engine: 'whisper', device: m.device, dtype: m.dtype, threads: t.env.backends.onnx.wasm.numThreads };
}

function seqOf(out) {
  const s = out && out.sequences ? out.sequences : out;
  const l = s && s.tolist ? s.tolist() : s;
  return Array.from(l[0]).map(Number);
}

async function whisperGenerate(inputs, initIds, extra) {
  const w = whisper;
  const out = await w.model.generate(Object.assign({}, inputs, { decoder_input_ids: initIds, max_new_tokens: Math.max(48, 440 - initIds.length) }, extra || {}));
  const seq = seqOf(out);
  return w.tokenizer.decode(seq.slice(initIds.length), { skip_special_tokens: true }).replace(/\s+/g, ' ').trim();
}

/** 말하는 언어 알아내기: 첫 글자만 만들게 해 모델이 고른 언어 표시를 읽는다. 알 수 없으면 빈 글. */
async function whisperDetectLang(inputs) {
  const w = whisper;
  try {
    const out = await w.model.generate(Object.assign({}, inputs, { decoder_input_ids: [w.ids.sot], max_new_tokens: 1 }));
    const id = seqOf(out)[1];
    const map = (w.model.generation_config || {}).lang_to_id || {};
    for (const k in map) { if (map[k] === id) return k.replace(/[<|>]/g, ''); }
  } catch (e) { /* 알아내지 못하면 한국어로 */ }
  return '';
}

async function whisperRun(pcm, opt) {
  const w = whisper, t0 = performance.now();
  const inputs = await w.processor(pcm);
  let lang = /^[a-z]{2,3}$/.test(opt.lang || '') ? opt.lang : 'ko';
  if (opt.lang === 'auto' && !opt.warm) {
    // 자동 감지: 녹음마다 첫 묶음에서 한 번 알아내 그 녹음 끝까지 쓴다
    if (!w.auto || w.auto.key !== opt.langKey) w.auto = { key: opt.langKey, lang: (await whisperDetectLang(inputs)) || 'ko' };
    lang = w.auto.lang;
  }
  const init = [];
  if (opt.prompt && w.ids.prev != null) {
    // 단어 힌트: ‘앞에서 이런 말이 나왔다’고 알려 주는 방식(모델이 그 낱말의 표기를 따라가기 쉬워진다)
    const p = w.tokenizer.encode(' ' + opt.prompt, { add_special_tokens: false });
    if (p.length) { init.push(w.ids.prev); Array.prototype.push.apply(init, p.slice(-160)); }
  }
  init.push(w.ids.sot, w.ids.lang(lang) || w.ids.lang('ko'), w.ids.transcribe);
  if (w.ids.nots != null) init.push(w.ids.nots);
  // 준비 운동(warm)은 셰이더만 만들면 되므로 몇 글자만 만든다(무음에서 헛말이 길게 이어지지 않게)
  let text = await whisperGenerate(inputs, init, opt.warm ? { max_new_tokens: 3 } : null);
  let retried = false;
  if (!opt.warm && findLoop(text) >= 0) {
    // 같은 말이 기계적으로 되풀이되면(헛돎) 되풀이를 막고 한 번 더 받아 적는다
    retried = true;
    let again = '';
    try { again = await whisperGenerate(inputs, init, { no_repeat_ngram_size: 4 }); } catch (e) { again = ''; }
    const cut = findLoop(again);
    text = cut < 0 && again ? again : text.slice(0, Math.max(0, findLoop(text))).trim();
  }
  return { text: text, ms: Math.round(performance.now() - t0), retried: retried, lang: lang };
}

/* ---------- 명령 처리 ---------- */

const handlers = {
  async caps() { return caps(); },

  async init(m) {
    cfg = { threads: Math.max(1, m.threads | 0) };
    // 말소리 감지는 가벼우므로 정밀 엔진과 함께 쓸 때는 한 줄기만 쓴다(실행기 두 벌이 줄기를 나눠 쓰지 않게)
    await vadInit(m.engine === 'whisper' ? 1 : cfg.threads);
    return { ok: true };
  },

  async load(m, id) {
    if (!cfg) throw new LocalError('init', '준비되지 않았습니다.');
    if (m.model.kind === 'sense') return senseLoad(m.model, id);
    return whisperLoad(m.model, id);
  },

  async vad(m) {
    if (m.reset) vadReset();
    const probs = await vadRun(m.pcm, !!m.final);
    return { result: probs, transfer: [probs.buffer] };
  },

  async asr(m) {
    if (m.engine === 'sense') { if (!sense) throw new LocalError('init', '모델이 올라와 있지 않습니다.'); return senseRun(m.pcm, m.opt || {}); }
    if (!whisper) throw new LocalError('init', '모델이 올라와 있지 않습니다.');
    return whisperRun(m.pcm, m.opt || {});
  }

};

self.onmessage = async (e) => {
  const m = e.data || {};
  const fn = handlers[m.cmd];
  if (!fn) { post({ id: m.id, ok: false, error: { code: 'bad-cmd', message: '알 수 없는 명령: ' + m.cmd } }); return; }
  try {
    const r = await fn(m, m.id);
    if (r && r.transfer) post({ id: m.id, ok: true, result: r.result }, r.transfer);
    else post({ id: m.id, ok: true, result: r });
  } catch (err) {
    const msg = String((err && err.message) || err);
    post({ id: m.id, ok: false, error: { code: (err && err.code) || 'error', message: msg, detail: (err && err.detail) || '', device: (err && err.device) || '' } });
  }
};

post({ ev: 'ready' });
