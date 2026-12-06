// ギャルモード：見た目（gal.css）と言葉を切り替える。シンプル・エキスパートの両方で使う。
// 選んだモードは localStorage に残す。動画の処理（app.js・expert.js・engine.js）には触らない。
(() => {
  const KEY = 'kiritsume.gal';
  const root = document.documentElement;
  let on = false;
  try { on = localStorage.getItem(KEY) === '1'; } catch {}
  // 画面が出る前に色を決めて、一瞬ふつうの色が見えないようにする
  root.classList.toggle('gal', on);

  // 言葉（ボタン・見出しなどの文字が「左」と同じときだけ「右」に替える）
  const WORDS = new Map([
    ['再生', '再生しよ▶'], ['停止', 'とめる⏸'],
    ['⇤ 最初', '⇤ さいしょ'], ['最後 ⇥', 'さいご ⇥'],
    ['✂ ここでカット', 'ここでカットしちゃお✂'],
    ['選んだ部分を削除', 'これいらな〜い🗑'], ['削除', 'これいらな〜い🗑'],
    ['ひとつ戻す', 'やっぱ戻す〜'], ['↩ 取り消し', '↩ やっぱ戻す'], ['↪ やり直し', '↪ やっぱやる'],
    ['100% に戻す', '100%に戻しとこ'], ['音を消す', '音ナシで🤫'],
    ['無劣化', '画質そのまま'], ['mp4 に作り直す', 'mp4で作り直す'],
    ['書き出す', '完成させちゃお✨'], ['中止', 'やっぱやめる'],
    ['別の動画を開く', 'ほかの動画にする'], ['ファイルを選ぶ', 'ファイルえらぶ'],
    ['動画をここにドロップ', '動画ここにポイってして〜💖'],
    ['動画・画像・音をここにドロップ', '動画も画像も音もポイってして〜💖'],
    ['音', '音のかんじ🎧'], ['書き出し', '書き出し💅'], ['書き出し（mp4）', '書き出し（mp4）💅'],
    ['素材', '素材たち'], ['＋ 追加', '＋ 足す'], ['⚑ マーカー', '⚑ しるし'], ['Ｔ 文字', 'Ｔ 文字いれる'],
    ['色を元に戻す', '色もとどおり'], ['動きを元に戻す', '動きもとどおり'], ['音を元に戻す', '音もとどおり'],
    ['並んだ部分はドラッグ（または ◀ ▶）で入れ替えできます。', 'ドラッグ（か ◀ ▶）で順番かえれるよ〜🫶'],
    ['いらない部分をクリックして「削除」', 'いらないとこクリックして「これいらな〜い」してね'],
    ['切りたい位置をクリックして「ここでカット」', '切りたいとこクリックして「ここでカットしちゃお」してね'],
  ]);
  const PREFIX = [['選択中：', 'えらんでるの：']];
  const HEAD_ONLY = new Set(['音', '書き出し', '素材']); // 見出しのときだけ替える（同じ字のタブは替えない）
  const PLACES = 'button, label, h1, h2, h3, .big, #selInfo, #clipNote';
  const orig = new WeakMap(); // 替えた文字のノード → 元の文字

  const galText = (t) => {
    const s = t.trim();
    if (!s) return null;
    const w = WORDS.get(s);
    if (w) return t.replace(s, w);
    for (const [a, b] of PREFIX) if (s.startsWith(a)) return t.replace(a, b);
    return null;
  };
  // エキスパートのプレビュー下の列は幅に余裕がないので、言葉を替えない（替えると2段になり下の列にかぶる）
  const KEEP = '#galToggle, body.expert .transport';
  const inPlace = (n) => n.parentElement && n.parentElement.closest(PLACES) && !n.parentElement.closest(KEEP);
  const swap = (n) => {
    if (n.nodeType !== 3 || !inPlace(n)) return;
    if (HEAD_ONLY.has(n.data.trim()) && !n.parentElement.closest('h2')) return;
    const g = galText(n.data);
    if (g === null || g === n.data) return;
    orig.set(n, n.data);
    n.data = g;
  };
  const walk = (el, fn) => {
    const it = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = it.nextNode(); n; n = it.nextNode()) fn(n);
  };
  const restore = (n) => {
    if (!orig.has(n)) return;
    const o = orig.get(n);
    if (galText(o) === n.data) n.data = o; // 画面側が書き替えた後なら、そのままにする
    orig.delete(n);
  };

  // 画面側（app.js・expert.js）が文字を書き替えても、ギャルモードの間は言葉を替え続ける
  const watcher = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'characterData') swap(m.target);
      else for (const n of m.addedNodes) n.nodeType === 3 ? swap(n) : n.nodeType === 1 && walk(n, swap);
    }
  });

  let btn;
  const apply = () => {
    root.classList.toggle('gal', on);
    if (on) {
      walk(document.body, swap);
      watcher.observe(document.body, { subtree: true, childList: true, characterData: true });
    } else {
      watcher.disconnect();
      walk(document.body, restore);
    }
    btn.textContent = on ? 'ギャルモードから戻る' : 'ギャルモード';
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'ふつうの見た目にもどす' : 'かわいい見た目と言葉にする';
  };

  const start = () => {
    btn = document.createElement('button');
    btn.id = 'galToggle';
    btn.type = 'button';
    btn.addEventListener('click', () => {
      on = !on;
      try { localStorage.setItem(KEY, on ? '1' : '0'); } catch {}
      apply();
    });
    const header = document.querySelector('header');
    const open = document.getElementById('btnOpen');
    if (open) header.insertBefore(btn, open); else header.appendChild(btn);
    apply();
  };
  // シンプルとエキスパートは同じ入れ物の中に並んでいるので、片方で切り替えたらもう片方もそろえる
  addEventListener('storage', (e) => {
    if (e.key !== KEY || !btn) return;
    on = e.newValue === '1';
    apply();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
