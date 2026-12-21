/* 음성 → TXT — 기기 안 엔진의 ‘읽기 좋게 다듬기’.
   받아 적은 글에서 군말(음, 어…)과 더듬거나 되풀이한 말(제가 제가, 사람 사람이, 그러… 그러니까)을 빼고,
   문단 끝에 마침표를 찍는다.
   - 낱말을 새로 만들거나 바꾸지 않는다. 빼기만 한다(문장을 고쳐 쓰지 않으므로 내용이 바뀌지 않는다).
   - 뜻이 있을 수 있는 말은 남긴다: ‘그 사람’의 ‘그’, 대답 ‘어.’·‘네’, 숫자(전화번호 등), ‘하나 하나’ 같은 겹말.
   화면(app.js)과 시험(Node)에서 함께 쓴다. */
(function (root) {
  'use strict';

  // 언제 나와도 군말인 것(겹친 ‘음음’, ‘어어’ 등과 영어 um·uh)
  var ALWAYS = /^(?:음{2,}|으+음+|흐+음+|엄+|어+엄+|음+냐|어{2,}|아{2,}|에{2,}|으{2,}|u+m+|u+h+|u+h+m+|e+r+m+|h+m{2,})$/i;
  // ‘음’ 하나: 대개 군말이지만 ‘한 음 높게’처럼 소리(音)를 뜻할 때가 있다 → 이런 말 뒤에서는 남긴다
  var UM = /^음$/;
  var UM_KEEP_AFTER = new Set('한 두 세 네 몇 첫 반 높은 낮은 같은 다른 이 그 저'.split(' '));
  // 문장 첫머리이거나 쉼표·말줄임이 붙었을 때만 군말: ‘어 그래서’ → ‘그래서’. 혼자 한 문장(‘어.’ 대답)·물음(‘어?’)은 남긴다
  var SOFT = /^(?:어|아|에|으)$/;
  // 쉼표·말줄임이 붙었을 때만 군말: ‘그… 제가’ → ‘제가’. ‘그 사람’의 ‘그’는 남긴다
  var HESITANT = /^(?:그|저|뭐|흠)$/;

  // 되풀이를 줄이지 않는 겹말(줄이면 뜻이 달라진다): ‘하나 하나’ ≠ ‘하나’
  var REDUP = new Set(('하나 따로 차례 구석 겹 굽이 송이 마디 조각 군데 가지 고루 두루 띄엄 듬성 드문 반짝 깜빡 두근 빙글 ' +
    '엉금 성큼 살금 차근 또박 꼬박 소곤 도란 졸졸 줄줄 펄펄 훨훨 콸콸 쿵쿵 똑똑 뚝뚝 쾅쾅 빨리 하하 호호 히히 허허 헤헤 깔깔 낄낄').split(' '));
  // 숫자로 읽는 말: ‘일 이 일 이’(전화번호)나 ‘한 사람 한 사람’을 줄이면 안 된다
  var NUMBERISH = new Set('공 영 일 이 삼 사 오 육 륙 칠 팔 구 십 백 천 만 억 한 두 하나 둘 셋 넷 다섯 여섯 일곱 여덟 아홉 열 반'.split(' '));
  // ‘사람 사람이’처럼 말을 고쳐 시작할 때 붙는 조사
  var PARTICLE = new Set(('이 가 은 는 을 를 에 에서 에게 한테 께 께서 의 도 로 으로 와 과 랑 이랑 만 까지 부터 보다 처럼 요 이요 ' +
    '에는 에도 에서는 에서도 으로는 로는 이나 나 이라도 라도 하고').split(' '));

  // ‘그래… 그래서’의 ‘그래’처럼 혼자서도 뜻이 있는 말은, 말줄임 뒤에 비슷한 말이 와도 끊긴 말로 보지 않는다
  var STANDALONE = new Set('그래 그럼 그러면 네 예 응 아니 왜 자 좋아 진짜 정말 이제 그냥 근데 아마 저기 여기 거기 혹시 그거 이거 저거'.split(' '));
  // 영어에서 두 번 쓰는 것이 맞을 수 있는 말(‘that that’, ‘had had’)
  var EN_DOUBLE_OK = new Set(['that', 'had']);

  var HESIT = /[,，、…~]|\.\.|-/;           // 말이 머뭇거리거나 끊긴 표시
  var CUT = /…|\.\.|-$|~$/;                 // 말을 하다 끊은 표시(‘그러… 그러니까’)
  var TOKEN = /^([("'“‘\[「『<]*)(.*?)([,.?!…~:;"'”’)\]」』>。，、？！-]*)$/;

  function parse(w) {
    var m = TOKEN.exec(w);
    var t = { lead: m ? m[1] : '', core: m ? m[2] : w, trail: m ? m[3] : '' };
    t.key = t.core.toLowerCase();
    return t;
  }
  /** 문장을 끝내는 부호(마침표 하나·물음표·느낌표). 말줄임(…, ...)은 끝으로 보지 않는다 */
  function endMark(trail) {
    var tr = String(trail || '').replace(/["'”’)\]」』>]+$/, '');
    var q = /[?!。？！]+$/.exec(tr);
    if (q) return q[0];
    return /(?:^|[^.])\.$/.test(tr) ? '.' : '';
  }
  function ends(t) { return !!endMark(t.trail); }
  function hesitant(t) { return HESIT.test(t.trail); }
  function hangul(s) { return /^[가-힣]+$/.test(s); }
  function numberish(s) { return /\d/.test(s) || NUMBERISH.has(s); }
  function str(t) { return t.lead + t.core + t.trail; }
  function allCaps(s) { return /[A-Z]/.test(s) && s === s.toUpperCase(); }
  function withEnd(t, mark) { t.trail = t.trail.replace(/[,，、…~-]+$/, '') + mark; }

  /** 줄바꿈 없는 글 한 덩어리를 다듬는다. stats가 있으면 뺀 개수를 더한다: { fillers, repeats } */
  function tidyLine(text, stats) {
    var words = String(text || '').split(/\s+/).filter(Boolean);
    var out = [];
    var capNext = false;
    function count(kind) { if (stats) stats[kind] = (stats[kind] || 0) + 1; }
    function keepEnd(t) {
      // 빼는 낱말에 붙은 마침표·물음표는 앞 낱말로 옮겨 문장 끝을 지킨다
      var mark = endMark(t.trail);
      if (mark && out.length && !ends(out[out.length - 1])) withEnd(out[out.length - 1], mark);
    }
    for (var i = 0; i < words.length; i++) {
      var t = parse(words[i]);
      if (!t.core) { keepEnd(t); continue; }        // 문장부호만 있는 낱개: 앞 낱말에 붙인다
      var start = !out.length || ends(out[out.length - 1]);
      var isLast = i === words.length - 1;
      var alone = start && (ends(t) || isLast);     // 이 낱말 혼자 한 문장
      // 1) 군말
      var filler = false;
      if (ALWAYS.test(t.key)) filler = !allCaps(t.core);
      else if (UM.test(t.key)) filler = start || hesitant(t) || !UM_KEEP_AFTER.has(out[out.length - 1].key);
      else if (SOFT.test(t.key)) filler = !alone && !/[?!？！]/.test(t.trail) && (hesitant(t) || (start && !ends(t)));
      else if (HESITANT.test(t.key)) filler = hesitant(t) && !ends(t) && !isLast;
      if (filler) {
        if (start && /^[A-Z]/.test(t.core)) capNext = true;
        count('fillers');
        keepEnd(t);
        continue;
      }
      if (capNext) { if (/^[a-z]/.test(t.core)) t.core = t.core[0].toUpperCase() + t.core.slice(1); capNext = false; }
      // 2) 바로 앞 낱말의 되풀이(‘제가 제가’)·고쳐 말하기(‘사람 사람이’, ‘그러… 그러니까’) → 앞의 것을 뺀다
      var prev = out[out.length - 1];
      if (prev && !ends(prev) && !prev.lead && !t.lead) {
        var same = prev.key === t.key && !numberish(t.key) && !REDUP.has(t.key) && !EN_DOUBLE_OK.has(t.key) && (hangul(t.key) || /^[a-z']{2,}$/.test(t.key));
        var restart = hangul(prev.key) && prev.key.length >= 2 && t.key.length > prev.key.length &&
          t.key.indexOf(prev.key) === 0 && PARTICLE.has(t.key.slice(prev.key.length));
        var cutoff = CUT.test(prev.trail) && hangul(prev.key) && !numberish(prev.key) && !STANDALONE.has(prev.key) &&
          t.key.length > prev.key.length && t.key.indexOf(prev.key) === 0;
        if (same || restart || cutoff) { out.pop(); count('repeats'); }
      }
      out.push(t);
      // 3) 되풀이한 말 묶음(2~4낱말): ‘제가 생각하기에 제가 생각하기에는’ → 앞의 묶음을 뺀다
      for (var n = 4; n >= 2; n--) {
        var k = out.length;
        if (k < 2 * n) continue;
        var ok = true;
        for (var j = 0; j < n && ok; j++) {
          var a = out[k - 2 * n + j], b = out[k - n + j];
          if (ends(a) || a.lead || b.lead || numberish(a.key) || numberish(b.key)) { ok = false; break; }
          if (j < n - 1) ok = a.key === b.key && !ends(b);
          else ok = a.key === b.key || (hangul(a.key) && a.key.length >= 2 && b.key.indexOf(a.key) === 0 && PARTICLE.has(b.key.slice(a.key.length)));
        }
        if (ok) { out.splice(k - 2 * n, n); count('repeats'); break; }
      }
    }
    return out.map(str).join(' ')
      .replace(/^(?:[\s,，、]|…|\.{2,})+/, '')         // 군말을 빼고 남은 첫머리 쉼표·말줄임(‘-5도’의 ‘-’는 건드리지 않는다)
      .replace(/([,，、])(?:\s*[,，、])+/g, '$1')
      .trim();
  }

  /** 여러 줄 글을 줄마다 다듬는다(군말만 있던 줄은 없앤다) */
  function tidy(text, stats) {
    var keep = [];
    String(text || '').split('\n').forEach(function (l) {
      var t = tidyLine(l, stats);
      if (t || !l.trim()) keep.push(t);              // 원래 빈 줄(문단 사이)은 지키고, 군말만 있던 줄은 없앤다
    });
    return keep.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  /** 문단 끝이 글자로 끝나면 마침표를 찍는다(말줄임·물음표 등은 그대로) */
  function endSentence(p) {
    p = String(p || '').replace(/\s+$/, '');
    return /[가-힣A-Za-z0-9]$/.test(p) ? p + '.' : p;
  }

  var api = { tidy: tidy, tidyLine: tidyLine, endSentence: endSentence };
  root.VTTidy = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : this);
