// End-to-end run in headless Chrome with the simulated strap and accelerated time.
//   CHROME=/path/to/chrome node test/e2e.cjs http://127.0.0.1:8095/ OUTDIR [WxH]
const puppeteer = require('puppeteer-core');
const [, , base = 'http://127.0.0.1:8095/', out = '.', size = '1000x1300'] = process.argv;
const [W, H] = size.split('x').map(Number);
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, args: ['--no-sandbox'], headless: 'new' });
  const errors = [];
  const open = async (speed, dark) => {
    const page = await browser.newPage();
    await page.setViewport({ width: W, height: H });
    if (dark) await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.evaluateOnNewDocument(k => { const o = performance.now.bind(performance), s = o(); performance.now = () => s + (o() - s) * k; }, speed);
    await page.goto(base + '?sim=save', { waitUntil: 'networkidle0' });
    return page;
  };

  // ---- practice: 5 min + resting minute at 12x ----
  let page = await open(12);
  await page.click('#connect'); await sleep(300);
  await page.click('#length button[data-min="5"]');
  await page.click('#anxBefore button:nth-child(7)');           // 6
  await page.screenshot({ path: `${out}/1-ready.png` });
  await page.waitForFunction(() => document.getElementById('go').textContent === 'Begin', { timeout: 15000 });
  await page.click('#go');
  await page.waitForFunction(() => window.__bf.run?.pacer && performance.now() / 1000 > window.__bf.run.tPaced + 75, { timeout: 30000 });
  if (!await page.evaluate(() => !!window.__bf.chest)) errors.push('no breath line during practice');
  await page.screenshot({ path: `${out}/2-practice.png` });
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await page.screenshot({ path: `${out}/2-practice-dark.png` });
  await page.emulateMediaFeatures([]);
  await page.waitForFunction(() => document.body.dataset.feel === 'on' && getComputedStyle(document.getElementById('chart')).opacity === '0', { timeout: 30000 });
  await page.screenshot({ path: `${out}/2b-feel.png` });
  await page.waitForFunction(() => document.body.dataset.feel === '' && getComputedStyle(document.getElementById('chart')).opacity === '1', { timeout: 30000 });
  console.log('feel it first: hid and came back');
  const live = await page.evaluate(() => ['nHR', 'nRSA', 'nCoh', 'nBR'].map(id => document.getElementById(id).textContent));
  console.log('live readouts:', live.join(' | '));
  await page.waitForSelector('#after:not([hidden])', { timeout: 40000 });
  await page.click('#anxAfter button:nth-child(4)');            // 3
  await page.click('#focusAfter button:nth-child(8)');          // 7
  await page.screenshot({ path: `${out}/3-after.png` });
  const result = await page.evaluate(() => document.getElementById('result').innerText.replace(/\n/g, ' '));
  console.log('result:', result);
  await page.click('#save'); await sleep(800);

  // ---- session view: no scrolling, one Stop that works, bar hides when the mouse is still ----
  page = await open(1);
  await page.screenshot({ path: `${out}/0-unconnected.png` });
  await page.click('#go'); await page.waitForFunction(() => document.getElementById('go').textContent === 'Begin');
  for (const show of ['breath', 'all', 'heart']) {
    await page.evaluate(s => { document.getElementById('opts').open = true; document.querySelector(`#show button[data-s="${s}"]`).click(); document.activeElement.blur(); }, show);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => document.body.classList.contains('running') && document.body.classList.contains('idle') && getComputedStyle(document.getElementById('bar')).opacity === '0', { timeout: 8000 });
    const v = await page.evaluate(() => {
      const r = [...document.querySelectorAll('#view-practice .stage, #view-practice .fig, #nums')].filter(e => e.offsetParent).map(e => e.getBoundingClientRect());
      return { full: !!document.fullscreenElement, fits: r.every(b => b.top >= 0 && b.left >= 0 && b.bottom <= innerHeight + 1 && b.right <= innerWidth + 1), cursor: getComputedStyle(document.body).cursor, parts: r.length };
    });
    console.log(`session view (${show}):`, JSON.stringify(v));
    if (!v.fits || v.cursor !== 'none') errors.push(`session view ${show} is wrong`);
    await page.screenshot({ path: `${out}/7-session-${show}.png` });
    await page.mouse.move(W / 2, H / 2); await page.mouse.move(W / 2 + 9, H / 2);
    await page.click('#stop');
    if (await page.evaluate(() => document.body.classList.contains('running') || !!document.fullscreenElement)) { await sleep(500); if (await page.evaluate(() => document.body.classList.contains('running') || !!document.fullscreenElement)) errors.push('Stop did not end the session and leave full screen'); }
  }

  // ---- assessment at 20x ----
  page = await open(20);
  await page.click('#connect'); await sleep(300);
  await page.click('.tabs button[data-view="assess"]');
  await page.waitForFunction(() => !document.getElementById('aGo').disabled, { timeout: 15000 });   // Begin waits for real heartbeats
  await page.click('#aGo');
  const answers = ['easy', 'ok', 'ok', 'easy', 'hard'];
  for (let i = 0; i < 5; i++) {
    await page.waitForSelector('#comfort:not([hidden])', { timeout: 60000 });
    if (await page.evaluate(() => getComputedStyle(document.querySelector('#aRun .fig')).visibility) !== 'hidden') errors.push('heart line visible during the rate test');
    if (i === 1) await page.screenshot({ path: `${out}/4-assess.png` });
    await page.click(`#comfort button[data-c="${answers[i]}"]`);
  }
  await page.waitForSelector('#aDone:not([hidden])', { timeout: 60000 });
  await page.waitForFunction(async () => (await (await fetch('api/sessions')).json()).some(s => s.type === 'assessment'), { timeout: 5000 })
    .catch(() => errors.push('finished test was not saved before leaving the results'));
  await page.screenshot({ path: `${out}/5-assess-result.png` });
  console.log('assessment:', await page.evaluate(() => document.getElementById('aVerdict').textContent));
  console.log(await page.evaluate(() => document.getElementById('aTable').innerText));
  await page.click('#aUse'); await sleep(800);
  console.log('rate now:', await page.evaluate(() => document.getElementById('rateText').textContent));

  // ---- progress, light and dark ----
  for (const dark of [false, true]) {
    page = await open(1, dark);
    await page.click('.tabs button[data-view="progress"]'); await sleep(1500);
    await page.screenshot({ path: `${out}/6-progress-${dark ? 'dark' : 'light'}.png`, fullPage: true });
  }
  console.log('errors:', errors.length ? errors : 'none');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
