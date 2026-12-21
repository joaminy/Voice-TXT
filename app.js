/* 음성 → TXT — 화면과 작업 흐름 */
(function () {
  'use strict';

  var A = window.VTAudio, S = window.VTStt, L = window.VTLocal, SR = A.SR;
  var SETTINGS_KEY = 'vt-settings-v2', OLD_SETTINGS_KEY = 'vt-settings-v1';
  var KEY_STORE = { gemini: 'vt-key-gemini', openai: 'vt-key-openai' };
  var INSTALL_KEY = 'vt-install-dismissed';
  var SPEED_KEY = 'vt-local-speed';
  var COI_RELOAD_KEY = 'vt-coi-reload';
  var SHARE_CACHE = 'voice-txt-share';
  var IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var PRICE = { gemini: 0.005, openai: 0.0045 };          // 달러/분, 2026년 12월 기준
  var MB_PER_MIN = { opus: 0.24, wav: 1.92 };
  var ENGINE_NAME = { local: '기기 안', gemini: 'Gemini', openai: 'OpenAI' };
  var KIND_NAME = { sense: '빠른 엔진', whisper: '정밀 엔진' };
  var AUDIO_EXT = /\.(m4a|mp3|wav|aac|ogg|oga|opus|webm|flac|mp4|m4b|3gp|3ga|amr|wma|aiff?|caf|mov)$/i;

  var DEFAULTS = {
    engine: 'local', localKind: 'sense', whisperVariant: 'auto', fixes: '',
    spacing: !(navigator.deviceMemory && navigator.deviceMemory < 4),      // 띄어쓰기 다듬기(Kiwi): 메모리가 작은 기기에서는 꺼 둔다
    lang: 'ko+en', speakers: false, timestamps: false, lineBreaks: true, style: 'verbatim',
    vocab: '', context: '', upload: 'opus', geminiModel: 'gemini-3.5-transcribe', openaiModel: 'gpt-transcribe',
    windows: false, geminiTransport: 'inline', notice: {}
  };

  var migrated = false;     // 옛 버전(온라인 엔진만 있던 때)의 설정을 옮겨 왔는지
  var state = {
    settings: loadSettings(), jobs: [], running: false, stopAll: false, ctl: null, fatal: null,
    wake: null, pendingReload: false, history: [], nextId: 1,
    caps: null, model: null, modelStatus: null, modelBusy: null, spacingCached: false
  };

  /* ---------- 작은 도구 ---------- */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      var v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    (kids || []).forEach(function (c) { if (c != null) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return el;
  }
  function pad2(n) { return String(n).padStart(2, '0'); }
  /** 초 → 12:34 또는 1:02:03 */
  function ts(sec, total) {
    sec = Math.max(0, Math.floor(sec || 0));
    var hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60;
    return (hh || (total || 0) >= 3600) ? hh + ':' + pad2(mm) + ':' + pad2(ss) : pad2(mm) + ':' + pad2(ss);
  }
  function fmtDur(sec) {
    if (sec === false) return '길이 모름';
    if (sec == null || !isFinite(sec)) return '길이 확인 중';
    sec = Math.round(sec);
    var hh = Math.floor(sec / 3600), mm = Math.floor((sec % 3600) / 60), ss = sec % 60;
    if (hh) return hh + '시간 ' + mm + '분';
    if (mm) return mm + '분' + (ss ? ' ' + ss + '초' : '');
    return ss + '초';
  }
  function fmtMB(bytes) { return (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0) + ' MB'; }
  /** 모델 크기 표시(휴대폰 저장 공간 화면과 같은 십진 단위) */
  function fmtSize(bytes) { return bytes >= 95e7 ? (bytes / 1e9).toFixed(1) + ' GB' : Math.round(bytes / 1e6) + ' MB'; }
  function isLocal(s) { return s.engine === 'local'; }
  /** 화면·기록에 보이는 엔진 이름 */
  function engineLabel(s) {
    if (!s) return '';
    if (s.engine === 'local') return '기기 안 · ' + (KIND_NAME[s.localKind] || KIND_NAME.sense);
    return ENGINE_NAME[s.engine] || s.engine;
  }
  function fmtUsd(v) { return v < 0.01 ? '0.01달러 미만' : '약 ' + v.toFixed(2) + '달러'; }
  function fmtDate(ms) { var d = new Date(ms); return d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  function abortErr() { var e = new Error('중지했습니다'); e.name = 'AbortError'; return e; }

  /* ---------- 설정 ---------- */

  function loadSettings() {
    var s = JSON.parse(JSON.stringify(DEFAULTS));
    try {
      var v = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      var old = false;
      if (!v) {
        // 옛 버전의 설정을 옮긴다. 엔진만은 새 기본값(기기 안)으로 둔다 — 무료·무제한이 이 버전의 목적이다.
        v = JSON.parse(localStorage.getItem(OLD_SETTINGS_KEY) || 'null');
        old = !!v;
      }
      if (v && typeof v === 'object') {
        if (!old && ['local', 'gemini', 'openai'].indexOf(v.engine) >= 0) s.engine = v.engine;
        if (old) migrated = true;
        if (v.localKind === 'sense' || v.localKind === 'whisper') s.localKind = v.localKind;
        if (['auto', 'gpu-light', 'gpu-full', 'cpu'].indexOf(v.whisperVariant) >= 0) s.whisperVariant = v.whisperVariant;
        if (['ko+en', 'ko', 'auto'].indexOf(v.lang) >= 0) s.lang = v.lang;
        ['speakers', 'timestamps', 'lineBreaks', 'windows', 'spacing'].forEach(function (k) { if (typeof v[k] === 'boolean') s[k] = v[k]; });
        if (v.style === 'verbatim' || v.style === 'smart') s.style = v.style;
        if (v.upload === 'opus' || v.upload === 'wav') s.upload = v.upload;
        if (v.geminiTransport === 'inline' || v.geminiTransport === 'files') s.geminiTransport = v.geminiTransport;
        ['vocab', 'context', 'geminiModel', 'openaiModel', 'fixes'].forEach(function (k) { if (typeof v[k] === 'string') s[k] = v[k]; });
        if (v.notice && typeof v.notice === 'object') s.notice = { gemini: !!v.notice.gemini, openai: !!v.notice.openai };
      }
    } catch (e) { /* 저장소를 못 쓰면 기본값 */ }
    if (!s.geminiModel.trim()) s.geminiModel = DEFAULTS.geminiModel;
    if (!s.openaiModel.trim()) s.openaiModel = DEFAULTS.openaiModel;
    return s;
  }
  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch (e) { /* 무시 */ }
  }
  function getKey(engine) { try { return (localStorage.getItem(KEY_STORE[engine]) || '').trim(); } catch (e) { return ''; } }
  function setKey(engine, v) {
    try { if (v) localStorage.setItem(KEY_STORE[engine], v.trim()); else localStorage.removeItem(KEY_STORE[engine]); } catch (e) { /* 무시 */ }
  }
  function vocabList(s, max) {
    var seen = {}, out = [];
    String(s.vocab || '').split(/[\n,;，、]+/).forEach(function (w) {
      w = w.replace(/\s+/g, ' ').trim();
      if (w && !seen[w.toLowerCase()]) { seen[w.toLowerCase()] = 1; out.push(w); }
    });
    return out.slice(0, max || 1000);
  }
  /** 구간 길이(초): 화자 구분은 길게(같은 번호 유지), 시간 표시는 짧게(표시 간격), WAV는 요청 크기 한도 안으로 */
  function chunkSeconds(s, upload) {
    var sec;
    if (s.engine === 'gemini') sec = s.speakers ? 900 : s.timestamps ? 180 : 600;
    else sec = s.timestamps ? 180 : 300;
    if (upload === 'wav') sec = Math.min(sec, 360);
    return sec;
  }

  /* ---------- 알림 ---------- */

  var toastTimer = null;
  function toast(msg, action) {
    var el = $('#toast'), btn = $('#toastAct');
    $('#toastMsg').textContent = msg;
    if (action) {
      btn.textContent = action.label;
      btn.hidden = false;
      btn.onclick = function () { el.hidden = true; action.run(); };
    } else { btn.hidden = true; btn.onclick = null; }
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, action ? 9000 : 3600);
  }

  /* ---------- 지난 결과(IndexedDB) ---------- */

  var DB = (function () {
    var dbp = null;
    function open() {
      if (!dbp) {
        dbp = new Promise(function (res, rej) {
          var r = indexedDB.open('voice-txt', 1);
          r.onupgradeneeded = function () { if (!r.result.objectStoreNames.contains('results')) r.result.createObjectStore('results', { keyPath: 'id', autoIncrement: true }); };
          r.onsuccess = function () { res(r.result); };
          r.onerror = function () { rej(r.error); };
        });
        dbp.catch(function () { dbp = null; });
      }
      return dbp;
    }
    function run(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (res, rej) {
          var t = db.transaction('results', mode), rq = fn(t.objectStore('results'));
          t.oncomplete = function () { res(rq ? rq.result : undefined); };
          t.onerror = function () { rej(t.error); };
          t.onabort = function () { rej(t.error); };
        });
      });
    }
    return {
      add: function (rec) { return run('readwrite', function (st) { return st.add(rec); }); },
      put: function (rec) { return run('readwrite', function (st) { return st.put(rec); }); },
      del: function (id) { return run('readwrite', function (st) { return st.delete(id); }); },
      all: function () { return run('readonly', function (st) { return st.getAll(); }); }
    };
  })();

  async function loadHistory() {
    try { state.history = (await DB.all()) || []; } catch (e) { state.history = []; }
    state.history.sort(function (a, b) { return b.created - a.created; });
    renderHistory();
  }

  function saveHistory(job) {
    var rec = {
      name: job.name, created: job.histCreated || Date.now(), seconds: job.duration || 0,
      engine: job.opts.engine, label: engineLabel(job.opts),
      model: job.opts.engine === 'local' ? (job.model ? job.model.product : '') : job.opts.engine === 'gemini' ? job.opts.geminiModel : job.opts.openaiModel,
      text: job.text, failed: job.segs.filter(function (x) { return x.status === 'fail'; }).length
    };
    job.histCreated = rec.created;
    if (job.histId) rec.id = job.histId;
    return (job.histId ? DB.put(rec) : DB.add(rec)).then(function (id) {
      if (!job.histId) job.histId = id;
      rec.id = job.histId;
      var i = state.history.findIndex(function (r) { return r.id === rec.id; });
      if (i >= 0) state.history[i] = rec; else state.history.unshift(rec);
      renderHistory();
    }).catch(function () { toast('지난 결과에 저장하지 못했습니다(브라우저 저장소를 쓸 수 없음).'); });
  }

  /* ---------- 파일 넣기 ---------- */

  function looksAudio(f) {
    return /^(audio|video)\//.test(f.type || '') || AUDIO_EXT.test(f.name || '');
  }

  function probeDuration(file) {
    return new Promise(function (res) {
      var a = document.createElement('audio'), url = URL.createObjectURL(file), done = false;
      function fin(d) {
        if (done) return;
        done = true;
        URL.revokeObjectURL(url);
        a.removeAttribute('src');
        try { a.load(); } catch (e) { /* 무시 */ }
        res(d);
      }
      a.preload = 'metadata';
      a.onloadedmetadata = function () { fin(isFinite(a.duration) && a.duration > 0 ? a.duration : null); };
      a.onerror = function () { fin(null); };
      setTimeout(function () { fin(null); }, 10000);
      a.src = url;
    });
  }

  function addFiles(list) {
    var files = Array.prototype.slice.call(list || []);
    var bad = files.filter(function (f) { return !looksAudio(f); });
    files = files.filter(looksAudio);
    if (bad.length) toast('소리 파일이 아니어서 뺐습니다: ' + bad.map(function (f) { return f.name; }).join(', '));
    files.forEach(function (f) {
      var job = { id: state.nextId++, file: f, name: f.name || '녹음', size: f.size, duration: null, status: 'ready', segs: [], text: '', notes: [] };
      state.jobs.push(job);
      probeDuration(f).then(function (d) { if (job.duration == null) job.duration = d == null ? false : d; drawJob(job); renderSummary(); });
      drawJob(job);
    });
    renderSummary();
    updateButtons();
    if (files.length && !isLocal(state.settings) && !getKey(state.settings.engine)) toast('변환하려면 먼저 API 키를 넣어 주세요.', { label: '설정 열기', run: openSettings });
  }

  function removeJob(job) {
    if (job.status === 'running') return;
    state.jobs = state.jobs.filter(function (j) { return j !== job; });
    if (job.dom) job.dom.li.remove();
    if (job.url) URL.revokeObjectURL(job.url);
    renderSummary();
    updateButtons();
  }

  /* ---------- 작업 화면 ---------- */

  var ICON = {
    save: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m0 0l-4-4m4 4l4-4M5 19h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    share: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 15V4m0 0L8 8m4-4l4 4M6 12v6a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="11" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5 15V6a2 2 0 0 1 2-2h8" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
    x: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
  };

  var drawQueued = {};
  function drawJob(job) {
    if (drawQueued[job.id]) return;
    drawQueued[job.id] = true;
    requestAnimationFrame(function () { drawQueued[job.id] = false; drawJobNow(job); });
  }

  function segCounts(job) {
    var c = { total: job.segs.length, ok: 0, fail: 0, skip: 0, run: 0, empty: 0 };
    job.segs.forEach(function (x) {
      if (x.status === 'ok') c.ok++;
      else if (x.status === 'fail') c.fail++;
      else if (x.status === 'skip') c.skip++;
      else if (x.status === 'empty') c.empty++;
      else c.run++;
    });
    return c;
  }

  function jobMeta(job) {
    var parts = [fmtDur(job.duration), fmtMB(job.size)];
    if (job.opts && job.status !== 'ready') parts.push(engineLabel(job.opts));
    if (job.elapsed) parts.push('걸린 시간 ' + fmtDur(job.elapsed / 1000));
    return parts.join(' · ');
  }

  /** 모델을 받거나 올리는 중의 진행 글 */
  function modelProgressText(p) {
    var sp = p && p.what === 'spacing';
    if (!p || p.phase === 'init') return sp ? '띄어쓰기 사전을 메모리에 올리는 중…' : '음성인식 모델을 메모리에 올리는 중… (처음에는 조금 걸립니다)';
    var name = sp ? '띄어쓰기 사전' : '음성인식 모델';
    if (p.total) return name + ' 받는 중 ' + Math.min(100, Math.floor(100 * p.loaded / p.total)) + '% (' + fmtSize(p.loaded) + ' / ' + fmtSize(p.total) + ')';
    return name + ' 받는 중 ' + fmtSize(p.loaded || 0);
  }

  /** 기기 안 엔진의 진행: 받아 적은 소리 길이로 따진다(묶음 길이가 제각각이라 개수보다 정확하다) */
  function localProgress(job) {
    if (job.phase === 'model') {
      var mp = job.modelProg, v0 = mp && mp.phase !== 'init' && mp.total ? 0.05 * Math.min(1, mp.loaded / mp.total) : 0.05;
      return { v: v0, text: modelProgressText(mp) };
    }
    if (job.phase === 'spacing') {
      var sp2 = job.modelProg;
      return { v: 0.99, text: sp2 && sp2.phase === 'download' ? modelProgressText(sp2) : '띄어쓰기를 다듬는 중…' };
    }
    var total = job.duration || 0, done = 0, last = 0;
    job.segs.forEach(function (x) { if (x.status === 'ok' || x.status === 'fail' || x.status === 'empty') { done++; last = Math.max(last, x.start + x.dur); } });
    var frac = total ? Math.min(1, last / total) : 0;
    if (job.phase === 'transcribe' && !job.segs.some(function (x) { return x.status === 'queued' || x.status === 'send'; })) frac = 1;
    var txt = '받아 적는 중 ' + (total ? ts(last, total) + ' / ' + ts(total, total) : done + '구간');
    if (job.speedX) {
      txt += ' · 실시간의 ' + (job.speedX >= 10 ? Math.round(job.speedX) : job.speedX.toFixed(1)) + '배 속도';
      if (total && last < total) txt += ' · 남은 시간 약 ' + fmtDur(Math.max(1, (total - last) / job.speedX));
    }
    return { v: 0.05 + 0.95 * frac, text: txt };
  }

  function progressOf(job) {
    if (job.opts && isLocal(job.opts)) return localProgress(job);
    var c = segCounts(job), est = job.estSegs || 1;
    var doneSegs = c.ok + c.fail + c.skip + c.empty;
    if (job.phase === 'decode' && (job.decodeFrac || 0) < 0.999) {
      var total = Math.max(est, c.total);
      return { v: 0.15 * (job.decodeFrac || 0) + 0.85 * (doneSegs / total), text: '소리 읽는 중 ' + Math.round((job.decodeFrac || 0) * 100) + '% · 받아 적은 구간 ' + doneSegs };
    }
    var t = Math.max(1, c.total);
    var txt = '받아 적는 중 ' + doneSegs + ' / ' + c.total + ' 구간';
    var waiting = job.segs.filter(function (x) { return x.status === 'retry-wait'; })[0];
    if (waiting) txt += ' · 잠시 기다렸다 다시 보내는 중';
    return { v: 0.15 + 0.85 * doneSegs / t, text: txt };
  }

  function drawJobNow(job) {
    var d = job.dom;
    if (!d) {
      d = job.dom = {};
      d.li = h('li', { class: 'job' });
      d.head = h('div', { class: 'job-head' });
      d.prog = h('div', { class: 'prog' });
      d.segbar = h('div', { class: 'segbar', 'aria-hidden': 'true' });
      d.notes = h('ul', { class: 'notes' });
      d.preview = h('pre', { class: 'paper', 'aria-label': '지금까지 받아 적은 글' });
      d.ta = h('textarea', { class: 'paper', rows: '12', 'aria-label': '받아 적은 글(고칠 수 있음)', spellcheck: 'false' });
      d.ta.addEventListener('input', function () {
        job.text = d.ta.value;
        job.edited = true;
        clearTimeout(job.saveT);
        job.saveT = setTimeout(function () { if (job.histId) saveHistory(job); }, 800);
      });
      d.player = h('audio', { class: 'player', controls: true, preload: 'none' });
      d.actions = h('div', { class: 'actions' });
      [d.head, d.prog, d.segbar, d.notes, d.preview, d.ta, d.player, d.actions].forEach(function (x) { d.li.appendChild(x); });
      $('#jobList').appendChild(d.li);
    }
    d.li.className = 'job' + (job.status === 'error' ? ' error' : job.status === 'done' ? ' done' : '');
    if (job.lastStatus !== job.status) { job.lastStatus = job.status; renderSummary(); }
    else if (job.status === 'running') renderDock();
    // 머리
    d.head.innerHTML = '';
    var title = h('div', { class: 'job-title' }, [h('b', { text: job.name }), h('span', { class: 'meta', text: jobMeta(job) })]);
    d.head.appendChild(title);
    if (job.status !== 'running') d.head.appendChild(h('button', { class: 'icon-btn', type: 'button', 'aria-label': '목록에서 빼기', html: ICON.x, onclick: function () { removeJob(job); } }));
    // 진행
    var running = job.status === 'running';
    d.prog.hidden = !running;
    d.segbar.hidden = !(job.segs.length > 1 || running);
    if (running) {
      var p = progressOf(job);
      d.prog.innerHTML = '';
      d.prog.appendChild(h('progress', { max: '1', value: String(Math.min(1, p.v)) }));
      d.prog.appendChild(h('span', { text: p.text }));
    }
    d.segbar.innerHTML = '';
    job.segs.forEach(function (x) {
      var cls = x.status === 'ok' ? 'ok' : x.status === 'fail' ? 'fail' : (x.status === 'skip' || x.status === 'empty') ? 'skip' : 'run';
      d.segbar.appendChild(h('i', { class: cls, title: ts(x.start, job.duration) + ' ~ ' + ts(x.start + x.dur, job.duration) }));
    });
    // 알림
    d.notes.innerHTML = '';
    (job.notes || []).forEach(function (n) { d.notes.appendChild(h('li', { class: n.kind, text: n.text })); });
    // 글
    var showTa = job.status === 'done' || ((job.status === 'stopped' || job.status === 'error') && job.text);
    d.ta.hidden = !showTa;
    if (showTa && d.ta.value !== job.text && document.activeElement !== d.ta) d.ta.value = job.text;
    d.preview.hidden = !(running && job.text);
    if (running) d.preview.textContent = job.text;
    // 원본 듣기
    var canPlay = showTa;
    d.player.hidden = !canPlay;
    if (canPlay && !job.url) { job.url = URL.createObjectURL(job.file); d.player.src = job.url; }
    // 버튼
    d.actions.innerHTML = '';
    if (showTa) {
      d.actions.appendChild(h('button', { class: 'btn primary', type: 'button', html: ICON.save + '<span>TXT 저장</span>', onclick: function () { deliver(txtFile(job.name, job.text)); } }));
      if (CAN_SHARE && !IS_IOS) d.actions.appendChild(h('button', { class: 'btn', type: 'button', html: ICON.share + '<span>공유</span>', onclick: function () { share([txtFile(job.name, job.text)]); } }));
      d.actions.appendChild(h('button', { class: 'btn', type: 'button', html: ICON.copy + '<span>복사</span>', onclick: function () { copyText(job.text); } }));
      if (job.opts && isLocal(job.opts) && window.VTTidy && job.segs.some(function (x) { return x.status === 'ok'; })) {
        var toSmart = job.opts.style !== 'smart';
        d.actions.appendChild(h('button', {
          class: 'btn', type: 'button', text: toSmart ? '읽기 좋게 보기' : '말 그대로 보기',
          title: (toSmart ? '군말·되풀이를 뺀 글로' : '받아 적은 그대로의 글로') + ' 바꿔 봅니다(다시 받아 적지 않음)',
          onclick: function () { switchStyle(job); }
        }));
      }
    }
    var c = segCounts(job);
    if (!running && c.fail && job.segs.some(function (x) { return x.status === 'fail' && (x.audio || x.pcm); })) {
      d.actions.appendChild(h('button', { class: 'btn', type: 'button', text: '실패한 구간 다시 시도', onclick: function () { retryFailed(job); } }));
    }
    if (!running && job.status !== 'ready') {
      d.actions.appendChild(h('button', { class: 'btn', type: 'button', text: '다시 변환', title: '설정이나 엔진을 바꿔 처음부터 다시', onclick: function () { resetJob(job); } }));
    }
    d.actions.hidden = !d.actions.children.length;
  }

  function resetJob(job) {
    if (job.status === 'running') return;
    job.status = 'ready'; job.segs = []; job.text = ''; job.notes = []; job.histId = null; job.histCreated = null; job.edited = false; job.elapsed = 0;
    drawJob(job);
    renderSummary();
    updateButtons();
    toast('‘변환 시작’을 누르면 지금 설정으로 다시 받아 적습니다. 앞의 결과는 ‘지난 결과’에 남아 있습니다.');
  }

  function renderSummary() {
    var el = $('#summary');
    var ready = state.jobs.filter(function (j) { return j.status === 'ready'; });
    renderDock();
    var cur = state.jobs.filter(function (j) { return j.status === 'running'; })[0];
    if (cur) {
      el.textContent = '받아 적는 중: ' + cur.name + (ready.length ? ' · 기다리는 녹음 ' + ready.length + '개' : '');
      $('#clearBtn').hidden = true;
      return;
    }
    if (!state.jobs.length) { el.textContent = '아직 넣은 녹음이 없습니다. 위에서 녹음 파일을 고르세요.'; $('#clearBtn').hidden = true; return; }
    $('#clearBtn').hidden = state.running;
    if (!ready.length) { el.textContent = '녹음 ' + state.jobs.length + '개'; return; }
    var secs = 0, pending = false, unknown = false;
    ready.forEach(function (j) { if (j.duration) secs += j.duration; else if (j.duration === false) unknown = true; else pending = true; });
    var s = state.settings, min = secs / 60;
    var upload = s.upload === 'wav' ? 'wav' : 'opus';
    var total = secs ? fmtDur(secs) + (pending || unknown ? ' 이상' : '') : pending ? '길이 확인 중' : '길이 모름';
    var parts = ['변환할 녹음 ' + ready.length + '개', '총 ' + total];
    if (isLocal(s)) {
      parts.push('요금 0원 · 이 기기 안에서 처리');
      var sp = state.model ? lastSpeed(state.model.key) : 0;
      if (secs && sp) parts.push('예상 시간 약 ' + fmtDur(Math.max(1, secs / sp)));
    } else if (secs) {
      var cost = min * PRICE[s.engine];
      parts.push('예상 요금 ' + fmtUsd(cost) + (s.engine === 'gemini' ? '(무료 등급은 0원)' : ''));
      parts.push('보낼 데이터 약 ' + Math.max(1, Math.round(min * MB_PER_MIN[upload])) + ' MB');
    }
    el.textContent = parts.join(' · ');
  }

  /** 이 기기에서 지난번에 잰 속도(실시간의 몇 배) */
  function lastSpeed(key) {
    try { var v = JSON.parse(localStorage.getItem(SPEED_KEY) || '{}'); return v && v[key] > 0 ? v[key] : 0; } catch (e) { return 0; }
  }
  function saveSpeed(key, x) {
    try { var v = JSON.parse(localStorage.getItem(SPEED_KEY) || '{}') || {}; v[key] = Math.round(x * 100) / 100; localStorage.setItem(SPEED_KEY, JSON.stringify(v)); } catch (e) { /* 무시 */ }
  }

  function renderDock() {
    var dock = $('#dock'), ready = state.jobs.filter(function (j) { return j.status === 'ready'; });
    var cur = state.jobs.filter(function (j) { return j.status === 'running'; })[0];
    var show = state.running || ready.length > 0;
    dock.hidden = !show;
    document.body.classList.toggle('has-dock', show);
    if (!show) return;
    $('#dockStart').hidden = state.running;
    $('#dockStop').hidden = !state.running;
    if (state.running && cur) {
      $('#dockTitle').textContent = '받아 적는 중 · ' + cur.name;
      $('#dockSub').textContent = progressOf(cur).text;
    } else if (state.running) {
      $('#dockTitle').textContent = '받아 적는 중';
      $('#dockSub').textContent = '';
    } else {
      var secs = 0;
      ready.forEach(function (j) { if (j.duration) secs += j.duration; });
      $('#dockTitle').textContent = '변환할 녹음 ' + ready.length + '개' + (secs ? ' · ' + fmtDur(secs) : '');
      if (isLocal(state.settings)) $('#dockSub').textContent = KIND_NAME[state.settings.localKind] + '으로 이 기기 안에서 받아 적습니다(무료)';
      else $('#dockSub').textContent = getKey(state.settings.engine) ? ENGINE_NAME[state.settings.engine] + '로 받아 적습니다' : 'API 키를 먼저 넣어 주세요';
    }
  }

  function updateButtons() {
    var ready = state.jobs.some(function (j) { return j.status === 'ready'; });
    $('#startBtn').disabled = state.running || !ready;
    $('#startBtn').hidden = state.running;
    $('#stopBtn').hidden = !state.running;
    $('#clearBtn').hidden = state.running || !state.jobs.length;
    renderDock();
  }

  /* ---------- 지난 결과 화면 ---------- */

  function renderHistory() {
    var list = $('#histList');
    list.innerHTML = '';
    $('#histEmpty').hidden = state.history.length > 0;
    $('#histCount').textContent = state.history.length ? state.history.length + '개' : '';
    $('#histClear').hidden = !state.history.length;
    state.history.slice(0, 200).forEach(function (rec) {
      var li = h('li', { class: 'hitem' });
      var snip = (rec.text || '').replace(/\s+/g, ' ').slice(0, 140);
      var meta = fmtDate(rec.created) + ' · ' + fmtDur(rec.seconds) + ' · ' + (rec.label || ENGINE_NAME[rec.engine] || rec.engine) + (rec.failed ? ' · 실패 ' + rec.failed + '구간' : '');
      var openBtn = h('button', { class: 'btn small', type: 'button', text: '열기' });
      li.appendChild(h('div', { class: 'hhead' }, [h('div', null, [h('b', { text: rec.name }), h('span', { class: 'meta', text: meta })]), openBtn]));
      var sn = h('p', { class: 'snip', text: snip });
      li.appendChild(sn);
      var body = h('div', { class: 'block', hidden: true });
      li.appendChild(body);
      openBtn.addEventListener('click', function () {
        if (!body.hidden) { body.hidden = true; sn.hidden = false; openBtn.textContent = '열기'; return; }
        body.innerHTML = '';
        var ta = h('textarea', { class: 'paper', rows: '12', spellcheck: 'false', 'aria-label': '받아 적은 글(고칠 수 있음)' });
        ta.value = rec.text || '';
        var t = null;
        ta.addEventListener('input', function () {
          rec.text = ta.value;
          clearTimeout(t);
          t = setTimeout(function () { DB.put(rec).catch(function () { /* 무시 */ }); }, 800);
        });
        var acts = h('div', { class: 'actions' });
        acts.appendChild(h('button', { class: 'btn primary', type: 'button', html: ICON.save + '<span>TXT 저장</span>', onclick: function () { deliver(txtFile(rec.name, rec.text)); } }));
        if (CAN_SHARE && !IS_IOS) acts.appendChild(h('button', { class: 'btn', type: 'button', html: ICON.share + '<span>공유</span>', onclick: function () { share([txtFile(rec.name, rec.text)]); } }));
        acts.appendChild(h('button', { class: 'btn', type: 'button', html: ICON.copy + '<span>복사</span>', onclick: function () { copyText(rec.text); } }));
        acts.appendChild(h('button', { class: 'btn danger', type: 'button', text: '삭제', onclick: function () { deleteHistory(rec); } }));
        body.appendChild(ta);
        body.appendChild(acts);
        body.hidden = false; sn.hidden = true; openBtn.textContent = '닫기';
      });
      list.appendChild(li);
    });
  }

  function clearHistory() {
    toast('지난 결과 ' + state.history.length + '개를 모두 지울까요? 되돌릴 수 없습니다.', {
      label: '모두 지우기', run: async function () {
        var ids = state.history.map(function (r) { return r.id; });
        for (var i = 0; i < ids.length; i++) { try { await DB.del(ids[i]); } catch (e) { /* 무시 */ } }
        state.history = [];
        state.jobs.forEach(function (j) { j.histId = null; });
        renderHistory();
        toast('지난 결과를 모두 지웠습니다.');
      }
    });
  }

  function deleteHistory(rec) {
    DB.del(rec.id).then(function () {
      state.history = state.history.filter(function (r) { return r.id !== rec.id; });
      state.jobs.forEach(function (j) { if (j.histId === rec.id) j.histId = null; });
      renderHistory();
      toast('‘' + rec.name + '’ 결과를 지웠습니다.', {
        label: '되돌리기', run: function () {
          DB.put(rec).then(function () { state.history.push(rec); state.history.sort(function (a, b) { return b.created - a.created; }); renderHistory(); });
        }
      });
    }).catch(function () { toast('지우지 못했습니다.'); });
  }

  /* ---------- TXT 건네기 ---------- */

  function txtName(name) {
    var base = String(name || '녹음').replace(/\.[^.\/\\]+$/, '').replace(/[\\/:*?"<>|]+/g, '_').trim() || '녹음';
    return base + '.txt';
  }
  function txtFile(name, text) {
    var t = String(text || '').replace(/\r\n?/g, '\n');
    if (t && t.slice(-1) !== '\n') t += '\n';
    if (state.settings.windows) t = '﻿' + t.replace(/\n/g, '\r\n');
    return new File([t], txtName(name), { type: 'text/plain' });
  }
  function canShareFiles(files) {
    try { return !!(navigator.share && navigator.canShare && navigator.canShare({ files: files })); } catch (e) { return false; }
  }
  var CAN_SHARE = canShareFiles([new File(['x'], 'x.txt', { type: 'text/plain' })]);
  function download(file) {
    var url = URL.createObjectURL(file), a = h('a', { href: url, download: file.name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
  }
  function share(files) {
    return navigator.share({ files: files }).then(function () { return true; }, function (e) {
      if (!e || e.name !== 'AbortError') toast('공유 창을 열지 못했습니다. ‘TXT 저장’을 써 주세요.');
      return false;
    });
  }
  /** iPhone·iPad는 공유 시트(‘파일에 저장’)로, 그 밖에는 내려받기(Android는 ‘다운로드’ 폴더)로 건넨다. */
  function deliver(file) {
    if (IS_IOS && canShareFiles([file])) return share([file]);
    download(file);
    toast('‘' + file.name + '’을 저장했습니다' + (/Android/i.test(navigator.userAgent) ? ' (내 파일 → 다운로드).' : '.'));
    return Promise.resolve(true);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); toast('글을 복사했습니다.'); return; } catch (e) { /* 아래 방법 */ }
    var ta = h('textarea', { readonly: true, class: 'sr-only' });
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    toast(ok ? '글을 복사했습니다.' : '복사하지 못했습니다. 글을 길게 눌러 직접 복사하세요.');
  }

  /* ---------- 받아 적은 글 엮기 ---------- */

  function splitSentences(t) { return t.replace(/([.?!。？！])\s+(?=\S)/g, '$1\n'); }

  function speakerNamer() {
    var map = {}, n = 0;
    return function (label) {
      if (!label) return '';
      if (map[label]) return map[label];
      var m = /(\d+)/.exec(label);
      map[label] = '화자 ' + (m ? Number(m[1]) : ++n);
      return map[label];
    };
  }

  var PARA_CHARS = 300;   // 읽기 좋게 다듬기: 문단이 이만큼 길어지면 다음 쉼에서 나눈다

  /** 기기 안 엔진: 묶음마다 받은 글을 잇는다. 3초 넘게 말이 끊긴 곳에서 문단을 나눈다.
      ‘읽기 좋게 다듬기’면 군말·되풀이를 빼고(tidy.js), 긴 문단은 다음 쉼에서 나누고, 시간 표시는 문단마다 붙인다.
      받아 적은 글(seg.turns)은 그대로 두고 보여 줄 글만 만들므로, 끝난 뒤에도 두 방식을 바로 바꿔 볼 수 있다. */
  function composeLocal(job) {
    var s = job.opts, total = job.duration || 0, out = [], para = [], paraLen = 0, paraStart = 0, prevEnd = null;
    var smart = s.style === 'smart' && !!window.VTTidy;
    var cache = smart ? (job.tidyCache || (job.tidyCache = new Map())) : null;
    var stats = { fillers: 0, repeats: 0 };
    function tidied(raw) {
      var hit = cache.get(raw);
      if (!hit) {
        var st = {};
        hit = { text: VTTidy.endSentence(VTTidy.tidy(raw, st)), fillers: st.fillers || 0, repeats: st.repeats || 0 };
        cache.set(raw, hit);
      }
      stats.fillers += hit.fillers; stats.repeats += hit.repeats;
      return hit.text;
    }
    function flush() {
      if (!para.length) return;
      var t = para.join(' ').replace(/[ \t]+/g, ' ').trim();
      if (smart && t) t = tidied(t);
      if (t) {
        if (s.lineBreaks) t = splitSentences(t);
        out.push(smart && s.timestamps ? '[' + ts(paraStart, total) + '] ' + t : t);
      }
      para = []; paraLen = 0;
    }
    job.segs.forEach(function (seg) {
      if (seg.status === 'fail') {
        flush();
        out.push('[' + ts(seg.start, total) + '~' + ts(seg.start + seg.dur, total) + ' 구간을 받아 적지 못했습니다: ' + seg.error + ']');
        prevEnd = seg.start + seg.dur;
        return;
      }
      if (seg.status !== 'ok') return;
      var text = seg.turns.map(function (t) { return t.text; }).join(' ').replace(/[ \t]+/g, ' ').trim();
      if (s.timestamps && !smart) {
        out.push('[' + ts(seg.start, total) + '] ' + (s.lineBreaks ? splitSentences(text) : text));
      } else {
        if (prevEnd != null && (seg.start - prevEnd >= 3 || (smart && paraLen >= PARA_CHARS))) flush();
        if (!para.length) paraStart = seg.start;
        if (text) { para.push(text); paraLen += text.length + 1; }
      }
      prevEnd = seg.start + seg.dur;
    });
    flush();
    if (smart) job.tidyStats = stats;
    return out.join(s.timestamps && !smart ? '\n' : '\n\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  /** 읽기 좋게 다듬었을 때 결과 칸에 붙이는 알림 */
  function tidyNote(job) {
    if (!job.opts || job.opts.style !== 'smart' || !isLocal(job.opts) || !window.VTTidy) return null;
    var st = job.tidyStats || {}, what = [];
    if (st.fillers) what.push('군말 ' + st.fillers + '곳');
    if (st.repeats) what.push('되풀이 ' + st.repeats + '곳');
    return { kind: 'info', tag: 'tidy', text: '읽기 좋게 다듬었습니다' + (what.length ? '(' + what.join(', ') + '을 뺌)' : '(뺄 군말·되풀이는 없었습니다)') + '. 결과 아래 ‘말 그대로 보기’로 받아 적은 그대로의 글을 볼 수 있습니다.' };
  }

  /** 기기 안 결과: 다시 받아 적지 않고 ‘말 그대로’와 ‘읽기 좋게’를 바꿔 보여 준다 */
  async function switchStyle(job) {
    if (job.status === 'running' || !job.opts) return;
    if (job.edited && !(await askConfirm('직접 고친 내용이 사라집니다', '받아 적은 글을 직접 고친 내용이 있습니다. 보기 방식을 바꾸면 고친 내용은 사라지고, 받아 적은 글로 새로 만듭니다.', '바꾸기'))) return;
    var smart = job.opts.style !== 'smart';
    job.opts = Object.assign({}, job.opts, { style: smart ? 'smart' : 'verbatim' });
    job.text = compose(job);
    job.edited = false;
    job.notes = (job.notes || []).filter(function (n) { return n.tag !== 'tidy'; });
    var tn = tidyNote(job);
    if (tn) job.notes.push(tn);
    if (job.dom) job.dom.ta.value = job.text;
    drawJob(job);
    if (job.histId) saveHistory(job);
    toast(smart ? '군말·되풀이를 뺀 글로 바꿨습니다.' : '받아 적은 그대로의 글로 바꿨습니다.');
  }

  function compose(job) {
    var fixes = job.fixes || (job.fixes = L.parseFixes(job.opts.fixes));
    return L.applyFixes(isLocal(job.opts) ? composeLocal(job) : composeOnline(job), fixes);
  }

  function composeOnline(job) {
    var s = job.opts, total = job.duration || 0, lines = [];
    var okSegs = job.segs.filter(function (x) { return x.status === 'ok'; });
    var spkMode = s.engine === 'gemini' && s.speakers;
    job.segs.forEach(function (seg) {
      if (seg.status === 'fail') {
        if (lines.length) lines.push('');
        lines.push('[' + ts(seg.start, total) + '~' + ts(seg.start + seg.dur, total) + ' 구간을 받아 적지 못했습니다: ' + seg.error + ']');
        return;
      }
      if (seg.status !== 'ok') return;
      var hasSpk = spkMode && seg.turns.some(function (t) { return t.speaker; });
      if (hasSpk) {
        if (lines.length) lines.push('');
        var noTurnTimes = seg.turns.every(function (t) { return t.start == null; });
        if (okSegs.length > 1 || (s.timestamps && noTurnTimes)) lines.push('── ' + ts(seg.start, total) + ' ──');
        var name = speakerNamer(), cur = null;
        seg.turns.forEach(function (t) {
          if (cur && t.speaker === cur.speaker) { cur.text += ' ' + t.text; return; }
          if (cur) lines.push(cur.line());
          cur = {
            speaker: t.speaker, start: t.start, text: t.text,
            line: function () {
              var pre = s.timestamps && this.start != null ? '[' + ts(seg.start + this.start, total) + '] ' : '';
              return pre + (this.speaker ? name(this.speaker) + ': ' : '') + this.text;
            }
          };
        });
        if (cur) lines.push(cur.line());
      } else {
        var text = seg.turns.map(function (t) { return t.text; }).join(' ').replace(/[ \t]+/g, ' ').trim();
        if (s.timestamps) { if (lines.length) lines.push(''); lines.push('[' + ts(seg.start, total) + ']'); }
        lines.push(s.lineBreaks && !(s.engine === 'gemini' && s.style === 'smart') ? splitSentences(text) : text);
      }
    });
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  /* ---------- 일 나누기(동시에 보내는 수 제한) ---------- */

  function Pool(n) { this.n = n; this.active = 0; this.q = []; this.waiters = []; this.idle = []; }
  Pool.prototype.size = function () { return this.active + this.q.length; };
  Pool.prototype.add = function (fn) { this.q.push(fn); this._pump(); };
  Pool.prototype._pump = function () {
    var self = this;
    while (this.active < this.n && this.q.length) {
      var fn = this.q.shift();
      this.active++;
      Promise.resolve().then(fn).catch(function () { /* 구간 오류는 안에서 처리 */ }).then(function () {
        self.active--;
        self._pump();
      });
    }
    this._notify();
  };
  Pool.prototype._notify = function () {
    var w = this.waiters; this.waiters = [];
    w.forEach(function (f) { f(); });
    if (!this.active && !this.q.length) { var d = this.idle; this.idle = []; d.forEach(function (f) { f(); }); }
  };
  Pool.prototype.waitBelow = function (k, signal) {
    var self = this;
    return new Promise(function (res, rej) {
      (function check() {
        if (signal && signal.aborted) return rej(abortErr());
        if (self.size() < k) return res();
        self.waiters.push(check);
      })();
    });
  };
  Pool.prototype.drain = function () {
    var self = this;
    return new Promise(function (res) { if (!self.active && !self.q.length) res(); else self.idle.push(res); });
  };

  /* ---------- 변환 ---------- */

  function keepAwake(on) {
    if (!('wakeLock' in navigator)) return;
    if (on) {
      if (!state.wake) navigator.wakeLock.request('screen').then(function (w) {
        state.wake = w;
        w.addEventListener('release', function () { state.wake = null; });
      }).catch(function () { /* 배터리 절약 모드 등 */ });
    } else if (state.wake) {
      state.wake.release().catch(function () { /* 무시 */ });
      state.wake = null;
    }
  }

  /** 기기 안 엔진으로 변환하기 전 확인: 모델을 아직 받지 않았으면 크기를 알리고 동의를 받는다. */
  async function prepareLocal() {
    var s = state.settings;
    if (state.modelBusy) { toast('모델을 받는 중입니다. 다 받은 뒤에 시작해 주세요.'); return false; }
    var caps = await L.caps();
    if (!caps.wasm) { toast('이 브라우저에서는 기기 안 엔진을 쓸 수 없습니다. 크롬으로 열어 주세요.'); return false; }
    var model = L.resolve(caps, s.localKind, s.whisperVariant);
    var st = await L.status(model);
    var useSpacing = usesSpacing(s, model);
    var spc = useSpacing ? (await L.spacingStatus()).cached : true;
    state.caps = caps; state.model = model; state.modelStatus = st; state.spacingCached = spc;
    if (st.cached && spc) return true;
    var need = (st.cached ? 0 : model.bytes) + (spc ? 0 : L.KIWI_BYTES);
    var room = await L.storageRoom();
    if (room != null && room < need * 1.1) {
      toast('기기 저장 공간이 모자랍니다. ' + fmtSize(need) + '를 받을 공간을 비워 주세요.');
      return false;
    }
    var what = [];
    if (!st.cached) what.push(KIND_NAME[model.kind] + '(' + model.product + ')의 음성인식 모델 약 ' + fmtSize(model.bytes));
    if (!spc) what.push('띄어쓰기 사전 약 ' + fmtSize(L.KIWI_BYTES));
    var msg = '처음 한 번 받아야 하는 파일이 있습니다: ' + what.join(', ') + '. Wi-Fi에서 받으시길 권합니다. '
      + '받은 파일은 이 기기에 보관되어, 다음부터는 인터넷 없이도 바로 변환합니다. 녹음은 어디로도 보내지 않습니다.';
    if (model.kind === 'whisper' && model.device === 'wasm') msg += ' 이 기기는 GPU 가속이 되지 않아 정밀 엔진이 느립니다(녹음 길이만큼 걸릴 수 있음). 메모리도 많이 씁니다.';
    else if (model.kind === 'whisper' && caps.mobile) msg += ' 휴대폰의 GPU로 돌리는 정밀 엔진은 시험 기능입니다. 올라가지 않으면 빠른 엔진을 쓰세요.';
    return askConfirm('처음 한 번 받기 — 약 ' + fmtSize(need), msg, '받고 변환');
  }

  /** 띄어쓰기 다듬기를 쓰는 조합인지(빠른 엔진 + 설정 켬) */
  function usesSpacing(s, model) { return !!(s.spacing && model && model.kind === 'sense'); }

  /** 띄어쓰기를 다듬을 때 쪼개지면 안 되는 낱말: 단어 힌트와 고쳐 쓰기 목록의 맞는 말 */
  function spacingWords(s) {
    var w = vocabList(s, 300);
    L.parseFixes(s.fixes).forEach(function (f) { f[1].split(/\s+/).forEach(function (x) { if (x) w.push(x); }); });
    return w;
  }

  /**
   * 받아 적은 묶음들의 띄어쓰기를 다듬는다(빠른 엔진). 메모리를 많이 쓰므로 음성인식 모델을 먼저 내린다.
   * 실패해도 받아 적은 글은 그대로 남는다.
   */
  async function spaceSegs(job, segs, s, ctl) {
    segs = segs.filter(function (x) { return x.status === 'ok' && x.turns.length && !x.spaced; });
    if (!segs.length) return;
    job.phase = 'spacing'; job.modelProg = null;
    drawJob(job);
    L.unload();
    try {
      var fixed = await L.respace(segs.map(function (x) { return x.turns[0].text; }), spacingWords(s), function (p) { job.modelProg = p; drawJob(job); });
      segs.forEach(function (x, i) { if (typeof fixed[i] === 'string' && fixed[i]) x.turns[0].text = fixed[i]; x.spaced = true; });
      job.spacingError = '';
    } catch (e) {
      if (ctl.signal.aborted || (e && e.name === 'AbortError')) throw abortErr();
      job.spacingError = (e && e.message) || String(e);
    }
  }

  async function startAll() {
    if (state.running) return;
    var s = state.settings;
    if (!state.jobs.some(function (j) { return j.status === 'ready'; })) return;
    if (isLocal(s)) {
      if (!(await prepareLocal())) return;
    } else {
      if (!getKey(s.engine)) { openSettings(); toast('먼저 ' + ENGINE_NAME[s.engine] + ' API 키를 넣어 주세요.'); return; }
      if (!s.notice[s.engine] && !(await showNotice(s.engine))) return;
    }
    if (state.running) return;
    if (!state.jobs.some(function (j) { return j.status === 'ready'; })) return;
    state.running = true; state.stopAll = false; state.fatal = null;
    updateButtons(); renderSummary(); keepAwake(true);
    try { $('#h-run').scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* 무시 */ }
    var guard = 0;
    while (!state.stopAll && !state.fatal && guard++ < 1000) {
      var next = state.jobs.filter(function (j) { return j.status === 'ready'; })[0];
      if (!next) break;
      await runJob(next);
    }
    state.running = false; state.ctl = null;
    keepAwake(false);
    updateButtons(); renderSummary();
    if (state.fatal) toast(state.fatal.message, state.fatal.code === 'key' || state.fatal.code === 'model' ? { label: '설정 열기', run: openSettings } : null);
    else if (!state.stopAll) toast('변환을 마쳤습니다.');
    state.fatal = null;
    if (isLocal(s)) refreshModelBox();
    if (state.pendingReload) { state.pendingReload = false; offerReload(); }
  }

  function stopAll() {
    state.stopAll = true;
    if (state.ctl) state.ctl.abort();
  }

  /* ---------- 기기 안 엔진으로 변환 ---------- */

  /** 단어 힌트를 정밀 엔진(Whisper)에 건넬 글로 만든다: 앞에서 이런 낱말이 나왔다고 알려 주는 방식 */
  function localPrompt(s) {
    var v = vocabList(s, 60);
    return v.length ? v.join(', ') + '.' : '';
  }

  function isLocalFatal(e) {
    return !!(e && (e.code === 'worker-died' || e.code === 'init' || e.code === 'storage' || e.code === 'network' || e.code === 'model-bad' || e.code === 'model-gone'));
  }

  async function transcribeLocal(job, seg, s, model, ctl, extra) {
    seg.status = 'send';
    drawJob(job);
    if (!job.tAsr0) job.tAsr0 = Date.now();
    var keep = seg.pcm.slice();          // 실패했을 때 다시 시도할 수 있게 한 벌 남긴다(성공하면 버린다)
    var pcm = seg.pcm;
    seg.pcm = null;
    try {
      var lang = s.lang === 'auto' ? 'auto' : 'ko';
      var r = await L.transcribe(pcm, { lang: lang, langKey: job.id, itn: true, prompt: extra.prompt, spacing: true });
      if (lang === 'auto' && r.lang) job.autoLang = r.lang;
      var text = String(r.text || '').trim();
      seg.turns = text ? [{ speaker: null, start: null, text: text }] : [];
      seg.status = text ? 'ok' : 'empty';
      seg.error = '';
      seg.ms = r.ms;
      var end = seg.start + seg.dur, el = (Date.now() - job.tAsr0) / 1000;
      if (el > 0.5) job.speedX = end / el;
    } catch (e) {
      seg.pcm = keep;
      if (e && e.name === 'AbortError') { seg.status = 'stopped'; throw e; }
      seg.status = 'fail';
      seg.error = (e && e.message) || String(e);
      if (isLocalFatal(e) && !state.fatal) { state.fatal = e; ctl.abort(); }
    }
    job.text = compose(job);
    drawJob(job);
  }

  async function runJobLocal(job, s) {
    var ctl = new AbortController();
    state.ctl = ctl;
    job.status = 'running'; job.phase = 'model'; job.modelProg = null; job.decodeFrac = 0; job.segs = []; job.text = ''; job.notes = [];
    job.opts = s; job.edited = false; job.histId = null; job.histCreated = null; job.elapsed = 0; job.fixes = null; job.speedX = 0; job.tAsr0 = 0; job.autoLang = ''; job.tidyCache = null; job.tidyStats = null;
    var t0 = Date.now();
    var onAbort = function () { L.kill(); };
    ctl.signal.addEventListener('abort', onAbort, { once: true });
    drawJob(job);
    try {
      var caps = await L.caps();
      var model = L.resolve(caps, s.localKind, s.whisperVariant);
      job.model = model;
      var info = await L.ensure(model, function (p) { job.modelProg = p; drawJob(job); });
      if (ctl.signal.aborted) throw abortErr();
      job.modelInfo = info;
      if (usesSpacing(s, model) && !(await L.spacingStatus()).cached) {
        // 띄어쓰기 사전도 지금 받아 둔다(나중에 인터넷 없이도 되게). 받지 못해도 받아 적기는 그대로 한다.
        try { await L.prefetchSpacing(function (p) { job.modelProg = p; drawJob(job); }, ctl.signal); }
        catch (e) { if (ctl.signal.aborted) throw abortErr(); }
      }
      job.phase = 'decode';
      drawJob(job);
      var pool = new Pool(1);
      var extra = { prompt: model.kind === 'whisper' ? localPrompt(s) : '' };
      var packer = new L.Packer({
        maxSec: model.maxSec, softSec: model.softSec, vad: L.vad, findQuiet: A._.findQuiet,
        onChunk: async function (c) {
          if (ctl.signal.aborted) throw abortErr();
          var seg = { i: job.segs.length, start: c.start, dur: Math.max(0.1, c.end - c.start), status: 'queued', turns: [] };
          job.segs.push(seg);
          A.normalize(c.pcm, A.levelStats(c.pcm));
          seg.pcm = c.pcm;
          drawJob(job);
          pool.add(function () { return transcribeLocal(job, seg, s, model, ctl, extra); });
          await pool.waitBelow(2, ctl.signal);
        }
      });
      job.pool = pool;
      var dinfo = await A.decodeFile(job.file, function (b) { return packer.push(b); }, function (f) { job.decodeFrac = f; }, ctl.signal);
      var pk = await packer.finish();
      if (dinfo.seconds) job.duration = dinfo.seconds;
      job.speechSeconds = pk.speechSeconds;
      job.phase = 'transcribe';
      drawJob(job);
      await pool.drain();
      if (ctl.signal.aborted) throw abortErr();
      var c2 = segCounts(job);
      job.text = compose(job);
      job.elapsed = Date.now() - t0;
      if (!c2.ok && !c2.fail) {
        job.status = 'error';
        job.notes = [{ kind: 'bad', text: '말소리를 찾지 못했습니다. 녹음이 비어 있거나 소리가 아주 작습니다.' }];
      } else {
        if (job.tAsr0 && job.duration) { job.speedX = job.duration / Math.max(0.5, (Date.now() - job.tAsr0) / 1000); saveSpeed(model.key, job.speedX); }
        if (usesSpacing(s, model) && c2.ok) {
          await saveHistory(job);            // 다듬다가 화면이 꺼져도 받아 적은 글은 남게 먼저 저장한다
          await spaceSegs(job, job.segs, s, ctl);
          job.text = compose(job);
          job.elapsed = Date.now() - t0;
        }
        job.status = 'done';
        job.notes = finishNotes(job);
        await saveHistory(job);
      }
    } catch (e) {
      if (job.pool) await job.pool.drain();
      job.text = job.segs.length ? compose(job) : '';
      job.elapsed = Date.now() - t0;
      var fatal = state.fatal || (isLocalFatal(e) ? e : null);
      if (fatal) {
        if (!state.fatal) state.fatal = fatal;
        job.status = 'error';
        job.notes = [{ kind: 'bad', text: describeLocalError(fatal, job.model) }];
      } else if (e && e.name === 'AbortError') {
        job.status = 'stopped';
        job.notes = [{ kind: 'warn', text: '중지했습니다.' + (job.text ? ' 그때까지 받아 적은 글만 남았습니다.' : '') }];
      } else {
        job.status = 'error';
        job.notes = [{ kind: 'bad', text: describeError(e) }];
      }
      if (job.text && segCounts(job).ok) await saveHistory(job);
    }
    ctl.signal.removeEventListener('abort', onAbort);
    job.pool = null;
    job.segs.forEach(function (x) { if (x.status !== 'fail') x.pcm = null; });
    drawJob(job);
  }

  function describeLocalError(e, model) {
    var msg = (e && e.message) || String(e);
    if (e && (e.code === 'worker-died' || e.code === 'init') && model && model.kind === 'whisper') {
      msg += ' 정밀 엔진은 메모리를 많이 씁니다. 다른 앱을 닫고 다시 하거나, ‘빠른 엔진’으로 바꿔 변환해 보세요.';
    } else if (e && e.code === 'worker-died') {
      msg += ' 다른 앱을 닫고 다시 시도해 주세요.';
    }
    return msg;
  }

  function isFatal(e, job) {
    if (!e || !e.code) return false;
    if (e.code === 'key' || e.code === 'quota' || e.code === 'model') return true;
    // 첫 구간부터 요청을 받아들이지 않으면 설정 문제일 가능성이 높다
    return e.code === 'bad-request' && !job.segs.some(function (x) { return x.status === 'ok'; });
  }

  async function transcribeSeg(job, seg, s, key, ctl) {
    seg.status = 'send';
    drawJob(job);
    var onWait = function (ms) { seg.status = 'retry-wait'; drawJob(job); setTimeout(function () { if (seg.status === 'retry-wait') { seg.status = 'send'; drawJob(job); } }, ms); };
    // 앞 구간이 지금과 같은 방식·설정으로 성공했는지(그렇다면 거절은 이 구간만의 문제)
    var proven = job.segs.some(function (x) { return x.status === 'ok' && !x.minimal && (s.engine !== 'gemini' || x.transport === state.settings.geminiTransport); });
    try {
      var r;
      if (s.engine === 'gemini') {
        r = await S.gemini(seg.audio, {
          key: key, model: s.geminiModel.trim(), lang: s.lang, vocab: vocabList(s, 1000), speakers: s.speakers, style: s.style,
          transport: state.settings.geminiTransport, minimal: !!job.minimal, proven: proven
        }, ctl.signal, onWait);
        // 파일로 올리기는, 이 작업에서 ‘요청에 담기’가 한 번도 통하지 않았을 때만 다음부터 기본으로 삼는다
        if (r.transport === 'inline') job.inlineOk = true;
        if (r.transport && r.transport !== state.settings.geminiTransport && !(r.transport === 'files' && job.inlineOk)) { state.settings.geminiTransport = r.transport; saveSettings(); }
      } else {
        var prev = job.segs[seg.i - 1], prevText = '';
        if (prev && prev.status === 'ok') prevText = prev.turns.map(function (t) { return t.text; }).join(' ').slice(-200);
        r = await S.openai(seg.audio, {
          key: key, model: s.openaiModel.trim(), lang: s.lang, vocab: vocabList(s, 100), context: s.context, prevText: prevText,
          minimal: !!job.minimal, proven: proven
        }, ctl.signal, onWait);
      }
      if (r.minimal && !job.minimal) { job.minimal = true; job.downgradeReason = r.downgradeReason || ''; }
      seg.turns = r.turns;
      seg.truncated = !!r.truncated;
      seg.minimal = !!r.minimal;
      seg.transport = r.transport || '';
      seg.status = r.turns.length ? 'ok' : 'empty';
      seg.audio = null;
      seg.error = '';
    } catch (e) {
      if (e && e.name === 'AbortError') { if (seg.status !== 'ok') seg.status = 'stopped'; throw e; }
      seg.status = 'fail';
      seg.error = (e && e.message) || String(e);
      if (isFatal(e, job) && !state.fatal) { state.fatal = e; ctl.abort(); }
    }
    job.text = compose(job);
    drawJob(job);
  }

  function finishNotesLocal(job) {
    var c = segCounts(job), notes = [], m = job.model, info = job.modelInfo || {};
    if (c.fail) notes.push({ kind: 'bad', text: c.fail + '개 구간을 받아 적지 못했습니다. 글 안에 [ ] 표시로 남겼습니다.' + (job.segs.some(function (x) { return x.status === 'fail' && x.pcm; }) ? ' ‘실패한 구간 다시 시도’를 눌러 보세요.' : '') });
    var how = info.device === 'webgpu' ? 'GPU 가속' : 'CPU ' + (info.threads || 1) + '줄기';
    var line = '이 기기 안에서 받아 적었습니다(' + (m ? m.product : '') + ' · ' + how + ').';
    if (job.speedX) line += ' 속도는 실시간의 ' + (job.speedX >= 10 ? Math.round(job.speedX) : job.speedX.toFixed(1)) + '배였습니다.';
    notes.push({ kind: 'info', text: line });
    if (job.duration && job.speechSeconds != null && job.duration - job.speechSeconds > Math.max(20, job.duration * 0.15)) {
      notes.push({ kind: 'info', text: '전체 ' + fmtDur(job.duration) + ' 가운데 말소리가 있는 ' + fmtDur(job.speechSeconds) + '만 받아 적었습니다(말이 없는 구간은 건너뜀).' });
    }
    if (info.oneThread) notes.push({ kind: 'warn', text: '이 기기에서는 CPU 여러 줄기로 올리지 못해 한 줄기로 돌렸습니다. 그래서 느립니다. 다른 앱을 닫고 앱을 다시 열면 나아질 수 있습니다.' });
    if (job.autoLang && m && m.kind === 'whisper') notes.push({ kind: 'info', text: '말하는 언어를 자동으로 감지했습니다: ' + job.autoLang + (job.autoLang === 'ko' ? '(한국어)' : job.autoLang === 'en' ? '(영어)' : '') + '. 틀렸으면 ‘말하는 언어’를 한국어로 바꿔 다시 변환하세요.' });
    var tn = tidyNote(job);
    if (tn) notes.push(tn);
    if (job.spacingError) notes.push({ kind: 'warn', text: '띄어쓰기를 다듬지 못했습니다(' + job.spacingError + '). 받아 적은 글은 그대로입니다.' });
    if (m && m.kind === 'sense' && vocabList(job.opts).length) notes.push({ kind: 'info', text: '빠른 엔진은 단어 힌트로 인식을 돕지는 못합니다(띄어쓰기를 다듬을 때 그 낱말을 쪼개지 않는 데만 씁니다). 계속 틀리는 말은 ‘고쳐 쓰기 목록’에 적어 두세요.' });
    if (m && m.kind === 'sense' && job.opts.lang !== 'auto' && /[\u3040-\u30ff\u4e00-\u9fff]/.test(job.text)) notes.push({ kind: 'warn', text: '한자·일본 글자가 섞여 나온 곳이 있습니다. 그 부분은 소리가 잘 들리지 않은 곳일 수 있으니 원본을 들어 확인하세요.' });
    return notes;
  }

  function finishNotes(job) {
    if (isLocal(job.opts)) return finishNotesLocal(job);
    var c = segCounts(job), notes = [];
    if (c.fail) notes.push({ kind: 'bad', text: c.fail + '개 구간을 받아 적지 못했습니다. 글 안에 [ ] 표시로 남겼습니다.' + (job.segs.some(function (x) { return x.status === 'fail' && x.audio; }) ? ' ‘실패한 구간 다시 시도’를 눌러 보세요.' : '') });
    var skipped = job.segs.filter(function (x) { return x.status === 'skip' || x.status === 'empty'; });
    if (skipped.length) notes.push({ kind: 'info', text: '말소리가 없는 ' + skipped.length + '개 구간은 건너뛰었습니다: ' + skipped.slice(0, 6).map(function (x) { return ts(x.start, job.duration) + '~' + ts(x.start + x.dur, job.duration); }).join(', ') + (skipped.length > 6 ? ' …' : '') });
    if (job.segs.some(function (x) { return x.truncated; })) notes.push({ kind: 'warn', text: '일부 구간의 결과가 길이 제한으로 잘렸을 수 있습니다. 해당 부분은 원본을 들어 확인하세요.' });
    if (job.opts.engine === 'gemini' && job.opts.speakers && c.ok > 1) notes.push({ kind: 'info', text: '화자 번호는 약 15분 구간마다 따로 매겨집니다. ‘── 시각 ──’ 줄을 지나면 같은 사람이 다른 번호로 나올 수 있습니다.' });
    if (job.opts.engine === 'gemini' && job.opts.speakers && vocabList(job.opts).length) notes.push({ kind: 'info', text: '화자 구분을 켜서 단어 힌트는 적용되지 않았습니다(Gemini 제한).' });
    if (job.minimal) {
      notes.push({ kind: 'warn', text: (job.opts.engine === 'gemini'
        ? 'Gemini가 추가 설정(단어 힌트·화자 구분·읽기 좋게)을 받지 않아, 그 설정을 빼고 받아 적었습니다.'
        : 'OpenAI가 단어 힌트·녹음 설명을 받지 않아, 그것을 빼고 받아 적었습니다.') + (job.downgradeReason ? ' (서버 응답: ' + job.downgradeReason + ')' : '') });
    }
    return notes;
  }

  async function runJob(job) {
    var s = JSON.parse(JSON.stringify(state.settings));
    if (isLocal(s)) return runJobLocal(job, s);
    var key = getKey(s.engine);
    var ctl = new AbortController();
    state.ctl = ctl;
    job.status = 'running'; job.phase = 'decode'; job.decodeFrac = 0; job.segs = []; job.text = ''; job.notes = [];
    job.opts = s; job.edited = false; job.histId = null; job.histCreated = null; job.elapsed = 0; job.minimal = false; job.downgradeReason = ''; job.inlineOk = false;
    job.fixes = null; job.model = null;
    var t0 = Date.now();
    var upload = s.upload === 'wav' ? 'wav' : ((await A.opusConfig()) ? 'opus' : 'wav');
    var chunkSec = chunkSeconds(s, upload);
    job.estSegs = job.duration ? Math.max(1, Math.ceil(job.duration / chunkSec)) : 1;
    var pool = new Pool(s.engine === 'gemini' ? 2 : 1);
    drawJob(job);

    async function encode(pcm) {
      if (upload === 'opus') {
        try { return { blob: await A.encodeOggOpus(pcm, ctl.signal), mime: 'audio/ogg', ext: 'ogg' }; }
        catch (e) { if (e && e.name === 'AbortError') throw e; upload = 'wav'; }
      }
      return { blob: A.encodeWav16(pcm), mime: 'audio/wav', ext: 'wav' };
    }

    var chunker = new A.Chunker(chunkSec, async function (pcm, start) {
      if (ctl.signal.aborted) throw abortErr();
      var seg = { i: job.segs.length, start: start / SR, dur: pcm.length / SR, status: 'prep', turns: [] };
      job.segs.push(seg);
      var st = A.levelStats(pcm);
      if (A.isSilent(st)) { seg.status = 'skip'; drawJob(job); return; }
      A.normalize(pcm, st);
      seg.audio = await encode(pcm);
      pcm = null;
      seg.status = 'queued';
      drawJob(job);
      await pool.waitBelow(3, ctl.signal);
      pool.add(function () { return transcribeSeg(job, seg, s, key, ctl); });
    });

    try {
      var info = await A.decodeFile(job.file, function (b) { return chunker.push(b); }, function (f) { job.decodeFrac = f; drawJob(job); }, ctl.signal);
      await chunker.finish();
      if (info.seconds) job.duration = info.seconds;
      job.phase = 'transcribe';
      drawJob(job);
      await pool.drain();
      if (ctl.signal.aborted) throw abortErr();
      var c = segCounts(job);
      job.text = compose(job);
      job.elapsed = Date.now() - t0;
      if (!c.ok && !c.fail) {
        job.status = 'error';
        job.notes = [{ kind: 'bad', text: '말소리를 찾지 못했습니다. 녹음이 비어 있거나 소리가 아주 작습니다.' }];
      } else {
        job.status = 'done';
        job.notes = finishNotes(job);
        await saveHistory(job);
      }
    } catch (e) {
      await pool.drain();
      job.text = compose(job);
      job.elapsed = Date.now() - t0;
      if (state.fatal) {
        job.status = 'error';
        job.notes = [{ kind: 'bad', text: state.fatal.message }];
      } else if (e && e.name === 'AbortError') {
        job.status = 'stopped';
        job.notes = [{ kind: 'warn', text: '중지했습니다.' + (job.text ? ' 그때까지 받아 적은 글만 남았습니다.' : '') }];
      } else {
        job.status = 'error';
        job.notes = [{ kind: 'bad', text: describeError(e) }];
      }
      if (job.text && segCounts(job).ok) await saveHistory(job);
    }
    // 실패한 구간만 소리를 남기고(다시 시도용) 나머지는 비운다
    job.segs.forEach(function (x) { if (x.status !== 'fail') x.audio = null; });
    drawJob(job);
  }

  function describeError(e) {
    if (e instanceof A.AudioError) {
      if (/codec-unsupported|decode-failed|no-decoder/.test(e.code)) return '이 파일 형식을 이 브라우저에서 풀지 못했습니다(' + (e.detail || e.code) + '). m4a·mp3·wav로 바꾸거나 다른 브라우저(크롬)로 열어 보세요.';
      if (e.code === 'decode-partial') return '파일을 읽다가 중간에 멈췄습니다(파일이 손상되었을 수 있음): ' + e.detail;
      if (/mp4-/.test(e.code)) return '녹음 파일의 구조를 읽지 못했습니다(' + e.code + '). 녹음이 끝까지 저장되지 않았을 수 있습니다.';
      return '소리를 처리하지 못했습니다: ' + e.message;
    }
    return (e && e.message) || String(e);
  }

  async function retryFailed(job) {
    if (state.running) return;
    var s = job.opts, local = isLocal(s), key = local ? '' : getKey(s.engine);
    if (!local && !key) { openSettings(); return; }
    var fails = job.segs.filter(function (x) { return x.status === 'fail' && (local ? x.pcm : x.audio); });
    if (!fails.length) return;
    var ctl = new AbortController();
    state.ctl = ctl; state.running = true; state.fatal = null; state.stopAll = false;
    job.status = 'running'; job.phase = local ? 'model' : 'transcribe'; job.modelProg = null;
    updateButtons(); keepAwake(true); drawJob(job);
    if (local) {
      var onAbort = function () { L.kill(); };
      ctl.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await L.ensure(job.model, function (p) { job.modelProg = p; drawJob(job); });
        job.phase = 'transcribe';
        var extra = { prompt: job.model.kind === 'whisper' ? localPrompt(s) : '' };
        for (var k = 0; k < fails.length; k++) {
          await transcribeLocal(job, fails[k], s, job.model, ctl, extra);
          if (state.fatal || state.stopAll) break;
        }
        if (usesSpacing(s, job.model) && !state.fatal && !state.stopAll) await spaceSegs(job, fails, s, ctl);
      } catch (e) {
        if (!(e && e.name === 'AbortError') && !state.fatal) state.fatal = e;
      }
      ctl.signal.removeEventListener('abort', onAbort);
      fails.forEach(function (x) { if (x.status === 'stopped') x.status = 'fail'; });
    } else {
      for (var i = 0; i < fails.length; i++) {
        try { await transcribeSeg(job, fails[i], s, key, ctl); } catch (e) { break; }
        if (state.fatal || state.stopAll) break;
      }
    }
    job.text = compose(job);
    job.status = 'done';
    job.notes = finishNotes(job);
    if (state.fatal) job.notes.unshift({ kind: 'bad', text: local ? describeLocalError(state.fatal, job.model) : state.fatal.message });
    job.segs.forEach(function (x) { if (x.status !== 'fail') { x.audio = null; x.pcm = null; } });
    await saveHistory(job);
    state.running = false; state.ctl = null; state.fatal = null;
    keepAwake(false); updateButtons(); drawJob(job);
  }

  /* ---------- 설정 화면 ---------- */

  var STYLE_TEXT = {
    gemVerb: '‘음, 어’ 같은 군말과 반복까지 그대로 적습니다. 기록·인용용.',
    gemSmart: '군말·반복을 빼고 문단을 나눕니다. 화자 구분과 함께 쓸 수 없습니다.',
    localVerb: '엔진이 받아 적은 그대로 둡니다. 기록·인용용. (엔진이 원래 군말 일부를 적지 않기도 합니다)',
    localSmart: '‘음, 어’ 같은 군말과 되풀이한 말(‘제가 제가’)을 빼고 문단으로 묶습니다. 빼기만 하고 문장은 고쳐 쓰지 않습니다. 끝난 뒤 결과에서 말 그대로와 바꿔 볼 수 있습니다.'
  };

  function syncOptionUi() {
    var s = state.settings, gem = s.engine === 'gemini', local = isLocal(s);
    $$('input[name="engine"]').forEach(function (r) { r.checked = r.value === s.engine; });
    $$('input[name="localKind"]').forEach(function (r) { r.checked = r.value === s.localKind; });
    $('#localPanel').hidden = !local;
    $('#keyLine').hidden = local;
    $('#advLocal').hidden = !local;
    $('#spacingRow').hidden = !(local && s.localKind === 'sense');
    $('#advOnline').hidden = local;
    $('#optSpacing').checked = s.spacing;
    $('#optWVariant').value = s.whisperVariant;
    $('#optLang').value = s.lang;
    if (document.activeElement !== $('#optVocab')) $('#optVocab').value = s.vocab;
    if (document.activeElement !== $('#optFixes')) $('#optFixes').value = s.fixes;
    if (document.activeElement !== $('#optContext')) $('#optContext').value = s.context;
    $('#optSpeakers').checked = gem && s.speakers;
    $('#optSpeakers').disabled = !gem;
    $('#speakersRow').classList.toggle('off', !gem);
    $('#speakersRow').hidden = local;
    $('#optTimes').checked = s.timestamps;
    $('#optLines').checked = s.lineBreaks;
    $('#optWin').checked = s.windows;
    var styleOn = gem || local;
    $$('input[name="style"]').forEach(function (r) { r.checked = r.value === s.style; r.disabled = !styleOn || (gem && s.speakers && r.value === 'smart'); });
    $('#styleField').hidden = !styleOn;
    $('#styleFor').textContent = local ? '(기기 안 엔진)' : '(Gemini)';
    $('#styleVerbDesc').textContent = local ? STYLE_TEXT.localVerb : STYLE_TEXT.gemVerb;
    $('#styleSmartDesc').textContent = local ? STYLE_TEXT.localSmart : STYLE_TEXT.gemSmart;
    $('#contextField').hidden = s.engine !== 'openai';
    $('#vocabNote').hidden = !(gem && s.speakers);
    $('#vocabHelp').textContent = local && s.localKind === 'sense'
      ? '빠른 엔진은 단어 힌트를 쓰지 못합니다(정밀 엔진·온라인 엔진 전용). 아래 ‘고쳐 쓰기 목록’을 쓰세요.'
      : '사람 이름·전문용어·약어를 한 줄에 하나씩' + (local ? ' (60개까지 씁니다)' : ' (100개 이내가 가장 좋음)');
    updateVocabCount();
    updateFixesCount();
    $$('input[name="upload"]').forEach(function (r) { r.checked = r.value === s.upload; });
    if (document.activeElement !== $('#optGModel')) $('#optGModel').value = s.geminiModel;
    if (document.activeElement !== $('#optOModel')) $('#optOModel').value = s.openaiModel;
    $('#timesNote').textContent = local ? (s.style === 'smart' ? '(문단마다 [12:34])' : s.localKind === 'whisper' ? '(20~30초마다 [12:34])' : '(말이 끊길 때마다 [12:34])') : gem && s.speakers ? '(말이 바뀔 때마다 [12:34])' : '(약 3분마다 [12:34] — 그만큼 구간이 짧아집니다)';
    $('#privacyText').textContent = local
      ? '녹음은 이 기기 밖으로 나가지 않습니다. 받아 적은 글도 이 기기에만 보관합니다.'
      : '온라인 엔진: 녹음을 ' + (gem ? 'Google' : 'OpenAI') + '로 보내 받아 적습니다. 받아 적은 글은 이 기기에만 보관합니다.';
    if (!local) {
      var has = !!getKey(s.engine);
      var ks = $('#keyStatus');
      ks.innerHTML = '';
      ks.appendChild(document.createTextNode(ENGINE_NAME[s.engine] + ' 키: '));
      ks.appendChild(h('span', { class: has ? 'ok' : 'bad', text: has ? '설정됨' : '없음' }));
      $('#setupCard').hidden = has;
      $('#setupMsg').textContent = ENGINE_NAME[s.engine] + ' API 키를 넣어 주세요. 키는 이 기기에만 저장됩니다.';
    } else {
      $('#setupCard').hidden = true;
    }
    renderSummary();
  }

  function updateVocabCount() {
    var s = state.settings, n = vocabList(s).length, el = $('#vocabCount');
    var cap = isLocal(s) ? 60 : 100;
    el.className = 'hint' + (n > cap ? ' warn' : '');
    if (!n || (isLocal(s) && s.localKind === 'sense')) { el.textContent = ''; return; }
    if (isLocal(s)) el.textContent = n > cap ? '단어 ' + n + '개 — 앞의 60개만 씁니다.' : '단어 ' + n + '개';
    else el.textContent = n > 100 ? '단어 ' + n + '개 — 100개가 넘으면 오히려 정확도가 떨어질 수 있습니다.' + (s.engine === 'openai' ? ' OpenAI에는 앞의 100개만 보냅니다.' : '') : '단어 ' + n + '개';
  }

  function updateFixesCount() {
    var n = L.parseFixes(state.settings.fixes).length, lines = String(state.settings.fixes || '').split(/\n+/).filter(function (x) { return x.trim(); }).length;
    var el = $('#fixesCount');
    el.className = 'hint' + (lines > n ? ' warn' : '');
    el.textContent = !lines ? '' : lines > n ? '바꿀 말 ' + n + '개 — 나머지 ' + (lines - n) + '줄은 ‘틀린 말 → 맞는 말’ 꼴이 아니어서 쓰지 않습니다.' : '바꿀 말 ' + n + '개';
  }

  /* ---------- 기기 안 엔진: 모델 상태 칸 ---------- */

  function deviceText(c) {
    var parts = [];
    if (c.gpu && c.gpu.ok) parts.push('GPU 가속 됨');
    else parts.push('GPU 가속 안 됨' + (c.gpu && c.gpu.reason === 'no-adapter' ? '(이 기기의 그래픽 칩은 브라우저가 아직 지원하지 않음)' : c.gpu && c.gpu.reason === 'no-api' ? '(이 브라우저는 WebGPU를 지원하지 않음)' : ''));
    parts.push(c.coi ? 'CPU ' + c.threads + '줄기 사용' : 'CPU 1줄기만 사용(이 화면을 새로 고치면 여러 줄기를 씁니다)');
    return '이 기기: ' + parts.join(' · ');
  }

  function whisperText(c, model) {
    var base = '더 정확하고 띄어쓰기·문장부호가 자연스럽지만 무겁습니다. ';
    if (model.device === 'webgpu') {
      return base + '이 기기는 GPU 가속이 되어 빠르게 돌릴 수 있습니다. 처음에 모델 약 ' + fmtSize(model.bytes) + '를 받습니다.'
        + (c.mobile ? ' 휴대폰 GPU에서는 아직 시험 기능입니다(올라가지 않으면 빠른 엔진을 쓰세요).' : '');
    }
    return base + '이 기기는 GPU 가속이 되지 않아 CPU로 돌립니다. 녹음 길이만큼 시간이 걸릴 수 있고 메모리를 많이 씁니다. 처음에 모델 약 ' + fmtSize(model.bytes) + '를 받습니다.';
  }

  var modelBoxSeq = 0;
  async function refreshModelBox() {
    var s = state.settings;
    if (!isLocal(s)) return;
    var my = ++modelBoxSeq;
    var caps;
    try { caps = await L.caps(); } catch (e) { caps = null; }
    if (my !== modelBoxSeq) return;
    if (!caps || !caps.wasm) {
      $('#modelStatus').textContent = '이 브라우저에서는 기기 안 엔진을 쓸 수 없습니다. 크롬(또는 삼성 인터넷) 최신판으로 열어 주세요.';
      return;
    }
    state.caps = caps;
    var model = L.resolve(caps, s.localKind, s.whisperVariant);
    state.model = model;
    $('#deviceInfo').textContent = deviceText(caps);
    $('#senseDesc').textContent = '가볍고 빠릅니다. GPU 가속이 안 되는 휴대폰에서도 돕니다. 처음에 모델 약 ' + fmtSize(L.MODELS.sense.bytes) + '를 받습니다.';
    $('#whisperDesc').textContent = whisperText(caps, L.resolve(caps, 'whisper', s.whisperVariant));
    var st = await L.status(model);
    var spc = usesSpacing(s, model) ? (await L.spacingStatus()).cached : true;
    if (my !== modelBoxSeq) return;
    state.modelStatus = st; state.spacingCached = spc;
    drawModelBox();
    renderSummary();
  }

  function drawModelBox() {
    var model = state.model, st = state.modelStatus, busy = state.modelBusy;
    if (!model) return;
    var name = KIND_NAME[model.kind] + ' 모델';
    var prog = $('#modelProg');
    if (busy && busy.key === model.key) {
      $('#modelStatus').textContent = modelProgressText(busy.p);
      prog.hidden = false;
      if (busy.p && busy.p.phase !== 'init' && busy.p.total) prog.value = Math.min(1, busy.p.loaded / busy.p.total); else prog.removeAttribute('value');
      $('#modelGet').hidden = true; $('#modelDel').hidden = true; $('#modelStop').hidden = false;
    } else {
      prog.hidden = true;
      $('#modelStop').hidden = true;
      var needSp = usesSpacing(state.settings, model) && !state.spacingCached;
      if (st && st.cached && !needSp) {
        $('#modelStatus').textContent = name + ': 받아 둠(' + fmtSize(st.bytes || model.bytes) + ') — 인터넷 없이도 변환합니다';
        $('#modelGet').hidden = true; $('#modelDel').hidden = state.running;
      } else if (st && st.cached) {
        $('#modelStatus').textContent = name + ': 받아 둠 · 띄어쓰기 사전은 아직 받지 않음(약 ' + fmtSize(L.KIWI_BYTES) + ', Wi-Fi 권장)';
        $('#modelGet').hidden = state.running; $('#modelDel').hidden = state.running;
      } else {
        $('#modelStatus').textContent = name + ': 아직 받지 않음 — 처음 변환할 때 받습니다(약 ' + fmtSize(model.bytes + (needSp ? L.KIWI_BYTES : 0)) + ', Wi-Fi 권장)';
        $('#modelGet').hidden = state.running; $('#modelDel').hidden = true;
      }
    }
    var crashed = L.crashed()[model.key];
    var cn = $('#crashNote');
    cn.hidden = !crashed;
    if (crashed) cn.textContent = '지난번에 이 모델을 올리다가 화면이 꺼졌습니다. 메모리가 모자랐을 수 있습니다. 다른 앱을 닫고 다시 하거나 ' + (model.kind === 'whisper' ? '‘빠른 엔진’을 쓰세요.' : '휴대폰을 다시 켠 뒤 해 보세요.');
  }

  /** ‘지금 받기’: 변환을 시작하지 않고 모델만 미리 받아 올려 둔다 */
  async function downloadModelNow() {
    if (state.running || state.modelBusy) return;
    var s = state.settings, caps = await L.caps();
    var model = L.resolve(caps, s.localKind, s.whisperVariant);
    var room = await L.storageRoom();
    var useSp = usesSpacing(s, model);
    if (room != null && room < (model.bytes + (useSp ? L.KIWI_BYTES : 0)) * 1.1) { toast('기기 저장 공간이 모자랍니다. 받을 공간을 비워 주세요.'); return; }
    state.model = model;
    state.modelBusy = { key: model.key, p: { phase: 'download', loaded: 0, total: model.bytes } };
    drawModelBox(); keepAwake(true);
    var ac = new AbortController();
    state.modelBusy.abort = function () { ac.abort(); L.kill(); };
    try {
      await L.ensure(model, function (p) { if (state.modelBusy) { state.modelBusy.p = p; drawModelBox(); } });
      if (useSp && !(await L.spacingStatus()).cached) await L.prefetchSpacing(function (p) { if (state.modelBusy) { state.modelBusy.p = p; drawModelBox(); } }, ac.signal);
      toast(KIND_NAME[model.kind] + ' 모델을 받았습니다. 이제 인터넷 없이도 변환합니다.');
    } catch (e) {
      if (!(e && e.name === 'AbortError')) toast(describeLocalError(e, model));
    }
    state.modelBusy = null;
    if (!state.running) keepAwake(false);
    refreshModelBox();
  }

  async function deleteModel() {
    if (state.running || !state.model) return;
    var model = state.model;
    toast(KIND_NAME[model.kind] + ' 모델 파일을 이 기기에서 지울까요? 다시 쓰려면 다시 받아야 합니다.', {
      label: '지우기', run: async function () {
        try { await L.remove(model); toast('모델 파일을 지웠습니다.'); } catch (e) { toast('지우지 못했습니다.'); }
        refreshModelBox();
      }
    });
  }

  function bindOptions() {
    function set(k, v) { state.settings[k] = v; saveSettings(); syncOptionUi(); }
    $$('input[name="engine"]').forEach(function (r) { r.addEventListener('change', function () { if (r.checked) { set('engine', r.value); refreshModelBox(); } }); });
    $$('input[name="localKind"]').forEach(function (r) { r.addEventListener('change', function () { if (r.checked) { set('localKind', r.value); refreshModelBox(); } }); });
    $('#optSpacing').addEventListener('change', function (e) { set('spacing', e.target.checked); refreshModelBox(); });
    $('#optWVariant').addEventListener('change', function (e) { set('whisperVariant', e.target.value); refreshModelBox(); });
    $('#optFixes').addEventListener('input', function (e) { state.settings.fixes = e.target.value; saveSettings(); updateFixesCount(); });
    $('#modelGet').addEventListener('click', downloadModelNow);
    $('#modelStop').addEventListener('click', function () { if (state.modelBusy && state.modelBusy.abort) state.modelBusy.abort(); else L.kill(); });
    $('#modelDel').addEventListener('click', deleteModel);
    $('#optLang').addEventListener('change', function (e) { set('lang', e.target.value); });
    $('#optVocab').addEventListener('input', function (e) { state.settings.vocab = e.target.value; saveSettings(); updateVocabCount(); });
    $('#optContext').addEventListener('input', function (e) { state.settings.context = e.target.value; saveSettings(); });
    $('#optSpeakers').addEventListener('change', function (e) {
      var v = e.target.checked;
      if (v && state.settings.style === 'smart') state.settings.style = 'verbatim';
      set('speakers', v);
    });
    $('#optTimes').addEventListener('change', function (e) { set('timestamps', e.target.checked); });
    $('#optLines').addEventListener('change', function (e) { set('lineBreaks', e.target.checked); });
    $('#optWin').addEventListener('change', function (e) { set('windows', e.target.checked); });
    $$('input[name="style"]').forEach(function (r) { r.addEventListener('change', function () { if (r.checked) set('style', r.value); }); });
    $$('input[name="upload"]').forEach(function (r) { r.addEventListener('change', function () { if (r.checked) set('upload', r.value); }); });
    $('#optGModel').addEventListener('change', function (e) { set('geminiModel', e.target.value.trim() || DEFAULTS.geminiModel); });
    $('#optOModel').addEventListener('change', function (e) { set('openaiModel', e.target.value.trim() || DEFAULTS.openaiModel); });
    $('#resetOpts').addEventListener('click', function () {
      var keep = { notice: state.settings.notice, vocab: state.settings.vocab, fixes: state.settings.fixes, context: state.settings.context, engine: state.settings.engine, localKind: state.settings.localKind };
      state.settings = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), keep);
      saveSettings(); syncOptionUi(); refreshModelBox();
      toast('설정을 처음값으로 되돌렸습니다(엔진·단어 힌트·고쳐 쓰기 목록·녹음 설명은 그대로).');
    });
  }

  function openSettings() {
    var d = $('#settingsDlg');
    $$('input[name="engine2"]').forEach(function (r) { r.checked = r.value === state.settings.engine; });
    $('#gKey').value = getKey('gemini');
    $('#oKey').value = getKey('openai');
    $('#gKey').type = 'password'; $('#oKey').type = 'password';
    $('#gKeyMsg').textContent = ''; $('#oKeyMsg').textContent = '';
    $('#gKeyMsg').className = 'hint'; $('#oKeyMsg').className = 'hint';
    if (!d.open) d.showModal();
  }

  function bindSettingsDialog() {
    var d = $('#settingsDlg');
    $$('[data-open-settings]').forEach(function (b) { b.addEventListener('click', openSettings); });
    $$('[data-reveal]').forEach(function (b) {
      b.addEventListener('click', function () {
        var inp = $('#' + b.getAttribute('data-reveal'));
        inp.type = inp.type === 'password' ? 'text' : 'password';
        b.textContent = inp.type === 'password' ? '보기' : '숨기기';
      });
    });
    $$('[data-check]').forEach(function (b) {
      b.addEventListener('click', async function () {
        var eng = b.getAttribute('data-check');
        var inp = eng === 'gemini' ? $('#gKey') : $('#oKey'), msg = eng === 'gemini' ? $('#gKeyMsg') : $('#oKeyMsg');
        msg.className = 'hint'; msg.textContent = '확인하는 중…';
        b.disabled = true;
        var r = await S.checkKey(eng, inp.value.trim(), eng === 'gemini' ? state.settings.geminiModel.trim() : state.settings.openaiModel.trim());
        b.disabled = false;
        msg.className = 'hint ' + (r.ok ? 'ok' : 'bad');
        msg.textContent = r.msg;
      });
    });
    $('#forgetKeys').addEventListener('click', function () {
      setKey('gemini', ''); setKey('openai', '');
      $('#gKey').value = ''; $('#oKey').value = '';
      syncOptionUi();
      toast('이 기기에 저장한 API 키를 지웠습니다.');
    });
    // ‘저장’을 누른 그 자리에서 저장한다(대화상자는 그다음에 닫힌다)
    $('#settingsForm').addEventListener('submit', function (e) {
      if (!e.submitter || e.submitter.value !== 'save') return;
      setKey('gemini', $('#gKey').value.trim());
      setKey('openai', $('#oKey').value.trim());
      var eng = $$('input[name="engine2"]').filter(function (r) { return r.checked; })[0];
      // 온라인 엔진을 고르고 그 키까지 넣었을 때만 엔진을 바꾼다(키만 적어 두는 것은 엔진을 바꾸지 않는다)
      if (eng && (getKey(eng.value) || !isLocal(state.settings))) state.settings.engine = eng.value;
      saveSettings();
      syncOptionUi();
      updateButtons();
      if (isLocal(state.settings)) toast('저장했습니다. 지금 엔진은 ‘기기 안’입니다.');
      else if (getKey(state.settings.engine)) toast('저장했습니다.');
      else toast(ENGINE_NAME[state.settings.engine] + ' 키가 비어 있습니다. 변환하려면 키가 필요합니다.');
    });
    d.addEventListener('click', function (e) { if (e.target === d) d.close('cancel'); });
    $('#closeSettings').addEventListener('click', function () { d.close('cancel'); });
  }

  function noticeText(engine) {
    if (engine === 'gemini') {
      return '받아 적기를 위해 녹음(구간별로 압축한 소리)을 Google로 보냅니다. 결제를 연결하지 않은 무료 등급에서는 보낸 녹음과 결과가 Google의 제품 개선에 쓰일 수 있고, 결제를 연결한 유료 등급에서는 쓰이지 않습니다. 상담·검사·회의처럼 민감한 녹음은 당사자 동의와 기관 규정을 먼저 확인하세요. 받아 적은 글은 이 기기에만 저장합니다.';
    }
    return '받아 적기를 위해 녹음(구간별로 압축한 소리)을 OpenAI로 보냅니다. OpenAI는 API로 받은 데이터를 학습에 쓰지 않고, 음성 변환 요청은 보관하지 않는다고 안내합니다. 상담·검사·회의처럼 민감한 녹음은 당사자 동의와 기관 규정을 먼저 확인하세요. 받아 적은 글은 이 기기에만 저장합니다.';
  }

  /** 확인 창(모델 받기 등): ‘다음부터 묻지 않기’ 없이 묻는다 */
  function askConfirm(title, msg, okLabel) {
    return new Promise(function (res) {
      var d = $('#noticeDlg');
      $('#noticeTitle').textContent = title;
      $('#noticeMsg').textContent = msg;
      $('#noticeOnceRow').hidden = true;
      $('#noticeOk').textContent = okLabel;
      d.returnValue = '';
      var onClose = function () { d.removeEventListener('close', onClose); res(d.returnValue === 'ok'); };
      d.addEventListener('close', onClose);
      d.showModal();
    });
  }

  function showNotice(engine) {
    return new Promise(function (res) {
      var d = $('#noticeDlg');
      $('#noticeTitle').textContent = '녹음을 ' + (engine === 'gemini' ? 'Google' : 'OpenAI') + '로 보냅니다';
      $('#noticeMsg').textContent = noticeText(engine);
      $('#noticeOnceRow').hidden = false;
      $('#noticeOk').textContent = '보내고 변환';
      $('#noticeOnce').checked = true;
      d.returnValue = '';
      var onClose = function () {
        d.removeEventListener('close', onClose);
        var ok = d.returnValue === 'ok';
        if (ok && $('#noticeOnce').checked) { state.settings.notice[engine] = true; saveSettings(); }
        res(ok);
      };
      d.addEventListener('close', onClose);
      d.showModal();
    });
  }

  /* ---------- 넣기 연결 ---------- */

  function bindInput() {
    var input = $('#fileInput');
    input.addEventListener('change', function () { addFiles(input.files); input.value = ''; });
    var zone = $('#dropZone');
    ['dragenter', 'dragover'].forEach(function (ev) { zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.remove('over'); }); });
    zone.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files); });
    document.addEventListener('dragover', function (e) { e.preventDefault(); });
    document.addEventListener('drop', function (e) { e.preventDefault(); });
    $('#startBtn').addEventListener('click', startAll);
    $('#stopBtn').addEventListener('click', stopAll);
    $('#dockStart').addEventListener('click', startAll);
    $('#dockStop').addEventListener('click', stopAll);
    $('#histClear').addEventListener('click', clearHistory);
    $('#clearBtn').addEventListener('click', function () {
      state.jobs.slice().forEach(removeJob);
    });
    window.addEventListener('beforeunload', function (e) { if (state.running) { e.preventDefault(); e.returnValue = ''; } });
  }

  /* ---------- 휴대폰 앱(PWA) ---------- */

  function setAppStatus(text) { $('#appStatus').textContent = text; }

  function offerReload() {
    var busy = state.running || state.jobs.some(function (j) { return j.status !== 'ready'; });
    if (!busy) { location.reload(); return; }
    setAppStatus('새 버전이 준비되었습니다');
    toast('새 버전이 준비되었습니다. 지금 적용하면 화면의 작업 목록은 지워집니다(지난 결과는 남음).', { label: '지금 적용', run: function () { location.reload(); } });
  }

  async function intakeShared() {
    // 다른 앱에서 ‘공유 → 음성→TXT’로 보낸 녹음을 기기 안의 임시 보관함에서 꺼내고 바로 지운다
    if (location.search) history.replaceState(null, '', location.pathname);
    if (!('caches' in window)) return;
    try {
      if (!(await caches.has(SHARE_CACHE))) return;
      var c = await caches.open(SHARE_CACHE), keys = await c.keys(), files = [];
      for (var i = 0; i < keys.length; i++) {
        var res = await c.match(keys[i]);
        if (res) {
          var blob = await res.blob();
          var name = decodeURIComponent(res.headers.get('x-name') || 'shared-audio');
          files.push(new File([blob], name, { type: res.headers.get('content-type') || blob.type || '' }));
        }
        await c.delete(keys[i]);
      }
      await caches.delete(SHARE_CACHE);
      if (files.length) {
        addFiles(files);
        toast('공유받은 녹음 ' + files.length + '개를 넣었습니다. ‘변환 시작’을 누르세요.');
      }
    } catch (e) { /* 공유받은 파일이 없으면 넘어간다 */ }
  }

  /**
   * 기기 안 엔진이 CPU 여러 줄기를 쓰려면 화면이 ‘교차 출처 격리’ 상태여야 한다. 그 머리글은 서비스 워커가 붙이므로,
   * 서비스 워커가 처음 자리를 잡은 직후에는 화면을 한 번 새로 고쳐야 적용된다(작업이 없을 때, 한 번만).
   */
  function maybeIsolate() {
    if (window.crossOriginIsolated) return;
    if (!navigator.serviceWorker || !navigator.serviceWorker.controller) return;
    var tried = true;
    try { tried = sessionStorage.getItem(COI_RELOAD_KEY) === '1'; } catch (e) { tried = true; }
    if (tried) return;
    if (state.running || state.modelBusy || state.jobs.length) return;
    if ($('#settingsDlg').open || $('#noticeDlg').open) return;
    try { sessionStorage.setItem(COI_RELOAD_KEY, '1'); } catch (e) { return; }
    location.reload();
  }

  function setupPwa() {
    var buildMeta = document.querySelector('meta[name="app-build"]');
    var ver = buildMeta ? ' · 버전 ' + buildMeta.getAttribute('content') : '';
    if (location.protocol === 'file:') {
      setAppStatus('파일로 직접 열면 작동하지 않습니다. 웹 주소(https://…)로 여세요.');
    } else if ('serviceWorker' in navigator && window.isSecureContext) {
      var hadController = !!navigator.serviceWorker.controller;
      setAppStatus((hadController ? '앱 준비됨' : '앱 파일을 받는 중…') + ver);
      navigator.serviceWorker.register('sw.js').then(function (reg) {
        reg.update().catch(function () { /* 오프라인 */ });
        reg.addEventListener('updatefound', function () {
          if (!navigator.serviceWorker.controller) return;
          setAppStatus('새 버전을 받는 중…' + ver);
          var w = reg.installing;
          if (w) w.addEventListener('statechange', function () { if (w.state === 'redundant') setAppStatus('앱 준비됨' + ver); });
        });
        return navigator.serviceWorker.ready;
      }).then(function () {
        setAppStatus('앱 준비됨' + ver);
        maybeIsolate();
      }).catch(function () {
        setAppStatus('이 주소에서는 앱 설치를 준비하지 못했습니다' + ver);
      });
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (!hadController) { hadController = true; maybeIsolate(); return; }
        if (state.running || state.modelBusy) state.pendingReload = true;
        else offerReload();
      });
    } else {
      setAppStatus('이 브라우저(또는 주소)에서는 앱 설치를 지원하지 않습니다' + ver);
    }

    var bar = $('#installBar');
    var standalone = (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    var dismissed = false;
    try { dismissed = localStorage.getItem(INSTALL_KEY) === '1'; } catch (e) { dismissed = false; }
    var hint = $('#installHint'), btn = $('#installBtn'), deferred = null;
    if (!standalone && !dismissed) {
      var mobile = IS_IOS || /Android/i.test(navigator.userAgent);
      if (IS_IOS) hint.textContent = 'Safari 공유 버튼 □↑ → “홈 화면에 추가”를 고르세요.';
      else if (mobile) hint.textContent = '브라우저 메뉴(⋮ 또는 ≡)에서 “홈 화면에 추가” 또는 “앱 설치”를 고르세요. 설치하면 녹음 앱의 ‘공유’ 목록에 나타납니다.';
      else hint.textContent = '주소창 오른쪽의 설치 아이콘으로 PC에도 설치할 수 있습니다.';
      bar.hidden = false;
    }
    window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault();
      deferred = e;
      if (standalone) return;
      btn.hidden = false;
      hint.textContent = '“앱 설치”를 누르면 홈 화면에 아이콘이 생깁니다.';
      bar.hidden = false;
    });
    btn.addEventListener('click', async function () {
      if (!deferred) return;
      deferred.prompt();
      try { await deferred.userChoice; } catch (e) { /* 무시 */ }
      deferred = null;
      btn.hidden = true;
    });
    window.addEventListener('appinstalled', function () { bar.hidden = true; toast('홈 화면에 설치했습니다. 이제 아이콘으로 여세요.'); });
    $('#installClose').addEventListener('click', function () {
      bar.hidden = true;
      try { localStorage.setItem(INSTALL_KEY, '1'); } catch (e) { /* 무시 */ }
    });
    intakeShared();
  }

  /* ---------- 시작 ---------- */

  function start() {
    bindOptions();
    bindSettingsDialog();
    bindInput();
    syncOptionUi();
    updateButtons();
    setupPwa();
    loadHistory();
    document.addEventListener('visibilitychange', function () {
      if (state.running && document.visibilityState === 'visible') keepAwake(true);
    });
    A.opusConfig();   // 압축 가능 여부를 미리 확인
    var crashedKey = L.checkCrash();
    if (L.checkSpacingCrash() && state.settings.spacing) {
      state.settings.spacing = false; saveSettings(); syncOptionUi();
      toast('지난번에 띄어쓰기를 다듬다가 화면이 꺼져서 그 기능을 꺼 두었습니다(메모리 부족). 받아 적은 글은 ‘지난 결과’에 남아 있습니다.');
    }
    refreshModelBox();
    if (crashedKey && /^whisper/.test(crashedKey) && isLocal(state.settings) && state.settings.localKind === 'whisper') {
      // 정밀 엔진을 올리다 화면이 꺼졌으면 빠른 엔진으로 돌려 놓는다(다시 고를 수 있다)
      state.settings.localKind = 'sense'; saveSettings(); syncOptionUi(); refreshModelBox();
      toast('지난번에 정밀 엔진을 올리다 화면이 꺼져서 빠른 엔진으로 바꿔 두었습니다. 메모리가 모자랐을 수 있습니다.');
    } else {
      // 옛 버전에서 올라온 뒤 처음 한 번 알린다(곧 화면을 새로 고칠 참이면 그다음에 알린다)
      var note = false;
      try { if (migrated) { saveSettings(); localStorage.setItem('vt-migrated', '1'); } note = localStorage.getItem('vt-migrated') === '1'; } catch (e) { note = migrated; }
      var reloadSoon = false;
      try { reloadSoon = !window.crossOriginIsolated && 'serviceWorker' in navigator && window.isSecureContext && sessionStorage.getItem(COI_RELOAD_KEY) !== '1'; } catch (e) { reloadSoon = false; }
      if (note && !reloadSoon) {
        try { localStorage.removeItem('vt-migrated'); } catch (e) { /* 무시 */ }
        toast('새 버전입니다. 이제 기본 엔진은 ‘기기 안’(무료·무제한)입니다. 전에 쓰던 온라인 엔진은 엔진 고르기에서 다시 고를 수 있습니다.');
      }
    }
    window.__vt = { state: state, compose: compose, chunkSeconds: chunkSeconds, vocabList: vocabList, txtFile: txtFile, refreshModelBox: refreshModelBox };   // 점검용
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
