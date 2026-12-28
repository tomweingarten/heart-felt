// End-to-end run in headless Chrome with the simulated strap and accelerated time.
//   CHROME=/path/to/chrome node test/e2e.cjs http://127.0.0.1:8095/ OUTDIR [WxH] [part,part]
// The parts don't depend on each other: with a server and data folder each, they can run side by side (progress wants saved sessions).
const puppeteer = require('puppeteer-core');
const [, , base = 'http://127.0.0.1:8095/', out = '.', size = '1000x1300', parts = ''] = process.argv;
const part = name => !parts || parts.split(',').includes(name);
const [W, H] = size.split('x').map(Number);
const CHROME = process.env.CHROME || '/usr/bin/google-chrome';
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const browser = await puppeteer.launch({ executablePath: CHROME, args: ['--no-sandbox'], headless: 'new' });
  const errors = [];
  const open = async (speed, dark, query = '') => {
    const page = await browser.newPage();
    await page.setViewport({ width: W, height: H });
    if (dark) await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
    page.on('pageerror', e => errors.push(String(e)));
    page.on('console', m => { if (m.type() === 'error' && !/ERR_FAILED/.test(m.text()) && !/favicon/.test(m.location().url || '')) errors.push(m.text()); });
    await page.evaluateOnNewDocument(k => { const o = performance.now.bind(performance), s = o(); performance.now = () => s + (o() - s) * k; }, speed);
    await page.goto(base + '?sim=save' + query, { waitUntil: 'networkidle0' });
    return page;
  };
  let page;
  // Begin waits for real heartbeats. At 20x on a busy machine they look late now and then, and it greys out just as it is clicked.
  const beginTest = async () => {
    for (let i = 1; i <= 5; i++) {
      await page.waitForFunction(() => !document.getElementById('aGo').disabled, { timeout: 15000 }); await page.click('#aGo');
      if (await page.waitForFunction(() => !!window.__bf.run, { timeout: 1500 }).then(() => true, () => false)) return;
      console.log('Begin was greyed out when clicked; trying again');
    }
    throw new Error('the rate test did not start');
  };
  const text = id => page.evaluate(i => document.getElementById(i).textContent, id);
  const practice = async drop => {
    if (await page.evaluate(() => document.body.dataset.strap !== 'on')) await page.click('#connect');
    await page.click('#anxBefore button:nth-child(7)');
    await page.evaluate(() => document.querySelector('#length button[data-min="5"]').click());
    await page.waitForFunction(() => document.getElementById('go').textContent === 'Begin', { timeout: 15000 });
    await page.click('#go');
    await page.waitForFunction(() => window.__bf.run && performance.now() / 1000 > window.__bf.run.tPaced + 200, { timeout: 40000 });
    if (drop) await page.evaluate(() => { const b = window.__bf.beats, p = window.__bf.run.tPaced, i = b.findIndex(x => x.t > p + 100), j = b.findIndex(x => x.t > p + 160); b.splice(i, j - i); });
    await page.evaluate(() => document.getElementById('stop').click());
    await page.waitForSelector('#after:not([hidden])');
  };

  // ---- practice: 5 min + resting minute at 12x ----
  if (part('practice')) {
  page = await open(12);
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
  const sw = await page.evaluate(() => ({ dots: document.querySelectorAll('#swings circle').length, shaded: document.querySelectorAll('#swings rect.hid').length, bad: /NaN|undefined/.test(document.getElementById('swings').innerHTML) }));
  console.log('swing chart:', JSON.stringify(sw));
  if (sw.dots < 24 || sw.dots > 28 || sw.shaded !== 1 || sw.bad) errors.push('swing chart is wrong');       // 5 min at 5.5, one hidden minute
  await page.click('#save'); await sleep(800);

  const lateBy = await page.evaluate(async () => (await (await fetch('api/sessions')).json()).pop().beatsLate);
  console.log('beats measured late by', lateBy, 's');
  if (!(Math.abs(lateBy - 1.8) < 0.3)) errors.push('beat delay not measured in practice');
  }

  // ---- session view: no scrolling, one Stop that works, bar hides when the mouse is still ----
  if (part('view')) {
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
  }

  // ---- assessment at 20x ----
  if (part('assess')) {
  page = await open(20);
  await page.click('#connect'); await sleep(300);
  await page.click('.tabs button[data-view="assess"]');
  await beginTest();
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
  }

  // ---- practice with a minute of lost signal, then Discard; then a session recovered from a closed tab ----
  if (part('dropout')) {
  page = await open(10); await practice(true);   // much faster and the simulated beats come in batches over 3 s apart: a gap
  const lostText = await page.evaluate(() => document.getElementById('result').innerText.replace(/\n/g, ' '));
  console.log('with a dropout:', lostText);
  if (!/steady rhythm/i.test(lostText) || !/signal lost (59|6[0-6]) s/i.test(lostText)) errors.push('dropout not reported');   // 60 s, plus up to a few at the end where sped-up beats arrive in a clump
  if (await page.evaluate(() => (document.querySelector('#swings path').getAttribute('d').match(/M/g) || []).length) !== 2) errors.push('swing chart draws across a dropout');
  await page.click('#discard');
  if (await page.evaluate(() => document.getElementById('anxBefore').dataset.v !== '' || JSON.parse(localStorage.getItem('bf-pending') || '[]').length)) errors.push('Discard left the anxiety answer or the session behind');
  await practice(false);
  const lostId = await page.evaluate(() => JSON.parse(localStorage.getItem('bf-pending'))[0].summary.id);
  page = await open(1);
  if (!await page.evaluate(async id => (await (await fetch('api/sessions')).json()).some(s => s.id === id) && !JSON.parse(localStorage.getItem('bf-pending')).length, lostId)) errors.push('session from a closed tab not recovered');
  }

  // ---- the strap goes quiet: one sound and the warning, both once ----
  if (part('quiet')) {
  page = await open(10); await page.click('#connect');
  await page.waitForFunction(() => document.getElementById('go').textContent === 'Begin', { timeout: 15000 });
  await page.click('#go'); await sleep(1500);
  await page.evaluate(() => { const b = window.__bf.beats; b.push = () => b.length; }); await sleep(4000);
  const quiet = await page.evaluate(() => ({ shown: !document.getElementById('noBeat').hidden, sounds: window.__bf.run.events.filter(e => e[1] === 'lost-signal sound').length }));
  console.log('strap goes quiet:', JSON.stringify(quiet));
  if (!quiet.shown || quiet.sounds !== 1) errors.push('lost signal not announced exactly once');
  await page.close();                          // else its session ends during the next test and leaves its own recording waiting
  }

  // ---- the motion sensor starts late, or never: Begin waits for it, but not for ever ----
  if (part('motion')) {
  for (const [from, want] of [[30, 30], [9999, 60]]) {
    page = await open(10, false, `&accfrom=${from}`); await page.click('#connect');
    await page.waitForFunction(() => document.getElementById('go').textContent === 'Waiting for the motion sensor…' && document.getElementById('go').disabled, { timeout: 5000 });
    const t = await page.evaluate(() => performance.now() / 1000);
    await page.waitForFunction(() => document.getElementById('go').textContent === 'Begin' && !document.getElementById('go').disabled, { timeout: 15000 });
    const took = await page.evaluate(() => performance.now() / 1000) - t;
    console.log(`motion sensor from ${from} s: Begin after ${took.toFixed(0)} s`);
    if (took < want - 15 || took > want + 20) errors.push('wrong wait for the motion sensor');
  }
  }

  // ---- the recording's upload fails: the session is saved anyway, and the recording goes up on the next visit ----
  if (part('upload')) {
  page = await open(10); let blocked = 0;
  await page.setRequestInterception(true);
  page.on('request', r => { if (r.url().endsWith('api/raw')) { blocked++; r.abort(); } else r.continue(); });
  await practice(false); await page.click('#save'); await sleep(800);
  const kept = await page.evaluate(() => ({ raw: Object.keys(localStorage).filter(k => k.startsWith('bf-raw:')).map(k => [k.slice(7), localStorage[k].length]), pending: JSON.parse(localStorage.getItem('bf-pending')).length }));
  const inList = await page.evaluate(async id => (await (await fetch('api/sessions')).json()).some(s => s.id === id), kept.raw[0]?.[0]);
  console.log('upload blocked:', blocked, JSON.stringify(kept), 'session saved:', inList);
  if (!blocked || kept.raw.length !== 1 || kept.pending || !inList) errors.push('a failed recording upload was not handled');
  await open(1); await sleep(800);
  if (await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith('bf-raw:')))) errors.push('recording not sent on the next visit');
  }

  // ---- rate test stopped early: after one rate it says why, after three it gives a result ----
  if (part('early')) {
  for (const n of [1, 3]) {
    page = await open(20);
    await page.click('#connect'); await page.click('.tabs button[data-view="assess"]');
    await beginTest();
    await page.waitForFunction(k => window.__bf.run.blocks.length === k, { timeout: 60000 }, n);
    await page.evaluate(() => document.getElementById('stop').click()); await sleep(500);
    const done = await page.evaluate(() => !document.getElementById('aDone').hidden);
    console.log(`stopped after ${n}:`, await text(done ? 'aVerdict' : 'aFail'), done ? await text('aWhy') : '', '|', await text('aUse'));
    if (done !== (n === 3)) errors.push(`early stop after ${n} rates: wrong screen`);
    if (n === 3) { await page.screenshot({ path: `${out}/8-stopped-early.png` }); await page.click('#aAgain'); await sleep(500); }
    const saved = await page.evaluate(async () => (await (await fetch('api/sessions')).json()).pop());
    if (saved.type !== (n === 3 ? 'assessment' : 'assessment-incomplete') || saved.blocks.length !== n || (n === 3 && !saved.partial)) errors.push(`early stop after ${n} rates not saved properly`);
  }
  }

  // ---- newer code on the server: the page says so when you come back to it, and Reload clears it ----
  if (part('newer')) {
  page = await open(1);
  const newer = () => page.evaluate(() => !document.getElementById('newer').hidden);
  if (await newer()) errors.push('newer-version note shown on an up-to-date page');
  let old = true; await page.setRequestInterception(true);
  page.on('request', r => old && r.url().endsWith('api/version') ? r.respond({ contentType: 'application/json', body: '{"version":"next"}' }) : r.continue());
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); await sleep(400);
  if (!await newer()) errors.push('newer version not announced');
  await page.screenshot({ path: `${out}/9-newer.png` });
  old = false; await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('#newer button')]);
  if (await newer()) errors.push('newer-version note still there after Reload');
  }

  // ---- progress, light and dark ----
  if (part('progress')) {
  for (const dark of [false, true]) {
    page = await open(1, dark);
    await page.click('.tabs button[data-view="progress"]'); await sleep(1500);
    if (await page.evaluate(() => [...document.querySelectorAll('#figs figure')].some(f => !f.querySelector('svg')) || /not enough data/i.test(document.getElementById('figs').textContent))) errors.push('empty chart in Progress');
    if (!dark) {
      const see = () => page.evaluate(() => ({ when: document.getElementById('pastWhen').textContent, dots: document.querySelectorAll('#pastSwings circle').length, bad: /NaN|undefined/.test(document.getElementById('past').innerHTML), older: !document.getElementById('older').disabled, newer: !document.getElementById('fresher').disabled }));
      const n = await page.evaluate(async () => (await (await fetch('api/sessions')).json()).filter(s => s.type === 'practice').length), first = await see();
      let at = first, seen = 1; while (at.older && seen < 20) { await page.click('#older'); await sleep(300); at = await see(); seen++; if (at.dots < 5 || at.bad) errors.push('past session chart is wrong'); }
      console.log(`past sessions: ${seen} of ${n}`, JSON.stringify(first));
      if (n < 2) errors.push('progress needs at least two saved practices to step through');
      if (seen !== n || first.newer || first.dots < 5 || first.bad) errors.push('cannot step through every past session');
      for (let i = 1; i < n; i++) await page.keyboard.press('ArrowRight');
      await sleep(400); if ((await see()).newer) errors.push('arrow keys do not step back to the newest session');
    }
    await page.screenshot({ path: `${out}/6-progress-${dark ? 'dark' : 'light'}.png`, fullPage: true });
  }
  }

  console.log('errors:', errors.length ? errors : 'none');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
