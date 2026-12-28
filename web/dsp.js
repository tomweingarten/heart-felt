// Signal processing for HRV biofeedback. Pure functions, no DOM: runs in the browser and in node tests.
//
// Conventions
//   beat  = {t: seconds (time the beat ended), rr: ms, art: bool (corrected)}
//   HR series = instantaneous HR (bpm) resampled evenly at FS Hz
//   pacer phase: 0 at the start of an inhale; "volume" rises 0->1 over the inhale, falls 1->0 over the exhale

export const FS = 4;               // Hz, resampling rate for the HR series
export const COH_WINDOW = 64;      // s, McCraty & Shaffer 2015

// ---------- RR cleaning (streaming) ----------
// Slow breathing legitimately swings HR by 15-25 bpm within a breath, so beats are judged against the
// PREVIOUS accepted beat (successive change), not a long median: real RSA changes beat-to-beat by a few %,
// artifacts jump.
//   * physiologically impossible (<300 or >2000 ms)                 -> dropped
//   * ~2x the previous beat (a missed beat)                         -> split into two halves
//   * short, and the next beat is short too, summing to ~previous   -> merged (an extra beat; held one beat)
//   * a jump > max(22 %, 4x the recent typical change)              -> held one beat, then:
//       longer, and the next beat stays long too                    -> real, both kept. At the end of a slow
//         out-breath the heart can slow by 30-40 % within one beat
//       otherwise                                                   -> replaced by the previous beat
// Every corrected beat is flagged art:true so the session can report its artifact rate.
export class RRCleaner {
  constructor() { this.prev = null; this.diffs = []; this.held = null; this.warm = 0; this.fixes = 0; }
  typicalChange() {                                   // median |successive change| of recent beats, ms
    const a = [...this.diffs].sort((x, y) => x - y);
    return a.length ? a[a.length >> 1] : 0;
  }
  // Splitting or merging three times in a row means the reference beat is wrong (a misread beat while warming up),
  // not the strap: without this, HR would stay doubled or halved for the whole session.
  relock(rr) {
    if (++this.fixes < 3) return false;
    this.fixes = 0; this.diffs = []; this.rejects = []; this.prev = rr; return true;
  }
  accept(rr) {
    if (this.prev != null) { this.diffs.push(Math.abs(rr - this.prev)); if (this.diffs.length > 21) this.diffs.shift(); }
    this.prev = rr; this.warm++;
  }
  // returns an array of {rr, art} (dropped beats come back as {rr:null, dropped:true})
  push(rr) {
    if (rr < 300 || rr > 2000) return [{ rr: null, art: true, dropped: true }];
    const out = [];
    if (this.held !== null) {
      const h = this.held, p = this.prev; this.held = null;
      if (h < p) {                                    // short: was it an extra beat?
        if (Math.abs(h + rr - p) / p < 0.2) {
          if (this.relock(rr)) return [{ rr: h, art: false }, { rr, art: false }];
          out.push({ rr: h + rr, art: true }); this.accept(h + rr); return out; }
      } else if (rr >= h * 0.8 && rr <= h * 1.4) {    // long: the heart really did slow down
        this.rejects = []; this.fixes = 0; this.accept(h); this.accept(rr);
        return [{ rr: h, art: false }, { rr, art: false }];
      }
      out.push(...this._classify(h));
    }
    if (this.warm < 3) { this.accept(rr); out.push({ rr, art: false }); return out; }
    const p = this.prev, missed = rr > p * 1.6 && Math.abs(rr - 2 * p) / p < 0.35;
    if (rr < p * 0.75 || (!missed && rr - p > this.limit())) { this.held = rr; return out; }   // decide when the next beat arrives
    return out.concat(this._classify(rr));
  }
  limit() { return Math.max(0.22 * this.prev, 4 * this.typicalChange()); }
  _classify(rr) {
    const p = this.prev;
    if (rr > p * 1.6 && Math.abs(rr - 2 * p) / p < 0.35) {
      if (this.relock(rr)) return [{ rr, art: false }];
      this.accept(rr / 2); this.accept(rr / 2);
      return [{ rr: rr / 2, art: true }, { rr: rr / 2, art: true }];
    }
    if (Math.abs(rr - p) > this.limit()) {
      // Re-lock: three rejected beats in a row that agree with each other (within 10 %) are a real shift
      // in heart rate (standing up, a startle), not noise. Accept them instead of rejecting forever.
      this.rejects = (this.rejects || []).concat(rr).slice(-3);
      const r = this.rejects;
      if (r.length === 3 && Math.max(...r) / Math.min(...r) < 1.1) {
        this.rejects = []; this.diffs = []; this.prev = rr; return [{ rr, art: false }];
      }
      return [{ rr: p, art: true }];
    }
    this.rejects = []; this.fixes = 0;
    this.accept(rr); return [{ rr, art: false }];
  }
}

// One beat from the strap in, 0-3 cleaned beats out, oldest first. A push can return several (a split or held one):
// the last ends when this beat did, the others before it.
export function cleanBeats(cleaner, b) {
  let t = b.t;
  return cleaner.push(b.rr).filter(c => c.rr).reverse().map(c => { const x = { t, rr: Math.round(c.rr), art: c.art }; t -= c.rr / 1000; return x; }).reverse();
}

// ---------- strap time -> page time ----------
// Data can arrive late but never early, so the smallest (arrival - strap time) seen lately is the true offset between
// the two clocks; anything above it is Bluetooth or batching delay. Keeps a 30 s window so slow clock drift is followed.
export class ArrivalClock {
  constructor(window = 30) { this.window = window; this.seen = []; }
  offset(strapT, arrival) {
    const d = arrival - strapT, s = this.seen;
    s.push({ at: arrival, d });
    while (s[0].at < arrival - this.window) s.shift();
    let lo = Infinity; for (const x of s) lo = Math.min(lo, x.d);
    // Strap time jumped back (beats lost while the signal was out): five in a row over 1 s late means start again.
    if (s.length >= 5 && s.slice(-5).every(x => x.d > lo + 1)) { this.seen = s.slice(-5); lo = Math.min(...this.seen.map(x => x.d)); }
    return lo;
  }
}

// ---------- how late the beats are ----------
// The strap reports a heartbeat well after it happens (about 1.8 s on an H10), while chest samples arrive almost at once.
// Each beat also jolts the accelerometer, so sliding the beats back until they sit on the jolts measures the difference.
// Returns seconds to subtract from beat times, or null when no single delay stands out (a very even pulse fits one beat
// early or late just as well, and movement hides the jolts).
export function beatDelay(beats, acc, t0, t1) {
  const STEP = 0.04, LO = -0.4, HI = 4, m = Math.ceil((t1 - t0) / STEP), jolt = new Float32Array(m).fill(NaN);
  for (let i = 2; i < acc.length - 2; i++) {
    const k = Math.floor((acc[i].t - t0) / STEP + 1e-6); if (k < 0 || k >= m) continue;
    let e = 0; for (const ax of ['x', 'y', 'z']) { const d = acc[i][ax] - (acc[i - 2][ax] + acc[i - 1][ax] + acc[i + 1][ax] + acc[i + 2][ax]) / 4; e += d * d; }
    jolt[k] = Math.sqrt(e);
  }
  const got = [...jolt].filter(x => x === x).sort((a, b) => a - b), bt = beats.filter(b => !b.art && b.t >= t0 + HI && b.t <= t1 + LO).map(b => b.t);
  if (bt.length < 30 || got.length < m * 0.7) return null;
  const top = 3 * got[Math.floor(got.length * 0.9)], fit = [];        // one knock on the strap mustn't outvote the heart
  for (let L = LO; L <= HI + 1e-9; L += STEP) {
    let s = 0, c = 0; for (const t of bt) { const v = jolt[Math.floor((t - L - t0) / STEP + 1e-6)]; if (Number.isFinite(v)) { s += Math.min(v, top); c++; } }
    fit.push(c ? s / c : 0);
  }
  const sm = fit.map((v, i) => ((fit[i - 1] ?? v) + v + (fit[i + 1] ?? v)) / 3), mean = sm.reduce((a, b) => a + b, 0) / sm.length;
  const k = sm.indexOf(Math.max(...sm)), rival = Math.max(...sm.filter((_, i) => Math.abs(i - k) * STEP > 0.4));
  if (k <= 0 || k === sm.length - 1 || sm[k] < 1.15 * mean || sm[k] - mean < 1.25 * (rival - mean)) return null;
  return LO + k * STEP;
}

export const BEATS_LATE = 1.8;         // s, as measured on an H10; used until a session has its own measurement

// ---------- signal gaps ----------
// Stretches of [t0, t1] with no heartbeats for over 3 s: [[from, to], ...]. hrSeries draws a straight line across
// them, which reads as "no swing", so anything measured from the series has to leave them out.
export function beatGaps(beats, t0, t1) {
  const out = []; let prev = t0;
  for (const b of beats) {
    if (!b.rr || b.t < t0) continue;
    if (b.t > t1) break;
    const from = b.t - b.rr / 1000;
    if (from - prev > 3) out.push([prev, from]);
    prev = b.t;
  }
  if (t1 - prev > 3) out.push([prev, t1]);
  return out;
}

// ---------- resampling ----------
// Instantaneous HR, placed at the MIDDLE of each RR interval (placing it at the beat that ends the interval
// delays the series by ~0.5 s, which biases phase by ~15 deg at 5.5 breaths/min), linearly interpolated
// onto an even grid [t0, t1).
export function hrSeries(beats, t0, t1, fs = FS) {
  const pts = beats.filter(b => b.rr).map(b => [b.t - b.rr / 2000, 60000 / b.rr]);
  const n = Math.max(0, Math.floor((t1 - t0) * fs));
  const out = new Float64Array(n);
  if (pts.length < 2 || n === 0) return null;
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = t0 + i / fs;
    while (j < pts.length - 2 && pts[j + 1][0] < t) j++;
    const [ta, ya] = pts[j], [tb, yb] = pts[j + 1];
    if (t <= ta) out[i] = ya; else if (t >= tb) out[i] = yb;
    else out[i] = ya + (yb - ya) * (t - ta) / (tb - ta);
  }
  return out;
}

export function detrend(x) {
  const n = x.length, y = new Float64Array(n);
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sx += i; sy += x[i]; sxx += i * i; sxy += i * x[i]; }
  const b = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1), a = (sy - b * sx) / n;
  for (let i = 0; i < n; i++) y[i] = x[i] - (a + b * i);
  return y;
}

// ---------- spectrum ----------
function fft(re, im) {                       // in-place radix-2
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

// Hann-windowed periodogram, zero-padded to nfft. Returns {f, p} (one-sided, arbitrary units: only ratios are used).
export function spectrum(x, fs = FS, nfft = 1024) {
  const y = detrend(x), n = y.length;
  while (nfft < n) nfft <<= 1;
  const re = new Float64Array(nfft), im = new Float64Array(nfft);
  for (let i = 0; i < n; i++) re[i] = y[i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
  fft(re, im);
  const half = nfft / 2, f = new Float64Array(half), p = new Float64Array(half);
  for (let k = 0; k < half; k++) { f[k] = k * fs / nfft; p[k] = (re[k] * re[k] + im[k] * im[k]) / n; }
  return { f, p };
}

// Coherence after McCraty & Shaffer 2015: find the highest peak in 0.04-0.26 Hz, integrate a 0.030 Hz band
// around it, compare with the total power 0.0033-0.4 Hz.
//   ratio    = peak / (total - peak)   (their coherence ratio)
//   fraction = peak / total            (what the UI shows: "share of your heart-rate variation that follows one rhythm")
export function coherence(hr, fs = FS) {
  if (!hr || hr.length < fs * 30) return null;
  const { f, p } = spectrum(hr, fs);
  let kmax = -1;
  for (let k = 0; k < f.length; k++) if (f[k] >= 0.04 && f[k] <= 0.26 && (kmax < 0 || p[k] > p[kmax])) kmax = k;
  let peak = 0, total = 0, lf = 0, peaks = 0;
  for (let k = 0; k < f.length; k++) {
    if (f[k] < 0.0033 || f[k] > 0.4) continue;
    total += p[k];
    if (Math.abs(f[k] - f[kmax]) <= 0.015) peak += p[k];
    if (f[k] >= 0.04 && f[k] < 0.15) lf += p[k];
  }
  // count distinct LF peaks above 25 % of the max (Shaffer & Meehan: a single clean peak is a resonance sign)
  for (let k = 1; k < f.length - 1; k++)
    if (f[k] >= 0.04 && f[k] < 0.15 && p[k] > p[k - 1] && p[k] >= p[k + 1] && p[k] > 0.25 * p[kmax]) peaks++;
  if (total <= 0) return null;
  return { peakHz: f[kmax], ratio: peak / Math.max(total - peak, 1e-9), fraction: peak / total, lfPower: lf, totalPower: total, lfPeaks: peaks };
}

// ---------- time-domain ----------
export function rmssd(beats) {
  // Only beats that really followed each other: not across a corrected beat, nor across a gap in the signal.
  const b = beats.filter(x => x.rr); let s = 0, n = 0;
  for (let i = 1; i < b.length; i++) {
    if (b[i].art || b[i - 1].art || b[i].t - b[i].rr / 1000 - b[i - 1].t > 1) continue;
    s += (b[i].rr - b[i - 1].rr) ** 2; n++;
  }
  return n < 9 ? null : Math.sqrt(s / n);
}
export function meanHR(beats) {
  const r = beats.filter(b => b.rr).map(b => b.rr);
  return r.length ? 60000 / (r.reduce((a, b) => a + b, 0) / r.length) : null;
}

// ---------- pacer ----------
// Lung-volume proxy for the pacer at time t (s since the pacer started): smooth cosine ease, 0..1.
export function pacerVolume(t, tin, tout) {
  const cyc = tin + tout, p = ((t % cyc) + cyc) % cyc;
  const k = p < tin ? p / tin : 1 - (p - tin) / tout;
  return 0.5 - 0.5 * Math.cos(Math.PI * k);
}

// Breath-by-breath HR swing (max - min HR inside each full pacer cycle) — "RSA amplitude", the number people feel.
// hr: series sampled at fs starting at t0 (pacer time). Returns the mean over complete cycles; cycles touching a gap
// (beatGaps, in pacer time) are left out.
export function rsaAmplitude(hr, t0, tin, tout, fs = FS, gaps = []) {
  const s = breathSwings(hr, t0, tin, tout, fs, gaps);
  return s.length ? s.reduce((a, b) => a + b.v, 0) / s.length : null;
}
// The same, one breath at a time: [{t: middle of the breath in pacer time, v: bpm}].
export function breathSwings(hr, t0, tin, tout, fs = FS, gaps = []) {
  if (!hr) return [];
  hr = detrend(hr);                                       // a slow drift across the window would inflate max - min
  const cyc = tin + tout, t1 = t0 + hr.length / fs;
  const swings = [];
  for (let c = Math.ceil(t0 / cyc) * cyc; c + cyc <= t1 + 1e-9; c += cyc) {
    if (gaps.some(([p, q]) => p < c + cyc && q > c)) continue;
    const a = Math.round((c - t0) * fs), b = Math.round((c + cyc - t0) * fs);
    let lo = Infinity, hi = -Infinity;
    for (let i = a; i < b && i < hr.length; i++) { lo = Math.min(lo, hr[i]); hi = Math.max(hi, hr[i]); }
    if (hi > lo) swings.push({ t: c + cyc / 2, v: hi - lo });
  }
  return swings;
}

// Phase of x relative to y at frequency fHz (degrees, -180..180, positive = x leads y),
// from the Fourier component at that frequency. Use whole cycles for an unbiased estimate.
export function phaseAt(x, y, fHz, fs = FS) {
  const n = Math.min(x.length, y.length);
  const cycles = Math.floor(n / fs * fHz), m = Math.round(cycles / fHz * fs);
  if (cycles < 2) return null;
  const xd = detrend(x.subarray ? x.subarray(n - m, n) : x.slice(n - m, n));
  const yd = detrend(y.subarray ? y.subarray(n - m, n) : y.slice(n - m, n));
  let xr = 0, xi = 0, yr = 0, yi = 0;
  for (let i = 0; i < m; i++) {
    const a = 2 * Math.PI * fHz * i / fs, c = Math.cos(a), s = Math.sin(a);
    xr += xd[i] * c; xi -= xd[i] * s; yr += yd[i] * c; yi -= yd[i] * s;
  }
  let d = (Math.atan2(xi, xr) - Math.atan2(yi, yr)) * 180 / Math.PI;
  while (d > 180) d -= 360; while (d <= -180) d += 360;
  return d;
}

// ---------- breathing from the chest accelerometer ----------
// One axis on an even grid: box-average the samples falling in each bin, hold the last value otherwise.
function binAxis(acc, ax, t0, n, fs) {
  const s = new Float64Array(n); let j = 0;
  for (let i = 0; i < n; i++) {
    const ta = t0 + i / fs, tb = ta + 1 / fs; let sum = 0, cnt = 0;
    while (j < acc.length && acc[j].t < tb) { if (acc[j].t >= ta) { sum += acc[j][ax]; cnt++; } j++; }
    s[i] = cnt ? sum / cnt : (i ? s[i - 1] : acc[0][ax]);
  }
  return s;
}
function breathShare(x, fs) {                 // share of the movement that is at breathing speeds (0.05-0.7 Hz)
  const { f, p } = spectrum(x, fs); let band = 0, all = 0;
  for (let q = 1; q < f.length; q++) { all += p[q]; if (f[q] >= 0.05 && f[q] <= 0.7) band += p[q]; }
  return { band, share: all ? band / all : 0 };
}

// Chest movement as a line to draw over the breath guide: {t0, fs, v: 0..1 (5th-95th percentile), lock} or null.
// Which axis moves, and which way is "in", depends on how the strap sits: both are worked out from the first 20+ s
// of paced breathing (best match to the guide within +-2 s) and then kept in `lock`, so the line can't flip midway.
// Returns null when nothing matches the guide yet or the signal is mostly not breathing: better no line than a false one.
export function breathTrace(acc, t0, t1, pacer, lock = null, fs = FS) {
  const n = Math.floor((t1 - t0) * fs);
  if (!acc || acc.length < 50 || n < fs * 20) return null;
  let best = null;
  for (const ax of lock ? [lock.axis] : ['x', 'y', 'z']) {
    const d = detrend(binAxis(acc, ax, t0, n, fs)), q = breathShare(d, fs);
    if (!best || q.band > best.band) best = { ax, d, ...q };
  }
  if (best.share < 0.5) return null;
  const s = best.d.map((_, i) => { let a = 0, c = 0; for (let k = Math.max(0, i - 2); k <= Math.min(n - 1, i + 2); k++) { a += best.d[k]; c++; } return a / c; });
  if (!lock) {
    let r = 0;
    for (let lag = -2; lag <= 2; lag += 0.25) {
      const ref = detrend(Float64Array.from({ length: n }, (_, i) => pacerVolume(t0 + i / fs - lag - pacer.t0, pacer.tin, pacer.tout)));
      let ab = 0, aa = 0, bb = 0; for (let i = 0; i < n; i++) { ab += s[i] * ref[i]; aa += s[i] * s[i]; bb += ref[i] * ref[i]; }
      const c = ab / Math.sqrt(aa * bb || 1); if (Math.abs(c) > Math.abs(r)) r = c;
    }
    if (Math.abs(r) < 0.6) return null;
    lock = { axis: best.ax, sign: Math.sign(r) };
  }
  const v = s.map(x => x * lock.sign), o = [...v].sort((a, b) => a - b), lo = o[Math.floor(n * .05)], hi = o[Math.floor(n * .95)];
  return { t0, fs, lock, v: v.map(x => (x - lo) / (hi - lo || 1)) };
}

// "Feel it first": the last minute of every three is done without the heart line. p, total: paced seconds.
// Never starts one that would leave less than 30 s to look at the line afterwards.
export function feelAt(p, total) {
  return p >= 0 && p % 180 >= 120 && Math.floor(p / 180) * 180 + 210 <= total;
}

// acc: [{t, x, y, z}] at any rate. Picks the axis that moves most in the breathing band, resamples to fs.
// Returns {rate (breaths/min), series, t0} or null. Sign is unknown (strap orientation): callers align it.
// cycle: seconds per breath of the pacer, when there is one. The chest can settle with a second small bump during a long
// exhale; without this it counts as another breath and doubles the air per minute.
export function breathing(acc, t0, t1, fs = FS, cycle = 0) {
  if (!acc || acc.length < 50) return null;
  const n = Math.floor((t1 - t0) * fs);
  if (n < fs * 20) return null;
  let prev = t0;                              // chest signal lost for part of the window: no number rather than a wrong one
  for (const s of acc) if (s.t >= t0 && s.t <= t1) { if (s.t - prev > 4) return null; prev = s.t; }
  if (t1 - prev > 4) return null;
  const pick = cycle => { let best = null; for (const ax of ['x', 'y', 'z']) {
    const s = binAxis(acc, ax, t0, n, fs);
    const { f, p } = spectrum(calm(s, cycle, fs), fs);
    let k = -1, band = 0;
    for (let q = 0; q < f.length; q++) if (f[q] >= 0.05 && f[q] <= 0.7) { band += p[q]; if (k < 0 || p[q] > p[k]) k = q; }
    if (!best || band > best.band) best = { band, rate: f[k] * 60, series: s };
  } return best; };
  let best = pick(0);
  if (cycle && best.rate > 2.5 * 60 / cycle) cycle = 0;  // far too fast for a bump: not following the pacer, and smoothing would hide it
  if (cycle) best = pick(cycle);
  return { rate: best.rate, series: best.series, t0, ...breathSize(acc, t0, n, fs, cycle) };
}
// Average over a third of a paced breath: keeps the breath, flattens anything twice as fast.
function calm(s, cycle, fs) {
  const h = Math.round(cycle * fs / 6); if (!h) return s;
  return s.map((_, i) => { let a = 0, c = 0; for (let k = Math.max(0, i - h); k <= Math.min(s.length - 1, i + h); k++) { a += s[k]; c++; } return a / c; });
}

// Air per minute from chest movement, breath by breath: {size, perMin, vent, steady}; size and vent in arbitrary units.
// perMin is the rate to use at rest: uneven breaths give the spectrum several near-equal peaks, and `rate` picks one of them.
// Built so the resting minute can be trusted as a baseline:
//   * size and length are MEDIANS over breaths, so one fidget doesn't count (it used to hide over-breathing);
//   * a breath's size is how far the chest moved in all three axes together, so turning the body doesn't change it.
// steady: enough breaths, most of them alike. A restless minute isn't, and must not become the baseline.
// Comparable only within one session: the strap never sits quite the same way twice.
function breathSize(acc, t0, n, fs, cycle) {
  const none = { size: null, perMin: null, vent: null, steady: false }, mid = a => [...a].sort((x, y) => x - y)[a.length >> 1];
  const axes = ['x', 'y', 'z'].map(ax => { const s = binAxis(acc, ax, t0, n, fs); return s.map((v, i) => (s[Math.max(0, i - 1)] + v + s[Math.min(n - 1, i + 1)]) / 3); });
  let best = null;
  for (const raw of axes) {
    const s = calm(raw, cycle, fs), h = Math.round(cycle * fs / 6);
    // Typical movement within 8 s; a turn has to be a good part of that to count as a breath.
    const spans = []; for (let i = 0; i + 8 * fs <= n; i += fs) { const w = s.subarray(i, i + 8 * fs); spans.push(Math.max(...w) - Math.min(...w)); }
    const need = 0.4 * mid(spans); if (!(need > 0)) continue;
    const turns = []; let hi = 0, lo = 0, dir = 0;       // alternating peaks and troughs
    for (let i = 1; i < n; i++) {
      if (s[i] > s[hi]) hi = i; if (s[i] < s[lo]) lo = i;
      if (dir >= 0 && s[hi] - s[i] > need) { turns.push(hi); dir = -1; lo = i; }
      else if (dir <= 0 && s[i] - s[lo] > need) { turns.push(lo); dir = 1; hi = i; }
    }
    turns.shift();                                       // the first may be the edge of the window, not a turn
    if (turns.length < 5) continue;
    if (h) for (let k = 0; k < turns.length; k++) {      // smoothing shrinks and shifts the turns: measure at the real ones
      const up = k ? s[turns[k]] > s[turns[k - 1]] : s[turns[0]] > s[turns[1]]; let m = turns[k];
      for (let i = Math.max(0, turns[k] - h); i <= Math.min(n - 1, turns[k] + h); i++) if (up ? raw[i] > raw[m] : raw[i] < raw[m]) m = i;
      turns[k] = m;
    }
    const size = turns.slice(1).map((b, k) => Math.hypot(...axes.map(a => a[b] - a[turns[k]]))), len = turns.slice(2).map((b, k) => (b - turns[k]) / fs);
    const m = mid(size); if (!best || m > best.size) best = { size: m, len: mid(len), sizes: size };
  }
  if (!best) return none;
  const alike = best.sizes.filter(x => Math.abs(x - best.size) <= 0.5 * best.size).length / best.sizes.length;
  return { size: best.size, perMin: 60 / best.len, vent: best.size * 60 / best.len, steady: best.sizes.length >= 8 && alike >= 0.75 };
}

// Air moved per minute relative to rest, from chest movement: (size x rate) / (rest size x rest rate).
// Slow breathing should make each breath bigger, roughly in proportion; a ratio well above 1 means more air per
// minute than at rest, i.e. over-breathing (blowing off CO2: dizzy, tingly, air hunger).
export const OVERBREATHE = 1.5;       // uncalibrated starting threshold; revisit with the real strap
export function ventRatio(br, restVent) {
  return br?.vent && restVent ? br.vent / restVent : null;
}

// Flip the breathing series so it correlates positively with a reference (the pacer volume).
export function alignSign(series, ref) {
  const n = Math.min(series.length, ref.length); let c = 0;
  const a = detrend(series.slice(series.length - n)), b = detrend(ref.slice(ref.length - n));
  for (let i = 0; i < n; i++) c += a[i] * b[i];
  return c >= 0 ? series : series.map(v => -v);
}

// ---------- resonance assessment ----------
// One paced block: beats + pacer timing (pacer t=0 at block start). Skips the first 30 s (settling).
// late: how late the beats are (beatDelay). Uncorrected it turns the heart-vs-breath phase by about 55 degrees at 5 a minute.
export function scoreBlock(beats, blockStart, blockEnd, tin, tout, acc, late = 0) {
  if (late) beats = beats.map(b => ({ ...b, t: b.t - late }));
  // Signal lost for part of the block: score the longest unbroken stretch, if there is a minute of it.
  let t0 = blockStart + 30, t1 = t0, from = t0;
  for (const [p, q] of [...beatGaps(beats, t0, blockEnd), [blockEnd, blockEnd]]) { if (p - from > t1 - t0) { t0 = from; t1 = p; } from = Math.max(from, q); }
  if (t1 - t0 < 60) return null;
  const inWin = beats.filter(b => b.t >= t0 && b.t <= t1);
  const hr = hrSeries(beats, t0, t1);
  if (!hr || inWin.reduce((a, b) => a + b.rr / 1000, 0) < 0.9 * (t1 - t0)) return null;
  const f = 1 / (tin + tout);
  const vol = Float64Array.from({ length: hr.length }, (_, i) => pacerVolume(t0 - blockStart + i / FS, tin, tout));
  let ref = vol, breathRate = null;
  const br = acc ? breathing(acc, t0, t1, FS, tin + tout) : null;
  if (br) breathRate = br.rate;
  // Compare the heart with the chest only when the chest signal is clearly the paced breath; otherwise with the pacer.
  const chestOk = br && breathShare(detrend(br.series), FS).share >= 0.5 && Math.abs(br.rate - 60 * f) <= 0.75;
  if (chestOk) ref = alignSign(br.series, vol);
  const coh = coherence(hr);
  return {
    bpm: 60 / (tin + tout), tin, tout,
    rsa: rsaAmplitude(hr, t0 - blockStart, tin, tout),
    phase: phaseAt(hr, ref, f),              // HR vs breathing (0 deg = in phase = resonance)
    phaseSource: chestOk ? 'chest' : 'pacer',
    coherence: coh && coh.fraction, peakHz: coh && coh.peakHz, lfPower: coh && coh.lfPower, lfPeaks: coh && coh.lfPeaks,
    breathRate, meanHR: meanHR(inWin), artifacts: inWin.filter(b => b.art).length / Math.max(inWin.length, 1),
  };
}

// Rank blocks Shaffer & Meehan style: each criterion ranks the rates, ranks are summed, lowest total wins.
// Criteria: phase closest to 0, biggest HR swing, biggest LF power, one clean LF peak. Rates rated "hard" are excluded.
// When the winner wasn't rated easy and an easy rate is close behind (swing within 10 %, score within 2), the easy one wins.
export function rankBlocks(blocks) {
  const ok = blocks.filter(b => b && b.comfort !== 'hard' && b.rsa != null);
  if (!ok.length) return [];
  const rank = (key, better) => {
    const s = [...ok].sort((a, b) => better(a, b));
    s.forEach((b, i) => { b._r = (b._r || 0) + i; });
  };
  ok.forEach(b => { b._r = 0; });
  rank('phase', (a, b) => Math.abs(a.phase ?? 180) - Math.abs(b.phase ?? 180));
  rank('rsa', (a, b) => b.rsa - a.rsa);
  rank('lf', (a, b) => (b.lfPower || 0) - (a.lfPower || 0));
  rank('peaks', (a, b) => (a.lfPeaks === 1 ? 0 : 1) - (b.lfPeaks === 1 ? 0 : 1) || b.coherence - a.coherence);
  const out = [...ok].sort((a, b) => a._r - b._r || b.rsa - a.rsa).map(({ _r, ...b }) => ({ ...b, score: _r })), w = out[0];
  const i = w.comfort === 'easy' ? -1 : out.findIndex(b => b.comfort === 'easy' && b.rsa >= 0.9 * w.rsa && b.score - w.score <= 2);
  if (i > 0) out.unshift(...out.splice(i, 1));
  return out;
}

// One test is noisy, so the practice rate comes from several: the median of their best rates, to the nearest 0.25.
export function pooledRate(rates) {
  const r = rates.filter(x => x != null).sort((a, b) => a - b), n = r.length;
  return n ? Math.round((r[(n - 1) >> 1] + r[n >> 1]) / 2 * 4) / 4 : null;
}

// Split a breathing rate into in/out seconds with a 40:60 ratio (gentle longer exhale), rounded to 0.1 s.
export function rateToTimes(bpm, ratioIn = 0.4) {
  const cyc = 60 / bpm, tin = Math.round(cyc * ratioIn * 10) / 10;
  return { tin, tout: Math.round((cyc - tin) * 10) / 10 };
}
