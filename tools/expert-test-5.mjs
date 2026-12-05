import { start, wait } from './expert-test-lib.mjs';
const S = process.argv[2];
const h = await start(S);
try {
  const { page } = h;
  await h.tab('audio');
  console.log('何も選ばない:', await page.evaluate(() => `案内=${!document.getElementById('audioNone').hidden} つまみ=${!document.getElementById('audioRows').hidden}`));
  await h.clickV(14); console.log('画像を選ぶ:', await page.evaluate(() => `案内=${!document.getElementById('audioNone').hidden} つまみ=${!document.getElementById('audioRows').hidden}`));
  // 動画の音は 0 に、BGM は 50%・フェードイン2秒・フェードアウト2秒
  await h.clickV(3); await h.slideIn('#audioRows', '音量（%）', 0);
  await h.clickV(20); await h.slideIn('#audioRows', '音量（%）', 0);
  await h.clickA(5); await h.slideIn('#audioRows', '音量（%）', 50); await h.slideIn('#audioRows', 'フェードイン（秒）', 2); await h.slideIn('#audioRows', 'フェードアウト（秒）', 2);
  console.log(await h.clips());
  await h.shot('i1');
  // 再生してメーターを見る
  await h.seek(4); await wait(300); await page.click('#btnPlay'); await wait(1200);
  console.log('メーター（BGM 50%）', await page.evaluate(() => JSON.stringify(window.__meter.peak.map((v) => +v.toFixed(3)))), '音のつまみ', await page.evaluate(() => window.__ex.assets.flatMap(a => (a.els ?? []).filter(e => !e.paused).map(e => a.name + ':' + e._gain?.gain.value.toFixed(2))).join(' ')));
  await (await page.$('#meter')).screenshot({ path: `${S}/meter1.png` });
  await page.click('#btnPlay');
  await h.exportTo('out7a.mp4');
  // BGM 200%・フェードなし、中音 +12dB → 割れる。リミッターなし／あり
  await h.clickA(5); await h.slideIn('#audioRows', '音量（%）', 200); await h.slideIn('#audioRows', 'フェードイン（秒）', 0); await h.slideIn('#audioRows', 'フェードアウト（秒）', 0);
  await h.slideIn('#eqRows', '中音（dB）', 12);
  await h.seek(4); await wait(300); await page.click('#btnPlay'); await wait(1200);
  console.log('メーター（200%・中音+12・リミッターなし）', await page.evaluate(() => JSON.stringify(window.__meter)));
  await (await page.$('#meter')).screenshot({ path: `${S}/meter2.png` });
  await page.click('#btnPlay');
  await h.exportTo('out7b.mp4');
  await page.click('#limiter'); await wait(200);
  await h.seek(4); await wait(300); await page.click('#btnPlay'); await wait(1200);
  console.log('メーター（リミッターあり）', await page.evaluate(() => JSON.stringify(window.__meter)));
  await page.click('#btnPlay');
  await h.exportTo('out7c.mp4');
  console.log(await h.hist());
  await page.click('#btnUndo'); await wait(100);
  console.log('取り消し後 リミッター:', await page.evaluate(() => window.__ex.master.limiter + ' / チェック ' + document.getElementById('limiter').checked));
  console.log('errors', h.errs);
} finally { await h.browser.close(); }
