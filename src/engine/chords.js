// Cifra: detecção de acordes. Puro JS (worker, página ou Node).
//
// 1. Cromagrama por quadro (energia de cada uma das 12 notas) da parte harmônica
//    (música sem bateria e sem voz).
// 2. Média por tempo do compasso (grade do BPM).
// 3. Cada tempo é comparado com moldes de acordes (maior, menor, 7, m7, 7M, sus4, dim).
// 4. Viterbi escolhe a sequência mais provável, penalizando troca a cada tempo,
//    favorecendo acordes do tom e a nota que o baixo está tocando (inversões: G/B).
import { fft } from './beat.js';

export const QUALITIES = {
  maj: { suffix: '', tones: [0, 4, 7], prior: 0 },
  min: { suffix: 'm', tones: [0, 3, 7], prior: 0 },
  '7': { suffix: '7', tones: [0, 4, 7, 10], prior: -0.08 },
  m7: { suffix: 'm7', tones: [0, 3, 7, 10], prior: -0.09 },
  maj7: { suffix: '7M', tones: [0, 4, 7, 11], prior: -0.11 },
  sus4: { suffix: 'sus4', tones: [0, 5, 7], prior: -0.06 },
  dim: { suffix: '°', tones: [0, 3, 6], prior: -0.07 },
};
const QKEYS = Object.keys(QUALITIES);

const SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
// Grafia usual: bemol em Db, Eb, Ab, Bb; sustenido em F#, C#, G#
const MIXED = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'G#', 'A', 'Bb', 'B'];

// Tons que se escrevem com bemóis (pela tônica e modo)
export function useFlats(key) {
  if (!key) return null;
  const flatMajor = [5, 10, 3, 8, 1]; // F Bb Eb Ab Db
  const flatMinor = [2, 7, 0, 5, 10, 3]; // Dm Gm Cm Fm Bbm Ebm
  return key.mode === 'minor' ? flatMinor.includes(key.tonic) : flatMajor.includes(key.tonic);
}

export function noteName(pc, flats = null) {
  const p = ((pc % 12) + 12) % 12;
  return (flats === true ? FLAT : flats === false ? SHARP : MIXED)[p];
}

export function chordLabel(c, { transpose = 0, flats = null } = {}) {
  if (!c || c.quality === 'N') return 'N.C.';
  const root = noteName(c.root + transpose, flats);
  const base = root + QUALITIES[c.quality].suffix;
  return c.bass != null && c.bass !== c.root ? `${base}/${noteName(c.bass + transpose, flats)}` : base;
}

// ---- cromagrama por quadro ------------------------------------------------------
// Reduz pra ~11 kHz, FFT 4096 (hop 1024 ≈ 93 ms), faixa 100 Hz – 2,1 kHz.
export function chromaFrames(x, sr) {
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
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const kMin = Math.ceil((100 * N) / rate);
  const kMax = Math.min(N / 2 - 1, Math.floor((2100 * N) / rate));
  const pc = new Int8Array(kMax + 1);
  const w = new Float32Array(kMax + 1);
  for (let k = kMin; k <= kMax; k++) {
    const midi = 69 + 12 * Math.log2((k * rate) / N / 440);
    const r = Math.round(midi);
    pc[k] = ((r % 12) + 12) % 12;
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
      out[fi * 12 + pc[k]] += w[k] * Math.sqrt(Math.sqrt(re[k] * re[k] + im[k] * im[k])); // compressão
    }
  }
  // tempo do centro de cada quadro
  return { data: out, energy, nFrames, hopSec: hop / rate, offsetSec: N / 2 / rate };
}

// ---- grade de tempos -------------------------------------------------------------
export function beatGrid(beat, duration) {
  if (beat?.bpm > 0) {
    const P = 60 / beat.bpm;
    let t = beat.firstBeat - Math.ceil(beat.firstBeat / P) * P;
    const out = [];
    for (; t < duration; t += P) out.push(Math.max(0, t));
    if (out[0] > 0.05) out.unshift(0);
    out.push(duration);
    return out;
  }
  const out = [];
  for (let t = 0; t < duration; t += 0.5) out.push(t);
  out.push(duration);
  return out;
}

// ---- detecção ---------------------------------------------------------------------
function templates() {
  const list = [];
  for (let root = 0; root < 12; root++) {
    for (const q of QKEYS) {
      const v = new Float32Array(12);
      QUALITIES[q].tones.forEach((t, i) => (v[(root + t) % 12] = i === 0 ? 1.15 : i === 3 ? 0.75 : 1));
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
  const set = new Set();
  const add = (deg, q) => set.add(`${(key.tonic + deg) % 12}:${q}`);
  if (key.mode === 'major') {
    [[0, 'maj'], [2, 'min'], [4, 'min'], [5, 'maj'], [7, 'maj'], [9, 'min'], [11, 'dim'],
     [7, '7'], [2, 'm7'], [4, 'm7'], [9, 'm7'], [0, 'maj7'], [5, 'maj7'], [0, 'sus4'], [7, 'sus4'], [2, 'sus4']]
      .forEach(([d, q]) => add(d, q));
  } else {
    [[0, 'min'], [2, 'dim'], [3, 'maj'], [5, 'min'], [7, 'min'], [7, 'maj'], [8, 'maj'], [10, 'maj'],
     [7, '7'], [0, 'm7'], [5, 'm7'], [3, 'maj7'], [8, 'maj7'], [10, '7'], [7, 'sus4']]
      .forEach(([d, q]) => add(d, q));
  }
  return set;
}

// Nota mais longa do baixo dentro de [a, b)
function bassPcIn(notes, a, b) {
  if (!notes?.length) return null;
  const acc = new Float32Array(12);
  for (const n of notes) {
    const s = n.start, e = n.start + n.duration;
    if (e <= a || s >= b) continue;
    acc[((n.midi % 12) + 12) % 12] += Math.min(e, b) - Math.max(s, a);
  }
  let best = -1, arg = null;
  for (let p = 0; p < 12; p++) if (acc[p] > best) { best = acc[p]; arg = p; }
  return best >= 0.25 * (b - a) ? arg : null;
}

/**
 * harm: Float32Array mono (sem bateria/voz); sr; opts { beat, bassNotes, key }
 * Retorna [{ start, end, root, quality, bass, confidence }]
 */
export function detectChords(harm, sr, { beat = null, bassNotes = null, key = null } = {}) {
  const duration = harm.length / sr;
  const cf = chromaFrames(harm, sr);
  return chordsFromChroma(cf, duration, { beat, bassNotes, key });
}

export function chordsFromChroma(cf, duration, { beat = null, bassNotes = null, key = null } = {}) {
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
  const S = T.length + 1; // + "N" (sem acorde)
  const NSTATE = T.length;
  const dia = diatonicSet(key);
  const BETA = 14; // nitidez da emissão
  const SWITCH = 2.6; // custo (log) de trocar de acorde

  const emit = (seg) => {
    const out = new Float32Array(S);
    for (let s = 0; s < T.length; s++) {
      const t = T[s];
      if (seg.silent) {
        out[s] = -BETA;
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
      out[s] = BETA * sc;
    }
    out[NSTATE] = seg.silent ? 0 : BETA * 0.45;
    return out;
  };

  // Viterbi
  let prev = emit(segs[0]);
  const back = [];
  for (let k = 1; k < segs.length; k++) {
    const e = emit(segs[k]);
    let bestPrev = -Infinity, argPrev = 0;
    for (let s = 0; s < S; s++) if (prev[s] > bestPrev) { bestPrev = prev[s]; argPrev = s; }
    const cur = new Float32Array(S);
    const bk = new Int16Array(S);
    for (let s = 0; s < S; s++) {
      const stay = prev[s];
      const sw = bestPrev - SWITCH;
      if (stay >= sw) { cur[s] = stay + e[s]; bk[s] = s; }
      else { cur[s] = sw + e[s]; bk[s] = argPrev; }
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

  // junta tempos iguais em acordes; baixo da inversão = nota mais longa do baixo no trecho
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
    if (c._s === NSTATE) return { start: r3(c.start), end: r3(c.end), root: null, quality: 'N', bass: null };
    const t = T[c._s];
    const tones = QUALITIES[t.quality].tones.map((x) => (t.root + x) % 12);
    // inversão: baixo numa nota do acorde que não é a fundamental na maior parte do trecho
    const count = new Map();
    let tot = 0;
    for (const sg of c._segs) {
      tot++;
      if (sg.bass != null) count.set(sg.bass, (count.get(sg.bass) || 0) + 1);
    }
    let bass = null;
    for (const [p, n] of count) if (n > tot / 2 && p !== t.root && tones.includes(p)) bass = p;
    // confiança: margem média sobre o 2º melhor molde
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
      confidence: +margin.toFixed(3),
    };
  });
}

const r3 = (x) => Math.round(x * 1000) / 1000;

// ---- texto da cifra ------------------------------------------------------------
// Distribui os acordes nos compassos (beats vem de clickPlan sem contagem).
export function chordBars(chords, beats) {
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

// "| G . . . | D/F# . Em . |" — 4 compassos por linha; "%" = repete o compasso anterior
export function renderChordSheet(chords, beats, { title = '', key = null, transpose = 0, capo = 0, flats = null, perLine = 4, beatsPerBar = 4 } = {}) {
  const bars = chordBars(chords, beats);
  const lbl = (c) => chordLabel(c, { transpose: transpose - capo, flats });
  const lines = [];
  if (title) lines.push(title);
  if (key) lines.push(`Tom: ${key}${capo ? ` · Capotraste na ${capo}ª casa (formas abaixo)` : ''}`);
  lines.push('');
  const cells = bars.map((bar) => {
    const toks = [];
    let lastKey = null;
    bar.beats.forEach((b) => {
      const k = b.chord ? lbl(b.chord) : 'N.C.';
      toks.push(k === lastKey ? '.' : k);
      lastKey = k;
    });
    while (toks.length < beatsPerBar && bar === bars[0]) toks.unshift(' ');
    return toks;
  });
  // compassos inteiros num acorde só mostram só o nome
  const texts = cells.map((t) => {
    const named = t.filter((x) => x !== '.' && x.trim());
    return named.length <= 1 ? named[0] || '%' : t.join(' ');
  });
  // compassos vazios (N.C.) no começo e no fim somem; no fim, "N.C." solto também
  let first = 0;
  while (first < texts.length && texts[first] === 'N.C.') first++;
  let lastBar = texts.length;
  while (lastBar > first && texts[lastBar - 1] === 'N.C.') lastBar--;
  if (lastBar > first) texts[lastBar - 1] = texts[lastBar - 1].replace(/( N\.C\.)( [.\s])*$/, '').trim() || texts[lastBar - 1];
  texts.length = lastBar;
  const w = Math.max(6, ...texts.slice(first).map((t) => t.length)) + 2;
  for (let i = first; i < texts.length; i += perLine) {
    const row = texts.slice(i, i + perLine).map((t) => ` ${t.padEnd(w - 1)}`);
    lines.push(`|${row.join('|')}|`);
  }
  return lines.join('\n').replace(/\n+$/, '') + '\n';
}

// Acordes usados (pra mostrar os desenhos), na ordem em que aparecem
export function usedChords(chords) {
  const seen = new Map();
  for (const c of chords) {
    if (c.quality === 'N') continue;
    const k = `${c.root}:${c.quality}`;
    if (!seen.has(k)) seen.set(k, { root: c.root, quality: c.quality, time: 0 });
    seen.get(k).time += c.end - c.start;
  }
  return [...seen.values()];
}

// ---- cifra com letra ---------------------------------------------------------------
// Cada linha da letra recebe os acordes que começam durante ela, posicionados sobre a
// palavra que está sendo cantada naquele momento (proporção do tempo na linha).
// Trechos sem letra viram linhas só de acordes ("[instrumental] G  D/F#  Em").
export function lyricSheet(lines, chords, label, { gap = 3 } = {}) {
  const real = chords.filter((c) => c.quality !== 'N');
  const out = [];
  const instrumental = (a, b) => {
    const cs = real.filter((c) => c.end > a + 0.2 && c.start < b - 0.2);
    if (!cs.length) return;
    const names = [];
    for (const c of cs) if (names[names.length - 1] !== label(c)) names.push(label(c));
    out.push({ start: a, end: b, instrumental: true, chords: names.join('  '), text: '' });
  };
  let t = 0;
  for (const l of [...lines].sort((x, y) => x.start - y.start)) {
    if (l.start - t > gap) instrumental(t, l.start);
    const text = l.text;
    const dur = Math.max(0.3, l.end - l.start);
    // começo de cada palavra
    const words = [];
    text.replace(/\S+/g, (w, i) => words.push(i));
    const marks = [];
    // acorde que já soava quando a linha começou
    const atStart = real.find((c) => c.start <= l.start + 0.05 && c.end > l.start + 0.05);
    if (atStart) marks.push({ pos: 0, name: label(atStart) });
    for (const c of real) {
      if (c.start <= l.start + 0.05 || c.start >= l.end) continue;
      const frac = (c.start - l.start) / dur;
      let pos = Math.round(frac * text.length);
      // encaixa no início da palavra mais próxima
      if (words.length) pos = words.reduce((b, w) => (Math.abs(w - pos) < Math.abs(b - pos) ? w : b), words[0]);
      marks.push({ pos, name: label(c) });
    }
    // monta a linha de acordes sem sobrepor nomes
    let line = '';
    for (const m of marks) {
      if (marks.indexOf(m) > 0 && m.name === marks[marks.indexOf(m) - 1].name) continue;
      const at = Math.max(m.pos, line.length ? line.length + 1 : 0);
      line = line.padEnd(at) + m.name;
    }
    out.push({ start: l.start, end: l.end, chords: line, text });
    t = l.end;
  }
  const lastEnd = real.length ? real[real.length - 1].end : t;
  if (lastEnd - t > gap) instrumental(t, lastEnd);
  return out;
}

export function lyricSheetText(rows, { title = '', key = null, capo = 0 } = {}) {
  const outLines = [];
  if (title) outLines.push(title);
  if (key) outLines.push(`Tom: ${key}${capo ? ` · Capotraste na ${capo}ª casa` : ''}`);
  outLines.push('');
  for (const r of rows) {
    if (r.instrumental) {
      outLines.push(`[${r.start < 1 ? 'Intro' : 'Instrumental'}] ${r.chords}`, '');
      continue;
    }
    if (r.chords.trim()) outLines.push(r.chords);
    outLines.push(r.text);
  }
  return outLines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
