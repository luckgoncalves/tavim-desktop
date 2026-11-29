// Orquestração da análise — espelha o pipeline do worker da extensão, mas lendo os
// stems que o motor Rust gerou (já a 44.1 kHz). Entrada: mapa de stems decodificados
// { drums:{left,right}, bass:{...}, other:{...}, vocals:{...}, [guitar], [piano] }.
// Saída: { notes, durationSec, key, tuning, beat, chords, engine }.
import { transcribe } from './analyzer.js';
import { analyzeBeat, firstSoundTime } from './beat.js';
import { chroma, detectKey, tuningFromNotes } from './key.js';
import { detectChords } from './chords.js';

export const SR = 44100;

const toMono = (st) => {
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

// Soma (mono) de vários stems — reconstrói a mixagem e as partes harmônicas.
function sumMono(stems, keys) {
  const list = keys.filter((k) => stems[k]).map((k) => toMono(stems[k]));
  if (!list.length) return null;
  const n = Math.max(...list.map((a) => a.length));
  const out = new Float32Array(n);
  for (const a of list) for (let i = 0; i < a.length; i++) out[i] += a[i];
  return out;
}

// stems: objeto com pelo menos "bass". onPhase('beat'|'notes'|'key'|'chords').
export async function runAnalysis(stems, onPhase = () => {}) {
  if (!stems.bass) throw new Error('Preciso do stem do baixo pra analisar.');

  const allKeys = Object.keys(stems);
  const mix = sumMono(stems, allKeys);              // mixagem = soma dos stems (alinhada)
  const musicStart = firstSoundTime(mix, SR);

  const bassMono = toMono(stems.bass);
  const drumsMono = stems.drums ? toMono(stems.drums) : null;

  // BPM / grade / tempo 1 — bateria se audível, senão a mixagem; baixo ajuda o "1"
  onPhase('beat');
  const useDrums = drumsMono ? rms(drumsMono) > 0.15 * rms(mix) : false;
  const beat = analyzeBeat(useDrums ? drumsMono : mix, SR, { bass: bassMono });

  // Notas do baixo
  onPhase('notes');
  const result = await transcribe(bassMono, SR);
  if (!result.notes.length) {
    throw new Error('Nenhuma nota de baixo detectada. Tente uma música com o baixo mais audível.');
  }

  // Tonalidade: música sem bateria + notas do baixo
  onPhase('key');
  try {
    const harm = new Float32Array(mix.length);
    for (let i = 0; i < mix.length; i++) harm[i] = mix[i] - (drumsMono ? drumsMono[i] : 0);
    result.key = detectKey(chroma(harm, SR), result.notes);
    result.tuning = tuningFromNotes(result.notes);
  } catch (e) {
    console.warn('tom:', e);
  }

  // Cifra: parte harmônica (sem bateria e sem voz) + baixo + tom
  onPhase('chords');
  try {
    const vocalsMono = stems.vocals ? toMono(stems.vocals) : null;
    const harm = new Float32Array(mix.length);
    for (let i = 0; i < mix.length; i++) {
      harm[i] = mix[i] - (drumsMono ? drumsMono[i] : 0) - (vocalsMono ? vocalsMono[i] : 0);
    }
    result.chords = detectChords(harm, SR, { beat, bassNotes: result.notes, key: result.key });
  } catch (e) {
    console.warn('cifra:', e);
  }

  result.engine = 'demucs(rust)+yin';
  result.beat = beat && { ...beat, musicStart, source: useDrums ? 'bateria' : 'mixagem' };
  return result;
}
