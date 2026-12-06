import { openMedia, exportCut, resolveClips, nearestKey, UserError } from './engine.js';
import { BufferTarget, StreamTarget } from './vendor/mediabunny.min.mjs';
import { saveScreenshot } from './screenshot.js';
import { isProjectFile, own, readProject, relink, saveXml, savePackage, askSaveKind, ProjectError } from './project.js';
import { makePeaks, drawPeaks } from './peaks.js';

const $ = (id) => document.getElementById(id);
const video = $('video');
const timeline = $('timeline');

// タイムラインは「編集後の時間」で表す。クリップ＝元の動画の {start, end} で、並び順が書き出す順。
const st = {
  file: null, url: null, media: null,
  clips: [], history: [],
  R: [], total: 0, marks: [],   // 実際に書き出す範囲（off＝編集後の始まり, len＝長さ）と、区切りの位置
  out: 0, cur: 0,               // 再生位置（編集後の時間）と、いま居るクリップ
  pick: null,                   // 選択中のクリップ（st.clips の中の1つ）
  gain: 1, mute: false, mode: 'mp4',
  busy: false, abort: null,
};

// ---------- 小物 ----------
const fmt = (t) => {
  t = Math.max(0, t);
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  const ss = s.toFixed(2).padStart(5, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
};
const say = (text, err = false) => { $('msg').textContent = text; $('msg').classList.toggle('err', err); };
const lossless = () => st.mode === 'lossless';
// タイムラインの横幅は「元の動画の長さ」に合わせる。削除すると、その分だけ帯が短くなって右が空く。
const scale = () => (st.media ? Math.max(st.total, st.media.duration - st.media.start) : 0);
const pct = (t) => `${scale() ? (t / scale()) * 100 : 0}%`;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const half = () => 0.5 / st.media.frameRate;

function recompute() {
  let off = 0;
  st.R = resolveClips(st.media, st.clips, lossless()).map((c) => {
    const r = { ...c, off, len: c.end - c.start };
    off += r.len;
    return r;
  });
  st.total = off;
  st.marks = [];
  for (const c of st.R) {
    for (const k of st.media.keyTimes) {
      if (k >= c.start - 1e-6 && k < c.end - 1e-6) st.marks.push(c.off + k - c.start);
    }
  }
}

/** 編集後の時間 → どのクリップの、元の動画の何秒か。境目では、atEnd なら手前のクリップの終わりを返す。 */
function locate(o, atEnd = false) {
  const R = st.R;
  for (let i = 0; i < R.length; i++) {
    const o1 = R[i].off + R[i].len;
    if (o < o1 - 1e-6 || (atEnd && o <= o1 + 1e-6) || i === R.length - 1) {
      return { i, src: R[i].start + clamp(o - R[i].off, 0, R[i].len) };
    }
  }
  return null;
}

function seekOut(o) {
  if (!st.R.length) return;
  st.out = clamp(o, 0, st.total);
  const p = locate(st.out);
  st.cur = p.i;
  // 最後のカットの終端では、削った次のコマに進めない。
  video.currentTime = st.out === st.total ? Math.max(st.R[p.i].start, p.src - 1e-4) : p.src;
}

/** 編集した後に呼ぶ。 */
function changed(out = st.out) {
  recompute();
  seekOut(out);
  render();
  queueStrip();
}
function edit(fn) {
  const before = JSON.stringify(st.clips);
  const keep = st.clips;
  const res = fn();
  if (res === false) { st.clips = keep; return false; }
  if (!resolveClips(st.media, st.clips, lossless()).length) {
    st.clips = JSON.parse(before);
    say('全部は消せません', true);
    return false;
  }
  st.history.push(before);
  return true;
}

// ---------- 読み込み ----------
async function loadFile(file) {
  if (st.busy) return;
  say('読み込み中…');
  let media;
  try {
    media = await openMedia(file);
  } catch (e) {
    say(e instanceof UserError ? e.message : `読み込めませんでした: ${e.message}`, true);
    return;
  }
  st.media?.input.dispose();
  if (st.url) URL.revokeObjectURL(st.url);
  Object.assign(st, {
    file, media, url: URL.createObjectURL(file),
    clips: [{ start: media.start, end: media.duration }], history: [],
    pick: null, out: 0, cur: 0,
  });
  video.src = st.url;
  $('drop').hidden = true;
  $('editor').hidden = false;
  $('btnOpen').hidden = false;
  $('fileInfo').textContent = `${file.name}　${media.width}×${media.height}　${fmt(media.duration)}`;
  say('');
  changed(0);
  makeThumbs();
  makeWave();
}

// ---------- カットと削除 ----------
const pickedIndex = () => st.R.findIndex((r) => st.clips[r.index] === st.pick);
function pickAt(o) {
  const p = locate(o);
  st.pick = p ? st.clips[st.R[p.i].index] : null;
}
function deletePicked() {
  const i = pickedIndex();
  if (i < 0 || st.busy) return;
  if (st.R.length < 2) { say('先に「ここでカット」で切り分けてください', true); return; }
  removeClip(i);
}

function cutHere() {
  if (!st.media || st.busy || !st.R.length) return;
  video.pause();
  const p = locate(st.out);
  const r = st.R[p.i];
  const t = lossless() ? nearestKey(st.media.keyTimes, p.src) : p.src;
  if (t <= r.start + half() || t >= r.end - half()) {
    say(lossless() ? 'ここでは切れません（近くに映像の区切りがありません）' : 'ここでは切れません', true);
    return;
  }
  edit(() => {
    const raw = st.clips[r.index];
    st.clips = [...st.clips];
    st.clips.splice(r.index, 1, { start: raw.start, end: t }, { start: t, end: raw.end });
  });
  st.pick = null;
  say(lossless() && Math.abs(t - p.src) > 0.02 ? `映像の区切り（${fmt(r.off + t - r.start)}）に合わせて切りました` : '');
  changed(r.off + t - r.start);
}

/** クリップ from を、クリップ to の前（after なら後ろ）へ移す。番号は st.R の中の位置。 */
function moveClip(from, to, after) {
  if (st.busy || from === to) return;
  const srcIdx = st.R[from].index, dstIdx = st.R[to].index;
  const item = st.clips[srcIdx];
  const dst = st.clips[dstIdx];
  const where = locate(st.out);
  const inMoved = where.i === from ? st.out - st.R[from].off : null;
  edit(() => {
    const next = st.clips.filter((c) => c !== item);
    next.splice(next.indexOf(dst) + (after ? 1 : 0), 0, item);
    st.clips = next;
  });
  video.pause();
  say('');
  recompute();
  const moved = st.R.find((r) => st.clips[r.index] === item);
  changed(moved ? moved.off + (inMoved ?? 0) : st.out);
}
function removeClip(i) {
  if (st.busy) return;
  video.pause();
  const off = st.R[i].off;
  const ghost = { ...st.R[i] };
  const from = new Map(st.R.map((r) => [st.clips[r.index], r.off]));
  say('');
  if (edit(() => { st.clips = st.clips.filter((_, idx) => idx !== st.R[i].index); })) {
    st.pick = null;
    changed(off);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      anim = { ghost, from, t0: performance.now() };
      animStep();
    }
  }
}
function undo() {
  if (st.busy || !st.history.length) return;
  video.pause();
  st.clips = JSON.parse(st.history.pop());
  say('');
  st.pick = null;
  changed();
}

// ---------- 表示 ----------
// 削除したときの動き：消したかたまりが縮み、後ろのかたまりが左へ寄る
let anim = null;
const ANIM_MS = 280;
/** いま画面に出す並び。動いている途中は、前の位置から今の位置へ少しずつ寄せる。 */
function layout() {
  const p = anim ? 1 - (1 - clamp((performance.now() - anim.t0) / ANIM_MS, 0, 1)) ** 3 : 1;
  const out = [];
  if (anim && p < 1) out.push({ r: anim.ghost, off: anim.ghost.off, len: anim.ghost.len * (1 - p), ghost: true });
  st.R.forEach((r, i) => {
    const from = anim?.from.get(st.clips[r.index]);
    out.push({ r, off: from === undefined ? r.off : from + (r.off - from) * p, len: r.len, no: i + 1 });
  });
  return out;
}
function animStep() {
  if (!anim) return;
  const done = performance.now() - anim.t0 >= ANIM_MS;
  if (done) anim = null;
  queueStrip();
  drawBlocks();
  if (!done) requestAnimationFrame(animStep);
}
/** クリップ1つずつを、角の丸い枠で囲んだかたまりとして見せる。 */
function drawBlocks() {
  const bounds = $('bounds');
  bounds.textContent = '';
  for (const b of layout()) {
    if (b.ghost) continue;
    const el = document.createElement('div');
    el.className = `blk${st.clips[b.r.index] === st.pick ? ' picked' : ''}`;
    el.style.left = `calc(${pct(b.off)} + 1.5px)`;
    el.style.width = `calc(${pct(b.len)} - 3px)`;
    const no = document.createElement('b');
    no.textContent = b.no;
    el.append(no);
    bounds.append(el);
  }
}

let dragFrom = null;
function render() {
  const m = st.media;
  if (!m) return;

  const keys = $('keys');
  keys.textContent = '';
  if (st.marks.length <= timeline.clientWidth / 3) {
    for (const t of st.marks) {
      const i = document.createElement('i');
      i.style.left = pct(t);
      keys.append(i);
    }
  }
  drawBlocks();

  const list = $('clipList');
  list.textContent = '';
  const many = st.R.length > 1;
  st.R.forEach((r, i) => {
    const el = document.createElement('div');
    el.className = 'clip';
    el.draggable = many;
    el.dataset.i = i;
    el.innerHTML = `<b>${i + 1}</b>${fmt(r.len)}<small>元 ${fmt(r.start)}〜</small>`;
    const btn = (label, title, fn, disabled) => {
      const b = document.createElement('button');
      b.textContent = label; b.title = title; b.disabled = disabled || st.busy;
      b.onclick = (e) => { e.stopPropagation(); fn(); };
      el.append(b);
    };
    if (many) {
      btn('◀', '前へ動かす', () => moveClip(i, i - 1, false), i === 0);
      btn('▶', '後ろへ動かす', () => moveClip(i, i + 1, true), i === st.R.length - 1);
      btn('✕', 'この部分を削除', () => removeClip(i), false);
    }
    if (st.clips[r.index] === st.pick) el.classList.add('picked');
    el.onclick = () => { if (!st.busy) { video.pause(); st.pick = st.clips[r.index]; seekOut(r.off); render(); } };
    el.ondragstart = (e) => { dragFrom = i; el.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(i)); };
    el.ondragend = () => { dragFrom = null; for (const c of list.children) c.classList.remove('dragging', 'dropL', 'dropR'); };
    el.ondragover = (e) => {
      if (dragFrom === null || dragFrom === i) return;
      e.preventDefault();
      const b = el.getBoundingClientRect();
      const right = e.clientX > b.left + b.width / 2;
      el.classList.toggle('dropL', !right);
      el.classList.toggle('dropR', right);
    };
    el.ondragleave = () => el.classList.remove('dropL', 'dropR');
    el.ondrop = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (dragFrom === null || dragFrom === i) return;
      const b = el.getBoundingClientRect();
      const from = dragFrom;
      dragFrom = null;
      moveClip(from, i, e.clientX > b.left + b.width / 2);
    };
    list.append(el);
  });
  $('clipNote').textContent = many ? '並んだ部分はドラッグ（または ◀ ▶）で入れ替えできます。' : '';
  lastCur = -1;

  const pi = pickedIndex();
  const selEl = $('sel');
  if (pi >= 0) {
    selEl.hidden = true; // 選んだ印は、かたまりの枠の色で見せる
    selEl.style.left = pct(st.R[pi].off);
    selEl.style.width = pct(st.R[pi].len);
    $('selInfo').textContent = `選択中：${pi + 1}番（${fmt(st.R[pi].len)}）`;
  } else {
    selEl.hidden = true;
    $('selInfo').textContent = many ? 'いらない部分をクリックして「削除」' : '切りたい位置をクリックして「ここでカット」';
  }
  $('btnCut').disabled = st.busy;
  $('btnDel').disabled = pi < 0 || !many || st.busy;
  $('btnUndo').disabled = !st.history.length || st.busy;
  $('btnProjSave').disabled = st.busy || !st.file;
  $('btnProjOpen').disabled = st.busy;

  if (!st.busy) $('outInfo').textContent = `書き出し後の長さ ${fmt(st.total)}`;

  const every = (m.duration - m.start) / m.keyTimes.length;
  const everyText = every < 0.2 ? '全コマ' : `約${every < 10 ? every.toFixed(1) : Math.round(every)}秒おき`;
  let note;
  if (lossless()) {
    note = `画質はそのまま。切った後の続きは、映像の区切り（この動画は${everyText}）から始まります。`;
    if (m.audio && !st.mute && st.gain !== 1) note += '音量を変えているので、音だけ作り直します。';
  } else {
    note = 'コマ単位で正確に切れます。映像を作り直すので時間がかかり、画質はわずかに落ちます。';
  }
  $('modeNote').textContent = note;
  $('gainLabel').textContent = `${Math.round(st.gain * 100)}%`;
  $('gain').disabled = st.mute || !m.audio;
  $('mute').disabled = !m.audio;
}

let lastCur = -1;
function tick() {
  requestAnimationFrame(tick);
  if (!st.media || !st.R.length) return;
  if (!video.paused && !st.busy) {
    let c = st.R[st.cur];
    let t = video.currentTime;
    if (t >= c.end - 0.02) {
      const next = st.R[st.cur + 1];
      if (!next) { video.pause(); t = c.end; }
      else {
        const jump = Math.abs(next.start - c.end) > 0.02; // 続きでなければ飛ぶ
        if (jump) video.currentTime = next.start;
        st.cur++;
        c = next;
        t = jump ? next.start : Math.max(next.start, t);
      }
    }
    st.out = c.off + clamp(t - c.start, 0, c.len);
  }
  $('btnScreenshot').disabled = st.busy || video.seeking || video.readyState < 2;
  $('head').style.left = pct(st.out);
  $('time').textContent = `${fmt(st.out)} / ${fmt(st.total)}`;
  $('btnPlay').textContent = video.paused ? '再生' : '停止';
  if (lastCur !== st.cur) {
    lastCur = st.cur;
    [...$('clipList').children].forEach((el, i) => el.classList.toggle('cur', i === st.cur));
  }
}
requestAnimationFrame(tick);

// タイムラインに並べるコマ（小さな絵）。読み込んだときに元の動画から一定の間隔で作っておき、
// 編集のたびに、クリップごとのかたまりとしてすぐ描き直す。
let thumbJob = 0;
async function makeThumbs() {
  const job = ++thumbJob;
  const m = st.media;
  st.thumbs = [];
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto';
  v.src = st.url;
  try {
    if (v.readyState < 2) await new Promise((ok, ng) => { v.onloadeddata = ok; v.onerror = ng; });
    const len = m.duration - m.start;
    const n = clamp(Math.ceil(len / 2), 8, 60);
    for (let i = 0; i < n; i++) {
      if (job !== thumbJob) break;
      const t = Math.min(m.duration - 0.05, m.start + (i + 0.5) * (len / n));
      await new Promise((ok, ng) => { v.onseeked = ok; v.onerror = ng; v.currentTime = t; });
      if (job !== thumbJob) break;
      const cv = document.createElement('canvas');
      cv.width = 160; cv.height = Math.max(2, Math.round(160 * m.height / m.width));
      cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
      st.thumbs.push({ t, cv });
      queueStrip();
    }
  } catch { /* 絵が出せない形式でも、編集と書き出しはできる */ }
  v.removeAttribute('src');
  v.load();
}
// 音の波形。タイムラインの下の帯に、クリップごとに描く。
const PEAK_RATE = 50; // 1秒あたりの細かさ
let waveJob = 0;
async function makeWave() {
  const job = ++waveJob;
  const m = st.media;
  st.peaks = null;
  if (!m.audio) return;
  try {
    if (!(await m.audio.canDecode())) return;
    const peaks = await makePeaks(m.audio, m.duration, PEAK_RATE, {
      stale: () => job !== waveJob,
      onPart: (p) => { st.peaks = p; queueStrip(); },
    });
    if (peaks && job === waveJob) { st.peaks = peaks; queueStrip(); }
  } catch { /* 波形が出せなくても、編集と書き出しはできる */ }
}
const WAVE_H = 28; // 波形の帯の高さ

function queueStrip() {
  const m = st.media;
  if (!m) return;
  const cv = $('strip');
  const dpr = window.devicePixelRatio || 1;
  const W = timeline.clientWidth, H = timeline.clientHeight;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  const pps = W / scale(); // 1秒あたりの横幅
  const WH = m.audio ? WAVE_H : 0, TH = H - WH; // 上がコマ、下が波形
  const tw = Math.max(40, TH * (m.width / m.height));
  const thumbs = st.thumbs ?? [];
  for (const { r, off, len, ghost } of layout()) {
    const x0 = off * pps + 1.5, w = len * pps - 3;
    if (w <= 0) continue;
    g.save();
    if (ghost) g.globalAlpha = 0.5;
    g.beginPath();
    g.roundRect(x0, 2, w, H - 4, 6);
    g.clip();
    g.fillStyle = '#2a3550';
    g.fillRect(x0, 0, w, H);
    for (let k = 0; thumbs.length && k * tw < w; k++) {
      const t = r.start + ((k + 0.5) * tw) / pps;
      let best = thumbs[0];
      for (const th of thumbs) if (Math.abs(th.t - t) < Math.abs(best.t - t)) best = th;
      g.drawImage(best.cv, x0 + k * tw, 0, tw, TH);
    }
    if (WH) {
      g.fillStyle = '#121722';
      g.fillRect(x0, TH, w, WH);
      if (st.peaks) drawPeaks(g, st.peaks, PEAK_RATE, x0, TH + 1, Math.ceil(w), WH - 4, (x) => r.start + x / pps, '#6fd39a');
    }
    g.restore();
  }
}

// ---------- 再生・移動 ----------
let actx = null, gainNode = null;
function applyGain() {
  const g = st.mute ? 0 : st.gain;
  if (gainNode) gainNode.gain.value = g;
  else video.volume = Math.min(1, g);
}
function ensureAudio() {
  if (!actx) {
    try {
      actx = new AudioContext();
      gainNode = actx.createGain();
      actx.createMediaElementSource(video).connect(gainNode).connect(actx.destination);
    } catch { actx = null; gainNode = null; }
  }
  actx?.resume();
  applyGain();
}
function togglePlay() {
  if (!st.media || st.busy || !st.R.length) return;
  if (!video.paused) { video.pause(); return; }
  ensureAudio();
  seekOut(st.out >= st.total - 0.05 ? 0 : st.out);
  video.play();
}
function stepKey(dir) {
  video.pause();
  const stops = [...st.marks, ...st.R.map((r) => r.off), st.total].sort((a, b) => a - b);
  const t = st.out;
  seekOut(dir < 0 ? (stops.reverse().find((k) => k < t - 0.01) ?? 0) : (stops.find((k) => k > t + 0.01) ?? st.total));
}
function goEdge(end) {
  if (!st.media || st.busy) return;
  video.pause();
  seekOut(end ? st.total : 0);
}
function stepFrame(dir) {
  video.pause();
  seekOut(st.out + dir / st.media.frameRate);
}

{
  let drag = null;
  const at = (e) => {
    const r = timeline.getBoundingClientRect();
    return clamp(((e.clientX - r.left) / r.width) * scale(), 0, st.total);
  };
  timeline.addEventListener('pointerdown', (e) => {
    if (!st.media || st.busy) return;
    timeline.setPointerCapture(e.pointerId);
    video.pause();
    drag = true;
    const t = at(e);
    pickAt(t);
    seekOut(t);
    render();
  });
  timeline.addEventListener('pointermove', (e) => { if (drag) seekOut(at(e)); });
  const end = () => { drag = null; };
  timeline.addEventListener('pointerup', end);
  timeline.addEventListener('pointercancel', end);
}

// ---------- 書き出し ----------
async function doExport() {
  const m = st.media;
  if (!m || st.busy) return;
  const mode = st.mode;
  if (!st.R.length) { say('残る部分がありません', true); return; }
  const dot = st.file.name.lastIndexOf('.');
  const base = dot > 0 ? st.file.name.slice(0, dot) : st.file.name;
  const ext = mode === 'mp4' ? '.mp4' : m.isMov ? '.mov' : (dot > 0 && /^\.(mp4|m4v)$/i.test(st.file.name.slice(dot)) ? st.file.name.slice(dot) : '.mp4');
  const name = `${base}_cut${ext}`;

  let handle = null, target;
  if (window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: '動画', accept: ext === '.mov' ? { 'video/quicktime': ['.mov'] } : { 'video/mp4': ['.mp4', '.m4v'] } }],
      });
    } catch (e) {
      if (e.name === 'AbortError') return;
      throw e;
    }
    target = new StreamTarget(await handle.createWritable(), { chunked: true });
  } else {
    target = new BufferTarget();
  }

  video.pause();
  st.busy = true;
  st.abort = new AbortController();
  $('btnExport').disabled = true;
  $('btnCancel').hidden = false;
  $('progress').hidden = false;
  $('progress').value = 0;
  say('');
  render();
  const t0 = performance.now();
  let lastPaint = 0;
  try {
    const res = await exportCut(m, st.clips, {
      mode, gain: st.gain, mute: st.mute, target, signal: st.abort.signal,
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
      a.href = URL.createObjectURL(new Blob([target.buffer], { type: ext === '.mov' ? 'video/quicktime' : 'video/mp4' }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    say(`書き出しました：${handle?.name ?? name}（長さ ${fmt(res.duration)}、${((performance.now() - t0) / 1000).toFixed(1)}秒）`);
  } catch (e) {
    await handle?.remove?.().catch(() => {}); // 途中までの書きかけを残さない
    if (e.name === 'AbortError') say('書き出しを中止しました');
    else say(e instanceof UserError ? e.message : `書き出しに失敗しました: ${e.message}`, true);
  } finally {
    st.busy = false;
    st.abort = null;
    $('btnExport').disabled = false;
    $('btnCancel').hidden = true;
    $('progress').hidden = true;
    render();
  }
}

// ---------- ボタンなど ----------
$('btnPick').onclick = $('btnOpen').onclick = () => $('file').click();
$('file').onchange = (e) => { if (e.target.files[0]) loadFile(e.target.files[0]); e.target.value = ''; };
addEventListener('dragover', (e) => {
  if (dragFrom !== null) return; // クリップの入れ替え中
  e.preventDefault();
  $('drop').classList.add('over');
});
addEventListener('dragleave', () => $('drop').classList.remove('over'));
addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').classList.remove('over');
  if (document.querySelector('dialog[open]')) return; // 素材を選び直す画面の外に落としたときは何もしない
  const files = [...e.dataTransfer.files];
  const f = files.find(isProjectFile) ?? files[0];
  if (f) (isProjectFile(f) ? openProjectFile(f) : loadFile(f));
});

$('btnPlay').onclick = togglePlay;
$('btnScreenshot').onclick = async () => {
  if (!st.file || st.busy || video.seeking || video.readyState < 2) return;
  const r = st.R[st.cur];
  const time = r.off + clamp(video.currentTime - r.start, 0, r.len);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);
    await saveScreenshot(canvas, st.file.name, fmt(time));
  } catch (e) { say(`スクショを保存できませんでした：${e.message}`, true); }
};
$('btnStart').onclick = () => goEdge(false);
$('btnEnd').onclick = () => goEdge(true);
$('btnPrevKey').onclick = () => stepKey(-1);
$('btnNextKey').onclick = () => stepKey(1);
$('btnPrevFrame').onclick = () => stepFrame(-1);
$('btnNextFrame').onclick = () => stepFrame(1);
$('btnCut').onclick = cutHere;
$('btnDel').onclick = deletePicked;
$('btnUndo').onclick = undo;
$('gain').oninput = (e) => { st.gain = e.target.value / 100; applyGain(); render(); };
$('btnGainReset').onclick = () => { st.gain = 1; $('gain').value = 100; applyGain(); render(); };
$('mute').onchange = (e) => { st.mute = e.target.checked; applyGain(); render(); };
for (const r of document.querySelectorAll('input[name=mode]')) {
  r.onchange = () => {
    if (st.busy || !st.media) return;
    video.pause();
    st.mode = r.value;
    say('');
    changed();
  };
}
$('btnExport').onclick = () => doExport().catch((e) => say(`書き出しに失敗しました: ${e.message}`, true));
$('btnCancel').onclick = () => st.abort?.abort();

addEventListener('keydown', (e) => {
  if (!st.media || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.matches('input[type=range], input[type=radio]') && e.key.startsWith('Arrow')) return;
  const map = {
    ' ': togglePlay, ArrowLeft: () => stepFrame(-1), ArrowRight: () => stepFrame(1),
    Home: () => goEdge(false), End: () => goEdge(true),
    c: cutHere, s: cutHere, x: deletePicked, Delete: deletePicked, Backspace: deletePicked,
  };
  const fn = map[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!fn) return;
  if (e.key === ' ' && e.target.matches('button')) return; // ボタンのスペースはそのボタンに任せる
  e.preventDefault();
  fn();
});
addEventListener('resize', () => { if (st.media) { render(); queueStrip(); } });

// ---------- プロジェクトの保存と読み込み ----------
async function saveProject() {
  if (st.busy || !st.file) return;
  video.pause();
  const data = { clips: st.clips, gain: st.gain, mute: st.mute, mode: st.mode };
  const media = [{ id: 'v1', file: st.file, kind: 'video', duration: st.media.duration }];
  const kind = await askSaveKind(media);
  if (!kind) return;
  if (kind === 'xml') {
    try {
      const name = await saveXml('simple', media, data, st.file.name);
      if (name) say(`プロジェクトを保存しました：${name}`);
    } catch (e) { say(`保存できませんでした：${e.message}`, true); }
    return;
  }
  st.busy = true;
  render();
  try {
    const name = await savePackage('simple', media, data, st.file.name, (p) => say(`動画をまとめて保存中… ${Math.round(p * 100)}%`));
    say(name ? `プロジェクトを動画ごと保存しました：${name}` : '');
  } catch (e) {
    say(`保存できませんでした：${e.message}`, true);
  } finally {
    st.busy = false;
    render();
  }
}
/** プロジェクトファイルを開く。エキスパートで作ったものは、エキスパートに切り替えて開く。 */
async function openProjectFile(file) {
  if (st.busy) return;
  let p;
  try { p = await readProject(file); } catch (e) { say(e instanceof ProjectError ? e.message : `開けませんでした：${e.message}`, true); return; }
  if (p.mode !== 'simple') {
    const shell = window.parent !== window ? window.parent.kiritsume : null;
    if (shell?.openProject) { shell.openProject(p.mode, file); return; }
    say('エキスパートモードで保存されたプロジェクトです。エキスパートモードで開いてください', true);
    return;
  }
  video.pause();
  const media = await relink(p, { replacing: !!st.file });
  const m = media?.find((x) => x.file);
  if (!m) return;
  await loadFile(m.file);
  if (st.file !== m.file) return; // 読み込めなかった（理由は loadFile が出す）
  const d = p.data ?? {}, med = st.media;
  const clips = (d.clips ?? [])
    .map((c) => ({ start: clamp(+c.start, med.start, med.duration), end: clamp(+c.end, med.start, med.duration) }))
    .filter((c) => c.end - c.start > 1e-3);
  if (clips.length) st.clips = clips;
  st.gain = clamp(Number(d.gain ?? 1), 0, 2);
  st.mute = !!d.mute;
  st.mode = d.mode === 'lossless' ? 'lossless' : 'mp4';
  st.history = [];
  $('gain').value = Math.round(st.gain * 100);
  $('mute').checked = st.mute;
  for (const r of document.querySelectorAll('input[name=mode]')) r.checked = r.value === st.mode;
  applyGain();
  changed(0);
  say(clips.length === (d.clips ?? []).length ? `プロジェクトを開きました：${p.name}` : `プロジェクトを開きました：${p.name}（動画の長さに合わない部分は外しました）`, clips.length !== (d.clips ?? []).length);
}
$('btnProjSave').onclick = saveProject;
$('btnProjOpen').onclick = () => $('projFile').click();
$('projFile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) openProjectFile(f); };

// 入れ物（index.html・shell.js）から呼ぶ。モードを切り替えるときに動画を受け渡す。
window.kiritsume = {
  openProject: (file) => openProjectFile(own(file)),
  isEmpty: () => !st.file && !st.busy,
  files: () => (st.file ? [st.file] : []),
  load: (files) => {
    const f = files.find((x) => /\.(mp4|mov|m4v)$/i.test(x.name) || /^video\/(mp4|quicktime|x-m4v)$/.test(x.type));
    // 別の枠から来たファイルはこの枠の File として扱われないので包み直す（中身はコピーしない）
    if (f) loadFile(new File([f], f.name, { type: f.type, lastModified: f.lastModified }));
  },
  pause: () => video.pause(),
};
