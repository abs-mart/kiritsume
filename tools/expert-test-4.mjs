import { start, wait } from './expert-test-lib.mjs';
const S = process.argv[2];
const h = await start(S);
try {
  const { page } = h;
  const kf = (i) => page.evaluate((i) => { const c = window.__ex.clips.filter(c => c.track === 'v').sort((a, b) => a.start - b.start)[i]; return JSON.stringify({ dur: c.dur, in: +c.in.toFixed(2), speed: c.speed, xf: c.xf, kf: c.kf }); }, i);
  await h.clickV(3); await h.tab('motion');
  await h.slideIn('#motionRows', '拡大（%）', 60); await h.slideIn('#motionRows', '位置（横）', 20); await h.slideIn('#motionRows', '回転（度）', 15);
  await h.slideIn('#motionRows', '不透明度', 70); await h.slideIn('#cropRows', '切り抜き 左', 25);
  console.log('1番目', await kf(0));
  await h.pv(3, 'm1_縮小60_右20_回転15_不透明70_左切り25');
  // 画像にキーフレーム：12.0 で 100% → 16.0 で 200%・右へ
  await h.clickV(14); await h.seek(12); await h.clickV(14); await page.evaluate(() => { window.__ex.t = 12; }); await wait(100);
  await page.click('#btnKf'); await wait(150);
  await page.evaluate(() => { window.__ex.t = 16; }); await wait(100);
  await h.slideIn('#motionRows', '拡大（%）', 200); await h.slideIn('#motionRows', '位置（横）', 30);
  console.log('画像', await kf(1));
  await page.evaluate(() => { window.__ex.t = 14; }); await wait(300);
  console.log('14秒でのつまみ:', await page.evaluate(() => [...document.querySelectorAll('#motionRows .sRow')].map(r => r.firstChild.textContent + '=' + r.querySelector('input').value).join(' '), ), '| ボタン:', await h.txt('btnKf'));
  await (await page.$('#pv')).screenshot({ path: `${S}/pv_m2_キーフレーム途中14秒.png` });
  await page.evaluate(() => { window.__ex.t = 16; }); await wait(300);
  console.log('16秒 ボタン:', await h.txt('btnKf'));
  await (await page.$('#pv')).screenshot({ path: `${S}/pv_m3_キーフレーム16秒.png` });
  // 14秒でカット → キーフレームが両側に分かれる
  await page.evaluate(() => { window.__ex.t = 14; }); await page.keyboard.press('c'); await wait(200);
  console.log('カット後 左', await kf(1)); console.log('カット後 右', await kf(2));
  await page.click('#btnUndo'); await wait(150);
  // b.mov を 2倍速
  await h.clickV(20); await page.select('#speed', '2'); await wait(200);
  console.log('b.mov 2倍速', await kf(2), '| 全体', await h.txt('time'));
  await h.shot('h1');
  await h.seek(16.5); await wait(400); await page.click('#btnPlay');
  const log = [];
  for (let i = 0; i < 6; i++) { await wait(250); log.push(await page.evaluate(() => { const s = window.__ex; return s.t.toFixed(2) + '[' + s.assets.flatMap(a => (a.els ?? []).filter(e => !e.paused).map(e => a.name + '@' + e.currentTime.toFixed(2) + '×' + e.playbackRate)).join(', ') + ']'; })); }
  await page.click('#btnPlay'); console.log('再生 16.5→（17秒から b.mov が2倍速）\n ' + log.join('\n '));
  console.log(await h.hist());
  await h.exportTo('out6.mp4');
  console.log('errors', h.errs);
} finally { await h.browser.close(); }
