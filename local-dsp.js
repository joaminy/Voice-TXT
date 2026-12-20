/* 음성 → TXT — 기기 안 음성인식에 쓰는 계산(순수 함수)
   - SenseVoice 입력 만들기: Kaldi 방식 fbank(80) → LFR(7장씩 6칸 이동) → 평균·분산 맞추기
   - CTC 결과를 글로 바꾸기
   일꾼(local-worker.js)이 불러 쓰고, 시험 코드도 그대로 불러 쓴다. */

export const SR = 16000;
const FRAME_LEN = 400;      // 25 ms
const FRAME_SHIFT = 160;    // 10 ms
const NFFT = 512;
const NMEL = 80;
const FLT_EPS = 1.1920928955078125e-7;

/* ---------- FFT(크기 512, 실수 입력) ---------- */

const COS = new Float64Array(NFFT / 2), SIN = new Float64Array(NFFT / 2), REV = new Uint16Array(NFFT);
(function init() {
  for (let i = 0; i < NFFT / 2; i++) { COS[i] = Math.cos(2 * Math.PI * i / NFFT); SIN[i] = Math.sin(2 * Math.PI * i / NFFT); }
  const bits = Math.log2(NFFT);
  for (let i = 0; i < NFFT; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); REV[i] = r; }
})();

/** re, im(길이 512)를 제자리에서 변환한다. */
function fft512(re, im) {
  for (let i = 0; i < NFFT; i++) { const j = REV[i]; if (j > i) { const t = re[i]; re[i] = re[j]; re[j] = t; } }
  im.fill(0);
  for (let size = 2; size <= NFFT; size <<= 1) {
    const half = size >> 1, step = NFFT / size;
    for (let s = 0; s < NFFT; s += size) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const c = COS[t], sn = SIN[t], a = s + k, b = a + half;
        const xr = re[b] * c + im[b] * sn, xi = im[b] * c - re[b] * sn;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
      }
    }
  }
}

/* ---------- Kaldi fbank ---------- */

const HAMMING = new Float64Array(FRAME_LEN);
for (let i = 0; i < FRAME_LEN; i++) HAMMING[i] = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (FRAME_LEN - 1));

const melScale = (f) => 1127 * Math.log(1 + f / 700);

/** 멜 필터 80개(20 Hz ~ 8 kHz). 필터마다 [시작 FFT 칸, 가중치들] */
const MEL = (function () {
  const nBins = NFFT / 2, binW = SR / NFFT;
  const lo = melScale(20), hi = melScale(SR / 2), d = (hi - lo) / (NMEL + 1);
  const out = [];
  for (let m = 0; m < NMEL; m++) {
    const left = lo + m * d, center = lo + (m + 1) * d, right = lo + (m + 2) * d;
    let first = -1; const w = [];
    for (let i = 0; i < nBins; i++) {
      const mel = melScale(binW * i);
      if (mel > left && mel < right) {
        if (first < 0) first = i;
        w.push(mel <= center ? (mel - left) / (center - left) : (right - mel) / (right - center));
      }
    }
    out.push({ first: Math.max(first, 0), w: Float64Array.from(w) });
  }
  return out;
})();

/**
 * 16 kHz 한 채널 소리(−1~1) → 로그 멜 필터뱅크 [T × 80] (Float32Array, 행 우선)
 * Kaldi 기본값과 같다: 창 25 ms·이동 10 ms, 해밍 창, 직류 제거, 프리엠퍼시스 0.97, 가장자리 자르기(snip_edges), 디더 없음.
 * SenseVoice는 16비트 정수 크기(×32768)의 입력으로 학습됐다.
 */
export function fbank(pcm) {
  const n = pcm.length;
  const T = n < FRAME_LEN ? 0 : 1 + Math.floor((n - FRAME_LEN) / FRAME_SHIFT);
  const out = new Float32Array(T * NMEL);
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT), pw = new Float64Array(NFFT / 2);
  for (let t = 0; t < T; t++) {
    const off = t * FRAME_SHIFT;
    let mean = 0;
    for (let i = 0; i < FRAME_LEN; i++) { const v = pcm[off + i] * 32768; re[i] = v; mean += v; }
    mean /= FRAME_LEN;
    for (let i = 0; i < FRAME_LEN; i++) re[i] -= mean;
    for (let i = FRAME_LEN - 1; i > 0; i--) re[i] -= 0.97 * re[i - 1];
    re[0] -= 0.97 * re[0];
    for (let i = 0; i < FRAME_LEN; i++) re[i] *= HAMMING[i];
    for (let i = FRAME_LEN; i < NFFT; i++) re[i] = 0;
    fft512(re, im);
    for (let i = 0; i < NFFT / 2; i++) pw[i] = re[i] * re[i] + im[i] * im[i];
    const row = t * NMEL;
    for (let m = 0; m < NMEL; m++) {
      const f = MEL[m], w = f.w; let e = 0;
      for (let k = 0; k < w.length; k++) e += w[k] * pw[f.first + k];
      out[row + m] = Math.log(e < FLT_EPS ? FLT_EPS : e);
    }
  }
  return { data: out, frames: T, dim: NMEL };
}

/**
 * LFR: 앞에 첫 장을 3번 덧대고, 7장씩 묶어 6장씩 이동한다(끝은 마지막 장으로 채움). FunASR·sherpa-onnx와 같은 방식.
 * 이어서 평균·분산을 맞춘다: (x + negMean) × invStd
 */
export function lfrCmvn(feat, frames, negMean, invStd, m = 7, n = 6) {
  const dim = NMEL, T = frames;
  if (T <= 0) return { data: new Float32Array(0), frames: 0, dim: dim * m };
  const pad = (m - 1) >> 1, outT = Math.ceil(T / n), D = dim * m;
  const out = new Float32Array(outT * D);
  for (let i = 0; i < outT; i++) {
    for (let j = 0; j < m; j++) {
      let src = i * n + j - pad;            // 덧대기 전의 장 번호
      if (src < 0) src = 0;
      if (src > T - 1) src = T - 1;
      const so = src * dim, dof = i * D + j * dim;
      for (let k = 0; k < dim; k++) out[dof + k] = (feat[so + k] + negMean[j * dim + k]) * invStd[j * dim + k];
    }
  }
  return { data: out, frames: outT, dim: D };
}

/** logits[T × V]에서 장마다 가장 큰 칸을 고르고, 같은 것이 이어지면 하나로, 빈칸(0)은 뺀다. 각 토큰이 처음 나온 장 번호도 함께 준다. */
export function ctcGreedy(logits, T, V) {
  const ids = [], at = [];
  let prev = -1;
  for (let t = 0; t < T; t++) {
    const o = t * V;
    let best = 0, bv = logits[o];
    for (let v = 1; v < V; v++) { const x = logits[o + v]; if (x > bv) { bv = x; best = v; } }
    if (best !== prev && best !== 0) { ids.push(best); at.push(t); }
    prev = best;
  }
  return { ids, at };
}

/** tokens.txt("조각 번호" 줄들) → 번호로 찾는 배열 */
export function parseTokens(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (!line) continue;
    const sp = line.lastIndexOf(' ');
    if (sp < 0) continue;
    const id = parseInt(line.slice(sp + 1), 10);
    if (id >= 0) out[id] = line.slice(0, sp);
  }
  return out;
}

/** SenseVoice 토큰 번호들 → 글. 앞의 네 개(언어·감정·종류·표기 방식 표시)는 글이 아니다. */
export function senseText(ids, tokens) {
  let s = '';
  for (let i = 4; i < ids.length; i++) {
    const p = tokens[ids[i]];
    if (!p || /^<\|.*\|>$/.test(p)) continue;
    s += p;
  }
  return s.replace(/\u2581/g, ' ').replace(/\s+/g, ' ').trim();
}

/* ---------- 받아 적은 글 다듬기 ---------- */

// 앞말에 붙여 쓰는 조사·어미(홀로는 낱말이 되지 않는 것만 골랐다). 빠른 엔진이 ‘검사 를’, ‘단계 는’처럼 띄어 적는 것을 붙인다.
const ATTACH = new Set(('는 은 를 을 의 에 에서 에게 에겐 에는 에도 에서는 에서도 에게서 께 께서 으로 로 으로는 로는 으로도 로도 으로서 로서 으로써 로써 ' +
  '와 과 도 까지 부터 처럼 마다 조차 마저 밖에 한테 이랑 랑 이라고 라고 이라는 라는 이란 란 이나 이든 든지 이든지 ' +
  '입니다 입니까 이다 이고 이며 이지만 인데 이라서 이어서 이었다 였다 이었습니다 였습니다 이에요 예요 이죠 이지요 ' +
  '습니다 습니까 겠습니다 겠습니까 고 며 지만 는데 은데 니까 으니까 려고 으려고 도록 거든요 잖아요 네요 군요 죠 지요').split(' '));

/** ‘낱말 조사’처럼 떨어진 조사·어미를 앞말에 붙인다. 글자는 바꾸지 않고 띄어쓰기만 고친다. */
export function attachParticles(text) {
  const lines = String(text || '').split('\n');
  for (let li = 0; li < lines.length; li++) {
    const parts = lines[li].split(' ');
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const w = parts[i];
      const core = w.replace(/[.,!?。、…~"'”’)\]]+$/, '');
      const prev = out.length ? out[out.length - 1] : '';
      if (core && ATTACH.has(core) && /[가-힣]$/.test(prev)) out[out.length - 1] = prev + w;
      else out.push(w);
    }
    lines[li] = out.join(' ');
  }
  return lines.join('\n');
}

/**
 * 빠른 엔진은 낱말 끝의 조사를 두 번 적을 때가 있다(‘수요일에에’, ‘숙제를를’). 겹쳐 적힌 조사 하나를 지운다.
 * 겹쳐도 바른 말이 되는 조사(가을을, 평가가, 논의의, 포도도 등)는 건드리지 않도록 ‘에·를·는’만 다룬다.
 */
export function dedupeParticles(text) {
  return String(text || '').replace(/([가-힣])(에에|를를|는는)(?=[\s.,!?。、…~"'”’)\]]|$)/g, (m, a, b) => a + b[0]);
}

/** 같은 말이 기계적으로 되풀이되는지(음성인식이 헛도는 흔한 모습). 되풀이가 시작되는 위치를 준다(없으면 −1). */
export function findLoop(text) {
  const t = String(text || '');
  if (t.length < 24) return -1;
  // 길이 2~40자의 토막이 바로 이어서 4번 이상(짧은 토막은 6번 이상) 되풀이
  const re = /(.{2,40}?)\1{3,}/g;
  let m;
  while ((m = re.exec(t))) {
    const unit = m[1], reps = m[0].length / unit.length;
    if (!unit.trim()) continue;
    if (unit.trim().length >= 4 ? reps >= 4 : reps >= 6) return m.index + unit.length;
    re.lastIndex = m.index + 1;
  }
  return -1;
}
