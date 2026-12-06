// キリツメの入れ物。シンプル（simple.html）とエキスパート（expert.html）を枠で開いたままにして、
// 切り替えは表示を入れ替えるだけにする（読み込み直さないので、素材と編集の途中経過が残る）。
// 切り替え先がまだ空なら、元のモードの動画を渡す（ファイルはコピーせずにそのまま渡す）。
(() => {
  const PAGES = { simple: 'simple.html', expert: 'expert.html' };
  const frames = {};
  let cur = null;

  const api = (m) => {
    try { return frames[m]?.el.contentWindow.kiritsume || null; } catch { return null; }
  };
  function frame(m) {
    if (!frames[m]) {
      const el = document.createElement('iframe');
      el.src = PAGES[m];
      el.className = 'off';
      el.title = m === 'expert' ? 'エキスパート' : 'シンプル';
      const ready = new Promise((ok) => el.addEventListener('load', ok, { once: true }));
      document.body.appendChild(el);
      frames[m] = { el, ready };
    }
    return frames[m];
  }

  async function switchTo(m, { handoff = true } = {}) {
    if (!PAGES[m]) return;
    if (m === cur) { await frames[m].ready; return; }
    const from = cur, to = frame(m);
    cur = m;
    api(from)?.pause();
    for (const [k, f] of Object.entries(frames)) f.el.classList.toggle('off', k !== m);
    history.replaceState(null, '', m === 'expert' ? '#expert' : location.pathname);
    await to.ready;
    if (cur !== m) return;
    document.title = to.el.contentDocument?.title || 'キリツメ';
    to.el.contentWindow.focus();
    const src = api(from), dst = api(m);
    const files = src ? src.files() : [];
    if (handoff && dst && files.length && dst.isEmpty()) dst.load(files);
  }
  /** 開いたプロジェクトが別のモードのものだったとき：そのモードに切り替えて、そちらで開く */
  async function openProject(m, file) {
    await switchTo(m, { handoff: false });
    api(m)?.openProject(file);
  }

  window.kiritsume = { switchTo, openProject };
  switchTo(location.hash === '#expert' ? 'expert' : 'simple');
  addEventListener('hashchange', () => switchTo(location.hash === '#expert' ? 'expert' : 'simple'));
})();
