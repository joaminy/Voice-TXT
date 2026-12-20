/* 음성 → TXT — 띄어쓰기 다듬기 일꾼(Web Worker, 모듈)
   빠른 엔진(SenseVoice)은 ‘검사 를’, ‘확 인하 겠습니다’처럼 낱말을 쪼개 적을 때가 있다.
   한국어 형태소 분석기 Kiwi로 띄어쓰기만 바로잡는다. 글자는 한 자도 바꾸지 않는다(바뀌면 원래 글을 그대로 둔다).
   모든 처리는 이 기기 안에서 한다. 이 일꾼은 이 앱의 파일 말고는 어디와도 통신하지 않는다. */
import { KiwiBuilder } from './vendor/kiwi/index.js';

const BASE = new URL('./', self.location.href).href;
// [파일 이름, 크기, 조각 수] — 크기는 진행률 계산용. 25 MB를 넘는 파일은 24 MB 조각(<이름>.part0 …)으로 나눠 두었다.
const FILES = [
  ['cong.mdl', 92814558, 4], ['multi.dict', 12064440], ['nounchr.mdl', 9734234], ['sj.morph', 8682238], ['default.dict', 3090551],
  ['extract.mdl', 17370], ['combiningRule.txt', 3732], ['dialect.dict', 644], ['contraction.dict', 521], ['typo.dict', 395]
];
const TOTAL = FILES.reduce((a, f) => a + f[1], 0);

let kiwi = null, kiwiWords = '';

function post(m) { self.postMessage(m); }

async function readAll(res, onChunk) {
  if (!res.body || !res.body.getReader) { const b = new Uint8Array(await res.arrayBuffer()); onChunk(b.length); return b; }
  const reader = res.body.getReader(), parts = [];
  let n = 0;
  for (;;) {
    const r = await reader.read();
    if (r.done) break;
    parts.push(r.value); n += r.value.length; onChunk(r.value.length);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** 조각으로 나눠 둔 파일을 차례로 읽어 한 덩어리로 잇는다(크기를 아는 채로 한 번만 자리를 잡는다) */
async function readParts(name, size, parts, onChunk) {
  const out = new Uint8Array(size);
  let off = 0;
  for (let i = 0; i < parts; i++) {
    const res = await fetch(BASE + 'models/kiwi/' + name + '.part' + i);
    if (!res.ok) throw new Error('띄어쓰기 사전 파일을 읽지 못했습니다(' + name + ' 조각 ' + i + ', HTTP ' + res.status + ')');
    const b = await readAll(res, onChunk);
    if (off + b.length > size) throw new Error('띄어쓰기 사전 파일 크기가 맞지 않습니다(' + name + ')');
    out.set(b, off);
    off += b.length;
  }
  if (off !== size) throw new Error('띄어쓰기 사전 파일 크기가 맞지 않습니다(' + name + ')');
  return out;
}

async function build(words, id) {
  const modelFiles = {};
  let got = 0, last = 0;
  const tick = (n) => {
    got += n;
    const now = Date.now();
    if (now - last > 200) { last = now; post({ ev: 'progress', id: id, p: { phase: 'download', loaded: got, total: TOTAL } }); }
  };
  for (const [name, size, parts] of FILES) {
    if (parts) { modelFiles[name] = await readParts(name, size, parts, tick); continue; }
    const res = await fetch(BASE + 'models/kiwi/' + name);
    if (!res.ok) throw new Error('띄어쓰기 사전 파일을 읽지 못했습니다(' + name + ', HTTP ' + res.status + ')');
    modelFiles[name] = await readAll(res, tick);
  }
  post({ ev: 'progress', id: id, p: { phase: 'init' } });
  const builder = await KiwiBuilder.create(BASE + 'vendor/kiwi/kiwi-wasm.wasm');
  const userWords = words.map((w) => ({ word: w, tag: 'NNP', score: 0 }));
  try {
    kiwi = await builder.build({ modelFiles: modelFiles, modelType: 'cong', userWords: userWords });
  } catch (e) {
    if (!userWords.length) throw e;
    kiwi = await builder.build({ modelFiles: modelFiles, modelType: 'cong' });   // 사용자 낱말 때문에 실패했으면 빼고 다시
  }
  kiwiWords = words.join('\n');
}

const strip = (s) => s.replace(/\s+/g, '');

/** 낱말 사이 빈칸 위치: 빈칸을 뺀 글자 i 앞에 빈칸이 있으면 1 */
function gapsOf(s, n) {
  const g = new Uint8Array(n + 1);
  let i = 0;
  for (const ch of s) { if (/\s/.test(ch)) { if (i <= n) g[i] = 1; } else i++; }
  return g;
}

/**
 * 한 줄의 띄어쓰기를 고친다.
 * - 떨어진 것을 붙이기: Kiwi가 빈칸을 무시하고 다시 본 결과(A)를 따른다.
 * - 붙은 것을 떼기: A와, 빈칸을 존중한 결과(B)가 둘 다 떼라고 할 때만 뗀다(사전에 없는 이름·용어가 음절로 쪼개지는 것을 막는다).
 */
function respaceLine(text) {
  const t = String(text || '');
  if (!/[가-힣]/.test(t) || t.length < 3) return t;
  const base = strip(t);
  let A, B;
  try { A = kiwi.space(t, true); B = kiwi.space(t, false); } catch (e) { return t; }
  if (strip(A) !== base || strip(B) !== base) return t;       // 글자가 달라졌으면 손대지 않는다
  const chars = Array.from(base), n = chars.length;
  const g0 = gapsOf(t, n), gA = gapsOf(A, n), gB = gapsOf(B, n);
  let out = '';
  for (let i = 0; i < n; i++) {
    const sp = g0[i] ? gA[i] : (gA[i] && gB[i]);
    if (sp && out) out += ' ';
    out += chars[i];
  }
  return out;
}

self.onmessage = async (e) => {
  const m = e.data || {};
  try {
    if (m.cmd === 'respace') {
      const words = (m.words || []).filter((w) => /^[가-힣A-Za-z0-9]{2,20}$/.test(w) && /[가-힣]/.test(w)).slice(0, 300);
      if (!kiwi || kiwiWords !== words.join('\n')) await build(words, m.id);
      const out = (m.lines || []).map(respaceLine);
      post({ id: m.id, ok: true, result: out });
    } else {
      post({ id: m.id, ok: false, error: { message: '알 수 없는 명령' } });
    }
  } catch (err) {
    post({ id: m.id, ok: false, error: { message: String((err && err.message) || err).slice(0, 300) } });
  }
};

post({ ev: 'ready' });
