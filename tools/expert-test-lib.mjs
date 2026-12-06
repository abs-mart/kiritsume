// 試験の共通部品
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export async function start(S, files = ['a.mp4', 'pic.png', 'b.mov', 'bgm.wav']) {
  const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', args: ['--autoplay-policy=no-user-gesture-required', '--window-size=1440,900'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  const errs = [];
  page.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));
  page.on('console', (m) => { if ((m.type() === 'error' || m.type() === 'warning') && !/favicon/.test(m.location()?.url ?? '')) errs.push(m.text()); });
  await page.evaluateOnNewDocument(() => { delete window.showSaveFilePicker; HTMLAnchorElement.prototype.click = function () { if (this.download) window.__dl = { href: this.href, name: this.download }; }; });
  await page.goto('http://127.0.0.1:4517/expert.html?solo', { waitUntil: 'networkidle0' });
  await (await page.$('#file')).uploadFile(...files.map((f) => `${S}/test/${f}`));
  await page.waitForSelector('#editor:not([hidden])'); await wait(2500);
  const mid = async (id) => { const b = await (await page.$(id)).boundingBox(); return b.y + b.height / 2; };
  const Y = { r: await mid('#ruler'), v: await mid('#trackV'), a: await mid('#trackA'), t: await mid('#trackT'), s: await mid('#trackS') };
  const X = (t) => page.evaluate((t) => { scrollTo(0, 0); return document.getElementById('tlInner').getBoundingClientRect().left + t * window.__ex.pps; }, t);
  const h = {
    browser, page, errs, X, Y,
    txt: (id) => page.$eval('#' + id, (e) => e.textContent),
    clickV: async (t) => { await page.mouse.click(await X(t), Y.v); await wait(150); },
    clickA: async (t) => { await page.mouse.click(await X(t), Y.a); await wait(150); },
    seek: async (t) => { await page.mouse.click(await X(t), Y.r); await wait(150); },
    tab: async (name) => { await page.click(`#tabs [data-tab=${name}]`); await wait(100); },
    slide: async (sel, v) => { await page.$eval(sel, (e, v) => { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, v); await wait(120); },
    slideIn: async (box, label, v) => { await page.evaluate((box, label, v) => { const row = [...document.querySelectorAll(`${box} .sRow`)].find((r) => r.firstChild.textContent === label); const e = row.querySelector('input'); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, box, label, v); await wait(120); },
    pv: async (t, name) => { await page.mouse.click(await X(t), Y.r); await wait(700); await (await page.$('#pv')).screenshot({ path: `${S}/pv_${name}.png` }); return `${S}/pv_${name}.png`; },
    shot: (name) => page.screenshot({ path: `${S}/${name}.png` }),
    clips: () => page.evaluate(() => JSON.stringify(window.__ex.clips.map((c) => { const o = { ...c }; delete o.id; delete o.asset; for (const k of ['start', 'in', 'dur']) o[k] = +o[k].toFixed(3); return o; }))),
    hist: () => page.evaluate(() => window.__ex.hist.slice(2).map((h) => h.label).join(' → ')),
    exportTo: async (name) => {
      await page.evaluate(() => { window.__dl = null; });
      await page.click('#btnExport');
      await page.waitForFunction(() => /書き出しました|失敗|できません|空です/.test(document.getElementById('msg').textContent), { timeout: 240000 });
      console.log(await page.$eval('#msg', (e) => e.textContent));
      const b64 = await page.evaluate(async () => { if (!window.__dl) return null; const buf = new Uint8Array(await (await fetch(window.__dl.href)).arrayBuffer()); let s = ''; for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode(...buf.subarray(i, i + 32768)); return btoa(s); });
      if (b64) fs.writeFileSync(`${S}/test/${name}`, Buffer.from(b64, 'base64'));
    },
  };
  return h;
}
