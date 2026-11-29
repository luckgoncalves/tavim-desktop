// Front do Tavim — APIs globais do Tauri (withGlobalTauri).
const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
let audioPath = null;
let modelPath = null;

function refresh() { $("run").disabled = !(audioPath && modelPath); }

// Modelo embutido (sem precisar escolher)
(async () => {
  try {
    const p = await invoke("default_model");
    if (p) {
      modelPath = p;
      $("modelName").textContent = "modelo embutido";
      $("pickModel").textContent = "Trocar modelo";
      refresh();
    }
  } catch (_) {}
})();

$("pickAudio").addEventListener("click", async () => {
  const p = await invoke("pick_file", { kind: "audio" });
  if (p) { audioPath = p; $("audioName").textContent = p.split("/").pop(); refresh(); }
});
$("pickModel").addEventListener("click", async () => {
  const p = await invoke("pick_file", { kind: "model" });
  if (p) { modelPath = p; $("modelName").textContent = p.split("/").pop(); refresh(); }
});

// ---- Separação (progresso) -------------------------------------------------
const PT = { stems: "separando faixas", "refine:drums": "refino da bateria", "refine:bass": "refino do baixo", "refine:other": "refino do outros", "refine:vocals": "refino da voz" };
const label = (n) => PT[n] || n;

function onProgress(ev) {
  const p = ev.payload;
  if (p.type === "loading") $("status").textContent = "carregando modelo…";
  else if (p.type === "stage") {
    $("status").textContent = `${label(p.name)} — ${p.current}/${p.total}`;
    $("fill").style.width = `${Math.round((p.current / p.total) * 100)}%`;
  } else if (p.type === "done") $("log").textContent += `${label(p.name)}: ${p.secs.toFixed(1)}s\n`;
  else if (p.type === "info") $("log").textContent += `${p.msg}\n`;
}
listen("progress", onProgress);

$("run").addEventListener("click", async () => {
  const refine = [...document.querySelectorAll(".opts input[type=checkbox]")].filter((c) => c.checked && c.value).map((c) => c.value);
  const cpu = $("cpu").checked;
  $("run").disabled = true;
  $("log").textContent = "";
  $("fill").style.width = "0%";
  $("status").textContent = "iniciando…";
  $("progressCard").classList.remove("hidden");
  try {
    const res = await invoke("run_separation", { input: audioPath, model: modelPath, refine, cpu });
    showResults(res);
  } catch (e) {
    $("status").textContent = "erro";
    $("log").textContent += `erro: ${e}\n`;
    $("run").disabled = false;
  }
});

// ---- Mostra a tela de resultado -------------------------------------------
function showResults(res) {
  $("songTitle").textContent = (audioPath ? audioPath.split("/").pop() : "Música").replace(/\.[^.]+$/, "");
  $("setupCard").classList.add("hidden");
  $("progressCard").classList.add("hidden");
  $("appHeader").hidden = false;
  $("resultsLayout").classList.remove("hidden");
  if (window.Mixer) window.Mixer.load(res.stems, { onTime: onPlayTime });
  startAnalysis(res.stems);
}

$("newSong").addEventListener("click", () => location.reload());

// ---- Análise ---------------------------------------------------------------
let analysisWorker = null;
let AN = null;           // payload da análise
let barEls = [];         // [{el, start, end}]
let curBar = -1;

function getWorker() {
  if (!analysisWorker) {
    analysisWorker = new Worker("analysis-worker.bundle.js");
    analysisWorker.onmessage = onAnalysis;
    analysisWorker.onerror = (e) => setAnStatus("erro no worker: " + (e.message || e.filename || "desconhecido"), true);
  }
  return analysisWorker;
}
const AN_PHASES = { decode: "lendo as faixas", beat: "andamento (BPM)", notes: "notas do baixo", key: "tonalidade", chords: "cifra" };
function setAnStatus(t, err) { const el = $("anStatus"); el.hidden = false; el.textContent = t; el.classList.toggle("err", !!err); }

async function startAnalysis(stems) {
  if (!stems.some((s) => s.name === "bass")) { setAnStatus("não há faixa de baixo pra analisar", true); return; }
  setAnStatus("preparando…");
  try {
    const buffers = {};
    const transfer = [];
    for (const s of stems) {
      const buf = await (await fetch(convertFileSrc(s.path))).arrayBuffer();
      buffers[s.name] = buf;
      transfer.push(buf);
    }
    getWorker().postMessage({ type: "analyze", stems: buffers }, transfer);
  } catch (e) {
    setAnStatus("erro ao ler as faixas: " + e, true);
  }
}

function onAnalysis(ev) {
  const m = ev.data;
  if (m.type === "phase") return setAnStatus(AN_PHASES[m.phase] || m.phase);
  if (m.type === "error") return setAnStatus("erro: " + m.error, true);
  if (m.type === "done") renderAnalysis(m);
}

const chip = (label, value, cls) => `<span class="chip ${cls || ""}">${label} <b>${value}</b></span>`;

function renderAnalysis(m) {
  AN = m;
  $("anStatus").hidden = true;

  // chips no cabeçalho
  const chips = [];
  if (m.key) chips.push(`<span class="chip accent">Tom ${m.key.short}</span>`);
  if (m.bpm) chips.push(`<span class="chip">${Math.round(m.bpm)} BPM · ${m.beatsPerBar || 4}/4</span>`);
  if (m.tuningRef) chips.push(`<span class="chip">Afinação ${m.tuningRef.hz} Hz</span>`);
  chips.push(`<span class="chip">${m.notes.length} notas</span>`);
  $("headChips").innerHTML = chips.join("");

  renderCifra(m);
  $("tabPre").textContent = m.tabText || "(sem tablatura)";
  renderNotas(m.notes);
  renderExport(m);
}

function renderCifra(m) {
  const box = $("cifraBars");
  box.innerHTML = "";
  barEls = [];
  const bars = m.cifraBars || [];
  bars.forEach((bar, i) => {
    const end = i + 1 < bars.length ? bars[i + 1].start : m.durationSec;
    const cell = document.createElement("div");
    cell.className = "barcell";
    // acordes distintos (colapsa repetição = continuação)
    const tokens = [];
    let last = null;
    for (const c of bar.cells) { if (!c || c === "N.C.") continue; if (c !== last) tokens.push(c); last = c; }
    const names = tokens.length ? tokens.map((t) => `<span class="cn">${t}</span>`).join("") : `<span class="cn cont">·</span>`;
    cell.innerHTML = `<span class="n">${bar.num}</span>${names}`;
    cell.addEventListener("click", () => { if (window.Mixer) window.Mixer.seek(bar.start); });
    box.appendChild(cell);
    barEls.push({ el: cell, start: bar.start, end });
  });

  // desenhos de acorde
  const sbox = $("cifraShapes");
  sbox.innerHTML = "";
  for (const s of m.shapes || []) {
    const d = document.createElement("div");
    d.className = "shape";
    d.appendChild(drawShape(s.frets, s.barre));
    const b = document.createElement("b");
    b.textContent = s.label;
    d.appendChild(b);
    sbox.appendChild(d);
  }

  $("cifraTools").hidden = false;
  $("chordCount").textContent = `${(m.shapes || []).length} acordes`;
  setCifraView("bars");
}

function setCifraView(v) {
  const bars = v === "bars";
  $("viewBars").classList.toggle("active", bars);
  $("viewLyrics").classList.toggle("active", !bars);
  $("nowChord").hidden = !bars;
  $("cifraBars").hidden = !bars;
  $("shapesWrap").hidden = !bars || !$("cifraShapes").children.length;
  $("lyrSoon").hidden = bars;
}

function renderNotas(notes) {
  // agrupa notas iguais em sequência pra não virar uma lista enorme
  const groups = [];
  for (const n of notes) {
    const last = groups[groups.length - 1];
    if (last && last.name === n.name) last.count++;
    else groups.push({ name: n.name, start: n.start, count: 1 });
  }
  const distinct = new Set(notes.map((n) => n.name)).size;
  const pills = groups
    .map((g) => `<button class="notepill" data-t="${g.start.toFixed(3)}">${g.name}${g.count > 1 ? `<span class="x">×${g.count}</span>` : ""}</button>`)
    .join("");
  $("notasBox").innerHTML =
    `<div class="notes-sum">${notes.length} notas · ${distinct} distintas · ${groups.length} grupos. Clique pra pular até a nota.</div>` +
    `<div class="noteflow">${pills}</div>`;
}

function renderExport(m) {
  const menu = $("exportMenu");
  menu.innerHTML = "";
  const add = (title, sub, blob, filename) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.setAttribute("role", "menuitem");
    a.innerHTML = `<b>${title}</b><small>${sub}</small>`;
    menu.appendChild(a);
  };
  add("MIDI do baixo", "notas do baixo (.mid)", new Blob([m.midi], { type: "audio/midi" }), "baixo.mid");
  if (m.click) add("Click", "no BPM da música (.wav)", new Blob([m.click], { type: "audio/wav" }), "click.wav");
  add("Cifra", "texto (.txt)", new Blob([m.cifraText || ""], { type: "text/plain" }), "cifra.txt");
  add("Tablatura", "texto (.txt)", new Blob([m.tabText || ""], { type: "text/plain" }), "tablatura.txt");
}

// desenho do acorde (porta o shapeSvg da extensão)
function drawShape(frets, barre) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "66"); svg.setAttribute("height", "84"); svg.setAttribute("viewBox", "0 0 72 92"); svg.setAttribute("aria-hidden", "true");
  const el = (tag, a) => { const e = document.createElementNS(ns, tag); for (const k in a) e.setAttribute(k, a[k]); svg.appendChild(e); return e; };
  if (!frets) return svg;
  const fretted = frets.filter((f) => f > 0);
  const maxF = fretted.length ? Math.max(...fretted) : 0;
  const base = maxF <= 4 ? 1 : Math.min(...fretted);
  const x0 = 14, x1 = 64, y0 = 18, y1 = 86, sx = (x1 - x0) / 5, sy = (y1 - y0) / 4;
  el("line", { x1: x0, y1: y0, x2: x1, y2: y0, stroke: "#e8edf2", "stroke-width": base === 1 ? 3 : 1 });
  for (let i = 1; i <= 4; i++) el("line", { x1: x0, y1: y0 + i * sy, x2: x1, y2: y0 + i * sy, stroke: "#4b5869" });
  for (let s = 0; s < 6; s++) el("line", { x1: x0 + s * sx, y1: y0, x2: x0 + s * sx, y2: y1, stroke: "#6b7888" });
  if (base > 1) { const t = el("text", { x: 2, y: y0 + sy * 0.65, fill: "#e8edf2", "font-size": 9, "font-family": "Inter" }); t.textContent = base; }
  if (barre) {
    const strings = frets.map((f, s) => (f === barre ? s : -1)).filter((s) => s >= 0);
    if (strings.length >= 2) { const y = y0 + (barre - base + 0.5) * sy; el("rect", { x: x0 + strings[0] * sx - 4, y: y - 4, width: (strings[strings.length - 1] - strings[0]) * sx + 8, height: 8, rx: 4, fill: "#f5b041" }); }
  }
  frets.forEach((f, s) => {
    const x = x0 + s * sx;
    if (f < 0) { const t = el("text", { x: x - 3, y: y0 - 5, fill: "#8b97a6", "font-size": 9, "font-family": "Inter" }); t.textContent = "×"; }
    else if (f === 0) el("circle", { cx: x, cy: y0 - 8, r: 3, fill: "none", stroke: "#e8edf2", "stroke-width": 1.2 });
    else if (!(barre && f === barre)) el("circle", { cx: x, cy: y0 + (f - base + 0.5) * sy, r: 4.5, fill: "#f5b041" });
  });
  return svg;
}

// ---- Sincronia com o player ------------------------------------------------
function onPlayTime(t) {
  if (!AN) return;
  // compasso atual
  let idx = -1;
  for (let i = 0; i < barEls.length; i++) { if (t >= barEls[i].start && t < barEls[i].end) { idx = i; break; } }
  if (idx !== curBar) {
    if (curBar >= 0 && barEls[curBar]) barEls[curBar].el.classList.remove("now");
    if (idx >= 0 && barEls[idx]) barEls[idx].el.classList.add("now");
    curBar = idx;
  }
  // acorde atual/próximo
  const chords = AN.chordsTimed || [];
  let cur = null, next = null;
  for (let i = 0; i < chords.length; i++) {
    if (t >= chords[i].start && t < chords[i].end) { cur = chords[i]; next = chords[i + 1] || null; break; }
    if (chords[i].start > t) { next = chords[i]; break; }
  }
  $("nowCur").textContent = cur ? cur.label : "—";
  $("nowNext").textContent = next ? next.label : "—";
  const box = $("pbChordBox");
  if (cur) { box.hidden = false; $("pbChord").textContent = cur.label; } else box.hidden = true;
}

// ---- Abas + menu exportar --------------------------------------------------
$("mainTabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-p]");
  if (!b) return;
  document.querySelectorAll("#mainTabs button").forEach((t) => t.setAttribute("aria-selected", t === b));
  for (const p of ["cifra", "tab"]) $("panel" + p[0].toUpperCase() + p.slice(1)).classList.toggle("hidden", p !== b.dataset.p);
});

// Tablatura <-> Notas (mesma linha do baixo, formatos diferentes)
$("tabViews").addEventListener("click", (e) => {
  const b = e.target.closest(".seg-btn");
  if (!b) return;
  const notas = b.dataset.v === "notas";
  document.querySelectorAll("#tabViews .seg-btn").forEach((x) => x.classList.toggle("active", x === b));
  $("tabView").classList.toggle("hidden", notas);
  $("notasView").classList.toggle("hidden", !notas);
});

$("notasBox").addEventListener("click", (e) => {
  const b = e.target.closest(".notepill");
  if (b && window.Mixer) window.Mixer.seek(parseFloat(b.dataset.t));
});

$("viewBars").addEventListener("click", () => setCifraView("bars"));
$("viewLyrics").addEventListener("click", () => setCifraView("lyrics"));
$("copyCifra").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(AN?.cifraText || "");
    $("copyCifra").textContent = "Copiado!";
    setTimeout(() => ($("copyCifra").textContent = "Copiar"), 1200);
  } catch (_) {}
});

$("exportBtn").addEventListener("click", () => {
  const menu = $("exportMenu");
  const open = menu.hidden;
  menu.hidden = !open;
  $("exportBtn").setAttribute("aria-expanded", open);
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".exp-wrap")) { $("exportMenu").hidden = true; $("exportBtn").setAttribute("aria-expanded", "false"); }
});
