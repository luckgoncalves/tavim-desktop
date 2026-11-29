// Decodifica/codifica WAV PCM — sem Web Audio (roda no worker).
// Os stems do motor Rust são WAV 16-bit PCM estéreo a 44.1 kHz; aqui também
// aceitamos 8/24/32-bit int e 32-bit float por segurança.

export function decodeWav(arrayBuffer) {
  const dv = new DataView(arrayBuffer);
  if (dv.getUint32(0, false) !== 0x52494646) throw new Error('não é WAV (RIFF)');      // "RIFF"
  if (dv.getUint32(8, false) !== 0x57415645) throw new Error('não é WAV (WAVE)');      // "WAVE"

  let off = 12;
  let fmt = null;
  let dataOff = -1, dataLen = 0;
  while (off + 8 <= dv.byteLength) {
    const id = dv.getUint32(off, false);
    const size = dv.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 0x666d7420) { // "fmt "
      fmt = {
        format: dv.getUint16(body, true),       // 1 = PCM int, 3 = IEEE float
        channels: dv.getUint16(body + 2, true),
        sampleRate: dv.getUint32(body + 4, true),
        bits: dv.getUint16(body + 14, true),
      };
    } else if (id === 0x64617461) { // "data"
      dataOff = body;
      dataLen = size;
    }
    off = body + size + (size & 1); // chunks são alinhados em 2 bytes
    if (fmt && dataOff >= 0) break;
  }
  if (!fmt || dataOff < 0) throw new Error('WAV sem fmt/data');

  const { channels, bits, format, sampleRate } = fmt;
  const bytesPerSample = bits >> 3;
  const frameBytes = bytesPerSample * channels;
  const frames = Math.floor(dataLen / frameBytes);
  const chans = Array.from({ length: channels }, () => new Float32Array(frames));

  const readSample = (p) => {
    if (format === 3 && bits === 32) return dv.getFloat32(p, true);
    if (bits === 16) return dv.getInt16(p, true) / 32768;
    if (bits === 32) return dv.getInt32(p, true) / 2147483648;
    if (bits === 24) {
      const b0 = dv.getUint8(p), b1 = dv.getUint8(p + 1), b2 = dv.getUint8(p + 2);
      let v = b0 | (b1 << 8) | (b2 << 16);
      if (v & 0x800000) v |= ~0xffffff; // sinal
      return v / 8388608;
    }
    if (bits === 8) return (dv.getUint8(p) - 128) / 128; // 8-bit é unsigned
    throw new Error(`WAV ${bits}-bit não suportado`);
  };

  for (let f = 0; f < frames; f++) {
    const base = dataOff + f * frameBytes;
    for (let c = 0; c < channels; c++) chans[c][f] = readSample(base + c * bytesPerSample);
  }

  const left = chans[0];
  const right = channels > 1 ? chans[1] : chans[0];
  return { left, right, sampleRate, channels };
}

// WAV mono 16-bit PCM (pro click). Devolve ArrayBuffer.
export function encodeWavMono(samples, sampleRate = 44100) {
  return encodeWav([samples], sampleRate);
}

// WAV 16-bit PCM a partir de canais [L] (mono) ou [L, R] (estéreo).
export function encodeWav(channels, sampleRate = 44100) {
  const nch = channels.length;
  const frames = channels[0].length;
  const bytes = 44 + frames * nch * 2;
  const buf = new ArrayBuffer(bytes);
  const dv = new DataView(buf);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };

  wstr(0, 'RIFF');
  dv.setUint32(4, bytes - 8, true);
  wstr(8, 'WAVE');
  wstr(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);              // PCM
  dv.setUint16(22, nch, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * nch * 2, true);
  dv.setUint16(32, nch * 2, true);
  dv.setUint16(34, 16, true);
  wstr(36, 'data');
  dv.setUint32(40, frames * nch * 2, true);

  let p = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      let v = channels[c][i];
      v = v < -1 ? -1 : v > 1 ? 1 : v;
      dv.setInt16(p, v < 0 ? v * 32768 : v * 32767, true);
      p += 2;
    }
  }
  return buf;
}
