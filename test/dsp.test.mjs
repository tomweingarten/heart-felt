// node test/dsp.test.mjs  — checks the DSP against synthetic data with known answers.
import * as D from '../web/dsp.js';
import { SimBody, SIM_RESONANCE } from '../web/sim.js';
import { H10, hrPacket, accPacket } from '../web/h10.js';
import { replay } from '../tools/replay.mjs';

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) fails++; };

// 1. A pure sine HR at 0.1 Hz: coherence near 1, peak at 0.1 Hz, RSA = peak-to-peak.
{
  const beats = []; let t = 0;
  while (t < 120) { const hr = 65 + 6 * Math.sin(2 * Math.PI * 0.1 * t); const rr = 60000 / hr; t += rr / 1000; beats.push({ t, rr }); }
  const hr = D.hrSeries(beats, 40, 104);
  const c = D.coherence(hr);
  ok(Math.abs(c.peakHz - 0.1) < 0.005, `pure sine: peak ${c.peakHz.toFixed(4)} Hz ~ 0.1`);
  ok(c.fraction > 0.85, `pure sine: coherence fraction ${c.fraction.toFixed(2)} > 0.85`);
  const rsa = D.rsaAmplitude(D.hrSeries(beats, 20, 120), 20, 4, 6);
  ok(Math.abs(rsa - 12) < 1.2, `pure sine: RSA ${rsa.toFixed(1)} ~ 12 bpm`);
}

// 2. Random HR (white-ish noise): low coherence.
{
  let s = 7; const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const beats = []; let t = 0;
  while (t < 120) { const hr = 65 + 8 * (r() - 0.5); const rr = 60000 / hr; t += rr / 1000; beats.push({ t, rr }); }
  const c = D.coherence(D.hrSeries(beats, 40, 104));
  ok(c.fraction < 0.35, `noise: coherence fraction ${c.fraction.toFixed(2)} < 0.35`);
}

// 3. Cleaner: missed beat split, extra beat merged, outlier replaced, impossible dropped.
{
  const c = new D.RRCleaner(); const out = [];
  for (let i = 0; i < 8; i++) out.push(...c.push(1000));
  const missed = c.push(2000);
  ok(missed.length === 2 && missed.every(b => b.art && Math.abs(b.rr - 1000) < 1), 'cleaner: missed beat split in two');
  const e1 = c.push(400), e2 = c.push(600);
  ok(e1.length === 0 && e2.length === 1 && e2[0].art && e2[0].rr === 1000, 'cleaner: extra beat merged');
  const o = [...c.push(1400), ...c.push(1000)];
  ok(o.length === 2 && o[0].art && o[0].rr === 1000 && !o[1].art, 'cleaner: lone 40% outlier replaced by the previous beat');
  const d = c.push(150);
  ok(d[0].dropped, 'cleaner: 150 ms dropped');
  const n = c.push(1100);
  ok(n.length === 1 && !n[0].art, 'cleaner: normal 10% change accepted');
}


// 3b. Cleaner re-locks after a sustained real shift in HR (e.g. standing up: 1000 ms -> 700 ms).
{
  const c = new D.RRCleaner();
  for (let i = 0; i < 10; i++) c.push(1000);
  const out = [];
  for (let i = 0; i < 10; i++) out.push(...c.push(700 + (i % 2) * 10));
  const real = out.filter(b => !b.art).length;
  ok(real >= 6, `cleaner: re-locks after a sustained shift (${real}/10 accepted)`);
}


// 3d. Real slowing at the end of an out-breath is kept, not "corrected".
{
  const c = new D.RRCleaner(), cyc = [950, 900, 850, 800, 750, 720, 710, 720, 750, 800, 1090, 1020, 980];
  const raw = [...cyc, ...cyc, ...cyc, ...cyc], out = raw.flatMap(x => c.push(x));
  ok(out.every(b => !b.art) && out.every((b, i) => b.rr === raw[i]), `cleaner: sharp slowing each breath kept (${out.filter(b => b.art).length} corrected)`);
}

// 3e. ArrivalClock and the strap parser: off-nominal sample rate and late packets don't shift the data.
{
  const { H10 } = await import('../web/h10.js');
  for (const hz of [24.5, 25, 26]) {
    let now = 0, worst = 0, k = 0, worstBeat = 0, beat = 0, s = 11; const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const h = new H10({ onAcc: a => a.forEach(x => { k++; if (now > 20) worst = Math.max(worst, Math.abs(x.t - k / hz)); }), onBeat: b => { beat += b.rr / 1000; if (now > 20) worstBeat = Math.max(worstBeat, Math.abs(b.t - beat)); } });
    h.now = () => now;
    for (let f = 1; f * 36 / hz < 600; f++) {
      const v = new DataView(new ArrayBuffer(10 + 36 * 6)), end = f * 36 / hz;
      v.setUint8(0, 2); v.setBigUint64(1, BigInt(Math.round((end + 5000) * 1e9)), true); v.setUint8(9, 1);
      now = end + 0.03 + 0.3 * r() ** 2; h._accData(v);
    }
    let sum = 0, pend = [], tick = 1; now = 0;
    while (sum < 600) {                                  // one packet a second, holding the beats finished since the last
      const rr = Math.round(820 + 150 * Math.sin(sum * .576)); sum += rr / 1024;
      while (sum > tick) { if (pend.length) { const v = new DataView(new ArrayBuffer(2 + 2 * pend.length)); v.setUint8(0, 0x10); pend.forEach((x, i) => v.setUint16(2 + 2 * i, x, true)); now = tick + 0.03 + 0.1 * r(); h._hr(v); pend = []; } tick++; }
      pend.push(rr);
    }
    ok(worst < 0.1 && worstBeat < 0.25, `strap timing at ${hz} Hz over 10 min: chest within ${worst.toFixed(2)} s, beats within ${worstBeat.toFixed(2)} s`);
  }
}

// 3c. Breath size: air per minute vs rest is ~1 for a normal slow-breathing response and flags over-breathing.
{
  const { SimBody } = await import('../web/sim.js');
  for (const [over, lo, hi] of [[1, 0.9, 1.4], [1.8, 1.6, 2.5]]) {
    const b = new SimBody({ seed: 7 }); b.overbreathe = over;
    b.setFree(15); const rest = D.breathing(b.accUntil(0, 60), 0, 60);
    b.setPaced(4.4, 6.5, 60); const paced = D.breathing(b.accUntil(60, 180), 60, 180);
    const r = D.ventRatio(paced, rest.vent);
    ok(r > lo && r < hi, `breath size: overbreathe ${over} -> air/min vs rest ${r.toFixed(2)} in (${lo}, ${hi})`);
  }
}

// 4. Phase: x = sin, y = sin shifted 90 deg later -> x leads by +90.
{
  const fs = 4, f = 0.1, n = 240;
  const x = Float64Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * f * i / fs));
  const y = Float64Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * f * i / fs - Math.PI / 2));
  const p = D.phaseAt(x, y, f);
  ok(Math.abs(p - 90) < 3, `phase: ${p.toFixed(1)} ~ +90`);
}

// 5. Breathing from simulated chest ACC: rate recovered, sign aligned.
{
  const b = new SimBody(); b.setPaced(4.4, 6.6, 0);
  const acc = b.accUntil(0, 120);
  const br = D.breathing(acc, 10, 120);
  ok(Math.abs(br.rate - 60 / 11) < 0.35, `breathing: ${br.rate.toFixed(2)} /min ~ ${(60 / 11).toFixed(2)}`);
  const vol = Float64Array.from({ length: br.series.length }, (_, i) => D.pacerVolume(10 + i / 4, 4.4, 6.6));
  const al = D.alignSign(br.series, vol);
  ok(Math.abs(D.phaseAt(al, vol, 1 / 11)) < 20, 'breathing: aligned series in phase with pacer');
}

// 6. Full assessment on the simulated body: the winner is the rate nearest SIM_RESONANCE.
{
  const body = new SimBody({ seed: 3 }), cleaner = new D.RRCleaner();
  const beats = [], acc = [], blocks = [];
  let t = 0;
  for (const bpm of [6.5, 6.0, 5.5, 5.0, 4.5]) {
    body.setFree(14); for (const r of body.beatsUntil(t + 120)) for (const c of cleaner.push(r.rr)) if (c.rr) beats.push({ t: r.t, rr: c.rr, art: c.art });
    acc.push(...body.accUntil(t, t + 120)); t += 120;
    const { tin, tout } = D.rateToTimes(bpm);
    body.setPaced(tin, tout, t);
    for (const r of body.beatsUntil(t + 120)) for (const c of cleaner.push(r.rr)) if (c.rr) beats.push({ t: r.t, rr: c.rr, art: c.art });
    acc.push(...body.accUntil(t, t + 120));
    blocks.push(D.scoreBlock(beats, t, t + 120, tin, tout, acc));
    t += 120;
  }
  for (const b of blocks) console.log(`   ${b.bpm.toFixed(1)}/min  RSA ${b.rsa.toFixed(1)}  phase ${b.phase.toFixed(0)}  coh ${(b.coherence * 100).toFixed(0)}%  LF ${b.lfPower.toFixed(0)}  peaks ${b.lfPeaks}  breath ${b.breathRate?.toFixed(2)}  art ${(b.artifacts * 100).toFixed(1)}%`);
  const ranked = D.rankBlocks(blocks);
  const nearest = [6.5, 6.0, 5.5, 5.0, 4.5].reduce((a, b) => Math.abs(b - SIM_RESONANCE) < Math.abs(a - SIM_RESONANCE) ? b : a);
  ok(Math.abs(ranked[0].bpm - SIM_RESONANCE) <= 0.26, `assessment: winner ${ranked[0].bpm}/min (resonance ${SIM_RESONANCE}, nearest step ${nearest} or neighbour)`);
  blocks[3].comfort = 'hard'; blocks[2].comfort = 'hard';
  const r2 = D.rankBlocks(blocks);
  ok(r2.every(b => b.bpm !== 5.0 && b.bpm !== 5.5), 'assessment: "hard" rates excluded');
  const mk = (bpm, rsa, phase, comfort) => ({ bpm, rsa, phase, comfort, lfPower: rsa, lfPeaks: 1, coherence: .9 });
  ok(D.rankBlocks([mk(5.5, 19, 5, 'easy'), mk(5, 20, 8, 'ok'), mk(4.5, 10, 40, 'easy')])[0].bpm === 5.5, 'assessment: the easier of two close rates wins');
  ok(D.rankBlocks([mk(5.5, 12, 30, 'easy'), mk(5, 20, 8, 'ok')])[0].bpm === 5, 'assessment: an easy rate with a much smaller swing does not win');
  const gap = beats.filter(b => b.t < 60 || b.t > 90);
  ok(D.scoreBlock(gap, 0, 120, 4, 6, null) === null, 'assessment: a block with the signal lost for 30 s is not scored');
  ok(D.pooledRate([5, 5.5]) === 5.25 && D.pooledRate([6, 5, 5.25]) === 5.25 && D.pooledRate([5]) === 5 && D.pooledRate([]) === null, 'pooled rate is the median of the tests');
}


// One misread beat while the cleaner warms up must not leave HR doubled or halved.
for (const [name, first] of [['extra', [900, 900, 450, 450]], ['missed', [900, 900, 1800]]]) {
  const c = new D.RRCleaner(), o = [];
  for (const r of first.concat(Array.from({ length: 80 }, (_, i) => 900 + 90 * Math.sin(i / 11 * 2 * Math.PI)))) o.push(...c.push(r));
  const l = o.slice(-40);
  ok(l.every(b => b.rr > 780 && b.rr < 1020 && !b.art), `cleaner recovers from an ${name} beat during warm-up`);
}

// 8. H10 delta-compressed ACC frame decodes to the samples it encodes.
{
  const { deltaFrame } = await import('../web/h10.js');
  const samples = [[-1000, 20, 5], [-998, 19, 7], [-1003, 22, 4], [-1001, 20, 5], [-1001, 21, 3]];
  const bytes = [];
  for (const c of samples[0]) { bytes.push(c & 255, (c >> 8) & 255); }
  const w = 4, n = samples.length - 1; bytes.push(w, n);
  let acc = 0, nb = 0; const packed = [];
  for (let s = 1; s < samples.length; s++) for (let c = 0; c < 3; c++) {
    const d = samples[s][c] - samples[s - 1][c];
    for (let k = 0; k < w; k++) { acc |= ((d >> k) & 1) << nb; nb++; if (nb === 8) { packed.push(acc); acc = 0; nb = 0; } }
  }
  if (nb) packed.push(acc);
  bytes.push(...packed);
  const out = deltaFrame(new DataView(new Uint8Array(bytes).buffer), 0, 16);
  ok(out.length === samples.length && out.every((o, i) => o.x === samples[i][0] && o.y === samples[i][1] && o.z === samples[i][2]), `delta frame: ${out.length} samples decoded exactly`);
}

// 9. Breath trace: follows the true breath whichever way the strap sits, keeps its lock, refuses noise.
{
  const { tin, tout } = D.rateToTimes(5.5), pacer = { t0: 0, tin, tout };
  const corr = (tr) => { const r = D.detrend(Float64Array.from(tr.v, (_, i) => D.pacerVolume(tr.t0 + (i + .5) / tr.fs, tin, tout))), v = D.detrend(tr.v); let ab = 0, a = 0, b = 0; v.forEach((x, i) => { ab += x * r[i]; a += x * x; b += r[i] * r[i]; }); return ab / Math.sqrt(a * b); };
  const body = new SimBody({ seed: 5 }); body.setPaced(tin, tout, 0);
  const a = body.accUntil(0, 90), flip = a.map(s => ({ t: s.t, x: s.x, y: s.z, z: -s.y }));
  const c1 = corr(D.breathTrace(a, 25, 90, pacer)), c2 = corr(D.breathTrace(flip, 25, 90, pacer));
  ok(c1 > .95 && c2 > .95, `breath trace matches the true breath (r ${c1.toFixed(2)}, strap reversed ${c2.toFixed(2)})`);
  ok(D.breathTrace(a, 0, 15, pacer) === null, 'breath trace: nothing drawn before 20 s');
  const anti = D.breathTrace(a, 25, 90, { ...pacer, t0: (tin + tout) / 2 }, { axis: 'y', sign: -1 });
  ok(anti.lock.sign === -1 && corr(anti) > .95, 'breath trace: locked direction survives breathing against the guide');
  const still = a.map(s => ({ t: s.t, x: 2 * body.gauss(), y: 2 * body.gauss(), z: 2 * body.gauss() }));
  ok(D.breathTrace(still, 25, 90, pacer) === null, 'breath trace: no line from sensor noise');
}

// 10. "Feel it first" minutes
{
  const on = mins => { let n = 0, last = 0; for (let p = 0; p < mins * 60; p++) if (D.feelAt(p, mins * 60)) { n++; last = p; } return [n / 60, mins * 60 - last - 1]; };
  ok(on(5)[0] === 1 && on(10)[0] === 3 && on(15)[0] === 4, `feel it first: ${[5, 10, 15].map(m => on(m)[0]).join(' / ')} min in 5 / 10 / 15 min sessions`);
  ok([5, 10, 15].every(m => on(m)[1] >= 30), 'feel it first: always time to look afterwards');
}

// Air per minute: one fidget or a turn of the body in the resting minute must not change the ratio much.
{
  const chest = (rate, amp, { dir = [1, 0, 0], fidget = 0, restless = false } = {}) => {
    let s = 11; const r = () => (s = (s * 16807) % 2147483647) / 2147483647 - 0.5, o = [];
    for (let t = 0; t < 60; t += 0.04) {
      let v = amp * Math.sin(2 * Math.PI * rate / 60 * t);
      if (fidget && t > 25 && t < 29) v += fidget * Math.sin(Math.PI * (t - 25) / 4);
      if (restless) v += 60 * Math.sin(t * t / 9) * (Math.sin(t / 3) > 0 ? 1 : 0);
      o.push({ t, x: v * dir[0] + r(), y: v * dir[1] + r(), z: v * dir[2] + r() });
    }
    return D.breathing(o, 10, 60);
  };
  const over = chest(5.5, 40), still = chest(12, 10), want = 5.5 * 40 / 120;
  const near = (rest, name) => { const q = D.ventRatio(over, rest.vent); ok(rest.steady && Math.abs(q / want - 1) < 0.15, `air vs rest: ${name} ${q.toFixed(2)} ~ ${want.toFixed(2)}`); };
  near(still, 'still'); near(chest(12, 10, { fidget: 40 }), 'one fidget at rest'); near(chest(12, 10, { dir: [.6, .64, .48] }), 'body turned');
  near(chest(18, 6.67), 'fast rest breathing');
  ok(!chest(12, 10, { restless: true }).steady, 'air vs rest: a restless minute is not a baseline');
}

// Resting rate: uneven breaths split the spectrum into rival peaks; the typical breath length doesn't care.
{
  const lens = [6, 6.8, 4.4, 6.4, 7.2, 4.2, 6.6, 6, 4.8, 6.9, 6.2], acc = []; let t = 0;
  for (const len of lens) { for (let k = 0; k < len * 25; k++) acc.push({ t: t + k / 25, x: 0, y: 0, z: 10 * Math.cos(2 * Math.PI * k / 25 / len) }); t += len; }
  const got = [50, 53, 56, 60].map(e => D.breathing(acc, 5, e).perMin);
  ok(got.every(x => Math.abs(x - 60 / 6.2) < 0.8), `resting rate: uneven breaths read ${got.map(x => x.toFixed(1))} ~ 9.7`);
}

// Signal gaps: a dropout is found, and leaves the swing and HRV as they were.
{
  const beats = []; let t = 0;
  while (t < 300) { const rr = 60000 / (65 + 10 * Math.sin(2 * Math.PI * t / 10)); t += rr / 1000; beats.push({ t, rr }); }
  const cut = beats.filter(b => b.t < 100 || b.t > 160), g = D.beatGaps(cut, 30, 290);
  ok(D.beatGaps(beats, 30, 290).length === 0, 'gaps: none in a full recording');
  ok(g.length === 1 && Math.abs(g[0][1] - g[0][0] - 60) < 2.5, `gaps: 60 s dropout found (${g.map(x => (x[1] - x[0]).toFixed(1))})`);
  ok(D.beatGaps(cut.filter(b => b.t < 100), 30, 290).length === 1, 'gaps: signal that never comes back');
  const a = D.rsaAmplitude(D.hrSeries(beats, 30, 290), 30, 4, 6), b = D.rsaAmplitude(D.hrSeries(cut, 30, 290), 30, 4, 6, D.FS, g);
  ok(Math.abs(a - b) < 0.5, `gaps: swing ${b.toFixed(1)} with a dropout ~ ${a.toFixed(1)} without`);
  ok(Math.abs(D.rmssd(cut) / D.rmssd(beats) - 1) < 0.05, 'gaps: HRV unchanged by a dropout');
  const alt = Array.from({ length: 40 }, (_, i) => ({ t: i, rr: 1000 + (i % 2) * 20 + i * 5, art: i === 20 }));
  ok(Math.abs(D.rmssd(alt) - Math.sqrt((19 * 25 ** 2 + 18 * 15 ** 2) / 37)) < 1, 'HRV: beats either side of a corrected one are not compared');
}

// Recording: replaying the packets, with late arrivals and a reconnect, gives exactly what the page had.
{
  const body = new SimBody({ seed: 5, artifacts: 0.05 }), live = { beats: [], acc: [] }, packets = [], cleaner = new D.RRCleaner(); let at = 0;
  const strap = new H10({ onBeat: b => live.beats.push(...D.cleanBeats(cleaner, b)), onAcc: s => live.acc.push(...s),
    onPacket: (k, v) => packets.push([Math.round(at * 1000) / 1000, k, v ? Buffer.from(new Uint8Array(v.buffer)).toString('base64') : '']) });
  strap.now = () => Math.round(at * 1000) / 1000;
  const send = (k, v) => { strap.onPacket(k, v); k === 'open' ? strap._resetClocks() : k === 'hr' ? strap._hr(v) : strap._accData(v); };
  send('open');
  for (let t = 1; t < 120; t++) {
    if (t === 60) send('open');
    at = t + 0.3 * Math.abs(Math.sin(t * 7));
    for (const b of body.beatsUntil(t)) if (t < 50 || t > 60) send('hr', hrPacket(b.rr));
    const a = body.accUntil(t - 1, t); if (t < 50 || t > 60) send('acc', accPacket(a));
  }
  const got = replay({ packets });
  ok(live.beats.length > 80 && JSON.stringify(got.beats) === JSON.stringify(live.beats), `recording: ${got.beats.length} beats replay exactly`);
  ok(live.acc.length > 2500 && JSON.stringify(got.acc) === JSON.stringify(live.acc), `recording: ${got.acc.length} chest samples replay exactly`);
}

// Late beats: the delay is found from the jolts, is refused when nothing stands out, and is taken out of the phase.
{
  const body = new SimBody({ seed: 9 }); body.setPaced(4.8, 7.2, 0);
  const beats = body.beatsUntil(130), acc = body.accUntil(0, 130), late = beats.map(b => ({ ...b, t: b.t + 1.8 }));
  const d = D.beatDelay(late, acc, 0, 120);
  ok(Math.abs(d - 1.8) < 0.08, `late beats: ${d?.toFixed(2)} s ~ 1.8`);
  ok(D.beatDelay(late, acc.map(s => ({ ...s, z: 30 })), 0, 120) === null, 'late beats: no jolts, no answer');
  const even = Array.from({ length: 140 }, (_, i) => ({ t: i, rr: 1000 })), tick = acc.map(s => ({ ...s, z: 30 + (s.t % 1 < 0.04 ? 14 : 0) }));
  ok(D.beatDelay(even, tick, 0, 120) === null, 'late beats: a perfectly even pulse is ambiguous, no answer');
  ok(Math.abs(D.beatDelay([...late, { t: 119.6, rr: 900 }].sort((a, b) => a.t - b.t), acc, 0, 120) - 1.8) < 0.08, 'late beats: one on the very edge of the window does no harm');
  const p = (b, l) => D.scoreBlock(b, 0, 120, 4.8, 7.2, acc, l).phase, want = p(beats, 0);
  ok(Math.abs(p(late, d) - want) < 5 && Math.abs(p(late, 0) - want) > 45, `late beats: phase ${p(late, d).toFixed(0)} ~ ${want.toFixed(0)}, uncorrected ${p(late, 0).toFixed(0)}`);
}

// A second bump during each exhale is not a second breath, and really breathing twice per guide still shows.
{
  const chest = f => Array.from({ length: 1500 }, (_, i) => { const t = i / 25; return { t, x: f(t), y: 0, z: 0 }; }), w = 2 * Math.PI / 12;
  const bump = D.breathing(chest(t => -20 * Math.cos(w * t) - 20 * Math.cos(2 * w * t)), 5, 60, 4, 12), plain = D.breathing(chest(t => -20 * Math.cos(w * t)), 5, 60, 4, 12);
  ok(Math.abs(bump.perMin - 5) < 0.4 && Math.abs(bump.rate - 5) < 0.6, `exhale bump: ${bump.perMin.toFixed(1)} / min ~ 5`);
  ok(Math.abs(plain.size - 40) < 2, `paced breath size ${plain.size.toFixed(1)} ~ 40, not shrunk by smoothing`);
  const twice = D.breathing(chest(t => -20 * Math.cos(2 * w * t)), 5, 60, 4, 12);
  ok(Math.abs(twice.perMin - 10) < 0.6, `breathing twice per guide: ${twice.perMin.toFixed(1)} / min ~ 10`);
}

// Not following the pacer: fast breathing is read as fast, not smoothed away.
for (const r of [12, 16, 18, 22]) {
  const q = D.breathing(Array.from({ length: 1500 }, (_, i) => ({ t: i / 25, x: 20 * Math.sin(2 * Math.PI * r / 60 * i / 25), y: 0, z: 0 })), 5, 60, 4, 12);
  ok(Math.abs(q.perMin - r) < 1.2 && Math.abs(q.rate - r) < 0.6, `breathing ${r} / min on a 5 / min guide reads ${q.perMin.toFixed(1)}`);
}

// A short dropout in a rate test: scored on the unbroken part, and the numbers hold.
{
  const body = new SimBody({ seed: 4, artifacts: 0 }); body.setPaced(4.8, 7.2, 0);
  const beats = body.beatsUntil(121), whole = D.scoreBlock(beats, 0, 120, 4.8, 7.2, null), cut = (a, b) => D.scoreBlock(beats.filter(x => x.t < a || x.t > b), 0, 120, 4.8, 7.2, null), c = cut(45, 53);
  ok(Math.abs(c.rsa - whole.rsa) < 1.5 && Math.abs(c.phase - whole.phase) < 6, `rate test: 8 s dropout, swing ${c.rsa.toFixed(1)} ~ ${whole.rsa.toFixed(1)}, phase ${c.phase.toFixed(0)} ~ ${whole.phase.toFixed(0)}`);
  ok(cut(70, 78) === null, 'rate test: no unbroken minute, no score');
}

// 7. rateToTimes
{
  const { tin, tout } = D.rateToTimes(5.5);
  ok(Math.abs(60 / (tin + tout) - 5.5) < 0.05, `rateToTimes(5.5) -> ${tin}/${tout}`);
}

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
