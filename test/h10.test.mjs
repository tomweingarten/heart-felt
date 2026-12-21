// The strap connection against a scripted fake Web Bluetooth device, one scenario per failure seen or feared.
// Invariant checked throughout every scenario: the page is never told "on" (connected) while no heartbeats arrive.
//   node test/h10.test.mjs
import { H10, H10_TIMING } from '../web/h10.js';

Object.assign(H10_TIMING, { firstBeat: 300, stall: 300, watch: 50, retry: 40 });
const BEAT_MS = 40;                          // fake strap sends one notification per 40 ms
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'} ${m}`); if (!c) failures++; };

function hrPacket(rr) {                       // flags 0x10 = RR present; HR u8; one RR u16 in 1/1024 s
  const v = new DataView(new ArrayBuffer(4)); v.setUint8(0, 0x10); v.setUint8(1, Math.round(60000 / rr)); v.setUint16(2, Math.round(rr * 1.024), true); return v;
}
class Char {
  constructor(dev, kind) { this.dev = dev; this.kind = kind; this.oncharacteristicvaluechanged = null; }
  async startNotifications() { this.dev.check(); if (this.kind === 'hr') this.dev.hr = this; }
  async readValue() { this.dev.check(); const v = new DataView(new ArrayBuffer(1)); v.setUint8(0, 80); return v; }
  async writeValueWithResponse() { this.dev.check(); }
}
// script: { failConnects: n, lateDropAfterFail: ms, silent: bool, stallAt: ms, dropAt: ms, refuseAfterDrop: bool, acc: bool }
class FakeDevice {
  constructor(script) { this.s = script; this.name = 'Polar H10 FAKE'; this.attempts = 0; this.link = 0; this.hr = null; this.sending = true;
    const dev = this;
    this.gatt = {
      connected: false,
      async connect() {
        dev.attempts++; await sleep(10);
        if (dev.s.refuse || dev.attempts <= (dev.s.failConnects || 0)) {
          // The real bug: the failed try's link comes up anyway and is torn down later, killing whichever link is live then.
          if (dev.s.lateDropAfterFail && dev.attempts === 1) setTimeout(() => dev.kill(), dev.s.lateDropAfterFail);
          throw Object.assign(new Error('Connection attempt failed.'), { name: 'NetworkError' });
        }
        this.connected = true; dev.link++; dev.sending = !dev.s.silent;
        return { getPrimaryService: async uuid => { dev.check(); if (uuid !== 'heart_rate' && uuid !== 'battery_service' && !dev.s.acc) throw new Error('no service');
          return { getCharacteristic: async () => new Char(dev, uuid === 'heart_rate' ? 'hr' : 'other') }; } };
      },
      disconnect() { if (this.connected) { this.connected = false; dev.hr = null; setTimeout(() => dev.ongattserverdisconnected?.(), 5); } },
    };
    this.timer = setInterval(() => { if (this.gatt.connected && this.sending && this.hr) this.hr.oncharacteristicvaluechanged?.({ target: { value: hrPacket(900) } }); }, BEAT_MS);
  }
  check() { if (!this.gatt.connected) throw Object.assign(new Error('GATT Server is disconnected.'), { name: 'NetworkError' }); }
  kill() { if (this.gatt.connected) { this.gatt.connected = false; this.hr = null; this.ongattserverdisconnected?.(); } }
  stop() { clearInterval(this.timer); }
}

async function scenario(name, script, run) {
  const dev = new FakeDevice(script);
  Object.defineProperty(globalThis, 'navigator', { value: { bluetooth: { requestDevice: async () => dev } }, configurable: true });
  const log = { status: 'off', text: '', lastBeat: 0, beats: 0, lies: 0, history: [] };
  const t = () => performance.now();
  const strap = new H10({
    onBeat: () => { log.beats++; log.lastBeat = t(); },
    onAcc: () => { },
    onStatus: (text, state) => { log.status = state; log.text = text; log.history.push(state); if (state === 'on') log.onAt = t(); },
  });
  // A heartbeat must have arrived within stall + watch + slack of any moment the page is told "on".
  const limit = H10_TIMING.stall + H10_TIMING.watch + 150;
  const watch = setInterval(() => { if (log.status === 'on' && t() - Math.max(log.lastBeat, log.onAt - 1) > limit) log.lies++; }, 10);
  let err = null;
  try { await strap.connect(); } catch (e) { err = e; }
  try { await run({ dev, strap, log, err }); }
  finally { clearInterval(watch); strap.disconnect(); dev.stop(); await sleep(30); }
  ok(log.lies === 0, `${name}: never says connected without heartbeats${log.lies ? ` (${log.lies} samples wrong)` : ''}`);
}

const streaming = async (log, ms = 500) => { const n = log.beats; await sleep(ms); return log.status === 'on' && log.beats - n >= ms / BEAT_MS / 2; };

await scenario('clean connect', {}, async ({ log, err }) => {
  ok(!err && await streaming(log), 'clean connect: connected and streaming');
});
await scenario('connect fails 3 times, 4th works', { failConnects: 3 }, async ({ dev, log, err }) => {
  ok(!err && dev.attempts === 4 && await streaming(log), 'fails 3 times: 4th try streams');
});
await scenario('connect fails 4 times', { failConnects: 4 }, async ({ log, err }) => {
  ok(err && log.status !== 'on', 'fails 4 times: reported as failed, not connected');
});
await scenario("2026-12-20: a failed try's link is torn down after a later try succeeded", { failConnects: 1, lateDropAfterFail: 200, acc: true }, async ({ log, err }) => {
  await sleep(1500);
  ok(!err && await streaming(log), 'late teardown: ends up reconnected and streaming');
});
await scenario('link up but no heartbeats (dry pads, strap off)', { silent: true }, async ({ log, err }) => {
  await sleep(600);
  ok(err && /heartbeats/.test(err.message) && log.status !== 'on', 'silent strap: connect fails with a heartbeat message');
});
await scenario('stream stalls mid-session with the link still up', {}, async ({ dev, log }) => {
  await sleep(300); dev.sending = false; await sleep(H10_TIMING.stall + 200); dev.sending = true;
  ok(log.history.includes('busy') && await streaming(log, 800), 'stall: noticed, reconnected, streaming again');
});
await scenario('link drops mid-session, comes back', {}, async ({ dev, log }) => {
  await sleep(300); dev.kill();
  await sleep(600);
  ok(await streaming(log), 'drop: reconnected and streaming');
});
await scenario('link drops mid-session and never comes back', {}, async ({ dev, log }) => {
  await sleep(300); dev.s.refuse = true; dev.kill();
  await sleep(H10_TIMING.retry * 15 + 5 * 100 + 500);
  ok(log.status === 'off' && /Strap lost/.test(log.text), 'gone for good: says so and stops trying');
});
await scenario('user disconnects', {}, async ({ dev, strap, log }) => {
  await sleep(200); const a = dev.attempts; strap.disconnect(); await sleep(500);
  ok(log.status === 'off' && dev.attempts === a, 'user disconnect: stays off, no reconnect attempts');
});

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
