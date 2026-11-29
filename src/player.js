// Player multipista + mixer (Web Audio). Toca todos os stems em sincronia, com
// mudo/solo/volume por faixa, ondas, transporte e seek. Script clássico: expõe window.Mixer.
(function () {
  const $ = (id) => document.getElementById(id);
  const fmt = (s) => {
    if (!isFinite(s)) return "0:00";
    const m = Math.floor(s / 60);
    const r = Math.floor(s % 60);
    return `${m}:${String(r).padStart(2, "0")}`;
  };

  const COLORS = {
    bass: "#f5b041", drums: "#6ea8fe", other: "#7ee2b8", vocals: "#d58cf0",
    guitar: "#f08c8c", piano: "#c9a0ff", rest: "#93a1b1", nobass: "#93a1b1",
  };
  const PT = { bass: "Baixo", drums: "Bateria", other: "Outros", vocals: "Voz", guitar: "Guitarra", piano: "Piano", rest: "Restante", nobass: "Sem baixo" };

  let ctx = null;
  let master = null;
  let tracks = [];          // { name, color, buffer, gain, source, el:{wrap,vol,m,s}, muted, solo, vol }
  let duration = 0;
  let playing = false;
  let startCtxTime = 0;     // ctx.currentTime quando deu play
  let startOffset = 0;      // posição (s) no momento do play
  let pausedAt = 0;         // posição guardada quando pausado
  let rate = 1;
  let raf = 0;
  let onTimeCb = null;      // callback(pos, duration) pra sincronizar cifra/tab depois

  function pos() {
    if (!playing) return pausedAt;
    return startOffset + (ctx.currentTime - startCtxTime) * rate;
  }

  function applyGains() {
    const anySolo = tracks.some((t) => t.solo);
    for (const t of tracks) {
      const on = t.solo || (!anySolo && !t.muted);
      if (t.gain) t.gain.gain.value = on ? t.vol : 0;
    }
  }

  function stopSources() {
    for (const t of tracks) {
      if (t.source) { try { t.source.stop(); } catch (_) {} t.source.disconnect(); t.source = null; }
    }
  }

  function startSources(offset) {
    for (const t of tracks) {
      const src = ctx.createBufferSource();
      src.buffer = t.buffer;
      src.playbackRate.value = rate;
      src.connect(t.gain);
      src.start(0, Math.max(0, Math.min(offset, t.buffer.duration)));
      t.source = src;
    }
    // quando a 1ª faixa acaba, para tudo
    const longest = tracks.reduce((a, b) => (b.buffer.duration > a.buffer.duration ? b : a), tracks[0]);
    if (longest?.source) longest.source.onended = () => { if (playing) stop(); };
  }

  async function play() {
    if (!ctx || !tracks.length) return;
    if (ctx.state === "suspended") await ctx.resume();
    if (playing) return;
    startOffset = pausedAt >= duration ? 0 : pausedAt;
    startCtxTime = ctx.currentTime;
    startSources(startOffset);
    playing = true;
    setPlayIcon(true);
    tick();
  }

  function pause() {
    if (!playing) return;
    pausedAt = pos();
    stopSources();
    playing = false;
    setPlayIcon(false);
    cancelAnimationFrame(raf);
    draw();
  }

  function stop() {
    stopSources();
    playing = false;
    pausedAt = 0;
    setPlayIcon(false);
    cancelAnimationFrame(raf);
    draw();
    update();
  }

  function seek(t) {
    t = Math.max(0, Math.min(t, duration));
    pausedAt = t;
    if (playing) {
      stopSources();
      startOffset = t;
      startCtxTime = ctx.currentTime;
      startSources(t);
    }
    draw();
    update();
  }

  function setRate(r) {
    rate = r;
    if (playing) {
      // reancorar pra manter a posição
      startOffset = pos();
      startCtxTime = ctx.currentTime;
      for (const t of tracks) if (t.source) t.source.playbackRate.value = r;
    }
  }

  function setPlayIcon(on) {
    const p = $("pbPlayIcon"), pa = $("pbPauseIcon");
    if (p) p.toggleAttribute("hidden", on);      // SVG não reflete .hidden; usa o atributo
    if (pa) pa.toggleAttribute("hidden", !on);
  }

  function tick() {
    update();
    if (pos() >= duration) { stop(); return; }
    raf = requestAnimationFrame(tick);
  }

  function update() {
    const t = Math.min(pos(), duration);
    const now = $("pbTime"); if (now) now.textContent = fmt(t);
    const tot = $("pbTotal"); if (tot) tot.textContent = fmt(duration);
    drawOverview(t);
    for (const tr of tracks) drawWave(tr, t);
    if (onTimeCb) onTimeCb(t, duration);
  }

  function draw() { update(); }

  // ---- desenho de ondas -----------------------------------------------------
  function peaks(buffer, n) {
    const data = buffer.getChannelData(0);
    const block = Math.floor(data.length / n) || 1;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let mx = 0;
      const s = i * block;
      for (let j = 0; j < block; j += 8) { const v = Math.abs(data[s + j] || 0); if (v > mx) mx = v; }
      out[i] = mx;
    }
    return out;
  }

  function drawWave(tr, t) {
    const cv = tr.el.wave;
    if (!cv) return;
    const w = cv.clientWidth || 300, h = cv.clientHeight || 30;
    if (cv.width !== w * 2) { cv.width = w * 2; cv.height = h * 2; }
    const g = cv.getContext("2d");
    const n = tr.peaks.length;
    g.setTransform(2, 0, 0, 2, 0, 0);
    g.clearRect(0, 0, w, h);
    const prog = duration ? t / duration : 0;
    for (let i = 0; i < n; i++) {
      const x = (i / n) * w;
      const a = tr.peaks[i] * (h * 0.46);
      g.strokeStyle = i / n <= prog ? tr.color : "#3a4656";
      g.beginPath();
      g.moveTo(x, h / 2 - a);
      g.lineTo(x, h / 2 + a);
      g.stroke();
    }
  }

  function drawOverview(t) {
    const cv = $("pbOverview");
    if (!cv || !tracks.length) return;
    const w = cv.clientWidth || 600, h = cv.clientHeight || 32;
    if (cv.width !== w * 2) { cv.width = w * 2; cv.height = h * 2; }
    const g = cv.getContext("2d");
    const pk = tracks[0].ovPeaks;
    const n = pk.length;
    g.setTransform(2, 0, 0, 2, 0, 0);
    g.clearRect(0, 0, w, h);
    const prog = duration ? t / duration : 0;
    for (let i = 0; i < n; i++) {
      const x = (i / n) * w;
      const a = pk[i] * (h * 0.46);
      g.strokeStyle = i / n <= prog ? "#f5b041" : "#2b3644";
      g.beginPath();
      g.moveTo(x, h / 2 - a);
      g.lineTo(x, h / 2 + a);
      g.stroke();
    }
  }

  // ---- UI do mixer ----------------------------------------------------------
  function buildTrackUI(container, tr) {
    const wrap = document.createElement("div");
    wrap.className = "track";
    wrap.innerHTML = `
      <div class="track-head">
        <span class="chipc" style="background:${tr.color}"></span>
        <div class="who"><div class="tname">${PT[tr.name] || tr.name}</div><div class="thint"></div></div>
        <button class="ms m" aria-pressed="false" aria-label="Mudo ${PT[tr.name] || tr.name}">M</button>
        <button class="ms s" aria-pressed="false" aria-label="Solo ${PT[tr.name] || tr.name}">S</button>
      </div>
      <canvas class="wave"></canvas>
      <div class="track-foot">
        <input type="range" class="vol" min="0" max="100" value="100" aria-label="Volume ${PT[tr.name] || tr.name}">
        <a class="dl" download="${tr.name}.wav" href="${tr.url}">baixar</a>
      </div>`;
    container.appendChild(wrap);
    tr.el = { wrap, wave: wrap.querySelector(".wave"), vol: wrap.querySelector(".vol"), m: wrap.querySelector(".m"), s: wrap.querySelector(".s") };
    tr.el.m.addEventListener("click", () => { tr.muted = !tr.muted; tr.el.m.setAttribute("aria-pressed", tr.muted); tr.el.m.classList.toggle("on", tr.muted); applyGains(); });
    tr.el.s.addEventListener("click", () => { tr.solo = !tr.solo; tr.el.s.setAttribute("aria-pressed", tr.solo); tr.el.s.classList.toggle("on", tr.solo); applyGains(); });
    tr.el.vol.addEventListener("input", () => { tr.vol = tr.el.vol.value / 100; applyGains(); });
  }

  function wireTransport() {
    const click = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
    click("pbPlay", () => (playing ? pause() : play()));
    click("pbStop", stop);
    click("pbBack", () => seek(pos() - 5));
    click("pbFwd", () => seek(pos() + 5));
    const seekBar = $("pbOverview");
    if (seekBar) seekBar.onclick = (e) => {
      const r = seekBar.getBoundingClientRect();
      seek(((e.clientX - r.left) / r.width) * duration);
    };
    const rateSel = $("pbRate");
    if (rateSel) rateSel.onchange = () => setRate(parseFloat(rateSel.value));
  }

  async function load(stems, opts = {}) {
    onTimeCb = opts.onTime || null;
    stop();
    tracks = [];
    duration = 0;
    const mixer = $("mixer");
    if (mixer) mixer.innerHTML = "";
    const status = $("mixerStatus");
    if (status) { status.textContent = "carregando faixas…"; status.hidden = false; }
    if (!ctx) { ctx = new (window.AudioContext || window.webkitAudioContext)(); master = ctx.createGain(); master.connect(ctx.destination); }

    const playable = stems.filter((s) => !["rest", "nobass"].includes(s.name) || stems.length <= 1);
    for (const s of (playable.length ? playable : stems)) {
      try {
        const url = (window.__TAURI__?.core?.convertFileSrc) ? window.__TAURI__.core.convertFileSrc(s.path) : s.path;
        const buf = await (await fetch(url)).arrayBuffer();
        const audio = await ctx.decodeAudioData(buf);
        const gain = ctx.createGain();
        gain.connect(master);
        const tr = { name: s.name, color: COLORS[s.name] || "#93a1b1", buffer: audio, gain, source: null, muted: false, solo: false, vol: 1, url, peaks: peaks(audio, 240), ovPeaks: peaks(audio, 600) };
        duration = Math.max(duration, audio.duration);
        tracks.push(tr);
        if (mixer) buildTrackUI(mixer, tr);
      } catch (e) {
        console.warn("falha ao carregar", s.name, e);
      }
    }
    if (status) status.hidden = true;
    applyGains();
    wireTransport();
    const bar = $("playerBar");
    if (bar) bar.hidden = tracks.length === 0;
    update();
  }

  window.Mixer = { load, play, pause, stop, seek, setRate, position: pos, getDuration: () => duration };
})();
