import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
const S = process.argv[2];
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', args: ['--autoplay-policy=no-user-gesture-required', '--window-size=1440,1000'] });
try {
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
const errs = []; page.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/favicon/.test(m.location()?.url ?? '')) errs.push(m.text()); });
await page.evaluateOnNewDocument(() => { delete window.showSaveFilePicker; HTMLAnchorElement.prototype.click = function () { if (this.download) window.__dl = { href: this.href, name: this.download }; }; });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
await page.goto('http://127.0.0.1:4517/expert.html?solo', { waitUntil: 'networkidle0' });
await (await page.$('#file')).uploadFile(S + '/test/a.mp4', S + '/test/pic.png', S + '/test/b.mov', S + '/test/bgm.wav');
await page.waitForSelector('#editor:not([hidden])'); await wait(2500);
const txt = (id) => page.$eval('#' + id, (e) => e.textContent);
const state = async (label) => console.log(label, '|', await page.evaluate(() => { const s = window.__ex; const f = (n) => +n.toFixed(3);
  return JSON.stringify({ v: s.clips.filter(c => c.track === 'v').sort((a, b) => a.start - b.start).map(c => [f(c.start), f(c.dur), c.tr ? c.tr.type + c.tr.dur : '-', c.trEnd ? c.trEnd.type + c.trEnd.dur : '-']), hist: s.hist.slice(2).map((h, i) => h.label) }); }), '| 選択欄:', await page.evaluate(() => ['In', 'Out'].map(k => document.getElementById('trRow' + k).hidden ? '' : document.getElementById('trLabel' + k).textContent + '=' + document.getElementById('trType' + k).value + ' ' + document.getElementById('trSec' + k).textContent).join(' / ')));
const X = async (t) => page.evaluate((t) => document.getElementById('tlInner').getBoundingClientRect().left + t * window.__ex.pps, t);
const b = await (await page.$('#tlInner')).boundingBox();
const Y = { r: b.y + 13, v: b.y + 120, a: b.y + 177 };
const shot = (name) => page.screenshot({ path: `${S}/${name}.png` });
const pvShot = async (t, name) => { await page.mouse.click(await X(t), Y.r); await wait(600); await (await page.$('#pv')).screenshot({ path: `${S}/pv_${name}.png` }); };
// 画像に クロスディゾルブ
await page.mouse.click(await X(14), Y.v); await wait(150);
await page.select('#trTypeIn', 'dissolve'); await wait(200);
await state('画像にクロスディゾルブ（画像が1秒前に食い込む）');
// b.mov に ワイプ（左から）、長さ 2秒
await page.mouse.click(await X(20), Y.v); await wait(150);
await page.select('#trTypeIn', 'wipeL'); await wait(150);
await page.$eval('#trDurIn', (e) => { e.value = 2; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }); await wait(200);
await page.select('#trTypeOut', 'white'); await wait(200);
await state('b.mov にワイプ2秒＋終わりを白フェード');
// 最初のクリップ：始まりを黒フェード
await page.mouse.click(await X(3), Y.v); await wait(150);
await page.select('#trTypeIn', 'black'); await wait(200);
await state('最初を黒フェード');
// 最初のクリップを 6秒で切って、後ろ半分に 白フェード（重ならない）
await page.mouse.click(await X(6), Y.r); await page.mouse.click(await X(3), Y.v); await page.evaluate(() => { window.__ex.t = 6; }); await page.keyboard.press('c'); await wait(200);
await page.mouse.click(await X(8), Y.v); await wait(150);
await page.select('#trTypeIn', 'white'); await wait(200);
await state('6秒で切って、後ろ半分の頭に白フェード');
await shot('f1');
for (const [t, n] of [[0.3, 'a_黒から0.3'], [5.8, 'b_白へ5.8'], [6.2, 'c_白から6.2'], [11.5, 'd_ディゾルブ11.5'], [15, 'e_ワイプ15'], [22.7, 'f_白へ22.7']]) await pvShot(t, n);
// 再生：10.5 から重なりをまたぐ
await page.mouse.click(await X(10.5), Y.r); await wait(500); await page.click('#btnPlay');
const log = [];
for (let i = 0; i < 8; i++) { await wait(250); log.push(await page.evaluate(() => { const s = window.__ex; return s.t.toFixed(2) + '[' + s.assets.flatMap(a => (a.els ?? []).filter(e => !e.paused).map(e => a.name + '@' + e.currentTime.toFixed(2) + ' vol' + e.volume.toFixed(2))).join(', ') + ']'; })); }
await page.click('#btnPlay'); console.log('再生 10.5→\n ' + log.join('\n '));
// 取り消し2回 → やり直し2回
await page.click('#btnUndo'); await page.click('#btnUndo'); await wait(100); await state('2回取り消し');
await page.click('#btnRedo'); await page.click('#btnRedo'); await wait(100); await state('2回やり直し');
await page.evaluate(() => { window.__dl = null; });
await page.click('#btnExport');
await page.waitForFunction(() => /書き出しました|失敗|できません|空です/.test(document.getElementById('msg').textContent), { timeout: 180000 });
console.log(await txt('msg'));
const b64 = await page.evaluate(async () => { if (!window.__dl) return null; const buf = new Uint8Array(await (await fetch(window.__dl.href)).arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode(...buf.subarray(i, i + 32768)); return btoa(s); });
if (b64) fs.writeFileSync(`${S}/test/out4.mp4`, Buffer.from(b64, 'base64'));
console.log('errors', errs);
} finally { await browser.close(); }
