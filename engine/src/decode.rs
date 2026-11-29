//! Decodificação de áudio (mp3, m4a, flac, wav, ogg…) via symphonia, com reamostragem
//! pra 44.1 kHz (Catmull-Rom). Assim o motor aceita o arquivo direto, sem ffmpeg na mão.

use std::error::Error;
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::DecoderOptions;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

use crate::dsp::SAMPLE_RATE;

/// Decodifica um arquivo de áudio em (esquerda, direita, sample_rate).
fn decode_audio(path: &str) -> Result<(Vec<f32>, Vec<f32>, u32), Box<dyn Error>> {
    let file = std::fs::File::open(path)?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = std::path::Path::new(path).extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe().format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())?;
    let mut format = probed.format;
    let track = format.default_track().ok_or("arquivo sem trilha de áudio")?;
    let track_id = track.id;
    let sr = track.codec_params.sample_rate.ok_or("sample rate desconhecido")?;
    let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default())?;

    let mut left: Vec<f32> = Vec::new();
    let mut right: Vec<f32> = Vec::new();
    let mut sample_buf: Option<SampleBuffer<f32>> = None;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(_) => break, // fim do fluxo
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(symphonia::core::errors::Error::DecodeError(_)) => continue,
            Err(_) => break,
        };
        let spec = *decoded.spec();
        if sample_buf.is_none() {
            sample_buf = Some(SampleBuffer::<f32>::new(decoded.capacity() as u64, spec));
        }
        let buf = sample_buf.as_mut().unwrap();
        buf.copy_interleaved_ref(decoded);
        let ch = spec.channels.count().max(1);
        let s = buf.samples();
        let frames = s.len() / ch;
        for f in 0..frames {
            left.push(s[f * ch]);
            right.push(if ch > 1 { s[f * ch + 1] } else { s[f * ch] });
        }
    }

    if left.is_empty() {
        return Err("não consegui decodificar nenhuma amostra".into());
    }
    Ok((left, right, sr))
}

/// Reamostra por interpolação cúbica (Catmull-Rom). Boa o suficiente pra 48k→44.1k.
fn resample_to(signal: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || signal.is_empty() {
        return signal.to_vec();
    }
    let ratio = to as f64 / from as f64;
    let out_len = (signal.len() as f64 * ratio) as usize;
    let n = signal.len() as isize;
    let at = |j: isize| -> f32 { signal[j.clamp(0, n - 1) as usize] };
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let src = i as f64 / ratio;
        let idx = src.floor() as isize;
        let t = (src - idx as f64) as f32;
        let (p0, p1, p2, p3) = (at(idx - 1), at(idx), at(idx + 1), at(idx + 2));
        let a = -0.5 * p0 + 1.5 * p1 - 1.5 * p2 + 0.5 * p3;
        let b = p0 - 2.5 * p1 + 2.0 * p2 - 0.5 * p3;
        let c = -0.5 * p0 + 0.5 * p2;
        out.push(((a * t + b) * t + c) * t + p1);
    }
    out
}

/// Carrega um áudio qualquer como (esquerda, direita) a 44.1 kHz.
pub fn load_audio(path: &str) -> Result<(Vec<f32>, Vec<f32>), Box<dyn Error>> {
    let (l, r, sr) = decode_audio(path)?;
    let target = SAMPLE_RATE as u32;
    Ok((resample_to(&l, sr, target), resample_to(&r, sr, target)))
}
