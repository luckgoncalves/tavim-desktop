// Prevents additional console window on Windows in release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Backend do app Tavim. Expõe dois comandos pro front:
//! - `pick_file`: abre o diálogo nativo e devolve o caminho escolhido.
//! - `run_separation`: roda o motor (biblioteca tavim-engine) e emite "progress".

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tavim_engine::{separate, Progress, SepRequest};

/// Nome da lib do ONNX embutida, por plataforma.
#[cfg(target_os = "macos")]
const ORT_DYLIB: &str = "libonnxruntime.dylib";
#[cfg(target_os = "windows")]
const ORT_DYLIB: &str = "onnxruntime.dll";
#[cfg(all(unix, not(target_os = "macos")))]
const ORT_DYLIB: &str = "libonnxruntime.so";

/// Caminho de um recurso embutido, se existir.
fn resource(app: &AppHandle, rel: &str) -> Option<std::path::PathBuf> {
    let p = app.path().resource_dir().ok()?.join(rel);
    if p.exists() {
        Some(p)
    } else {
        None
    }
}

/// Caminho do modelo principal embutido (se o build o incluiu).
#[tauri::command]
fn default_model(app: AppHandle) -> Option<String> {
    resource(&app, &format!("models/htdemucs_embedded.onnx")).map(|p| p.to_string_lossy().into_owned())
}

/// Abre o seletor de arquivo. kind = "audio" | "model".
/// Assíncrono + callback: no macOS, abrir o diálogo de forma bloqueante na thread
/// principal congela a janela (ela espera por si mesma). Aqui o diálogo roda na main
/// thread e o resultado volta por um canal, sem travar nada.
#[tauri::command]
async fn pick_file(app: AppHandle, kind: String) -> Option<String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    let mut dlg = app.dialog().file();
    dlg = match kind.as_str() {
        "audio" => dlg.add_filter("Áudio", &["wav", "mp3", "m4a", "flac", "ogg", "opus"]),
        "model" => dlg.add_filter("Modelo ONNX", &["onnx"]),
        _ => dlg,
    };
    dlg.pick_file(move |fp| {
        let _ = tx.blocking_send(fp);
    });
    rx.recv()
        .await
        .flatten()
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
}

/// Roda a separação em uma thread de bloqueio e emite eventos "progress".
/// Devolve { stems:[{name,path}], inputSecs, totalSecs, providers, six }.
#[tauri::command]
async fn run_separation(
    app: AppHandle,
    input: String,
    model: String,
    refine: Vec<String>,
    cpu: bool,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // saída numa pasta temporária por execução
        let out_dir = std::env::temp_dir().join("tavim-out");
        let _ = std::fs::create_dir_all(&out_dir);

        let req = SepRequest {
            input_wav: input,
            model_path: model,
            out_dir: out_dir.to_string_lossy().into_owned(),
            ft_dir: None,
            refine,
            threads: std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4),
            force_cpu: cpu,
        };

        let app2 = app.clone();
        let on = move |p: Progress| {
            let v = match p {
                Progress::Loading => json!({ "type": "loading" }),
                Progress::Stage { name, current, total } => json!({ "type": "stage", "name": name, "current": current, "total": total }),
                Progress::StageDone { name, secs } => json!({ "type": "done", "name": name, "secs": secs }),
                Progress::Info(s) => json!({ "type": "info", "msg": s }),
            };
            let _ = app2.emit("progress", v);
        };

        let o = separate(&req, &on).map_err(|e| e.to_string())?;
        Ok(json!({
            "stems": o.stems.iter().map(|(n, p)| json!({ "name": n, "path": p.to_string_lossy() })).collect::<Vec<_>>(),
            "inputSecs": o.input_secs,
            "totalSecs": o.total_secs,
            "providers": o.providers,
            "six": o.six
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // Se a lib do ONNX veio embutida no app, aponta o motor pra ela (sem variável de
            // ambiente). Em dev, ela não está embutida, então vale o ORT_DYLIB_PATH do terminal.
            if std::env::var("ORT_DYLIB_PATH").is_err() {
                if let Some(p) = resource(&app.handle(), &format!("onnxruntime/{ORT_DYLIB}")) {
                    std::env::set_var("ORT_DYLIB_PATH", p);
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![pick_file, run_separation, default_model])
        .run(tauri::generate_context!())
        .expect("erro ao iniciar o Tavim");
}
