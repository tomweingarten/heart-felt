// Polar H10 over Web Bluetooth.
//   * Standard Heart Rate service: HR + RR intervals (1/1024 s units).
//   * Polar Measurement Data (PMD) service: chest accelerometer at 25 Hz, used to measure actual breathing.
//     Best-effort: if it fails, everything still works on RR alone and breathing falls back to the pacer.
// Emits: onBeat({t, rr}) with t in performance.now() seconds; onAcc([{t,x,y,z}]); onStatus(text, state).

import { ArrivalClock } from './dsp.js';

const PMD_SERVICE = 'fb005c80-02e7-f387-1cad-8acd2d8df0c8';
const PMD_CONTROL = 'fb005c81-02e7-f387-1cad-8acd2d8df0c8';
const PMD_DATA = 'fb005c82-02e7-f387-1cad-8acd2d8df0c8';
// Start ACC: op 0x02 start, type 0x02 ACC; sample rate 25 Hz; resolution 16 bit; range 8 G.
const ACC_START = new Uint8Array([0x02, 0x02, 0x00, 0x01, 0x19, 0x00, 0x01, 0x01, 0x10, 0x00, 0x02, 0x01, 0x08, 0x00]);
const ACC_HZ = 25;

export const bluetoothAvailable = () => !!navigator.bluetooth;

export class H10 {
  constructor({ onBeat, onAcc, onStatus }) {
    Object.assign(this, { onBeat, onAcc, onStatus });
    this.device = null; this._resetClocks(); this.wantConnected = false; this.battery = null;
  }
  _resetClocks() { this.rrSum = 0; this.accT = null; this.beatClock = new ArrivalClock(); this.accClock = new ArrivalClock(); }
  now() { return performance.now() / 1000; }

  async connect() {
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'Polar' }],
      optionalServices: ['heart_rate', 'battery_service', PMD_SERVICE],
    });
    this.device.ongattserverdisconnected = () => this._lost();
    this.wantConnected = true;
    await this._open();
  }

  async _open() {
    this.onStatus?.('Connecting…', 'busy');
    const server = await this.device.gatt.connect();
    this._resetClocks();
    const hr = await (await server.getPrimaryService('heart_rate')).getCharacteristic('heart_rate_measurement');
    hr.oncharacteristicvaluechanged = e => this._hr(e.target.value);   // property, not addEventListener: reconnects must not stack handlers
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
      data.oncharacteristicvaluechanged = e => this._accData(e.target.value);
      await data.startNotifications();
      await ctl.writeValueWithResponse(ACC_START);
      const r = await reply;
      if (r && r.byteLength >= 4 && r.getUint8(0) === 0xF0 && r.getUint8(3) !== 0) throw new Error(`PMD start refused, status ${r.getUint8(3)}`);
      this.acc = true;
    } catch (e) { console.warn('H10 accelerometer unavailable', e); }
    this.onStatus?.(`${this.device.name}${this.battery != null ? ` · battery ${this.battery}%` : ''}`, 'on');
  }

  async _lost() {
    if (!this.wantConnected) { this.onStatus?.('Disconnected', 'off'); return; }
    for (let i = 1; i <= 5 && this.wantConnected; i++) {
      this.onStatus?.(`Signal lost — reconnecting (${i}/5)`, 'busy');
      await new Promise(r => setTimeout(r, 1500 * i));
      try { await this._open(); return; } catch { /* retry */ }
    }
    this.onStatus?.('Strap lost. Wet the pads, check it is snug, then reconnect.', 'off');
  }

  disconnect() { this.wantConnected = false; try { this.device?.gatt.disconnect(); } catch { } }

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

// Same interface, driven by the simulated body (?sim in the URL).
export class SimH10 {
  constructor({ onBeat, onAcc, onStatus }, body) {
    Object.assign(this, { onBeat, onAcc, onStatus, body }); this.timer = null; this.acc = true;
  }
  async connect() {
    const t0 = performance.now() / 1000; this.t0 = t0; this.last = 0;
    this.body.setFree(14);
    this.timer = setInterval(() => {
      const t = performance.now() / 1000 - t0;
      for (const b of this.body.beatsUntil(t)) this.onBeat?.({ t: b.t + t0, rr: b.rr });
      const a = this.body.accUntil(this.last, t).map(s => ({ ...s, t: s.t + t0 }));
      this.last = t; if (a.length) this.onAcc?.(a);
    }, 250);
    this.onStatus?.('Simulated strap', 'on');
  }
  disconnect() { clearInterval(this.timer); this.onStatus?.('Disconnected', 'off'); }
}
