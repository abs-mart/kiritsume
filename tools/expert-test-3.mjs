import { start, wait } from './expert-test-lib.mjs';
const S = process.argv[2];
const h = await start(S);
try {
  const { page } = h;
  await h.clickV(3); await h.tab('color');
  await h.pv(3, 'c0_元');
  await h.clickV(3);
  await h.slideIn('#colorRows', '露出', 60); await h.slideIn('#colorRows', '色温度', 80); await h.slideIn('#colorRows', 'ビネット', 100);
  await h.pv(3, 'c1_露出60_色温度80_ビネット100'); 
  await h.clickV(14); await page.select('#look', 'mono'); await wait(150); await h.slideIn('#colorRows', 'コントラスト', 50);
  await h.pv(14, 'c2_モノクロ_コントラスト50');
  await h.clickV(20); await page.select('#look', 'sepia'); await wait(150);
  await h.slideIn('#colorRows', 'シャドウ', -80); await h.slideIn('#colorRows', '彩度', -50);
  await h.pv(20, 'c3_セピア_シャドウ-80');
  // 色つきのクリップにクロスディゾルブ
  await h.clickV(14); await h.tab('tr'); await page.select('#trTypeIn', 'dissolve'); await wait(200); await h.tab('color');
  await h.pv(11.5, 'c4_色つき同士のディゾルブ');
  await h.clickV(14); await h.shot('g1');
  console.log(await h.clips()); console.log(await h.hist());
  // 取り消し・元に戻す
  await h.clickV(3); await page.click('#btnColorReset'); await wait(150);
  console.log('元に戻す後 1番目の色:', await page.evaluate(() => JSON.stringify(window.__ex.clips[0].color ?? null)));
  await page.click('#btnUndo'); await wait(150);
  console.log('取り消し後 1番目の色:', await page.evaluate(() => JSON.stringify(window.__ex.clips[0].color ?? null)));
  await h.exportTo('out5.mp4');
  console.log('errors', h.errs);
} finally { await h.browser.close(); }
