//! Biblioteca do motor de separação do Tavim — htdemucs via ONNX Runtime.
//! O CLI (main.rs) e o app desktop (Tauri) usam a mesma função `separate`.
//!
//! - Passo 1: separação (4 faixas no modelo principal, 6 no htdemucs_6s).
//! - Passo 2: refinamento por especialista htdemucs_ft (baixo com 2 shifts + média).
//! - Aceita modelos fp32 ou fp16 e de 1 ou 2 entradas (detecta sozinho).

mod decode;
mod dsp;

use decode::load_audio;
use dsp::*;
use half::f16;
use ort::value::{DynValue, Tensor};
use std::path::{Path, PathBuf};
use std::time::Instant;

const FT_INDEX: [(&str, usize); 4] = [("drums", 0), ("bass", 1), ("other", 2), ("vocals", 3)];
// htdemucs_6s (kramp): 6 faixas, 1 entrada só (mix, STFT no grafo). As 4 primeiras posições
// batem com o modelo principal, então os especialistas ft refinam drums/bass/vocals igual.
const TRACKS6: [&str; 6] = ["drums", "bass", "other", "vocals", "guitar", "piano"];
const SHIFT_SAMPLES: usize = 10_143; // round(0.23 * 44100)
const MIN_BASS_CORR: f32 = 0.4;

type Stem = (Vec<f32>, Vec<f32>); // (left, right)

/// Pedido de separação.
pub struct SepRequest {
    pub input_wav: String,
    pub model_path: String,
    pub out_dir: String,
    pub ft_dir: Option<String>,
    pub refine: Vec<String>,
    pub threads: usize,
    pub force_cpu: bool,
}

/// Eventos de progresso (o CLI imprime, o app emite como evento Tauri).
pub enum Progress {
    Loading,
    Stage { name: String, current: usize, total: usize },
    StageDone { name: String, secs: f32 },
    Info(String),
}

/// Resultado da separação.
pub struct SepOutcome {
    pub stems: Vec<(String, PathBuf)>, // (nome da faixa, caminho do .wav)
    pub input_secs: f32,
    pub total_secs: f32,
    pub providers: String,
    pub six: bool,
}

/// Separa um WAV em faixas. `on` recebe os eventos de progresso.
pub fn separate(req: &SepRequest, on: &dyn Fn(Progress)) -> Result<SepOutcome, Box<dyn std::error::Error>> {
    let (left, right) = load_audio(&req.input_wav)?;
    let total = left.len();
    let input_secs = total as f32 / SAMPLE_RATE as f32;
    std::fs::create_dir_all(&req.out_dir)?;

    on(Progress::Loading);
    let mut session = make_session(&req.model_path, req.threads, req.force_cpu)?;
    let in_names: Vec<String> = session.inputs.iter().map(|i| i.name.clone()).collect();
    let out_names: Vec<String> = session.outputs.iter().map(|o| o.name.clone()).collect();
    let in_f16 = input_is_f16(&session);
    let six = in_names.len() < 2;
    let track_names: &[&str] = if six { &TRACKS6 } else { &TRACKS };
    if six {
        on(Progress::Info("modelo de 6 faixas: drums, bass, other, vocals, guitar, piano".into()));
    }

    let t0 = Instant::now();
    let seg_cb = |c: usize, t: usize| on(Progress::Stage { name: "stems".into(), current: c, total: t });
    let mut stems = main_pass(&mut session, &in_names, &in_f16, &out_names, &left, &right, track_names.len(), &seg_cb)?;
    on(Progress::StageDone { name: "stems".into(), secs: t0.elapsed().as_secs_f32() });

    let ft_dir = req.ft_dir.clone().unwrap_or_else(|| {
        Path::new(&req.model_path).parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| ".".into())
    });

    for name in &req.refine {
        if six && name == "other" {
            on(Progress::Info("6 faixas: 'outros' não é refinado".into()));
            continue;
        }
        let idx = match FT_INDEX.iter().find(|(n, _)| n == name) {
            Some((_, i)) => *i,
            None => {
                on(Progress::Info(format!("faixa sem especialista, ignorada: {name}")));
                continue;
            }
        };
        let ft_path = format!("{ft_dir}/htdemucs_ft_{name}_safe16.onnx");
        if !Path::new(&ft_path).exists() {
            on(Progress::Info(format!("especialista não encontrado, mantendo o passo 1: {ft_path}")));
            continue;
        }
        let tr = Instant::now();
        let mut ft = make_session(&ft_path, req.threads, req.force_cpu)?;
        let fin: Vec<String> = ft.inputs.iter().map(|i| i.name.clone()).collect();
        let fout: Vec<String> = ft.outputs.iter().map(|o| o.name.clone()).collect();
        let ff16 = input_is_f16(&ft);
        let shifts: &[usize] = if name == "bass" && input_secs <= 150.0 { &[0, SHIFT_SAMPLES] } else { &[0] };
        let rname = format!("refine:{name}");
        let seg_cb = |c: usize, t: usize| on(Progress::Stage { name: rname.clone(), current: c, total: t });
        let refined = refine_stem(&mut ft, &fin, &ff16, &fout, idx, &left, &right, &stems[idx], shifts, &seg_cb)?;
        stems[idx] = refined;
        on(Progress::StageDone { name: format!("refine:{name}"), secs: tr.elapsed().as_secs_f32() });
    }

    let mut out_stems = Vec::new();
    for (i, name) in track_names.iter().enumerate() {
        let path = PathBuf::from(&req.out_dir).join(format!("{name}.wav"));
        write_wav(path.to_str().ok_or("caminho inválido")?, &stems[i].0, &stems[i].1)?;
        out_stems.push((name.to_string(), path));
    }

    Ok(SepOutcome {
        stems: out_stems,
        input_secs,
        total_secs: t0.elapsed().as_secs_f32(),
        providers: providers_label(req.force_cpu).to_string(),
        six,
    })
}

// ---------- ONNX ----------

fn make_session(path: &str, threads: usize, force_cpu: bool) -> Result<ort::session::Session, Box<dyn std::error::Error>> {
    use ort::execution_providers::*;
    let mut eps: Vec<ExecutionProviderDispatch> = Vec::new();
    if !force_cpu {
        #[cfg(target_os = "macos")]
        {
            use ort::execution_providers::coreml::{CoreMLComputeUnits, CoreMLExecutionProvider, CoreMLModelFormat, CoreMLSpecializationStrategy};
            // CPUAndGPU pula a Neural Engine (que trava na compilação); MLProgram + cache compila uma vez.
            let cache = std::env::temp_dir().join("tavim-coreml-cache");
            let _ = std::fs::create_dir_all(&cache);
            eps.push(
                CoreMLExecutionProvider::default()
                    .with_model_format(CoreMLModelFormat::MLProgram)
                    .with_compute_units(CoreMLComputeUnits::CPUAndGPU)
                    .with_specialization_strategy(CoreMLSpecializationStrategy::FastPrediction)
                    .with_model_cache_dir(cache.to_string_lossy().to_string())
                    .build(),
            );
        }
        #[cfg(feature = "tensorrt")]
        eps.push(TensorRTExecutionProvider::default().build());
        #[cfg(feature = "cuda")]
        eps.push(CUDAExecutionProvider::default().build());
        #[cfg(feature = "directml")]
        eps.push(DirectMLExecutionProvider::default().build());
    }
    eps.push(CPUExecutionProvider::default().build());

    Ok(ort::session::Session::builder()?
        .with_execution_providers(eps)?
        .with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level1)?
        .with_intra_threads(threads)?
        .commit_from_file(path)?)
}

/// Lista legível dos EPs tentados nesta build (o primeiro disponível é o usado; CPU é o fallback).
pub fn providers_label(force_cpu: bool) -> &'static str {
    if force_cpu {
        return "CPU (forçado)";
    }
    #[cfg(target_os = "macos")]
    {
        "CoreML → CPU"
    }
    #[cfg(all(not(target_os = "macos"), feature = "tensorrt"))]
    {
        "TensorRT → CPU"
    }
    #[cfg(all(not(target_os = "macos"), not(feature = "tensorrt"), feature = "cuda"))]
    {
        "CUDA → CPU"
    }
    #[cfg(all(not(target_os = "macos"), not(feature = "tensorrt"), not(feature = "cuda"), feature = "directml"))]
    {
        "DirectML → CPU"
    }
    #[cfg(all(not(target_os = "macos"), not(feature = "tensorrt"), not(feature = "cuda"), not(feature = "directml")))]
    {
        "CPU"
    }
}

fn input_is_f16(session: &ort::session::Session) -> Vec<bool> {
    session
        .inputs
        .iter()
        .map(|i| matches!(&i.input_type, ort::value::ValueType::Tensor { ty, .. } if *ty == ort::tensor::TensorElementType::Float16))
        .collect()
}

fn make_tensor(f16_input: bool, shape: Vec<i64>, data: Vec<f32>) -> Result<DynValue, Box<dyn std::error::Error>> {
    if f16_input {
        let d: Vec<f16> = data.iter().map(|&x| f16::from_f32(x)).collect();
        Ok(Tensor::from_array((shape, d))?.into_dyn())
    } else {
        Ok(Tensor::from_array((shape, data))?.into_dyn())
    }
}

fn extract_f32(v: &DynValue) -> Result<(Vec<i64>, Vec<f32>), Box<dyn std::error::Error>> {
    if let Ok((shape, data)) = v.try_extract_tensor::<f32>() {
        return Ok((shape.to_vec(), data.to_vec()));
    }
    let (shape, data) = v.try_extract_tensor::<f16>()?;
    Ok((shape.to_vec(), data.iter().map(|x| x.to_f32()).collect()))
}

fn run_segment(
    session: &mut ort::session::Session,
    in_names: &[String],
    in_f16: &[bool],
    out_names: &[String],
    seg_l: &[f32],
    seg_r: &[f32],
    only: Option<usize>,
) -> Result<Vec<Option<Stem>>, Box<dyn std::error::Error>> {
    let input = prepare_model_input(seg_l, seg_r);
    let wave = make_tensor(in_f16[0], vec![1, 2, TRAINING_SAMPLES as i64], input.waveform)?;
    // Principal/ft: 2 entradas (waveform + magSpec). htdemucs_6s: 1 entrada só (mix), STFT no grafo.
    let outputs = if in_names.len() >= 2 {
        let spec = make_tensor(in_f16[1], vec![1, 4, MODEL_SPEC_BINS as i64, MODEL_SPEC_FRAMES as i64], input.mag_spec)?;
        session.run(ort::inputs![in_names[0].as_str() => wave, in_names[1].as_str() => spec])?
    } else {
        session.run(ort::inputs![in_names[0].as_str() => wave])?
    };

    let mut time: Option<(Vec<i64>, Vec<f32>)> = None;
    let mut freq: Option<Vec<f32>> = None;
    for name in out_names {
        let (shape, data) = extract_f32(&outputs[name.as_str()])?;
        if shape.len() == 4 && shape[2] == 2 {
            time = Some((shape, data));
        } else if shape.len() == 5 && shape[2] == 4 {
            freq = Some(data);
        }
    }
    let (tshape, tdata) = time.ok_or("saída no tempo ausente")?;
    let num_tracks = tshape[1] as usize;
    let samples = tshape[3] as usize;

    let mut out = Vec::with_capacity(num_tracks);
    for t in 0..num_tracks {
        if only.map_or(false, |o| o != t) {
            out.push(None);
            continue;
        }
        let base = t * 2 * samples;
        let mut l = vec![0.0f32; samples];
        let mut r = vec![0.0f32; samples];
        for i in 0..samples {
            l[i] = tdata[base + i];
            r[i] = tdata[base + samples + i];
        }
        if let Some(f) = &freq {
            let (fl, fr) = ispec_track(f, t, TRAINING_SAMPLES);
            for i in 0..samples {
                l[i] += fl.get(i).copied().unwrap_or(0.0);
                r[i] += fr.get(i).copied().unwrap_or(0.0);
            }
        }
        out.push(Some((l, r)));
    }
    Ok(out)
}

fn ramp_window(seg_len: usize, stride: usize) -> Vec<f32> {
    let half = stride as f32 * 0.5;
    (0..seg_len)
        .map(|i| {
            let fade_in = (i as f32 / half).min(1.0);
            let fade_out = ((seg_len - i) as f32 / half).min(1.0);
            fade_in.min(fade_out)
        })
        .collect()
}

fn stride() -> usize {
    (TRAINING_SAMPLES as f64 * (1.0 - SEGMENT_OVERLAP)).floor() as usize
}

fn main_pass(
    session: &mut ort::session::Session,
    in_names: &[String],
    in_f16: &[bool],
    out_names: &[String],
    left: &[f32],
    right: &[f32],
    n_tracks: usize,
    on_seg: &dyn Fn(usize, usize),
) -> Result<Vec<Stem>, Box<dyn std::error::Error>> {
    let total = left.len();
    let seg = TRAINING_SAMPLES;
    let st = stride();
    let num_segments = ((total.saturating_sub(seg)) as f64 / st as f64).ceil() as usize + 1;

    let mut outs: Vec<Stem> = (0..n_tracks).map(|_| (vec![0.0f32; total], vec![0.0f32; total])).collect();
    let mut weights = vec![0.0f32; total];

    let mut k = 0usize;
    let mut start = 0usize;
    while start < total {
        let end = (start + seg).min(total);
        let seg_len = end - start;
        let seg_l = pad_seg(left, start, end);
        let seg_r = pad_seg(right, start, end);

        let tracks = run_segment(session, in_names, in_f16, out_names, &seg_l, &seg_r, None)?;
        let window = ramp_window(seg_len, st);
        for (t, tr) in tracks.iter().enumerate().take(n_tracks) {
            if let Some((l, r)) = tr {
                add_into(&mut outs[t], l, r, start, seg_len, total, &window);
            }
        }
        for i in 0..seg_len {
            if start + i < total {
                weights[start + i] += window[i];
            }
        }
        k += 1;
        on_seg(k, num_segments);
        start += st;
    }
    for stem in outs.iter_mut() {
        normalize(stem, &weights);
    }
    Ok(outs)
}

fn refine_stem(
    session: &mut ort::session::Session,
    in_names: &[String],
    in_f16: &[bool],
    out_names: &[String],
    idx: usize,
    left: &[f32],
    right: &[f32],
    reference: &Stem,
    shifts: &[usize],
    on_seg: &dyn Fn(usize, usize),
) -> Result<Stem, Box<dyn std::error::Error>> {
    let len0 = left.len();
    let mut acc = (vec![0.0f32; len0], vec![0.0f32; len0]);
    for &shift in shifts {
        let pass = stem_pass(session, in_names, in_f16, out_names, idx, left, right, reference, shift, on_seg)?;
        for i in 0..len0 {
            acc.0[i] += pass.0[i] / shifts.len() as f32;
            acc.1[i] += pass.1[i] / shifts.len() as f32;
        }
    }
    Ok(acc)
}

fn stem_pass(
    session: &mut ort::session::Session,
    in_names: &[String],
    in_f16: &[bool],
    out_names: &[String],
    idx: usize,
    left: &[f32],
    right: &[f32],
    reference: &Stem,
    shift: usize,
    on_seg: &dyn Fn(usize, usize),
) -> Result<Stem, Box<dyn std::error::Error>> {
    let len0 = left.len();
    let total = len0 + shift;
    let pad = |a: &[f32]| {
        let mut o = vec![0.0f32; total];
        o[shift..shift + len0].copy_from_slice(a);
        o
    };
    let l = pad(left);
    let r = pad(right);
    let ref_l = pad(&reference.0);
    let ref_r = pad(&reference.1);

    let seg = TRAINING_SAMPLES;
    let st = stride();
    let num_segments = ((total.saturating_sub(seg)) as f64 / st as f64).ceil() as usize + 1;
    let mut out: Stem = (vec![0.0f32; total], vec![0.0f32; total]);
    let mut weights = vec![0.0f32; total];

    let mut k = 0usize;
    let mut start = 0usize;
    while start < total {
        let end = (start + seg).min(total);
        let seg_len = end - start;
        let seg_l = pad_seg(&l, start, end);
        let seg_r = pad_seg(&r, start, end);

        let tracks = run_segment(session, in_names, in_f16, out_names, &seg_l, &seg_r, Some(idx))?;
        let window = ramp_window(seg_len, st);
        let (chosen_l, chosen_r) = match &tracks[idx] {
            Some((bl, br)) if check_stem(&seg_l, &seg_r, &ref_l[start..end], &ref_r[start..end], bl, br, seg_len) => (bl.clone(), br.clone()),
            _ => (ref_l[start..end].to_vec(), ref_r[start..end].to_vec()),
        };
        add_into(&mut out, &chosen_l, &chosen_r, start, seg_len, total, &window);
        for i in 0..seg_len {
            if start + i < total {
                weights[start + i] += window[i];
            }
        }
        k += 1;
        on_seg(k, num_segments);
        start += st;
    }
    normalize(&mut out, &weights);
    Ok((out.0[shift..shift + len0].to_vec(), out.1[shift..shift + len0].to_vec()))
}

fn check_stem(seg_l: &[f32], seg_r: &[f32], ref_l: &[f32], ref_r: &[f32], bl: &[f32], br: &[f32], len: usize) -> bool {
    let (mut mix_peak, mut peak, mut bb, mut rr, mut br_dot, mut mix_e) = (0.0f32, 0.0f32, 0.0f64, 0.0f64, 0.0f64, 0.0f64);
    for i in 0..len {
        let (l, r) = (bl[i], br[i]);
        if !l.is_finite() || !r.is_finite() {
            return false;
        }
        peak = peak.max(l.abs()).max(r.abs());
        mix_peak = mix_peak.max(seg_l[i].abs()).max(seg_r[i].abs());
        bb += (l * l + r * r) as f64;
        rr += (ref_l[i] * ref_l[i] + ref_r[i] * ref_r[i]) as f64;
        br_dot += (l * ref_l[i] + r * ref_r[i]) as f64;
        mix_e += (seg_l[i] * seg_l[i] + seg_r[i] * seg_r[i]) as f64;
    }
    if peak > 4.0 * mix_peak + 0.05 {
        return false;
    }
    if rr / (len.max(1) as f64) < 1e-7 {
        return bb <= mix_e * 1.1;
    }
    let corr = (br_dot / (bb * rr).max(1e-20).sqrt()) as f32;
    let ratio = bb / rr;
    if corr < MIN_BASS_CORR {
        return false;
    }
    if ratio < 0.1 || ratio > 10.0 {
        return false;
    }
    true
}

fn pad_seg(arr: &[f32], start: usize, end: usize) -> Vec<f32> {
    let mut s = vec![0.0f32; TRAINING_SAMPLES];
    s[..end - start].copy_from_slice(&arr[start..end]);
    s
}

fn add_into(out: &mut Stem, l: &[f32], r: &[f32], start: usize, seg_len: usize, total: usize, window: &[f32]) {
    for i in 0..seg_len {
        if start + i >= total {
            break;
        }
        out.0[start + i] += l[i] * window[i];
        out.1[start + i] += r[i] * window[i];
    }
}

fn normalize(stem: &mut Stem, weights: &[f32]) {
    for i in 0..stem.0.len() {
        if weights[i] > 0.0 {
            stem.0[i] /= weights[i];
            stem.1[i] /= weights[i];
        }
    }
}

// ---------- WAV ----------

fn write_wav(path: &str, left: &[f32], right: &[f32]) -> Result<(), Box<dyn std::error::Error>> {
    let spec = hound::WavSpec { channels: 2, sample_rate: SAMPLE_RATE as u32, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
    let mut writer = hound::WavWriter::create(path, spec)?;
    for i in 0..left.len() {
        for &v in &[left[i], right.get(i).copied().unwrap_or(0.0)] {
            let c = v.clamp(-1.0, 1.0);
            let q = if c < 0.0 { c * 32768.0 } else { c * 32767.0 };
            writer.write_sample(q as i16)?;
        }
    }
    writer.finalize()?;
    Ok(())
}

/// Decodifica um arquivo e devolve (nº de amostras por canal a 44.1 kHz, duração em s).
/// Serve pra testar a importação de mp3/m4a/flac/wav sem rodar o modelo.
pub fn probe_audio(path: &str) -> Result<(usize, f32), Box<dyn std::error::Error>> {
    let (left, _right) = load_audio(path)?;
    Ok((left.len(), left.len() as f32 / SAMPLE_RATE as f32))
}

/// Autoteste do DSP — imprime checksums do pré-processamento (bate com o demucs-web).
pub fn selftest() -> Result<(), Box<dyn std::error::Error>> {
    let n = TRAINING_SAMPLES;
    let mut left = vec![0.0f32; n];
    let mut right = vec![0.0f32; n];
    for i in 0..n {
        left[i] = (0.3 * (2.0 * std::f64::consts::PI * 220.0 * i as f64 / SAMPLE_RATE as f64).sin()) as f32;
        right[i] = (0.2 * (2.0 * std::f64::consts::PI * 330.0 * i as f64 / SAMPLE_RATE as f64).sin()) as f32;
    }
    let inp = prepare_model_input(&left, &right);
    let stats = |v: &[f32]| -> (f64, f64, f32, f32) {
        let (mut sum, mut sumabs, mut mn, mut mx) = (0.0f64, 0.0f64, f32::INFINITY, f32::NEG_INFINITY);
        for &x in v {
            sum += x as f64;
            sumabs += (x as f64).abs();
            mn = mn.min(x);
            mx = mx.max(x);
        }
        (sum, sumabs, mn, mx)
    };
    let (ws, wa, wmn, wmx) = stats(&inp.waveform);
    let (ms, ma, mmn, mmx) = stats(&inp.mag_spec);
    println!("waveform len={} sum={:.6} sumabs={:.6} min={:.6} max={:.6}", inp.waveform.len(), ws, wa, wmn, wmx);
    println!("magSpec  len={} sum={:.6} sumabs={:.6} min={:.6} max={:.6}", inp.mag_spec.len(), ms, ma, mmn, mmx);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f16_roundtrip() {
        for &x in &[0.0f32, 0.5, -0.3, 0.123, -0.9999] {
            let back = f16::from_f32(x).to_f32();
            assert!((back - x).abs() < 1e-3, "{x} -> {back}");
        }
    }

    #[test]
    fn check_stem_accepts_identical_and_rejects_noise() {
        let n = 2000;
        let seg_l: Vec<f32> = (0..n).map(|i| (i as f32 * 0.01).sin() * 0.5).collect();
        let seg_r = seg_l.clone();
        let refer = seg_l.clone();
        assert!(check_stem(&seg_l, &seg_r, &refer, &refer, &seg_l, &seg_r, n));
        let noise: Vec<f32> = (0..n).map(|i| ((i * 7 % 13) as f32 - 6.0) * 0.05).collect();
        assert!(!check_stem(&seg_l, &seg_r, &refer, &refer, &noise, &noise, n));
    }
}
