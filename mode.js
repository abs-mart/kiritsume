// シンプル（simple.html）とエキスパート（expert.html）は、入れ物の index.html の中に枠で開く。
// 切り替えても素材と編集の途中経過が消えないように、切り替えは入れ物に頼む（shell.js）。
(() => {
  const mode = /expert\.html$/.test(location.pathname) ? 'expert' : 'simple';
  let shell = null;
  try { if (window.parent !== window) shell = window.parent.kiritsume || null; } catch {}
  // 単独で開かれたら入れ物に入れ直す（?solo は試験用。枠に入れずにそのまま開く）
  if (window.parent === window && !new URLSearchParams(location.search).has('solo')) {
    location.replace('index.html' + (mode === 'expert' ? '#expert' : ''));
    return;
  }
  if (!shell) return;
  document.addEventListener('click', (e) => {
    const a = e.target.closest('.modeSwitch a[data-mode]');
    if (!a) return;
    e.preventDefault();
    shell.switchTo(a.dataset.mode);
  });
})();
