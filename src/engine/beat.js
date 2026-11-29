// Detecção de andamento (BPM), grade de tempos e tempo 1 do compasso.
// Puro JS (sem dependências) para rodar no offscreen e ser testável em Node.
//
// Ideia: envelope de ataques (spectral flux) -> autocorrelação dá o BPM aproximado ->
// ajuste fino de uma grade fixa (BPM com 0,01 de precisão + fase) que melhor cai
// em cima dos ataques ao longo da música inteira. Tempo 1 = onde o bumbo cai mais.

const FFT_N = 1024;

function hann(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

// FFT radix-2 in-place
export function fft(re, im) {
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
    const ang = (-2 * Math.PI) / len;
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

// Remove a tendência lenta (média móvel), retifica e normaliza pelo desvio padrão.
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

// Envelope de ataques total e da região grave (bumbo, < 150 Hz), ~100 frames/s.
export function onsetEnvelopes(x, sr) {
  const hop = Math.round(sr / 100);
  const fps = sr / hop;
  const n = FFT_N, half = n / 2;
  const win = hann(n);
  const nFrames = Math.max(0, Math.floor((x.length - n) / hop) + 1);
  const full = new Float32Array(nFrames);
  const low = new Float32Array(nFrames);
  const lowBin = Math.max(2, Math.round((150 * n) / sr));
  const hiBin = Math.min(half, Math.round((8000 * n) / sr));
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

const interp = (a, pos) => {
  const i = Math.floor(pos);
  if (i < 0 || i + 1 >= a.length) return 0;
  const f = pos - i;
  return a[i] * (1 - f) + a[i + 1] * f;
};

// Média do envelope nas posições da grade (fase, período em frames).
function gridScore(env, phase, period) {
  let s = 0, c = 0;
  for (let p = phase; p < env.length - 1; p += period) {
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

// Preferência suave por andamentos comuns (evita escolher metade/dobro à toa).
const tempoPrior = (bpm) => Math.exp(-0.5 * (Math.log2(bpm / 115) / 0.7) ** 2);

export function estimateTempo(env, fps, { minBpm = 60, maxBpm = 200 } = {}) {
  const n = env.length;
  const maxLag = Math.min(n - 2, Math.ceil(((fps * 60) / minBpm) * 2) + 2);
  const ac = new Float32Array(maxLag + 1);
  for (let L = 1; L <= maxLag; L++) {
    let s = 0;
    for (let i = 0; i + L < n; i++) s += env[i] * env[i + L];
    ac[L] = s / (n - L);
  }

  let coarse = { bpm: 120, score: -1 };
  for (let b = minBpm; b <= maxBpm; b += 0.5) {
    const lag = (fps * 60) / b;
    const s = (interp(ac, lag) + 0.5 * interp(ac, 2 * lag)) * tempoPrior(b);
    if (s > coarse.score) coarse = { bpm: b, score: s };
  }

  const sm = smooth(env, 1.5);
  const refine = (center) => {
    let best = { bpm: center, score: -1, phase: 0 };
    for (let b = center - 1.5; b <= center + 1.5; b += 0.02) {
      const r = bestPhase(sm, (fps * 60) / b, 1);
      if (r.score > best.score) best = { bpm: b, ...r };
    }
    // passo fino em torno do melhor
    const c = best.bpm;
    for (let b = c - 0.03; b <= c + 0.03; b += 0.005) {
      const r = bestPhase(sm, (fps * 60) / b, 0.25);
      if (r.score > best.score) best = { bpm: b, ...r };
    }
    return best;
  };

  // Resolve metade/dobro: a grade certa cai nos ataques fortes (bumbo/caixa);
  // a grade no dobro também pega contratempos fracos e tem média menor.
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
  const confidence = ratio > 2.2 ? 'alta' : ratio > 1.5 ? 'média' : 'baixa';

  return { bpm: best.bpm, firstBeat: best.phase / fps, confidence, ratio };
}

// Qual dos tempos do compasso é o "1". Pistas: bumbo (grave da bateria) e,
// com peso maior, os ataques do baixo isolado — o baixo costuma marcar a cabeça do compasso.
export function estimateDownbeat(envs, fps, bpm, firstBeat, beatsPerBar = 4) {
  const period = (fps * 60) / bpm;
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
    means.forEach((m, k) => (totals[k] += (weight * m) / tot));
  }
  let best = 0;
  for (let k = 1; k < beatsPerBar; k++) if (totals[k] > totals[best]) best = k;
  return best;
}

// Instante em que a música começa de fato (primeiro trecho acima de ~-26 dB do pico).
export function firstSoundTime(x, sr) {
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
  return idx < 0 ? 0 : (idx * hop) / sr;
}

// Análise completa: x = áudio usado pro andamento (de preferência a bateria isolada);
// bass (opcional) = baixo isolado, mesma taxa, ajuda a achar o tempo 1.
export function analyzeBeat(x, sr, { beatsPerBar = 4, bass = null } = {}) {
  const { full, low, fps } = onsetEnvelopes(x, sr);
  if (full.length < fps * 4) return null; // trecho curto demais
  const t = estimateTempo(full, fps);
  // compensa o atraso da janela de análise (o ataque é marcado no meio da janela)
  const firstBeat = t.firstBeat + FFT_N / 2 / sr;
  const bassEnv = bass ? onsetEnvelopes(bass, sr).full : null;
  const downbeat = estimateDownbeat(
    [
      { env: low, weight: 1 },
      { env: bassEnv, weight: 2 },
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
    confidence: t.confidence,
  };
}
