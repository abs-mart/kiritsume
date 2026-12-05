import { start, wait } from './expert-test-lib.mjs';
const S = process.argv[2];
const h = await start(S);
try {
  const { page } = h;
  const texts = () => page.evaluate(() => JSON.stringify(window.__ex.clips.filter(c => c.track === 't' || c.track === 's').sort((a, b) => a.start - b.start).map(c => [c.track, +c.start.toFixed(2), +c.dur.toFixed(2), c.text, c.size, c.y, c.color, c.outline, c.box])));
  await h.seek(2); await page.click('#btnText'); await wait(200);
  await page.keyboard.type('夏の思い出'); await page.keyboard.press('Enter'); await page.keyboard.type('2026');   // 打っている間 C や M が効かないこと
  await page.click('#hint'); await wait(200);
  console.log('文字を追加', await texts(), '| マーカー数', await page.evaluate(() => window.__ex.markers.length), '| タブ', await page.evaluate(() => document.querySelector('#tabs .on').textContent));
  await page.mouse.click(await h.X(3), h.Y.t); await wait(150);
  await h.slideIn('#textRows', '大きさ', 14); await h.slideIn('#textRows', '位置（縦）', 30);
  await page.$eval('#textColor', (e) => { e.value = '#ffd24a'; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); });
  await page.click('#textBox'); await wait(150);
  // SRT
  await (await page.$('#srtFile')).uploadFile(S + '/test/sub.srt'); await wait(400);
  console.log('SRT 読み込み', await texts(), '| msg', await h.txt('msg'));
  await h.pv(2.5, 't1_タイトルと字幕2.5'); await h.pv(5, 't2_2行字幕5'); await h.pv(14, 't3_画像の上14');
  // 字幕クリップを選んで直す・伸ばす・動かす
  await page.mouse.click(await h.X(14), h.Y.s); await wait(150);
  console.log('字幕を選ぶ → 入力欄:', await page.$eval('#textInput', (e) => e.value));
  await h.shot('j1');
  // タイトルの右端を伸ばす（3→5秒）
  const drag = async (x0, y0, x1) => { await page.mouse.move(x0, y0); await page.mouse.down(); for (let i = 1; i <= 8; i++) { await page.mouse.move(x0 + (x1 - x0) * i / 8, y0); await wait(20); } await page.mouse.up(); await wait(200); };
  await drag(await h.X(5) - 3, h.Y.t, await h.X(7) - 3);
  await drag(await h.X(4), h.Y.t, await h.X(5));
  console.log('タイトルを伸ばして1秒右へ', await texts());
  // 何も選ばずにカット：文字は切れない
  await h.seek(4.5); await page.keyboard.press('c'); await wait(200);
  console.log('4.5秒でカット（文字は切れない）', await texts());
  console.log(await h.hist());
  await h.exportTo('out8.mp4');
  console.log('errors', h.errs);
} finally { await h.browser.close(); }
