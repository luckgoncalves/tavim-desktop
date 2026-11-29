// Detecção de tonalidade e afinação de referência. Puro JS (worker, página ou Node).
//
// Cromagrama (energia de cada uma das 12 notas ao longo da música) + histograma das
// notas do baixo (que marcam a tônica) comparados com os perfis de Krumhansl–Kessler
// dos 24 tons. Maior correlação = tom mais provável.
import { fft } from './beat.js';

// Perfis de Krumhansl–Kessler
const PROFILE_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const PROFILE_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

// Grafia usada no meio musical brasileiro (bemóis/sustenidos mais comuns por tom)
const MAJOR_SHORT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const MINOR_SHORT = ['Cm', 'C#m', 'Dm', 'Ebm', 'Em', 'Fm', 'F#m', 'Gm', 'G#m', 'Am', 'Bbm', 'Bm'];
const MAJOR_PT = ['Dó', 'Ré♭', 'Ré', 'Mi♭', 'Mi', 'Fá', 'Fá#', 'Sol', 'Lá♭', 'Lá', 'Si♭', 'Si'];
const MINOR_PT = ['Dó', 'Dó#', 'Ré', 'Mi♭', 'Mi', 'Fá', 'Fá#', 'Sol', 'Sol#', 'Lá', 'Si♭', 'Si'];

export function keyLabel(tonic, mode) {
  const minor = mode === 'minor';
  return {
    tonic,
    mode,
    short: (minor ? MINOR_SHORT : MAJOR_SHORT)[tonic],
    name: `${(minor ? MINOR_PT : MAJOR_PT)[tonic]} ${minor ? 'menor' : 'maior'}`,
  };
}

// Relativo: Sol maior ↔ Mi menor
export const relativeOf = (tonic, mode) =>
  mode === 'major' ? keyLabel((tonic + 9) % 12, 'minor') : keyLabel((tonic + 3) % 12, 'major');

export const ALL_KEYS = [
  ...MAJOR_SHORT.map((_, i) => keyLabel(i, 'major')),
  ...MINOR_SHORT.map((_, i) => keyLabel(i, 'minor')),
];

// Cromagrama de um sinal mono. Reduz pra ~11 kHz e usa a faixa de ~60 Hz a 2,1 kHz.
export function chroma(x, sr) {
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
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const kMin = Math.ceil((60 * N) / rate);
  const kMax = Math.min(N / 2 - 1, Math.floor((2100 * N) / rate));
  // cada faixa da FFT pertence a uma nota; faixas entre duas notas pesam menos
  const pc = new Int8Array(kMax + 1);
  const w = new Float32Array(kMax + 1);
  for (let k = kMin; k <= kMax; k++) {
    const midi = 69 + 12 * Math.log2((k * rate) / N / 440);
    const r = Math.round(midi);
    pc[k] = ((r % 12) + 12) % 12;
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
  const gate = sorted[Math.floor(sorted.length * 0.2)] || 0; // ignora os 20% mais silenciosos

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
    // cada trecho vota com o mesmo peso (partes altas não dominam)
    let sum = 0;
    for (let p = 0; p < 12; p++) sum += frame[p];
    if (sum > 0) for (let p = 0; p < 12; p++) out[p] += frame[p] / sum;
  }
  return Array.from(out);
}

// Tempo de cada nota do baixo por classe de nota (Dó..Si)
export function bassHistogram(notes) {
  const h = new Array(12).fill(0);
  for (const n of notes || []) h[((n.midi % 12) + 12) % 12] += n.duration || 0;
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

const normalize = (v) => {
  const s = v.reduce((a, b) => a + b, 0);
  return s > 0 ? v.map((x) => x / s) : v.map(() => 0);
};

// Onde a música "repousa": tempo da nota no baixo + 1ª e última nota do baixo (músicas
// costumam abrir e fechar na tônica). Decide entre um tom maior e o relativo menor,
// que usam exatamente as mesmas notas.
function tonicEvidence(pc, bassHist, notes, chromaVec) {
  let e = 0;
  const bs = bassHist ? bassHist.reduce((a, b) => a + b, 0) : 0;
  if (bs) e += bassHist[pc] / bs;
  const cs = chromaVec ? chromaVec.reduce((a, b) => a + b, 0) : 0;
  if (cs) e += (0.5 * chromaVec[pc]) / cs;
  const firm = (notes || []).filter((n) => n.duration >= 0.2);
  if (firm.length) {
    const pcOf = (n) => ((n.midi % 12) + 12) % 12;
    if (pcOf(firm[firm.length - 1]) === pc) e += 0.3;
    if (pcOf(firm[0]) === pc) e += 0.15;
  }
  return e;
}

// chromaVec (cromagrama da música) e/ou notes (notas do baixo); qualquer um pode faltar
export function detectKey(chromaVec, notes = null) {
  const bassHist = notes?.length ? bassHistogram(notes) : null;
  const c = chromaVec ? normalize(chromaVec) : new Array(12).fill(0);
  const b = bassHist ? normalize(bassHist) : null;
  const v = b ? c.map((x, i) => x + (chromaVec ? 0.6 : 1) * b[i]) : c;
  if (v.every((x) => x === 0)) return null;

  const ranking = [];
  for (let t = 0; t < 12; t++) {
    const rot = (prof) => prof.map((_, i) => prof[(i - t + 12) % 12]);
    ranking.push({ tonic: t, mode: 'major', score: pearson(v, rot(PROFILE_MAJOR)) });
    ranking.push({ tonic: t, mode: 'minor', score: pearson(v, rot(PROFILE_MINOR)) });
  }
  ranking.sort((x, y) => y.score - x.score);
  // desempate maior × relativo menor pelo repouso na tônica
  {
    const top = ranking[0];
    const r = relativeOf(top.tonic, top.mode);
    const ri = ranking.findIndex((x) => x.tonic === r.tonic && x.mode === r.mode);
    if (ri > 0 && top.score - ranking[ri].score < 0.12 &&
        tonicEvidence(r.tonic, bassHist, notes, chromaVec) > tonicEvidence(top.tonic, bassHist, notes, chromaVec) + 0.05) {
      const [rel] = ranking.splice(ri, 1);
      ranking.unshift(rel);
    }
  }
  const best = ranking[0];
  const rel = relativeOf(best.tonic, best.mode);
  // a dúvida comum é com o relativo; a confiança compara com o melhor tom que NÃO é o relativo
  const other = ranking.find((r, i) => i > 0 && !(r.tonic === rel.tonic && r.mode === rel.mode));
  const relScore = ranking.find((r) => r.tonic === rel.tonic && r.mode === rel.mode).score;
  const margin = best.score - other.score;
  const relClose = Math.abs(best.score - relScore) < 0.06;
  let confidence = margin > 0.08 ? 'alta' : margin > 0.035 ? 'média' : 'baixa';
  if (!chromaVec && confidence === 'alta') confidence = 'média'; // só com o baixo: menos certeza
  if (relClose && confidence === 'alta') confidence = 'média'; // pode ser o relativo

  return {
    ...keyLabel(best.tonic, best.mode),
    confidence,
    score: +best.score.toFixed(3),
    relative: { ...rel, close: relClose },
    alternatives: ranking.slice(1, 4).map((r) => ({ ...keyLabel(r.tonic, r.mode), score: +r.score.toFixed(3) })),
  };
}

// Afinação de referência a partir do desvio (cents) das notas do baixo, ponderado pela duração
export function tuningFromNotes(notes) {
  const items = (notes || []).filter((n) => Number.isFinite(n.cents) && n.duration > 0.08);
  if (items.length < 8) return null;
  const sorted = items.map((n) => [n.cents, n.duration]).sort((a, b) => a[0] - b[0]);
  const total = sorted.reduce((s, [, d]) => s + d, 0);
  let acc = 0, median = 0;
  for (const [c, d] of sorted) {
    acc += d;
    if (acc >= total / 2) {
      median = c;
      break;
    }
  }
  return { cents: Math.round(median), hz: Math.round(440 * 2 ** (median / 1200) * 10) / 10 };
}
