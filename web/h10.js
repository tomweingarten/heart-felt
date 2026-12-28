// Polar H10 over Web Bluetooth.
//   * Standard Heart Rate service: HR + RR intervals (1/1024 s units).
//   * Polar Measurement Data (PMD) service: chest accelerometer at 25 Hz, used to measure actual breathing.
//     Best-effort: if it fails, everything still works on RR alone and breathing falls back to the pacer.
// Emits: onBeat({t, rr}) with t in performance.now() seconds; onAcc([{t,x,y,z}]); onStatus(text, state);
//   onPacket(kind, DataView): every notification exactly as sent ('hr' or 'acc'), and 'open' for each new connection.

import { ArrivalClock } from './dsp.js';

const PMD_SERVICE = 'fb005c80-02e7-f387-1cad-8acd2d8df0c8';
const PMD_CONTROL = 'fb005c81-02e7-f387-1cad-8acd2d8df0c8';
const PMD_DATA = 'fb005c82-02e7-f387-1cad-8acd2d8df0c8';
// Start ACC: op 0x02 start, type 0x02 ACC; sample rate 25 Hz; resolution 16 bit; range 8 G.
const ACC_START = new Uint8Array([0x02, 0x02, 0x00, 0x01, 0x19, 0x00, 0x01, 0x01, 0x10, 0x00, 0x02, 0x01, 0x08, 0x00]);
const ACC_HZ = 25;

const sleep = ms => new Promise(r => setTimeout(r, ms));
export const bluetoothAvailable = () => !!navigator.bluetooth;

// Timings (ms). Tests shrink them.
export const H10_TIMING = { firstBeat: 8000, stall: 8000, watch: 2000, retry: 1500 };

// "Connected" means heartbeats are arriving, not that Bluetooth says the link is up: on 2026-12-20 a link closed by an
// earlier failed try left the page saying connected for a whole 19-minute test with no data. So:
//   * a connection counts only once the first heart-rate notification has arrived (else that try failed);
//   * disconnect events are ignored while a connect or reconnect is already in progress (one loop at a time);
//   * a watchdog treats a connected strap that has gone quiet as lost and reconnects it.
export class H10 {
  constructor({ onBeat, onAcc, onStatus, onPacket }) {
    Object.assign(this, { onBeat, onAcc, onStatus, onPacket });
    this.device = null; this._resetClocks(); this.wantConnected = false; this.battery = null;
    this.busy = false; this.lastData = 0; this.watch = null;
  }
  _resetClocks() { this.rrSum = 0; this.accT = null; this.beatClock = new ArrivalClock(); this.accClock = new ArrivalClock(); }
  now() { return performance.now() / 1000; }

  async connect() {
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'Polar' }],
      optionalServices: ['heart_rate', 'battery_service', PMD_SERVICE],
    });
    this.device.ongattserverdisconnected = () => { if (!this.busy) this._lost(); };
    this.wantConnected = true; this.busy = true;
    try {
      // The first GATT connect often fails on Linux/ChromeOS ("Connection attempt failed"), so try a few times.
      for (let i = 1; ; i++) {
        try { await this._open(); break; }
        catch (e) {
          this._close();
          if (i === 4 || !this.wantConnected) { this.wantConnected = false; throw e; }
          this.onStatus?.(`Connecting… (try ${i + 1} of 4)`, 'busy');
          await sleep(H10_TIMING.retry * i);       // long enough for the old link to finish closing
        }
      }
    } finally { this.busy = false; }
    this._startWatch();
  }

  _close() { try { this.device?.gatt.disconnect(); } catch { } }

  async _open() {
    this.onStatus?.('Connecting…', 'busy');
    const server = await this.device.gatt.connect();
    this._resetClocks(); this.onPacket?.('open');
    let first; const beat = new Promise(r => { first = r; });
    const hr = await (await server.getPrimaryService('heart_rate')).getCharacteristic('heart_rate_measurement');
    hr.oncharacteristicvaluechanged = e => { this.lastData = this.now(); first(); this.onPacket?.('hr', e.target.value); this._hr(e.target.value); };   // property: reconnects must not stack handlers
    await hr.startNotifications();
    try {
      const b = await (await server.getPrimaryService('battery_service')).getCharacteristic('battery_level');
      this.battery = (await b.readValue()).getUint8(0);
    } catch { this.battery = null; }
    this.acc = false;
    try {
      const pmd = await server.getPrimaryService(PMD_SERVICE);
      const ctl = await pmd.getCharacteristic(PMD_CONTROL), data = await pmd.getCharacteristic(PMD_DATA);
      // Control point replies arrive as indications: [0xF0, op, type, status, ...]; status 0 = success.
      const reply = new Promise(res => { ctl.oncharacteristicvaluechanged = e => { if (e.target.value.getUint8(0) === 0xF0) res(e.target.value); }; setTimeout(() => res(null), 3000); });
      await ctl.startNotifications();
      try { await ctl.readValue(); } catch { }           // feature read, as the Polar SDK does before starting a stream
      data.oncharacteristicvaluechanged = e => { this.onPacket?.('acc', e.target.value); this._accData(e.target.value); };
      await data.startNotifications();
      await ctl.writeValueWithResponse(ACC_START);
      const r = await reply;
      if (r && r.byteLength >= 4 && r.getUint8(0) === 0xF0 && r.getUint8(3) !== 0) throw new Error(`PMD start refused, status ${r.getUint8(3)}`);
      this.acc = true;
    } catch (e) { console.warn('H10 accelerometer unavailable', e); }
    this.onStatus?.('Waiting for heartbeats…', 'busy');
    const ok = await Promise.race([beat.then(() => true), sleep(H10_TIMING.firstBeat).then(() => false)]);
    if (!ok || !this.device.gatt.connected) throw new Error(ok ? 'connection dropped during setup' : 'no heartbeats from the strap: wet the pads and check it is snug');
    this.onStatus?.(`${this.device.name}${this.battery != null ? ` · battery ${this.battery}%` : ''}`, 'on');
  }

  _startWatch() {
    clearInterval(this.watch);
    this.watch = setInterval(() => {
      if (!this.wantConnected) { clearInterval(this.watch); return; }
      if (!this.busy && this.now() - this.lastData > H10_TIMING.stall / 1000) this._lost();
    }, H10_TIMING.watch);
  }

  async _lost() {
    if (!this.wantConnected) { this.onStatus?.('Disconnected', 'off'); return; }
    if (this.busy) return;                         // a connect or reconnect is already running
    this.busy = true;
    try {
      for (let i = 1; i <= 5 && this.wantConnected; i++) {
        this.onStatus?.(`Signal lost — reconnecting (${i}/5)`, 'busy');
        this._close();
        await sleep(H10_TIMING.retry * i);
        if (!this.wantConnected) break;
        try { await this._open(); return; } catch { /* retry */ }
      }
      if (this.wantConnected) { this.wantConnected = false; this._close(); this.onStatus?.('Strap lost. Wet the pads, check it is snug, then reconnect.', 'off'); }
      else this.onStatus?.('Disconnected', 'off');
    } finally { this.busy = false; }
  }

  disconnect() { this.wantConnected = false; clearInterval(this.watch); this._close(); this.onStatus?.('Disconnected', 'off'); }

  // Heart Rate Measurement (Bluetooth SIG): flags, HR (u8/u16), [energy u16], RR u16 * n (1/1024 s).
  _hr(v) {
    if (v.byteLength < 2) return;
    const flags = v.getUint8(0); let i = 1;
    if (v.byteLength < ((flags & 1) ? 3 : 2)) return;
    const hr16 = flags & 1; const bpm = hr16 ? v.getUint16(i, true) : v.getUint8(i); i += hr16 ? 2 : 1;
    if (flags & 0x08) i += 2;
    const now = this.now(), rrs = [];
    if (flags & 0x10) for (; i + 1 < v.byteLength; i += 2) rrs.push(v.getUint16(i, true) * 1000 / 1024);
    if (!rrs.length) return;
    // Beats are timed by accumulating RR (exact spacing); ArrivalClock lines that up with the page's clock.
    let t = this.rrSum; this.rrSum += rrs.reduce((a, b) => a + b, 0) / 1000;
    const off = this.beatClock.offset(this.rrSum, now);
    for (const rr of rrs) { t += rr / 1000; this.onBeat?.({ t: t + off, rr, bpm }); }
  }

  // PMD data frame: [type][timestamp u64 ns][frameType][samples…]. H10 ACC frame type 0x01 = int16 x,y,z (mG).
  _accData(v) {
    if (v.byteLength < 11 || v.getUint8(0) !== 0x02) return;
    const ft = v.getUint8(9);
    const out = (ft & 0x80) ? deltaFrame(v, 10, 16) : rawFrame(v, 10, ft);
    if (!out.length) return;
    // The frame is stamped with the strap's own time for its LAST sample. Use that, and the real spacing between frames:
    // counting samples at a nominal 25 Hz drifts, because the strap's true rate is a little off.
    const n = out.length, ts = Number(v.getBigUint64(1, true)) / 1e9;
    const gap = this.accT == null ? 0 : (ts - this.accT) / n, dt = Math.abs(gap * ACC_HZ - 1) < 0.2 ? gap : 1 / ACC_HZ;
    this.accT = ts;
    const last = ts + this.accClock.offset(ts, this.now());
    out.forEach((s, i) => { s.t = last - (n - 1 - i) * dt; });
    this.onAcc?.(out);
  }
}

// Raw ACC frame: int8 / int16 / int24 x,y,z (frame type 0x00 / 0x01 / 0x02).
function rawFrame(v, i, ft) {
  const step = ft === 0x00 ? 1 : ft === 0x01 ? 2 : ft === 0x02 ? 3 : 0, out = [];
  if (!step) return out;
  const rd = o => step === 1 ? v.getInt8(o) : step === 2 ? v.getInt16(o, true)
    : ((v.getUint8(o) | v.getUint8(o + 1) << 8 | v.getInt8(o + 2) << 16));
  for (; i + 3 * step <= v.byteLength; i += 3 * step) out.push({ x: rd(i), y: rd(i + step), z: rd(i + 2 * step) });
  return out;
}

// Delta-compressed ACC frame (frame type with bit 7 set), Polar BLE SDK format: one reference sample
// (3 channels, `bits` wide, signed LE), then blocks of [deltaBits u8][count u8][count*3 deltas, LSB-first bit-packed].
export function deltaFrame(v, i, bits) {
  const bytes = bits / 8, out = [];
  if (i + 3 * bytes > v.byteLength) return out;
  const ref = [0, 1, 2].map(c => { let x = 0; for (let b = 0; b < bytes; b++) x |= v.getUint8(i + c * bytes + b) << (8 * b); return (x << (32 - bits)) >> (32 - bits); });
  i += 3 * bytes;
  let cur = ref; out.push({ x: cur[0], y: cur[1], z: cur[2] });
  while (i + 2 <= v.byteLength) {
    const w = v.getUint8(i), n = v.getUint8(i + 1); i += 2;
    const len = Math.ceil(w * n * 3 / 8);
    if (!w || i + len > v.byteLength) break;
    let bit = 0;
    const take = () => {
      let x = 0;
      for (let k = 0; k < w; k++, bit++) x |= ((v.getUint8(i + (bit >> 3)) >> (bit & 7)) & 1) << k;
      return w < 32 && (x & (1 << (w - 1))) ? x - (1 << w) : x;
    };
    for (let s = 0; s < n; s++) { cur = [cur[0] + take(), cur[1] + take(), cur[2] + take()]; out.push({ x: cur[0], y: cur[1], z: cur[2] }); }
    i += len;
  }
  return out;
}

// The same readings as the strap would send them, so simulated sessions leave a recording too.
export function hrPacket(rr) {
  const v = new DataView(new ArrayBuffer(4)); v.setUint8(0, 0x10); v.setUint8(1, Math.min(255, Math.round(60000 / rr))); v.setUint16(2, Math.round(rr * 1.024), true); return v;
}
export function accPacket(a) {
  const v = new DataView(new ArrayBuffer(10 + 6 * a.length)); v.setUint8(0, 2); v.setBigUint64(1, BigInt(Math.round(a[a.length - 1].t * 1e9)), true); v.setUint8(9, 1);
  a.forEach((s, i) => ['x', 'y', 'z'].forEach((k, j) => v.setInt16(10 + 6 * i + 2 * j, Math.round(s[k]), true))); return v;
}

// Same interface, driven by the simulated body (?sim in the URL).
const SIM_LATE = 1.8;                  // s, how late the real strap reports a beat
export class SimH10 {
  constructor({ onBeat, onAcc, onStatus, onPacket }, body) {
    Object.assign(this, { onBeat, onAcc, onStatus, onPacket, body }); this.timer = null; this.acc = true;
  }
  async connect() {
    const t0 = performance.now() / 1000; this.t0 = t0; this.last = 0; let held = [];
    this.body.setFree(14); this.onPacket?.('open');
    this.timer = setInterval(() => {
      const t = performance.now() / 1000 - t0;
      held.push(...this.body.beatsUntil(t));
      while (held.length && held[0].t + SIM_LATE <= t) { const b = held.shift(); this.onPacket?.('hr', hrPacket(b.rr)); this.onBeat?.({ t: b.t + t0 + SIM_LATE, rr: b.rr }); }
      const a = this.body.accUntil(this.last, t).map(s => ({ ...s, t: s.t + t0 }));
      this.last = t; if (a.length && t >= this.body.accFrom) { this.onPacket?.('acc', accPacket(a)); this.onAcc?.(a); }
    }, 250);
    this.onStatus?.('Simulated strap', 'on');
  }
  disconnect() { clearInterval(this.timer); this.onStatus?.('Disconnected', 'off'); }
}
