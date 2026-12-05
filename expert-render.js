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

let scratch = null;
function scratchFor(W, H) {
  if (!scratch || scratch.width !== W || scratch.height !== H) scratch = new OffscreenCanvas(W, H);
  return scratch;
}

/**
 * 時刻 t の絵を g に描く。
 * act: buildV の結果のうち、t に掛かっているもの（始まりの早い順）。draw(x, ctx): そのクリップの今のコマを ctx に描く。
 */
export function compose(g, W, H, t, act, draw) {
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
}

/** 時刻 t での、そのクリップの音の大きさ（つなぎの間は上げ下げする）。 */
export function gainAt(x, t) {
  let g = 1;
  if (x.head && t < x.head.t1) g *= clamp01((t - x.head.t0) / (x.head.t1 - x.head.t0));
  if (x.tail && t > x.tail.t0) g *= 1 - clamp01((t - x.tail.t0) / (x.tail.t1 - x.tail.t0));
  return g;
}
/** 音の大きさが折れ曲がる時刻。 */
export const gainPoints = (x) => [x.head?.t0, x.head?.t1, x.tail?.t0, x.tail?.t1].filter((v) => v !== undefined);
