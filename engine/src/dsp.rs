//! DSP do htdemucs — porte fiel do pacote demucs-web (MIT): STFT/iSTFT radix-2,
//! reflect-pad, e a montagem exata do input/output do modelo. Mesmos números que o
//! worker atual da extensão, pra a saída bater com o que já funciona.

pub const SAMPLE_RATE: usize = 44_100;
pub const FFT_SIZE: usize = 4096;
pub const HOP_SIZE: usize = 1024;
pub const TRAINING_SAMPLES: usize = 343_980; // SEG (~7,8 s)
pub const MODEL_SPEC_BINS: usize = 2048;
pub const MODEL_SPEC_FRAMES: usize = 336;
pub const SEGMENT_OVERLAP: f64 = 0.25;
pub const TRACKS: [&str; 4] = ["drums", "bass", "other", "vocals"];

// intermediários em f64 e cast pra f32, igual ao JS (Math.cos/​sin em f64 → Float32Array)
fn hann_window(size: usize) -> Vec<f32> {
    (0..size)
        .map(|i| (0.5 * (1.0 - (2.0 * std::f64::consts::PI * i as f64 / size as f64).cos())) as f32)
        .collect()
}

fn twiddles(n: usize, inverse: bool) -> (Vec<f32>, Vec<f32>) {
    let sgn = if inverse { 1.0 } else { -1.0 };
    let mut re = vec![0.0f32; n / 2];
    let mut im = vec![0.0f32; n / 2];
    for k in 0..n / 2 {
        let angle = sgn * 2.0 * std::f64::consts::PI * k as f64 / n as f64;
        re[k] = angle.cos() as f32;
        im[k] = angle.sin() as f32;
    }
    (re, im)
}

#[inline]
fn bit_reverse(mut n: usize, bits: u32) -> usize {
    let mut result = 0usize;
    for _ in 0..bits {
        result = (result << 1) | (n & 1);
        n >>= 1;
    }
    result
}

/// FFT de um sinal real (radix-2). Escreve em real_out/imag_out.
fn fft(real_out: &mut [f32], imag_out: &mut [f32], real_in: &[f32], n: usize, tw_re: &[f32], tw_im: &[f32]) {
    let bits = (n as f32).log2() as u32;
    for i in 0..n {
        let j = bit_reverse(i, bits);
        real_out[i] = real_in[j];
        imag_out[i] = 0.0;
    }
    butterflies(real_out, imag_out, n, tw_re, tw_im);
}

/// iFFT (radix-2). Divide por n ao final.
fn ifft(real_out: &mut [f32], imag_out: &mut [f32], real_in: &[f32], imag_in: &[f32], n: usize, tw_re: &[f32], tw_im: &[f32]) {
    let bits = (n as f32).log2() as u32;
    for i in 0..n {
        let j = bit_reverse(i, bits);
        real_out[i] = real_in[j];
        imag_out[i] = imag_in[j];
    }
    butterflies(real_out, imag_out, n, tw_re, tw_im);
    let inv = 1.0 / n as f32;
    for i in 0..n {
        real_out[i] *= inv;
        imag_out[i] *= inv;
    }
}

fn butterflies(real_out: &mut [f32], imag_out: &mut [f32], n: usize, tw_re: &[f32], tw_im: &[f32]) {
    let mut size = 2;
    while size <= n {
        let half = size / 2;
        let step = n / size;
        let mut i = 0;
        while i < n {
            for j in 0..half {
                let k = j * step;
                let t_re = tw_re[k];
                let t_im = tw_im[k];
                let idx1 = i + j;
                let idx2 = i + j + half;
                let e_re = real_out[idx1];
                let e_im = imag_out[idx1];
                let o_re = real_out[idx2] * t_re - imag_out[idx2] * t_im;
                let o_im = real_out[idx2] * t_im + imag_out[idx2] * t_re;
                real_out[idx1] = e_re + o_re;
                imag_out[idx1] = e_im + o_im;
                real_out[idx2] = e_re - o_re;
                imag_out[idx2] = e_im - o_im;
            }
            i += size;
        }
        size *= 2;
    }
}

pub struct Spec {
    pub real: Vec<f32>,
    pub imag: Vec<f32>,
    #[allow(dead_code)]
    pub num_frames: usize,
    pub num_bins: usize,
}

pub fn stft(signal: &[f32], fft_size: usize, hop: usize) -> Spec {
    let num_frames = (signal.len() - fft_size) / hop + 1;
    let num_bins = fft_size / 2 + 1;
    let window = hann_window(fft_size);
    let scale = 1.0 / (fft_size as f32).sqrt();
    let (tw_re, tw_im) = twiddles(fft_size, false);

    let mut spec_real = vec![0.0f32; num_frames * num_bins];
    let mut spec_imag = vec![0.0f32; num_frames * num_bins];
    let mut frame_re = vec![0.0f32; fft_size];
    let mut frame_im = vec![0.0f32; fft_size];
    let mut windowed = vec![0.0f32; fft_size];

    for frame in 0..num_frames {
        let start = frame * hop;
        for i in 0..fft_size {
            windowed[i] = signal[start + i] * window[i];
        }
        fft(&mut frame_re, &mut frame_im, &windowed, fft_size, &tw_re, &tw_im);
        let out_off = frame * num_bins;
        for k in 0..num_bins {
            spec_real[out_off + k] = frame_re[k] * scale;
            spec_imag[out_off + k] = frame_im[k] * scale;
        }
    }
    Spec { real: spec_real, imag: spec_imag, num_frames, num_bins }
}

pub fn istft(spec_real: &[f32], spec_imag: &[f32], num_frames: usize, num_bins: usize, fft_size: usize, hop: usize, length: usize) -> Vec<f32> {
    let output_len = if length > 0 { length } else { (num_frames - 1) * hop + fft_size };
    let mut output = vec![0.0f32; output_len];
    let mut window_sum = vec![0.0f32; output_len];
    let window = hann_window(fft_size);
    let scale = (fft_size as f32).sqrt();
    let (tw_re, tw_im) = twiddles(fft_size, true);

    let mut full_re = vec![0.0f32; fft_size];
    let mut full_im = vec![0.0f32; fft_size];
    let mut out_re = vec![0.0f32; fft_size];
    let mut out_im = vec![0.0f32; fft_size];

    for frame in 0..num_frames {
        full_re.iter_mut().for_each(|v| *v = 0.0);
        full_im.iter_mut().for_each(|v| *v = 0.0);
        for k in 0..num_bins {
            full_re[k] = spec_real[frame * num_bins + k];
            full_im[k] = spec_imag[frame * num_bins + k];
        }
        // simetria hermitiana pra reconstruir o espectro completo
        for k in 1..num_bins - 1 {
            full_re[fft_size - k] = full_re[k];
            full_im[fft_size - k] = -full_im[k];
        }
        ifft(&mut out_re, &mut out_im, &full_re, &full_im, fft_size, &tw_re, &tw_im);
        let start = frame * hop;
        let mut i = 0;
        while i < fft_size && start + i < output_len {
            output[start + i] += out_re[i] * window[i] * scale;
            window_sum[start + i] += window[i] * window[i];
            i += 1;
        }
    }
    for i in 0..output_len {
        if window_sum[i] > 1e-8 {
            output[i] /= window_sum[i];
        }
    }
    output
}

pub fn reflect_pad(signal: &[f32], pad_left: usize, pad_right: usize) -> Vec<f32> {
    let length = signal.len();
    let mut output = vec![0.0f32; pad_left + length + pad_right];
    for i in 0..pad_left {
        let src = (pad_left - i).min(length - 1);
        output[i] = signal[src];
    }
    output[pad_left..pad_left + length].copy_from_slice(signal);
    for i in 0..pad_right {
        let src = (length as isize - 2 - i as isize).max(0) as usize;
        output[pad_left + length + i] = signal[src];
    }
    output
}

/// Monta o input do modelo a partir do trecho estéreo: waveform [2*SEG] e magSpec [4*BINS*FRAMES].
pub struct ModelInput {
    pub waveform: Vec<f32>,
    pub mag_spec: Vec<f32>,
}

pub fn prepare_model_input(left: &[f32], right: &[f32]) -> ModelInput {
    let input_length = TRAINING_SAMPLES;
    let mut padded_left = vec![0.0f32; input_length];
    let mut padded_right = vec![0.0f32; input_length];
    let copy_len = left.len().min(input_length);
    padded_left[..copy_len].copy_from_slice(&left[..copy_len]);
    padded_right[..copy_len].copy_from_slice(&right[..copy_len]);

    let le = (input_length + HOP_SIZE - 1) / HOP_SIZE; // ceil
    let pad = (HOP_SIZE / 2) * 3;
    let pad_right = pad + le * HOP_SIZE - input_length;

    let stft_in_left = reflect_pad(&padded_left, pad, pad_right);
    let stft_in_right = reflect_pad(&padded_right, pad, pad_right);

    let center_pad = FFT_SIZE / 2;
    let centered_left = reflect_pad(&stft_in_left, center_pad, center_pad);
    let centered_right = reflect_pad(&stft_in_right, center_pad, center_pad);

    let s_left = stft(&centered_left, FFT_SIZE, HOP_SIZE);
    let s_right = stft(&centered_right, FFT_SIZE, HOP_SIZE);

    let num_bins = MODEL_SPEC_BINS;
    let num_frames = MODEL_SPEC_FRAMES;
    let frame_offset = 2;
    let mut mag_spec = vec![0.0f32; 4 * num_bins * num_frames];
    for f in 0..num_frames {
        let src_frame = f + frame_offset;
        for b in 0..num_bins {
            let src = src_frame * s_left.num_bins + b;
            mag_spec[0 * num_bins * num_frames + b * num_frames + f] = s_left.real[src];
            mag_spec[1 * num_bins * num_frames + b * num_frames + f] = s_left.imag[src];
            mag_spec[2 * num_bins * num_frames + b * num_frames + f] = s_right.real[src];
            mag_spec[3 * num_bins * num_frames + b * num_frames + f] = s_right.imag[src];
        }
    }

    let mut waveform = vec![0.0f32; 2 * input_length];
    waveform[..input_length].copy_from_slice(&padded_left);
    waveform[input_length..].copy_from_slice(&padded_right);

    ModelInput { waveform, mag_spec }
}

/// Espectro complexo de uma faixa a partir da saída de frequência do modelo (standaloneMask).
struct TrackSpec {
    left_real: Vec<f32>,
    left_imag: Vec<f32>,
    right_real: Vec<f32>,
    right_imag: Vec<f32>,
}

fn track_spec(freq: &[f32], t: usize) -> TrackSpec {
    let bins = MODEL_SPEC_BINS;
    let frames = MODEL_SPEC_FRAMES;
    let n = bins * frames;
    let base = t * 4 * n;
    let mut ts = TrackSpec {
        left_real: vec![0.0; n],
        left_imag: vec![0.0; n],
        right_real: vec![0.0; n],
        right_imag: vec![0.0; n],
    };
    for f in 0..frames {
        for b in 0..bins {
            let out = b * frames + f;
            ts.left_real[out] = freq[base + 0 * n + b * frames + f];
            ts.left_imag[out] = freq[base + 1 * n + b * frames + f];
            ts.right_real[out] = freq[base + 2 * n + b * frames + f];
            ts.right_imag[out] = freq[base + 3 * n + b * frames + f];
        }
    }
    ts
}

/// Volta o espectro da faixa pro tempo (standaloneIspec), com os offsets do demucs.
pub fn ispec_track(freq: &[f32], t: usize, target_length: usize) -> (Vec<f32>, Vec<f32>) {
    let ts = track_spec(freq, t);
    let bins = MODEL_SPEC_BINS;
    let frames = MODEL_SPEC_FRAMES;
    let hop = HOP_SIZE;
    let padded_bins = bins + 1;
    let padded_frames = frames + 4;

    let pad_channel = |real: &[f32], imag: &[f32]| -> (Vec<f32>, Vec<f32>) {
        let mut pr = vec![0.0f32; padded_frames * padded_bins];
        let mut pi = vec![0.0f32; padded_frames * padded_bins];
        for f in 0..frames {
            for b in 0..bins {
                let src = b * frames + f;
                let dst = (f + 2) * padded_bins + b;
                pr[dst] = real[src];
                pi[dst] = imag[src];
            }
        }
        (pr, pi)
    };

    let (l_re, l_im) = pad_channel(&ts.left_real, &ts.left_imag);
    let (r_re, r_im) = pad_channel(&ts.right_real, &ts.right_imag);

    let center_pad = FFT_SIZE / 2;
    let pad = (hop / 2) * 3;
    let istft_len = (padded_frames - 1) * hop + FFT_SIZE;

    let left_out = istft(&l_re, &l_im, padded_frames, padded_bins, FFT_SIZE, hop, istft_len);
    let right_out = istft(&r_re, &r_im, padded_frames, padded_bins, FFT_SIZE, hop, istft_len);

    let off = center_pad + pad;
    let left = left_out[off..off + target_length].to_vec();
    let right = right_out[off..off + target_length].to_vec();
    (left, right)
}
