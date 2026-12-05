// エキスパートモードの中身：素材を調べる部分と、タイムラインを mp4 に書き出す部分。画面には触らない。
import {
  Input, Output, BlobSource, ALL_FORMATS, Mp4OutputFormat,
  VideoSampleSink, AudioSampleSink, CanvasSource, AudioSampleSource, AudioSample,
  canEncodeVideo, canEncodeAudio,
} from './vendor/mediabunny.min.mjs';
import { buildV, compose, gainAt, clipGain, masterChain, MASTER_DEF } from './expert-render.js';

export class UserError extends Error {}

const IMG = /\.(png|jpe?g|webp|gif|avif|bmp)$/i;
const AUD = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac)$/i;
const VID = /\.(mp4|mov|m4v|webm)$/i;

export function kindOf(file) {
  const t = file.type || '';
  if (t.startsWith('image/') || IMG.test(file.name)) return 'image';
  if (t.startsWith('audio/') || AUD.test(file.name)) return 'audio';
  if (t.startsWith('video/') || VID.test(file.name)) return 'video';
  return null;
}

/** 素材（動画・画像・音）を開いて、長さや大きさを調べる。 */
export async function openAsset(file) {
  let kind = kindOf(file);
  if (!kind) throw new UserError(`${file.name}：対応していない種類のファイルです`);
  if (kind === 'image') {
    let bitmap;
    try { bitmap = await createImageBitmap(file); } catch { throw new UserError(`${file.name}：画像を読めませんでした`); }
    return { kind, name: file.name, file, bitmap, w: bitmap.width, h: bitmap.height, t0: 0, duration: Infinity };
  }
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    if (!(await input.canRead())) throw new UserError(`${file.name}：この形式は読めません`);
    const vt = kind === 'video' ? await input.getPrimaryVideoTrack() : null;
    const at = await input.getPrimaryAudioTrack();
    if (!vt && !at) throw new UserError(`${file.name}：映像も音も入っていません`);
    if (!vt) kind = 'audio';
    const a = { kind, name: file.name, file, input, vt, at: null };
    if (at && (await at.canDecode())) {
      a.at = at;
      a.rate = await at.getSampleRate();
      a.channels = await at.getNumberOfChannels();
    }
    if (vt) {
      if (!(await vt.canDecode())) throw new UserError(`${file.name}：このブラウザでは読めない映像です`);
      a.w = await vt.getDisplayWidth();
      a.h = await vt.getDisplayHeight();
      a.fps = (await vt.computePacketStats(120)).averagePacketRate || 30;
      a.t0 = Math.max(0, await vt.getFirstTimestamp());
      a.duration = await vt.computeDuration();
    } else {
      if (!a.at) throw new UserError(`${file.name}：このブラウザでは読めない音です`);
      a.t0 = Math.max(0, await at.getFirstTimestamp());
      a.duration = await at.computeDuration();
    }
    if (!(a.duration - a.t0 > 0.05)) throw new UserError(`${file.name}：短すぎて使えません`);
    return a;
  } catch (e) {
    input.dispose();
    throw e;
  }
}

/** 映像と音を、だいたい同じ時刻まで交互に進める。 */
async function pump(gens) {
  const st = gens.map((g) => ({ g, t: 0, done: false }));
  for (;;) {
    const live = st.filter((s) => !s.done);
    if (!live.length) break;
    const s = live.reduce((a, b) => (a.t <= b.t ? a : b));
    const goal = s.t + 0.5;
    while (!s.done && s.t < goal) {
      const r = await s.g.next();
      if (r.done) s.done = true; else s.t = Math.max(s.t, r.value);
    }
  }
}

const RATE = 48000, CH = 2, CHUNK = 10, PRE = 0.5;

/** 素材の音を、元の時間 t0〜t1 だけ取り出す。 */
async function decodeRange(sink, a, t0, t1) {
  const rate = a.rate, ch = a.channels;
  const frames = Math.ceil((t1 - t0) * rate);
  if (frames <= 0) return null;
  const buf = new AudioBuffer({ numberOfChannels: ch, length: frames, sampleRate: rate });
  const chans = Array.from({ length: ch }, (_, i) => buf.getChannelData(i));
  for await (const s of sink.samples(t0, t1)) {
    try {
      const off = Math.round((s.timestamp - t0) * rate);
      const from = Math.max(0, -off), to = Math.min(s.numberOfFrames, frames - off);
      if (to <= from) continue;
      const tmp = new Float32Array(to - from);
      for (let i = 0; i < Math.min(ch, s.numberOfChannels); i++) {
        s.copyTo(tmp, { planeIndex: i, format: 'f32-planar', frameOffset: from, frameCount: to - from });
        chans[i].set(tmp, off + from);
      }
    } finally { s.close(); }
  }
  return buf;
}

/**
 * タイムラインを mp4 に書き出す。
 * mute が true なら音を入れない。
 * proj: { w, h, fps }　clips: [{ track:'v'|'a', asset, start, in, dur }]　assets: openAsset の結果に id を付けたもの
 */
export async function exportProject({ proj, clips, assets, master = MASTER_DEF, mute = false, target, onProgress, signal }) {
  const { w, h, fps } = proj;
  const A = new Map(assets.map((a) => [a.id, a]));
  const vClips = clips.filter((c) => c.track === 'v').sort((a, b) => a.start - b.start);
  const total = Math.max(0, ...clips.map((c) => c.start + c.dur));
  const frames = Math.round(total * fps);
  if (!frames) throw new UserError('タイムラインが空です');
  const check = () => { if (signal?.aborted) throw new DOMException('中止しました', 'AbortError'); };

  const bitrate = Math.round(Math.min(60e6, Math.max(2e6, w * h * 4 * Math.max(1, fps / 30))));
  if (!(await canEncodeVideo('avc', { width: w, height: h, bitrate }))) {
    throw new UserError('このブラウザでは mp4 への書き出しができません');
  }
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d', { alpha: false });
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const vSource = new CanvasSource(canvas, { codec: 'avc', bitrate, keyFrameInterval: 2 });
  output.addVideoTrack(vSource, { frameRate: fps });

  const fit = (sw, sh) => {
    const s = Math.min(w / sw, h / sh);
    return [(w - sw * s) / 2, (h - sh * s) / 2, sw * s, sh * s];
  };
  const q = (t) => Math.round(t * fps) / fps;
  const info = buildV(vClips, q).map((x) => ({
    ...x, a: A.get(x.c.asset), rect: fit(A.get(x.c.asset).w, A.get(x.c.asset).h),
    n0: Math.round(x.c.start * fps), n1: Math.min(frames, Math.round((x.c.start + x.c.dur) * fps)),
  }));
  const tClips = clips.filter((c) => c.track === 't' || c.track === 's');
  const draw = (x, g) => {
    if (x.a.kind === 'image') g.drawImage(x.a.bitmap, ...fit(x.a.w, x.a.h));
    else x.sample?.draw(g, ...fit(x.a.w, x.a.h));
  };

  const videoGen = (async function* () {
    const its = new Map(); // 動画クリップごとの、コマを順に取り出す口
    try {
      for (let n = 0; n < frames; n++) {
        check();
        const t = n / fps;
        const act = info.filter((x) => n >= x.n0 && n < x.n1);
        try {
          for (const x of act) {
            if (x.a.kind === 'image') continue;
            let it = its.get(x.c.id);
            if (!it) {
              const times = [];
              for (let k = n; k < x.n1; k++) times.push(Math.min(x.a.duration - 1e-3, x.c.in + (k / fps - x.c.start) * (x.c.speed ?? 1) + 1e-4));
              it = new VideoSampleSink(x.a.vt).samplesAtTimestamps(times)[Symbol.asyncIterator]();
              its.set(x.c.id, it);
            }
            x.sample = (await it.next()).value ?? null;
          }
          compose(ctx, w, h, t, act, draw, tClips.filter((c) => c.start <= t + 1e-6 && t < c.start + c.dur - 1e-6));
          await vSource.add(t, 1 / fps);
        } finally {
          for (const x of act) { x.sample?.close(); x.sample = null; }
        }
        for (const x of act) {
          if (n + 1 >= x.n1 && its.has(x.c.id)) { await its.get(x.c.id).return?.(); its.delete(x.c.id); }
        }
        onProgress?.(Math.min(1, (n + 1) / frames));
        yield (n + 1) / fps;
      }
    } finally {
      for (const it of its.values()) await it.return?.().catch(() => {});
    }
  })();

  const gens = [videoGen];
  const aClips = clips.map((c) => ({ c, a: A.get(c.asset), x: info.find((x) => x.c === c) })).filter((x) => x.a?.at);
  if (aClips.length && !mute) {
    if (!(await canEncodeAudio('aac', { numberOfChannels: CH, sampleRate: RATE, bitrate: 192e3 }))) {
      throw new UserError('このブラウザでは音の書き出しができません');
    }
    const aSource = new AudioSampleSource({ codec: 'aac', bitrate: 192e3 });
    output.addAudioTrack(aSource);
    const aSinks = new Map();
    gens.push((async function* () {
      // 10秒ずつまとめて混ぜる。つなぎ目が乱れないよう、少し手前から計算して手前の分は捨てる。
      for (let c0 = 0; c0 < total; c0 += CHUNK) {
        check();
        const c1 = Math.min(total, c0 + CHUNK);
        const base = Math.max(0, c0 - PRE);
        const len = Math.max(1, Math.round((c1 - base) * RATE));
        const oc = new OfflineAudioContext(CH, len, RATE);
        const mc = masterChain(oc, master);
        mc.output.connect(oc.destination);
        for (const { c, a, x } of aClips) {
          const s0 = Math.max(base, c.start), s1 = Math.min(c1, c.start + c.dur);
          if (s1 - s0 <= 0) continue;
          let sink = aSinks.get(a.id);
          if (!sink) aSinks.set(a.id, sink = new AudioSampleSink(a.at));
          const sp = c.speed ?? 1;
          const buf = await decodeRange(sink, a, c.in + (s0 - c.start) * sp, Math.min(a.duration, c.in + (s1 - c.start) * sp));
          if (!buf) continue;
          const node = new AudioBufferSourceNode(oc, { buffer: buf, playbackRate: sp });
          // 音量・フェード・つなぎの上げ下げを、細かい折れ線にして掛ける
          const env = (t) => clipGain(c, t) * (x ? gainAt(x, t) : 1);
          const n = Math.max(2, Math.ceil((s1 - s0) * 200) + 1);
          const curve = new Float32Array(n);
          let flat = true;
          for (let i = 0; i < n; i++) { curve[i] = env(s0 + ((s1 - s0) * i) / (n - 1)); if (curve[i] !== 1) flat = false; }
          if (!flat && s1 - s0 > 1e-3) {
            const gn = oc.createGain();
            gn.gain.setValueCurveAtTime(curve, s0 - base, s1 - s0);
            node.connect(gn).connect(mc.input);
          } else node.connect(mc.input);
          node.start(s0 - base);
        }
        const out = await oc.startRendering();
        const skip = Math.round((c0 - base) * RATE);
        const n = len - skip;
        if (n <= 0) continue;
        const data = new Float32Array(n * CH);
        for (let ch = 0; ch < CH; ch++) data.set(out.getChannelData(ch).subarray(skip), ch * n);
        const smp = new AudioSample({ data, format: 'f32-planar', numberOfChannels: CH, sampleRate: RATE, timestamp: c0 });
        await aSource.add(smp);
        smp.close();
        yield c1;
      }
    })());
  }

  await output.start();
  try {
    await pump(gens);
    check();
    await output.finalize();
  } catch (e) {
    for (const g of gens) await g.return?.().catch(() => {});
    await output.cancel().catch(() => {});
    throw e;
  }
  onProgress?.(1);
  return { duration: frames / fps };
}
