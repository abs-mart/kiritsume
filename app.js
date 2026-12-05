import { openMedia, exportCut, buildKeeps, resolveCut, UserError } from './engine.js';
import { BufferTarget, StreamTarget } from './vendor/mediabunny.min.mjs';

const $ = (id) => document.getElementById(id);
const video = $('video');
const timeline = $('timeline');

const st = {
  file: null, url: null, media: null,
  cuts: [],            // 選んだままの範囲 {start, end}
  sel: { a: null, b: null },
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
const pct = (t) => `${(t / st.media.duration) * 100}%`;
const resolvedCuts = () => st.cuts.map((c) => resolveCut(st.media, c, lossless())).filter(Boolean)
  .sort((a, b) => a.start - b.start);
const resolvedSel = () => (st.sel.a === null || st.sel.b === null ? null
  : resolveCut(st.media, { start: st.sel.a, end: st.sel.b }, lossless()));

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
  Object.assign(st, { file, media, url: URL.createObjectURL(file), cuts: [], sel: { a: null, b: null } });
  video.src = st.url;
  $('drop').hidden = true;
  $('editor').hidden = false;
  $('btnOpen').hidden = false;
  $('fileInfo').textContent = `${file.name}　${media.width}×${media.height}　${fmt(media.duration)}`;
  say('');
  renderKeys();
  render();
  buildStrip();
}

// ---------- 表示 ----------
function renderKeys() {
  const { keyTimes } = st.media;
  const box = $('keys');
  box.textContent = '';
  if (keyTimes.length > timeline.clientWidth / 3) return; // 多すぎるときは描かない
  for (const t of keyTimes) {
    const i = document.createElement('i');
    i.style.left = pct(t);
    box.append(i);
  }
}

function render() {
  const m = st.media;
  if (!m) return;
  const cuts = resolvedCuts();

  const box = $('cuts');
  box.textContent = '';
  for (const c of cuts) {
    const i = document.createElement('i');
    i.style.left = pct(c.start);
    i.style.width = pct(c.end - c.start);
    box.append(i);
  }

  const list = $('cutList');
  list.textContent = '';
  st.cuts.forEach((raw, idx) => {
    const c = resolveCut(m, raw, lossless());
    if (!c) return;
    const chip = document.createElement('span');
    chip.textContent = `${fmt(c.start)} → ${fmt(c.end)}`;
    const x = document.createElement('button');
    x.textContent = '✕';
    x.title = 'このカットをやめる';
    x.onclick = () => { st.cuts.splice(idx, 1); render(); };
    chip.append(x);
    list.append(chip);
  });

  const sel = resolvedSel();
  const selEl = $('sel');
  const one = st.sel.a ?? st.sel.b;
  if (sel) {
    selEl.hidden = false;
    selEl.style.left = pct(sel.start);
    selEl.style.width = pct(sel.end - sel.start);
    $('selInfo').textContent = `選択中 ${fmt(sel.start)} → ${fmt(sel.end)}（${fmt(sel.end - sel.start)}）`;
  } else if (one !== null && (st.sel.a === null || st.sel.b === null)) {
    selEl.hidden = false;
    selEl.style.left = pct(one);
    selEl.style.width = '0';
    $('selInfo').textContent = st.sel.a !== null ? '「ここまで」を押すと範囲が決まります' : '「ここから」を押すと範囲が決まります';
  } else {
    selEl.hidden = true;
    $('selInfo').textContent = one !== null ? '範囲が短すぎて切れません' : '';
  }
  $('btnCut').disabled = !sel || st.busy;
  $('btnUndo').disabled = !st.cuts.length || st.busy;

  const keeps = buildKeeps(m, st.cuts, lossless());
  const total = keeps.reduce((s, k) => s + k.end - k.start, 0);
  if (!st.busy) $('outInfo').textContent = `書き出し後の長さ ${fmt(total)}`;

  const every = (m.duration - m.start) / m.keyTimes.length;
  const everyText = every < 0.2 ? '全コマ' : `約${every < 10 ? every.toFixed(1) : Math.round(every)}秒おき`;
  let note;
  if (lossless()) {
    note = `画質はそのまま。カットの終わりは映像の区切り（この動画は${everyText}）に合わせます。`;
    if (m.audio && !st.mute && st.gain !== 1) note += '音量を変えているので、音だけ作り直します。';
  } else {
    note = 'コマ単位で正確に切れます。映像を作り直すので時間がかかり、画質はわずかに落ちます。';
  }
  $('modeNote').textContent = note;
  $('gainLabel').textContent = `${Math.round(st.gain * 100)}%`;
  $('gain').disabled = st.mute || !m.audio;
  $('mute').disabled = !m.audio;
}

function tick() {
  requestAnimationFrame(tick);
  const m = st.media;
  if (!m) return;
  let t = video.currentTime;
  if (!video.paused && !st.busy) {
    for (const c of resolvedCuts()) {
      if (t >= c.start - 0.01 && t < c.end - 0.03) {
        if (c.end >= m.duration - 0.05) video.pause();
        else { video.currentTime = c.end; t = c.end; }
        break;
      }
    }
  }
  $('head').style.left = pct(Math.min(t, m.duration));
  $('time').textContent = `${fmt(t)} / ${fmt(m.duration)}`;
  $('btnPlay').textContent = video.paused ? '再生' : '停止';
}
requestAnimationFrame(tick);

// タイムラインに並べるコマ（小さな絵）
let stripJob = 0;
async function buildStrip() {
  const job = ++stripJob;
  const m = st.media;
  const cv = $('strip');
  const dpr = window.devicePixelRatio || 1;
  const W = timeline.clientWidth, H = timeline.clientHeight;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d');
  g.clearRect(0, 0, cv.width, cv.height);
  const tw = Math.max(40, H * (m.width / m.height));
  const n = Math.max(1, Math.ceil(W / tw));
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = st.url;
  try {
    await new Promise((ok, ng) => { v.onloadeddata = ok; v.onerror = ng; });
    for (let i = 0; i < n; i++) {
      if (job !== stripJob) break;
      const t = Math.min(m.duration - 0.05, ((i + 0.5) / n) * m.duration);
      await new Promise((ok, ng) => { v.onseeked = ok; v.onerror = ng; v.currentTime = t; });
      if (job !== stripJob) break;
      g.drawImage(v, (i * W / n) * dpr, 0, (W / n) * dpr, H * dpr);
    }
  } catch { /* 絵が出せない形式でも、編集と書き出しはできる */ }
  v.removeAttribute('src'); v.load();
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
function seek(t) {
  video.currentTime = Math.min(st.media.duration, Math.max(0, t));
}
function togglePlay() {
  if (!st.media || st.busy) return;
  if (!video.paused) { video.pause(); return; }
  ensureAudio();
  const keeps = buildKeeps(st.media, st.cuts, lossless());
  const last = keeps.at(-1);
  if (!last) return;
  if (video.currentTime >= last.end - 0.05) seek(keeps[0].start);
  video.play();
}
function stepKey(dir) {
  const { keyTimes, duration } = st.media;
  const t = video.currentTime;
  video.pause();
  if (dir < 0) seek([...keyTimes].reverse().find((k) => k < t - 0.01) ?? keyTimes[0]);
  else seek(keyTimes.find((k) => k > t + 0.01) ?? duration);
}
function stepFrame(dir) {
  video.pause();
  seek(video.currentTime + dir / st.media.frameRate);
}

// ---------- 範囲を選ぶ・切る ----------
function afterSelect() {
  const sel = resolvedSel();
  if (sel && lossless() && sel.end < st.media.duration) {
    const rawEnd = Math.max(st.sel.a, st.sel.b);
    if (Math.abs(rawEnd - sel.end) > 0.02) {
      say(`カットの終わりを映像の区切り（${fmt(sel.end)}）に合わせました`);
    }
  }
  render();
}
function mark(which) {
  if (!st.media || st.busy) return;
  video.pause();
  say('');
  st.sel[which] = video.currentTime;
  afterSelect();
}
function cutSelection() {
  const sel = resolvedSel();
  if (!sel || st.busy) return;
  st.cuts.push({ start: st.sel.a, end: st.sel.b });
  st.sel = { a: null, b: null };
  video.pause();
  seek(sel.end >= st.media.duration ? sel.start : sel.end);
  say('');
  render();
}

{
  let drag = null;
  const at = (e) => {
    const r = timeline.getBoundingClientRect();
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * st.media.duration;
  };
  timeline.addEventListener('pointerdown', (e) => {
    if (!st.media || st.busy) return;
    timeline.setPointerCapture(e.pointerId);
    video.pause();
    drag = { x: e.clientX, t: at(e), moved: false };
    seek(drag.t);
  });
  timeline.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const t = at(e);
    if (!drag.moved && Math.abs(e.clientX - drag.x) < 5) return;
    drag.moved = true;
    st.sel = { a: drag.t, b: t };
    seek(t);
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
  if (!buildKeeps(m, st.cuts, lossless()).length) { say('残る部分がありません', true); return; }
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
    const res = await exportCut(m, st.cuts, {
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
addEventListener('dragover', (e) => { e.preventDefault(); $('drop').classList.add('over'); });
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
$('btnUndo').onclick = () => { st.cuts.pop(); render(); };
$('gain').oninput = (e) => { st.gain = e.target.value / 100; applyGain(); render(); };
$('btnGainReset').onclick = () => { st.gain = 1; $('gain').value = 100; applyGain(); render(); };
$('mute').onchange = (e) => { st.mute = e.target.checked; applyGain(); render(); };
for (const r of document.querySelectorAll('input[name=mode]')) {
  r.onchange = () => { st.mode = r.value; say(''); render(); };
}
$('btnExport').onclick = () => doExport().catch((e) => say(`書き出しに失敗しました: ${e.message}`, true));
$('btnCancel').onclick = () => st.abort?.abort();

addEventListener('keydown', (e) => {
  if (!st.media || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.matches('input[type=range], input[type=radio]') && e.key.startsWith('Arrow')) return;
  const map = {
    ' ': togglePlay, ArrowLeft: () => stepFrame(-1), ArrowRight: () => stepFrame(1),
    i: () => mark('a'), o: () => mark('b'), x: cutSelection,
  };
  const fn = map[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (!fn) return;
  if (e.key === ' ' && e.target.matches('button')) return; // ボタンのスペースはそのボタンに任せる
  e.preventDefault();
  fn();
});
addEventListener('resize', () => { if (st.media) { renderKeys(); buildStrip(); } });
