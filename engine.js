// 動画を読み込み、切ってつなぎ、書き出す部分。画面には触らない（Node からも試せる）。
import {
  Input, Output, BlobSource, MP4, QTFF,
  Mp4OutputFormat, MovOutputFormat,
  EncodedPacketSink, EncodedVideoPacketSource, EncodedAudioPacketSource,
  AudioSampleSink, AudioSampleSource, AudioSample,
  VideoSampleSink, VideoSampleSource,
  Quality, canEncodeAudio, canEncodeVideo,
} from './vendor/mediabunny.min.mjs';

const EPS = 1e-4;

export class UserError extends Error {}

/** 動画を開いて、長さ・映像の区切り（キーフレーム）の位置などを調べる。 */
export async function openMedia(blob) {
  const input = new Input({ source: new BlobSource(blob), formats: [MP4, QTFF] });
  if (!(await input.canRead())) {
    input.dispose();
    throw new UserError('この形式は読めません（mp4・mov・m4v に対応）');
  }
  const video = await input.getPrimaryVideoTrack();
  if (!video) {
    input.dispose();
    throw new UserError('映像が入っていないファイルです');
  }
  const audio = await input.getPrimaryAudioTrack();
  const vSink = new EncodedPacketSink(video);

  const keyTimes = [];
  for (let p = await vSink.getFirstKeyPacket({ metadataOnly: true }); p;
    p = await vSink.getNextKeyPacket(p, { metadataOnly: true })) {
    keyTimes.push(p.timestamp);
  }
  keyTimes.sort((a, b) => a - b);
  if (!keyTimes.length) {
    input.dispose();
    throw new UserError('映像を読めませんでした');
  }

  const stats = await video.computePacketStats(120);
  const format = await input.getFormat();
  return {
    input, video, audio, vSink,
    isMov: format === QTFF,
    start: keyTimes[0],
    duration: await video.computeDuration(),
    keyTimes,
    frameRate: stats.averagePacketRate || 30,
    width: await video.getDisplayWidth(),
    height: await video.getDisplayHeight(),
    videoCodec: await video.getCodec(),
    audioCodec: audio ? await audio.getCodec() : null,
  };
}

/** t にいちばん近い映像の区切り。 */
export function nearestKey(keyTimes, t) {
  let lo = 0, hi = keyTimes.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keyTimes[mid] < t) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && t - keyTimes[lo - 1] <= keyTimes[lo] - t) lo--;
  return keyTimes[lo];
}

/**
 * クリップ（元の動画の {start, end}。並び順＝書き出す順）を、実際に書き出せる範囲に直す。
 * 無劣化のときは、各クリップの始まりを映像の区切りに合わせる。短すぎて残らないものは外す。
 * 返すもの: [{ start, end, index }]（index は clips の中の位置）
 */
export function resolveClips(media, clips, lossless) {
  const half = 0.5 / media.frameRate;
  const { keyTimes } = media;
  const snap = (t) => (t <= media.start + half ? media.start : nearestKey(keyTimes, t));
  const out = [];
  clips.forEach((c, index) => {
    let start = Math.max(media.start, c.start);
    let end = Math.min(media.duration, c.end);
    if (media.duration - end < half) end = media.duration;
    if (lossless) {
      const others = clips.filter((o) => o !== c);
      let s = snap(start);
      if (!others.some((o) => o.end === c.start)) {
        // 元の動画で手前にあるクリップと重ならないようにする
        const before = Math.max(media.start, ...others.filter((o) => o.end <= c.start + EPS).map((o) => o.end));
        if (s < before - EPS) s = keyTimes.find((k) => k >= start - EPS) ?? Infinity;
      }
      start = s;
      // 分けただけの境目は、続きのクリップの始まりと同じ位置にそろえる
      if (end < media.duration && others.some((o) => o.start === c.end)) end = snap(end);
    }
    if (end - start >= half) out.push({ start, end, index });
  });
  return out;
}

/** 無劣化のときの、区間ごとの実際の始まり・終わりを決める。 */
async function planLossless(media, keeps) {
  const { vSink, duration } = media;
  const meta = { metadataOnly: true };
  const plan = [];
  let offset = 0;
  for (const k of keeps) {
    const startKey = (await vSink.getKeyPacket(k.start + EPS, meta))
      ?? (await vSink.getFirstKeyPacket(meta));
    const S = startKey.timestamp;
    let E = duration, endSeq = Infinity;
    if (k.end < duration - EPS) {
      // 終わりの手前までを、並び順（デコード順）で崩さずに入れる
      const lastKey = await vSink.getKeyPacket(k.end - EPS, meta);
      E = S; endSeq = -1;
      let maxEnd = S;
      for await (const p of vSink.packets(lastKey, undefined, meta)) {
        if (p.type === 'key' && p.sequenceNumber !== lastKey.sequenceNumber) break;
        maxEnd = Math.max(maxEnd, p.timestamp + p.duration);
        if (p.timestamp < k.end - EPS) { endSeq = p.sequenceNumber; E = maxEnd; }
      }
      E = Math.max(E, Math.min(k.end, duration));
    }
    if (E - S < EPS) continue;
    plan.push({ S, E, endSeq, offset });
    offset += E - S;
  }
  return { plan, total: offset };
}

function planExact(keeps) {
  const plan = [];
  let offset = 0;
  for (const k of keeps) {
    plan.push({ S: k.start, E: k.end, endSeq: Infinity, offset });
    offset += k.end - k.start;
  }
  return { plan, total: offset };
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

/**
 * 書き出す。
 * opts: { mode: 'lossless' | 'mp4', gain, mute, target, onProgress, signal }
 */
export async function exportCut(media, clips, opts) {
  const { mode = 'lossless', gain = 1, mute = false, target, onProgress, signal } = opts;
  const lossless = mode === 'lossless';
  const { video, audio, vSink } = media;

  const keeps = resolveClips(media, clips, lossless);
  const { plan, total } = lossless ? await planLossless(media, keeps) : planExact(keeps);
  if (!plan.length) throw new UserError('残る部分がありません');

  const check = () => { if (signal?.aborted) throw new DOMException('中止しました', 'AbortError'); };
  const output = new Output({
    format: lossless && media.isMov ? new MovOutputFormat() : new Mp4OutputFormat(),
    target,
  });

  // ---- 映像 ----
  const vMeta = { transformationMatrix: await video.getTransformationMatrix() };
  let videoGen;
  if (lossless) {
    if (!media.videoCodec) throw new UserError('この映像の形式は無劣化で書き出せません');
    const vSource = new EncodedVideoPacketSource(media.videoCodec);
    output.addVideoTrack(vSource, vMeta);
    const decoderConfig = await video.getDecoderConfig();
    videoGen = (async function* () {
      let seq = 0;
      for (const seg of plan) {
        const startKey = (await vSink.getKeyPacket(seg.S + EPS)) ?? (await vSink.getFirstKeyPacket());
        for await (const p of vSink.packets(startKey)) {
          check();
          if (p.sequenceNumber > seg.endSeq) break;
          if (p.timestamp < seg.S - EPS) continue;
          const ts = p.timestamp - seg.S + seg.offset;
          await vSource.add(p.clone({ timestamp: ts, sequenceNumber: seq }),
            seq === 0 ? { decoderConfig } : undefined);
          seq++;
          onProgress?.(Math.min(1, ts / total));
          yield ts;
        }
      }
    })();
  } else {
    if (!(await video.canDecode())) throw new UserError('このブラウザではこの映像を作り直せません（無劣化モードなら書き出せます）');
    const srcRate = await video.getAverageBitrate();
    const pixels = media.width * media.height;
    const bitrate = Math.round(Math.min(60e6, Math.max(pixels * 4, (media.videoCodec === 'avc' ? 1 : 1.5) * (srcRate || 0))));
    const w = await video.getCodedWidth(), h = await video.getCodedHeight();
    if (!(await canEncodeVideo('avc', { width: w, height: h, bitrate }))) {
      throw new UserError('このブラウザでは mp4 への作り直しができません（無劣化モードなら書き出せます）');
    }
    const vSource = new VideoSampleSource({ codec: 'avc', quality: new Quality({ bitrate }), keyFrameInterval: 2 });
    output.addVideoTrack(vSource, vMeta);
    const sink = new VideoSampleSink(video);
    videoGen = (async function* () {
      let last = -1;
      for (const seg of plan) {
        for await (const s of sink.samples(seg.S, seg.E)) {
          try {
            check();
            const ts = Math.max(seg.offset, s.timestamp - seg.S + seg.offset);
            if (s.timestamp >= seg.E - EPS || ts <= last + EPS) continue;
            last = ts;
            s.setTimestamp(ts);
            await vSource.add(s);
            onProgress?.(Math.min(1, ts / total));
            yield ts;
          } finally { s.close(); }
        }
      }
    })();
  }

  // ---- 音 ----
  const gens = [videoGen];
  const audioCopyable = audio && media.audioCodec && (lossless || media.audioCodec === 'aac');
  if (audio && !mute && gain === 1 && audioCopyable) {
    const aSource = new EncodedAudioPacketSource(media.audioCodec);
    output.addAudioTrack(aSource);
    const aSink = new EncodedPacketSink(audio);
    const decoderConfig = await audio.getDecoderConfig();
    gens.push((async function* () {
      let cursor = 0, seq = 0;
      for (const seg of plan) {
        const first = (await aSink.getPacket(seg.S)) ?? (await aSink.getFirstPacket());
        if (!first) return;
        let shift = null;
        for await (const p of aSink.packets(first)) {
          check();
          const mid = p.timestamp + p.duration / 2;
          if (mid < seg.S) continue;
          if (mid >= seg.E) break;
          const desired = p.timestamp - seg.S + seg.offset;
          if (shift === null) shift = Math.max(0, cursor - desired);
          const ts = desired + shift;
          cursor = ts + p.duration;
          await aSource.add(p.clone({ timestamp: ts, sequenceNumber: seq }),
            seq === 0 ? { decoderConfig } : undefined);
          seq++;
          yield ts;
        }
      }
    })());
  } else if (audio && !mute) {
    if (!(await audio.canDecode())) throw new UserError('このブラウザではこの音を作り直せません（音量 100% の無劣化モードなら書き出せます）');
    const channels = await audio.getNumberOfChannels();
    const sampleRate = await audio.getSampleRate();
    const bitrate = Math.min(320e3, Math.max(channels > 1 ? 192e3 : 128e3, (await audio.getAverageBitrate()) || 0));
    if (!(await canEncodeAudio('aac', { numberOfChannels: channels, sampleRate, bitrate }))) {
      throw new UserError('このブラウザでは音の作り直しができません（音量 100% の無劣化モードなら書き出せます）');
    }
    const aSource = new AudioSampleSource({ codec: 'aac', quality: new Quality({ bitrate }) });
    output.addAudioTrack(aSource);
    const sink = new AudioSampleSink(audio);
    gens.push((async function* () {
      let cursor = 0; // これまでに書いたコマ数
      const write = async (data, ch, rate) => {
        const smp = new AudioSample({ data, format: 'f32', numberOfChannels: ch, sampleRate: rate, timestamp: cursor / rate });
        cursor += data.length / ch;
        await aSource.add(smp);
        smp.close();
      };
      const silence = async (frames, ch, rate) => {
        while (frames > 0) {
          const n = Math.min(frames, rate);
          await write(new Float32Array(n * ch), ch, rate);
          frames -= n;
        }
      };
      for (const seg of plan) {
        const segEnd = Math.round((seg.offset + seg.E - seg.S) * sampleRate);
        for await (const s of sink.samples(seg.S, seg.E)) {
          try {
            check();
            const ch = s.numberOfChannels, rate = s.sampleRate;
            let from = 0, to = s.numberOfFrames;
            if (s.timestamp < seg.S) from = Math.min(to, Math.round((seg.S - s.timestamp) * rate));
            let pos = Math.round((s.timestamp + from / rate - seg.S + seg.offset) * rate);
            if (pos - cursor > 64) await silence(pos - cursor, ch, rate); // 音が無い所は無音で埋める
            pos = cursor;
            if (pos + (to - from) > segEnd) to = from + Math.max(0, segEnd - pos);
            if (to <= from) continue;
            const buf = new Float32Array((to - from) * ch);
            s.copyTo(buf, { planeIndex: 0, format: 'f32', frameOffset: from, frameCount: to - from });
            if (gain !== 1) {
              for (let i = 0; i < buf.length; i++) {
                const v = buf[i] * gain;
                buf[i] = v > 1 ? 1 : v < -1 ? -1 : v;
              }
            }
            await write(buf, ch, rate);
            yield cursor / rate;
          } finally { s.close(); }
        }
        if (segEnd - cursor > 64) await silence(segEnd - cursor, channels, sampleRate);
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
  return { duration: total, segments: plan.length };
}
