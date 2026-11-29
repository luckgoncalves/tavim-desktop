#!/usr/bin/env bash
#
# Tavim — build do app de Mac com 1 comando.
# Gera o instalador .dmg (arm64 nativo) no seu próprio M1.
#
#   bash build.sh
#
# Faz tudo sozinho: garante o Tauri CLI, acha a lib do ONNX Runtime (a mesma
# que o motor já usou), baixa o modelo se faltar, embute os dois no app e compila.

set -euo pipefail

# Vai pra pasta do próprio script (raiz do projeto), não importa de onde rodou.
cd "$(dirname "$0")"
ROOT="$(pwd)"
ORT_DIR="src-tauri/onnxruntime"
ORT_LIB="$ORT_DIR/libonnxruntime.dylib"
MODEL_DIR="src-tauri/models"
MODEL="$MODEL_DIR/htdemucs_embedded.onnx"

echo "==> Tavim — build do app (.dmg) no seu Mac"
echo "    pasta: $ROOT"
echo

# ---------------------------------------------------------------------------
# 1) Rust / cargo
# ---------------------------------------------------------------------------
if ! command -v cargo >/dev/null 2>&1; then
  # o instalador do Rust põe o cargo aqui
  [ -f "$HOME/.cargo/env" ] && source "$HOME/.cargo/env"
fi
if ! command -v cargo >/dev/null 2>&1; then
  echo "ERRO: 'cargo' (Rust) não encontrado."
  echo "Instale o Rust uma vez com:"
  echo "    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh"
  echo "feche e reabra o terminal, e rode este script de novo."
  exit 1
fi
echo "==> Rust ok: $(cargo --version)"

# ---------------------------------------------------------------------------
# 2) Tauri CLI
# ---------------------------------------------------------------------------
if ! cargo tauri --version >/dev/null 2>&1; then
  echo "==> Instalando o Tauri CLI (só na primeira vez, demora alguns minutos)…"
  cargo install tauri-cli --version '^2.0' --locked
fi
echo "==> Tauri CLI ok: $(cargo tauri --version)"

# ---------------------------------------------------------------------------
# 3) ONNX Runtime (a lib nativa que o motor carrega)
#    Prioridade: a que você já instalou via pip (comprovadamente compatível).
#    Fallback: baixa do GitHub (arm64, com CoreML).
# ---------------------------------------------------------------------------
mkdir -p "$ORT_DIR"
if [ -f "$ORT_LIB" ]; then
  echo "==> ONNX Runtime já embutido: $ORT_LIB"
else
  PIP_LIB="$(python3 - <<'PY' 2>/dev/null || true
import glob, os
try:
    import onnxruntime
    d = os.path.dirname(onnxruntime.__file__)
    hits = glob.glob(os.path.join(d, "capi", "libonnxruntime*.dylib"))
    print(hits[0] if hits else "")
except Exception:
    print("")
PY
)"
  if [ -n "$PIP_LIB" ] && [ -f "$PIP_LIB" ]; then
    echo "==> Usando o ONNX Runtime do seu Python (pip): $PIP_LIB"
    cp "$PIP_LIB" "$ORT_LIB"
  else
    echo "==> Baixando o ONNX Runtime (macOS arm64) do GitHub…"
    URL="$(curl -sL https://api.github.com/repos/microsoft/onnxruntime/releases/latest \
      | grep browser_download_url | grep 'osx-arm64' | grep '.tgz' | head -1 | cut -d '"' -f4)"
    [ -z "$URL" ] && { echo "ERRO: não achei o release do ONNX Runtime."; exit 1; }
    tmp="$(mktemp -d)"
    curl -L -o "$tmp/ort.tgz" "$URL"
    tar xzf "$tmp/ort.tgz" -C "$tmp"
    cp "$tmp"/onnxruntime-osx-arm64-*/lib/libonnxruntime*.dylib "$ORT_LIB"
    rm -rf "$tmp"
  fi
fi
echo "    -> $(ls -lh "$ORT_LIB" | awk '{print $5, $NF}')"

# ---------------------------------------------------------------------------
# 4) Modelo principal (htdemucs, 4 faixas) — embutido no app
# ---------------------------------------------------------------------------
mkdir -p "$MODEL_DIR"
if [ -f "$MODEL" ]; then
  echo "==> Modelo já presente: $MODEL"
else
  echo "==> Baixando o modelo htdemucs (uma vez, ~80 MB)…"
  curl -L -o "$MODEL" \
    https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx
fi
echo "    -> $(ls -lh "$MODEL" | awk '{print $5, $NF}')"

# ---------------------------------------------------------------------------
# 5) Ícones + build
# ---------------------------------------------------------------------------
echo "==> Gerando ícones…"
cargo tauri icon src-tauri/icons/icon.png >/dev/null

echo "==> Compilando o app (pode levar ~10 min na primeira vez)…"
cargo tauri build

# ---------------------------------------------------------------------------
# 6) Resultado
# ---------------------------------------------------------------------------
DMG="$(ls -t src-tauri/target/release/bundle/dmg/*.dmg 2>/dev/null | head -1 || true)"
echo
if [ -n "$DMG" ]; then
  echo "========================================================"
  echo " PRONTO! Instalador gerado:"
  echo "   $ROOT/$DMG"
  echo
  echo " Dois cliques no .dmg pra instalar. Na primeira abertura:"
  echo " botão direito no app → Abrir (porque ainda não é assinado)."
  echo "========================================================"
  open "$(dirname "$DMG")" 2>/dev/null || true
else
  echo "Build terminou, mas não achei o .dmg. Veja as mensagens acima."
  exit 1
fi
