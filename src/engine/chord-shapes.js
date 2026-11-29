// Desenhos de acordes no violão/guitarra (E A D G B e). -1 = corda abafada.
// Acordes abertos comuns; o resto sai das formas móveis de pestana (forma de E e de A).

const OPEN = {
  '0:maj': [-1, 3, 2, 0, 1, 0], // C
  '0:7': [-1, 3, 2, 3, 1, 0],
  '0:maj7': [-1, 3, 2, 0, 0, 0],
  '0:sus4': [-1, 3, 3, 0, 1, 1],
  '2:maj': [-1, -1, 0, 2, 3, 2], // D
  '2:min': [-1, -1, 0, 2, 3, 1],
  '2:7': [-1, -1, 0, 2, 1, 2],
  '2:m7': [-1, -1, 0, 2, 1, 1],
  '2:maj7': [-1, -1, 0, 2, 2, 2],
  '2:sus4': [-1, -1, 0, 2, 3, 3],
  '7:maj': [3, 2, 0, 0, 0, 3], // G
  '7:7': [3, 2, 0, 0, 0, 1],
  '7:maj7': [3, 2, 0, 0, 0, 2],
};
// forma relativa à casa da pestana
const E_SHAPE = {
  maj: [0, 2, 2, 1, 0, 0],
  min: [0, 2, 2, 0, 0, 0],
  '7': [0, 2, 0, 1, 0, 0],
  m7: [0, 2, 0, 0, 0, 0],
  maj7: [0, -1, 1, 1, 0, -1],
  sus4: [0, 2, 2, 2, 0, 0],
  dim: [0, 1, 2, 0, -1, -1],
};
const A_SHAPE = {
  maj: [-1, 0, 2, 2, 2, 0],
  min: [-1, 0, 2, 2, 1, 0],
  '7': [-1, 0, 2, 0, 2, 0],
  m7: [-1, 0, 2, 0, 1, 0],
  maj7: [-1, 0, 2, 1, 2, 0],
  sus4: [-1, 0, 2, 2, 3, 0],
  dim: [-1, 0, 1, 2, 1, -1],
};

function movable(shape, fret) {
  return shape.map((v) => (v < 0 ? -1 : v + fret));
}

// { frets: [6], barre: casa | null }
export function guitarShape(root, quality) {
  const pc = ((root % 12) + 12) % 12;
  const open = OPEN[`${pc}:${quality}`];
  if (open) return { frets: open, barre: null };
  const fe = (pc - 4 + 12) % 12; // forma de E: tônica na 6ª corda
  const fa = (pc - 9 + 12) % 12; // forma de A: tônica na 5ª corda
  const e = E_SHAPE[quality], a = A_SHAPE[quality];
  if (!e || !a) return null;
  // casa 0 = acorde aberto (E, Em, A, Am...); senão, a pestana mais baixa
  if (fe === 0) return { frets: e, barre: null };
  if (fa === 0) return { frets: a, barre: null };
  return fe <= fa ? { frets: movable(e, fe), barre: fe } : { frets: movable(a, fa), barre: fa };
}

// SVG pequeno (diagrama vertical, 1ª corda à direita)
export function shapeSvg(shape, { w = 72, h = 92, color = '#e8edf3', accent = '#f5b041' } = {}) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', w);
  svg.setAttribute('height', h);
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('aria-hidden', 'true');
  const el = (tag, attrs) => {
    const e = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    svg.appendChild(e);
    return e;
  };
  if (!shape) return svg;
  const fretted = shape.frets.filter((f) => f > 0);
  const maxF = fretted.length ? Math.max(...fretted) : 0;
  const base = maxF <= 4 ? 1 : Math.min(...fretted); // janela de 4 casas
  const x0 = 14, x1 = w - 8, y0 = 18, y1 = h - 6;
  const sx = (x1 - x0) / 5, sy = (y1 - y0) / 4;
  // pestana/topo
  el('line', { x1: x0, y1: y0, x2: x1, y2: y0, stroke: color, 'stroke-width': base === 1 ? 3 : 1 });
  for (let i = 1; i <= 4; i++) el('line', { x1: x0, y1: y0 + i * sy, x2: x1, y2: y0 + i * sy, stroke: '#4b5869', 'stroke-width': 1 });
  for (let s = 0; s < 6; s++) el('line', { x1: x0 + s * sx, y1: y0, x2: x0 + s * sx, y2: y1, stroke: '#6b7888', 'stroke-width': 1 });
  if (base > 1) {
    const t = el('text', { x: 2, y: y0 + sy * 0.65, fill: color, 'font-size': 9, 'font-family': 'Inter, sans-serif' });
    t.textContent = `${base}`;
  }
  if (shape.barre) {
    const strings = shape.frets.map((f, s) => (f === shape.barre ? s : -1)).filter((s) => s >= 0);
    if (strings.length >= 2) {
      const y = y0 + (shape.barre - base + 0.5) * sy;
      el('rect', { x: x0 + strings[0] * sx - 4, y: y - 4, width: (strings[strings.length - 1] - strings[0]) * sx + 8, height: 8, rx: 4, fill: accent });
    }
  }
  shape.frets.forEach((f, s) => {
    const x = x0 + s * sx;
    if (f < 0) {
      const t = el('text', { x: x - 3, y: y0 - 5, fill: '#8b97a6', 'font-size': 9, 'font-family': 'Inter, sans-serif' });
      t.textContent = '×';
    } else if (f === 0) {
      el('circle', { cx: x, cy: y0 - 8, r: 3, fill: 'none', stroke: color, 'stroke-width': 1.2 });
    } else if (!(shape.barre && f === shape.barre)) {
      el('circle', { cx: x, cy: y0 + (f - base + 0.5) * sy, r: 4.5, fill: accent });
    }
  });
  return svg;
}
