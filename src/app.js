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
  } catch (e) {
    $("status").textContent = "erro";
    $("log").textContent += `erro: ${e}\n`;
  } finally {
    $("run").disabled = false;
  }
});

listen("progress", onProgress);
