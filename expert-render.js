// エキスパートモードの「絵の組み立て」。プレビューと書き出しの両方がここを使うので、見た目が同じになる。

/** つなぎの種類。 */
export const TR = {
  dissolve: 'クロスディゾルブ',
  black: '黒フェード',
  white: '白フェード',
  wipeL: 'ワイプ（左から）',
  wipeR: 'ワイプ（右から）',
  wipeU: 'ワイプ（上から）',
  wipeD: 'ワイプ（下から）',
};
const isWipe = (ty) => ty.startsWith('wipe');
/** 前後のクリップを重ねるつなぎかどうか（黒・白フェードは重ねない）。 */
export const isOverlap = (ty) => ty === 'dissolve' || isWipe(ty);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** クリップ c の頭のつなぎの、実際の長さ。前後のクリップの半分までに収める。 */
export function trLen(prev, c, q) {
  if (!c.tr) return 0;
  return q(Math.min(c.tr.dur, c.dur / 2, prev ? prev.dur / 2 : Infinity));
}
export function endLen(c, q) {
  return c.trEnd ? q(Math.min(c.trEnd.dur, c.dur / 2)) : 0;
}

/** 映像トラックを list の順にすき間なく並べる。重ねるつなぎの分だけ、次のクリップが前に食い込む。 */
export function packV(list, q) {
  let end = 0, prev = null;
  for (const c of list) {
    const e = prev && c.tr && isOverlap(c.tr.type) ? trLen(prev, c, q) : 0;
    c.start = q(end - e);
    end = q(c.start + c.dur);
    prev = c;
  }
}

/**
 * 並べ終わった映像トラックから、クリップごとの「入り（head）」と「出（tail）」を作る。
 * head / tail: { type, t0, t1 }。tail の type 'under' は、次のクリップが上に重なるだけ（絵はそのまま、音だけ下げる）。
 */
export function buildV(list, q) {
  return list.map((c, i) => {
    const prev = list[i - 1], next = list[i + 1];
    const end = c.start + c.dur;
    let head = null, tail = null;
    const e = trLen(prev, c, q);
    if (e > 0) {
      const ty = c.tr.type;
      if (!prev) head = { type: ty === 'dissolve' ? 'black' : ty, t0: c.start, t1: c.start + e };
      else if (isOverlap(ty)) head = { type: ty, t0: c.start, t1: c.start + e };
      else head = { type: ty, t0: c.start, t1: c.start + e / 2 };
    }
    if (next) {
      const en = trLen(c, next, q);
      if (en > 0) {
        const ty = next.tr.type;
        tail = isOverlap(ty) ? { type: 'under', t0: next.start, t1: next.start + en } : { type: ty, t0: end - en / 2, t1: end };
      }
    } else {
      const en = endLen(c, q);
      if (en > 0) tail = { type: c.trEnd.type === 'dissolve' ? 'black' : c.trEnd.type, t0: end - en, t1: end };
    }
    return { c, head, tail };
  });
}

function wipeRect(type, p, W, H) {
  if (type === 'wipeL') return [0, 0, W * p, H];
  if (type === 'wipeR') return [W * (1 - p), 0, W * p, H];
  if (type === 'wipeU') return [0, 0, W, H * p];
  return [0, H * (1 - p), W, H * p];
}

const scratches = {};
function scratchFor(W, H, name = 'mix') {
  let sc = scratches[name];
  if (!sc || sc.width !== W || sc.height !== H) sc = scratches[name] = new OffscreenCanvas(W, H);
  return sc;
}

// ---------- 動き ----------
export const MOTION_KEYS = ['x', 'y', 'scale', 'rot', 'op'];
export const MOTION_DEF = { x: 0, y: 0, scale: 100, rot: 0, op: 100, cropL: 0, cropR: 0, cropT: 0, cropB: 0 };
/** クリップの頭から rel 秒の所での、位置・拡大・回転・不透明度（キーフレームがあればその間をなめらかにつなぐ）と切り抜き。 */
export function motionAt(c, rel) {
  const m = { ...MOTION_DEF, ...(c.xf ?? {}) };
  const kf = c.kf;
  if (kf?.length) {
    let a = kf[0], b = kf[kf.length - 1];
    if (rel <= a.t) b = a;
    else if (rel >= b.t) a = b;
    else for (let i = 0; i < kf.length - 1; i++) if (kf[i].t <= rel && rel <= kf[i + 1].t) { a = kf[i]; b = kf[i + 1]; break; }
    const p = b.t > a.t ? (rel - a.t) / (b.t - a.t) : 0;
    for (const k of MOTION_KEYS) m[k] = a[k] + (b[k] - a[k]) * p;
  }
  return m;
}
const isStill = (m) => Object.keys(MOTION_DEF).every((k) => m[k] === MOTION_DEF[k]);

// ---------- 色 ----------
/** ルック（色の雰囲気のひな形）。sat＝彩度、con＝コントラスト、fade＝黒の浮き、tint＝色かぶり。 */
export const LOOKS = {
  mono: { label: 'モノクロ', sat: -1 },
  sepia: { label: 'セピア', sat: -1, tint: [1.08, 0.95, 0.76] },
  film: { label: 'フィルム', sat: -0.18, con: -0.06, fade: 0.07, tint: [1.03, 1.0, 0.95] },
  vivid: { label: 'ビビッド', sat: 0.35, con: 0.12 },
  warm: { label: 'あたたかい', tint: [1.1, 1.0, 0.9] },
  cool: { label: 'つめたい', tint: [0.92, 1.0, 1.1] },
  drama: { label: 'ドラマ', sat: -0.25, con: 0.3 },
};
export const COLOR_KEYS = ['temp', 'exp', 'con', 'hi', 'sh', 'sat', 'vig'];
export const hasColor = (col) => !!col && (!!col.look || COLOR_KEYS.some((k) => col[k]));

const VERT = 'attribute vec2 p; varying vec2 v; void main(){ v = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }';
const FRAG = `precision mediump float;
varying vec2 v; uniform sampler2D u;
uniform float temp, expo, con, hi, sh, sat, vig, fade; uniform vec3 tint;
void main(){
  vec4 c = texture2D(u, v);
  if (c.a < 0.001) { gl_FragColor = vec4(0.0); return; }
  vec3 x = c.rgb / c.a;
  x *= pow(2.0, expo * 1.5);
  x *= vec3(1.0 + temp * 0.25, 1.0 + temp * 0.02, 1.0 - temp * 0.25);
  float l = clamp(dot(x, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  x += sh * 0.3 * (1.0 - l) * (1.0 - l) + hi * 0.3 * l * l;
  x = (x - 0.5) * (1.0 + con * 0.8) + 0.5;
  x = x * (1.0 - fade) + fade;
  float l2 = dot(x, vec3(0.2126, 0.7152, 0.0722));
  x = mix(vec3(l2), x, 1.0 + sat);
  x *= tint;
  x *= 1.0 - vig * smoothstep(0.45, 1.0, length(v - 0.5) * 1.414);
  gl_FragColor = vec4(clamp(x, 0.0, 1.0) * c.a, c.a);
}`;
let glCv = null, gl = null, U = null;
function initGL(W, H) {
  if (glCv === false) return false;
  if (!glCv) {
    const cv = new OffscreenCanvas(W, H);
    const g = cv.getContext('webgl', { premultipliedAlpha: true });
    if (!g) { glCv = false; return false; }
    const sh = (type, src) => { const s = g.createShader(type); g.shaderSource(s, src); g.compileShader(s); return s; };
    const prog = g.createProgram();
    g.attachShader(prog, sh(g.VERTEX_SHADER, VERT));
    g.attachShader(prog, sh(g.FRAGMENT_SHADER, FRAG));
    g.linkProgram(prog);
    if (!g.getProgramParameter(prog, g.LINK_STATUS)) { glCv = false; return false; }
    g.useProgram(prog);
    g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer());
    g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), g.STATIC_DRAW);
    const loc = g.getAttribLocation(prog, 'p');
    g.enableVertexAttribArray(loc);
    g.vertexAttribPointer(loc, 2, g.FLOAT, false, 0, 0);
    g.bindTexture(g.TEXTURE_2D, g.createTexture());
    for (const [k, val] of [[g.TEXTURE_MIN_FILTER, g.LINEAR], [g.TEXTURE_MAG_FILTER, g.LINEAR], [g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE], [g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE]]) g.texParameteri(g.TEXTURE_2D, k, val);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, true);
    g.pixelStorei(g.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    U = {};
    for (const k of ['temp', 'expo', 'con', 'hi', 'sh', 'sat', 'vig', 'fade', 'tint']) U[k] = g.getUniformLocation(prog, k);
    glCv = cv; gl = g;
  }
  if (glCv.width !== W || glCv.height !== H) { glCv.width = W; glCv.height = H; }
  gl.viewport(0, 0, W, H);
  return true;
}
/** src（W×H の canvas）に色の調整をかけた絵を返す。WebGL が使えなければ src のまま。 */
function grade(src, W, H, col) {
  if (!initGL(W, H)) return src;
  const look = LOOKS[col.look] ?? {};
  const n = (k) => (col[k] ?? 0) / 100;
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
  gl.uniform1f(U.temp, n('temp'));
  gl.uniform1f(U.expo, n('exp'));
  gl.uniform1f(U.con, n('con') + (look.con ?? 0));
  gl.uniform1f(U.hi, n('hi'));
  gl.uniform1f(U.sh, n('sh'));
  gl.uniform1f(U.sat, Math.max(-1, n('sat') + (look.sat ?? 0)));
  gl.uniform1f(U.vig, n('vig'));
  gl.uniform1f(U.fade, look.fade ?? 0);
  gl.uniform3fv(U.tint, look.tint ?? [1, 1, 1]);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  return glCv;
}

/**
 * 時刻 t の絵を g に描く。
 * act: buildV の結果のうち、t に掛かっているもの（始まりの早い順）。draw(x, ctx): そのクリップの今のコマを ctx に描く。
 */
export function compose(g, W, H, t, act, drawRaw, texts = []) {
  // クリップ1つ分の絵。色の調整があれば、いったん別の場所に描いてから調整をかけて写す
  // x.rect＝その絵が画面のどこに収まるか [x, y, 幅, 高さ]（切り抜きに使う）
  const draw = (x, ctx) => {
    let src = null;
    const m = x.c.xf || x.c.kf?.length ? motionAt(x.c, t - x.c.start) : null;
    if (hasColor(x.c.color)) {
      // 拡大するときは、その分だけ細かい下書きにしてから色をかける（そのままだと、引き伸ばしてぼやける）
      const k = m && !isStill(m) ? Math.max(1, Math.min(m.scale / 100, 4096 / Math.max(W, H))) : 1;
      const SW = Math.round(W * k), SH = Math.round(H * k);
      const sc = scratchFor(SW, SH, 'grade');
      const sg = sc.getContext('2d');
      sg.setTransform(1, 0, 0, 1, 0, 0);
      sg.clearRect(0, 0, SW, SH);
      sg.scale(SW / W, SH / H);
      drawRaw(x, sg);
      sg.setTransform(1, 0, 0, 1, 0, 0);
      src = grade(sc, SW, SH, x.c.color);
    }
    const put = () => { if (src) ctx.drawImage(src, 0, 0, W, H); else drawRaw(x, ctx); };
    if (!m || isStill(m)) { put(); return; }
    ctx.save();
    ctx.translate(W / 2 + (m.x / 100) * W, H / 2 + (m.y / 100) * H);
    ctx.rotate((m.rot * Math.PI) / 180);
    ctx.scale(m.scale / 100, m.scale / 100);
    ctx.translate(-W / 2, -H / 2);
    if ((m.cropL || m.cropR || m.cropT || m.cropB) && x.rect) {
      const [dx, dy, dw, dh] = x.rect;
      ctx.beginPath();
      ctx.rect(dx + (dw * m.cropL) / 100, dy + (dh * m.cropT) / 100,
        dw * Math.max(0, 1 - (m.cropL + m.cropR) / 100), dh * Math.max(0, 1 - (m.cropT + m.cropB) / 100));
      ctx.clip();
    }
    ctx.globalAlpha *= clamp01(m.op / 100);
    put();
    ctx.restore();
  };
  const cover = (type, a) => {
    g.globalAlpha = clamp01(a);
    g.fillStyle = type === 'white' ? '#fff' : '#000';
    g.fillRect(0, 0, W, H);
    g.globalAlpha = 1;
  };
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  for (const x of act) {
    const h = x.head && t < x.head.t1 ? x.head : null;
    const p = h ? clamp01((t - h.t0) / (h.t1 - h.t0)) : 1;
    if (h && h.type === 'dissolve') {
      // 黒い余白ごと重ねる（大きさの違う絵どうしでも、最後にぱっと切り替わらない）
      const sc = scratchFor(W, H);
      const sg = sc.getContext('2d');
      sg.fillStyle = '#000';
      sg.fillRect(0, 0, W, H);
      draw(x, sg);
      g.globalAlpha = p;
      g.drawImage(sc, 0, 0);
      g.globalAlpha = 1;
    } else if (h && isWipe(h.type)) {
      g.save();
      g.beginPath();
      g.rect(...wipeRect(h.type, p, W, H));
      g.clip();
      g.fillStyle = '#000';
      g.fillRect(0, 0, W, H);
      draw(x, g);
      g.restore();
    } else {
      draw(x, g);
      if (h) cover(h.type, 1 - p);
    }
    const tl = x.tail && x.tail.type !== 'under' && t >= x.tail.t0 ? x.tail : null;
    if (tl) {
      const pt = clamp01((t - tl.t0) / (tl.t1 - tl.t0));
      if (isWipe(tl.type)) { g.fillStyle = '#000'; g.fillRect(...wipeRect(tl.type, pt, W, H)); }
      else cover(tl.type, pt);
    }
  }
  drawTexts(g, W, H, texts);
}

// ---------- 文字 ----------
export const TEXT_FONT = '"Hiragino Sans", "Hiragino Kaku Gothic ProN", "Noto Sans JP", "Yu Gothic", sans-serif';
/** 文字クリップ（タイトル・字幕）を描く。大きさと位置は画面に対する割合なので、プレビューと書き出しで同じ見た目になる。 */
export function drawTexts(g, W, H, list) {
  for (const c of list) {
    const lines = String(c.text ?? '').split('\n');
    if (!lines.some((l) => l.trim())) continue;
    const size = ((c.size ?? 8) / 100) * H;
    g.font = `700 ${size}px ${TEXT_FONT}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const lh = size * 1.3;
    const cx = ((c.x ?? 50) / 100) * W, cy = ((c.y ?? 50) / 100) * H;
    const y0 = cy - (lh * (lines.length - 1)) / 2;
    if (c.box) {
      const w = Math.max(...lines.map((l) => g.measureText(l).width)) + size * 0.8;
      g.fillStyle = '#000000b0';
      g.fillRect(cx - w / 2, y0 - lh / 2 - size * 0.1, w, lh * lines.length + size * 0.2);
    }
    lines.forEach((l, i) => {
      const y = y0 + i * lh;
      if (c.outline) {
        g.lineJoin = 'round';
        g.lineWidth = size * 0.16;
        g.strokeStyle = '#000';
        g.strokeText(l, cx, y);
      }
      g.fillStyle = c.color ?? '#ffffff';
      g.fillText(l, cx, y);
    });
  }
}

/** 字幕ファイル（SRT）を読む。返すもの: [{ start, end, text }]（始まりの早い順） */
export function parseSrt(src) {
  const out = [];
  const time = (s) => { const m = s.trim().match(/^(\d+):(\d+):(\d+)[,.](\d{1,3})/); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, '0') / 1000 : NaN; };
  for (const block of src.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const start = time(a), end = time(b);
    const text = lines.slice(i + 1).join('\n').replace(/<[^>]+>|\{\\[^}]*\}/g, '').trim();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || !text) continue;
    out.push({ start, end, text });
  }
  return out.sort((p, r) => p.start - r.start);
}

/** 時刻 t での、そのクリップの音の大きさ（つなぎの間は上げ下げする）。 */
export function gainAt(x, t) {
  let g = 1;
  if (x.head && t < x.head.t1) g *= clamp01((t - x.head.t0) / (x.head.t1 - x.head.t0));
  if (x.tail && t > x.tail.t0) g *= 1 - clamp01((t - x.tail.t0) / (x.tail.t1 - x.tail.t0));
  return g;
}

// ---------- 音 ----------
/** クリップ自身の音量とフェード（時刻 t はタイムライン上の時間）。 */
export function clipGain(c, t) {
  let g = (c.vol ?? 100) / 100;
  const rel = t - c.start;
  if (c.fadeIn && rel < c.fadeIn) g *= clamp01(rel / c.fadeIn);
  if (c.fadeOut && rel > c.dur - c.fadeOut) g *= clamp01((c.dur - rel) / c.fadeOut);
  return g;
}
export const MASTER_DEF = { eq: { low: 0, mid: 0, high: 0 }, limiter: false };
const LIM = { threshold: -2, knee: 0, ratio: 20, attack: 0.002, release: 0.08 };
/**
 * 全体にかける音の仕上げ（EQ → リミッター）。プレビューと書き出しで同じものを使う。
 * 返すもの: { input, output, set(master) }
 */
export function masterChain(ctx, master) {
  const mk = (type, freq) => { const f = ctx.createBiquadFilter(); f.type = type; f.frequency.value = freq; return f; };
  const low = mk('lowshelf', 200), mid = mk('peaking', 1000), high = mk('highshelf', 5000);
  mid.Q.value = 0.9;
  const out = ctx.createGain();
  low.connect(mid).connect(high);
  let comp = null;
  if (master.limiter) {
    comp = ctx.createDynamicsCompressor();
    for (const [k, v] of Object.entries(LIM)) comp[k].value = v;
    // 抑えた分を自動で持ち上げる仕組みが入っているので、その分を戻して、小さい音の大きさを変えない
    out.gain.value = 10 ** ((0.6 * (LIM.threshold - LIM.threshold / LIM.ratio)) / 20);
    high.connect(comp).connect(out);
  } else high.connect(out);
  const set = (m) => { low.gain.value = m.eq.low; mid.gain.value = m.eq.mid; high.gain.value = m.eq.high; };
  set(master);
  return { input: low, output: out, set, limiter: !!master.limiter };
}
