// Geração do click (metrônomo) alinhado à música, com acento no 1 e contagem de entrada.
// Tempos em segundos na linha do tempo da música; "pad" é o silêncio inserido antes
// de todas as faixas quando a contagem precisa começar antes do áudio.

const mod = (a, n) => ((a % n) + n) % n;

// cfg: { bpm, firstBeat, offsetMs, downbeat, beatsPerBar, countIn, musicStart, duration }
export function clickPlan(cfg) {
  const { bpm, firstBeat, offsetMs = 0, downbeat = 0, beatsPerBar = 4, countIn = true, musicStart = 0, duration } = cfg;
  const P = 60 / bpm;
  const t1 = firstBeat + offsetMs / 1000;
  const k = Math.floor(t1 / P);
  const t0 = t1 - k * P; // primeiro tempo da grade em t >= 0
  // índice j (a partir de t0) é "1" do compasso quando (j + k - downbeat) ≡ 0 (mod compasso)
  const isDown = (j) => mod(j + k - downbeat, beatsPerBar) === 0;

  let jFirst = 0;
  let pad = 0;
  if (countIn) {
    // primeiro "1" a partir de onde a música começa (tolerância de 1/4 de tempo)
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

// Renderiza o click em mono (Float32Array) com o pad já incluído no início.
export function renderClick(plan, duration, sr = 44100) {
  const total = Math.ceil((plan.pad + duration) * sr);
  const out = new Float32Array(total);
  const len = Math.round(0.045 * sr);
  for (const b of plan.beats) {
    const start = Math.round((b.t + plan.pad) * sr);
    const f = b.down ? 1600 : 1000;
    const amp = b.down ? 0.9 : 0.6;
    for (let i = 0; i < len; i++) {
      const idx = start + i;
      if (idx < 0 || idx >= total) continue;
      const t = i / sr;
      out[idx] += amp * Math.sin(2 * Math.PI * f * t) * Math.exp(-t * 90) * Math.min(1, t * 2000);
    }
  }
  return out;
}

// Tap tempo: BPM a partir dos últimos toques (ms)
export function tapTempo(times) {
  if (times.length < 2) return null;
  const recent = times.slice(-8);
  const iv = [];
  for (let i = 1; i < recent.length; i++) iv.push(recent[i] - recent[i - 1]);
  const avg = iv.reduce((a, b) => a + b, 0) / iv.length;
  return avg > 0 ? Math.round((60000 / avg) * 10) / 10 : null;
}
