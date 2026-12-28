// Simulated Polar H10 for testing without the strap (?sim in the URL).
// The fake body has a resonance at SIM_RESONANCE breaths/min: HR swing is largest there and in phase with the breath;
// away from it the swing shrinks and HR drifts out of phase. Occasional missed/extra beats exercise the cleaner.
export const SIM_RESONANCE = 5.25;

export class SimBody {
  constructor({ base = 64, seed = 1, artifacts = 0.01 } = {}) {
    this.base = base; this.artifacts = artifacts; this.seed = seed;
    this.tBeat = 0; this.mode = null;            // mode: {kind:'paced', tin, tout, t0} or {kind:'free', bpm}
    this.beatTimes = [];                         // each beat jolts the strap a little
    this.accFrom = 0;                            // s after connecting until the motion sensor starts
    this.overbreathe = 1;                        // >1: paced breaths move more air per minute than free breathing (tests the breath-size cue)
  }
  rand() { this.seed = (this.seed * 16807) % 2147483647; return this.seed / 2147483647; }
  gauss() { let s = 0; for (let i = 0; i < 6; i++) s += this.rand(); return (s - 3) / 1.2; }
  setPaced(tin, tout, t0) { this.mode = { kind: 'paced', tin, tout, t0 }; }
  setFree(bpm = 15) { this.mode = { kind: 'free', bpm }; }
  bpm() { return this.mode?.kind === 'paced' ? 60 / (this.mode.tin + this.mode.tout) : (this.mode?.bpm || 15); }
  volume(t) {
    const m = this.mode;
    if (!m || m.kind === 'free') { const f = (m?.bpm || 15) / 60; return 0.5 - 0.5 * Math.cos(2 * Math.PI * f * t); }
    const cyc = m.tin + m.tout, p = (((t - m.t0) % cyc) + cyc) % cyc;
    const k = p < m.tin ? p / m.tin : 1 - (p - m.tin) / m.tout;
    return 0.5 - 0.5 * Math.cos(Math.PI * k);
  }
  hrAt(t) {
    const r = this.bpm(), d = (r - SIM_RESONANCE) / 1.1;
    const amp = 3 + 11 * Math.exp(-d * d);                 // bpm swing half-amplitude driver
    const lagS = Math.max(-3, Math.min(3, (r - SIM_RESONANCE) * 1.6));  // >0: HR lags the breath above resonance
    const v = this.volume(t - lagS);
    const lf = 1.5 * Math.sin(2 * Math.PI * 0.02 * t);      // slow drift
    return this.base + amp * (v - 0.5) * 2 + lf;
  }
  // Generate beats up to time t (s). Returns [{t, rr}] raw (artifacts included).
  beatsUntil(t) {
    const out = [];
    while (true) {
      const hr = this.hrAt(this.tBeat) + 0.6 * this.gauss();
      const rr = 60000 / hr;
      if (this.tBeat + rr / 1000 > t) break;
      this.tBeat += rr / 1000;
      const u = this.rand();
      if (u < this.artifacts / 2 && out.length) {          // missed beat: merge into the previous
        out[out.length - 1] = { t: this.tBeat, rr: out[out.length - 1].rr + rr };
      } else if (u < this.artifacts) {                       // extra beat: split
        out.push({ t: this.tBeat - rr / 2000, rr: rr * 0.45 }, { t: this.tBeat, rr: rr * 0.55 });
      } else out.push({ t: this.tBeat, rr });
    }
    this.beatTimes = this.beatTimes.concat(out.map(b => b.t)).slice(-400);
    return out;
  }
  // Chest movement per breath: at rest 8 units; paced, deep enough that air moved per minute is ~1.15x rest
  // (a normal slow-breathing response) times `overbreathe`.
  breathAmp() { return this.mode?.kind === 'paced' ? 8 * (15 / this.bpm()) * 1.15 * this.overbreathe : 8; }
  // Chest accelerometer at 25 Hz: breathing moves one axis (sign flipped, as a real strap might be), plus noise.
  accUntil(t0, t1, fs = 25) {
    const out = [];
    for (let t = Math.ceil(t0 * fs) / fs; t < t1; t += 1 / fs)
      out.push({ t, x: 2 * this.gauss(), y: -1000 - this.breathAmp() * this.volume(t) + 2 * this.gauss(), z: 30 + 2 * this.gauss() + (this.beatTimes.some(b => t >= b && t < b + 0.04) ? 14 : 0) });
    return out;
  }
}
