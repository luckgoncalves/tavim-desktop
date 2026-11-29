//! CLI do motor de separação do Tavim. Toda a lógica vive na biblioteca (lib.rs);
//! aqui só lemos os argumentos e imprimimos o progresso.
//!
//! Uso:
//!   ORT_DYLIB_PATH=/caminho/libonnxruntime.so \
//!     tavim-engine <entrada.wav> <modelo.onnx> <pasta_saida> \
//!       [--threads N] [--refine bass,vocals] [--ft-dir DIR] [--no-refine] [--cpu]

use tavim_engine::{providers_label, selftest, separate, Progress, SepRequest};

fn main() {
    if let Err(e) = run() {
        eprintln!("erro: {e}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(|s| s.as_str()) == Some("selftest") {
        return selftest();
    }
    if args.get(1).map(|s| s.as_str()) == Some("decode") {
        let path = args.get(2).ok_or("uso: tavim-engine decode <arquivo>")?;
        let (n, secs) = tavim_engine::probe_audio(path)?;
        println!("decodificado: {n} amostras/canal · {secs:.1}s @ 44100 Hz");
        return Ok(());
    }
    if args.len() < 4 {
        eprintln!("uso: tavim-engine <entrada.wav> <modelo.onnx> <pasta_saida> [--threads N] [--refine bass,vocals] [--ft-dir DIR] [--no-refine] [--cpu]");
        std::process::exit(2);
    }
    let flag = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
    let threads = flag("--threads")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or_else(|| std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4));
    let no_refine = args.iter().any(|a| a == "--no-refine");
    let refine: Vec<String> = if no_refine {
        vec![]
    } else {
        flag("--refine")
            .unwrap_or_else(|| "drums,bass,other,vocals".into())
            .split(',')
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    };
    let force_cpu = args.iter().any(|a| a == "--cpu") || std::env::var("TAVIM_CPU").is_ok();

    let req = SepRequest {
        input_wav: args[1].clone(),
        model_path: args[2].clone(),
        out_dir: args[3].clone(),
        ft_dir: flag("--ft-dir"),
        refine,
        threads,
        force_cpu,
    };

    println!("providers: {} · {} threads", providers_label(force_cpu), threads);
    let on = |p: Progress| match p {
        Progress::Loading => println!("carregando modelo…"),
        Progress::Stage { name, current, total } => {
            eprint!("\r{name}… {current}/{total}   ");
            if current == total {
                eprintln!();
            }
        }
        Progress::StageDone { name, secs } => println!("{name}: {secs:.1}s"),
        Progress::Info(s) => println!("  {s}"),
    };

    let outcome = separate(&req, &on)?;
    println!(
        "entrada: {:.1}s · pronto em {:.1}s  ({:.2}x tempo real)",
        outcome.input_secs,
        outcome.total_secs,
        outcome.input_secs / outcome.total_secs.max(0.001)
    );
    for (name, _) in &outcome.stems {
        println!("  {name}.wav");
    }
    Ok(())
}
