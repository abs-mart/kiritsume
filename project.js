// プロジェクトの保存と読み込み（シンプル・エキスパート共通）。
// .kiritsume.xml＝編集内容だけの XML。素材は名前と大きさだけを書き、開くときに選び直してもらう。
// .kiritsume＝その XML（project.xml）と素材（media/）を1つにまとめたもの。中身は無圧縮の zip（4GB を超えたら zip64）。
//   保存は書き込み先へ少しずつ流し込み、開くときは素材をコピーせずにファイルの一部として直接読む。
// 画面（app.js・expert.js）は data（編集内容の素のオブジェクト）と media（素材の一覧）を渡すだけにする。
export const FORMAT = 1;
export const XML_EXT = '.kiritsume.xml';
export const PKG_EXT = '.kiritsume';

export const isProjectFile = (f) => /\.(xml|kiritsume)$/i.test(f.name);
/** 別の枠から来たファイルはこの枠の File として扱われないので包み直す（中身はコピーしない） */
export const own = (f) => new File([f], f.name, { type: f.type, lastModified: f.lastModified });

// ---------- XML ----------
// 値の書き方：数＝t="n"、真偽＝t="b"、null＝t="null"、配列＝t="list"（中は <item>）、
// 中身のないオブジェクト＝t="o"。印のないものは、子の要素があればオブジェクト、なければ文字。
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const esc = (s) => String(s)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const attrs = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');

function valueXml(key, v, pad) {
  if (v === undefined || typeof v === 'function') return '';
  const ok = NAME.test(key) && !/^xml/i.test(key);
  const tag = ok ? key : '_';
  const head = (t) => `${pad}<${tag}${ok ? '' : attrs({ key })}${t ? attrs({ t }) : ''}`;
  if (v === null) return `${head('null')}/>\n`;
  if (typeof v === 'number') return `${head('n')}>${esc(v)}</${tag}>\n`;
  if (typeof v === 'boolean') return `${head('b')}>${v}</${tag}>\n`;
  if (typeof v === 'string') return `${head('')}>${esc(v)}</${tag}>\n`;
  if (Array.isArray(v)) {
    if (!v.length) return `${head('list')}/>\n`;
    return `${head('list')}>\n${v.map((x) => valueXml('item', x, pad + '  ')).join('')}${pad}</${tag}>\n`;
  }
  const keys = Object.keys(v).filter((k) => v[k] !== undefined && typeof v[k] !== 'function');
  if (!keys.length) return `${head('o')}/>\n`;
  return `${head('')}>\n${keys.map((k) => valueXml(k, v[k], pad + '  ')).join('')}${pad}</${tag}>\n`;
}
function valueOf(el) {
  const t = el.getAttribute('t');
  const kids = [...el.children];
  if (t === 'null') return null;
  if (t === 'n') return Number(el.textContent);
  if (t === 'b') return el.textContent === 'true';
  if (t === 'list') return kids.map(valueOf);
  if (t === 'o' || kids.length) {
    const o = {};
    for (const k of kids) o[k.tagName === '_' ? k.getAttribute('key') : k.tagName] = valueOf(k);
    return o;
  }
  return el.textContent;
}

/**
 * プロジェクトの XML を作る。
 * media: [{ id, file, kind, duration }]　data: 画面ごとの編集内容（JSON にできる値）
 */
export function projectXml(mode, media, data) {
  const files = media.map((m) => `    <file${attrs({
    id: m.id, kind: m.kind, name: m.file.name, size: m.file.size, type: m.file.type || undefined,
    modified: m.file.lastModified, duration: Number.isFinite(m.duration) ? m.duration : undefined, src: m.src,
  })}/>\n`).join('');
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + `<kiritsume${attrs({ format: FORMAT, mode, saved: new Date().toISOString() })}>\n`
    + `  <media>\n${files}  </media>\n`
    + valueXml('project', data, '  ')
    + '</kiritsume>\n';
}

export class ProjectError extends Error {}

/** XML の文字から、mode・素材の一覧・編集内容を取り出す。 */
export function parseProjectXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const root = doc.documentElement;
  if (doc.querySelector('parsererror') || root.tagName !== 'kiritsume') throw new ProjectError('キリツメのプロジェクトファイルではありません');
  const format = Number(root.getAttribute('format'));
  if (!(format >= 1)) throw new ProjectError('プロジェクトファイルの形式が分かりません');
  if (format > FORMAT) throw new ProjectError('新しいキリツメで保存されたファイルです。ページを読み込み直してから開いてください');
  const mode = root.getAttribute('mode');
  if (mode !== 'simple' && mode !== 'expert') throw new ProjectError('プロジェクトファイルのモードが分かりません');
  const media = [...root.querySelectorAll(':scope > media > file')].map((f) => {
    const n = (k) => (f.hasAttribute(k) ? Number(f.getAttribute(k)) : undefined);
    return {
      id: f.getAttribute('id'), kind: f.getAttribute('kind'), name: f.getAttribute('name') ?? '',
      size: n('size'), type: f.getAttribute('type') ?? '', modified: n('modified'), duration: n('duration'),
      src: f.getAttribute('src') ?? undefined, file: null,
    };
  });
  const p = root.querySelector(':scope > project');
  return { mode, format, media, data: p ? valueOf(p) : {} };
}

/** プロジェクトファイルを読む。まとめファイルなら素材のファイルも付ける（XML だけのときは付いていない）。 */
export async function readProject(file) {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 3 && head[3] === 4;
  let p;
  if (isZip) {
    const entries = await readZip(file);
    const x = entries.get('project.xml');
    if (!x) throw new ProjectError('キリツメのプロジェクトファイルではありません');
    p = parseProjectXml(await file.slice(x.offset, x.offset + x.size).text());
    for (const m of p.media) {
      const e = m.src && entries.get(m.src);
      if (e) m.file = new File([file.slice(e.offset, e.offset + e.size)], m.name, { type: m.type, lastModified: m.modified });
    }
    p.packaged = true;
  } else {
    p = parseProjectXml(await file.text());
  }
  p.name = file.name.replace(/\.kiritsume\.xml$|\.xml$|\.kiritsume$/i, '');
  return p;
}

// ---------- zip（無圧縮） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crcUpdate(crc, buf) {
  let c = ~crc;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
const MAX32 = 0xFFFFFFFF;
const utf8 = (s) => new TextEncoder().encode(s);
function dosTime(d = new Date()) {
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}
/** ローカルヘッダー。z64 なら大きさは zip64 の追加欄に書く。 */
function localHeader(e, when) {
  const name = utf8(e.name), z64 = e.size >= MAX32 || e.offset >= MAX32;
  const b = new DataView(new ArrayBuffer(30 + name.length + (z64 ? 20 : 0)));
  b.setUint32(0, 0x04034b50, true);
  b.setUint16(4, z64 ? 45 : 20, true);
  b.setUint16(6, 0x0800, true); // 名前は UTF-8
  b.setUint16(8, 0, true);      // 無圧縮
  b.setUint16(10, when.time, true); b.setUint16(12, when.date, true);
  b.setUint32(14, e.crc ?? 0, true);
  b.setUint32(18, z64 ? MAX32 : e.size, true); b.setUint32(22, z64 ? MAX32 : e.size, true);
  b.setUint16(26, name.length, true); b.setUint16(28, z64 ? 20 : 0, true);
  new Uint8Array(b.buffer).set(name, 30);
  if (z64) {
    const o = 30 + name.length;
    b.setUint16(o, 1, true); b.setUint16(o + 2, 16, true);
    b.setBigUint64(o + 4, BigInt(e.size), true); b.setBigUint64(o + 12, BigInt(e.size), true);
  }
  return new Uint8Array(b.buffer);
}
/** 中央ディレクトリと終わりの記録。 */
function zipTail(entries, cdOffset, when) {
  const parts = [];
  for (const e of entries) {
    const name = utf8(e.name);
    const big = e.size >= MAX32, far = e.offset >= MAX32;
    const extra = (big ? 16 : 0) + (far ? 8 : 0);
    const b = new DataView(new ArrayBuffer(46 + name.length + (extra ? 4 + extra : 0)));
    b.setUint32(0, 0x02014b50, true);
    b.setUint16(4, 45, true); b.setUint16(6, big || far ? 45 : 20, true);
    b.setUint16(8, 0x0800, true); b.setUint16(10, 0, true);
    b.setUint16(12, when.time, true); b.setUint16(14, when.date, true);
    b.setUint32(16, e.crc, true);
    b.setUint32(20, big ? MAX32 : e.size, true); b.setUint32(24, big ? MAX32 : e.size, true);
    b.setUint16(28, name.length, true); b.setUint16(30, extra ? 4 + extra : 0, true);
    b.setUint32(42, far ? MAX32 : e.offset, true);
    new Uint8Array(b.buffer).set(name, 46);
    if (extra) {
      let o = 46 + name.length;
      b.setUint16(o, 1, true); b.setUint16(o + 2, extra, true); o += 4;
      if (big) { b.setBigUint64(o, BigInt(e.size), true); b.setBigUint64(o + 8, BigInt(e.size), true); o += 16; }
      if (far) b.setBigUint64(o, BigInt(e.offset), true);
    }
    parts.push(new Uint8Array(b.buffer));
  }
  const cdSize = parts.reduce((s, p) => s + p.length, 0);
  const z64 = entries.length >= 0xFFFF || cdOffset >= MAX32 || cdSize >= MAX32 || entries.some((e) => e.size >= MAX32 || e.offset >= MAX32);
  if (z64) {
    const r = new DataView(new ArrayBuffer(56 + 20));
    r.setUint32(0, 0x06064b50, true); r.setBigUint64(4, 44n, true);
    r.setUint16(12, 45, true); r.setUint16(14, 45, true);
    r.setBigUint64(24, BigInt(entries.length), true); r.setBigUint64(32, BigInt(entries.length), true);
    r.setBigUint64(40, BigInt(cdSize), true); r.setBigUint64(48, BigInt(cdOffset), true);
    r.setUint32(56, 0x07064b50, true); r.setBigUint64(64, BigInt(cdOffset + cdSize), true); r.setUint32(72, 1, true);
    parts.push(new Uint8Array(r.buffer));
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Math.min(entries.length, 0xFFFF), true); end.setUint16(10, Math.min(entries.length, 0xFFFF), true);
  end.setUint32(12, Math.min(cdSize, MAX32), true); end.setUint32(16, z64 ? MAX32 : cdOffset, true);
  parts.push(new Uint8Array(end.buffer));
  return parts;
}

/** zip の中身の一覧（名前 → データの位置と大きさ）。無圧縮のものだけ扱う。 */
export async function readZip(file) {
  const bad = () => new ProjectError('ファイルが壊れているか、キリツメのまとめファイルではありません');
  const tailLen = Math.min(file.size, 65536 + 22);
  const tailAt = file.size - tailLen;
  const tail = new DataView(await file.slice(tailAt).arrayBuffer());
  let at = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { at = i; break; }
  if (at < 0) throw bad();
  let count = tail.getUint16(at + 10, true), cdSize = tail.getUint32(at + 12, true), cdOff = tail.getUint32(at + 16, true);
  if (count === 0xFFFF || cdSize === MAX32 || cdOff === MAX32) {
    if (at < 20 || tail.getUint32(at - 20, true) !== 0x07064b50) throw bad();
    const z = Number(tail.getBigUint64(at - 12, true));
    const r = new DataView(await file.slice(z, z + 56).arrayBuffer());
    if (r.getUint32(0, true) !== 0x06064b50) throw bad();
    count = Number(r.getBigUint64(32, true)); cdSize = Number(r.getBigUint64(40, true)); cdOff = Number(r.getBigUint64(48, true));
  }
  const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const out = new Map();
  let o = 0;
  for (let n = 0; n < count; n++) {
    if (cd.getUint32(o, true) !== 0x02014b50) throw bad();
    const method = cd.getUint16(o + 10, true);
    let size = cd.getUint32(o + 24, true), local = cd.getUint32(o + 42, true);
    const csize = cd.getUint32(o + 20, true);
    const nl = cd.getUint16(o + 28, true), el = cd.getUint16(o + 30, true), cl = cd.getUint16(o + 32, true);
    const name = new TextDecoder().decode(new Uint8Array(cd.buffer, o + 46, nl));
    let x = o + 46 + nl;
    while (x < o + 46 + nl + el) {
      const id = cd.getUint16(x, true), len = cd.getUint16(x + 2, true);
      if (id === 1) {
        let y = x + 4;
        if (size === MAX32) { size = Number(cd.getBigUint64(y, true)); y += 8; }
        if (csize === MAX32) y += 8;
        if (local === MAX32) local = Number(cd.getBigUint64(y, true));
      }
      x += 4 + len;
    }
    const lh = new DataView(await file.slice(local, local + 30).arrayBuffer());
    if (lh.getUint32(0, true) !== 0x04034b50) throw bad();
    const offset = local + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    if (method === 0 && offset + size <= file.size) out.set(name, { offset, size });
    o += 46 + nl + el + cl;
  }
  return out;
}

// ---------- 保存 ----------
const dateTag = () => {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}`;
};
export const baseName = (name) => (name ? name.replace(/\.[^.]+$/, '') : `キリツメ_${dateTag()}`);

/** 保存先を選んで書く。picker が無いブラウザはダウンロードにする。やめたら false。 */
export async function saveBlob(blob, suggestedName, types) {
  if (window.showSaveFilePicker) {
    let handle;
    try {
      handle = await window.showSaveFilePicker({ suggestedName, types });
    } catch (e) {
      if (e.name === 'AbortError') return false;
      throw e;
    }
    const w = await handle.createWritable();
    try {
      await w.write(blob);
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw e;
    }
    return handle.name;
  }
  const a = document.createElement('a');
  a.download = suggestedName;
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return suggestedName;
}

export async function saveXml(mode, media, data, name) {
  const xml = projectXml(mode, media, data);
  return saveBlob(new Blob([xml], { type: 'application/xml' }), baseName(name) + XML_EXT,
    [{ description: 'キリツメのプロジェクト', accept: { 'application/xml': ['.xml'] } }]);
}

/**
 * 素材もまとめて1つのファイル（.kiritsume）に保存する。
 * onProgress(0〜1)。保存先を選べるブラウザは書き込み先へ直接流し込む（動画を読むのは1回だけ・メモリに溜めない）。
 */
export async function savePackage(mode, media, data, name, onProgress = () => {}) {
  const used = new Set();
  const items = media.map((m, i) => {
    let src = `media/${i + 1}-${m.file.name.replace(/[\\/:*?"<>|]/g, '_')}`;
    while (used.has(src)) src = src.replace(/(\.[^.]*)?$/, '_$1');
    used.add(src);
    return { ...m, src };
  });
  const xml = utf8(projectXml(mode, items, data));
  const entries = [{ name: 'project.xml', blob: new Blob([xml]), size: xml.length, crc: crcUpdate(0, xml) },
    ...items.map((m) => ({ name: m.src, blob: m.file, size: m.file.size }))];
  const total = entries.reduce((s, e) => s + e.size, 0) || 1;
  const when = dosTime();
  const suggestedName = baseName(name) + PKG_EXT;
  const CHUNK = 8 << 20;
  let done = 0;

  if (window.showSaveFilePicker) {
    let handle;
    try {
      handle = await window.showSaveFilePicker({ suggestedName, types: [{ description: 'キリツメのプロジェクト（素材入り）', accept: { 'application/zip': [PKG_EXT] } }] });
    } catch (e) {
      if (e.name === 'AbortError') return false;
      throw e;
    }
    const w = await handle.createWritable();
    try {
      let pos = 0;
      for (const e of entries) {
        e.offset = pos;
        const head = localHeader(e, when);
        await w.write({ type: 'write', position: pos, data: head }); // CRC は後で書き直す
        pos += head.length;
        let crc = 0;
        for (let at = 0; at < e.size; at += CHUNK) {
          const buf = new Uint8Array(await e.blob.slice(at, Math.min(e.size, at + CHUNK)).arrayBuffer());
          crc = crcUpdate(crc, buf);
          await w.write({ type: 'write', position: pos, data: buf });
          pos += buf.length;
          done += buf.length;
          onProgress(done / total);
        }
        e.crc = crc;
        await w.write({ type: 'write', position: e.offset, data: localHeader(e, when) });
      }
      for (const part of zipTail(entries, pos, when)) { await w.write({ type: 'write', position: pos, data: part }); pos += part.length; }
      await w.truncate(pos);
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      throw e;
    }
    return handle.name;
  }

  // 保存先を選べないブラウザ：先に CRC を数えてから、ファイルを参照したままの Blob をダウンロードする
  for (const e of entries.slice(1)) {
    let crc = 0;
    for (let at = 0; at < e.size; at += CHUNK) {
      const buf = new Uint8Array(await e.blob.slice(at, Math.min(e.size, at + CHUNK)).arrayBuffer());
      crc = crcUpdate(crc, buf);
      done += buf.length;
      onProgress(done / total);
    }
    e.crc = crc;
  }
  const parts = [];
  let pos = 0;
  for (const e of entries) {
    e.offset = pos;
    const head = localHeader(e, when);
    parts.push(head, e.blob);
    pos += head.length + e.size;
  }
  parts.push(...zipTail(entries, pos, when));
  return saveBlob(new Blob(parts, { type: 'application/zip' }), suggestedName);
}

/** 保存のしかたを選んでもらう。'xml'・'pkg'・やめたら null。 */
export function askSaveKind(media) {
  const total = media.reduce((s, m) => s + (m.file?.size ?? 0), 0);
  return new Promise((done) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'projDlg';
    dlg.innerHTML = `
      <h2>プロジェクトを保存</h2>
      <div class="kinds">
        <button type="button" class="kind xml"><b>プロジェクトだけ（.kiritsume.xml）</b><span>編集内容だけの小さなファイル。開くときに素材を選び直します</span></button>
        <button type="button" class="kind pkg"><b>素材もまとめる（.kiritsume）</b><span>素材を含めた1つのファイル（約 ${esc(sizeText(total + 4096))}）。別のパソコンでもそのまま開けます</span></button>
      </div>
      <div class="row"><span class="spacer"></span><button type="button" class="cancel ghost">やめる</button></div>`;
    document.body.append(dlg);
    const finish = (v) => { dlg.close(); dlg.remove(); done(v); };
    dlg.querySelector('.xml').onclick = () => finish('xml');
    dlg.querySelector('.pkg').onclick = () => finish('pkg');
    dlg.querySelector('.cancel').onclick = () => finish(null);
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
    dlg.showModal();
  });
}

// ---------- 素材を選び直す ----------
const bytes = (n) => (n == null ? '' : `${n.toLocaleString()}バイト`);
const sizeText = (n) => (n == null ? '' : n >= 1e9 ? `${(n / 1e9).toFixed(2)}GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1e3))}KB`);

/**
 * XML だけで開いたとき、素材のファイルを選んでもらう。名前と大きさで照合する。
 * 返り値：素材の一覧（file が付く。外した素材は file が null のまま）。やめたら null。
 */
export function relink(p, { replacing } = {}) {
  const media = p.media.map((m) => ({ ...m }));
  if (!media.length || (!replacing && media.every((m) => m.file))) return Promise.resolve(media);
  return new Promise((done) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'projDlg';
    dlg.innerHTML = `
      <h2>${media.every((m) => m.file) ? `「${esc(p.name)}」を開く` : '素材のファイルを選んでください'}</h2>
      <p class="note">${media.every((m) => m.file) ? '素材はファイルの中に入っています。' : `「${esc(p.name)}」で使っている素材です。ファイル名と大きさで照合します。まとめて選ぶか、ここにドロップしてください。`}</p>
      <ul class="projList"></ul>
      <p class="projMsg note"></p>
      ${replacing ? '<p class="note warn">開くと、今の編集は置き換わります。</p>' : ''}
      <div class="row">
        <button type="button" class="pick${media.every((m) => m.file) ? '' : ' primary'}" ${media.every((m) => m.file) ? 'hidden' : ''}>素材を選ぶ</button>
        <span class="spacer"></span>
        <button type="button" class="cancel ghost">やめる</button>
        <button type="button" class="skip">見つからない素材を外して開く</button>
        <button type="button" class="ok primary">開く</button>
      </div>
      <input type="file" multiple hidden>`;
    document.body.append(dlg);
    const $q = (s) => dlg.querySelector(s);
    const input = $q('input');
    const show = () => {
      const list = $q('.projList');
      list.textContent = '';
      for (const m of media) {
        const li = document.createElement('li');
        li.className = m.file ? (m.diff ? 'diff' : 'found') : 'missing';
        const mark = document.createElement('span');
        mark.className = 'mark';
        mark.textContent = m.file ? (m.diff ? '△' : '✓') : '…';
        const name = document.createElement('span');
        name.className = 'nm';
        name.textContent = m.name;
        const info = document.createElement('span');
        info.className = 'sz';
        const [now, then] = sizeText(m.file?.size) === sizeText(m.size) ? [m.file?.size, m.size].map(bytes) : [sizeText(m.file?.size), sizeText(m.size)];
        info.textContent = m.file ? (m.diff ? `大きさが違います（${now}／保存時 ${then}）` : sizeText(m.size)) : `未選択　${sizeText(m.size)}`;
        li.append(mark, name, info);
        list.append(li);
      }
      const left = media.filter((m) => !m.file).length;
      $q('.ok').disabled = left > 0;
      $q('.skip').hidden = left === 0 || left === media.length;
    };
    const take = (files) => {
      const extra = [];
      for (const f of files) {
        const same = media.find((m) => !m.file && m.name === f.name && m.size === f.size)
          ?? media.find((m) => m.diff && m.name === f.name && m.size === f.size);
        if (same) { same.file = f; same.diff = false; continue; }
        const byName = media.find((m) => !m.file && m.name === f.name);
        if (byName) { byName.file = f; byName.diff = true; continue; }
        extra.push(f.name);
      }
      $q('.projMsg').textContent = extra.length ? `このプロジェクトでは使っていないファイル：${extra.join('、')}` : '';
      show();
    };
    const finish = (v) => { dlg.close(); dlg.remove(); done(v); };
    $q('.pick').onclick = () => input.click();
    input.onchange = () => { take([...input.files]); input.value = ''; };
    $q('.cancel').onclick = () => finish(null);
    $q('.skip').onclick = () => finish(media);
    $q('.ok').onclick = () => finish(media);
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
    dlg.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); });
    dlg.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); take([...e.dataTransfer.files]); });
    show();
    dlg.showModal();
  });
}
