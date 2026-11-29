// Motor de transcrição local (monofônico) para baixo.
//
// Pipeline: filtro passa-faixa (região do baixo) -> reamostragem p/ 8 kHz ->
// detecção de pitch YIN por frame -> suavização -> segmentação em notas.
//
// Para trocar pelo backend no futuro (Demucs + Basic Pitch no Hetzner), basta
// implementar outra função com a mesma assinatura:
//   transcribe(samples: Float32Array, sampleRate: number) -> { notes, engine, durationSec }
// onde cada nota é { midi, name, start, duration, cents }.

export const CONFIG = {
  analysisRate: 8000,
  minFreq: 28, // abaixo do B0 (30,87 Hz) pra tolerar afinação baixa
  maxFreq: 450, // ~G4, casa 24 da corda G
  frameSize: 1024, // 128 ms a 8 kHz (≥ 3 ciclos do B0)
  hop: 128, // 16 ms
  yinThreshold: 0.15,
  maxAperiodicity: 0.3, // frames mais "ruidosos" que isso são descartados
  silenceRatio: 0.06, // RMS abaixo de 6% do pico = silêncio
  minNoteMs: 70,
  onsetRatio: 1.6, // salto de energia que conta como nova palhetada
  medianWindow: 5,
};

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const midiToName = (m) => `${NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;

// Funciona em qualquer contexto (página ou Web Worker): sem Web Audio.
export async function transcribe(samples, sampleRate, cfg = CONFIG) {
  const { x, rate } = preprocess(samples, sampleRate);
  const notes = transcribeSignal(x, { ...cfg, analysisRate: rate });
  return { notes, engine: 'local-yin', durationSec: samples.length / sampleRate };
}

// Voz (melodia): ~70 Hz a 1,1 kHz, análise a ~14,7 kHz, mais suavização por causa do vibrato.
export const VOICE_CONFIG = {
  minFreq: 70,
  maxFreq: 1100,
  frameSize: 1024,
  hop: 256,
  yinThreshold: 0.2,
  maxAperiodicity: 0.35,
  silenceRatio: 0.08,
  minNoteMs: 100,
  onsetRatio: 1.9,
  medianWindow: 9,
};

export function transcribeVoice(samples, sampleRate) {
  const { x, rate } = preprocess(samples, sampleRate, { low: 70, high: 1200, targetRate: 14700 });
  return transcribeSignal(x, { ...VOICE_CONFIG, analysisRate: rate }).filter((n) => n.midi >= 36 && n.midi <= 86);
}

// Biquad (RBJ cookbook), forma direta I
function biquad(x, sr, type, freq, q = 0.707) {
  const w0 = (2 * Math.PI * freq) / sr;
  const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b = type === 'lowpass'
    ? [(1 - cos) / 2, 1 - cos, (1 - cos) / 2]
    : [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2];
  const b0 = b[0] / a0, b1 = b[1] / a0, b2 = b[2] / a0, a1 = (-2 * cos) / a0, a2 = (1 - alpha) / a0;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v;
    y[i] = v;
  }
  return y;
}

// Região do baixo (25–500 Hz) e redução da taxa para ~8 kHz (44,1 k → 8,82 k; 48 k → 8 k).
export function preprocess(samples, sr, { low = 25, high = 500, targetRate = 8000 } = {}) {
  let y = biquad(samples, sr, 'highpass', low);
  y = biquad(y, sr, 'lowpass', high);
  y = biquad(y, sr, 'lowpass', high);
  const factor = Math.max(1, Math.round(sr / targetRate));
  const out = new Float32Array(Math.floor(y.length / factor));
  for (let i = 0; i < out.length; i++) out[i] = y[i * factor];
  return { x: out, rate: sr / factor };
}

// Parte pura (testável fora do navegador): sinal já em cfg.analysisRate.
export function transcribeSignal(x, cfg = CONFIG) {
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
    const rms = Math.sqrt(e / N);

    // Função diferença
    for (let tau = 1; tau <= tauMax; tau++) {
      let s = 0;
      for (let i = 0; i < W; i++) {
        const v = x[start + i] - x[start + i + tau];
        s += v * v;
      }
      d[tau] = s;
    }
    // Diferença média normalizada cumulativa (CMND)
    d[0] = 1;
    let run = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      run += d[tau];
      d[tau] = run > 0 ? (d[tau] * tau) / run : 1;
    }
    // Primeiro vale abaixo do limiar (evita erro de oitava abaixo)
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

    frames.push({ time: start / sr, rms, freq: sr / refined, ap });
    if (rms > peak) peak = rms;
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

  // Pitch contínuo (em MIDI) por frame, null quando não há nota
  const raw = frames.map((f) =>
    f.rms >= gate && f.ap <= cfg.maxAperiodicity && f.freq >= cfg.minFreq && f.freq <= cfg.maxFreq
      ? 69 + 12 * Math.log2(f.freq / 440)
      : null
  );

  // Mediana móvel para remover saltos de 1–2 frames
  const half = cfg.medianWindow >> 1;
  const pitch = raw.map((v, i) => {
    if (v === null) return null;
    const win = [];
    for (let j = Math.max(0, i - half); j <= Math.min(raw.length - 1, i + half); j++) {
      if (raw[j] !== null) win.push(raw[j]);
    }
    return median(win);
  });

  // Ataques: salto de energia em relação a ~48 ms antes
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

  // Junta pedaços da mesma nota separados por buracos curtos sem novo ataque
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
    if (duration * 1000 < cfg.minNoteMs) continue;
    const m = median(s.vals);
    const midi = Math.round(m);
    notes.push({
      midi,
      name: midiToName(midi),
      start: +frames[s.first].time.toFixed(3),
      duration: +duration.toFixed(3),
      cents: Math.round((m - midi) * 100),
    });
  }
  return notes;
}
