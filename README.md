# Tavim — app desktop

App de desktop (Tauri v2): janela onde você escolhe a **música**, clica em **Separar**,
acompanha o progresso e **ouve/baixa** as faixas. O motor é a biblioteca `tavim-engine`
(4 e 6 faixas, fp16/fp32, CoreML). Importa **mp3/m4a/flac/wav/ogg** direto (reamostra
pra 44.1 kHz sozinho) — sem converter nada na mão.

## Caminho sem terminal: build automático na nuvem

Como app de Mac só compila num Mac, o build roda num **Mac da nuvem** (GitHub Actions) e você
baixa o `.dmg` pronto pelo navegador:

1. Crie um repositório vazio no GitHub (pelo site, ex.: `tavim-desktop`).
2. Suba este projeto nele (o Claude faz isso por você).
3. A cada push, o workflow `.github/workflows/build-mac.yml` roda: baixa o ONNX Runtime do Mac
   (com CoreML), baixa o modelo, e gera o `.dmg` — **já com a lib e o modelo embutidos**.
4. Em **Actions → último run → Artifacts**, baixe `Tavim-mac`, descompacte e dê dois cliques no `.dmg`.
   (Na primeira vez: botão direito → Abrir, porque ainda não está assinado.)

O app abre, você escolhe a música e separa. Sem terminal, sem variável de ambiente, sem baixar modelo.

## Rodar localmente (opcional, pra desenvolver)

Precisa de Rust + Tauri CLI + `libonnxruntime` via `ORT_DYLIB_PATH` (igual ao motor CLI):
```bash
cargo install tauri-cli --version '^2.0'
export ORT_DYLIB_PATH=$(python3 -c "import onnxruntime,os,glob; d=os.path.dirname(onnxruntime.__file__); print(glob.glob(os.path.join(d,'capi','libonnxruntime*.dylib'))[0])")
cd tavim-desktop
cargo tauri icon src-tauri/icons/icon.png
cargo tauri dev
```
Em dev, como não há modelo embutido, escolha o `.onnx` na janela.

## Estrutura

```
tavim-desktop/
  .github/workflows/build-mac.yml   # build do .dmg na nuvem
  engine/                           # biblioteca do motor (tavim-engine)
  src-tauri/                        # backend Rust (comandos + eventos + bundling)
  src/                              # front (index.html, app.js, styles.css)
```

## O que ainda falta

1. **Assinatura + notarização** (Apple) pro app abrir sem o aviso do Gatekeeper — precisa da sua
   conta de desenvolvedor Apple.
2. **Refino e 6 faixas no app**: hoje o build embute só o modelo principal (4 faixas). Os
   especialistas `ft` e o `htdemucs_6s` entram como download sob demanda numa próxima etapa.
3. **UI rica**: portar mixer, cifra, tablatura e player da extensão.
4. **Login/planos** (Supabase) e **ponte com a extensão** (gravar 45s e mandar pro app).
