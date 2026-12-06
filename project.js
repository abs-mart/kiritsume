// プロジェクトの保存と読み込み（シンプル・エキスパート共通）。
// .kiritsume.xml＝編集内容だけの XML。素材は名前と大きさだけを書き、開くときに選び直してもらう。
// 画面（app.js・expert.js）は data（編集内容の素のオブジェクト）と media（素材の一覧）を渡すだけにする。
export const FORMAT = 1;
export const XML_EXT = '.kiritsume.xml';

export const isProjectFile = (f) => /\.xml$/i.test(f.name);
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

/** プロジェクトファイルを読む（素材のファイルはまだ付いていない）。 */
export async function readProject(file) {
  const p = parseProjectXml(await file.text());
  p.name = file.name.replace(/\.kiritsume\.xml$|\.xml$/i, '');
  return p;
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

// ---------- 素材を選び直す ----------
const bytes = (n) => (n == null ? '' : `${n.toLocaleString()}バイト`);
const sizeText = (n) => (n == null ? '' : n >= 1e9 ? `${(n / 1e9).toFixed(2)}GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1e3))}KB`);

/**
 * XML だけで開いたとき、素材のファイルを選んでもらう。名前と大きさで照合する。
 * 返り値：素材の一覧（file が付く。外した素材は file が null のまま）。やめたら null。
 */
export function relink(p, { replacing } = {}) {
  const media = p.media.map((m) => ({ ...m }));
  if (!media.length) return Promise.resolve(media);
  return new Promise((done) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'projDlg';
    dlg.innerHTML = `
      <h2>素材のファイルを選んでください</h2>
      <p class="note">「${esc(p.name)}」で使っている素材です。ファイル名と大きさで照合します。まとめて選ぶか、ここにドロップしてください。</p>
      <ul class="projList"></ul>
      <p class="projMsg note"></p>
      ${replacing ? '<p class="note warn">開くと、今の編集は置き換わります。</p>' : ''}
      <div class="row">
        <button type="button" class="pick primary">素材を選ぶ</button>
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
