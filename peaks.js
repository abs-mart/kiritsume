// 音の波形。1秒を rate 個に分け、それぞれの中でいちばん大きい音の大きさ（0〜1）を入れる。
// 長い動画でも固まらないよう、音を少しずつ読みながら作り、途中経過を onPart で知らせる。
import { AudioSampleSink } from './vendor/mediabunny.min.mjs';

export async function makePeaks(track, duration, rate, { onPart, stale } = {}) {
  const peaks = new Float32Array(Math.max(1, Math.ceil(duration * rate) + 1));
  let buf = null, last = performance.now();
  for await (const s of new AudioSampleSink(track).samples()) {
    try {
      if (stale?.()) return null;
      const n = s.numberOfFrames, k = rate / s.sampleRate, base = s.timestamp * rate;
      if (!buf || buf.length < n) buf = new Float32Array(n);
      for (let c = 0; c < s.numberOfChannels; c++) {
        s.copyTo(buf, { planeIndex: c, format: 'f32-planar', frameOffset: 0, frameCount: n });
        for (let j = 0; j < n; j++) {
          const i = Math.floor(base + j * k);
          if (i < 0 || i >= peaks.length) continue;
          const v = buf[j] < 0 ? -buf[j] : buf[j];
          if (v > peaks[i]) peaks[i] = v;
        }
      }
    } finally { s.close(); }
    if (performance.now() - last > 300) { last = performance.now(); onPart?.(peaks); }
  }
  return peaks;
}

/**
 * 波形を描く。横の x（0〜w）が元の音の何秒目かを srcAt(x) で返す。
 */
export function drawPeaks(g, peaks, rate, x0, y, w, h, srcAt, color) {
  g.fillStyle = color;
  const mid = y + h / 2;
  for (let x = 0; x < w; x++) {
    const i0 = Math.floor(srcAt(x) * rate);
    const i1 = Math.max(i0 + 1, Math.floor(srcAt(x + 1) * rate));
    let m = 0;
    for (let i = Math.max(0, i0); i < i1 && i < peaks.length; i++) if (peaks[i] > m) m = peaks[i];
    const hh = Math.max(1, Math.min(1, m) * (h - 2));
    g.fillRect(x0 + x, mid - hh / 2, 1, hh);
  }
}
