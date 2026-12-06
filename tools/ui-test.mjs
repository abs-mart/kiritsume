import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const S = process.argv[2];
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new',
  args: ['--autoplay-policy=no-user-gesture-required', '--window-size=1280,900'] });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
const errs = [];
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
page.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));
await page.evaluateOnNewDocument(() => {
  delete window.showSaveFilePicker;
  HTMLAnchorElement.prototype.click = function () { window.__dl = { href: this.href, name: this.download }; };
});
await page.goto('http://127.0.0.1:4517/simple.html?solo', { waitUntil: 'networkidle0' });
await (await page.$('#file')).uploadFile(S + '/test/a.mp4');
await page.waitForSelector('#editor:not([hidden])');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await wait(1500);
const txt = (id) => page.$eval('#' + id, (e) => e.textContent);
const box = await (await page.$('#timeline')).boundingBox();
const total = async () => { const t = (await txt('time')).split('/')[1].trim().split(':'); return +t[0] * 60 + +t[1]; };
const clickAt = async (o) => { const T = await total(); await page.mouse.click(box.x + box.width * o / T, box.y + 30); await wait(250); };
const state = async (label) => console.log(label, '|', await txt('time'), '|', (await page.$$eval('.clip', (els) => els.map((e) => e.textContent.replace(/[◀▶✕]/g, '')))).join(' / '), '| msg:', await txt('msg'));

await clickAt(5.3); await page.click('#btnCut'); await wait(300);
await state('1回目のカット');
await clickAt(11.2); await page.keyboard.press('c'); await wait(300);
await state('2回目のカット');
await clickAt(8); await wait(200);
console.log('選択:', await txt('selInfo'), '| 削除ボタン無効?', await page.$eval('#btnDel', (b) => b.disabled));
await page.screenshot({ path: S + '/m1.png' });
await page.keyboard.press('Delete'); await wait(400);
await state('削除後');
await clickAt(15); await page.click('#btnCut'); await wait(400);
await state('3回目のカット');
await page.screenshot({ path: S + '/m2.png' });
// 3番目を先頭へ（ドラッグ＆ドロップ）
await page.evaluate(() => {
  const els = document.querySelectorAll('.clip');
  const dt = new DataTransfer();
  const r = els[0].getBoundingClientRect();
  els[2].dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
  els[0].dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.left + 2 }));
  els[0].dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.left + 2 }));
  els[2].dispatchEvent(new DragEvent('dragend', { dataTransfer: dt, bubbles: true }));
});
await wait(600);
await state('3番を先頭へ');
// ▶ ボタンで1番を2番目へ、すぐ戻す
await page.$eval('.clip:nth-child(1) button:nth-of-type(2)', (b) => b.click()); await wait(300);
await state('▶で動かした');
await page.click('#btnUndo'); await wait(400);
await state('ひとつ戻した');
await wait(1500);
await page.screenshot({ path: S + '/m3.png' });
// 境目をまたいで再生
await clickAt(8.3); await page.click('#btnPlay'); await wait(1600);
const p = await page.evaluate(() => document.getElementById('video').currentTime);
await page.click('#btnPlay');
console.log('再生: 編集後', await txt('time'), '元の動画', p.toFixed(2), '(1番の終わり 8.80 を越えて、元の 0秒台に飛んでいれば正しい)');

async function doExport(name) {
  await page.evaluate(() => { window.__dl = null; });
  await page.click('#btnExport');
  await page.waitForFunction(() => /書き出しました|失敗|できません|ありません/.test(document.getElementById('msg').textContent), { timeout: 120000 });
  const b64 = await page.evaluate(async () => {
    const buf = new Uint8Array(await (await fetch(window.__dl.href)).arrayBuffer());
    let s = ''; for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode(...buf.subarray(i, i + 32768));
    return btoa(s);
  });
  fs.writeFileSync(`${S}/test/${name}`, Buffer.from(b64, 'base64'));
  console.log(name, '→', await txt('msg'));
}
await doExport('s_lossless.mp4');
await page.click('input[value=mp4]'); await wait(500);
await state('mp4 に切替');
await doExport('s_mp4.mp4');
console.log('errors:', errs);
await browser.close();
