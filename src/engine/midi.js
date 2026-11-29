// Arquivo MIDI (SMF tipo 1) a partir de notas { midi, start, duration, velocity? } em segundos.
// tracks: [{ name, notes, program (0–127, GM), channel (0–15; 9 = bateria) }]

const vlq = (n) => {
  const bytes = [n & 0x7f];
  while ((n >>= 7)) bytes.unshift((n & 0x7f) | 0x80);
  return bytes;
};
const str = (s) => [...new TextEncoder().encode(s)];
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n) => [(n >>> 8) & 255, n & 255];

export function writeMidi(tracks, { bpm = 120, beatsPerBar = 4, offsetSec = 0 } = {}) {
  const PPQ = 480;
  const tick = (sec) => Math.max(0, Math.round(((sec + offsetSec) * bpm * PPQ) / 60));
  const chunks = [];
  // faixa 0: andamento e compasso
  const t0 = [
    0, 0xff, 0x51, 0x03, ...u32(Math.round(60000000 / bpm)).slice(1),
    0, 0xff, 0x58, 0x04, beatsPerBar, 2, 24, 8,
    0, 0xff, 0x2f, 0x00,
  ];
  chunks.push(t0);
  for (const tr of tracks) {
    const ch = tr.channel ?? 0;
    const evs = [];
    for (const n of tr.notes) {
      if (!(n.duration > 0)) continue;
      const vel = Math.max(1, Math.min(127, Math.round((n.velocity ?? 0.8) * 127)));
      const a = tick(n.start), b = Math.max(a + 1, tick(n.start + n.duration));
      evs.push([a, 1, 0x90 | ch, n.midi, vel]);
      evs.push([b, 0, 0x80 | ch, n.midi, 0]);
    }
    evs.sort((x, y) => x[0] - y[0] || x[1] - y[1]); // note-off antes de note-on no mesmo tick
    const data = [0, 0xff, 0x03, ...vlq(str(tr.name || '').length), ...str(tr.name || '')];
    if (tr.program != null && ch !== 9) data.push(0, 0xc0 | ch, tr.program & 127);
    let last = 0;
    for (const [t, , st, d1, d2] of evs) {
      data.push(...vlq(t - last), st, d1, d2);
      last = t;
    }
    data.push(0, 0xff, 0x2f, 0x00);
    chunks.push(data);
  }
  const out = [...str('MThd'), ...u32(6), ...u16(1), ...u16(chunks.length), ...u16(PPQ)];
  for (const c of chunks) out.push(...str('MTrk'), ...u32(c.length), ...c);
  return new Uint8Array(out);
}

// Programas General MIDI usados
export const GM = { bass: 33, guitar: 25, piano: 0, vocals: 52, other: 48 };
