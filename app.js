/* 음성 → TXT — 화면과 작업 흐름 */
(function () {
  'use strict';

  var A = window.VTAudio, S = window.VTStt, SR = A.SR;
  var SETTINGS_KEY = 'vt-settings-v1';
  var KEY_STORE = { gemini: 'vt-key-gemini', openai: 'vt-key-openai' };
  var INSTALL_KEY = 'vt-install-dismissed';
  var SHARE_CACHE = 'voice-txt-share';
  var IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var PRICE = { gemini: 0.005, openai: 0.0045 };          // 달러/분, 2026년 12월 기준
  var MB_PER_MIN = { opus: 0.24, wav: 1.92 };
  var ENGINE_NAME = { gemini: 'Gemini', openai: 'OpenAI' };
  var AUDIO_EXT = /\.(m4a|mp3|wav|aac|ogg|oga|opus|webm|flac|mp4|m4b|3gp|3ga|amr|wma|aiff?|caf|mov)$/i;

  var DEFAULTS = {
    engine: 'gemini', lang: 'ko+en', speakers: false, timestamps: false, lineBreaks: true, style: 'verbatim',
    vocab: '', context: '', upload: 'opus', geminiModel: 'gemini-3.5-transcribe', openaiModel: 'gpt-transcribe',
    windows: false, geminiTransport: 'inline', notice: {}
  };

  var state = {
    settings: loadSettings(), jobs: [], running: false, stopAll: false, ctl: null, fatal: null,
    wake: null, pendingReload: false, history: [], nextId: 1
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
  function fmtUsd(v) { return v < 0.01 ? '0.01달러 미만' : '약 ' + v.toFixed(2) + '달러'; }
  function fmtDate(ms) { var d = new Date(ms); return d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  function abortErr() { var e = new Error('중지했습니다'); e.name = 'AbortError'; return e; }

  /* ---------- 설정 ---------- */

  function loadSettings() {
    var s = JSON.parse(JSON.stringify(DEFAULTS));
    try {
      var v = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
      if (v && typeof v === 'object') {
        if (v.engine === 'gemini' || v.engine === 'openai') s.engine = v.engine;
        if (['ko+en', 'ko', 'auto'].indexOf(v.lang) >= 0) s.lang = v.lang;
        ['speakers', 'timestamps', 'lineBreaks', 'windows'].forEach(function (k) { if (typeof v[k] === 'boolean') s[k] = v[k]; });
        if (v.style === 'verbatim' || v.style === 'smart') s.style = v.style;
        if (v.upload === 'opus' || v.upload === 'wav') s.upload = v.upload;
        if (v.geminiTransport === 'inline' || v.geminiTransport === 'files') s.geminiTransport = v.geminiTransport;
        ['vocab', 'context', 'geminiModel', 'openaiModel'].forEach(function (k) { if (typeof v[k] === 'string') s[k] = v[k]; });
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
      engine: job.opts.engine, model: job.opts.engine === 'gemini' ? job.opts.geminiModel : job.opts.openaiModel,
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
    if (files.length && !getKey(state.settings.engine)) toast('변환하려면 먼저 API 키를 넣어 주세요.', { label: '설정 열기', run: openSettings });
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
    if (job.opts && job.status !== 'ready') parts.push(ENGINE_NAME[job.opts.engine]);
    if (job.elapsed) parts.push('걸린 시간 ' + fmtDur(job.elapsed / 1000));
    return parts.join(' · ');
  }

  function progressOf(job) {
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
    }
    var c = segCounts(job);
    if (!running && c.fail && job.segs.some(function (x) { return x.status === 'fail' && x.audio; })) {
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
    if (secs) {
      var cost = min * PRICE[s.engine];
      parts.push('예상 요금 ' + fmtUsd(cost) + (s.engine === 'gemini' ? '(무료 등급은 0원)' : ''));
      parts.push('보낼 데이터 약 ' + Math.max(1, Math.round(min * MB_PER_MIN[upload])) + ' MB');
    }
    el.textContent = parts.join(' · ');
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
      $('#dockSub').textContent = getKey(state.settings.engine) ? ENGINE_NAME[state.settings.engine] + '로 받아 적습니다' : 'API 키를 먼저 넣어 주세요';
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
      var meta = fmtDate(rec.created) + ' · ' + fmtDur(rec.seconds) + ' · ' + (ENGINE_NAME[rec.engine] || rec.engine) + (rec.failed ? ' · 실패 ' + rec.failed + '구간' : '');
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

  function compose(job) {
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

  async function startAll() {
    if (state.running) return;
    var s = state.settings;
    if (!getKey(s.engine)) { openSettings(); toast('먼저 ' + ENGINE_NAME[s.engine] + ' API 키를 넣어 주세요.'); return; }
    if (!s.notice[s.engine] && !(await showNotice(s.engine))) return;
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
    if (state.pendingReload) { state.pendingReload = false; offerReload(); }
  }

  function stopAll() {
    state.stopAll = true;
    if (state.ctl) state.ctl.abort();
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

  function finishNotes(job) {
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
    var key = getKey(s.engine);
    var ctl = new AbortController();
    state.ctl = ctl;
    job.status = 'running'; job.phase = 'decode'; job.decodeFrac = 0; job.segs = []; job.text = ''; job.notes = [];
    job.opts = s; job.edited = false; job.histId = null; job.histCreated = null; job.elapsed = 0; job.minimal = false; job.downgradeReason = ''; job.inlineOk = false;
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
    var s = job.opts, key = getKey(s.engine);
    if (!key) { openSettings(); return; }
    var fails = job.segs.filter(function (x) { return x.status === 'fail' && x.audio; });
    if (!fails.length) return;
    var ctl = new AbortController();
    state.ctl = ctl; state.running = true; state.fatal = null; state.stopAll = false;
    job.status = 'running'; job.phase = 'transcribe';
    updateButtons(); keepAwake(true); drawJob(job);
    for (var i = 0; i < fails.length; i++) {
      try { await transcribeSeg(job, fails[i], s, key, ctl); } catch (e) { break; }
      if (state.fatal || state.stopAll) break;
    }
    job.text = compose(job);
    job.status = 'done';
    job.notes = finishNotes(job);
    if (state.fatal) job.notes.unshift({ kind: 'bad', text: state.fatal.message });
    job.segs.forEach(function (x) { if (x.status !== 'fail') x.audio = null; });
    await saveHistory(job);
    state.running = false; state.ctl = null; state.fatal = null;
    keepAwake(false); updateButtons(); drawJob(job);
  }

  /* ---------- 설정 화면 ---------- */

  function syncOptionUi() {
    var s = state.settings, gem = s.engine === 'gemini';
    $$('input[name="engine"]').forEach(function (r) { r.checked = r.value === s.engine; });
    $('#optLang').value = s.lang;
    if (document.activeElement !== $('#optVocab')) $('#optVocab').value = s.vocab;
    if (document.activeElement !== $('#optContext')) $('#optContext').value = s.context;
    $('#optSpeakers').checked = gem && s.speakers;
    $('#optSpeakers').disabled = !gem;
    $('#speakersRow').classList.toggle('off', !gem);
    $('#optTimes').checked = s.timestamps;
    $('#optLines').checked = s.lineBreaks;
    $('#optWin').checked = s.windows;
    $$('input[name="style"]').forEach(function (r) { r.checked = r.value === s.style; r.disabled = !gem || (s.speakers && r.value === 'smart'); });
    $('#styleField').hidden = !gem;
    $('#contextField').hidden = gem;
    $('#vocabNote').hidden = !(gem && s.speakers);
    updateVocabCount();
    $$('input[name="upload"]').forEach(function (r) { r.checked = r.value === s.upload; });
    if (document.activeElement !== $('#optGModel')) $('#optGModel').value = s.geminiModel;
    if (document.activeElement !== $('#optOModel')) $('#optOModel').value = s.openaiModel;
    $('#timesNote').textContent = gem && s.speakers ? '(말이 바뀔 때마다 [12:34])' : '(약 3분마다 [12:34] — 그만큼 구간이 짧아집니다)';
    var has = !!getKey(s.engine);
    var ks = $('#keyStatus');
    ks.innerHTML = '';
    ks.appendChild(document.createTextNode(ENGINE_NAME[s.engine] + ' 키: '));
    ks.appendChild(h('span', { class: has ? 'ok' : 'bad', text: has ? '설정됨' : '없음' }));
    $('#setupCard').hidden = has;
    $('#setupMsg').textContent = ENGINE_NAME[s.engine] + ' API 키를 넣어 주세요. 키는 이 기기에만 저장됩니다.';
    renderSummary();
  }

  function updateVocabCount() {
    var n = vocabList(state.settings).length, el = $('#vocabCount');
    el.className = 'hint' + (n > 100 ? ' warn' : '');
    el.textContent = !n ? '' : n > 100 ? '단어 ' + n + '개 — 100개가 넘으면 오히려 정확도가 떨어질 수 있습니다.' + (state.settings.engine === 'openai' ? ' OpenAI에는 앞의 100개만 보냅니다.' : '')
      : '단어 ' + n + '개';
  }

  function bindOptions() {
    function set(k, v) { state.settings[k] = v; saveSettings(); syncOptionUi(); }
    $$('input[name="engine"]').forEach(function (r) { r.addEventListener('change', function () { if (r.checked) set('engine', r.value); }); });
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
      var keep = { notice: state.settings.notice, vocab: state.settings.vocab, context: state.settings.context, engine: state.settings.engine };
      state.settings = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), keep);
      saveSettings(); syncOptionUi();
      toast('설정을 처음값으로 되돌렸습니다(엔진·단어 힌트·녹음 설명은 그대로).');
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
      if (eng) state.settings.engine = eng.value;
      saveSettings();
      syncOptionUi();
      updateButtons();
      if (getKey(state.settings.engine)) toast('저장했습니다.');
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

  function showNotice(engine) {
    return new Promise(function (res) {
      var d = $('#noticeDlg');
      $('#noticeTitle').textContent = '녹음을 ' + (engine === 'gemini' ? 'Google' : 'OpenAI') + '로 보냅니다';
      $('#noticeMsg').textContent = noticeText(engine);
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
      }).catch(function () {
        setAppStatus('이 주소에서는 앱 설치를 준비하지 못했습니다' + ver);
      });
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (!hadController) { hadController = true; return; }
        if (state.running) state.pendingReload = true;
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
    window.__vt = { state: state, compose: compose, chunkSeconds: chunkSeconds, vocabList: vocabList, txtFile: txtFile };   // 점검용
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
