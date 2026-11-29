// Front do Tavim — usa as APIs globais do Tauri (withGlobalTauri: true).
const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
let audioPath = null;
let modelPath = null;

function refresh() {
  $("run").disabled = !(audioPath && modelPath);
}

// Se o app traz um modelo embutido, usa ele sozinho (sem precisar escolher).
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
  if (p) {
    audioPath = p;
    $("audioName").textContent = p.split("/").pop();
    refresh();
  }
});

$("pickModel").addEventListener("click", async () => {
  const p = await invoke("pick_file", { kind: "model" });
  if (p) {
    modelPath = p;
    $("modelName").textContent = p.split("/").pop();
    refresh();
  }
});

const PT = { stems: "separando faixas", "refine:drums": "refino da bateria", "refine:bass": "refino do baixo", "refine:other": "refino do outros", "refine:vocals": "refino da voz" };
const label = (n) => PT[n] || n;

function onProgress(ev) {
  const p = ev.payload;
  if (p.type === "loading") {
    $("status").textContent = "carregando modelo…";
  } else if (p.type === "stage") {
    $("status").textContent = `${label(p.name)} — ${p.current}/${p.total}`;
    $("fill").style.width = `${Math.round((p.current / p.total) * 100)}%`;
  } else if (p.type === "done") {
    $("log").textContent += `${label(p.name)}: ${p.secs.toFixed(1)}s\n`;
  } else if (p.type === "info") {
    $("log").textContent += `${p.msg}\n`;
  }
}

function renderResults(res) {
  $("providers").textContent = res.providers;
  $("doneLine").textContent = `pronto em ${res.totalSecs.toFixed(1)}s (${(res.inputSecs / res.totalSecs).toFixed(2)}x tempo real)`;
  const box = $("stems");
  box.innerHTML = "";
  for (const s of res.stems) {
    const url = convertFileSrc(s.path);
    const row = document.createElement("div");
    row.className = "stem";
    row.innerHTML = `<span class="name">${s.name}</span><audio controls src="${url}"></audio><a href="${url}" download="${s.name}.wav">baixar</a>`;
    box.appendChild(row);
  }
  $("resultsCard").classList.remove("hidden");
}

$("run").addEventListener("click", async () => {
  const refine = [...document.querySelectorAll('.opts input[type=checkbox]')]
    .filter((c) => c.checked && c.value)
    .map((c) => c.value);
  const cpu = $("cpu").checked;

  $("run").disabled = true;
  $("log").textContent = "";
  $("fill").style.width = "0%";
  $("status").textContent = "iniciando…";
  $("progressCard").classList.remove("hidden");
  $("resultsCard").classList.add("hidden");

  try {
    const res = await invoke("run_separation", { input: audioPath, model: modelPath, refine, cpu });
    renderResults(res);
    $("status").textContent = "concluído";
    $("fill").style.width = "100%";
    startAnalysis(res.stems);
  } catch (e) {
    $("status").textContent = "erro";
    $("log").textContent += `erro: ${e}\n`;
  } finally {
    $("run").disabled = false;
  }
});

listen("progress", onProgress);

// ---- Análise (cifra, tablatura, notas, BPM) --------------------------------
let analysisWorker = null;
function getWorker() {
  if (!analysisWorker) {
    analysisWorker = new Worker("analysis-worker.js", { type: "module" });
    analysisWorker.onmessage = onAnalysis;
    analysisWorker.onerror = (e) => setAnStatus("erro no worker: " + (e.message || e.filename || "desconhecido"), true);
  }
  return analysisWorker;
}

const AN_PHASES = { decode: "lendo as faixas", beat: "andamento (BPM)", notes: "notas do baixo", key: "tonalidade", chords: "cifra" };
function setAnStatus(t, err) {
  const el = $("anStatus");
  el.textContent = t;
  el.classList.toggle("err", !!err);
}

async function startAnalysis(stems) {
  $("analysisCard").classList.remove("hidden");
  $("anMeta").innerHTML = "";
  $("anDownloads").innerHTML = "";
  $("panel-cifra").textContent = "";
  $("panel-tab").textContent = "";
  $("panel-notas").innerHTML = "";
  if (!stems.some((s) => s.name === "bass")) {
    setAnStatus("não há faixa de baixo pra analisar", true);
    return;
  }
  setAnStatus("preparando…");
  try {
    const buffers = {};
    const transfer = [];
    for (const s of stems) {
      const r = await fetch(convertFileSrc(s.path));
      const buf = await r.arrayBuffer();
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

const chip = (label, value) => `<div class="chip"><span>${label}</span><strong>${value}</strong></div>`;

function renderAnalysis(m) {
  setAnStatus("pronto");
  const chips = [];
  if (m.bpm) chips.push(chip("BPM", `${Math.round(m.bpm)}${m.confidence ? ` · ${m.confidence}` : ""}`));
  if (m.beatsPerBar) chips.push(chip("Compasso", `${m.beatsPerBar}/4`));
  if (m.key) chips.push(chip("Tom", m.key.short));
  if (m.tuningRef) chips.push(chip("Afinação", `${m.tuningRef.hz} Hz`));
  chips.push(chip("Notas", m.notes.length));
  $("anMeta").innerHTML = chips.join("");

  $("panel-cifra").textContent = m.cifraText || "(sem cifra)";
  $("panel-tab").textContent = m.tabText || "(sem tablatura)";
  const rows = m.notes
    .map((n) => `<tr><td>${n.name}</td><td>${n.start.toFixed(2)}s</td><td>${n.duration.toFixed(2)}s</td></tr>`)
    .join("");
  $("panel-notas").innerHTML = `<table class="notes"><thead><tr><th>Nota</th><th>Início</th><th>Duração</th></tr></thead><tbody>${rows}</tbody></table>`;

  const box = $("anDownloads");
  box.innerHTML = "";
  box.appendChild(dlBlob("MIDI do baixo", new Blob([m.midi], { type: "audio/midi" }), "baixo.mid"));
  if (m.click) box.appendChild(dlBlob("Click (metrônomo)", new Blob([m.click], { type: "audio/wav" }), "click.wav"));
  box.appendChild(dlBlob("Cifra (.txt)", new Blob([m.cifraText || ""], { type: "text/plain" }), "cifra.txt"));
  box.appendChild(dlBlob("Tablatura (.txt)", new Blob([m.tabText || ""], { type: "text/plain" }), "tablatura.txt"));
}

function dlBlob(label, blob, filename) {
  const a = document.createElement("a");
  a.className = "btn ghost sm";
  a.textContent = label;
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  return a;
}

document.getElementById("anTabs").addEventListener("click", (e) => {
  const b = e.target.closest(".tab");
  if (!b) return;
  document.querySelectorAll("#anTabs .tab").forEach((t) => t.classList.toggle("active", t === b));
  for (const p of ["cifra", "tab", "notas"]) $("panel-" + p).classList.toggle("hidden", p !== b.dataset.p);
});
