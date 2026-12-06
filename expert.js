// エキスパートモードの画面。タイムラインは「映像」1本（すき間なく詰まる）と「音」1本（好きな位置に置ける）。
import { BufferTarget, StreamTarget } from './vendor/mediabunny.min.mjs';
import { openAsset, exportProject, UserError } from './expert-engine.js';
import { saveScreenshot } from './screenshot.js';
import { isProjectFile, own, readProject, relink, saveXml, savePackage, askSaveKind, ProjectError } from './project.js';
import { makePeaks, drawPeaks } from './peaks.js';
import {
  TR, LOOKS, MOTION_KEYS, MOTION_DEF, MASTER_DEF, motionAt, hasColor, trLen, endLen, packV, buildV, compose, gainAt, clipGain, masterChain,
  parseSrt,
} from './expert-render.js';

const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmt = (t) => {
  t = Math.max(0, t);
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  const ss = s.toFixed(2).padStart(5, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
};
const say = (text, err = false) => { $('msg').textContent = text; $('msg').classList.toggle('err', err); };

const MIN = 0.1;        // クリップのいちばん短い長さ（秒）
const IMG_LEN = 5;      // 画像を置いたときの長さ（秒）
const PEAK_RATE = 50;   // 波形の細かさ（1秒あたり）
const WAVE_H = 22;     // 映像クリップの下に出す、中の音の波形の高さ

const st = {
  assets: [],           // 素材 { id, kind, name, file, url, w, h, fps, t0, duration, els, thumbs, peaks, ... }
  clips: [],            // { id, track:'v'|'a', asset, start, in, dur }　start＝タイムライン上の位置、in＝素材の何秒目から
  markers: [],          // { id, t }
  master: structuredClone(MASTER_DEF), // 全体の音（EQ・リミッター）
  sel: null, selMk: null, tab: 'tr',
  t: 0, playing: false,
  pps: 40, snap: true,  // pps＝1秒あたりの横幅（px）
  hist: [], hi: -1,
  proj: { w: 1920, h: 1080, srcW: 1920, srcH: 1080, ratio: 'src', fps: 30, srcFps: 30, fpsMode: 'src', set: false }, // srcW・srcH・srcFps＝最初に入れた動画の大きさとコマ数。fpsMode＝'src' か選んだコマ数
  busy: false, abort: null,
};
window.__ex = st;
let uid = 1;

const tl = $('tl'), inner = $('tlInner'), pv = $('pv');
const A = (id) => st.assets.find((a) => a.id === id);
const clip = (id) => st.clips.find((c) => c.id === id);
const fps = () => st.proj.fps;
const q = (t) => Math.round(t * fps()) / fps();
const total = () => Math.max(0, ...st.clips.map((c) => c.start + c.dur));
const track = (k) => st.clips.filter((c) => c.track === k).sort((a, b) => a.start - b.start);
const spd = (c) => c.speed ?? 1;
const isText = (c) => c.track === 't' || c.track === 's';
const nameOf = (c) => A(c.asset)?.name ?? (String(c.text ?? '').split('\n')[0] || '（文字なし）');
const TRACKS = [['t', 'trackT'], ['s', 'trackS'], ['v', 'trackV'], ['a', 'trackA']];
const covers = (c, t) => c.start <= t + 1e-6 && t < c.start + c.dur - 1e-6;
/** t に掛かっているクリップ。つなぎで2つ重なっている間は、後から始まった方。 */
const clipAt = (k, t) => track(k).filter((c) => covers(c, t)).pop();

/** 映像トラックをすき間なく詰める。list を渡すとその順番で並べる。 */
function pack(list = track('v')) { packV(list, q); }
/** 音・文字のトラックで、ほかのクリップと重ならない、want にいちばん近い位置。 */
function place(c, want) {
  const others = track(c.track).filter((o) => o !== c);
  let best = null, g0 = 0;
  for (const o of [...others, null]) {
    const g1 = o ? o.start : Infinity;
    if (g1 - g0 >= c.dur - 1e-6) {
      const p = clamp(want, g0, g1 - c.dur);
      if (best === null || Math.abs(p - want) < Math.abs(best - want)) best = p;
    }
    if (o) g0 = o.start + o.dur;
  }
  return best ?? g0;
}
function setT(t) { st.t = clamp(t, 0, total()); }

// ---------- 履歴 ----------
const snapshot = () => JSON.stringify({ clips: st.clips, markers: st.markers, master: st.master, ratio: st.proj.ratio, fps: st.proj.fpsMode });
function commit(label) {
  st.hist.length = st.hi + 1;
  st.hist.push({ label, data: snapshot() });
  if (st.hist.length > 300) st.hist.shift();
  st.hi = st.hist.length - 1;
  render();
}
function goHist(i) {
  if (st.busy || i < 0 || i >= st.hist.length || i === st.hi) return;
  pause();
  const d = JSON.parse(st.hist[i].data);
  st.clips = d.clips;
  st.markers = d.markers;
  st.master = d.master ?? structuredClone(MASTER_DEF);
  applyMaster();
  if ((d.ratio ?? 'src') !== st.proj.ratio) { st.proj.ratio = d.ratio ?? 'src'; applyRatio(); }
  if ((d.fps ?? 'src') !== st.proj.fpsMode) { st.proj.fpsMode = d.fps ?? 'src'; applyFps(); } // クリップは記録の位置のまま
  st.hi = i;
  if (!clip(st.sel)) st.sel = null;
  if (!st.markers.some((m) => m.id === st.selMk)) st.selMk = null;
  setT(st.t);
  say('');
  render();
}

// ---------- 素材の読み込み ----------
function loadEl(a) {
  const make = () => {
    const el = document.createElement(a.kind === 'video' ? 'video' : 'audio');
    el.preload = 'auto';
    el.playsInline = true;
    el.src = a.url;
    return el;
  };
  // 同じ素材のクリップが隣り合っても切れ目なく再生できるよう、2つ用意して交互に使う
  a.els = [make(), make()];
  for (const el of a.els) hook(el);
  return new Promise((ok, ng) => {
    a.els[0].onloadedmetadata = ok;
    a.els[0].onerror = () => ng(new UserError(`${a.name}：このブラウザでは再生できない形式です`));
  });
}

/** 素材を1つ開く（再生用の要素まで用意する）。失敗したら投げる。 */
async function loadAsset(f, id) {
  let a = null;
  try {
    a = await openAsset(f);
    a.id = id;
    a.url = URL.createObjectURL(f);
    a.thumbs = [];
    if (a.kind !== 'image') await loadEl(a);
    return a;
  } catch (e) {
    a?.input?.dispose();
    if (a?.url) URL.revokeObjectURL(a.url);
    throw e;
  }
}
/** 素材の一覧に出す縮小画像と、波形を作る（裏で少しずつ） */
function makeLooks(a) {
  if (a.kind === 'video') { makeThumbs(a); makeVideoPeaks(a); }
  else if (a.kind === 'image') makeImageThumb(a);
  else makeAudioPeaks(a);
}

async function addFiles(files) {
  if (st.busy || !files.length) return;
  const added = [], errors = [];
  for (const f of files) {
    if (/\.srt$/i.test(f.name)) {
      const n = importSrt(await f.text());
      if (n) added.push(f.name); else errors.push(`${f.name}：字幕を読み取れませんでした`);
      continue;
    }
    say(`読み込み中… ${f.name}`);
    let a = null;
    try {
      a = await loadAsset(f, 'a' + uid++);
    } catch (e) {
      errors.push(e instanceof UserError ? e.message : `${f.name}：読み込めませんでした（${e.message}）`);
      continue;
    }
    st.assets.push(a);
    if (a.kind === 'video' && !st.proj.set) {
      // 書き出す画面の大きさとコマ数は、最初に入れた動画に合わせる
      st.proj = { ...st.proj, srcW: a.w, srcH: a.h, srcFps: clamp(Math.round(a.fps), 10, 60), set: true };
      applyRatio();
      applyFps();
      snapToFrames();
    }
    addClip(a);
    added.push(a.name);
    makeLooks(a);
  }
  if (st.assets.length || st.clips.length) { $('drop').hidden = true; $('editor').hidden = false; }
  sizePreview();
  if (added.length) commit(added.length === 1 ? `追加：${added[0]}` : `素材を${added.length}個追加`);
  say(errors.join('　／　'), errors.length > 0);
  if (added.length && st.hist.length <= 2) fitAll();
}

/** 素材をタイムラインに置く。動画と画像は映像トラックの最後、音は再生位置の近くの空いている所。 */
function addClip(a) {
  const c = { id: 'c' + uid++, track: a.kind === 'audio' ? 'a' : 'v', asset: a.id, start: 0, in: a.t0, dur: IMG_LEN };
  if (a.kind !== 'image') {
    const len = a.duration - a.t0;
    c.dur = Math.max(Math.min(len, MIN), Math.floor(len * fps() + 1e-6) / fps());
  }
  if (c.track === 'v') {
    st.clips.push(c);
    pack([...track('v').filter((o) => o !== c), c]);
  } else {
    c.start = place(c, q(st.t));
    st.clips.push(c);
  }
  return c;
}

// 画面の比率。短い辺は最初に入れた動画のまま、長い辺を比率に合わせる（1080 の動画なら 9:16 は 1080×1920）。
const RATIOS = { src: null, '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5] };
function applyRatio() {
  const p = st.proj, r = RATIOS[p.ratio];
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  if (!r) { p.w = even(p.srcW); p.h = even(p.srcH); }
  else {
    const short = Math.min(p.srcW, p.srcH);
    if (r[0] >= r[1]) { p.h = even(short); p.w = even((short * r[0]) / r[1]); }
    else { p.w = even(short); p.h = even((short * r[1]) / r[0]); }
  }
  sizePreview();
}
// 1秒あたりのコマ数。「元の動画に合わせる」なら最初に入れた動画のコマ数
function applyFps() {
  const p = st.proj;
  p.fps = p.fpsMode === 'src' ? p.srcFps : +p.fpsMode;
}
/** クリップとマーカーの位置を、今のコマ数の区切りに合わせ直す。 */
function snapToFrames() {
  for (const c of st.clips) { c.start = q(c.start); c.dur = Math.max(MIN, q(c.dur)); }
  for (const m of st.markers) m.t = q(m.t);
  pack();
  setT(q(st.t));
}
function sizePreview() {
  const s = Math.min(1, 1280 / st.proj.w);
  const w = Math.round(st.proj.w * s), h = Math.round(st.proj.h * s);
  if (pv.width !== w || pv.height !== h) { pv.width = w; pv.height = h; }
}

async function makeThumbs(a) {
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = a.url;
  try {
    if (v.readyState < 2) await new Promise((ok, ng) => { v.onloadeddata = ok; v.onerror = ng; });
    const len = a.duration - a.t0;
    const n = clamp(Math.ceil(len / 2), 4, 40);
    for (let i = 0; i < n; i++) {
      const t = Math.min(a.duration - 0.05, a.t0 + (i + 0.5) * (len / n));
      await new Promise((ok, ng) => { v.onseeked = ok; v.onerror = ng; v.currentTime = t; });
      const cv = document.createElement('canvas');
      cv.width = 160; cv.height = Math.max(2, Math.round(160 * a.h / a.w));
      cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
      a.thumbs.push({ t, cv });
      if (i === 0) renderBin();
      queueClipDraw();
    }
  } catch { /* 小さな絵が出せなくても編集はできる */ }
  v.removeAttribute('src');
  v.load();
}
function makeImageThumb(a) {
  const cv = document.createElement('canvas');
  cv.width = 160; cv.height = Math.max(2, Math.round(160 * a.h / a.w));
  cv.getContext('2d').drawImage(a.bitmap, 0, 0, cv.width, cv.height);
  a.thumbs.push({ t: 0, cv });
}
/** 動画の中の音の波形。映像クリップの下の帯に描く。 */
async function makeVideoPeaks(a) {
  if (!a.at) return;
  try {
    const peaks = await makePeaks(a.at, a.duration, PEAK_RATE, { onPart: (p) => { a.peaks = p; queueClipDraw(); } });
    if (peaks) { a.peaks = peaks; queueClipDraw(); }
  } catch { /* 波形が出せなくても編集はできる */ }
}
async function makeAudioPeaks(a) {
  if (a.file.size > 300e6) return;
  try {
    const buf = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(await a.file.arrayBuffer());
    const d = buf.getChannelData(0);
    const step = buf.sampleRate / PEAK_RATE;
    const peaks = new Float32Array(Math.ceil(d.length / step));
    for (let i = 0; i < peaks.length; i++) {
      let m = 0;
      for (let j = Math.floor(i * step), e = Math.min(d.length, Math.floor((i + 1) * step)); j < e; j++) {
        const v = d[j] < 0 ? -d[j] : d[j];
        if (v > m) m = v;
      }
      peaks[i] = m;
    }
    a.peaks = peaks;
    queueClipDraw();
  } catch { /* 波形が出せなくても編集はできる */ }
}

// ---------- 編集 ----------
function cutHere() {
  if (st.busy) return;
  pause();
  const t = q(st.t);
  const picked = clip(st.sel);
  const under = (c) => t > c.start + 0.5 / fps() && t < c.start + c.dur - 0.5 / fps();
  let targets = picked && under(picked) ? [picked] : st.clips.filter((c) => under(c) && !isText(c)); // 文字は、選んだときだけ切る
  const vs = targets.filter((c) => c.track === 'v').sort((a, b) => a.start - b.start);
  targets = targets.filter((c) => c.track !== 'v' || c === vs[vs.length - 1]); // つなぎで重なっている所は、後ろのクリップだけ切る
  if (!targets.length) { say('ここでは切れません（再生位置をクリップの途中に置いてください）', true); return; }
  for (const c of targets) {
    const d = q(t - c.start);
    const right = { ...JSON.parse(JSON.stringify(c)), id: 'c' + uid++, start: c.start + d, in: !A(c.asset) || A(c.asset).kind === 'image' ? c.in : c.in + d * spd(c), dur: c.dur - d };
    if (c.kf?.length) {
      // キーフレームは、切った所の値を両側に置いて分ける
      const v = motionAt(c, d);
      const at = (t) => ({ t, ...Object.fromEntries(MOTION_KEYS.map((k) => [k, v[k]])) });
      right.kf = [at(0), ...c.kf.filter((k) => k.t > d + 1e-6).map((k) => ({ ...k, t: k.t - d }))];
      c.kf = [...c.kf.filter((k) => k.t < d - 1e-6), at(d)];
    }
    delete right.tr;      // 切った所はそのままつながる
    delete c.trEnd;
    delete right.fadeIn;
    delete c.fadeOut;
    c.dur = d;
    st.clips.push(right);
  }
  pack();
  say('');
  commit('カット');
}
function deleteSel() {
  if (st.busy) return;
  if (st.selMk) {
    st.markers = st.markers.filter((m) => m.id !== st.selMk);
    st.selMk = null;
    commit('マーカーを削除');
    return;
  }
  const c = clip(st.sel);
  if (!c) return;
  pause();
  st.clips = st.clips.filter((o) => o !== c);
  st.sel = null;
  pack();
  setT(st.t);
  say('');
  commit('削除');
}
function addMarker() {
  if (st.busy) return;
  const t = q(st.t);
  if (st.markers.some((m) => Math.abs(m.t - t) < 0.5 / fps())) { say('ここにはもうマーカーがあります', true); return; }
  const m = { id: 'm' + uid++, t };
  st.markers.push(m);
  st.selMk = m.id; st.sel = null;
  say('');
  commit(`マーカー（${fmt(t)}）`);
}
function stepPoint(dir) {
  pause();
  const pts = [0, total(), ...st.markers.map((m) => m.t), ...st.clips.flatMap((c) => [c.start, c.start + c.dur])].sort((a, b) => a - b);
  const t = st.t;
  setT(dir < 0 ? (pts.reverse().find((p) => p < t - 0.01) ?? 0) : (pts.find((p) => p > t + 0.01) ?? total()));
  revealHead();
}
function stepFrame(dir) { pause(); setT(q(st.t) + dir / fps()); revealHead(); }
function goEdge(end) { pause(); setT(end ? total() : 0); revealHead(); }

// ---------- スナップ ----------
function snapT(t, opt = {}) {
  $('snapLine').hidden = true;
  if (!st.snap) return t;
  const cand = [0];
  if (opt.head !== false) cand.push(st.t);
  for (const m of st.markers) if (m.id !== opt.mk) cand.push(m.t);
  for (const c of st.clips) {
    if (c.id === opt.ex || (opt.skipV && c.track === 'v')) continue;
    cand.push(c.start, c.start + c.dur);
  }
  let best = null;
  for (const c of cand) if (best === null || Math.abs(c - t) < Math.abs(best - t)) best = c;
  if (best === null || Math.abs(best - t) > (opt.px ?? 8) / st.pps) return t;
  $('snapLine').hidden = false;
  $('snapLine').style.left = `${best * st.pps}px`;
  return best;
}

// ---------- タイムラインの操作 ----------
const xToT = (clientX) => (clientX - inner.getBoundingClientRect().left) / st.pps;
let drag = null;

inner.addEventListener('pointerdown', (e) => {
  if (st.busy || e.button !== 0) return;
  inner.setPointerCapture(e.pointerId);
  pause();
  say('');
  const t0 = xToT(e.clientX);
  const mkEl = e.target.closest('.mk');
  const clipEl = e.target.closest('.clip');
  if (mkEl) {
    const m = st.markers.find((k) => k.id === mkEl.dataset.id);
    st.selMk = m.id; st.sel = null;
    setT(m.t);
    drag = { type: 'mk', m, t0, orig: m.t, moved: false };
  } else if (clipEl) {
    const c = clip(clipEl.dataset.id);
    st.sel = c.id; st.selMk = null;
    const r = clipEl.getBoundingClientRect();
    const edge = Math.min(8, r.width / 4);
    const type = e.clientX - r.left < edge ? 'L' : r.right - e.clientX < edge ? 'R' : 'move';
    drag = { type, c, t0, orig: { ...c }, before: snapshot(), moved: false, x0: e.clientX, order: track('v') };
  } else {
    st.sel = null; st.selMk = null;
    drag = { type: 'scrub' };
    setT(snapT(t0, { head: false, px: 6 }));
  }
  render();
});

inner.addEventListener('pointermove', (e) => {
  if (!drag) return;
  lastMove = { clientX: e.clientX };
  onMove(lastMove);
  if (!autoRaf) autoRaf = requestAnimationFrame(autoScroll);
});

// ドラッグ中に、タイムラインの左右の端へ近づけたら、その方向へ自動で流す（端に近いほど速く）
let lastMove = null, autoRaf = 0;
function autoScroll() {
  autoRaf = 0;
  if (!drag || !lastMove) return;
  const r = tl.getBoundingClientRect(), x = lastMove.clientX, EDGE = 40;
  let v = 0;
  if (x < r.left + EDGE) v = -Math.min(24, Math.ceil((r.left + EDGE - x) / 3));
  else if (x > r.right - EDGE) v = Math.min(24, Math.ceil((x - (r.right - EDGE)) / 3));
  if (!v) return;
  const before = tl.scrollLeft;
  tl.scrollLeft = Math.max(0, before + v);
  if (tl.scrollLeft === before) return; // もう端まで来ている
  onMove(lastMove);
  autoRaf = requestAnimationFrame(autoScroll);
}

function onMove(e) {
  const tp = xToT(e.clientX);
  if (drag.type === 'scrub') { setT(snapT(tp, { head: false, px: 6 })); return; }
  if (!drag.moved && Math.abs(e.clientX - (drag.x0 ?? e.clientX)) < 4 && drag.type !== 'mk') return;
  const d = tp - drag.t0;
  if (drag.type === 'mk') {
    if (!drag.moved && Math.abs(d * st.pps) < 4) return;
    drag.moved = true;
    drag.m.t = clamp(q(snapT(drag.orig + d, { mk: drag.m.id, head: false })), 0, Math.max(total(), drag.orig));
    setT(drag.m.t);
    renderMarkers();
    return;
  }
  drag.moved = true;
  const { c, orig: o } = drag;
  const a = A(c.asset) ?? { kind: 'image' }; // 文字は画像と同じで、好きな長さにできる
  const isV = c.track === 'v';
  const sOpt = { ex: c.id, skipV: isV };
  if (drag.type === 'R') {
    let max = a.kind === 'image' ? Infinity : (a.duration - o.in) / spd(o);
    if (!isV) {
      const next = track(c.track).find((k) => k !== c && k.start >= o.start + o.dur - 1e-6);
      if (next) max = Math.min(max, next.start - o.start);
    }
    c.dur = clamp(q(snapT(o.start + o.dur + d, sOpt) - o.start), Math.min(MIN, max), max);
    if (isV) pack(drag.order);
  } else if (drag.type === 'L') {
    let min = a.kind === 'image' ? -Infinity : -(o.in - a.t0) / spd(o);
    if (!isV) {
      const prev = track(c.track).filter((k) => k !== c && k.start + k.dur <= o.start + 1e-6).pop();
      min = Math.max(min, (prev ? prev.start + prev.dur : 0) - o.start);
    }
    const delta = clamp(q(snapT(o.start + d, sOpt) - o.start), min, o.dur - MIN);
    // 映像トラックでは、ドラッグ中だけ端が動いて見え、離したときに詰まる
    c.start = o.start + delta;
    if (a.kind !== 'image') c.in = o.in + delta * spd(o);
    if (o.kf) c.kf = o.kf.map((k) => ({ ...k, t: k.t - delta })); // キーフレームは絵に付いたまま
    c.dur = o.dur - delta;
  } else if (isV) {
    const others = track('v').filter((k) => k !== c);
    let idx = 0, acc = 0;
    for (const k of others) { if (tp > acc + k.dur / 2) idx++; acc += k.dur; }
    others.splice(idx, 0, c);
    pack(others);
  } else {
    let want = o.start + d;
    const s = snapT(want, sOpt);
    if (s !== want) want = s;
    else {
      const en = snapT(want + c.dur, sOpt);
      if (en !== want + c.dur) want = en - c.dur;
    }
    c.start = place(c, Math.max(0, q(want)));
  }
  render();
}

function endDrag(e) {
  if (!drag) return;
  const d = drag;
  drag = null;
  lastMove = null;
  $('snapLine').hidden = true;
  if (d.type === 'mk') {
    if (d.moved && d.m.t !== d.orig) commit('マーカーを移動');
  } else if (d.type !== 'scrub') {
    if (d.c.track === 'v') pack(d.type === 'move' ? undefined : d.order);
    if (!d.moved) setT(snapT(xToT(e.clientX), { head: false, px: 6 }));
    else if (snapshot() !== d.before) {
      setT(st.t);
      commit(d.type === 'move' ? (d.c.track === 'v' ? '並べ替え' : '移動') : '長さを変更');
      return;
    }
  }
  $('snapLine').hidden = true;
  render();
}
inner.addEventListener('pointerup', endDrag);
inner.addEventListener('pointercancel', endDrag);

tl.addEventListener('scroll', () => { drawRuler(); queueClipDraw(); });
tl.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  setZoom(st.pps * Math.exp(-e.deltaY * 0.01));
}, { passive: false });

// ---------- 拡大 ----------
const PPS_MIN = 2, PPS_MAX = 400;
function setZoom(pps) {
  const headX = st.t * st.pps - tl.scrollLeft;
  st.pps = clamp(pps, PPS_MIN, PPS_MAX);
  render();
  tl.scrollLeft = st.t * st.pps - clamp(headX, 0, tl.clientWidth);
  $('zoom').value = Math.round(100 * Math.log(st.pps / PPS_MIN) / Math.log(PPS_MAX / PPS_MIN));
}
function fitAll() {
  const T = total();
  if (!T) return;
  setZoom((tl.clientWidth - 40) / T);
  tl.scrollLeft = 0;
}
function revealHead() {
  const x = st.t * st.pps;
  if (x < tl.scrollLeft + 10 || x > tl.scrollLeft + tl.clientWidth - 30) tl.scrollLeft = Math.max(0, x - 60);
}

// ---------- 表示 ----------
function render() {
  const T = total();
  inner.style.width = `${Math.max(tl.clientWidth, T * st.pps + tl.clientWidth * 0.5)}px`;
  for (const [k, boxId] of TRACKS) {
    const box = $(boxId);
    box.textContent = '';
    for (const c of st.clips) {
      if (c.track !== k) continue;
      const el = document.createElement('div');
      el.className = `clip ${k}${c.id === st.sel ? ' sel' : ''}${drag?.moved && drag.c === c ? ' drag' : ''}`;
      el.dataset.id = c.id;
      el.style.left = `${c.start * st.pps}px`;
      el.style.width = `${Math.max(2, c.dur * st.pps)}px`;
      el.title = `${nameOf(c)}　${fmt(c.dur)}`;
      el.append(document.createElement('canvas'));
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = nameOf(c);
      if (spd(c) !== 1) nm.textContent += `　${spd(c)}倍速`;
      if (c.dur * st.pps > 40) el.append(nm);
      for (const [key, cls] of [['fadeIn', 'fin'], ['fadeOut', 'fout']]) {
        if (!c[key]) continue;
        const f = document.createElement('i');
        f.className = `fade ${cls}`;
        f.style.width = `${Math.min(c[key], c.dur) * st.pps}px`;
        el.append(f);
      }
      for (const kf of c.kf ?? []) {
        if (kf.t < -1e-6 || kf.t > c.dur + 1e-6) continue;
        const dot = document.createElement('i');
        dot.className = 'kf';
        dot.style.left = `${kf.t * st.pps}px`;
        el.append(dot);
      }
      box.append(el);
    }
  }
  for (const x of buildV(track('v'), q)) {
    // つなぎの印
    const spans = [];
    if (x.head) spans.push(x.head.t1 - x.head.t0 < trLen(track('v')[track('v').indexOf(x.c) - 1], x.c, q) - 1e-6
      ? [2 * x.head.t0 - x.head.t1, x.head.t1, x.c.tr.type]      // 黒・白フェードは切れ目の前後にまたがる
      : [x.head.t0, x.head.t1, x.c.tr.type]);
    if (x.tail && x.c.trEnd && track('v').at(-1) === x.c) spans.push([x.tail.t0, x.tail.t1, x.c.trEnd.type]);
    for (const [t0, t1, ty] of spans) {
      const el = document.createElement('div');
      el.className = `trMark ${ty}`;
      el.style.left = `${t0 * st.pps}px`;
      el.style.width = `${Math.max(4, (t1 - t0) * st.pps)}px`;
      el.title = `${TR[ty]}（${(t1 - t0).toFixed(1)}秒）`;
      $('trackV').append(el);
    }
  }
  renderMarkers();
  renderBin();
  renderHist();
  renderInspector();
  drawRuler();
  drawClips();

  const c = clip(st.sel);
  $('btnDel').disabled = st.busy || (!c && !st.selMk);
  $('btnCut').disabled = $('btnMark').disabled = st.busy || !st.clips.length;
  $('btnText').disabled = st.busy;
  $('btnUndo').disabled = st.busy || st.hi <= 0;
  $('btnRedo').disabled = st.busy || st.hi >= st.hist.length - 1;
  $('btnSnap').classList.toggle('on', st.snap);
  $('btnSnap').textContent = st.snap ? 'スナップ：入' : 'スナップ：切';
  $('btnExport').disabled = st.busy || !st.clips.length;
  $('exportMute').disabled = st.busy;
  $('btnAdd').disabled = st.busy;
  $('fileInfo').textContent = st.assets.length || st.clips.length ? `${st.proj.w}×${st.proj.h}　${st.proj.fps}コマ/秒` : '';
  $('ratioBox').hidden = !(st.assets.length || st.clips.length);
  $('ratio').value = st.proj.ratio;
  $('ratio').disabled = st.busy;
  $('fpsBox').hidden = $('ratioBox').hidden;
  $('btnProjSave').disabled = st.busy || !(st.assets.length || st.clips.length);
  $('btnProjOpen').disabled = st.busy;
  $('fpsSel').value = st.proj.fpsMode;
  $('fpsSel').disabled = st.busy;
  pv.classList.toggle('grab', !st.busy && clip(st.sel)?.track === 'v');
  if (!st.busy) $('outInfo').textContent = st.clips.length ? `書き出し後の長さ ${fmt(T)}` : 'タイムラインが空です';
  $('hint').textContent = st.selMk ? 'マーカーを選択中：ドラッグで移動、「削除」で消せます。'
    : c ? `選択中：${nameOf(c)}（${fmt(c.dur)}）　端をドラッグで長さ、真ん中をドラッグで${c.track === 'v' ? '並べ替え' : '移動'}。`
      : 'クリップをクリックで選択。端をドラッグすると長さが変わります。目盛りをクリックで再生位置を動かせます。';
}

// ---------- つなぎ ----------
const TR_DEFAULT = 1;
function fillTrSelect(sel, first) {
  sel.textContent = '';
  const add = (v, label) => { const o = document.createElement('option'); o.value = v; o.textContent = label; sel.append(o); };
  add('', 'なし');
  for (const [k, label] of Object.entries(TR)) {
    if (first && k === 'dissolve') continue; // 端では、黒フェードと同じになるので出さない
    add(k, label);
  }
}
function renderInspector() {
  const c = clip(st.sel);
  const isV = c?.track === 'v';
  for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.tab === st.tab);
  const audioTab = st.tab === 'audio';
  $('inspNone').hidden = isV || audioTab || st.tab === 'text';
  $('textBody').hidden = st.tab !== 'text';
  renderText(c);
  $('trBody').hidden = !isV || st.tab !== 'tr';
  $('colorBody').hidden = !isV || st.tab !== 'color';
  $('motionBody').hidden = !isV || st.tab !== 'motion';
  $('audioBody').hidden = !audioTab;
  renderAudio(c);
  if (!isV) return;
  renderColor(c);
  renderMotion(c);
  const list = track('v');
  const i = list.indexOf(c);
  const rows = [
    ['In', c.tr, i === 0 ? '始まり' : '前とのつなぎ', i === 0, trLen(list[i - 1], c, q), true],
    ['Out', c.trEnd, '終わり', true, endLen(c, q), i === list.length - 1],
  ];
  for (const [key, tr, label, edge, eff, show] of rows) {
    $(`trRow${key}`).hidden = !show;
    if (!show) continue;
    $(`trLabel${key}`).textContent = label;
    const sel = $(`trType${key}`), dur = $(`trDur${key}`);
    if (sel.dataset.edge !== String(edge)) { fillTrSelect(sel, edge); sel.dataset.edge = String(edge); }
    sel.value = tr ? (edge && tr.type === 'dissolve' ? 'black' : tr.type) : '';
    sel.disabled = dur.disabled = st.busy;
    dur.hidden = $(`trSec${key}`).hidden = !tr;
    if (tr) {
      if (document.activeElement !== dur) dur.value = tr.dur;
      $(`trSec${key}`).textContent = eff < tr.dur - 1e-6 ? `${tr.dur.toFixed(1)}秒（クリップが短いので ${eff.toFixed(1)}秒）` : `${tr.dur.toFixed(1)}秒`;
    }
  }
}
for (const [key, prop] of [['In', 'tr'], ['Out', 'trEnd']]) {
  $(`trType${key}`).onchange = (e) => {
    const c = clip(st.sel);
    if (!c || st.busy) return;
    pause();
    const ty = e.target.value;
    if (ty) c[prop] = { type: ty, dur: c[prop]?.dur ?? TR_DEFAULT };
    else delete c[prop];
    pack();
    setT(st.t);
    commit(ty ? `つなぎ：${TR[ty]}` : 'つなぎを外す');
  };
  $(`trDur${key}`).oninput = (e) => {
    const c = clip(st.sel);
    if (!c?.[prop] || st.busy) return;
    c[prop].dur = +e.target.value;
    pack();
    setT(st.t);
    render();
  };
  $(`trDur${key}`).onchange = () => { if (clip(st.sel)?.[prop]) commit('つなぎの長さ'); };
}

for (const b of $('tabs').children) b.onclick = () => { st.tab = b.dataset.tab; render(); };

/**
 * つまみ（スライダー）の並びを作る。fields: [キー, 名前, 最小, 最大]。
 * get(c)＝値の入れ物を返す、set(c, key, v)＝値を入れる。つまみをダブルクリックすると 0 に戻る。
 */
function buildSliders(box, fields, get, set, group, target = () => clip(st.sel)) {
  const rows = {};
  for (const [key, label, min, max, step = 1, def = 0] of fields) {
    const row = document.createElement('label');
    row.className = 'sRow';
    const name = document.createElement('span');
    name.textContent = label;
    const input = document.createElement('input');
    Object.assign(input, { type: 'range', min, max, step, value: def });
    const val = document.createElement('span');
    val.className = 'val';
    const apply = (v) => {
      const c = target();
      if (!c || st.busy) return false;
      set(c, key, v);
      val.textContent = String(v);
      return true;
    };
    input.oninput = () => apply(+input.value);
    input.onchange = () => { if (target()) commit(`${group}：${label}`); };
    input.ondblclick = () => { input.value = def; if (apply(def)) commit(`${group}：${label}を戻す`); };
    row.append(name, input, val);
    box.append(row);
    rows[key] = { input, val, def };
  }
  return (c) => {
    const o = get(c) ?? {};
    for (const [key, r] of Object.entries(rows)) {
      const v = o[key] ?? r.def;
      if (document.activeElement !== r.input) r.input.value = v;
      r.input.disabled = st.busy;
      r.val.textContent = String(v);
    }
  };
}

// ---------- 色 ----------
const setColor = (c, key, v) => {
  const col = { ...(c.color ?? {}) };
  if (v) col[key] = v; else delete col[key];
  if (hasColor(col)) c.color = col; else delete c.color;
};
const syncColorSliders = buildSliders($('colorRows'), [
  ['temp', '色温度', -100, 100], ['exp', '露出', -100, 100], ['con', 'コントラスト', -100, 100],
  ['hi', 'ハイライト', -100, 100], ['sh', 'シャドウ', -100, 100], ['sat', '彩度', -100, 100], ['vig', 'ビネット', 0, 100],
], (c) => c.color, setColor, '色');
{
  const sel = $('look');
  for (const [v, label] of [['', 'なし'], ...Object.entries(LOOKS).map(([k, l]) => [k, l.label])]) {
    const o = document.createElement('option');
    o.value = v; o.textContent = label;
    sel.append(o);
  }
  sel.onchange = () => {
    const c = clip(st.sel);
    if (!c || st.busy) return;
    setColor(c, 'look', sel.value);
    commit(sel.value ? `ルック：${LOOKS[sel.value].label}` : 'ルックを外す');
  };
  $('btnColorReset').onclick = () => {
    const c = clip(st.sel);
    if (!c?.color || st.busy) return;
    delete c.color;
    commit('色を元に戻す');
  };
}
function renderColor(c) {
  syncColorSliders(c);
  $('look').value = c.color?.look ?? '';
  $('look').disabled = st.busy;
  $('btnColorReset').disabled = st.busy || !c.color;
}

// ---------- 文字 ----------
const TEXT_DEF = {
  t: { text: 'タイトル', size: 10, x: 50, y: 50, color: '#ffffff', outline: true, box: false },
  s: { text: '', size: 5.5, x: 50, y: 88, color: '#ffffff', outline: true, box: false },
};
const selText = () => { const c = clip(st.sel); return c && isText(c) ? c : null; };
function addText() {
  if (st.busy) return;
  pause();
  const c = { id: 'c' + uid++, track: 't', start: 0, in: 0, dur: 3, ...TEXT_DEF.t };
  c.start = place(c, q(st.t));
  st.clips.push(c);
  st.sel = c.id; st.selMk = null; st.tab = 'text';
  $('drop').hidden = true; $('editor').hidden = false;
  commit('文字を追加');
  $('textInput').focus();
  $('textInput').select();
}
/** 字幕ファイルの中身を、字幕トラックに並べる（今ある字幕は置き換える）。返すもの: 並べた数 */
function importSrt(src) {
  const subs = parseSrt(src);
  if (!subs.length) return 0;
  st.clips = st.clips.filter((c) => c.track !== 's');
  subs.forEach((s, i) => {
    const start = q(s.start);
    const end = q(Math.min(s.end, subs[i + 1]?.start ?? Infinity)); // 次の字幕と重ならないようにする
    if (end - start < 1 / fps()) return;
    st.clips.push({ id: 'c' + uid++, track: 's', start, in: 0, dur: end - start, ...TEXT_DEF.s, text: s.text });
  });
  return subs.length;
}
const syncTextSliders = buildSliders($('textRows'), [
  ['size', '大きさ', 2, 30, 0.5, 8], ['x', '位置（横）', 0, 100, 1, 50], ['y', '位置（縦）', 0, 100, 1, 50],
], (c) => c, (c, key, v) => { c[key] = v; }, '文字', selText);
$('textInput').oninput = (e) => { const c = selText(); if (c && !st.busy) { c.text = e.target.value; $('textInput').dataset.dirty = '1'; } };
$('textInput').onchange = () => { if (selText() && $('textInput').dataset.dirty) { delete $('textInput').dataset.dirty; commit('文字を変更'); } };
$('textColor').oninput = (e) => { const c = selText(); if (c && !st.busy) c.color = e.target.value; };
$('textColor').onchange = () => { if (selText()) commit('文字：色'); };
for (const [id, key, label] of [['textOutline', 'outline', '縁取り'], ['textBox', 'box', '背景の帯']]) {
  $(id).onchange = (e) => { const c = selText(); if (!c || st.busy) return; c[key] = e.target.checked; commit(`文字：${label}${e.target.checked ? 'あり' : 'なし'}`); };
}
$('btnSrt').onclick = () => $('srtFile').click();
$('srtFile').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f || st.busy) return;
  pause();
  const n = importSrt(await f.text());
  if (!n) { say(`${f.name}：字幕を読み取れませんでした`, true); return; }
  st.sel = null;
  say(`字幕を ${n}個 並べました`);
  commit(`字幕を読み込み：${f.name}`);
};
function renderText(c) {
  const ok = !!c && isText(c);
  $('textNone').hidden = ok;
  $('textEdit').hidden = !ok;
  $('btnSrt').disabled = st.busy;
  if (!ok) return;
  if (document.activeElement !== $('textInput')) $('textInput').value = c.text ?? '';
  $('textInput').disabled = st.busy;
  syncTextSliders(c);
  $('textColor').value = c.color ?? '#ffffff';
  $('textOutline').checked = !!c.outline;
  $('textBox').checked = !!c.box;
}

// ---------- 音 ----------
const AUDIO_DEF = { vol: 100, fadeIn: 0, fadeOut: 0 };
const hasSound = (c) => { const a = c && A(c.asset); return !!a && a.kind !== 'image' && (a.kind === 'audio' || !!a.at); };
const syncAudioSliders = buildSliders($('audioRows'), [
  ['vol', '音量（%）', 0, 200, 1, 100], ['fadeIn', 'フェードイン（秒）', 0, 5, 0.1, 0], ['fadeOut', 'フェードアウト（秒）', 0, 5, 0.1, 0],
], (c) => c, (c, key, v) => { if (v === AUDIO_DEF[key]) delete c[key]; else c[key] = v; }, '音');
const syncEqSliders = buildSliders($('eqRows'), [
  ['low', '低音（dB）', -12, 12], ['mid', '中音（dB）', -12, 12], ['high', '高音（dB）', -12, 12],
], (m) => m.eq, (m, key, v) => { m.eq = { ...m.eq, [key]: v }; applyMaster(); }, '全体の音', () => st.master);
$('limiter').onchange = (e) => {
  if (st.busy) return;
  st.master = { ...st.master, limiter: e.target.checked };
  applyMaster();
  commit(e.target.checked ? 'リミッター：入' : 'リミッター：切');
};
$('btnAudioReset').onclick = () => {
  if (st.busy) return;
  const c = clip(st.sel);
  if (c) for (const k of Object.keys(AUDIO_DEF)) delete c[k];
  st.master = structuredClone(MASTER_DEF);
  applyMaster();
  commit('音を元に戻す');
};
function renderAudio(c) {
  const ok = hasSound(c);
  $('audioNone').hidden = ok;
  $('audioRows').hidden = !ok;
  if (ok) syncAudioSliders(c);
  syncEqSliders(st.master);
  $('limiter').checked = st.master.limiter;
  $('limiter').disabled = st.busy;
}

// プレビューの音は、素材ごとの音量つまみ → 全体の仕上げ（EQ・リミッター）→ メーター → スピーカー の順に流す
let actx = null, chain = null, meterIn = null, analysers = null;
function hook(el) {
  if (!actx || el._gain) return;
  el._gain = actx.createGain();
  actx.createMediaElementSource(el).connect(el._gain);
  el._gain.connect(chain.input);
  el.volume = 1;
}
function applyMaster() {
  if (!actx) return;
  if (chain && chain.limiter === !!st.master.limiter) { chain.set(st.master); return; }
  const old = chain;
  chain = masterChain(actx, st.master);
  chain.output.connect(meterIn);
  for (const a of st.assets) for (const el of a.els ?? []) if (el._gain) { el._gain.disconnect(); el._gain.connect(chain.input); }
  old?.output.disconnect();
}
function ensureAudio() {
  if (!actx) {
    try {
      actx = new AudioContext();
      meterIn = actx.createGain();
      meterIn.connect(actx.destination);
      const split = actx.createChannelSplitter(2);
      meterIn.connect(split);
      analysers = [0, 1].map((i) => { const an = actx.createAnalyser(); an.fftSize = 1024; split.connect(an, i); return an; });
      applyMaster();
      for (const a of st.assets) for (const el of a.els ?? []) hook(el);
    } catch { actx = null; }
  }
  actx?.resume();
}
const meterBuf = new Float32Array(1024);
const meterLv = [0, 0], meterPeak = [0, 0];
function drawMeter(dt) {
  const cv = $('meter');
  const g = cv.getContext('2d');
  const W = cv.width, H = cv.height;
  const pos = (lin) => clamp((20 * Math.log10(Math.max(lin, 1e-5)) + 48) / 51, 0, 1); // -48dB〜+3dB
  g.clearRect(0, 0, W, H);
  let over = false;
  for (let i = 0; i < 2; i++) {
    let peak = 0;
    if (analysers && st.playing) {
      analysers[i].getFloatTimeDomainData(meterBuf);
      for (let j = 0; j < meterBuf.length; j++) { const v = Math.abs(meterBuf[j]); if (v > peak) peak = v; }
    }
    meterLv[i] = Math.max(peak, meterLv[i] * Math.exp(-dt * 6));
    meterPeak[i] = Math.max(peak, meterPeak[i] * Math.exp(-dt * 0.8));
    if (meterPeak[i] >= 1) over = true;
    const y = i * (H / 2) + 1, h = H / 2 - 2;
    g.fillStyle = '#2a2e38';
    g.fillRect(0, y, W, h);
    const x = pos(meterLv[i]) * W;
    const grad = g.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, '#3fbf6f'); grad.addColorStop(pos(0.25), '#3fbf6f'); grad.addColorStop(pos(0.7), '#e6c43a'); grad.addColorStop(pos(1), '#ff5a5a');
    g.fillStyle = grad;
    g.fillRect(0, y, x, h);
    g.fillStyle = meterPeak[i] >= 1 ? '#ff5a5a' : '#fff';
    g.fillRect(Math.max(0, pos(meterPeak[i]) * W - 2), y, 2, h);
  }
  g.fillStyle = '#fff8';
  g.fillRect(pos(1) * W, 0, 1, H); // 0dB（ここを超えると音が割れる）
  window.__meter = { lv: [...meterLv], peak: [...meterPeak], over };
}

// ---------- 動き ----------
const relT = (c) => clamp(q(st.t - c.start), 0, c.dur);
const kfAt = (c, rel) => c.kf?.find((k) => Math.abs(k.t - rel) < 0.5 / fps());
const kfVals = (c, rel) => { const m = motionAt(c, rel); return Object.fromEntries(MOTION_KEYS.map((k) => [k, +m[k].toFixed(2)])); };
/** 動きの値を入れる。キーフレームのあるクリップでは、再生位置にキーフレームを打って（あれば直して）入れる。 */
function setMotion(c, key, v) {
  if (c.kf?.length && MOTION_KEYS.includes(key)) {
    const rel = relT(c);
    let k = kfAt(c, rel);
    if (!k) {
      k = { t: rel, ...kfVals(c, rel) };
      c.kf = [...c.kf, k].sort((a, b) => a.t - b.t);
    }
    k[key] = v;
    return;
  }
  const xf = { ...(c.xf ?? {}) };
  if (v === MOTION_DEF[key]) delete xf[key]; else xf[key] = v;
  if (Object.keys(xf).length) c.xf = xf; else delete c.xf;
}
const syncMotionSliders = buildSliders($('motionRows'), [
  ['x', '位置（横）', -100, 100, 1, 0], ['y', '位置（縦）', -100, 100, 1, 0],
  ['scale', '拡大（%）', 10, 400, 1, 100], ['rot', '回転（度）', -180, 180, 1, 0],
  ['op', '不透明度', 0, 100, 1, 100],
], (c) => { const m = motionAt(c, relT(c)); return Object.fromEntries(MOTION_KEYS.map((k) => [k, Math.round(m[k])])); }, setMotion, '動き');
const syncCropSliders = buildSliders($('cropRows'), [
  ['cropL', '切り抜き 左', 0, 90], ['cropR', '切り抜き 右', 0, 90], ['cropT', '切り抜き 上', 0, 90], ['cropB', '切り抜き 下', 0, 90],
], (c) => c.xf, setMotion, '動き');
const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
{
  const sel = $('speed');
  for (const v of SPEEDS) {
    const o = document.createElement('option');
    o.value = v; o.textContent = v === 1 ? 'ふつう（1倍）' : `${v}倍`;
    sel.append(o);
  }
  sel.onchange = () => {
    const c = clip(st.sel);
    if (!c || st.busy) return;
    pause();
    const a = A(c.asset), sp = +sel.value, old = spd(c);
    // 使っている元の範囲はそのままに、タイムライン上の長さを変える
    c.dur = Math.max(MIN, Math.min(q((c.dur * old) / sp), (a.duration - c.in) / sp));
    if (c.kf) c.kf = c.kf.map((k) => ({ ...k, t: (k.t * old) / sp }));
    if (sp === 1) delete c.speed; else c.speed = sp;
    pack();
    setT(st.t);
    commit(`速度：${sp}倍`);
  };
  $('btnKf').onclick = () => {
    const c = clip(st.sel);
    if (!c || st.busy) return;
    if (!covers(c, st.t) && Math.abs(st.t - c.start - c.dur) > 1e-6) { say('再生位置を、選んだクリップの上に置いてください', true); return; }
    const rel = relT(c);
    const k = kfAt(c, rel);
    if (k) {
      // 最後の1つを消すときは、その値をクリップ全体の値として残す
      if (c.kf.length === 1) { const xf = { ...(c.xf ?? {}) }; for (const key of MOTION_KEYS) { if (k[key] === MOTION_DEF[key]) delete xf[key]; else xf[key] = k[key]; } if (Object.keys(xf).length) c.xf = xf; else delete c.xf; }
      c.kf = c.kf.filter((o) => o !== k);
      if (!c.kf.length) delete c.kf;
      say('');
      commit('キーフレームを消す');
    } else {
      c.kf = [...(c.kf ?? []), { t: rel, ...kfVals(c, rel) }].sort((a, b) => a.t - b.t);
      say('');
      commit(`キーフレーム（${fmt(rel)}）`);
    }
  };
  const jump = (dir) => {
    const c = clip(st.sel);
    if (!c?.kf?.length) return;
    pause();
    const rel = st.t - c.start;
    const k = dir < 0 ? [...c.kf].reverse().find((o) => o.t < rel - 0.5 / fps()) : c.kf.find((o) => o.t > rel + 0.5 / fps());
    if (k) { setT(c.start + clamp(k.t, 0, c.dur - 1 / fps())); revealHead(); render(); }
  };
  $('btnKfPrev').onclick = () => jump(-1);
  $('btnKfNext').onclick = () => jump(1);
  $('btnKfClear').onclick = () => {
    const c = clip(st.sel);
    if (!c?.kf || st.busy) return;
    delete c.kf;
    commit('キーフレームを全部消す');
  };
  $('btnMotionReset').onclick = () => {
    const c = clip(st.sel);
    if (!c || (!c.xf && !c.kf) || st.busy) return;
    delete c.xf; delete c.kf;
    commit('動きを元に戻す');
  };
}
// ---------- プレビューで直接動かす ----------
// 選んだ映像クリップを、プレビューのドラッグで位置、ホイール（スマホは2本指）で拡大縮小する。値は「動き」のつまみと同じ
const SCALE_MIN = 10, SCALE_MAX = 400;
/** 動かす相手：選んだ映像クリップ。再生位置がその上にないときは null（見えていない絵は動かさない） */
function pvTarget(quiet) {
  const c = clip(st.sel);
  if (!c || c.track !== 'v' || st.busy) return null;
  if (!covers(c, st.t) && Math.abs(st.t - c.start - c.dur) > 1e-6) {
    if (!quiet) say('再生位置を、選んだクリップの上に置いてください', true);
    return null;
  }
  return c;
}
function setXY(c, x, y) {
  setMotion(c, 'x', Math.round(clamp(x, -100, 100)));
  setMotion(c, 'y', Math.round(clamp(y, -100, 100)));
}
const setScale = (c, s) => setMotion(c, 'scale', Math.round(clamp(s, SCALE_MIN, SCALE_MAX)));
function afterMove(c) { if (st.tab === 'motion') renderMotion(c); }
{
  const pts = new Map(); // 押している指（またはマウス）
  let base = null;       // 押し始めの値 { x, y, scale, cx, cy, dist }
  let moved = false;
  const now = (c) => motionAt(c, relT(c));
  const center = () => { const p = [...pts.values()]; return [p.reduce((s, o) => s + o.x, 0) / p.length, p.reduce((s, o) => s + o.y, 0) / p.length]; };
  const spread = () => { const p = [...pts.values()]; return p.length < 2 ? 0 : Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y); };
  const start = (c) => {
    const m = now(c), [cx, cy] = center();
    base = { x: m.x, y: m.y, scale: m.scale, cx, cy, dist: spread() };
  };
  pv.addEventListener('pointerdown', (e) => {
    const c = pvTarget(false);
    if (!c) return;
    e.preventDefault();
    pause();
    pv.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pv.classList.add('dragging');
    start(c); // 指が増えたら、そこから測り直す
  });
  pv.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId) || !base) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const c = pvTarget(true);
    if (!c) return;
    const r = pv.getBoundingClientRect(), [cx, cy] = center();
    setXY(c, base.x + ((cx - base.cx) / r.width) * 100, base.y + ((cy - base.cy) / r.height) * 100);
    if (base.dist > 0 && pts.size >= 2) setScale(c, base.scale * (spread() / base.dist));
    moved = true;
    afterMove(c);
  });
  const end = (e) => {
    if (!pts.delete(e.pointerId)) return;
    const c = pvTarget(true);
    if (pts.size && c) { start(c); return; } // まだ指が残っている
    pv.classList.remove('dragging');
    base = null;
    if (moved && c) commit('動き：プレビューで動かす');
    moved = false;
  };
  pv.addEventListener('pointerup', end);
  pv.addEventListener('pointercancel', end);
  let wheelTimer = 0;
  pv.addEventListener('wheel', (e) => {
    const c = pvTarget(true);
    if (!c) return;
    e.preventDefault();
    pause();
    setScale(c, now(c).scale * Math.exp(-e.deltaY * 0.002));
    afterMove(c);
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { if (clip(c.id)) commit('動き：プレビューで拡大縮小'); }, 400);
  }, { passive: false });
}
/** 選んだクリップを、位置を真ん中にして、全体が見える大きさ（fill＝余白が消える大きさ）にする。 */
function fitClip(fill) {
  const c = pvTarget(false);
  if (!c) return;
  pause();
  const a = A(c.asset), W = st.proj.w, H = st.proj.h;
  const s = Math.min(W / a.w, H / a.h);
  const cover = Math.max(W / (a.w * s), H / (a.h * s));
  setXY(c, 0, 0);
  setMotion(c, 'scale', fill ? Math.min(SCALE_MAX, Math.ceil(cover * 100 - 1e-6)) : 100);
  say('');
  commit(fill ? '動き：画面を埋める' : '動き：全体を入れる');
}
$('btnFitIn').onclick = () => fitClip(false);
$('btnFitFill').onclick = () => fitClip(true);

let motionShownAt = null;
function renderMotion(c) {
  syncMotionSliders(c);
  syncCropSliders(c);
  motionShownAt = st.t;
  const n = c.kf?.length ?? 0;
  const here = n && kfAt(c, relT(c));
  $('btnKf').textContent = here ? '◆ ここのキーフレームを消す' : '◆ ここにキーフレームを打つ';
  $('btnKf').classList.toggle('on', !!here);
  $('btnKf').disabled = st.busy;
  $('btnKfPrev').disabled = $('btnKfNext').disabled = $('btnKfClear').disabled = st.busy || !n;
  $('kfInfo').textContent = n ? `キーフレーム ${n}個。つまみを動かすと、再生位置に打たれます。` : 'キーフレームを打つと、時間とともに動かせます。';
  $('btnMotionReset').disabled = st.busy || (!c.xf && !c.kf);
  $('btnFitIn').disabled = $('btnFitFill').disabled = st.busy;
  const isVideo = A(c.asset).kind === 'video';
  $('speedRow').hidden = !isVideo;
  $('speed').value = String(spd(c));
  $('speed').disabled = st.busy;
}

function renderMarkers() {
  const box = $('markers');
  box.textContent = '';
  for (const m of st.markers) {
    const el = document.createElement('div');
    el.className = `mk${m.id === st.selMk ? ' sel' : ''}`;
    el.dataset.id = m.id;
    el.style.left = `${m.t * st.pps}px`;
    const flag = document.createElement('i');
    flag.title = `マーカー ${fmt(m.t)}`;
    el.append(flag);
    box.append(el);
  }
}

function renderBin() {
  const box = $('bin');
  box.textContent = '';
  for (const a of st.assets) {
    const el = document.createElement('div');
    el.className = 'asset';
    const th = document.createElement('div');
    th.className = 'th';
    if (a.thumbs[0]) {
      const cv = document.createElement('canvas');
      cv.width = a.thumbs[0].cv.width; cv.height = a.thumbs[0].cv.height;
      cv.getContext('2d').drawImage(a.thumbs[0].cv, 0, 0);
      th.append(cv);
    } else th.textContent = a.kind === 'audio' ? '♪' : '';
    const nm = document.createElement('div');
    nm.className = 'nm';
    const b = document.createElement('b');
    b.textContent = a.name; b.title = a.name;
    const sm = document.createElement('small');
    sm.textContent = a.kind === 'image' ? '画像' : `${a.kind === 'video' ? '動画' : '音'}　${fmt(a.duration - a.t0)}`;
    nm.append(b, sm);
    const btn = document.createElement('button');
    btn.textContent = '＋';
    btn.title = 'タイムラインに追加';
    btn.disabled = st.busy;
    btn.onclick = () => { pause(); const c = addClip(a); st.sel = c.id; st.selMk = null; commit(`追加：${a.name}`); };
    el.append(th, nm, btn);
    box.append(el);
  }
}

function renderHist() {
  const box = $('hist');
  box.textContent = '';
  st.hist.forEach((h, i) => {
    const li = document.createElement('li');
    li.textContent = h.label;
    li.className = i === st.hi ? 'cur' : i > st.hi ? 'redo' : '';
    li.title = i === st.hi ? '今ここ' : 'クリックでこの時点へ';
    li.onclick = () => goHist(i);
    box.append(li);
  });
  box.querySelector('.cur')?.scrollIntoView({ block: 'nearest' });
}

function drawRuler() {
  const cv = $('ruler');
  const dpr = window.devicePixelRatio || 1;
  const W = tl.clientWidth, H = 26;
  if (!W) return;
  cv.style.width = `${W}px`;
  if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = H * dpr; }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
  const step = steps.find((s) => s * st.pps >= 70) ?? 3600;
  const sub = step / 5;
  const t0 = tl.scrollLeft / st.pps;
  g.fillStyle = '#9aa1ad';
  g.strokeStyle = '#555c6a';
  g.font = '11px -apple-system, sans-serif';
  g.beginPath();
  for (let i = Math.floor(t0 / sub); i * sub <= t0 + W / st.pps; i++) {
    const x = Math.round(i * sub * st.pps - tl.scrollLeft) + 0.5;
    const major = i % 5 === 0;
    g.moveTo(x, major ? 12 : 19);
    g.lineTo(x, H);
    if (major) {
      const t = i * sub;
      const m = Math.floor(t / 60), s = t - m * 60;
      g.fillText(step < 1 ? `${m}:${s.toFixed(1).padStart(4, '0')}` : `${m}:${String(Math.round(s)).padStart(2, '0')}`, x + 3, 11);
    }
  }
  g.stroke();
}

let clipDrawQueued = false;
function queueClipDraw() {
  if (clipDrawQueued) return;
  clipDrawQueued = true;
  requestAnimationFrame(() => { clipDrawQueued = false; drawClips(); });
}
/** クリップの中の絵（動画のコマ・波形）。見えている範囲だけ描く。 */
function drawClips() {
  const sl = tl.scrollLeft, vw = tl.clientWidth, dpr = window.devicePixelRatio || 1;
  for (const el of inner.querySelectorAll('.clip')) {
    const c = clip(el.dataset.id);
    if (!c) continue;
    const a = A(c.asset);
    if (!a) continue; // 文字クリップに絵はない
    const L = c.start * st.pps, W = c.dur * st.pps, H = c.track === 'v' ? 76 : 40;
    const x0 = Math.max(0, sl - L - 60), x1 = Math.min(W, sl + vw - L + 60);
    const cv = el.firstChild;
    if (x1 <= x0) { cv.width = 0; continue; }
    cv.style.left = `${x0}px`;
    cv.style.width = `${x1 - x0}px`;
    cv.width = Math.ceil((x1 - x0) * dpr);
    cv.height = Math.ceil(H * dpr);
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    const srcAt = (x) => c.in + ((x0 + x) / st.pps) * spd(c);
    if (a.kind === 'audio') {
      if (a.peaks) drawPeaks(g, a.peaks, PEAK_RATE, 0, 2, x1 - x0, H - 4, srcAt, '#6fd39a');
    } else {
      const WH = a.at ? WAVE_H : 0, TH = H - WH; // 動画は、上がコマ、下が中の音の波形
      if (a.thumbs.length) {
        const tw = TH * a.w / a.h;
        for (let k = Math.floor(x0 / tw); k * tw < x1; k++) {
          const t = c.in + (((k + 0.5) * tw) / st.pps) * spd(c);
          let best = a.thumbs[0];
          for (const th of a.thumbs) if (Math.abs(th.t - t) < Math.abs(best.t - t)) best = th;
          g.drawImage(best.cv, k * tw - x0, 0, tw, TH);
        }
      }
      if (WH) {
        g.fillStyle = '#121722';
        g.fillRect(0, TH, x1 - x0, WH);
        if (a.peaks) drawPeaks(g, a.peaks, PEAK_RATE, 0, TH + 1, x1 - x0, WH - 3, srcAt, '#6fd39a');
      }
    }
  }
}

// ---------- 再生 ----------
function elFor(c) {
  const a = A(c.asset);
  return a?.els ? a.els[track(c.track).indexOf(c) % 2] : null;
}
function pause() { st.playing = false; }
function togglePlay() {
  if (st.busy || !st.clips.length) return;
  if (st.playing) { pause(); return; }
  if (st.t >= total() - 0.05) st.t = 0;
  ensureAudio();
  st.playing = true;
}

/** 再生位置に合わせて、裏で持っている video / audio を動かす。 */
function sync(info, t) {
  const active = new Set();
  for (const c of st.clips) {
    if (!covers(c, t)) continue;
    const el = elFor(c);
    if (!el) continue;
    active.add(el);
    const x = c.track === 'v' ? info.find((i) => i.c === c) : null;
    const gain = (x ? gainAt(x, t) : 1) * clipGain(c, t);
    if (el._gain) el._gain.gain.value = gain; else el.volume = clamp(gain, 0, 1);
    const want = c.in + (t - c.start) * spd(c);
    if (el.playbackRate !== spd(c)) { el.preservesPitch = false; el.playbackRate = spd(c); }
    if (st.playing) {
      if (el.paused) {
        if (Math.abs(el.currentTime - want) > 0.05) el.currentTime = want;
        el.play().catch(() => {});
      } else if (!el.seeking && Math.abs(el.currentTime - want) > (c.track === 'v' ? 0.3 : 0.15)) el.currentTime = want;
    } else {
      if (!el.paused) el.pause();
      if (!el.seeking && Math.abs(el.currentTime - want) > 0.004) el.currentTime = want;
    }
  }
  if (st.playing) {
    // 次のクリップは、始まる少し前から頭出ししておく
    for (const k of ['v', 'a']) {
      const next = track(k).find((o) => o.start > t && o.start - t < 1.5);
      const ne = next && elFor(next);
      if (ne && !active.has(ne) && ne.paused && !ne.seeking && Math.abs(ne.currentTime - next.in) > 0.03) ne.currentTime = next.in;
    }
  }
  for (const a of st.assets) for (const el of a.els ?? []) if (!active.has(el) && !el.paused) el.pause();
}

function drawPreview(info, t, canvas) {
  const g = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const act = info.filter((x) => covers(x.c, t));
  for (const x of act) {
    const a = A(x.c.asset);
    if (a.kind === 'image') continue;
    const el = elFor(x.c);
    if (el.readyState < 2 || el.seeking) return false; // 用意できるまでは前の絵のまま
  }
  for (const x of act) {
    const a = A(x.c.asset);
    const s = Math.min(W / a.w, H / a.h);
    x.rect = [(W - a.w * s) / 2, (H - a.h * s) / 2, a.w * s, a.h * s];
  }
  compose(g, W, H, t, act, (x, ctx) => {
    const a = A(x.c.asset);
    ctx.drawImage(a.kind === 'image' ? a.bitmap : elFor(x.c), ...x.rect);
  }, st.clips.filter((c) => isText(c) && covers(c, t)));
  return true;
}

// 終端には次のコマがないため、プレビューとスクショには最後のコマを使う。
function frameTime(end) {
  return st.t < end ? st.t : Math.max(0, (Math.ceil(end * fps() - 1e-6) - 1) / fps());
}

let lastNow = performance.now(), stall = 0;
function tick(now) {
  requestAnimationFrame(tick);
  const dt = Math.min(0.1, (now - lastNow) / 1000);
  lastNow = now;
  if (!st.assets.length && !st.clips.length) return;
  const T = total();
  if (st.playing && !st.busy) {
    // 動画が映っている間は、その動画の進み具合を時計にする（絵と音がずれない）
    const vc = clipAt('v', st.t);
    const el = vc && elFor(vc);
    let adv = true;
    if (el && !el.ended) {
      adv = false;
      if (!el.paused && !el.seeking && el.readyState >= 3) {
        const tt = vc.start + clamp((el.currentTime - vc.in) / spd(vc), 0, vc.dur);
        if (tt > st.t && tt - st.t < 0.5) st.t = tt;
        stall = 0;
      } else if ((stall += dt) > 2) adv = true;
    }
    if (adv) st.t += dt;
    if (st.t >= T) { st.t = T; pause(); }
    const x = st.t * st.pps;
    if (x > tl.scrollLeft + tl.clientWidth - 30 || x < tl.scrollLeft) tl.scrollLeft = Math.max(0, x - 60);
  }
  const info = buildV(track('v'), q);
  const t = frameTime(T);
  sync(info, t);
  const ready = drawPreview(info, t, pv);
  $('btnScreenshot').disabled = st.busy || !T || !ready;
  drawMeter(dt);
  if (st.tab === 'motion' && motionShownAt !== st.t) {
    const sc = clip(st.sel);
    if (sc?.track === 'v' && sc.kf?.length) renderMotion(sc);
  }
  $('playhead').style.left = `${st.t * st.pps}px`;
  $('time').textContent = `${fmt(st.t)} / ${fmt(T)}`;
  $('btnPlay').textContent = st.playing ? '停止' : '再生';
}
requestAnimationFrame(tick);

// ---------- 書き出し ----------
async function doExport() {
  if (st.busy || !st.clips.length) return;
  pause();
  const first = track('v')[0] ?? track('a')[0];
  const src = (first && A(first.asset).name) || '文字';
  const dot = src.lastIndexOf('.');
  const name = `${dot > 0 ? src.slice(0, dot) : src}_edit.mp4`;

  let handle = null, target;
  if (window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: '動画', accept: { 'video/mp4': ['.mp4'] } }] });
    } catch (e) {
      if (e.name === 'AbortError') return;
      throw e;
    }
    target = new StreamTarget(await handle.createWritable(), { chunked: true });
  } else {
    target = new BufferTarget();
  }

  st.busy = true;
  st.abort = new AbortController();
  $('btnCancel').hidden = false;
  $('progress').hidden = false;
  $('progress').value = 0;
  say('');
  render();
  const t0 = performance.now();
  let lastPaint = 0;
  try {
    const res = await exportProject({
      proj: st.proj, clips: st.clips, assets: st.assets, master: st.master, mute: $('exportMute').checked, target, signal: st.abort.signal,
      onProgress: (p) => {
        const now = performance.now();
        if (now - lastPaint < 100 && p < 1) return;
        lastPaint = now;
        $('progress').value = p;
        $('outInfo').textContent = `書き出し中 ${Math.round(p * 100)}%`;
      },
    });
    if (!handle) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([target.buffer], { type: 'video/mp4' }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    say(`書き出しました：${handle?.name ?? name}（長さ ${fmt(res.duration)}、${((performance.now() - t0) / 1000).toFixed(1)}秒）`);
  } catch (e) {
    await handle?.remove?.().catch(() => {});
    if (e.name === 'AbortError') say('書き出しを中止しました');
    else say(e instanceof UserError ? e.message : `書き出しに失敗しました: ${e.message}`, true);
  } finally {
    st.busy = false;
    st.abort = null;
    $('btnCancel').hidden = true;
    $('progress').hidden = true;
    render();
  }
}

// ---------- ボタンなど ----------
$('btnPick').onclick = $('btnAdd').onclick = () => $('file').click();
$('file').onchange = (e) => { const f = [...e.target.files]; e.target.value = ''; addFiles(f); };
addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
addEventListener('dragleave', () => $('drop').classList.remove('over'));
addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  if (document.querySelector('dialog[open]')) return; // 素材を選び直す画面の外に落としたときは何もしない
  const files = [...e.dataTransfer.files];
  const proj = files.find(isProjectFile);
  if (proj) openProjectFile(proj); else addFiles(files);
});

$('btnPlay').onclick = togglePlay;
$('btnScreenshot').onclick = async () => {
  if (st.busy || !st.clips.length) return;
  const t = frameTime(total());
  const info = buildV(track('v'), q);
  sync(info, t);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = st.proj.w;
    canvas.height = st.proj.h;
    if (!drawPreview(info, t, canvas)) return;
    const source = clipAt('v', t);
    await saveScreenshot(canvas, source ? nameOf(source) : 'キリツメ', fmt(t));
  } catch (e) { say(`スクショを保存できませんでした：${e.message}`, true); }
};
$('ratio').onchange = (e) => {
  if (st.busy) { e.target.value = st.proj.ratio; return; }
  st.proj.ratio = e.target.value;
  applyRatio();
  commit(`比率：${e.target.selectedOptions[0].textContent}`);
};
$('fpsSel').onchange = (e) => {
  if (st.busy) { e.target.value = st.proj.fpsMode; return; }
  pause();
  st.proj.fpsMode = e.target.value;
  applyFps();
  snapToFrames();
  commit(`コマ数：${e.target.value === 'src' ? `元の動画に合わせる（${st.proj.fps}）` : e.target.value}`);
};
$('btnStart').onclick = () => goEdge(false);
$('btnEnd').onclick = () => goEdge(true);
$('btnPrevPt').onclick = () => stepPoint(-1);
$('btnNextPt').onclick = () => stepPoint(1);
$('btnPrevFrame').onclick = () => stepFrame(-1);
$('btnNextFrame').onclick = () => stepFrame(1);
$('btnCut').onclick = cutHere;
$('btnDel').onclick = deleteSel;
$('btnMark').onclick = addMarker;
$('btnText').onclick = addText;
$('btnSnap').onclick = () => { st.snap = !st.snap; render(); };
$('btnUndo').onclick = () => goHist(st.hi - 1);
$('btnRedo').onclick = () => goHist(st.hi + 1);
$('btnFit').onclick = fitAll;
$('btnZoomIn').onclick = () => setZoom(st.pps * 1.4);
$('btnZoomOut').onclick = () => setZoom(st.pps / 1.4);
$('zoom').oninput = (e) => setZoom(PPS_MIN * (PPS_MAX / PPS_MIN) ** (e.target.value / 100));
$('btnExport').onclick = () => doExport().catch((e) => say(`書き出しに失敗しました: ${e.message}`, true));
$('btnCancel').onclick = () => st.abort?.abort();

addEventListener('keydown', (e) => {
  if ((!st.assets.length && !st.clips.length) || e.altKey) return;
  if (e.target.matches('textarea, input[type=text]')) return; // 文字を打っている間は、ショートカットを効かせない
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (e.metaKey || e.ctrlKey) {
    if (key === 'z') { e.preventDefault(); goHist(st.hi + (e.shiftKey ? 1 : -1)); }
    else if (key === 'y') { e.preventDefault(); goHist(st.hi + 1); }
    return;
  }
  if (e.target.matches('select')) return;
  if (e.target.matches('input[type=range]') && e.key.startsWith('Arrow')) return;
  const map = {
    t: addText, ' ': togglePlay, ArrowLeft: () => stepFrame(-1), ArrowRight: () => stepFrame(1),
    ArrowUp: () => stepPoint(-1), ArrowDown: () => stepPoint(1),
    Home: () => goEdge(false), End: () => goEdge(true),
    c: cutHere, s: cutHere, x: deleteSel, Delete: deleteSel, Backspace: deleteSel,
    m: addMarker, n: () => { st.snap = !st.snap; render(); },
    '+': () => setZoom(st.pps * 1.4), ';': () => setZoom(st.pps * 1.4), '-': () => setZoom(st.pps / 1.4),
  };
  const fn = map[key];
  if (!fn) return;
  if (e.key === ' ' && e.target.matches('button')) return;
  e.preventDefault();
  fn();
});
addEventListener('resize', () => { if (st.assets.length || st.clips.length) render(); });

st.hist.push({ label: 'はじめ', data: snapshot() });
st.hi = 0;

// 入れ物（index.html・shell.js）から呼ぶ。モードを切り替えるときに動画を受け渡す。
// ---------- プロジェクトの保存と読み込み ----------
const hasWork = () => st.assets.length > 0 || st.clips.length > 0;
async function saveProject() {
  if (st.busy || !hasWork()) return;
  pause();
  const p = st.proj;
  const data = {
    proj: { srcW: p.srcW, srcH: p.srcH, srcFps: p.srcFps, ratio: p.ratio, fpsMode: p.fpsMode, set: p.set },
    clips: st.clips, markers: st.markers, master: st.master,
  };
  const media = st.assets.map((a) => ({ id: a.id, file: a.file, kind: a.kind, duration: a.duration }));
  const first = st.assets.find((a) => a.kind === 'video') ?? st.assets[0];
  const kind = await askSaveKind(media);
  if (!kind) return;
  if (kind === 'xml') {
    try {
      const name = await saveXml('expert', media, data, first?.name);
      if (name) say(`プロジェクトを保存しました：${name}`);
    } catch (e) { say(`保存できませんでした：${e.message}`, true); }
    return;
  }
  st.busy = true;
  render();
  try {
    const name = await savePackage('expert', media, data, first?.name, (p) => say(`素材をまとめて保存中… ${Math.round(p * 100)}%`));
    say(name ? `プロジェクトを素材ごと保存しました：${name}` : '');
  } catch (e) {
    say(`保存できませんでした：${e.message}`, true);
  } finally {
    st.busy = false;
    render();
  }
}

/** プロジェクトファイルを開く。シンプルで作ったものは、シンプルに切り替えて開く。 */
async function openProjectFile(file) {
  if (st.busy) return;
  let p;
  try { p = await readProject(file); } catch (e) { say(e instanceof ProjectError ? e.message : `開けませんでした：${e.message}`, true); return; }
  if (p.mode !== 'expert') {
    const shell = window.parent !== window ? window.parent.kiritsume : null;
    if (shell?.openProject) { shell.openProject(p.mode, file); return; }
    say('シンプルモードで保存されたプロジェクトです。シンプルモードで開いてください', true);
    return;
  }
  pause();
  const media = await relink(p, { replacing: hasWork() });
  if (!media) return;
  await applyProject(p, media);
}

async function applyProject(p, media) {
  st.busy = true;
  render();
  const errors = [];
  try {
    // 今の素材を片付ける（先にクリップを空にして、読み込み中に古いクリップを描かないようにする）
    st.clips = []; st.markers = []; st.sel = null; st.selMk = null;
    for (const a of st.assets) {
      for (const el of a.els ?? []) { el.pause(); el._gain?.disconnect(); el.removeAttribute('src'); el.load(); }
      a.input?.dispose();
      if (a.url) URL.revokeObjectURL(a.url);
    }
    st.assets = [];
    const ok = new Set();
    for (const m of media) {
      if (!m.file) continue;
      say(`読み込み中… ${m.name}`);
      try {
        st.assets.push(await loadAsset(m.file, m.id));
        ok.add(m.id);
      } catch (e) {
        errors.push(e instanceof UserError ? e.message : `${m.name}：読み込めませんでした（${e.message}）`);
      }
    }
    const d = p.data ?? {};
    const dropped = (d.clips ?? []).filter((c) => c.asset && !ok.has(c.asset)).length;
    st.clips = (d.clips ?? []).filter((c) => !c.asset || ok.has(c.asset));
    st.markers = d.markers ?? [];
    st.master = { ...structuredClone(MASTER_DEF), ...(d.master ?? {}) };
    applyMaster();
    st.proj = { ...st.proj, ratio: 'src', fpsMode: 'src', set: false, ...(d.proj ?? {}) };
    applyRatio();
    applyFps();
    if (dropped) pack(); // 外した素材のぶん、映像を詰める
    // 新しく作る id が、開いたものとぶつからないようにする
    const nums = [...st.assets, ...st.clips, ...st.markers].map((o) => Number(String(o.id).slice(1))).filter(Number.isFinite);
    uid = Math.max(uid, ...nums, 0) + 1;
    st.sel = null; st.selMk = null; st.t = 0;
    st.hist = [{ label: `開く：${p.name}`, data: snapshot() }];
    st.hi = 0;
    for (const a of st.assets) makeLooks(a);
    $('drop').hidden = hasWork();
    $('editor').hidden = !hasWork();
    sizePreview();
    if (dropped) errors.unshift(`見つからない素材を使っていたクリップ ${dropped}個を外しました`);
  } finally {
    st.busy = false;
  }
  render();
  fitAll();
  say(errors.length ? errors.join('　／　') : `プロジェクトを開きました：${p.name}`, errors.length > 0);
}
$('btnProjSave').onclick = saveProject;
$('btnProjOpen').onclick = () => $('projFile').click();
$('projFile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openProjectFile(f); };

window.kiritsume = {
  isEmpty: () => !st.assets.length && !st.clips.length && !st.busy,
  openProject: (file) => openProjectFile(own(file)),
  files: () => st.assets.filter((a) => a.kind === 'video').map((a) => a.file),
  // 別の枠から来たファイルはこの枠の File として扱われないので包み直す（中身はコピーしない）
  load: (files) => addFiles(files.map((f) => new File([f], f.name, { type: f.type, lastModified: f.lastModified }))),
  pause: () => pause(),
};
