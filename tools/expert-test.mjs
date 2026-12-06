import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const S = process.argv[2];
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new',
  args: ['--autoplay-policy=no-user-gesture-required', '--window-size=1440,1000'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
const errs = [];
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
page.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));
await page.evaluateOnNewDocument(() => {
  delete window.showSaveFilePicker;
  HTMLAnchorElement.prototype.click = function () { if (this.download) window.__dl = { href: this.href, name: this.download }; };
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await page.goto('http://127.0.0.1:4517/expert.html?solo', { waitUntil: 'networkidle0' });
await (await page.$('#file')).uploadFile(S + '/test/a.mp4', S + '/test/pic.png', S + '/test/b.mov', S + '/test/bgm.wav');
await page.waitForSelector('#editor:not([hidden])');
await wait(2500);
const txt = (id) => page.$eval('#' + id, (e) => e.textContent);
const state = async (label) => console.log(label, '|', await page.evaluate(() => {
  const s = window.__ex; const f = (n) => +n.toFixed(3);
  return JSON.stringify({ t: f(s.t), v: s.clips.filter(c => c.track === 'v').sort((a, b) => a.start - b.start).map(c => [f(c.start), f(c.in), f(c.dur)]),
    a: s.clips.filter(c => c.track === 'a').map(c => [f(c.start), f(c.in), f(c.dur)]), mk: s.markers.map(m => f(m.t)), hist: s.hist.map((h, i) => (i === s.hi ? '*' : '') + h.label) });
}), '| msg:', await txt('msg'));
const X = async (t) => page.evaluate((t) => document.getElementById('tlInner').getBoundingClientRect().left + t * window.__ex.pps, t);
const Y = { r: 0, v: 0, a: 0 };
{ const b = await (await page.$('#tlInner')).boundingBox(); Y.r = b.y + 13; Y.v = b.y + 62 + 26 + 32; Y.a = b.y + 62 + 26 + 64 + 25; }
const drag = async (x0, y0, x1, y1) => { await page.mouse.move(x0, y0); await page.mouse.down(); for (let i = 1; i <= 8; i++) { await page.mouse.move(x0 + (x1 - x0) * i / 8, y0 + (y1 - y0) * i / 8); await wait(20); } await page.mouse.up(); await wait(200); };
await state('読み込み後'); console.log('proj', await txt('fileInfo'));
await page.screenshot({ path: S + '/e1.png' });

// 目盛りをクリック → カット
await page.mouse.click(await X(5.02), Y.r); await wait(200);
await page.click('#btnCut'); await wait(200);
await state('5秒でカット（映像と音の両方）');
// 取り消してから、映像だけ選んでカット
await page.keyboard.down('Meta'); await page.keyboard.press('z'); await page.keyboard.up('Meta'); await wait(200);
await page.mouse.click(await X(3), Y.v); await wait(200);
await page.mouse.click(await X(5.02), Y.r); await wait(100);
await state('目盛りクリックで選択が外れる');
await page.mouse.click(await X(3), Y.v); await wait(200);   // 選択＋再生位置3
await page.keyboard.press('c'); await wait(200);
await state('映像を選んで3秒でカット');
// 右端をドラッグして縮める（1番目のクリップ 0〜3 を 2秒に）
await drag(await X(3) - 3, Y.v, await X(2) - 3, Y.v);
await state('1番目の右端を 3→2 へ');
// 左端ドラッグ（2番目: 2〜11 の左端を1秒右へ）
await drag(await X(2) + 3, Y.v, await X(3) + 3, Y.v);
await state('2番目の左端を 1秒 右へ');
// 並べ替え：1番目(0〜2)を画像の後ろへ
await drag(await X(1), Y.v, await X(14.5), Y.v);
await state('1番目を画像の後ろへ');
// マーカー：4秒に置く → 音クリップをドラッグして頭をマーカーに吸い付かせる
await page.mouse.click(await X(4), Y.r); await wait(100);
await page.keyboard.press('m'); await wait(200);
await page.mouse.click(await X(20), Y.r); await wait(100);
await drag(await X(8), Y.a, await X(8 + 3.9), Y.a);
await state('音を 3.9秒 右へ（マーカー4秒に吸い付くはず）');
await page.screenshot({ path: S + '/e2.png' });
// スナップ切
await page.click('#btnSnap'); await drag(await X(8), Y.a, await X(8.1), Y.a); await state('スナップ切で 0.1 右'); await page.click('#btnSnap');
// 音の右端を縮める
{ const e = await page.evaluate(() => { const c = window.__ex.clips.find(c => c.track === 'a'); return c.start + c.dur; }); await drag(await X(e) - 3, Y.a, await X(e - 6) - 3, Y.a); }
await state('音の右端を 6秒 縮める');
// 履歴：3つ戻ってやり直し
await page.click('#btnUndo'); await page.click('#btnUndo'); await wait(100); await state('2回取り消し');
await page.click('#btnRedo'); await page.click('#btnRedo'); await wait(100); await state('2回やり直し');
await page.$$eval('#hist li', (els) => els[1].click()); await wait(200); await state('履歴の2行目をクリック');
await page.$$eval('#hist li', (els) => els[els.length - 1].click()); await wait(200); await state('履歴の最後をクリック');
// 再生：境目をまたぐ
await page.mouse.click(await X(8), Y.r); await wait(300);
await page.click('#btnPlay'); await wait(2500);
const p = await page.evaluate(() => ({ t: window.__ex.t, playing: window.__ex.playing, els: window.__ex.assets.flatMap(a => (a.els ?? []).map(e => [a.name, !e.paused, +e.currentTime.toFixed(2)])) }));
await page.screenshot({ path: S + '/e3.png' });
await page.click('#btnPlay');
console.log('再生 2.5秒後', JSON.stringify(p));
await state('書き出し前');
await page.evaluate(() => { window.__dl = null; });
await page.click('#btnExport');
await page.waitForFunction(() => /書き出しました|失敗|できません|空です/.test(document.getElementById('msg').textContent), { timeout: 180000 });
console.log(await txt('msg'));
const b64 = await page.evaluate(async () => {
  if (!window.__dl) return null;
  const buf = new Uint8Array(await (await fetch(window.__dl.href)).arrayBuffer());
  let s = ''; for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode(...buf.subarray(i, i + 32768));
  return btoa(s);
});
if (b64) fs.writeFileSync(`${S}/test/out1.mp4`, Buffer.from(b64, 'base64'));
console.log('errors:', errs);
await browser.close();
