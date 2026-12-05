import { openMedia, exportCut, resolveClips, nearestKey, UserError } from './engine.js';
import { BufferTarget, StreamTarget } from './vendor/mediabunny.min.mjs';

const $ = (id) => document.getElementById(id);
const video = $('video');
const timeline = $('timeline');

// タイムラインは「編集後の時間」で表す。クリップ＝元の動画の {start, end} で、並び順が書き出す順。
const st = {
  file: null, url: null, media: null,
  clips: [], history: [],
  R: [], total: 0, marks: [],   // 実際に書き出す範囲（off＝編集後の始まり, len＝長さ）と、区切りの位置
  out: 0, cur: 0,               // 再生位置（編集後の時間）と、いま居るクリップ
  sel: { a: null, b: null },    // 選択中の範囲（編集後の時間）
  gain: 1, mute: false, mode: 'lossless',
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
const pct = (t) => `${st.total ? (t / st.total) * 100 : 0}%`;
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
  video.currentTime = p.src;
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
    sel: { a: null, b: null }, out: 0, cur: 0,
  });
  video.src = st.url;
  $('drop').hidden = true;
  $('editor').hidden = false;
  $('btnOpen').hidden = false;
  $('fileInfo').textContent = `${file.name}　${media.width}×${media.height}　${fmt(media.duration)}`;
  say('');
  changed(0);
}

// ---------- 範囲 ----------
/** 選択中の範囲を、実際に切れる範囲に直す。無劣化のときは、終わりを映像の区切りに合わせる。 */
function resolveSel() {
  if (st.sel.a === null || st.sel.b === null || !st.R.length) return null;
  let A = clamp(Math.min(st.sel.a, st.sel.b), 0, st.total);
  let B = clamp(Math.max(st.sel.a, st.sel.b), 0, st.total);
  const h = half();
  const la = locate(A), lb = locate(B, true);
  const ca = st.R[la.i], cb = st.R[lb.i];
  if (A - ca.off < h) A = ca.off;
  const endB = cb.off + cb.len;
  if (endB - B < h) B = endB;
  else if (lossless()) {
    const k = nearestKey(st.media.keyTimes, lb.src);
    if (k <= cb.start + 1e-6) B = cb.off;
    else if (k >= cb.end - h) B = endB;
    else B = cb.off + k - cb.start;
  }
  if (B - A < h) return null;
  return { A, B };
}

function afterSelect() {
  const sel = resolveSel();
  if (sel && lossless() && Math.abs(Math.max(st.sel.a, st.sel.b) - sel.B) > 0.02) {
    say(`カットの終わりを映像の区切り（${fmt(sel.B)}）に合わせました`);
  }
  render();
}
function mark(which) {
  if (!st.media || st.busy) return;
  video.pause();
  say('');
  st.sel[which] = st.out;
  afterSelect();
}

function cutSelection() {
  const sel = resolveSel();
  if (!sel || st.busy) return;
  video.pause();
  const { A, B } = sel;
  const ok = edit(() => {
    const byIndex = new Map(st.R.map((r) => [r.index, r]));
    const next = [];
    st.clips.forEach((raw, idx) => {
      const r = byIndex.get(idx);
      if (!r) { next.push(raw); return; }
      const o0 = r.off, o1 = r.off + r.len;
      if (B <= o0 + 1e-6 || A >= o1 - 1e-6) { next.push(raw); return; }
      if (A > o0 + 1e-6) next.push({ start: raw.start, end: r.start + (A - o0) });
      if (B < o1 - 1e-6) next.push({ start: r.start + (B - o0), end: raw.end });
    });
    st.clips = next;
  });
  if (!ok) return;
  st.sel = { a: null, b: null };
  say('');
  changed(A);
}

function splitHere() {
  if (!st.media || st.busy || !st.R.length) return;
  video.pause();
  const p = locate(st.out);
  const r = st.R[p.i];
  const t = lossless() ? nearestKey(st.media.keyTimes, p.src) : p.src;
  if (t <= r.start + half() || t >= r.end - half()) {
    say(lossless() ? 'ここでは分けられません（近くに映像の区切りがありません）' : 'ここでは分けられません', true);
    return;
  }
  edit(() => {
    const raw = st.clips[r.index];
    st.clips = [...st.clips];
    st.clips.splice(r.index, 1, { start: raw.start, end: t }, { start: t, end: raw.end });
  });
  say(lossless() && Math.abs(t - p.src) > 0.02 ? '映像の区切りに合わせて分けました' : '');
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
  say('');
  if (edit(() => { st.clips = st.clips.filter((_, idx) => idx !== st.R[i].index); })) changed(off);
}
function undo() {
  if (st.busy || !st.history.length) return;
  video.pause();
  st.clips = JSON.parse(st.history.pop());
  say('');
  st.sel = { a: null, b: null };
  changed();
}

// ---------- 表示 ----------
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
  const bounds = $('bounds');
  bounds.textContent = '';
  for (const r of st.R.slice(1)) {
    const i = document.createElement('i');
    i.style.left = pct(r.off);
    bounds.append(i);
  }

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
      btn('✕', 'このクリップを消す', () => removeClip(i), false);
    }
    el.onclick = () => { if (!st.busy) { video.pause(); seekOut(r.off); } };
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
  $('clipNote').textContent = many ? 'クリップはドラッグ（または ◀ ▶）で入れ替えできます。' : '';
  lastCur = -1;

  const sel = resolveSel();
  const selEl = $('sel');
  const one = st.sel.a ?? st.sel.b;
  const both = st.sel.a !== null && st.sel.b !== null;
  if (sel) {
    selEl.hidden = false;
    selEl.style.left = pct(sel.A);
    selEl.style.width = pct(sel.B - sel.A);
    $('selInfo').textContent = `選択中 ${fmt(sel.A)} → ${fmt(sel.B)}（${fmt(sel.B - sel.A)}）`;
  } else if (one !== null && !both) {
    selEl.hidden = false;
    selEl.style.left = pct(one);
    selEl.style.width = '0';
    $('selInfo').textContent = st.sel.a !== null ? '「ここまで」を押すと範囲が決まります' : '「ここから」を押すと範囲が決まります';
  } else {
    selEl.hidden = true;
    $('selInfo').textContent = both ? '範囲が短すぎて切れません' : '';
  }
  $('btnCut').disabled = !sel || st.busy;
  $('btnSplit').disabled = st.busy;
  $('btnUndo').disabled = !st.history.length || st.busy;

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
  $('head').style.left = pct(st.out);
  $('time').textContent = `${fmt(st.out)} / ${fmt(st.total)}`;
  $('btnPlay').textContent = video.paused ? '再生' : '停止';
  if (lastCur !== st.cur) {
    lastCur = st.cur;
    [...$('clipList').children].forEach((el, i) => el.classList.toggle('cur', i === st.cur));
  }
}
requestAnimationFrame(tick);

// タイムラインに並べるコマ（小さな絵）。編集後の並びで描く。
let stripJob = 0, stripTimer = 0, stripVideo = null;
function queueStrip() {
  clearTimeout(stripTimer);
  stripTimer = setTimeout(buildStrip, 150);
}
async function buildStrip() {
  const job = ++stripJob;
  const m = st.media;
  const cv = $('strip');
  const dpr = window.devicePixelRatio || 1;
  const W = timeline.clientWidth, H = timeline.clientHeight;
  const tw = Math.max(40, H * (m.width / m.height));
  const n = Math.max(1, Math.ceil(W / tw));
  const tmp = document.createElement('canvas');
  tmp.width = W * dpr; tmp.height = H * dpr;
  const g = tmp.getContext('2d');
  if (!stripVideo || stripVideo.dataset.url !== st.url) {
    stripVideo = document.createElement('video');
    stripVideo.muted = true; stripVideo.preload = 'auto';
    stripVideo.dataset.url = st.url;
    stripVideo.src = st.url;
  }
  const v = stripVideo;
  try {
    if (v.readyState < 2) await new Promise((ok, ng) => { v.onloadeddata = ok; v.onerror = ng; });
    for (let i = 0; i < n; i++) {
      if (job !== stripJob) return;
      const p = locate(((i + 0.5) / n) * st.total);
      const t = Math.min(m.duration - 0.05, p.src);
      if (Math.abs(v.currentTime - t) > 0.001) {
        await new Promise((ok, ng) => { v.onseeked = ok; v.onerror = ng; v.currentTime = t; });
      }
      if (job !== stripJob) return;
      g.drawImage(v, (i * W / n) * dpr, 0, (W / n) * dpr, H * dpr);
    }
  } catch { return; /* 絵が出せない形式でも、編集と書き出しはできる */ }
  cv.width = tmp.width; cv.height = tmp.height;
  cv.getContext('2d').drawImage(tmp, 0, 0);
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
function stepFrame(dir) {
  video.pause();
  seekOut(st.out + dir / st.media.frameRate);
}

{
  let drag = null;
  const at = (e) => {
    const r = timeline.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width, 0, 1) * st.total;
  };
  timeline.addEventListener('pointerdown', (e) => {
    if (!st.media || st.busy) return;
    timeline.setPointerCapture(e.pointerId);
    video.pause();
    drag = { x: e.clientX, t: at(e), moved: false };
    seekOut(drag.t);
  });
  timeline.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const t = at(e);
    if (!drag.moved && Math.abs(e.clientX - drag.x) < 5) return;
    drag.moved = true;
    st.sel = { a: drag.t, b: t };
    seekOut(t);
    render();
  });
  const end = () => {
    if (drag?.moved) afterSelect();
    drag = null;
  };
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
  const f = e.dataTransfer.files[0];
  if (f) loadFile(f);
});

$('btnPlay').onclick = togglePlay;
$('btnPrevKey').onclick = () => stepKey(-1);
$('btnNextKey').onclick = () => stepKey(1);
$('btnPrevFrame').onclick = () => stepFrame(-1);
$('btnNextFrame').onclick = () => stepFrame(1);
$('btnIn').onclick = () => mark('a');
$('btnOut').onclick = () => mark('b');
$('btnCut').onclick = cutSelection;
$('btnSplit').onclick = splitHere;
$('btnUndo').onclick = undo;
$('gain').oninput = (e) => { st.gain = e.target.value / 100; applyGain(); render(); };
$('btnGainReset').onclick = () => { st.gain = 1; $('gain').value = 100; applyGain(); render(); };
$('mute').onchange = (e) => { st.mute = e.target.checked; applyGain(); render(); };
for (const r of document.querySelectorAll('input[name=mode]')) {
  r.onchange = () => {
    if (st.busy || !st.media) return;
    video.pause();
    st.mode = r.value;
    st.sel = { a: null, b: null };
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
    i: () => mark('a'), o: () => mark('b'), x: cutSelection, s: splitHere,
  };
  const fn = map[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!fn) return;
  if (e.key === ' ' && e.target.matches('button')) return; // ボタンのスペースはそのボタンに任せる
  e.preventDefault();
  fn();
});
addEventListener('resize', () => { if (st.media) { render(); queueStrip(); } });
