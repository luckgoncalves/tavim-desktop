// Web Worker (módulo): recebe os WAV dos stems, decodifica, roda a análise e
// devolve tudo pronto pra tela — cifra, tablatura, notas, BPM, MIDI e click.
import { decodeWav, encodeWav } from './engine/wav.js';
import { runAnalysis, SR } from './engine/pipeline.js';
import { TUNINGS, assignPositions, timedTabLayout, renderTimedTab } from './engine/tab.js';
import { renderChordSheet, chordLabel, useFlats } from './engine/chords.js';
import { writeMidi, GM } from './engine/midi.js';
import { clickPlan, renderClick } from './engine/click.js';

const phase = (p) => self.postMessage({ type: 'phase', phase: p });

// Grade de tempos pra cifra/tab. Com BPM usa o click; sem BPM, cai num 0,5 s fixo.
function beatsFor(beat, duration) {
  if (beat) return clickPlan({ ...beat, countIn: false, musicStart: 0, duration }).beats;
  const out = [];
  let i = 0;
  for (let t = 0; t < duration; t += 0.5, i++) out.push({ t, down: i % 4 === 0 });
  return out;
}

async function analyze(stemsBuffers) {
  phase('decode');
  const stems = {};
  for (const [name, buf] of Object.entries(stemsBuffers)) {
    try { stems[name] = decodeWav(buf); } catch (e) { console.warn('decode', name, e); }
  }

  const result = await runAnalysis(stems, phase);
  const beat = result.beat || null;
  const duration = result.durationSec;
  const beats = beatsFor(beat, duration);
  const beatsPerBar = beat?.beatsPerBar || 4;

  // Cifra
  const keyStr = result.key ? `${result.key.short} (${result.key.name})` : null;
  const flats = useFlats(result.key);
  const cifraText = renderChordSheet(result.chords || [], beats, { key: keyStr, flats, beatsPerBar });

  // Tablatura (baixo 5 cordas padrão), com o acorde do momento por cima
  const tuning = TUNINGS.standard;
  const positions = assignPositions(result.notes, tuning);
  const posMap = new Map();
  result.notes.forEach((n, i) => posMap.set(n, positions[i]));
  const chordAt = result.chords?.length
    ? (t) => { const c = result.chords.find((x) => t >= x.start && t < x.end); return c ? chordLabel(c, { flats }) : null; }
    : null;
  const bars = timedTabLayout(result.notes, (n) => posMap.get(n), beats);
  const tabText = renderTimedTab(bars, tuning, { chordAt });

  // MIDI do baixo (alinhado à grade)
  const pad = beat ? clickPlan({ ...beat, duration }).pad : 0;
  const midi = writeMidi(
    [{ name: 'Baixo', notes: result.notes, program: GM.bass, channel: 0 }],
    { bpm: beat?.bpm || 120, beatsPerBar, offsetSec: pad }
  );

  // Click (metrônomo) alinhado — só se tiver BPM
  let click = null;
  if (beat) {
    const plan = clickPlan({ ...beat, duration });
    click = encodeWav([renderClick(plan, duration, SR)], SR);
  }

  const payload = {
    type: 'done',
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
    midi: midi.buffer,
    click,
  };
  const transfer = [midi.buffer];
  if (click) transfer.push(click);
  self.postMessage(payload, transfer);
}

self.onmessage = async (e) => {
  if (e.data?.type !== 'analyze') return;
  try {
    await analyze(e.data.stems);
  } catch (err) {
    console.error(err);
    self.postMessage({ type: 'error', error: err?.message || String(err) });
  }
};
