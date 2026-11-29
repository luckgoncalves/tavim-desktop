(() => {
  // src/engine/wav.js
  function decodeWav(arrayBuffer) {
    const dv = new DataView(arrayBuffer);
    if (dv.getUint32(0, false) !== 1380533830) throw new Error("n\xE3o \xE9 WAV (RIFF)");
    if (dv.getUint32(8, false) !== 1463899717) throw new Error("n\xE3o \xE9 WAV (WAVE)");
    let off = 12;
    let fmt = null;
    let dataOff = -1, dataLen = 0;
    while (off + 8 <= dv.byteLength) {
      const id = dv.getUint32(off, false);
      const size = dv.getUint32(off + 4, true);
      const body = off + 8;
      if (id === 1718449184) {
        fmt = {
          format: dv.getUint16(body, true),
          // 1 = PCM int, 3 = IEEE float
          channels: dv.getUint16(body + 2, true),
          sampleRate: dv.getUint32(body + 4, true),
          bits: dv.getUint16(body + 14, true)
        };
      } else if (id === 1684108385) {
        dataOff = body;
        dataLen = size;
      }
      off = body + size + (size & 1);
      if (fmt && dataOff >= 0) break;
    }
    if (!fmt || dataOff < 0) throw new Error("WAV sem fmt/data");
    const { channels, bits, format, sampleRate } = fmt;
    const bytesPerSample = bits >> 3;
    const frameBytes = bytesPerSample * channels;
    const frames = Math.floor(dataLen / frameBytes);
    const chans = Array.from({ length: channels }, () => new Float32Array(frames));
    const readSample = (p) => {
      if (format === 3 && bits === 32) return dv.getFloat32(p, true);
      if (bits === 16) return dv.getInt16(p, true) / 32768;
      if (bits === 32) return dv.getInt32(p, true) / 2147483648;
      if (bits === 24) {
        const b0 = dv.getUint8(p), b1 = dv.getUint8(p + 1), b2 = dv.getUint8(p + 2);
        let v = b0 | b1 << 8 | b2 << 16;
        if (v & 8388608) v |= ~16777215;
        return v / 8388608;
      }
      if (bits === 8) return (dv.getUint8(p) - 128) / 128;
      throw new Error(`WAV ${bits}-bit n\xE3o suportado`);
    };
    for (let f = 0; f < frames; f++) {
      const base = dataOff + f * frameBytes;
      for (let c = 0; c < channels; c++) chans[c][f] = readSample(base + c * bytesPerSample);
    }
    const left = chans[0];
    const right = channels > 1 ? chans[1] : chans[0];
    return { left, right, sampleRate, channels };
  }
  function encodeWav(channels, sampleRate = 44100) {
    const nch = channels.length;
    const frames = channels[0].length;
    const bytes = 44 + frames * nch * 2;
    const buf = new ArrayBuffer(bytes);
    const dv = new DataView(buf);
    const wstr = (o, s) => {
      for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i));
    };
    wstr(0, "RIFF");
    dv.setUint32(4, bytes - 8, true);
    wstr(8, "WAVE");
    wstr(12, "fmt ");
    dv.setUint32(16, 16, true);
    dv.setUint16(20, 1, true);
    dv.setUint16(22, nch, true);
    dv.setUint32(24, sampleRate, true);
    dv.setUint32(28, sampleRate * nch * 2, true);
    dv.setUint16(32, nch * 2, true);
    dv.setUint16(34, 16, true);
    wstr(36, "data");
    dv.setUint32(40, frames * nch * 2, true);
    let p = 44;
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < nch; c++) {
        let v = channels[c][i];
        v = v < -1 ? -1 : v > 1 ? 1 : v;
        dv.setInt16(p, v < 0 ? v * 32768 : v * 32767, true);
        p += 2;
      }
    }
    return buf;
  }

  // src/engine/analyzer.js
  var CONFIG = {
    analysisRate: 8e3,
    minFreq: 28,
    // abaixo do B0 (30,87 Hz) pra tolerar afinação baixa
    maxFreq: 450,
    // ~G4, casa 24 da corda G
    frameSize: 1024,
    // 128 ms a 8 kHz (≥ 3 ciclos do B0)
    hop: 128,
    // 16 ms
    yinThreshold: 0.15,
    maxAperiodicity: 0.3,
    // frames mais "ruidosos" que isso são descartados
    silenceRatio: 0.06,
    // RMS abaixo de 6% do pico = silêncio
    minNoteMs: 70,
    onsetRatio: 1.6,
    // salto de energia que conta como nova palhetada
    medianWindow: 5
  };
  var NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  var midiToName = (m) => `${NAMES[(m % 12 + 12) % 12]}${Math.floor(m / 12) - 1}`;
  async function transcribe(samples, sampleRate, cfg = CONFIG) {
    const { x, rate } = preprocess(samples, sampleRate);
    const notes = transcribeSignal(x, { ...cfg, analysisRate: rate });
    return { notes, engine: "local-yin", durationSec: samples.length / sampleRate };
  }
  function biquad(x, sr, type, freq, q = 0.707) {
    const w0 = 2 * Math.PI * freq / sr;
    const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    const b = type === "lowpass" ? [(1 - cos) / 2, 1 - cos, (1 - cos) / 2] : [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2];
    const b0 = b[0] / a0, b1 = b[1] / a0, b2 = b[2] / a0, a1 = -2 * cos / a0, a2 = (1 - alpha) / a0;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x[i];
      y2 = y1;
      y1 = v;
      y[i] = v;
    }
    return y;
  }
  function preprocess(samples, sr, { low = 25, high = 500, targetRate = 8e3 } = {}) {
    let y = biquad(samples, sr, "highpass", low);
    y = biquad(y, sr, "lowpass", high);
    y = biquad(y, sr, "lowpass", high);
    const factor = Math.max(1, Math.round(sr / targetRate));
    const out = new Float32Array(Math.floor(y.length / factor));
    for (let i = 0; i < out.length; i++) out[i] = y[i * factor];
    return { x: out, rate: sr / factor };
  }
  function transcribeSignal(x, cfg = CONFIG) {
    const analysis = analyzeFrames(x, cfg);
    return segment(analysis, cfg);
  }
  function analyzeFrames(x, cfg) {
    const { frameSize: N, hop, analysisRate: sr } = cfg;
    const tauMin = Math.floor(sr / cfg.maxFreq);
    const tauMax = Math.ceil(sr / cfg.minFreq);
    const W = N - tauMax;
    const d = new Float32Array(tauMax + 1);
    const frames = [];
    let peak = 0;
    for (let start = 0; start + N <= x.length; start += hop) {
      let e = 0;
      for (let i = 0; i < N; i++) e += x[start + i] * x[start + i];
      const rms2 = Math.sqrt(e / N);
      for (let tau2 = 1; tau2 <= tauMax; tau2++) {
        let s = 0;
        for (let i = 0; i < W; i++) {
          const v = x[start + i] - x[start + i + tau2];
          s += v * v;
        }
        d[tau2] = s;
      }
      d[0] = 1;
      let run = 0;
      for (let tau2 = 1; tau2 <= tauMax; tau2++) {
        run += d[tau2];
        d[tau2] = run > 0 ? d[tau2] * tau2 / run : 1;
      }
      let tau = -1;
      for (let t = tauMin; t <= tauMax; t++) {
        if (d[t] < cfg.yinThreshold) {
          while (t + 1 <= tauMax && d[t + 1] < d[t]) t++;
          tau = t;
          break;
        }
      }
      if (tau === -1) {
        tau = tauMin;
        for (let t = tauMin; t <= tauMax; t++) if (d[t] < d[tau]) tau = t;
      }
      const ap = d[tau];
      let refined = tau;
      if (tau > 1 && tau < tauMax) {
        const a = d[tau - 1], b = d[tau], c = d[tau + 1];
        const den = a + c - 2 * b;
        if (den !== 0) refined = tau + (a - c) / (2 * den);
      }
      frames.push({ time: start / sr, rms: rms2, freq: sr / refined, ap });
      if (rms2 > peak) peak = rms2;
    }
    return { frames, peak };
  }
  function median(arr) {
    const s = [...arr].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }
  function segment({ frames, peak }, cfg) {
    const hopSec = cfg.hop / cfg.analysisRate;
    const gate = peak * cfg.silenceRatio;
    const raw = frames.map(
      (f) => f.rms >= gate && f.ap <= cfg.maxAperiodicity && f.freq >= cfg.minFreq && f.freq <= cfg.maxFreq ? 69 + 12 * Math.log2(f.freq / 440) : null
    );
    const half = cfg.medianWindow >> 1;
    const pitch = raw.map((v, i) => {
      if (v === null) return null;
      const win = [];
      for (let j = Math.max(0, i - half); j <= Math.min(raw.length - 1, i + half); j++) {
        if (raw[j] !== null) win.push(raw[j]);
      }
      return median(win);
    });
    const onset = frames.map(
      (f, i) => i >= 3 && f.rms > gate && f.rms > cfg.onsetRatio * Math.max(frames[i - 3].rms, gate * 0.5)
    );
    const segs = [];
    let cur = null;
    const close = () => {
      if (cur) segs.push(cur);
      cur = null;
    };
    for (let i = 0; i < frames.length; i++) {
      const p = pitch[i];
      if (p === null) {
        close();
        continue;
      }
      const r = Math.round(p);
      const attack = onset[i] && !onset[i - 1];
      if (!cur || r !== cur.pitch || attack) {
        close();
        cur = { first: i, last: i, pitch: r, vals: [p], attack };
      } else {
        cur.last = i;
        cur.vals.push(p);
      }
    }
    close();
    const merged = [];
    for (const s of segs) {
      const prev = merged[merged.length - 1];
      if (prev && prev.pitch === s.pitch && !s.attack && s.first - prev.last <= 3) {
        prev.last = s.last;
        prev.vals.push(...s.vals);
      } else {
        merged.push({ ...s, vals: [...s.vals] });
      }
    }
    const notes = [];
    for (const s of merged) {
      const duration = (s.last - s.first + 1) * hopSec;
      if (duration * 1e3 < cfg.minNoteMs) continue;
      const m = median(s.vals);
      const midi = Math.round(m);
      notes.push({
        midi,
        name: midiToName(midi),
        start: +frames[s.first].time.toFixed(3),
        duration: +duration.toFixed(3),
        cents: Math.round((m - midi) * 100)
      });
    }
    return notes;
  }

  // src/engine/beat.js
  var FFT_N = 1024;
  function hann(n) {
    const w = new Float32Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1));
    return w;
  }
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2;
          const tr = re[b] * cr - im[b] * ci;
          const ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = ncr;
        }
      }
    }
  }
  function normalizeEnv(env, fps) {
    const n = env.length;
    const half = Math.max(1, Math.round(0.25 * fps));
    const cum = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + env[i];
    const out = new Float32Array(n);
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - half), b = Math.min(n, i + half + 1);
      const v = env[i] - (cum[b] - cum[a]) / (b - a);
      out[i] = v > 0 ? v : 0;
      s2 += out[i] * out[i];
    }
    const sd = Math.sqrt(s2 / Math.max(1, n)) || 1;
    for (let i = 0; i < n; i++) out[i] /= sd;
    return out;
  }
  function onsetEnvelopes(x, sr) {
    const hop = Math.round(sr / 100);
    const fps = sr / hop;
    const n = FFT_N, half = n / 2;
    const win = hann(n);
    const nFrames = Math.max(0, Math.floor((x.length - n) / hop) + 1);
    const full = new Float32Array(nFrames);
    const low = new Float32Array(nFrames);
    const lowBin = Math.max(2, Math.round(150 * n / sr));
    const hiBin = Math.min(half, Math.round(8e3 * n / sr));
    let prev = new Float32Array(half), cur = new Float32Array(half);
    const re = new Float32Array(n), im = new Float32Array(n);
    for (let f = 0; f < nFrames; f++) {
      const off = f * hop;
      for (let i = 0; i < n; i++) {
        re[i] = x[off + i] * win[i];
        im[i] = 0;
      }
      fft(re, im);
      let sf = 0, sl = 0;
      for (let b = 1; b < hiBin; b++) {
        const m = Math.log1p(100 * Math.sqrt(re[b] * re[b] + im[b] * im[b]));
        cur[b] = m;
        const d = m - prev[b];
        if (d > 0) {
          sf += d;
          if (b <= lowBin) sl += d;
        }
      }
      if (f > 0) {
        full[f] = sf;
        low[f] = sl;
      }
      [prev, cur] = [cur, prev];
    }
    return { full: normalizeEnv(full, fps), low: normalizeEnv(low, fps), fps };
  }
  function smooth(env, sigma) {
    const r = Math.ceil(sigma * 3);
    const k = [];
    for (let i = -r; i <= r; i++) k.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
    const ks = k.reduce((a, b) => a + b, 0);
    const out = new Float32Array(env.length);
    for (let i = 0; i < env.length; i++) {
      let s = 0;
      for (let j = -r; j <= r; j++) {
        const idx = i + j;
        if (idx >= 0 && idx < env.length) s += env[idx] * k[j + r];
      }
      out[i] = s / ks;
    }
    return out;
  }
  var interp = (a, pos) => {
    const i = Math.floor(pos);
    if (i < 0 || i + 1 >= a.length) return 0;
    const f = pos - i;
    return a[i] * (1 - f) + a[i + 1] * f;
  };
  function gridScore(env, phase2, period) {
    let s = 0, c = 0;
    for (let p = phase2; p < env.length - 1; p += period) {
      s += interp(env, p);
      c++;
    }
    return c ? s / c : 0;
  }
  function bestPhase(env, period, step = 0.5) {
    let best = { score: -1, phase: 0 };
    for (let ph = 0; ph < period; ph += step) {
      const s = gridScore(env, ph, period);
      if (s > best.score) best = { score: s, phase: ph };
    }
    return best;
  }
  var tempoPrior = (bpm) => Math.exp(-0.5 * (Math.log2(bpm / 115) / 0.7) ** 2);
  function estimateTempo(env, fps, { minBpm = 60, maxBpm = 200 } = {}) {
    const n = env.length;
    const maxLag = Math.min(n - 2, Math.ceil(fps * 60 / minBpm * 2) + 2);
    const ac = new Float32Array(maxLag + 1);
    for (let L = 1; L <= maxLag; L++) {
      let s = 0;
      for (let i = 0; i + L < n; i++) s += env[i] * env[i + L];
      ac[L] = s / (n - L);
    }
    let coarse = { bpm: 120, score: -1 };
    for (let b = minBpm; b <= maxBpm; b += 0.5) {
      const lag = fps * 60 / b;
      const s = (interp(ac, lag) + 0.5 * interp(ac, 2 * lag)) * tempoPrior(b);
      if (s > coarse.score) coarse = { bpm: b, score: s };
    }
    const sm = smooth(env, 1.5);
    const refine = (center) => {
      let best2 = { bpm: center, score: -1, phase: 0 };
      for (let b = center - 1.5; b <= center + 1.5; b += 0.02) {
        const r = bestPhase(sm, fps * 60 / b, 1);
        if (r.score > best2.score) best2 = { bpm: b, ...r };
      }
      const c = best2.bpm;
      for (let b = c - 0.03; b <= c + 0.03; b += 5e-3) {
        const r = bestPhase(sm, fps * 60 / b, 0.25);
        if (r.score > best2.score) best2 = { bpm: b, ...r };
      }
      return best2;
    };
    let best = null;
    for (const c of [coarse.bpm / 2, coarse.bpm, coarse.bpm * 2]) {
      if (c < minBpm || c > maxBpm) continue;
      const r = refine(c);
      r.weighted = r.score * tempoPrior(r.bpm);
      if (!best || r.weighted > best.weighted) best = r;
    }
    let mean = 0;
    for (let i = 0; i < n; i++) mean += sm[i];
    mean /= Math.max(1, n);
    const ratio = mean > 0 ? best.score / mean : 0;
    const confidence = ratio > 2.2 ? "alta" : ratio > 1.5 ? "m\xE9dia" : "baixa";
    return { bpm: best.bpm, firstBeat: best.phase / fps, confidence, ratio };
  }
  function estimateDownbeat(envs, fps, bpm, firstBeat, beatsPerBar = 4) {
    const period = fps * 60 / bpm;
    const totals = new Array(beatsPerBar).fill(0);
    for (const { env, weight } of envs) {
      if (!env) continue;
      const sm = smooth(env, 1.5);
      const sums = new Array(beatsPerBar).fill(0);
      const counts = new Array(beatsPerBar).fill(0);
      let j = 0;
      for (let p = firstBeat * fps; p < sm.length - 1; p += period, j++) {
        sums[j % beatsPerBar] += interp(sm, p);
        counts[j % beatsPerBar]++;
      }
      const means = sums.map((s, k) => s / (counts[k] || 1));
      const tot = means.reduce((a, b) => a + b, 0) || 1;
      means.forEach((m, k) => totals[k] += weight * m / tot);
    }
    let best = 0;
    for (let k = 1; k < beatsPerBar; k++) if (totals[k] > totals[best]) best = k;
    return best;
  }
  function firstSoundTime(x, sr) {
    const hop = Math.round(sr * 0.05);
    const frames = [];
    let peak = 0;
    for (let off = 0; off + hop <= x.length; off += hop) {
      let e = 0;
      for (let i = 0; i < hop; i++) e += x[off + i] * x[off + i];
      const r = Math.sqrt(e / hop);
      frames.push(r);
      if (r > peak) peak = r;
    }
    const thr = peak * 0.05;
    const idx = frames.findIndex((r) => r > thr);
    return idx < 0 ? 0 : idx * hop / sr;
  }
  function analyzeBeat(x, sr, { beatsPerBar = 4, bass = null } = {}) {
    const { full, low, fps } = onsetEnvelopes(x, sr);
    if (full.length < fps * 4) return null;
    const t = estimateTempo(full, fps);
    const firstBeat = t.firstBeat + FFT_N / 2 / sr;
    const bassEnv = bass ? onsetEnvelopes(bass, sr).full : null;
    const downbeat = estimateDownbeat(
      [
        { env: low, weight: 1 },
        { env: bassEnv, weight: 2 }
      ],
      fps,
      t.bpm,
      t.firstBeat,
      beatsPerBar
    );
    return {
      bpm: Math.round(t.bpm * 100) / 100,
      firstBeat: +firstBeat.toFixed(4),
      downbeat,
      beatsPerBar,
      confidence: t.confidence
    };
  }

  // src/engine/key.js
  var PROFILE_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  var PROFILE_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  var MAJOR_SHORT = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
  var MINOR_SHORT = ["Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm"];
  var MAJOR_PT = ["D\xF3", "R\xE9\u266D", "R\xE9", "Mi\u266D", "Mi", "F\xE1", "F\xE1#", "Sol", "L\xE1\u266D", "L\xE1", "Si\u266D", "Si"];
  var MINOR_PT = ["D\xF3", "D\xF3#", "R\xE9", "Mi\u266D", "Mi", "F\xE1", "F\xE1#", "Sol", "Sol#", "L\xE1", "Si\u266D", "Si"];
  function keyLabel(tonic, mode) {
    const minor = mode === "minor";
    return {
      tonic,
      mode,
      short: (minor ? MINOR_SHORT : MAJOR_SHORT)[tonic],
      name: `${(minor ? MINOR_PT : MAJOR_PT)[tonic]} ${minor ? "menor" : "maior"}`
    };
  }
  var relativeOf = (tonic, mode) => mode === "major" ? keyLabel((tonic + 9) % 12, "minor") : keyLabel((tonic + 3) % 12, "major");
  var ALL_KEYS = [
    ...MAJOR_SHORT.map((_, i) => keyLabel(i, "major")),
    ...MINOR_SHORT.map((_, i) => keyLabel(i, "minor"))
  ];
  function chroma(x, sr) {
    const f = Math.max(1, Math.round(sr / 11025));
    const rate = sr / f;
    const n = Math.floor(x.length / f);
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < f; k++) s += x[i * f + k];
      y[i] = s / f;
    }
    const N = 4096, hop = 2048;
    const win = new Float32Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
    const kMin = Math.ceil(60 * N / rate);
    const kMax = Math.min(N / 2 - 1, Math.floor(2100 * N / rate));
    const pc = new Int8Array(kMax + 1);
    const w = new Float32Array(kMax + 1);
    for (let k = kMin; k <= kMax; k++) {
      const midi = 69 + 12 * Math.log2(k * rate / N / 440);
      const r = Math.round(midi);
      pc[k] = (r % 12 + 12) % 12;
      w[k] = Math.max(0, 1 - 2 * Math.abs(midi - r));
    }
    const out = new Float64Array(12);
    const re = new Float32Array(N), im = new Float32Array(N);
    const frame = new Float64Array(12);
    const energies = [];
    for (let start = 0; start + N <= n; start += hop) {
      let e = 0;
      for (let i = 0; i < N; i++) e += y[start + i] * y[start + i];
      energies.push(e);
    }
    const sorted = [...energies].sort((a, b) => a - b);
    const gate = sorted[Math.floor(sorted.length * 0.2)] || 0;
    let fi = 0;
    for (let start = 0; start + N <= n; start += hop, fi++) {
      if (energies[fi] <= gate) continue;
      for (let i = 0; i < N; i++) {
        re[i] = y[start + i] * win[i];
        im[i] = 0;
      }
      fft(re, im);
      frame.fill(0);
      for (let k = kMin; k <= kMax; k++) {
        if (!w[k]) continue;
        frame[pc[k]] += w[k] * Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      }
      let sum = 0;
      for (let p = 0; p < 12; p++) sum += frame[p];
      if (sum > 0) for (let p = 0; p < 12; p++) out[p] += frame[p] / sum;
    }
    return Array.from(out);
  }
  function bassHistogram(notes) {
    const h = new Array(12).fill(0);
    for (const n of notes || []) h[(n.midi % 12 + 12) % 12] += n.duration || 0;
    return h;
  }
  function pearson(a, b) {
    const n = a.length;
    const ma = a.reduce((s, v) => s + v, 0) / n, mb = b.reduce((s, v) => s + v, 0) / n;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) {
      num += (a[i] - ma) * (b[i] - mb);
      da += (a[i] - ma) ** 2;
      db += (b[i] - mb) ** 2;
    }
    return da && db ? num / Math.sqrt(da * db) : 0;
  }
  var normalize = (v) => {
    const s = v.reduce((a, b) => a + b, 0);
    return s > 0 ? v.map((x) => x / s) : v.map(() => 0);
  };
  function tonicEvidence(pc, bassHist, notes, chromaVec) {
    let e = 0;
    const bs = bassHist ? bassHist.reduce((a, b) => a + b, 0) : 0;
    if (bs) e += bassHist[pc] / bs;
    const cs = chromaVec ? chromaVec.reduce((a, b) => a + b, 0) : 0;
    if (cs) e += 0.5 * chromaVec[pc] / cs;
    const firm = (notes || []).filter((n) => n.duration >= 0.2);
    if (firm.length) {
      const pcOf = (n) => (n.midi % 12 + 12) % 12;
      if (pcOf(firm[firm.length - 1]) === pc) e += 0.3;
      if (pcOf(firm[0]) === pc) e += 0.15;
    }
    return e;
  }
  function detectKey(chromaVec, notes = null) {
    const bassHist = notes?.length ? bassHistogram(notes) : null;
    const c = chromaVec ? normalize(chromaVec) : new Array(12).fill(0);
    const b = bassHist ? normalize(bassHist) : null;
    const v = b ? c.map((x, i) => x + (chromaVec ? 0.6 : 1) * b[i]) : c;
    if (v.every((x) => x === 0)) return null;
    const ranking = [];
    for (let t = 0; t < 12; t++) {
      const rot = (prof) => prof.map((_, i) => prof[(i - t + 12) % 12]);
      ranking.push({ tonic: t, mode: "major", score: pearson(v, rot(PROFILE_MAJOR)) });
      ranking.push({ tonic: t, mode: "minor", score: pearson(v, rot(PROFILE_MINOR)) });
    }
    ranking.sort((x, y) => y.score - x.score);
    {
      const top = ranking[0];
      const r = relativeOf(top.tonic, top.mode);
      const ri = ranking.findIndex((x) => x.tonic === r.tonic && x.mode === r.mode);
      if (ri > 0 && top.score - ranking[ri].score < 0.12 && tonicEvidence(r.tonic, bassHist, notes, chromaVec) > tonicEvidence(top.tonic, bassHist, notes, chromaVec) + 0.05) {
        const [rel2] = ranking.splice(ri, 1);
        ranking.unshift(rel2);
      }
    }
    const best = ranking[0];
    const rel = relativeOf(best.tonic, best.mode);
    const other = ranking.find((r, i) => i > 0 && !(r.tonic === rel.tonic && r.mode === rel.mode));
    const relScore = ranking.find((r) => r.tonic === rel.tonic && r.mode === rel.mode).score;
    const margin = best.score - other.score;
    const relClose = Math.abs(best.score - relScore) < 0.06;
    let confidence = margin > 0.08 ? "alta" : margin > 0.035 ? "m\xE9dia" : "baixa";
    if (!chromaVec && confidence === "alta") confidence = "m\xE9dia";
    if (relClose && confidence === "alta") confidence = "m\xE9dia";
    return {
      ...keyLabel(best.tonic, best.mode),
      confidence,
      score: +best.score.toFixed(3),
      relative: { ...rel, close: relClose },
      alternatives: ranking.slice(1, 4).map((r) => ({ ...keyLabel(r.tonic, r.mode), score: +r.score.toFixed(3) }))
    };
  }
  function tuningFromNotes(notes) {
    const items = (notes || []).filter((n) => Number.isFinite(n.cents) && n.duration > 0.08);
    if (items.length < 8) return null;
    const sorted = items.map((n) => [n.cents, n.duration]).sort((a, b) => a[0] - b[0]);
    const total = sorted.reduce((s, [, d]) => s + d, 0);
    let acc = 0, median2 = 0;
    for (const [c, d] of sorted) {
      acc += d;
      if (acc >= total / 2) {
        median2 = c;
        break;
      }
    }
    return { cents: Math.round(median2), hz: Math.round(440 * 2 ** (median2 / 1200) * 10) / 10 };
  }

  // src/engine/chords.js
  var QUALITIES = {
    maj: { suffix: "", tones: [0, 4, 7], prior: 0 },
    min: { suffix: "m", tones: [0, 3, 7], prior: 0 },
    "7": { suffix: "7", tones: [0, 4, 7, 10], prior: -0.08 },
    m7: { suffix: "m7", tones: [0, 3, 7, 10], prior: -0.09 },
    maj7: { suffix: "7M", tones: [0, 4, 7, 11], prior: -0.11 },
    sus4: { suffix: "sus4", tones: [0, 5, 7], prior: -0.06 },
    dim: { suffix: "\xB0", tones: [0, 3, 6], prior: -0.07 }
  };
  var QKEYS = Object.keys(QUALITIES);
  var SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  var FLAT = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
  var MIXED = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"];
  function useFlats(key) {
    if (!key) return null;
    const flatMajor = [5, 10, 3, 8, 1];
    const flatMinor = [2, 7, 0, 5, 10, 3];
    return key.mode === "minor" ? flatMinor.includes(key.tonic) : flatMajor.includes(key.tonic);
  }
  function noteName(pc, flats = null) {
    const p = (pc % 12 + 12) % 12;
    return (flats === true ? FLAT : flats === false ? SHARP : MIXED)[p];
  }
  function chordLabel(c, { transpose = 0, flats = null } = {}) {
    if (!c || c.quality === "N") return "N.C.";
    const root = noteName(c.root + transpose, flats);
    const base = root + QUALITIES[c.quality].suffix;
    return c.bass != null && c.bass !== c.root ? `${base}/${noteName(c.bass + transpose, flats)}` : base;
  }
  function chromaFrames(x, sr) {
    const f = Math.max(1, Math.round(sr / 11025));
    const rate = sr / f;
    const n = Math.floor(x.length / f);
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let k = 0; k < f; k++) s += x[i * f + k];
      y[i] = s / f;
    }
    const N = 4096, hop = 1024;
    const win = new Float32Array(N);
    for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
    const kMin = Math.ceil(100 * N / rate);
    const kMax = Math.min(N / 2 - 1, Math.floor(2100 * N / rate));
    const pc = new Int8Array(kMax + 1);
    const w = new Float32Array(kMax + 1);
    for (let k = kMin; k <= kMax; k++) {
      const midi = 69 + 12 * Math.log2(k * rate / N / 440);
      const r = Math.round(midi);
      pc[k] = (r % 12 + 12) % 12;
      w[k] = Math.max(0, 1 - 2 * Math.abs(midi - r));
    }
    const nFrames = Math.max(0, Math.floor((n - N) / hop) + 1);
    const out = new Float32Array(nFrames * 12);
    const energy = new Float32Array(nFrames);
    const re = new Float32Array(N), im = new Float32Array(N);
    for (let fi = 0; fi < nFrames; fi++) {
      const start = fi * hop;
      let e = 0;
      for (let i = 0; i < N; i++) {
        const v = y[start + i];
        e += v * v;
        re[i] = v * win[i];
        im[i] = 0;
      }
      energy[fi] = Math.sqrt(e / N);
      fft(re, im);
      for (let k = kMin; k <= kMax; k++) {
        if (!w[k]) continue;
        out[fi * 12 + pc[k]] += w[k] * Math.sqrt(Math.sqrt(re[k] * re[k] + im[k] * im[k]));
      }
    }
    return { data: out, energy, nFrames, hopSec: hop / rate, offsetSec: N / 2 / rate };
  }
  function beatGrid(beat, duration) {
    if (beat?.bpm > 0) {
      const P = 60 / beat.bpm;
      let t = beat.firstBeat - Math.ceil(beat.firstBeat / P) * P;
      const out2 = [];
      for (; t < duration; t += P) out2.push(Math.max(0, t));
      if (out2[0] > 0.05) out2.unshift(0);
      out2.push(duration);
      return out2;
    }
    const out = [];
    for (let t = 0; t < duration; t += 0.5) out.push(t);
    out.push(duration);
    return out;
  }
  function templates() {
    const list = [];
    for (let root = 0; root < 12; root++) {
      for (const q of QKEYS) {
        const v = new Float32Array(12);
        QUALITIES[q].tones.forEach((t, i) => v[(root + t) % 12] = i === 0 ? 1.15 : i === 3 ? 0.75 : 1);
        let n = 0;
        for (let i = 0; i < 12; i++) n += v[i] * v[i];
        n = Math.sqrt(n);
        for (let i = 0; i < 12; i++) v[i] /= n;
        list.push({ root, quality: q, v });
      }
    }
    return list;
  }
  function diatonicSet(key) {
    if (!key) return null;
    const set = /* @__PURE__ */ new Set();
    const add = (deg, q) => set.add(`${(key.tonic + deg) % 12}:${q}`);
    if (key.mode === "major") {
      [
        [0, "maj"],
        [2, "min"],
        [4, "min"],
        [5, "maj"],
        [7, "maj"],
        [9, "min"],
        [11, "dim"],
        [7, "7"],
        [2, "m7"],
        [4, "m7"],
        [9, "m7"],
        [0, "maj7"],
        [5, "maj7"],
        [0, "sus4"],
        [7, "sus4"],
        [2, "sus4"]
      ].forEach(([d, q]) => add(d, q));
    } else {
      [
        [0, "min"],
        [2, "dim"],
        [3, "maj"],
        [5, "min"],
        [7, "min"],
        [7, "maj"],
        [8, "maj"],
        [10, "maj"],
        [7, "7"],
        [0, "m7"],
        [5, "m7"],
        [3, "maj7"],
        [8, "maj7"],
        [10, "7"],
        [7, "sus4"]
      ].forEach(([d, q]) => add(d, q));
    }
    return set;
  }
  function bassPcIn(notes, a, b) {
    if (!notes?.length) return null;
    const acc = new Float32Array(12);
    for (const n of notes) {
      const s = n.start, e = n.start + n.duration;
      if (e <= a || s >= b) continue;
      acc[(n.midi % 12 + 12) % 12] += Math.min(e, b) - Math.max(s, a);
    }
    let best = -1, arg = null;
    for (let p = 0; p < 12; p++) if (acc[p] > best) {
      best = acc[p];
      arg = p;
    }
    return best >= 0.25 * (b - a) ? arg : null;
  }
  function detectChords(harm, sr, { beat = null, bassNotes = null, key = null } = {}) {
    const duration = harm.length / sr;
    const cf = chromaFrames(harm, sr);
    return chordsFromChroma(cf, duration, { beat, bassNotes, key });
  }
  function chordsFromChroma(cf, duration, { beat = null, bassNotes = null, key = null } = {}) {
    const grid = beatGrid(beat, duration);
    const segs = [];
    let peak = 0;
    for (let i = 0; i < cf.nFrames; i++) peak = Math.max(peak, cf.energy[i]);
    for (let g = 0; g + 1 < grid.length; g++) {
      const a = grid[g], b = grid[g + 1];
      if (b - a < 0.05) continue;
      const v = new Float32Array(12);
      let e = 0, cnt = 0;
      for (let i = 0; i < cf.nFrames; i++) {
        const t = cf.offsetSec + i * cf.hopSec;
        if (t < a || t >= b) continue;
        for (let p = 0; p < 12; p++) v[p] += cf.data[i * 12 + p];
        e += cf.energy[i];
        cnt++;
      }
      let norm = 0;
      for (let p = 0; p < 12; p++) norm += v[p] * v[p];
      norm = Math.sqrt(norm);
      if (norm > 0) for (let p = 0; p < 12; p++) v[p] /= norm;
      segs.push({ a, b, v, silent: !cnt || e / cnt < 0.04 * peak || norm === 0, bass: bassPcIn(bassNotes, a, b) });
    }
    if (!segs.length) return [];
    const T = templates();
    const S = T.length + 1;
    const NSTATE = T.length;
    const dia = diatonicSet(key);
    const BETA = 14;
    const SWITCH = 2.6;
    const emit = (seg) => {
      const out = new Float32Array(S);
      for (let s2 = 0; s2 < T.length; s2++) {
        const t = T[s2];
        if (seg.silent) {
          out[s2] = -BETA;
          continue;
        }
        let sc = 0;
        for (let p = 0; p < 12; p++) sc += seg.v[p] * t.v[p];
        sc += QUALITIES[t.quality].prior;
        if (dia) sc += dia.has(`${t.root}:${t.quality}`) ? 0.03 : -0.03;
        if (seg.bass != null) {
          if (seg.bass === t.root) sc += 0.05;
          else if (!QUALITIES[t.quality].tones.some((x) => (t.root + x) % 12 === seg.bass)) sc -= 0.03;
        }
        out[s2] = BETA * sc;
      }
      out[NSTATE] = seg.silent ? 0 : BETA * 0.45;
      return out;
    };
    let prev = emit(segs[0]);
    const back = [];
    for (let k = 1; k < segs.length; k++) {
      const e = emit(segs[k]);
      let bestPrev = -Infinity, argPrev = 0;
      for (let s2 = 0; s2 < S; s2++) if (prev[s2] > bestPrev) {
        bestPrev = prev[s2];
        argPrev = s2;
      }
      const cur = new Float32Array(S);
      const bk = new Int16Array(S);
      for (let s2 = 0; s2 < S; s2++) {
        const stay = prev[s2];
        const sw = bestPrev - SWITCH;
        if (stay >= sw) {
          cur[s2] = stay + e[s2];
          bk[s2] = s2;
        } else {
          cur[s2] = sw + e[s2];
          bk[s2] = argPrev;
        }
      }
      back.push(bk);
      prev = cur;
    }
    let s = 0;
    for (let i = 1; i < S; i++) if (prev[i] > prev[s]) s = i;
    const path = new Array(segs.length);
    for (let k = segs.length - 1; k >= 0; k--) {
      path[k] = s;
      if (k > 0) s = back[k - 1][s];
    }
    const chords = [];
    for (let k = 0; k < segs.length; k++) {
      const st = path[k];
      const last = chords[chords.length - 1];
      if (last && last._s === st) {
        last.end = segs[k].b;
        last._segs.push(segs[k]);
        continue;
      }
      chords.push({ _s: st, start: segs[k].a, end: segs[k].b, _segs: [segs[k]] });
    }
    return chords.map((c) => {
      if (c._s === NSTATE) return { start: r3(c.start), end: r3(c.end), root: null, quality: "N", bass: null };
      const t = T[c._s];
      const tones = QUALITIES[t.quality].tones.map((x) => (t.root + x) % 12);
      const count = /* @__PURE__ */ new Map();
      let tot = 0;
      for (const sg of c._segs) {
        tot++;
        if (sg.bass != null) count.set(sg.bass, (count.get(sg.bass) || 0) + 1);
      }
      let bass = null;
      for (const [p, n] of count) if (n > tot / 2 && p !== t.root && tones.includes(p)) bass = p;
      let margin = 0;
      for (const sg of c._segs) {
        if (sg.silent) continue;
        const scores = T.map((tt) => {
          let sc = 0;
          for (let p = 0; p < 12; p++) sc += sg.v[p] * tt.v[p];
          return sc;
        }).sort((x, y) => y - x);
        margin += scores[0] - scores[1];
      }
      margin /= c._segs.length;
      return {
        start: r3(c.start),
        end: r3(c.end),
        root: t.root,
        quality: t.quality,
        bass,
        confidence: +margin.toFixed(3)
      };
    });
  }
  var r3 = (x) => Math.round(x * 1e3) / 1e3;
  function chordBars(chords, beats) {
    const bars = [];
    let cur = null;
    for (let i = 0; i < beats.length; i++) {
      const b = beats[i];
      if (b.down || !cur) {
        cur = { start: b.t, beats: [] };
        bars.push(cur);
      }
      const next = beats[i + 1]?.t ?? b.t + 0.5;
      const mid = (b.t + next) / 2;
      const c = chords.find((x) => mid >= x.start && mid < x.end) || null;
      cur.beats.push({ t: b.t, chord: c });
    }
    for (const bar of bars) bar.end = bar.beats.length ? bar.beats[bar.beats.length - 1].t : bar.start;
    return bars;
  }
  function renderChordSheet(chords, beats, { title = "", key = null, transpose = 0, capo = 0, flats = null, perLine = 4, beatsPerBar = 4 } = {}) {
    const bars = chordBars(chords, beats);
    const lbl = (c) => chordLabel(c, { transpose: transpose - capo, flats });
    const lines = [];
    if (title) lines.push(title);
    if (key) lines.push(`Tom: ${key}${capo ? ` \xB7 Capotraste na ${capo}\xAA casa (formas abaixo)` : ""}`);
    lines.push("");
    const cells = bars.map((bar) => {
      const toks = [];
      let lastKey = null;
      bar.beats.forEach((b) => {
        const k = b.chord ? lbl(b.chord) : "N.C.";
        toks.push(k === lastKey ? "." : k);
        lastKey = k;
      });
      while (toks.length < beatsPerBar && bar === bars[0]) toks.unshift(" ");
      return toks;
    });
    const texts = cells.map((t) => {
      const named = t.filter((x) => x !== "." && x.trim());
      return named.length <= 1 ? named[0] || "%" : t.join(" ");
    });
    let first = 0;
    while (first < texts.length && texts[first] === "N.C.") first++;
    let lastBar = texts.length;
    while (lastBar > first && texts[lastBar - 1] === "N.C.") lastBar--;
    if (lastBar > first) texts[lastBar - 1] = texts[lastBar - 1].replace(/( N\.C\.)( [.\s])*$/, "").trim() || texts[lastBar - 1];
    texts.length = lastBar;
    const w = Math.max(6, ...texts.slice(first).map((t) => t.length)) + 2;
    for (let i = first; i < texts.length; i += perLine) {
      const row = texts.slice(i, i + perLine).map((t) => ` ${t.padEnd(w - 1)}`);
      lines.push(`|${row.join("|")}|`);
    }
    return lines.join("\n").replace(/\n+$/, "") + "\n";
  }
  function usedChords(chords) {
    const seen = /* @__PURE__ */ new Map();
    for (const c of chords) {
      if (c.quality === "N") continue;
      const k = `${c.root}:${c.quality}`;
      if (!seen.has(k)) seen.set(k, { root: c.root, quality: c.quality, time: 0 });
      seen.get(k).time += c.end - c.start;
    }
    return [...seen.values()];
  }

  // src/engine/pipeline.js
  var SR = 44100;
  var toMono = (st) => {
    const { left, right } = st;
    const n = left.length;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = (left[i] + (right ? right[i] : left[i])) * 0.5;
    return out;
  };
  function rms(x) {
    let s = 0;
    for (let i = 0; i < x.length; i += 4) s += x[i] * x[i];
    return Math.sqrt(s / Math.max(1, x.length / 4));
  }
  function sumMono(stems, keys) {
    const list = keys.filter((k) => stems[k]).map((k) => toMono(stems[k]));
    if (!list.length) return null;
    const n = Math.max(...list.map((a) => a.length));
    const out = new Float32Array(n);
    for (const a of list) for (let i = 0; i < a.length; i++) out[i] += a[i];
    return out;
  }
  async function runAnalysis(stems, onPhase = () => {
  }) {
    if (!stems.bass) throw new Error("Preciso do stem do baixo pra analisar.");
    const allKeys = Object.keys(stems);
    const mix = sumMono(stems, allKeys);
    const musicStart = firstSoundTime(mix, SR);
    const bassMono = toMono(stems.bass);
    const drumsMono = stems.drums ? toMono(stems.drums) : null;
    onPhase("beat");
    const useDrums = drumsMono ? rms(drumsMono) > 0.15 * rms(mix) : false;
    const beat = analyzeBeat(useDrums ? drumsMono : mix, SR, { bass: bassMono });
    onPhase("notes");
    const result = await transcribe(bassMono, SR);
    if (!result.notes.length) {
      throw new Error("Nenhuma nota de baixo detectada. Tente uma m\xFAsica com o baixo mais aud\xEDvel.");
    }
    onPhase("key");
    try {
      const harm = new Float32Array(mix.length);
      for (let i = 0; i < mix.length; i++) harm[i] = mix[i] - (drumsMono ? drumsMono[i] : 0);
      result.key = detectKey(chroma(harm, SR), result.notes);
      result.tuning = tuningFromNotes(result.notes);
    } catch (e) {
      console.warn("tom:", e);
    }
    onPhase("chords");
    try {
      const vocalsMono = stems.vocals ? toMono(stems.vocals) : null;
      const harm = new Float32Array(mix.length);
      for (let i = 0; i < mix.length; i++) {
        harm[i] = mix[i] - (drumsMono ? drumsMono[i] : 0) - (vocalsMono ? vocalsMono[i] : 0);
      }
      result.chords = detectChords(harm, SR, { beat, bassNotes: result.notes, key: result.key });
    } catch (e) {
      console.warn("cifra:", e);
    }
    result.engine = "demucs(rust)+yin";
    result.beat = beat && { ...beat, musicStart, source: useDrums ? "bateria" : "mixagem" };
    return result;
  }

  // src/engine/tab.js
  var TUNINGS = {
    standard: { label: "Padr\xE3o 5 cordas (B E A D G)", strings: [23, 28, 33, 38, 43], names: ["B", "E", "A", "D", "G"] },
    "half-down": { label: "Meio tom abaixo (Bb Eb Ab Db Gb)", strings: [22, 27, 32, 37, 42], names: ["Bb", "Eb", "Ab", "Db", "Gb"] },
    "drop-a": { label: "Drop A (A E A D G)", strings: [21, 28, 33, 38, 43], names: ["A", "E", "A", "D", "G"] },
    "four-standard": { label: "4 cordas padr\xE3o (E A D G)", strings: [28, 33, 38, 43], names: ["E", "A", "D", "G"] }
  };
  var MAX_FRET = 24;
  function candidates(midi, tuning) {
    const out = [];
    tuning.strings.forEach((open, s) => {
      const f = midi - open;
      if (f >= 0 && f <= MAX_FRET) out.push({ s, f });
    });
    return out;
  }
  var posCost = (c) => (c.f > 12 ? (c.f - 12) * 0.25 : 0) + c.f * 0.02;
  function moveCost(a, b) {
    let cost = Math.abs(a.s - b.s) * 0.3;
    if (a.f === 0 || b.f === 0) return cost + 0.4;
    const d = Math.abs(a.f - b.f);
    cost += d * 0.5;
    if (d > 4) cost += (d - 4) * 1.5;
    return cost;
  }
  function assignPositions(notes, tuning) {
    const result = new Array(notes.length).fill(null);
    let i = 0;
    while (i < notes.length) {
      if (!candidates(notes[i].midi, tuning).length) {
        i++;
        continue;
      }
      let j = i;
      const cands = [];
      while (j < notes.length) {
        const c = candidates(notes[j].midi, tuning);
        if (!c.length) break;
        cands.push(c);
        j++;
      }
      let cost = cands[0].map(posCost);
      const back = [cands[0].map(() => -1)];
      for (let k = 1; k < cands.length; k++) {
        const nc = [];
        const nb = [];
        for (const b of cands[k]) {
          let best = Infinity;
          let arg = 0;
          cands[k - 1].forEach((a, ai) => {
            const v = cost[ai] + moveCost(a, b);
            if (v < best) {
              best = v;
              arg = ai;
            }
          });
          nc.push(best + posCost(b));
          nb.push(arg);
        }
        cost = nc;
        back.push(nb);
      }
      let idx = cost.indexOf(Math.min(...cost));
      for (let k = cands.length - 1; k >= 0; k--) {
        result[i + k] = cands[k][idx];
        idx = back[k][idx];
      }
      i = j;
    }
    return result;
  }
  function timedTabLayout(notes, posOf, beats, { sub = 4 } = {}) {
    const bars = [];
    const barOfBeat = [];
    beats.forEach((b, i) => {
      if (b.down || !bars.length) bars.push({ first: i, nBeats: 0, start: b.t });
      bars[bars.length - 1].nBeats++;
      barOfBeat.push(bars.length - 1);
    });
    bars.forEach((bar, i) => {
      bar.end = bars[i + 1]?.start ?? beats[beats.length - 1].t + (beats.length > 1 ? beats[1].t - beats[0].t : 0.5);
      bar.slots = bar.nBeats * sub;
      bar.notes = [];
    });
    const P = beats.length > 1 ? beats[1].t - beats[0].t : 0.5;
    for (const n of notes) {
      const p = posOf(n);
      if (!p) continue;
      let lo = 0, hi = beats.length - 1;
      if (n.start < beats[0].t) continue;
      while (lo < hi) {
        const mid = lo + hi + 1 >> 1;
        if (beats[mid].t <= n.start) lo = mid;
        else hi = mid - 1;
      }
      let k = lo;
      let s = Math.round((n.start - beats[k].t) / P * sub);
      if (s >= sub) {
        k++;
        s = 0;
      }
      if (k >= beats.length) continue;
      const bar = bars[barOfBeat[k]];
      bar.notes.push({ slot: (k - bar.first) * sub + s, s: p.s, f: p.f, note: n });
    }
    return bars;
  }
  function renderTimedTab(bars, tuning, { title = "", chordAt = null, barsPerLine = 2, sub = 4 } = {}) {
    const nStr = tuning.strings.length;
    const labelW = Math.max(...tuning.names.map((n) => n.length));
    const out = [];
    if (title) out.push(title);
    out.push(`Afina\xE7\xE3o: ${tuning.label}`);
    out.push(`Tablatura no tempo: cada posi\xE7\xE3o \xE9 uma ${sub === 4 ? "semicolcheia" : `1/${sub} de tempo`}; | separa os compassos.`);
    out.push("");
    let a = bars.findIndex((b) => b.notes.length);
    let z = bars.length - 1;
    while (z > a && !bars[z].notes.length) z--;
    if (a < 0) return out.join("\n");
    const W = 3;
    for (let i = a; i <= z; i += barsPerLine) {
      const group = bars.slice(i, Math.min(z + 1, i + barsPerLine));
      let chordLine = " ".repeat(labelW + 1);
      let numLine = " ".repeat(labelW + 1);
      const rows = Array.from({ length: nStr }, () => "");
      let lastChord = null;
      for (const [gi, bar] of group.entries()) {
        const cells = Array.from({ length: bar.slots }, () => new Array(nStr).fill(""));
        for (const x of bar.notes) if (x.slot < bar.slots) cells[x.slot][x.s] = String(x.f);
        numLine += String(i + gi - a + 1).padEnd(bar.slots * W + 1);
        let cl = "";
        for (let sl = 0; sl < bar.slots; sl++) {
          const t = bar.start + (bar.end - bar.start) * sl / bar.slots;
          const name = chordAt ? chordAt(t) : null;
          if (name && name !== lastChord && cl.length <= sl * W) {
            cl = cl.padEnd(sl * W) + name;
            lastChord = name;
          }
          for (let s = 0; s < nStr; s++) rows[s] += "-" + (cells[sl][s] || "").padEnd(W - 1, "-");
        }
        chordLine += cl.padEnd(bar.slots * W).slice(0, bar.slots * W) + " ";
        for (let s = 0; s < nStr; s++) rows[s] += "|";
      }
      if (chordAt && chordLine.trim()) out.push(chordLine.trimEnd());
      out.push(numLine.trimEnd());
      for (let s = nStr - 1; s >= 0; s--) out.push(`${tuning.names[s].padEnd(labelW)}|${rows[s]}`);
      out.push("");
    }
    return out.join("\n");
  }

  // src/engine/chord-shapes.js
  var OPEN = {
    "0:maj": [-1, 3, 2, 0, 1, 0],
    // C
    "0:7": [-1, 3, 2, 3, 1, 0],
    "0:maj7": [-1, 3, 2, 0, 0, 0],
    "0:sus4": [-1, 3, 3, 0, 1, 1],
    "2:maj": [-1, -1, 0, 2, 3, 2],
    // D
    "2:min": [-1, -1, 0, 2, 3, 1],
    "2:7": [-1, -1, 0, 2, 1, 2],
    "2:m7": [-1, -1, 0, 2, 1, 1],
    "2:maj7": [-1, -1, 0, 2, 2, 2],
    "2:sus4": [-1, -1, 0, 2, 3, 3],
    "7:maj": [3, 2, 0, 0, 0, 3],
    // G
    "7:7": [3, 2, 0, 0, 0, 1],
    "7:maj7": [3, 2, 0, 0, 0, 2]
  };
  var E_SHAPE = {
    maj: [0, 2, 2, 1, 0, 0],
    min: [0, 2, 2, 0, 0, 0],
    "7": [0, 2, 0, 1, 0, 0],
    m7: [0, 2, 0, 0, 0, 0],
    maj7: [0, -1, 1, 1, 0, -1],
    sus4: [0, 2, 2, 2, 0, 0],
    dim: [0, 1, 2, 0, -1, -1]
  };
  var A_SHAPE = {
    maj: [-1, 0, 2, 2, 2, 0],
    min: [-1, 0, 2, 2, 1, 0],
    "7": [-1, 0, 2, 0, 2, 0],
    m7: [-1, 0, 2, 0, 1, 0],
    maj7: [-1, 0, 2, 1, 2, 0],
    sus4: [-1, 0, 2, 2, 3, 0],
    dim: [-1, 0, 1, 2, 1, -1]
  };
  function movable(shape, fret) {
    return shape.map((v) => v < 0 ? -1 : v + fret);
  }
  function guitarShape(root, quality) {
    const pc = (root % 12 + 12) % 12;
    const open = OPEN[`${pc}:${quality}`];
    if (open) return { frets: open, barre: null };
    const fe = (pc - 4 + 12) % 12;
    const fa = (pc - 9 + 12) % 12;
    const e = E_SHAPE[quality], a = A_SHAPE[quality];
    if (!e || !a) return null;
    if (fe === 0) return { frets: e, barre: null };
    if (fa === 0) return { frets: a, barre: null };
    return fe <= fa ? { frets: movable(e, fe), barre: fe } : { frets: movable(a, fa), barre: fa };
  }

  // src/engine/midi.js
  var vlq = (n) => {
    const bytes = [n & 127];
    while (n >>= 7) bytes.unshift(n & 127 | 128);
    return bytes;
  };
  var str = (s) => [...new TextEncoder().encode(s)];
  var u32 = (n) => [n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255];
  var u16 = (n) => [n >>> 8 & 255, n & 255];
  function writeMidi(tracks, { bpm = 120, beatsPerBar = 4, offsetSec = 0 } = {}) {
    const PPQ = 480;
    const tick = (sec) => Math.max(0, Math.round((sec + offsetSec) * bpm * PPQ / 60));
    const chunks = [];
    const t0 = [
      0,
      255,
      81,
      3,
      ...u32(Math.round(6e7 / bpm)).slice(1),
      0,
      255,
      88,
      4,
      beatsPerBar,
      2,
      24,
      8,
      0,
      255,
      47,
      0
    ];
    chunks.push(t0);
    for (const tr of tracks) {
      const ch = tr.channel ?? 0;
      const evs = [];
      for (const n of tr.notes) {
        if (!(n.duration > 0)) continue;
        const vel = Math.max(1, Math.min(127, Math.round((n.velocity ?? 0.8) * 127)));
        const a = tick(n.start), b = Math.max(a + 1, tick(n.start + n.duration));
        evs.push([a, 1, 144 | ch, n.midi, vel]);
        evs.push([b, 0, 128 | ch, n.midi, 0]);
      }
      evs.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
      const data = [0, 255, 3, ...vlq(str(tr.name || "").length), ...str(tr.name || "")];
      if (tr.program != null && ch !== 9) data.push(0, 192 | ch, tr.program & 127);
      let last = 0;
      for (const [t, , st, d1, d2] of evs) {
        data.push(...vlq(t - last), st, d1, d2);
        last = t;
      }
      data.push(0, 255, 47, 0);
      chunks.push(data);
    }
    const out = [...str("MThd"), ...u32(6), ...u16(1), ...u16(chunks.length), ...u16(PPQ)];
    for (const c of chunks) out.push(...str("MTrk"), ...u32(c.length), ...c);
    return new Uint8Array(out);
  }
  var GM = { bass: 33, guitar: 25, piano: 0, vocals: 52, other: 48 };

  // src/engine/click.js
  var mod = (a, n) => (a % n + n) % n;
  function clickPlan(cfg) {
    const { bpm, firstBeat, offsetMs = 0, downbeat = 0, beatsPerBar = 4, countIn = true, musicStart = 0, duration } = cfg;
    const P = 60 / bpm;
    const t1 = firstBeat + offsetMs / 1e3;
    const k = Math.floor(t1 / P);
    const t0 = t1 - k * P;
    const isDown = (j) => mod(j + k - downbeat, beatsPerBar) === 0;
    let jFirst = 0;
    let pad = 0;
    if (countIn) {
      let j = Math.ceil((musicStart - 0.25 * P - t0) / P);
      while (!isDown(j)) j++;
      jFirst = j - beatsPerBar;
      const countStart = t0 + jFirst * P;
      pad = countStart < 0 ? -countStart : 0;
    }
    const beats = [];
    for (let j = jFirst; t0 + j * P < duration; j++) {
      const t = t0 + j * P;
      if (!countIn && t < 0) continue;
      beats.push({ t, down: isDown(j), countIn: countIn && j < jFirst + beatsPerBar });
    }
    return { pad, beats, period: P };
  }
  function renderClick(plan, duration, sr = 44100) {
    const total = Math.ceil((plan.pad + duration) * sr);
    const out = new Float32Array(total);
    const len = Math.round(0.045 * sr);
    for (const b of plan.beats) {
      const start = Math.round((b.t + plan.pad) * sr);
      const f = b.down ? 1600 : 1e3;
      const amp = b.down ? 0.9 : 0.6;
      for (let i = 0; i < len; i++) {
        const idx = start + i;
        if (idx < 0 || idx >= total) continue;
        const t = i / sr;
        out[idx] += amp * Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 90) * Math.min(1, t * 2e3);
      }
    }
    return out;
  }

  // src/analysis-worker.js
  var phase = (p) => self.postMessage({ type: "phase", phase: p });
  function beatsFor(beat, duration) {
    if (beat) return clickPlan({ ...beat, countIn: false, musicStart: 0, duration }).beats;
    const out = [];
    let i = 0;
    for (let t = 0; t < duration; t += 0.5, i++) out.push({ t, down: i % 4 === 0 });
    return out;
  }
  async function analyze(stemsBuffers) {
    phase("decode");
    const stems = {};
    for (const [name, buf] of Object.entries(stemsBuffers)) {
      try {
        stems[name] = decodeWav(buf);
      } catch (e) {
        console.warn("decode", name, e);
      }
    }
    const result = await runAnalysis(stems, phase);
    const beat = result.beat || null;
    const duration = result.durationSec;
    const beats = beatsFor(beat, duration);
    const beatsPerBar = beat?.beatsPerBar || 4;
    const keyStr = result.key ? `${result.key.short} (${result.key.name})` : null;
    const flats = useFlats(result.key);
    const cifraText = renderChordSheet(result.chords || [], beats, { key: keyStr, flats, beatsPerBar });
    const tuning = TUNINGS.standard;
    const positions = assignPositions(result.notes, tuning);
    const posMap = /* @__PURE__ */ new Map();
    result.notes.forEach((n, i) => posMap.set(n, positions[i]));
    const chordAt = result.chords?.length ? (t) => {
      const c = result.chords.find((x) => t >= x.start && t < x.end);
      return c ? chordLabel(c, { flats }) : null;
    } : null;
    const bars = timedTabLayout(result.notes, (n) => posMap.get(n), beats);
    const tabText = renderTimedTab(bars, tuning, { chordAt });
    const pad = beat ? clickPlan({ ...beat, duration }).pad : 0;
    const midi = writeMidi(
      [{ name: "Baixo", notes: result.notes, program: GM.bass, channel: 0 }],
      { bpm: beat?.bpm || 120, beatsPerBar, offsetSec: pad }
    );
    let click = null;
    if (beat) {
      const plan = clickPlan({ ...beat, duration });
      click = encodeWav([renderClick(plan, duration, SR)], SR);
    }
    const chBars = chordBars(result.chords || [], beats);
    const cifraBars = chBars.map((bar, i) => ({
      num: i + 1,
      start: bar.beats[0] ? bar.beats[0].t : bar.start,
      cells: bar.beats.map((b) => b.chord ? chordLabel(b.chord, { flats }) : null)
    }));
    const chordsTimed = (result.chords || []).filter((c) => c.quality !== "N").map((c) => ({ label: chordLabel(c, { flats }), start: c.start, end: c.end }));
    const shapes = usedChords(result.chords || []).map((c) => {
      const sh = guitarShape(c.root, c.quality);
      return {
        label: chordLabel({ root: c.root, quality: c.quality, bass: null }, { flats }),
        frets: sh ? sh.frets : null,
        barre: sh ? sh.barre : null
      };
    });
    const payload = {
      type: "done",
      bpm: beat?.bpm ?? null,
      beatsPerBar: beat?.beatsPerBar ?? null,
      confidence: beat?.confidence ?? null,
      source: beat?.source ?? null,
      key: result.key ? { short: result.key.short, name: result.key.name } : null,
      tuningRef: result.tuning || null,
      durationSec: duration,
      notes: result.notes,
      cifraText,
      tabText,
      cifraBars,
      chordsTimed,
      shapes,
      midi: midi.buffer,
      click
    };
    const transfer = [midi.buffer];
    if (click) transfer.push(click);
    self.postMessage(payload, transfer);
  }
  self.onmessage = async (e) => {
    if (e.data?.type !== "analyze") return;
    try {
      await analyze(e.data.stems);
    } catch (err) {
      console.error(err);
      self.postMessage({ type: "error", error: err?.message || String(err) });
    }
  };
})();
