// Escolha de corda/casa e geração da tablatura (texto).

// Cordas da mais grave para a mais aguda, em números MIDI.
export const TUNINGS = {
  standard: { label: 'Padrão 5 cordas (B E A D G)', strings: [23, 28, 33, 38, 43], names: ['B', 'E', 'A', 'D', 'G'] },
  'half-down': { label: 'Meio tom abaixo (Bb Eb Ab Db Gb)', strings: [22, 27, 32, 37, 42], names: ['Bb', 'Eb', 'Ab', 'Db', 'Gb'] },
  'drop-a': { label: 'Drop A (A E A D G)', strings: [21, 28, 33, 38, 43], names: ['A', 'E', 'A', 'D', 'G'] },
  'four-standard': { label: '4 cordas padrão (E A D G)', strings: [28, 33, 38, 43], names: ['E', 'A', 'D', 'G'] },
};

const MAX_FRET = 24;

function candidates(midi, tuning) {
  const out = [];
  tuning.strings.forEach((open, s) => {
    const f = midi - open;
    if (f >= 0 && f <= MAX_FRET) out.push({ s, f });
  });
  return out;
}

// Custo de tocar a posição isoladamente: casas muito agudas custam mais.
const posCost = (c) => (c.f > 12 ? (c.f - 12) * 0.25 : 0) + c.f * 0.02;

// Custo de ir de uma posição para outra (deslocamento de mão + troca de corda).
function moveCost(a, b) {
  let cost = Math.abs(a.s - b.s) * 0.3;
  if (a.f === 0 || b.f === 0) return cost + 0.4; // corda solta: mão livre
  const d = Math.abs(a.f - b.f);
  cost += d * 0.5;
  if (d > 4) cost += (d - 4) * 1.5; // fora da "caixa" de 4 casas = mudança de posição
  return cost;
}

// Viterbi: escolhe a sequência de posições com menor custo total.
// Notas fora da extensão do instrumento recebem null.
export function assignPositions(notes, tuning) {
  const result = new Array(notes.length).fill(null);
  let i = 0;
  while (i < notes.length) {
    if (!candidates(notes[i].midi, tuning).length) {
      i++;
      continue;
    }
    // trecho contínuo de notas tocáveis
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

const COL = 4; // largura de cada nota na tab

export function renderTab(notes, tuning, { title = '', perLine = 16 } = {}) {
  const positions = assignPositions(notes, tuning);
  const nStr = tuning.strings.length;
  const labelW = Math.max(...tuning.names.map((n) => n.length));
  const out = [];
  if (title) out.push(title);
  out.push(`Afinação: ${tuning.label}`);
  out.push('Sequência de notas (sem ritmo). Tempos exatos na lista de notas. ? = fora da extensão do baixo.');
  out.push('');

  for (let start = 0; start < notes.length; start += perLine) {
    const idx = [];
    for (let k = start; k < Math.min(start + perLine, notes.length); k++) idx.push(k);

    let names = ' '.repeat(labelW + 1);
    const rows = Array.from({ length: nStr }, () => '');
    for (const k of idx) {
      names += ' ' + notes[k].name.padEnd(COL - 1);
      const p = positions[k];
      for (let s = 0; s < nStr; s++) {
        let token = '';
        if (p && p.s === s) token = String(p.f);
        else if (!p && s === nStr - 1) token = '?';
        rows[s] += '-' + token.padEnd(COL - 1, '-');
      }
    }
    out.push(names.trimEnd());
    // imprime da corda mais aguda (topo) para a mais grave
    for (let s = nStr - 1; s >= 0; s--) {
      out.push(`${tuning.names[s].padEnd(labelW)}|${rows[s]}-|`);
    }
    out.push('');
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------------
// Guitarra (polifônica): notas que começam juntas formam um "evento" (acorde ou nota
// solta). Cada evento recebe uma combinação de cordas/casas e o Viterbi escolhe a
// sequência que exige menos deslocamento da mão.
export const GUITAR_TUNINGS = {
  standard: { label: 'Padrão (E A D G B E)', strings: [40, 45, 50, 55, 59, 64], names: ['E', 'A', 'D', 'G', 'B', 'e'] },
  'half-down': { label: 'Meio tom abaixo (Eb Ab Db Gb Bb Eb)', strings: [39, 44, 49, 54, 58, 63], names: ['Eb', 'Ab', 'Db', 'Gb', 'Bb', 'eb'] },
  'drop-d': { label: 'Drop D (D A D G B E)', strings: [38, 45, 50, 55, 59, 64], names: ['D', 'A', 'D', 'G', 'B', 'e'] },
};
const G_MAX_FRET = 22;

export function groupEvents(notes, tol = 0.04) {
  const sorted = [...notes].sort((a, b) => a.start - b.start || a.midi - b.midi);
  const events = [];
  for (const n of sorted) {
    const last = events[events.length - 1];
    if (last && n.start - last.start <= tol) {
      if (!last.notes.some((m) => m.midi === n.midi)) last.notes.push(n);
    } else events.push({ start: n.start, notes: [n] });
  }
  return events;
}

// Melhores combinações (até `keep`) para um evento
function eventOptions(evNotes, tuning, keep = 6) {
  const nStr = tuning.strings.length;
  let notes = [...evNotes].sort((a, b) => a.midi - b.midi);
  while (true) {
    const opts = [];
    const used = new Array(nStr).fill(false);
    const cur = [];
    const dfs = (i) => {
      if (opts.length > 400) return;
      if (i === notes.length) {
        const fr = cur.filter((c) => c.f > 0).map((c) => c.f);
        const span = fr.length ? Math.max(...fr) - Math.min(...fr) : 0;
        if (span > 5) return;
        const pos = fr.length ? Math.min(...fr) : 0;
        const cost = cur.reduce((s, c) => s + posCost(c), 0) + (span > 3 ? (span - 3) * 1.2 : 0) + pos * 0.05;
        opts.push({ assign: cur.map((c) => ({ ...c })), cost, pos });
        return;
      }
      const m = notes[i].midi;
      for (let s = 0; s < nStr; s++) {
        if (used[s]) continue;
        const f = m - tuning.strings[s];
        if (f < 0 || f > G_MAX_FRET) continue;
        // notas mais agudas em cordas mais agudas (ordem natural do acorde)
        if (cur.length && s < cur[cur.length - 1].s) continue;
        used[s] = true;
        cur.push({ s, f, midi: m });
        dfs(i + 1);
        cur.pop();
        used[s] = false;
      }
    };
    dfs(0);
    if (opts.length) {
      opts.sort((a, b) => a.cost - b.cost);
      return { notes, options: opts.slice(0, keep) };
    }
    if (notes.length <= 1) return { notes: [], options: [] };
    // impossível: tira a nota mais fraca (ou a mais grave fora da extensão)
    const weakest = notes.reduce((w, n) => ((n.velocity ?? 1) < (w.velocity ?? 1) ? n : w), notes[0]);
    notes = notes.filter((n) => n !== weakest);
  }
}

export function assignGuitar(notes, tuning) {
  const events = groupEvents(notes);
  const opt = events.map((e) => eventOptions(e.notes.slice(0, 8), tuning));
  const idx = opt.map((o, i) => (o.options.length ? i : -1)).filter((i) => i >= 0);
  const choice = new Array(events.length).fill(null);
  if (!idx.length) return { events, choice };
  let cost = opt[idx[0]].options.map((o) => o.cost);
  const back = [];
  for (let k = 1; k < idx.length; k++) {
    const A = opt[idx[k - 1]].options, B = opt[idx[k]].options;
    const gap = events[idx[k]].start - events[idx[k - 1]].start;
    const nc = [], nb = [];
    for (const b of B) {
      let best = Infinity, arg = 0;
      A.forEach((a, ai) => {
        const d = Math.abs(a.pos - b.pos);
        let mv = d * 0.4 + (d > 4 ? (d - 4) * 1.2 : 0);
        if (a.pos === 0 || b.pos === 0) mv = 0.4;
        if (gap > 1.5) mv *= 0.3; // pausa longa: dá tempo de mudar de posição
        const v = cost[ai] + mv;
        if (v < best) { best = v; arg = ai; }
      });
      nc.push(best + b.cost);
      nb.push(arg);
    }
    cost = nc;
    back.push(nb);
  }
  let j = cost.indexOf(Math.min(...cost));
  for (let k = idx.length - 1; k >= 0; k--) {
    choice[idx[k]] = opt[idx[k]].options[j].assign;
    if (k > 0) j = back[k - 1][j];
  }
  return { events, choice };
}

export function renderGuitarTab(notes, tuning, { title = '', perLine = 16, chordAt = null } = {}) {
  const { events, choice } = assignGuitar(notes, tuning);
  const nStr = tuning.strings.length;
  const labelW = Math.max(...tuning.names.map((n) => n.length));
  const out = [];
  if (title) out.push(title);
  out.push(`Afinação: ${tuning.label}`);
  out.push('Sequência de ataques (sem ritmo). Notas tocadas juntas ficam na mesma coluna.');
  out.push('');
  const cols = events.map((e, i) => {
    const a = choice[i] || [];
    const cells = Array.from({ length: nStr }, (_, s) => {
      const c = a.find((x) => x.s === s);
      return c ? String(c.f) : '';
    });
    const w = Math.max(1, ...cells.map((c) => c.length)) + 1;
    const top = chordAt ? chordAt(e.start) || '' : '';
    return { cells, w: Math.max(w, top.length + 1), top };
  }).filter((c) => c.cells.some((x) => x));
  for (let i = 0; i < cols.length; i += perLine) {
    const part = cols.slice(i, i + perLine);
    if (chordAt) {
      let line = ' '.repeat(labelW + 1);
      let last = null;
      for (const c of part) {
        const t = c.top && c.top !== last ? c.top : '';
        if (c.top) last = c.top;
        line += t.padEnd(c.w + 1);
      }
      if (line.trim()) out.push(line.trimEnd());
    }
    for (let s = nStr - 1; s >= 0; s--) {
      let row = '';
      for (const c of part) row += '-' + c.cells[s].padEnd(c.w, '-');
      out.push(`${tuning.names[s].padEnd(labelW)}|${row}-|`);
    }
    out.push('');
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------------
// Tablatura no tempo: compassos da grade do BPM, cada nota na sua semicolcheia.
// beats: [{ t, down }] (clickPlan sem contagem); posOf(nota) → { s, f } | null
export function timedTabLayout(notes, posOf, beats, { sub = 4 } = {}) {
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
    // tempo da grade antes da nota (busca binária)
    let lo = 0, hi = beats.length - 1;
    if (n.start < beats[0].t) continue;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (beats[mid].t <= n.start) lo = mid;
      else hi = mid - 1;
    }
    let k = lo;
    let s = Math.round(((n.start - beats[k].t) / P) * sub);
    if (s >= sub) { k++; s = 0; }
    if (k >= beats.length) continue;
    const bar = bars[barOfBeat[k]];
    bar.notes.push({ slot: (k - bar.first) * sub + s, s: p.s, f: p.f, note: n });
  }
  return bars;
}

export function renderTimedTab(bars, tuning, { title = '', chordAt = null, barsPerLine = 2, sub = 4 } = {}) {
  const nStr = tuning.strings.length;
  const labelW = Math.max(...tuning.names.map((n) => n.length));
  const out = [];
  if (title) out.push(title);
  out.push(`Afinação: ${tuning.label}`);
  out.push(`Tablatura no tempo: cada posição é uma ${sub === 4 ? 'semicolcheia' : `1/${sub} de tempo`}; | separa os compassos.`);
  out.push('');
  // só do 1º ao último compasso com nota
  let a = bars.findIndex((b) => b.notes.length);
  let z = bars.length - 1;
  while (z > a && !bars[z].notes.length) z--;
  if (a < 0) return out.join('\n');
  const W = 3;
  for (let i = a; i <= z; i += barsPerLine) {
    const group = bars.slice(i, Math.min(z + 1, i + barsPerLine));
    let chordLine = ' '.repeat(labelW + 1);
    let numLine = ' '.repeat(labelW + 1);
    const rows = Array.from({ length: nStr }, () => '');
    let lastChord = null;
    for (const [gi, bar] of group.entries()) {
      const cells = Array.from({ length: bar.slots }, () => new Array(nStr).fill(''));
      for (const x of bar.notes) if (x.slot < bar.slots) cells[x.slot][x.s] = String(x.f);
      numLine += String(i + gi - a + 1).padEnd(bar.slots * W + 1);
      let cl = '';
      for (let sl = 0; sl < bar.slots; sl++) {
        const t = bar.start + ((bar.end - bar.start) * sl) / bar.slots;
        const name = chordAt ? chordAt(t) : null;
        if (name && name !== lastChord && cl.length <= sl * W) {
          cl = cl.padEnd(sl * W) + name;
          lastChord = name;
        }
        for (let s = 0; s < nStr; s++) rows[s] += '-' + (cells[sl][s] || '').padEnd(W - 1, '-');
      }
      chordLine += cl.padEnd(bar.slots * W).slice(0, bar.slots * W) + ' ';
      for (let s = 0; s < nStr; s++) rows[s] += '|';
    }
    if (chordAt && chordLine.trim()) out.push(chordLine.trimEnd());
    out.push(numLine.trimEnd());
    for (let s = nStr - 1; s >= 0; s--) out.push(`${tuning.names[s].padEnd(labelW)}|${rows[s]}`);
    out.push('');
  }
  return out.join('\n');
}
