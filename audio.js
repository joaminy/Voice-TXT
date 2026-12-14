/* 음성 → TXT — 소리 처리
   녹음 파일을 읽어(해독) 16 kHz 한 채널 소리로 바꾸고, 말이 끊긴 조용한 곳에서 구간을 나눈 뒤,
   구간마다 압축(Ogg Opus) 또는 무손실(WAV) 파일로 담는다. 모든 처리는 이 기기 안에서 한다.

   읽는 방법(빠르고 메모리를 적게 쓰는 순서)
   - m4a·mp4·3gp(AAC), mp3, aac(ADTS): 파일을 조금씩 읽어 브라우저의 해독기(WebCodecs)로 푼다. 몇 시간짜리도 메모리를 적게 쓴다.
   - wav: 직접 읽는다.
   - 그 밖(ogg·webm·flac 등)이나 위 방법이 안 될 때: 브라우저의 Web Audio로 파일 전체를 한 번에 푼다. */
(function (root) {
  'use strict';

  var SR = 16000;          // 음성인식에 보내는 표본 주파수(Hz)

  class AudioError extends Error {
    constructor(code, detail) { super(code + (detail ? ': ' + detail : '')); this.code = code; this.detail = detail || ''; }
  }

  function abortError() { var e = new Error('중지했습니다'); e.name = 'AbortError'; return e; }
  function checkAbort(signal) { if (signal && signal.aborted) throw abortError(); }
  var yieldNow = function () { return new Promise(function (r) { setTimeout(r, 0); }); };

  /* ---------- 바이트 읽기 ---------- */

  function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function u32(b, o) { return b[o] * 16777216 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]); }
  function u64(b, o) { return u32(b, o) * 4294967296 + u32(b, o + 4); }
  function le16(b, o) { return b[o] | (b[o + 1] << 8); }
  function le32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 16777216; }
  function s4(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

  /** 큰 파일을 통째로 메모리에 올리지 않고, 필요한 부분만 창(기본 2 MB) 단위로 읽는다. */
  class Reader {
    constructor(file) { this.file = file; this.size = file.size; this.start = 0; this.buf = new Uint8Array(0); }
    async read(pos, len, win) {
      pos = Math.max(0, pos);
      var end = Math.min(this.size, pos + len);
      if (end <= pos) return new Uint8Array(0);
      if (pos >= this.start && end <= this.start + this.buf.length) return this.buf.subarray(pos - this.start, end - this.start);
      var wEnd = Math.min(this.size, pos + Math.max(len, win || 2097152));
      this.buf = new Uint8Array(await this.file.slice(pos, wEnd).arrayBuffer());
      this.start = pos;
      return this.buf.subarray(0, end - pos);
    }
  }

  /** 파일 앞부분으로 형식을 알아낸다(확장자는 믿지 않는다). */
  async function sniff(file) {
    var h = new Uint8Array(await file.slice(0, 64).arrayBuffer());
    if (h.length < 12) return 'unknown';
    if (s4(h, 0) === 'RIFF' && s4(h, 8) === 'WAVE') return 'wav';
    var t = s4(h, 4);
    if (t === 'ftyp' || t === 'moov' || t === 'mdat' || t === 'free' || t === 'wide' || t === 'skip') return 'mp4';
    if (s4(h, 0) === 'OggS') return 'ogg';
    if (s4(h, 0) === 'fLaC') return 'flac';
    if (h[0] === 0x1A && h[1] === 0x45 && h[2] === 0xDF && h[3] === 0xA3) return 'webm';
    if (s4(h, 0) === '#!AM') return 'amr';
    if (h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) return 'id3';          // mp3 또는 aac 앞에 붙은 ID3 태그
    if (h[0] === 0xFF && (h[1] & 0xF6) === 0xF0) return 'adts';
    if (h[0] === 0xFF && (h[1] & 0xE0) === 0xE0) return 'mp3';
    return 'unknown';
  }

  /* ---------- MP4 / M4A (갤럭시 녹음 앱의 기본 형식) ---------- */

  function* boxes(b, start, end) {
    var p = start;
    while (p + 8 <= end) {
      var size = u32(b, p), type = s4(b, p + 4), hdr = 8;
      if (size === 1) { if (p + 16 > end) return; size = u64(b, p + 8); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr || p + size > end) return;
      yield { type: type, start: p + hdr, end: p + size };
      p += size;
    }
  }
  function child(b, box, type) {
    for (var c of boxes(b, box.start, box.end)) if (c.type === type) return c;
    return null;
  }
  function descend(b, box, types) {
    var cur = box;
    for (var i = 0; i < types.length && cur; i++) cur = child(b, cur, types[i]);
    return cur;
  }
  /** 형식이 조금씩 다른 표본 항목(QuickTime 등) 안에서 상자를 바이트로 찾는다. */
  function scanBox(b, start, end, type) {
    var c0 = type.charCodeAt(0), c1 = type.charCodeAt(1), c2 = type.charCodeAt(2), c3 = type.charCodeAt(3);
    for (var p = start + 4; p + 4 <= end; p++) {
      if (b[p] === c0 && b[p + 1] === c1 && b[p + 2] === c2 && b[p + 3] === c3) {
        var size = u32(b, p - 4);
        if (size >= 8 && p - 4 + size <= end) return { start: p + 4, end: p - 4 + size };
      }
    }
    return null;
  }

  var AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

  /** esds 안의 디코더 정보(AudioSpecificConfig)를 꺼낸다. */
  function parseEsds(b, box) {
    var p = box.start + 4, end = box.end;
    function desc() {
      if (p >= end) return null;
      var tag = b[p++], len = 0;
      for (var i = 0; i < 4 && p < end; i++) { var c = b[p++]; len = (len << 7) | (c & 0x7F); if (!(c & 0x80)) break; }
      return { tag: tag, len: len, start: p };
    }
    var d = desc();
    if (!d || d.tag !== 0x03) return null;
    p += 2;
    var fl = b[p++];
    if (fl & 0x80) p += 2;
    if (fl & 0x40) p += 1 + b[p];
    if (fl & 0x20) p += 2;
    d = desc();
    if (!d || d.tag !== 0x04) return null;
    var oti = b[p];
    p = d.start + 13;
    var asc = null;
    if (p < d.start + d.len) {
      d = desc();
      if (d && d.tag === 0x05 && d.start + d.len <= end) asc = b.slice(d.start, d.start + d.len);
    }
    return { oti: oti, asc: asc };
  }

  function ascInfo(asc) {
    var aot = asc[0] >> 3, p = 5;
    if (aot === 31) { aot = 32 + (((asc[0] & 7) << 3) | (asc[1] >> 5)); p = 11; }
    var bit = function (n) { var v = 0; for (var i = 0; i < n; i++) { v = (v << 1) | ((asc[(p >> 3)] >> (7 - (p & 7))) & 1); p++; } return v; };
    var sfi = bit(4), rate = sfi === 15 ? bit(24) : AAC_RATES[sfi];
    var ch = bit(4);
    return { aot: aot, rate: rate || 44100, channels: ch };
  }

  /** moov 상자를 읽어 첫 소리 트랙의 코덱 정보와 표본 위치표를 만든다. */
  async function mp4Index(file) {
    var r = new Reader(file);
    var pos = 0, moov = null, guard = 0;
    while (pos + 8 <= file.size && guard++ < 100000) {
      var h = await r.read(pos, 16, 65536);
      if (h.length < 8) break;
      var size = u32(h, 0), type = s4(h, 4);
      if (size === 1) size = u64(h, 8);
      else if (size === 0) size = file.size - pos;
      if (size < 8) break;
      if (type === 'moov') {
        if (size > 256 * 1048576) throw new AudioError('mp4-moov', '목차가 너무 큽니다');
        moov = new Uint8Array(await file.slice(pos, pos + size).arrayBuffer());
        break;
      }
      pos += size;
    }
    if (!moov) throw new AudioError('mp4-moov');
    var hdr = u32(moov, 0) === 1 ? 16 : 8;
    var rootBox = { start: hdr, end: moov.length };
    for (var trak of boxes(moov, rootBox.start, rootBox.end)) {
      if (trak.type !== 'trak') continue;
      var mdia = child(moov, trak, 'mdia');
      if (!mdia) continue;
      var hdlr = child(moov, mdia, 'hdlr');
      if (!hdlr || s4(moov, hdlr.start + 8) !== 'soun') continue;
      var mdhd = child(moov, mdia, 'mdhd');
      var stbl = descend(moov, mdia, ['minf', 'stbl']);
      if (!mdhd || !stbl) continue;
      var v1 = moov[mdhd.start] === 1;
      var timescale = v1 ? u32(moov, mdhd.start + 20) : u32(moov, mdhd.start + 12);
      var duration = v1 ? u64(moov, mdhd.start + 24) : u32(moov, mdhd.start + 16);
      var stsd = child(moov, stbl, 'stsd');
      if (!stsd) continue;
      var entry = boxes(moov, stsd.start + 8, stsd.end).next().value;
      if (!entry) continue;
      var e = entry.start;
      var info = {
        fourcc: entry.type, timescale: timescale || 1, duration: duration,
        channels: u16(moov, e + 16), rate: u32(moov, e + 24) / 65536, codec: null, description: null
      };
      if (entry.type === 'mp4a' || entry.type === 'enca') {
        var esdsBox = scanBox(moov, e + 28, entry.end, 'esds');
        var es = esdsBox ? parseEsds(moov, esdsBox) : null;
        if (es && (es.oti === 0x69 || es.oti === 0x6B)) {
          info.codec = 'mp3';
        } else if (es && es.asc && es.asc.length >= 2) {
          var ai = ascInfo(es.asc);
          info.codec = 'mp4a.40.' + ai.aot;
          info.description = es.asc;
          info.rate = ai.rate;
          if (ai.channels) info.channels = ai.channels;
        } else if (es && (es.oti === 0x40 || es.oti === 0x66 || es.oti === 0x67 || es.oti === 0x68)) {
          // 디코더 정보가 빠진 AAC: 표본 항목의 값으로 AAC-LC 정보를 만든다
          var sfi = AAC_RATES.indexOf(info.rate);
          if (sfi >= 0) {
            info.codec = 'mp4a.40.2';
            info.description = new Uint8Array([(2 << 3) | (sfi >> 1), ((sfi & 1) << 7) | ((info.channels & 15) << 3)]);
          }
        }
      } else if (entry.type === 'Opus') {
        var dops = scanBox(moov, e + 28, entry.end, 'dOps');
        if (dops) {
          // dOps(빅엔디언) → OpusHead(리틀엔디언)
          var d = moov.subarray(dops.start, dops.end), oh = new Uint8Array(19);
          oh.set([79, 112, 117, 115, 72, 101, 97, 100], 0);
          oh[8] = 1; oh[9] = d[1];
          oh[10] = d[3]; oh[11] = d[2];
          oh[12] = d[7]; oh[13] = d[6]; oh[14] = d[5]; oh[15] = d[4];
          oh[16] = d[9]; oh[17] = d[8]; oh[18] = 0;
          info.codec = 'opus'; info.description = oh; info.rate = 48000; info.channels = d[1];
        }
      } else if (entry.type === '.mp3' || entry.type === 'mp3 ') {
        info.codec = 'mp3';
      }
      // 표본 크기
      var stsz = child(moov, stbl, 'stsz'), stz2 = child(moov, stbl, 'stz2');
      var n = 0, sizes;
      if (stsz) {
        var fixed = u32(moov, stsz.start + 4);
        n = u32(moov, stsz.start + 8);
        if (!fixed && stsz.start + 12 + 4 * n > stsz.end) throw new AudioError('mp4-table');
        sizes = new Uint32Array(n);
        if (fixed) sizes.fill(fixed);
        else for (var i = 0; i < n; i++) sizes[i] = u32(moov, stsz.start + 12 + 4 * i);
      } else if (stz2) {
        var fs = moov[stz2.start + 7];
        n = u32(moov, stz2.start + 8);
        sizes = new Uint32Array(n);
        for (var j = 0; j < n; j++) {
          if (fs === 16) sizes[j] = u16(moov, stz2.start + 12 + 2 * j);
          else if (fs === 8) sizes[j] = moov[stz2.start + 12 + j];
          else { var bb = moov[stz2.start + 12 + (j >> 1)]; sizes[j] = (j & 1) ? (bb & 15) : (bb >> 4); }
        }
      } else continue;
      if (!n) throw new AudioError('mp4-fragmented');
      // 덩어리 위치
      var stco = child(moov, stbl, 'stco'), co64 = child(moov, stbl, 'co64');
      var cbox = stco || co64;
      if (!cbox) continue;
      var nc = u32(moov, cbox.start + 4), chunkOff = new Float64Array(nc);
      for (var c = 0; c < nc; c++) chunkOff[c] = stco ? u32(moov, cbox.start + 8 + 4 * c) : u64(moov, cbox.start + 8 + 8 * c);
      // 덩어리마다 표본 수
      var stsc = child(moov, stbl, 'stsc');
      if (!stsc) continue;
      var ns = u32(moov, stsc.start + 4), runs = [];
      for (var k = 0; k < ns; k++) runs.push({ first: u32(moov, stsc.start + 8 + 12 * k), spc: u32(moov, stsc.start + 12 + 12 * k) });
      var offsets = new Float64Array(n), si = 0;
      for (var ri = 0; ri < runs.length && si < n; ri++) {
        var nextFirst = ri + 1 < runs.length ? runs[ri + 1].first : nc + 1;
        for (var ch = runs[ri].first; ch < nextFirst && ch <= nc && si < n; ch++) {
          var off = chunkOff[ch - 1];
          for (var q = 0; q < runs[ri].spc && si < n; q++) { offsets[si] = off; off += sizes[si]; si++; }
        }
      }
      if (si < n) n = si;
      // 표본 길이(시간)
      var stts = child(moov, stbl, 'stts'), deltas = [];
      if (stts) {
        var nt = u32(moov, stts.start + 4);
        for (var tI = 0; tI < nt; tI++) deltas.push([u32(moov, stts.start + 8 + 8 * tI), u32(moov, stts.start + 12 + 8 * tI)]);
      }
      if (!deltas.length) deltas.push([n, 1024]);
      info.n = n; info.sizes = sizes; info.offsets = offsets; info.deltas = deltas;
      info.seconds = duration / (timescale || 1);
      return info;
    }
    throw new AudioError('mp4-noaudio');
  }

  async function* mp4Packets(file, t, signal) {
    var r = new Reader(file);
    var run = 0, left = t.deltas[0][0] || 1, ts = 0;
    for (var i = 0; i < t.n; i++) {
      if ((i & 1023) === 0) checkAbort(signal);
      var data = await r.read(t.offsets[i], t.sizes[i]);
      yield { data: data, ts: Math.round(ts * 1e6 / t.timescale), frac: i / t.n };
      ts += t.deltas[run][1];
      if (--left <= 0 && run + 1 < t.deltas.length) { run++; left = t.deltas[run][0]; }
    }
  }

  /* ---------- MP3 ---------- */

  var MP3_BR1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
  var MP3_BR2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  var MP3_SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

  function mp3Header(b, p) {
    if (p + 4 > b.length || b[p] !== 0xFF || (b[p + 1] & 0xE0) !== 0xE0) return null;
    var ver = (b[p + 1] >> 3) & 3, layer = (b[p + 1] >> 1) & 3;
    if (ver === 1 || layer !== 1) return null;
    var bri = (b[p + 2] >> 4) & 15, sri = (b[p + 2] >> 2) & 3;
    if (bri === 0 || bri === 15 || sri === 3) return null;
    var br = (ver === 3 ? MP3_BR1 : MP3_BR2)[bri] * 1000, sr = MP3_SR[ver][sri];
    var len = Math.floor((ver === 3 ? 144 : 72) * br / sr) + ((b[p + 2] >> 1) & 1);
    return { len: len, sr: sr, ch: ((b[p + 3] >> 6) & 3) === 3 ? 1 : 2, spf: ver === 3 ? 1152 : 576 };
  }

  function adtsHeader(b, p) {
    if (p + 7 > b.length || b[p] !== 0xFF || (b[p + 1] & 0xF6) !== 0xF0) return null;
    var hdr = (b[p + 1] & 1) ? 7 : 9;
    var profile = (b[p + 2] >> 6) & 3, sfi = (b[p + 2] >> 2) & 15;
    var chCfg = ((b[p + 2] & 1) << 2) | (b[p + 3] >> 6);
    var len = ((b[p + 3] & 3) << 11) | (b[p + 4] << 3) | (b[p + 5] >> 5);
    if (sfi > 12 || len <= hdr) return null;
    return { len: len, hdr: hdr, aot: profile + 1, sfi: sfi, ch: chCfg, sr: AAC_RATES[sfi] };
  }

  async function id3Skip(file) {
    var h = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (h.length === 10 && h[0] === 0x49 && h[1] === 0x44 && h[2] === 0x33) {
      var sz = ((h[6] & 0x7F) << 21) | ((h[7] & 0x7F) << 14) | ((h[8] & 0x7F) << 7) | (h[9] & 0x7F);
      return 10 + sz + ((h[5] & 0x10) ? 10 : 0);
    }
    return 0;
  }

  /** 틀(프레임)이 스스로 길이를 알려 주는 형식(mp3·ADTS)을 틀 단위로 잘라 넘긴다. */
  async function* framePackets(file, startPos, headerFn, signal) {
    var BLOCK = 1048576, MARGIN = 16;
    var pos = startPos, carry = new Uint8Array(0), synced = false;
    for (;;) {
      checkAbort(signal);
      var chunk = pos < file.size ? new Uint8Array(await file.slice(pos, Math.min(file.size, pos + BLOCK)).arrayBuffer()) : new Uint8Array(0);
      var bStart = pos - carry.length;   // b[0]의 파일 안 위치
      pos += chunk.length;
      var atEnd = pos >= file.size;
      var b = chunk;
      if (carry.length) { b = new Uint8Array(carry.length + chunk.length); b.set(carry); b.set(chunk, carry.length); }
      var p = 0;
      while (p < b.length) {
        if (!atEnd && p + MARGIN > b.length) break;          // 머리가 덩어리 경계에 걸칠 수 있다: 다음 덩어리와 붙여서
        var hd = headerFn(b, p);
        if (hd) {
          if (p + hd.len > b.length) { if (atEnd) p = b.length; break; }
          // 처음 맞추거나 놓쳤다가 다시 맞출 때는 바로 다음 틀도 이어지는지 확인한다(우연히 맞는 가짜 머리 거르기)
          if (!synced && p + hd.len + 4 <= b.length && !headerFn(b, p + hd.len)) hd = null;
        }
        if (!hd) { synced = false; p++; continue; }
        synced = true;
        yield { header: hd, data: b.subarray(p, p + hd.len), frac: (bStart + p) / file.size };
        p += hd.len;
      }
      carry = p < b.length ? b.slice(p) : new Uint8Array(0);
      if (atEnd) return;
    }
  }

  /* ---------- WebCodecs 해독 ---------- */

  function hasWebCodecs() { return typeof root.AudioDecoder === 'function' && typeof root.EncodedAudioChunk === 'function'; }

  function waitDequeue(codec) {
    return new Promise(function (res) {
      var done = false;
      var f = function () { if (!done) { done = true; res(); } };
      try { codec.addEventListener('dequeue', f, { once: true }); } catch (e) { /* 옛 브라우저 */ }
      setTimeout(f, 30);
    });
  }

  /** 해독된 소리 조각(AudioData)을 한 채널 Float32로 바꾸고 닫는다. */
  function toMono(ad) {
    var n = ad.numberOfFrames, ch = ad.numberOfChannels, sr = ad.sampleRate;
    var out = new Float32Array(n);
    try {
      if (ch === 1) ad.copyTo(out, { planeIndex: 0, format: 'f32-planar' });
      else {
        var tmp = new Float32Array(n);
        for (var c = 0; c < ch; c++) {
          ad.copyTo(c === 0 ? out : tmp, { planeIndex: c, format: 'f32-planar' });
          if (c) for (var i = 0; i < n; i++) out[i] += tmp[i];
        }
      }
    } catch (e) {
      // f32-planar 변환을 못 하는 브라우저: 원래 형식 그대로 받아 바꾼다
      var fmt = ad.format || '';
      var planar = /planar/.test(fmt), base = fmt.replace('-planar', '');
      var Arr = base === 's16' ? Int16Array : base === 's32' ? Int32Array : base === 'u8' ? Uint8Array : Float32Array;
      var scale = base === 's16' ? 1 / 32768 : base === 's32' ? 1 / 2147483648 : 1;
      out.fill(0);
      if (planar) {
        var pl = new Arr(n);
        for (var c2 = 0; c2 < ch; c2++) {
          ad.copyTo(pl, { planeIndex: c2 });
          for (var i2 = 0; i2 < n; i2++) out[i2] += base === 'u8' ? (pl[i2] - 128) / 128 : pl[i2] * scale;
        }
      } else {
        var il = new Arr(n * ch);
        ad.copyTo(il, { planeIndex: 0 });
        for (var i3 = 0; i3 < n; i3++) {
          var s = 0;
          for (var c3 = 0; c3 < ch; c3++) { var v = il[i3 * ch + c3]; s += base === 'u8' ? (v - 128) / 128 : v * scale; }
          out[i3] = s;
        }
      }
    }
    if (ch > 1) { var k = 1 / ch; for (var j = 0; j < n; j++) out[j] *= k; }
    ad.close();
    return { data: out, sr: sr };
  }

  /** 압축된 틀(packets)을 WebCodecs로 풀어 onAudio(한 채널 소리, 주파수)로 넘긴다. */
  async function runDecoder(cfg, packets, onAudio, onProgress, signal, state) {
    var outQ = [], decErr = null;
    var dec = new root.AudioDecoder({
      output: function (ad) { outQ.push(ad); },
      error: function (e) { decErr = e || new Error('decode'); }
    });
    dec.configure(cfg);
    var drain = async function () {
      while (outQ.length) {
        var m = toMono(outQ.shift());
        state.produced = true;
        await onAudio(m.data, m.sr);
      }
    };
    var lastUi = 0;
    try {
      for await (var pk of packets) {
        if (decErr) throw decErr;
        dec.decode(new root.EncodedAudioChunk({ type: 'key', timestamp: pk.ts || 0, data: pk.data }));
        if (dec.decodeQueueSize > 24) await waitDequeue(dec);
        if (outQ.length >= 6) await drain();
        var now = Date.now();
        if (now - lastUi > 150) { lastUi = now; onProgress(pk.frac); await yieldNow(); checkAbort(signal); }
      }
      if (decErr) throw decErr;
      await dec.flush();
      await drain();
      if (decErr) throw decErr;
    } finally {
      try { if (dec.state !== 'closed') dec.close(); } catch (e) { /* 무시 */ }
      while (outQ.length) { try { outQ.shift().close(); } catch (e) { /* 무시 */ } }
    }
  }

  async function configOk(cfg) {
    try { var s = await root.AudioDecoder.isConfigSupported(cfg); return !!(s && s.supported); } catch (e) { return false; }
  }

  async function decodeMp4(file, onAudio, onProgress, signal, state) {
    var t = await mp4Index(file);
    if (!t.codec) throw new AudioError('codec-unsupported', t.fourcc);
    var cfg = { codec: t.codec, sampleRate: Math.round(t.rate) || 44100, numberOfChannels: t.channels || 2 };
    if (t.description) cfg.description = t.description;
    if (!(await configOk(cfg))) throw new AudioError('codec-unsupported', t.codec);
    await runDecoder(cfg, mp4Packets(file, t, signal), onAudio, onProgress, signal, state);
  }

  /** 첫 틀이 소리 대신 길이 정보(Xing·Info·VBRI)를 담은 틀인지 */
  function isInfoFrame(d) {
    for (var i = 4; i + 4 <= Math.min(d.length, 64); i++) {
      var t = s4(d, i);
      if (t === 'Xing' || t === 'Info' || t === 'VBRI') return true;
    }
    return false;
  }

  async function decodeMp3(file, start, onAudio, onProgress, signal, state) {
    var it = framePackets(file, start, mp3Header, signal);
    var first = await it.next();
    if (!first.done && isInfoFrame(first.value.data)) first = await it.next();   // 소리가 없는 정보 틀은 건너뛴다
    if (first.done) throw new AudioError('mp3-frames');
    var hd = first.value.header;
    var cfg = { codec: 'mp3', sampleRate: hd.sr, numberOfChannels: hd.ch };
    if (!(await configOk(cfg))) throw new AudioError('codec-unsupported', 'mp3');
    var spf = hd.spf, sr = hd.sr;
    async function* gen() {
      var i = 0;
      yield { data: first.value.data, ts: 0, frac: first.value.frac };
      for (;;) {
        var r = await it.next();
        if (r.done) return;
        i++;
        yield { data: r.value.data, ts: Math.round(i * spf * 1e6 / sr), frac: r.value.frac };
      }
    }
    await runDecoder(cfg, gen(), onAudio, onProgress, signal, state);
  }

  async function decodeAdts(file, start, onAudio, onProgress, signal, state) {
    var it = framePackets(file, start, adtsHeader, signal);
    var first = await it.next();
    if (first.done) throw new AudioError('adts-frames');
    var hd = first.value.header;
    var asc = new Uint8Array([(hd.aot << 3) | (hd.sfi >> 1), ((hd.sfi & 1) << 7) | ((hd.ch & 15) << 3)]);
    var cfg = { codec: 'mp4a.40.' + hd.aot, sampleRate: hd.sr, numberOfChannels: hd.ch || 2, description: asc };
    if (!(await configOk(cfg))) throw new AudioError('codec-unsupported', 'aac');
    async function* gen() {
      var i = 0, cur = first.value;
      for (;;) {
        yield { data: cur.data.subarray(cur.header.hdr), ts: Math.round(i * 1024 * 1e6 / hd.sr), frac: cur.frac };
        i++;
        var r = await it.next();
        if (r.done) return;
        cur = r.value;
      }
    }
    await runDecoder(cfg, gen(), onAudio, onProgress, signal, state);
  }

  /* ---------- WAV ---------- */

  async function decodeWav(file, onAudio, onProgress, signal, state) {
    var r = new Reader(file);
    var p = 12, fmt = null, dataStart = -1, dataLen = 0;
    while (p + 8 <= file.size) {
      var c = await r.read(p, 8);
      var id = s4(c, 0), size = le32(c, 4);
      if (id === 'fmt ') {
        var f = await r.read(p + 8, Math.min(size, 40));
        fmt = { format: le16(f, 0), ch: le16(f, 2), sr: le32(f, 4), bits: le16(f, 14) };
        if (fmt.format === 0xFFFE && f.length >= 26) fmt.format = le16(f, 24);
      } else if (id === 'data') {
        dataStart = p + 8;
        dataLen = (size === 0 || size >= 0xFFFFFFF0 || dataStart + size > file.size) ? file.size - dataStart : size;
        break;
      }
      p += 8 + size + (size & 1);
    }
    if (!fmt || dataStart < 0) throw new AudioError('wav-header');
    var bps = fmt.bits >> 3, ch = fmt.ch, frame = bps * ch;
    var okFmt = (fmt.format === 1 && [1, 2, 3, 4].indexOf(bps) >= 0) || (fmt.format === 3 && (bps === 4 || bps === 8));
    if (!okFmt || !ch || !fmt.sr) throw new AudioError('wav-format', fmt.format + '/' + fmt.bits);
    var framesPerBlock = Math.max(1, Math.floor(Math.max(fmt.sr, 8000) * 2));
    var total = Math.floor(dataLen / frame), done = 0, lastUi = 0;
    while (done < total) {
      checkAbort(signal);
      var nfr = Math.min(framesPerBlock, total - done);
      var raw = new Uint8Array(await file.slice(dataStart + done * frame, dataStart + (done + nfr) * frame).arrayBuffer());
      var dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      var out = new Float32Array(nfr), inv = 1 / ch;
      for (var i = 0; i < nfr; i++) {
        var s = 0, o = i * frame;
        for (var k = 0; k < ch; k++, o += bps) {
          if (fmt.format === 3) s += bps === 4 ? dv.getFloat32(o, true) : dv.getFloat64(o, true);
          else if (bps === 2) s += dv.getInt16(o, true) / 32768;
          else if (bps === 1) s += (raw[o] - 128) / 128;
          else if (bps === 3) { var v = raw[o] | (raw[o + 1] << 8) | (raw[o + 2] << 16); if (v & 0x800000) v -= 0x1000000; s += v / 8388608; }
          else s += dv.getInt32(o, true) / 2147483648;
        }
        out[i] = s * inv;
      }
      done += nfr;
      state.produced = true;
      await onAudio(out, fmt.sr);
      var now = Date.now();
      if (now - lastUi > 150) { lastUi = now; onProgress(done / total); await yieldNow(); }
    }
  }

  /* ---------- 마지막 수단: Web Audio로 통째로 풀기 ---------- */

  async function decodeWhole(file, onAudio, onProgress, signal, state) {
    var OAC = root.OfflineAudioContext || root.webkitOfflineAudioContext;
    if (!OAC) throw new AudioError('no-decoder');
    var buf = await file.arrayBuffer();
    checkAbort(signal);
    var ctx = new OAC(1, 1, SR);   // 16 kHz로 바로 풀어 메모리를 아낀다
    var ab;
    try {
      ab = await new Promise(function (res, rej) {
        var pr = ctx.decodeAudioData(buf, res, rej);
        if (pr && pr.then) pr.then(res, rej);
      });
    } catch (e) { throw new AudioError('decode-failed', e && e.message); }
    buf = null;
    var n = ab.length, ch = ab.numberOfChannels, chans = [];
    for (var c = 0; c < ch; c++) chans.push(ab.getChannelData(c));
    var BLOCK = SR * 4;
    for (var off = 0; off < n; off += BLOCK) {
      checkAbort(signal);
      var m = Math.min(BLOCK, n - off), out = new Float32Array(m);
      for (var c2 = 0; c2 < ch; c2++) { var src = chans[c2]; for (var i = 0; i < m; i++) out[i] += src[off + i]; }
      if (ch > 1) for (var j = 0; j < m; j++) out[j] /= ch;
      state.produced = true;
      await onAudio(out, ab.sampleRate);
      onProgress((off + m) / n);
      if ((off / BLOCK) % 8 === 7) await yieldNow();
    }
  }

  /* ---------- 표본 주파수 바꾸기(다상 FIR, Kaiser 창) ---------- */

  function gcd(a, b) { while (b) { var t = a % b; a = b; b = t; } return a; }
  function besselI0(x) { var s = 1, t = 1, k = 1; for (;;) { t *= (x / (2 * k)) * (x / (2 * k)); s += t; if (t < 1e-12 * s) return s; k++; } }

  class Resampler {
    constructor(fin, fout) {
      fin = Math.round(fin); fout = Math.round(fout);
      this.fin = fin; this.fout = fout; this.total = 0;
      if (fin === fout) { this.pass = true; return; }
      var g = gcd(fin, fout), L = fout / g, M = fin / g;
      this.L = L; this.M = M;
      var down = fout < fin;
      // 16 kHz로 내릴 때: 7.4 kHz에서 −6 dB, 6.2 kHz까지 평탄, 8.6 kHz부터 50 dB 이상 감쇠
      var cutoff = down ? Math.min(0.4625 * fout, 0.5 * fout - 600) : 0.45 * fin;
      var trans = down ? Math.min(0.3 * fout, 2400) / fin : 0.1;
      var A = 50, beta = 0.1102 * (A - 8.7);
      var N = Math.ceil((A - 7.95) / (14.357 * trans));
      var W = Math.max(4, Math.ceil(N / 2)), taps = 2 * W;
      var fc = cutoff / fin, i0b = besselI0(beta);
      var table = new Float32Array(L * taps);
      for (var p = 0; p < L; p++) {
        var sum = 0, base = p * taps;
        for (var k = -W + 1; k <= W; k++) {
          var tau = p / L - k, u = tau / W, h = 0;
          if (Math.abs(u) < 1) {
            var x = 2 * fc * tau;
            var sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
            h = 2 * fc * sinc * besselI0(beta * Math.sqrt(1 - u * u)) / i0b;
          }
          table[base + k + W - 1] = h;
          sum += h;
        }
        for (var q = 0; q < taps; q++) table[base + q] /= sum;   // 직류 이득 1
      }
      this.W = W; this.taps = taps; this.table = table;
      this.buf = new Float32Array(Math.max(65536, taps * 4));
      this.len = W - 1;          // 앞쪽은 0으로 채운 것으로 본다
      this.bufStart = -(W - 1);  // buf[0]의 전체 위치
      this.m = 0;                // 다음에 만들 출력 표본 번호
    }
    _append(x) {
      if (this.len + x.length > this.buf.length) {
        var nb = new Float32Array(Math.max(this.buf.length * 2, this.len + x.length));
        nb.set(this.buf.subarray(0, this.len));
        this.buf = nb;
      }
      this.buf.set(x, this.len);
      this.len += x.length;
    }
    process(x) {
      this.total += x.length;
      if (this.pass) return x;
      this._append(x);
      var L = this.L, M = this.M, W = this.W, taps = this.taps, tb = this.table, buf = this.buf;
      var s0 = this.bufStart, endIdx = s0 + this.len;
      var out = new Float32Array(Math.ceil(this.len * L / M) + 2), o = 0, m = this.m;
      for (;;) {
        var t = m * M, base = Math.floor(t / L), p = t - base * L;
        if (base + W >= endIdx) break;
        var acc = 0, off = p * taps, j = base - W + 1 - s0;
        for (var k = 0; k < taps; k++) acc += buf[j + k] * tb[off + k];
        out[o++] = acc;
        m++;
      }
      this.m = m;
      var keepFrom = Math.floor(m * M / L) - W + 1, drop = keepFrom - s0;
      if (drop > 0) {
        if (drop >= this.len) { this.len = 0; }
        else { buf.copyWithin(0, drop, this.len); this.len -= drop; }
        this.bufStart = keepFrom;
      }
      return out.subarray(0, o);
    }
    /** 남은 소리를 마저 낸다(끝에 0을 덧대서). */
    flush() {
      if (this.pass) return new Float32Array(0);
      var want = Math.ceil(this.total * this.L / this.M) - this.m;
      if (want <= 0) return new Float32Array(0);
      var inputs = this.total;
      var tail = this.process(new Float32Array(this.W + 1));
      this.total = inputs;
      return tail.subarray(0, Math.min(tail.length, want));
    }
  }

  /** 낮은 웅웅거림(바람·손잡이 소리·직류)을 걸러 내는 2차 고역 통과 필터 */
  class HighPass {
    constructor(f0, fs) {
      var w0 = 2 * Math.PI * f0 / fs, c = Math.cos(w0), a = Math.sin(w0) / (2 * Math.SQRT1_2), a0 = 1 + a;
      this.b0 = (1 + c) / 2 / a0; this.b1 = -(1 + c) / a0; this.b2 = this.b0;
      this.a1 = -2 * c / a0; this.a2 = (1 - a) / a0; this.z1 = 0; this.z2 = 0;
    }
    process(x) {
      var z1 = this.z1, z2 = this.z2, b0 = this.b0, b1 = this.b1, b2 = this.b2, a1 = this.a1, a2 = this.a2;
      for (var i = 0; i < x.length; i++) {
        var xi = x[i], y = b0 * xi + z1;
        z1 = b1 * xi - a1 * y + z2;
        z2 = b2 * xi - a2 * y;
        x[i] = y;
      }
      this.z1 = z1; this.z2 = z2;
      return x;
    }
  }

  /* ---------- 파일 → 16 kHz 한 채널 ---------- */

  /**
   * 녹음 파일을 풀어 16 kHz 한 채널 소리를 조금씩 onBlock(Float32Array)으로 넘긴다.
   * onProgress(0~1). 반환값: { method, seconds }
   */
  async function decodeFile(file, onBlock, onProgress, signal) {
    var kind = await sniff(file);
    var rs = null, rsRate = 0;
    var hp = new HighPass(70, SR);
    var produced16 = 0;
    async function emit(x) {
      if (!x.length) return;
      hp.process(x);
      produced16 += x.length;
      await onBlock(x);
    }
    async function onAudio(data, sr) {
      if (!rs || rsRate !== sr) {
        if (rs) await emit(rs.flush());
        rs = new Resampler(sr, SR);
        rsRate = sr;
      }
      // 같은 배열을 다시 쓰는 경로(통과)에서도 원본을 건드리지 않게 복사본을 넘긴다
      var out = rs.process(data);
      await emit(out === data ? data.slice() : out);
    }
    var progress = function (f) { if (onProgress) onProgress(Math.max(0, Math.min(1, f || 0))); };
    var state = { produced: false };
    var method = '';
    var tries = [];
    var wc = hasWebCodecs();
    if (kind === 'wav') tries.push(['wav', function () { return decodeWav(file, onAudio, progress, signal, state); }]);
    if (wc && kind === 'mp4') tries.push(['webcodecs-mp4', function () { return decodeMp4(file, onAudio, progress, signal, state); }]);
    if (wc && (kind === 'mp3' || kind === 'id3' || kind === 'adts')) {
      tries.push(['webcodecs-frames', async function () {
        var start = await id3Skip(file);
        var h = new Uint8Array(await file.slice(start, start + 4096).arrayBuffer());
        var q = 0;
        while (q + 7 < h.length && !(h[q] === 0xFF && (h[q + 1] & 0xE0) === 0xE0)) q++;
        if (adtsHeader(h, q)) return decodeAdts(file, start + q, onAudio, progress, signal, state);
        return decodeMp3(file, start, onAudio, progress, signal, state);
      }]);
    }
    tries.push(['webaudio', function () { return decodeWhole(file, onAudio, progress, signal, state); }]);
    var lastErr = null;
    for (var i = 0; i < tries.length; i++) {
      try {
        await tries[i][1]();
        method = tries[i][0];
        lastErr = null;
        break;
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        lastErr = e;
        // 이미 소리를 내보낸 뒤에 실패했으면 다른 방법으로 처음부터 다시 할 수 없다
        if (state.produced) throw new AudioError('decode-partial', (e && e.message) || String(e));
      }
    }
    if (lastErr) {
      if (lastErr instanceof AudioError) throw lastErr;
      throw new AudioError('decode-failed', (lastErr && lastErr.message) || String(lastErr));
    }
    if (rs) await emit(rs.flush());
    progress(1);
    return { method: method, kind: kind, seconds: produced16 / SR };
  }

  /* ---------- 구간 나누기 ---------- */

  var FRAME = 320;   // 20 ms

  /**
   * [from, to) 사이에서 자를 곳을 고른다. 말과 말 사이의 쉼은 ‘조용한 상태가 길게 이어지는 곳’이므로,
   * 배경 소음 수준(하위 10%)의 4배 아래로 이어지는 가장 긴 토막의 가운데를 고른다(같으면 뒤쪽).
   * 그런 토막이 0.1초도 없으면(쉼 없이 이어지는 말) 0.3초 동안 가장 조용한 곳의 가운데를 고른다.
   */
  function findQuiet(x, from, to) {
    var Wn = 15;
    from = Math.max(0, Math.floor(from));
    var nf = Math.floor((to - from) / FRAME);
    if (nf < Wn) return to;
    var e = new Float64Array(nf);
    for (var f = 0; f < nf; f++) {
      var s = 0, o = from + f * FRAME;
      for (var k = 0; k < FRAME; k++) { var v = x[o + k]; s += v * v; }
      e[f] = s;
    }
    var sorted = Float64Array.from(e).sort();
    var thr = Math.max(sorted[Math.floor(0.1 * (nf - 1))] * 4, 1e-9 * FRAME);
    var runS = -1, bestS = -1, bestLen = 0;
    for (var q = 0; q <= nf; q++) {
      if (q < nf && e[q] <= thr) { if (runS < 0) runS = q; }
      else if (runS >= 0) { if (q - runS >= bestLen) { bestLen = q - runS; bestS = runS; } runS = -1; }
    }
    if (bestLen >= 5) return from + Math.round((bestS + bestLen / 2) * FRAME);
    var win = 0;
    for (var a = 0; a < Wn; a++) win += e[a];
    var best = win, bestF = 0;
    for (var g = Wn; g < nf; g++) {
      win += e[g] - e[g - Wn];
      if (win <= best) { best = win; bestF = g - Wn + 1; }
    }
    return from + Math.round((bestF + Wn / 2) * FRAME);
  }

  /** 소리를 받아 목표 길이(초)쯤에서, 말이 끊긴 조용한 곳을 골라 구간으로 잘라 넘긴다. */
  class Chunker {
    constructor(targetSec, onChunk) {
      this.target = Math.max(SR * 20, Math.round(targetSec * SR));
      this.search = Math.min(SR * 60, Math.round(this.target * 0.25));
      this.buf = new Float32Array(this.target + SR);
      this.len = 0; this.pos = 0; this.onChunk = onChunk;
    }
    async push(x) {
      var i = 0;
      while (i < x.length) {
        var n = Math.min(x.length - i, this.target - this.len);
        this.buf.set(x.subarray(i, i + n), this.len);
        this.len += n; i += n;
        if (this.len >= this.target) await this._cut();
      }
    }
    async _cut() {
      var cut = findQuiet(this.buf, this.len - this.search, this.len);
      if (cut <= 0 || cut > this.len) cut = this.len;
      var chunk = this.buf.slice(0, cut), start = this.pos;
      this.buf.copyWithin(0, cut, this.len);
      this.len -= cut; this.pos += cut;
      await this.onChunk(chunk, start, false);
    }
    async finish() {
      if (this.len > 0) {
        var chunk = this.buf.slice(0, this.len), start = this.pos;
        this.pos += this.len; this.len = 0;
        await this.onChunk(chunk, start, true);
      }
    }
  }

  /* ---------- 소리 크기 ---------- */

  /** 20 ms 틀의 크기(RMS) 분포: speech=상위 5%, noise=하위 10%, peak=최댓값 */
  function levelStats(x) {
    var nf = Math.floor(x.length / FRAME);
    if (!nf) return { speech: 0, noise: 0, peak: 0, seconds: x.length / SR };
    var r = new Float32Array(nf), peak = 0;
    for (var f = 0; f < nf; f++) {
      var s = 0, o = f * FRAME;
      for (var k = 0; k < FRAME; k++) { var v = x[o + k]; s += v * v; var a = v < 0 ? -v : v; if (a > peak) peak = a; }
      r[f] = Math.sqrt(s / FRAME);
    }
    var sorted = Float32Array.from(r).sort();
    var q = function (p) { return sorted[Math.min(nf - 1, Math.floor(p * (nf - 1)))]; };
    return { speech: q(0.95), noise: q(0.10), peak: peak, seconds: x.length / SR };
  }

  /** 말소리가 없어 보이는 구간(아주 작고 크기 변화도 없음). 보내면 엉뚱한 말이 만들어질 수 있어 건너뛴다. */
  function isSilent(st) {
    if (st.seconds < 0.3) return true;
    return st.speech < 0.0056 && st.speech < Math.max(st.noise, 1e-6) * 2.5;
  }

  /** 작은 소리를 키운다(최대 6배, 말과 잡음의 차이가 작으면 2배까지). 큰 소리는 부드럽게 눌러 찢어지지 않게 한다. */
  function normalize(x, st) {
    if (!st || st.speech <= 1e-5) return 1;
    var cap = st.speech > st.noise * 3 ? 6 : 2;
    var g = Math.max(1, Math.min(0.1 / st.speech, cap));
    if (g <= 1.05) return 1;
    for (var i = 0; i < x.length; i++) {
      var v = x[i] * g, a = v < 0 ? -v : v;
      if (a > 0.8) v = (v < 0 ? -1 : 1) * (0.8 + 0.2 * Math.tanh((a - 0.8) / 0.2));
      x[i] = v;
    }
    return g;
  }

  /* ---------- 담기: WAV ---------- */

  function encodeWav16(pcm) {
    var n = pcm.length, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    var w = function (o, s) { for (var i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); w(8, 'WAVE');
    w(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, SR, true); dv.setUint32(28, SR * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    w(36, 'data'); dv.setUint32(40, n * 2, true);
    var o = 44;
    for (var i = 0; i < n; i++, o += 2) {
      var v = Math.max(-1, Math.min(1, pcm[i]));
      dv.setInt16(o, v < 0 ? Math.round(v * 32768) : Math.round(v * 32767), true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  /* ---------- 담기: Ogg Opus ---------- */

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var i = 0; i < 256; i++) {
      var r = i << 24;
      for (var j = 0; j < 8; j++) r = (r & 0x80000000) ? ((r << 1) ^ 0x04C11DB7) : (r << 1);
      t[i] = r >>> 0;
    }
    return t;
  })();
  function oggCrc(b) {
    var c = 0;
    for (var i = 0; i < b.length; i++) c = ((c << 8) ^ CRC_TABLE[((c >>> 24) ^ b[i]) & 0xFF]) >>> 0;
    return c >>> 0;
  }
  function oggPage(packets, granule, serial, seq, flags) {
    var segs = [], body = 0;
    for (var i = 0; i < packets.length; i++) {
      var n = packets[i].length;
      body += n;
      while (n >= 255) { segs.push(255); n -= 255; }
      segs.push(n);
    }
    var page = new Uint8Array(27 + segs.length + body), dv = new DataView(page.buffer);
    page.set([79, 103, 103, 83], 0);
    page[4] = 0; page[5] = flags;
    dv.setUint32(6, granule % 4294967296, true);
    dv.setUint32(10, Math.floor(granule / 4294967296), true);
    dv.setUint32(14, serial, true);
    dv.setUint32(18, seq, true);
    page[26] = segs.length;
    page.set(segs, 27);
    var o = 27 + segs.length;
    for (var j = 0; j < packets.length; j++) { page.set(packets[j], o); o += packets[j].length; }
    dv.setUint32(22, oggCrc(page), true);
    return page;
  }
  function opusHead(preSkip, inputRate) {
    var h = new Uint8Array(19), dv = new DataView(h.buffer);
    h.set([79, 112, 117, 115, 72, 101, 97, 100], 0);
    h[8] = 1; h[9] = 1;
    dv.setUint16(10, preSkip, true);
    dv.setUint32(12, inputRate, true);
    dv.setInt16(16, 0, true);
    h[18] = 0;
    return h;
  }
  function opusTags() {
    var vendor = 'voice-txt', b = new Uint8Array(8 + 4 + vendor.length + 4), dv = new DataView(b.buffer);
    b.set([79, 112, 117, 115, 84, 97, 103, 115], 0);
    dv.setUint32(8, vendor.length, true);
    for (var i = 0; i < vendor.length; i++) b[12 + i] = vendor.charCodeAt(i);
    dv.setUint32(12 + vendor.length, 0, true);
    return b;
  }
  /** Opus 패킷들을 Ogg 파일로 묶는다(RFC 7845). */
  function muxOggOpus(packets, head, totalSamples16k) {
    var serial = (Math.random() * 4294967295) >>> 0, seq = 0, pages = [];
    var preSkip = le16(head, 10);
    pages.push(oggPage([head], 0, serial, seq++, 0x02));
    pages.push(oggPage([opusTags()], 0, serial, seq++, 0));
    var granule = 0, cur = [], segCount = 0;
    var endGranule = preSkip + Math.round(totalSamples16k * 3);
    for (var i = 0; i < packets.length; i++) {
      var pk = packets[i], segs = Math.floor(pk.data.length / 255) + 1;
      if (cur.length && (segCount + segs > 255 || cur.length >= 50)) {
        pages.push(oggPage(cur, granule, serial, seq++, 0));
        cur = []; segCount = 0;
      }
      cur.push(pk.data); segCount += segs;
      granule += pk.samples48;
    }
    var lastG = Math.max(Math.min(granule, endGranule), 0);
    pages.push(oggPage(cur, lastG, serial, seq++, 0x04));
    return new Blob(pages, { type: 'audio/ogg' });
  }

  var OPUS_CFGS = [
    { codec: 'opus', sampleRate: SR, numberOfChannels: 1, bitrate: 32000, opus: { complexity: 10, frameDuration: 20000, signal: 'voice', application: 'audio' } },
    { codec: 'opus', sampleRate: SR, numberOfChannels: 1, bitrate: 32000, opus: { frameDuration: 20000 } },
    { codec: 'opus', sampleRate: SR, numberOfChannels: 1, bitrate: 32000 },
    { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 32000 }
  ];
  var opusCfgP = null;
  /** 이 브라우저에서 쓸 수 있는 Opus 설정(없으면 null) */
  function opusConfig() {
    if (!opusCfgP) {
      opusCfgP = (async function () {
        if (typeof root.AudioEncoder !== 'function' || typeof root.AudioData !== 'function') return null;
        for (var i = 0; i < OPUS_CFGS.length; i++) {
          try {
            var s = await root.AudioEncoder.isConfigSupported(OPUS_CFGS[i]);
            if (s && s.supported) return OPUS_CFGS[i];
          } catch (e) { /* 다음 설정 */ }
        }
        return null;
      })();
    }
    return opusCfgP;
  }

  function upsample3(pcm) {
    // 16 kHz → 48 kHz(Opus 설정이 48 kHz만 될 때만 쓴다): 선형 보간
    var n = pcm.length, out = new Float32Array(n * 3);
    for (var i = 0; i < n; i++) {
      var a = pcm[i], b = i + 1 < n ? pcm[i + 1] : a;
      out[3 * i] = a; out[3 * i + 1] = a + (b - a) / 3; out[3 * i + 2] = a + 2 * (b - a) / 3;
    }
    return out;
  }

  /** 16 kHz 한 채널 소리를 Ogg Opus(32 kbps)로 압축한다. 1시간에 약 14 MB. */
  async function encodeOggOpus(pcm, signal) {
    var cfg = await opusConfig();
    if (!cfg) throw new AudioError('opus-unsupported');
    var rate = cfg.sampleRate, src = rate === SR ? pcm : upsample3(pcm);
    var packets = [], head = null, encErr = null;
    var enc = new root.AudioEncoder({
      output: function (chunk, meta) {
        var d = new Uint8Array(chunk.byteLength);
        chunk.copyTo(d);
        var dur = chunk.duration || 20000;
        packets.push({ data: d, samples48: Math.round(dur * 48000 / 1e6) });
        if (!head && meta && meta.decoderConfig && meta.decoderConfig.description) {
          var desc = meta.decoderConfig.description;
          var u = desc instanceof ArrayBuffer ? new Uint8Array(desc) : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
          if (u.length >= 19 && s4(u, 0) === 'Opus' && s4(u, 4) === 'Head') head = u.slice(0, 19);
        }
      },
      error: function (e) { encErr = e || new Error('encode'); }
    });
    try {
      enc.configure(cfg);
      var BLOCK = rate;   // 1초씩
      for (var off = 0; off < src.length; off += BLOCK) {
        checkAbort(signal);
        if (encErr) throw encErr;
        var n = Math.min(BLOCK, src.length - off);
        var ad = new root.AudioData({
          format: 'f32-planar', sampleRate: rate, numberOfFrames: n, numberOfChannels: 1,
          timestamp: Math.round(off * 1e6 / rate), data: src.subarray(off, off + n)
        });
        enc.encode(ad);
        ad.close();
        if (enc.encodeQueueSize > 16) await waitDequeue(enc);
      }
      await enc.flush();
      if (encErr) throw encErr;
    } finally {
      try { if (enc.state !== 'closed') enc.close(); } catch (e) { /* 무시 */ }
    }
    if (!packets.length) throw new AudioError('opus-empty');
    if (!head) head = opusHead(312, rate);
    else head[9] = 1;
    return muxOggOpus(packets, head, pcm.length);
  }

  root.VTAudio = {
    SR: SR, AudioError: AudioError, sniff: sniff, decodeFile: decodeFile, Chunker: Chunker,
    levelStats: levelStats, isSilent: isSilent, normalize: normalize,
    encodeWav16: encodeWav16, encodeOggOpus: encodeOggOpus, opusConfig: opusConfig,
    hasWebCodecs: hasWebCodecs,
    // 시험용
    _: { Resampler: Resampler, HighPass: HighPass, mp4Index: mp4Index, mp3Header: mp3Header, adtsHeader: adtsHeader, framePackets: framePackets, findQuiet: findQuiet, oggCrc: oggCrc, muxOggOpus: muxOggOpus, opusHead: opusHead, ascInfo: ascInfo }
  };
})(typeof self !== 'undefined' ? self : this);
