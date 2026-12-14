/* 음성 → TXT — 음성인식 엔진 연결
   - Google Gemini 3.5 Transcribe (generateContent, 소리를 요청에 담아 보냄 → 안 되면 Files API로 올린 뒤 바로 지움)
   - OpenAI gpt-transcribe (/v1/audio/transcriptions)
   API 키는 사용자의 기기에서 해당 회사 주소로만 보낸다. */
(function (root) {
  'use strict';

  var GEMINI_BASE = 'https://generativelanguage.googleapis.com';
  var OPENAI_BASE = 'https://api.openai.com';

  class SttError extends Error {
    constructor(code, message, extra) {
      super(message || code);
      this.code = code;            // key, quota, rate, model, bad-request, too-large, server, network, timeout, blocked, empty, aborted, inline
      if (extra) Object.assign(this, extra);
    }
  }

  function sleep(ms, signal) {
    return new Promise(function (res, rej) {
      var t = setTimeout(res, ms);
      if (signal) signal.addEventListener('abort', function () { clearTimeout(t); rej(abortErr()); }, { once: true });
    });
  }
  function abortErr() { var e = new Error('중지했습니다'); e.name = 'AbortError'; return e; }

  /** 한 요청: 시간 제한(기본 8분)과 중지 신호를 함께 건다. */
  async function request(url, init, signal, timeoutMs) {
    var ctl = new AbortController(), timedOut = false;
    var onAbort = function () { ctl.abort(); };
    if (signal) { if (signal.aborted) throw abortErr(); signal.addEventListener('abort', onAbort, { once: true }); }
    var timer = setTimeout(function () { timedOut = true; ctl.abort(); }, timeoutMs || 480000);
    try {
      init.signal = ctl.signal;
      var res = await fetch(url, init);
      var text = await res.text();
      var json = null;
      try { json = text ? JSON.parse(text) : null; } catch (e) { /* JSON이 아님 */ }
      return { res: res, json: json, text: text };
    } catch (e) {
      if (signal && signal.aborted) throw abortErr();
      if (timedOut) throw new SttError('timeout', '응답이 너무 오래 걸렸습니다');
      throw new SttError('network', '인터넷 연결 또는 접속이 막혔습니다 (' + (e && e.message || e) + ')');
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  function blobToBase64(blob) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { var s = String(fr.result); res(s.slice(s.indexOf(',') + 1)); };
      fr.onerror = function () { rej(fr.error); };
      fr.readAsDataURL(blob);
    });
  }

  function parseSeconds(v) {
    if (v == null) return null;
    if (typeof v === 'number') return v;
    if (typeof v === 'object' && v.seconds != null) return Number(v.seconds) + (Number(v.nanos) || 0) / 1e9;
    var m = /^(-?[\d.]+)s?$/.exec(String(v).trim());
    return m ? parseFloat(m[1]) : null;
  }

  /* ---------- 오류 해석 ---------- */

  function retryDelayOf(r) {
    var ra = r.res && r.res.headers && r.res.headers.get('retry-after');
    if (ra && /^\d+(\.\d+)?$/.test(ra)) return parseFloat(ra) * 1000;
    var det = r.json && r.json.error && r.json.error.details;
    if (Array.isArray(det)) {
      for (var i = 0; i < det.length; i++) {
        if (det[i] && det[i].retryDelay) { var s = parseSeconds(det[i].retryDelay); if (s != null) return s * 1000; }
      }
    }
    return null;
  }

  function dailyQuota(r) {
    var det = r.json && r.json.error && r.json.error.details, s = JSON.stringify(det || '');
    return /PerDay|per_day|daily/i.test(s);
  }

  function serverMessage(r) {
    var e = r.json && r.json.error;
    var m = (e && (e.message || e.status)) || (r.text || '').slice(0, 300);
    return String(m || ('HTTP ' + r.res.status)).replace(/\s+/g, ' ').trim();
  }

  /** HTTP 응답을 오류로 바꾼다. 다시 시도할 만한 오류에는 retry: true를 붙인다. */
  function httpError(engine, r) {
    var st = r.res.status, msg = serverMessage(r), e = r.json && r.json.error, code = (e && (e.code || e.type || e.status)) || '';
    if (st === 401 || /invalid_api_key|API_KEY_INVALID|API key not valid|API key expired/i.test(msg + ' ' + JSON.stringify(e || ''))) {
      return new SttError('key', 'API 키가 맞지 않습니다. 설정에서 키를 확인하세요.', { detail: msg });
    }
    if (st === 403) return new SttError('key', '이 키로는 쓸 수 없습니다(권한·사용 설정·지역 제한). ' + msg, { detail: msg });
    if (st === 404) return new SttError('model', '모델을 찾을 수 없습니다. 설정의 모델 이름을 확인하세요. (' + msg + ')', { detail: msg });
    if (st === 413) return new SttError('too-large', '보낸 소리 파일이 너무 큽니다. (' + msg + ')', { detail: msg });
    if (st === 429) {
      if (/insufficient_quota|billing|exceeded your current quota/i.test(msg + ' ' + code) && engine === 'openai') {
        return new SttError('quota', 'OpenAI 계정의 잔액(크레딧)이 없거나 한도를 넘었습니다. 결제·충전 상태를 확인하세요.', { detail: msg });
      }
      if (dailyQuota(r)) return new SttError('quota', '오늘 쓸 수 있는 무료 사용량을 다 썼습니다. 내일 다시 하거나 결제를 연결하세요. (' + msg + ')', { detail: msg });
      return new SttError('rate', '요청이 몰려 잠시 막혔습니다.', { detail: msg, retry: true, wait: retryDelayOf(r) });
    }
    if (st >= 500) return new SttError('server', '음성인식 서버가 잠시 응답하지 못했습니다. (' + st + ')', { detail: msg, retry: true, wait: retryDelayOf(r) });
    if (st === 400 && engine === 'gemini' && /inline|inline_data|inlineData|file_data|fileData|not supported|unsupported|request payload size|too large/i.test(msg)) {
      return new SttError('inline', msg, { detail: msg });
    }
    return new SttError('bad-request', '요청을 받아들이지 않았습니다: ' + msg, { detail: msg });
  }

  /** 다시 시도할 만한 오류(잠시 막힘·서버 오류·연결 끊김·시간 초과)는 최대 4번까지 기다렸다가 다시 보낸다. */
  async function withRetry(fn, signal, onWait) {
    var waits = [3000, 8000, 20000, 45000];
    for (var attempt = 0; ; attempt++) {
      try { return await fn(attempt); }
      catch (e) {
        if (e && e.name === 'AbortError') throw e;
        var retryable = e instanceof SttError && (e.retry || e.code === 'network' || e.code === 'timeout');
        if (!retryable || attempt >= waits.length) throw e;
        var w = e.wait != null ? Math.min(Math.max(e.wait, 1000), 90000) : waits[attempt];
        if (e.wait != null && e.wait > 90000) throw new SttError('quota', '사용 한도에 걸렸습니다. 잠시 뒤에 다시 하세요. (' + (e.detail || '') + ')');
        w = Math.round(w * (0.85 + Math.random() * 0.3));
        if (onWait) onWait(w, e);
        await sleep(w, signal);
      }
    }
  }

  /* ---------- Gemini ---------- */

  function geminiConfig(opt) {
    var c = {};
    var langs = opt.lang === 'ko' ? ['ko-KR'] : opt.lang === 'ko+en' ? ['ko-KR', 'en-US'] : [];
    if (langs.length) c.languageCodes = langs;
    if (opt.speakers) {
      c.diarization = true;                       // 화자 구분은 단어 힌트·읽기 좋게 모드와 같이 쓸 수 없다
    } else {
      if (opt.vocab && opt.vocab.length) c.customVocabulary = opt.vocab.slice(0, 1000);
      if (opt.style === 'smart') c.mode = 'SMART';
    }
    return c;
  }

  async function geminiUpload(blob, mime, key, signal) {
    var start = await request(GEMINI_BASE + '/upload/v1beta/files', {
      method: 'POST',
      headers: {
        'x-goog-api-key': key, 'Content-Type': 'application/json',
        'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': String(blob.size), 'X-Goog-Upload-Header-Content-Type': mime
      },
      body: JSON.stringify({ file: { display_name: 'voice-txt' } })
    }, signal, 120000);
    if (!start.res.ok) throw httpError('gemini', start);
    var url = start.res.headers.get('x-goog-upload-url');
    if (!url) throw new SttError('network', '파일 올리기 주소를 받지 못했습니다');
    var up = await request(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
      body: blob
    }, signal, 300000);
    if (!up.res.ok) throw httpError('gemini', up);
    var f = up.json && (up.json.file || up.json);
    if (!f || !f.uri) throw new SttError('server', '올린 파일 정보를 받지 못했습니다');
    // 처리 중이면 잠시 기다린다(소리 파일은 보통 바로 끝난다)
    for (var i = 0; i < 20 && f.state === 'PROCESSING'; i++) {
      await sleep(1500, signal);
      var g = await request(GEMINI_BASE + '/v1beta/' + f.name, { headers: { 'x-goog-api-key': key } }, signal, 30000);
      if (g.res.ok && g.json) f = g.json.file || g.json;
    }
    if (f.state === 'FAILED') throw new SttError('server', '올린 소리 파일을 서버가 처리하지 못했습니다');
    return f;
  }

  function geminiDelete(name, key) {
    if (!name) return;
    fetch(GEMINI_BASE + '/v1beta/' + name, { method: 'DELETE', headers: { 'x-goog-api-key': key } }).catch(function () { /* 48시간 뒤 자동 삭제 */ });
  }

  function parseGemini(j, wantSpeakers) {
    var cand = j && j.candidates && j.candidates[0];
    if (!cand) {
      var br = j && j.promptFeedback && j.promptFeedback.blockReason;
      if (br) throw new SttError('blocked', '이 구간은 안전 정책 때문에 변환되지 않았습니다 (' + br + ')');
      throw new SttError('empty', '결과가 비어 있습니다');
    }
    var parts = (cand.content && cand.content.parts) || [];
    var turns = [], plain = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p.thought) continue;
      var tr = p.audioTranscription || p.audio_transcription || null;
      var text = (p.text || (tr && tr.text) || '').trim();
      if (!text && tr && Array.isArray(tr.words)) text = tr.words.map(function (w) { return w.word; }).join(' ').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      var sp = tr && (tr.speakerLabel || tr.speaker_label);
      var st = tr ? parseSeconds(tr.startOffset || tr.start_offset || (tr.words && tr.words[0] && (tr.words[0].startOffset || tr.words[0].start_offset))) : null;
      if (sp) turns.push({ speaker: String(sp), start: st, text: text });
      else plain.push({ speaker: null, start: st, text: text });
    }
    var out = wantSpeakers && turns.length ? turns : plain.length ? plain : turns;
    var fr = cand.finishReason;
    if (!out.length && fr && ['STOP', 'FINISH_REASON_UNSPECIFIED', 'MAX_TOKENS'].indexOf(fr) < 0) {
      throw new SttError('blocked', '이 구간은 변환되지 않았습니다 (' + fr + ')');
    }
    return { turns: out, finish: fr || '', truncated: fr === 'MAX_TOKENS' };
  }

  /**
   * Gemini로 한 구간을 받아 적는다.
   * a: { blob, mime }, o: { key, model, lang, vocab[], speakers, style, transport('inline'|'files'), minimal, proven }
   *   proven: 이 작업의 앞 구간이 같은 방식·설정으로 이미 성공함 → 설정 문제가 아니므로 설정을 빼며 다시 보내지 않는다
   * 서버가 요청 형식을 거절(400)하면 순서대로 바꿔 다시 보낸다:
   *   소리를 요청에 담기 → 파일로 올리기, 그래도 안 되면 추가 설정(단어 힌트·화자 구분·다듬기)을 빼고.
   * 반환: { turns, finish, truncated, transport, minimal, downgradeReason }
   */
  async function geminiTranscribe(a, o, signal, onWait) {
    var model = (o.model || 'gemini-3.5-transcribe').replace(/^models\//, '');
    var url = GEMINI_BASE + '/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
    var full = geminiConfig(o), basic = geminiConfig({ lang: o.lang });
    var hasExtras = JSON.stringify(full) !== JSON.stringify(basic);
    var once = async function (transport, cfg) {
      var fileInfo = null, part;
      if (transport === 'files') {
        fileInfo = await geminiUpload(a.blob, a.mime, o.key, signal);
        part = { fileData: { mimeType: fileInfo.mimeType || a.mime, fileUri: fileInfo.uri } };
      } else {
        part = { inlineData: { mimeType: a.mime, data: await blobToBase64(a.blob) } };
      }
      try {
        var r = await request(url, {
          method: 'POST',
          headers: { 'x-goog-api-key': o.key, 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [part] }], generationConfig: { audioTranscriptionConfig: cfg } })
        }, signal);
        if (!r.res.ok) throw httpError('gemini', r);
        if (!r.json) throw new SttError('server', '응답을 읽지 못했습니다', { retry: true });
        return parseGemini(r.json, !!(cfg.diarization));
      } finally {
        if (fileInfo) geminiDelete(fileInfo.name, o.key);
      }
    };
    var t0 = o.transport === 'files' ? 'files' : 'inline';
    var cfg0 = o.minimal && hasExtras ? basic : full;
    var attempt = async function (tr, cfg) {
      var out = await withRetry(function () { return once(tr, cfg); }, signal, onWait);
      out.transport = tr;
      out.minimal = cfg === basic && hasExtras;
      return out;
    };
    var firstErr;
    try { return await attempt(t0, cfg0); }
    catch (e) {
      // 형식 거절(400류)일 때만 다른 방법으로 다시. 키·한도·서버 오류는 그대로 알린다
      if (!(e instanceof SttError) || ['inline', 'too-large', 'bad-request'].indexOf(e.code) < 0) throw e;
      if (o.proven && e.code === 'bad-request') throw e;   // 같은 설정이 앞에서 통했으니 이 구간만의 문제
      firstErr = e;
    }
    var canDrop = hasExtras && cfg0 !== basic && !o.proven, plan = [];
    if (firstErr.code === 'inline' || firstErr.code === 'too-large') {
      // 소리 담는 방식 문제로 보이면: 파일로 올리기 → (그래도 안 되면) 추가 설정 빼기
      if (t0 === 'inline') plan.push(['files', cfg0]);
      if (canDrop) plan.push([t0 === 'inline' ? 'files' : t0, basic]);
    } else {
      // 설정 문제로 보이면: 추가 설정 빼기 → 파일로 올리기
      if (canDrop) plan.push([t0, basic]);
      if (t0 === 'inline') { plan.push(['files', cfg0]); if (canDrop) plan.push(['files', basic]); }
    }
    for (var i = 0; i < plan.length; i++) {
      try {
        var out = await attempt(plan[i][0], plan[i][1]);
        if (out.minimal) out.downgradeReason = firstErr.detail || firstErr.message;
        return out;
      } catch (e2) {
        if (!(e2 instanceof SttError) || ['inline', 'too-large', 'bad-request'].indexOf(e2.code) < 0) throw e2;
      }
    }
    throw firstErr;
  }

  /* ---------- OpenAI ---------- */

  /**
   * OpenAI로 한 구간을 받아 적는다.
   * a: { blob, mime, ext }, o: { key, model, lang, vocab[], context, prevText }
   */
  async function openaiTranscribe(a, o, signal, onWait) {
    var model = o.model || 'gpt-transcribe';
    var modern = /^gpt-(live-)?transcribe/.test(model);
    var vocab = (o.vocab || []).map(function (k) { return String(k).replace(/[<>\r\n]/g, ' ').trim().slice(0, 80); }).filter(Boolean).slice(0, 100);
    // 문맥은 짧게: 모델마다 길이 한도가 달라(whisper-1은 224토큰) 넘으면 요청 전체가 거절된다
    var context = String(o.context || '').trim().slice(0, 200);
    var prev = String(o.prevText || '').slice(-120);
    var once = async function (minimal) {
      var fd = new FormData();
      fd.append('model', model);
      fd.append('file', a.blob, 'audio.' + (a.ext || 'ogg'));
      var ctx = [];
      if (!minimal && context) ctx.push(context);
      if (!minimal && prev) ctx.push('바로 앞부분: …' + prev);
      if (modern) {
        var langs = o.lang === 'ko' ? ['ko'] : o.lang === 'ko+en' ? ['ko', 'en'] : [];
        langs.forEach(function (l) { fd.append('languages[]', l); });
        if (!minimal) vocab.forEach(function (w) { fd.append('keywords[]', w); });
        if (ctx.length) fd.append('prompt', ctx.join('\n'));
      } else {
        if (o.lang === 'ko' || o.lang === 'ko+en') fd.append('language', 'ko');
        if (!minimal && vocab.length) ctx.unshift('나오는 낱말: ' + vocab.slice(0, 30).join(', '));
        if (ctx.length) fd.append('prompt', ctx.join('\n').slice(0, 400));
        fd.append('response_format', 'json');
      }
      var r = await request(OPENAI_BASE + '/v1/audio/transcriptions', {
        method: 'POST', headers: { Authorization: 'Bearer ' + o.key }, body: fd
      }, signal);
      if (!r.res.ok) throw httpError('openai', r);
      var text = r.json && typeof r.json.text === 'string' ? r.json.text : (r.json ? '' : r.text);
      return { turns: text.trim() ? [{ speaker: null, start: null, text: text.trim() }] : [], finish: 'STOP', truncated: false };
    };
    var hasExtras = !!(vocab.length || context || prev);
    if (o.minimal || !hasExtras) {
      var r0 = await withRetry(function () { return once(true); }, signal, onWait);
      r0.minimal = !!(o.minimal && hasExtras);
      return r0;
    }
    try {
      var r1 = await withRetry(function () { return once(false); }, signal, onWait);
      r1.minimal = false;
      return r1;
    } catch (e) {
      // 단어 힌트·문맥 때문에 거절됐을 수 있으니, 빼고 한 번 더(같은 설정이 앞 구간에서 통했으면 그대로 알린다)
      if (!(e instanceof SttError) || e.code !== 'bad-request' || o.proven) throw e;
      var r2 = await withRetry(function () { return once(true); }, signal, onWait);
      r2.minimal = true;
      r2.downgradeReason = e.detail || e.message;
      return r2;
    }
  }

  /* ---------- 키 확인 ---------- */

  async function checkKey(engine, key, model) {
    if (!key) return { ok: false, msg: '키를 넣어 주세요.' };
    var r;
    try {
      if (engine === 'gemini') {
        var m = (model || 'gemini-3.5-transcribe').replace(/^models\//, '');
        r = await request(GEMINI_BASE + '/v1beta/models/' + encodeURIComponent(m), { headers: { 'x-goog-api-key': key } }, null, 20000);
      } else {
        r = await request(OPENAI_BASE + '/v1/models/' + encodeURIComponent(model || 'gpt-transcribe'), { headers: { Authorization: 'Bearer ' + key } }, null, 20000);
      }
    } catch (e) { return { ok: false, msg: e.message }; }
    if (r.res.ok) return { ok: true, msg: '키가 맞고, 모델(' + (model || '') + ')을 쓸 수 있습니다.' };
    var err = httpError(engine, r);
    if (err.code === 'model') return { ok: false, msg: '키는 맞지만 이 모델을 찾지 못했습니다. 모델 이름을 확인하세요. (' + err.detail + ')' };
    return { ok: false, msg: err.message };
  }

  root.VTStt = {
    SttError: SttError,
    gemini: geminiTranscribe,
    openai: openaiTranscribe,
    checkKey: checkKey,
    _: { geminiConfig: geminiConfig, parseGemini: parseGemini, httpError: httpError, parseSeconds: parseSeconds }
  };
})(typeof self !== 'undefined' ? self : this);
