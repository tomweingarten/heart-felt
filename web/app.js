import * as D from './dsp.js';
import { H10, SimH10, bluetoothAvailable } from './h10.js';
import { SimBody } from './sim.js';
import version from './version.js';           // made by server.py

const Q = new URLSearchParams(location.search);
const SIM = Q.has('sim'), SIM_SAVE = Q.get('sim') === 'save';
const $ = id => document.getElementById(id);
const now = () => performance.now() / 1000;
const fmt = s => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, '0')}`;
const r1 = x => x == null || isNaN(x) ? null : Math.round(x * 10) / 10;
const esc = x => String(x ?? '–').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();

// ---------------- state ----------------
const DEFAULTS = { bpm: 5.5, ratioIn: 0.4, mins: 10, baseline: true, sound: true, glow: true, show: 'heart', full: true, feel: true, assessMode: 'full' };
let settings = { ...DEFAULTS };
let strap = null, connected = false;
let beats = [], acc = [], cleaner = new D.RRCleaner();
let run = null;            // active practice or assessment
let sessions = [];
let audio = null, lock = null;

try { Object.assign(settings, JSON.parse(localStorage.getItem('bf-settings') || '{}')); } catch { }

async function api(path, body) {
  const r = await fetch('api/' + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  if (!r.ok) throw new Error(r.status);
  return r.json();
}
function saveSettings() {
  localStorage.setItem('bf-settings', JSON.stringify(settings));
  if (!SIM) api('settings', settings).catch(() => { });
}

// ---------------- recording ----------------
// Everything needed to work a session out again later: the strap's packets as sent, what happened, what was on screen.
// The last minute before a session is kept too, so a replay starts with the same clock and beat history.
let packets = [], strapNow = '';
const r3 = x => Math.round(x * 1000) / 1000;
function onPacket(kind, v) {
  packets.push([now(), kind, v ? btoa(String.fromCharCode(...new Uint8Array(v.buffer, v.byteOffset, v.byteLength))) : '']);
  if (!run && packets.length > 400) packets = packets.filter(p => p[0] > now() - 60);
}
function note(name, value = '') { run?.events?.push([r3(now() - run.tStart), name, value]); }
const newRecording = () => ({ late: [], events: [[0, 'strap', strapNow]], screen: [], began: Date.now() });
function recording(r, id) {
  const end = r.tStop, t = x => r3(x - r.tStart);
  return { v: 1, id, app: version, browser: navigator.userAgent, device: SIM ? 'sim' : 'H10', start: new Date(r.began).toISOString(), end: t(end), settings: { ...settings },
    tPaced: r.kind === 'practice' ? t(r.tPaced) : null, tin: r.tin, tout: r.tout, steps: r.steps?.map(s => ({ ...s, a: t(s.a), b: t(s.b) })),
    events: r.events, screenKeys: ['t', 'heart rate', 'swing', 'rhythm', 'breathing', 'air ratio'], screen: r.screen,
    packets: packets.filter(p => p[0] > r.tStart - 60 && p[0] <= end + 5).map(([at, k, b]) => [t(at), k, b]) };
}
document.addEventListener('visibilitychange', () => note('page', document.visibilityState));

// ---------------- strap ----------------
function onBeat(b) {
  beats.push(...D.cleanBeats(cleaner, b));
  if (!run && beats.length > 600) beats = beats.slice(-300);   // idle: keep only a few minutes
  $('nHR').textContent = Math.round(60000 / beats[beats.length - 1]?.rr || 0) || '–';
}
function onAcc(samples) {
  acc.push(...samples);
  if (run?.chestLog) run.chestLog.push(...samples.filter(() => run.chestN++ % 5 === 0).map(s => [Math.round((s.t - run.tStart) * 100) / 100, s.x, s.y, s.z]));
  const cut = now() - 150;
  if (acc.length > 5000) acc = acc.filter(s => s.t >= cut);
}
function onStatus(text, state) {
  note('strap', `${state}: ${text}`); strapNow = `${state}: ${text}`;
  $('strapText').textContent = text; $('dot').dataset.state = state;
  if (state === 'on' && !connected) connectedAt = now();
  connected = state === 'on'; document.body.dataset.strap = state;
  $('connect').textContent = connected ? 'Disconnect' : 'Connect strap';
  updateButtons();
}
let connecting = false, connectedAt = 0;
$('connect').onclick = async () => {
  if (connected) { strap.disconnect(); return; }
  if (connecting) return;                      // a double click must not create two straps feeding one page
  connecting = true;
  try {
    strap = SIM ? new SimH10({ onBeat, onAcc, onStatus, onPacket }, Object.assign(new SimBody({ seed: Date.now() % 1e6 }), { overbreathe: +Q.get('over') || 1, accFrom: +Q.get('accfrom') || 0 })) : new H10({ onBeat, onAcc, onStatus, onPacket });
    await strap.connect();
  } catch (e) { if (e.name !== 'NotFoundError') onStatus(`Couldn't connect: ${e.message}`, 'off'); }
  finally { connecting = false; }
};
if (!SIM && !bluetoothAvailable()) { $('noBt').hidden = false; $('connect').disabled = true; }

// The simulated body has to know what the pacer is asking it to do.
function simPaced(tin, tout, t0) { if (SIM && strap?.body) strap.body.setPaced(tin, tout, t0 - strap.t0); }
function simFree() { if (SIM && strap?.body) strap.body.setFree(14); }

// ---------------- sound + glow + wake ----------------
function silence() {
  const n = 4000, b = new ArrayBuffer(44 + n * 2), v = new DataView(b), s = (o, x) => [...x].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, n * 2, true);
  const a = new Audio('data:audio/wav;base64,' + btoa(String.fromCharCode(...new Uint8Array(b)))); a.loop = true; return a;
}
let keep = null;
async function wake() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { }
  try { keep = keep || silence(); keep.play().catch(() => { }); } catch { }
  try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); await audio.resume(); } catch { audio = null; }
  try { lock = await navigator.wakeLock?.request('screen'); } catch { lock = null; }
}
function sleepScreen() { try { lock?.release(); } catch { } lock = null; setTimeout(() => { if (!run) try { keep?.pause(); } catch { } }, 4000); }
function tone(f, dur) {
  if (!settings.sound || !audio) return;
  const o = audio.createOscillator(), g = audio.createGain(), n = audio.currentTime;
  o.type = 'triangle'; o.frequency.value = f; g.gain.setValueAtTime(0, n); g.gain.linearRampToValueAtTime(.25, n + .08); g.gain.exponentialRampToValueAtTime(.0001, n + dur);
  o.connect(g).connect(audio.destination); o.start(n); o.stop(n + dur + .05);
}
document.addEventListener('visibilitychange', async () => { if (run && document.visibilityState === 'visible') try { lock = await navigator.wakeLock?.request('screen'); } catch { } });

// ---------------- full screen + big-monitor scaling ----------------
// A session takes over the window (body.running); the bar with time left + Stop only shows while the mouse moves.
let autoFull = false;
const isFull = () => !!document.fullscreenElement;
function enterFull() {
  if (!settings.full || isFull()) return;
  autoFull = true; document.documentElement.requestFullscreen?.().catch(() => { autoFull = false; });
}
function leaveFull() { if (autoFull && isFull()) document.exitFullscreen().catch(() => { }); autoFull = false; }
function toggleFull() { autoFull = false; (isFull() ? document.exitFullscreen() : document.documentElement.requestFullscreen?.())?.catch(() => { }); }
$('full').onclick = toggleFull;
$('stop').onclick = () => run?.kind === 'practice' ? finishPractice(true) : run && endAssess(true);
document.addEventListener('fullscreenchange', () => { $('full').textContent = isFull() ? 'Leave full screen (F)' : 'Full screen (F)'; if (!isFull()) autoFull = false; });
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  if (e.key.toLowerCase() === 'f') toggleFull();
  else if (e.key === ' ' && !run && ready() && document.activeElement === document.body && $('before').offsetParent) { e.preventDefault(); startPractice(); }
});
let idleTimer = null;
function stir() { document.body.classList.remove('idle'); clearTimeout(idleTimer); idleTimer = setTimeout(() => document.body.classList.add('idle'), 2500); }
for (const ev of ['pointermove', 'pointerdown', 'keydown']) document.addEventListener(ev, stir);
stir();
// Outside a session, scale the whole page up with the window so it reads from a chair on a large monitor.
function fit() { document.documentElement.style.setProperty('--zoom', Math.max(1, Math.min(2, innerHeight / 1000, innerWidth / 1000)).toFixed(2)); }
addEventListener('resize', fit); fit();

// ---------------- ring ----------------
// An engraved flower: PETALS circles around the core that spread and grow on the in-breath, close on the out-breath.
const PETALS = 18, still = matchMedia('(prefers-reduced-motion: reduce)');
for (const id of ['rays', 'aRays']) $(id).innerHTML = '<circle fill="none"/>'.repeat(PETALS);
const CIRC = 2 * Math.PI * 132;
function setRing(which, vol, progress) {
  const b = which === 'a' ? 'aBreath' : 'breath', p = which === 'a' ? 'aProg' : 'prog', f = which === 'a' ? 'aRays' : 'rays';
  const turn = still.matches ? 0 : now() / 480 * 2 * Math.PI, d = 18 + 34 * vol, r = (40 + 26 * vol).toFixed(2);
  [...$(f).children].forEach((c, i) => {
    const a = turn + i / PETALS * 2 * Math.PI;
    c.setAttribute('cx', (150 + d * Math.sin(a)).toFixed(2)); c.setAttribute('cy', (150 - d * Math.cos(a)).toFixed(2)); c.setAttribute('r', r);
  });
  $(b).setAttribute('r', (50 + 22 * vol).toFixed(2));
  $(p).setAttribute('stroke-dashoffset', (CIRC * (1 - progress)).toFixed(1)); $(p).style.opacity = progress > 0 ? 1 : 0;
  $('glow').style.opacity = settings.glow && run ? (parseFloat(css('--glow-max')) * vol).toFixed(3) : 0;
}
// The word in the middle fades in when it changes instead of snapping.
function setPhase(id, text) {
  const el = $(id); if (el.textContent === text) return;
  el.textContent = text; if (run && !still.matches) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 900, easing: 'ease-out' });
}

// ---------------- live chart (canvas) ----------------
// Last 60 s of heart rate over the breath guide; the guide runs 8 s ahead so the next breath is visible.
// Beats are drawn when they happened, not when the strap reported them, so the heart line ends about 2 s short of "now".
// Pale wave = the guide. Green line = your chest movement. Orange line = heart rate.
const view = { lo: null, hi: null, t: 0, late: D.BEATS_LATE };
let chest = null, chestAt = 0, chestEnd = 0;     // latest breath trace; chestEnd moves smoothly although samples arrive in bursts
function updateChest(pacer, t1) {
  if (!pacer || !run) { chest = null; chestEnd = 0; return; }
  if (t1 - chestAt >= .5 || t1 < chestAt) {
    chestAt = t1;
    const end = acc.length ? acc[acc.length - 1].t : 0;
    if (pacer !== run.chestPacer) { run.chestPacer = pacer; chestEnd = 0; }
    chest = end > t1 - 5 ? D.breathTrace(acc, Math.max(pacer.t0, end - 62), end, pacer, run.chestLock) : null;
    if (chest) run.chestLock = chest.lock;
  }
  if (chest) chestEnd = Math.max(chestEnd, Math.min(chest.t0 + (chest.v.length - 1) / chest.fs, t1 - 1.5));
}
// Smooth curve through every point without overshooting between them (monotone cubic), so peaks stay true.
function curve(g, p) {
  const n = p.length, s = [], m = []; if (n < 2) return;
  for (let i = 0; i < n - 1; i++) s.push((p[i + 1][1] - p[i][1]) / (p[i + 1][0] - p[i][0] || 1e-6));
  for (let i = 0; i < n; i++) m.push(i === 0 ? s[0] : i === n - 1 ? s[n - 2] : s[i - 1] * s[i] <= 0 ? 0 : 2 * s[i - 1] * s[i] / (s[i - 1] + s[i]));
  g.beginPath(); g.moveTo(...p[0]);
  for (let i = 0; i < n - 1; i++) { const dx = (p[i + 1][0] - p[i][0]) / 3; g.bezierCurveTo(p[i][0] + dx, p[i][1] + m[i] * dx, p[i + 1][0] - dx, p[i + 1][1] - m[i + 1] * dx, ...p[i + 1]); }
}
function drawLive(canvas, pacer) {
  const box = canvas.getBoundingClientRect(), W = box.width, H = box.height || 220, u = Math.max(1, H / 220), dpr = window.devicePixelRatio || 1, big = !!run;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  const g = canvas.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const st = getComputedStyle(document.documentElement), col = v => st.getPropertyValue(v).trim();
  const t1 = now(), t0 = t1 - 60, ahead = 8, padL = 34 * u, padB = (big ? 14 : 18) * u, w = W - padL, h = H - padB - 6, base = 6 + h;
  const X = t => padL + (t - t0) / (60 + ahead) * w, airY = v => base - v * h * .9;
  g.lineJoin = g.lineCap = 'round';
  g.save(); g.beginPath(); g.rect(padL, 0, w, H); g.clip();
  if (pacer) {
    const a = Math.max(t0, pacer.t0);
    g.beginPath(); g.moveTo(X(a), base);
    for (let t = a; t <= t1 + ahead; t += 0.1) g.lineTo(X(t), airY(D.pacerVolume(t - pacer.t0, pacer.tin, pacer.tout)));
    g.lineTo(X(t1 + ahead), base); g.closePath();
    const f = g.createLinearGradient(0, airY(1), 0, base); f.addColorStop(0, col('--air-fill')); f.addColorStop(1, col('--air-none')); g.fillStyle = f; g.fill();
  }
  if (big) { g.strokeStyle = col('--ink-soft'); g.globalAlpha = .45; g.lineWidth = 1; g.beginPath(); g.moveTo(X(t1), 6); g.lineTo(X(t1), base); g.stroke(); g.globalAlpha = 1; }
  updateChest(pacer, t1);
  if (chest) {
    const p = []; chest.v.forEach((v, i) => { const t = chest.t0 + (i + .5) / chest.fs; if (t >= t0 - 1 && t <= chestEnd) p.push([X(t), airY(Math.max(-.05, Math.min(1.08, v)))]); });
    curve(g, p); g.strokeStyle = col('--air'); g.lineWidth = 1.6 * u; g.stroke();
  }
  view.late += (beatsLate() - view.late) * .01;     // a new measurement slides in unnoticed
  const pts = beats.filter(b => b.t - view.late >= t0 - 3).map(b => [b.t - view.late - b.rr / 2000, 60000 / b.rr]);   // a rate belongs to the middle of its beat
  let Y = null;
  if (pts.length > 1) {
    let lo = Math.min(...pts.map(p => p[1])), hi = Math.max(...pts.map(p => p[1]));
    lo = Math.floor(lo / 5) * 5 - 5; hi = Math.ceil(hi / 5) * 5 + 5; if (hi - lo < 20) hi = lo + 20;
    if (big && hi - lo < 35) { const mid = (lo + hi) / 2; lo = mid - 17.5; hi = mid + 17.5; }      // in a session a small swing must look small
    const k = view.lo == null || t1 - view.t > 5 ? 1 : 1 - Math.exp(-(t1 - view.t) / 1.5);      // the scale glides to its new range
    view.lo = k === 1 ? lo : view.lo + (lo - view.lo) * k; view.hi = k === 1 ? hi : view.hi + (hi - view.hi) * k; view.t = t1;
    Y = v => base - (v - view.lo) / (view.hi - view.lo) * h;
    if (!big) for (let v = Math.ceil(view.lo / 10) * 10; v <= view.hi; v += 10) { g.strokeStyle = col('--line'); g.lineWidth = 1; g.beginPath(); g.moveTo(padL, Y(v)); g.lineTo(W, Y(v)); g.stroke(); }
    const p = pts.map(([t, v]) => [X(t), Y(v)]).filter((q, i, all) => !i || q[0] > all[i - 1][0]);
    g.strokeStyle = col('--heart'); g.lineWidth = 2.2 * u;
    const far = 4 / (60 + ahead) * w; let from = 0;          // no line across a stretch without heartbeats
    for (let i = 1; i <= p.length; i++) if (i === p.length || p[i][0] - p[i - 1][0] > far) { if (i - from > 1) { curve(g, p.slice(from, i)); g.stroke(); } from = i; }
    const e = p[p.length - 1]; g.beginPath(); g.arc(e[0], e[1], 3.6 * u, 0, 7); g.fillStyle = col('--heart'); g.fill();
  }
  if (big) {                                        // the past and the future dissolve at the edges
    g.globalCompositeOperation = 'destination-out';
    for (const [x0, x1] of [[padL, padL + w * .14], [W, W - w * .1]]) {
      const f = g.createLinearGradient(x0, 0, x1, 0); f.addColorStop(0, '#000'); f.addColorStop(1, '#0000'); g.fillStyle = f; g.fillRect(Math.min(x0, x1), 0, Math.abs(x1 - x0), H);
    }
  }
  g.restore();
  g.font = `${10 * u}px ${col('--mono')}`; g.fillStyle = col('--ink-soft'); g.textAlign = 'right';
  if (Y) { if (!big || settings.show === 'all') for (let v = Math.ceil(view.lo / 10) * 10; v <= view.hi; v += 10) if (Y(v) > 9 * u && Y(v) < base) g.fillText(v, padL - 6 * u, Y(v) + 3 * u); }
  else { g.textAlign = 'center'; g.fillText(connected ? 'Waiting for heartbeats…' : 'Connect the strap to see your heart rate', W / 2, H / 2); }
  if (!big) { g.textAlign = 'left'; g.fillText('−60 s', padL, H - 4); }
  g.textAlign = 'center'; g.fillText('now', X(t1), H - (big ? 2 : 4));
}
function liveLoop() {
  const c = run?.kind === 'assess' ? $('aChart') : $('chart');
  if (c.offsetParent) drawLive(c, run?.pacer || null);
  requestAnimationFrame(liveLoop);
}
requestAnimationFrame(liveLoop);

// How late the strap reports beats: measured every 10 s from the last 100 s, the session's middle value counts.
const beatsLate = () => { const v = [...(run?.late || [])].sort((a, b) => a - b); return v[v.length >> 1] ?? D.BEATS_LATE; };
setInterval(() => { if (run) { const t = now(), d = D.beatDelay(beats, acc, t - 100, t); if (d != null) run.late.push(d); } }, 10000);

// Rolling metrics, once a second during a run.
function metrics(pacer, since) {
  const t1 = now(), t0 = Math.max(since, t1 - 64);
  if (t1 - since < 30) return null;
  const hr = D.hrSeries(beats, t0, t1);
  const gaps = D.beatGaps(beats, t0, t1), coh = gaps.length ? null : D.coherence(hr);
  const rsa = pacer ? D.rsaAmplitude(D.hrSeries(beats, Math.max(since, t1 - 60), t1), Math.max(since, t1 - 60) - pacer.t0, pacer.tin, pacer.tout, D.FS, gaps.map(g => g.map(x => x - pacer.t0))) : null;
  const br = D.breathing(acc, Math.max(since, t1 - 45), t1, D.FS, pacer ? pacer.tin + pacer.tout : 0);
  return { coh: coh?.fraction ?? null, rsa, br: br?.rate ?? null, vr: pacer ? D.ventRatio(br, restVent()) : null, hr: D.meanHR(beats.filter(b => b.t > t1 - 10)) };
}
// Resting air-per-minute baseline: this session's resting minute only. On another day the strap sits differently.
const restVent = () => run?.restVent ?? null;
let bigSince = null;
function breathCue(m) {
  // Over-breathing cue: needs 20 s in a row above the threshold, clears as soon as it drops back.
  if (m?.vr != null && m.vr > D.OVERBREATHE) bigSince ??= now(); else bigSince = null;
  const hide = bigSince == null || now() - bigSince < 20;
  if (hide !== $('cue').hidden) note('breathe smaller', hide ? 'hidden' : 'shown');
  $('cue').hidden = hide;
}
function showNums(m) {
  if (m) run?.screen?.push([r3(now() - run.tStart), r1(m.hr), r1(m.rsa), m.coh == null ? null : r3(m.coh), r1(m.br), m.vr == null ? null : r3(m.vr)]);
  breathCue(m);
  $('nVol').innerHTML = m?.vr != null ? `${m.vr.toFixed(1)}<small>×</small>` : '–';
  $('nRSA').innerHTML = m?.rsa != null ? `${Math.round(m.rsa)} <small>bpm</small>` : '–';
  $('nCoh').innerHTML = m?.coh != null ? `${Math.round(m.coh * 100)}<small>%</small>` : '–';
  $('nBR').innerHTML = m?.br != null ? `${m.br.toFixed(1)} <small>/ min</small>` : '–';
}

// ---------------- practice ----------------
const times = () => D.rateToTimes(settings.bpm, settings.ratioIn);
function scale(id, key) {
  const el = $(id); el.innerHTML = '';
  for (let i = 0; i <= 10; i++) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = i; b.setAttribute('aria-pressed', 'false');
    b.onclick = () => { const on = el.dataset.v === String(i); el.dataset.v = on ? '' : i; [...el.children].forEach(c => c.setAttribute('aria-pressed', !on && c === b)); };
    el.appendChild(b);
  }
  el.dataset.v = '';
}
const scaleVal = id => $(id).dataset.v === '' ? null : +$(id).dataset.v;
scale('anxBefore'); scale('anxAfter'); scale('focusAfter');

function syncPractice() {
  const { tin, tout } = times();
  $('rateText').textContent = `${settings.bpm.toFixed(2).replace(/0$/, '')} / min · ${tin} in · ${tout} out`;
  document.querySelectorAll('#ratio button').forEach(b => b.setAttribute('aria-pressed', Math.abs(+b.dataset.r - settings.ratioIn) < .01));
  document.querySelectorAll('#length button').forEach(b => b.setAttribute('aria-pressed', +b.dataset.min === settings.mins));
  const tog = (id, on, a, b) => { $(id).setAttribute('aria-pressed', on); $(id).textContent = on ? a : b; };
  tog('baseline', settings.baseline, 'First, 1 min breathing normally', 'Skip');
  tog('sound', settings.sound, 'Soft tones', 'Silent'); tog('glowtog', settings.glow, 'Screen glow', 'Off'); tog('fulltog', settings.full, 'When a session starts', 'Off'); tog('feeltog', settings.feel, 'Heart line hides 1 min in 3', 'Off');
  document.querySelectorAll('#show button').forEach(b => b.setAttribute('aria-pressed', b.dataset.s === settings.show));
  if (!run) { $('count').textContent = `${settings.bpm.toFixed(2).replace(/0$/, '')} / min`; }
  syncAssessIntro(); syncHint();
}
$('rateDown').onclick = () => { settings.bpm = Math.max(4, Math.round((settings.bpm - .25) * 4) / 4); saveSettings(); syncPractice(); };
$('rateUp').onclick = () => { settings.bpm = Math.min(7, Math.round((settings.bpm + .25) * 4) / 4); saveSettings(); syncPractice(); };
$('ratio').onclick = e => { const b = e.target.closest('button'); if (b) { settings.ratioIn = +b.dataset.r; saveSettings(); syncPractice(); } };
$('length').onclick = e => { const b = e.target.closest('button'); if (b) { settings.mins = +b.dataset.min; saveSettings(); syncPractice(); } };
$('show').onclick = e => { const b = e.target.closest('button'); if (b) { settings.show = b.dataset.s; saveSettings(); syncPractice(); updateButtons(); } };
$('feeltog').onclick = () => { settings.feel = !settings.feel; saveSettings(); syncPractice(); };
$('fulltog').onclick = () => { settings.full = !settings.full; saveSettings(); syncPractice(); };
$('baseline').onclick = () => { settings.baseline = !settings.baseline; saveSettings(); syncPractice(); };
$('sound').onclick = () => { settings.sound = !settings.sound; saveSettings(); syncPractice(); };
$('glowtog').onclick = () => { settings.glow = !settings.glow; saveSettings(); syncPractice(); };

// Sessions start only on heartbeats that are actually arriving, not on what Bluetooth says (see h10.js), and say so
// out loud mid-session if they stop: the heart line may be hidden, so silence would go unnoticed.
const beatsFlowing = () => beats.length > 0 && now() - beats[beats.length - 1].t < 5;
// The H10's motion sensor usually starts within seconds, but has taken 30. Starting without it costs the resting breathing
// rate and the "breathe smaller" cue, so Begin waits for it, though never long: a session works on heartbeats alone.
const motionLate = () => !!strap?.acc && now() - connectedAt < 60 && !(acc.length && now() - acc[acc.length - 1].t < 5);
const ready = () => connected && beatsFlowing() && !motionLate();
function noBeatCheck(t) {
  const ok = !run || t - Math.max(beats.length ? beats[beats.length - 1].t : 0, run.tStart) < 10;
  if (!ok && $('noBeat').hidden) { note('lost-signal sound'); tone(294, .9); setTimeout(() => tone(220, 1.4), 450); }   // eyes may be closed
  $('noBeat').hidden = ok;
}
setInterval(() => { if (!run) updateButtons(); }, 1000);
function updateButtons() {
  const noBt = !SIM && !bluetoothAvailable(), live = ready();
  const wait = connected && beatsFlowing() ? 'Waiting for the motion sensor…' : 'Waiting for heartbeats…';
  if (!run) $('noBeat').hidden = true;
  $('go').disabled = noBt || (connected && !live); $('go').textContent = !connected ? 'Connect strap' : live ? 'Begin' : wait;
  document.body.classList.toggle('running', !!run); document.body.dataset.show = run?.kind === 'assess' ? 'test' : settings.show;
  $('aGo').disabled = !live; $('aGo').textContent = !connected ? 'Connect the strap first' : live ? 'Begin' : wait;
  document.querySelectorAll('.tabs button').forEach(b => b.disabled = !!run && b.getAttribute('aria-selected') !== 'true');
}

$('go').onclick = () => { if (!run) connected ? ready() && startPractice() : $('connect').click(); };

let starting = false;                          // a double click on Begin must not start two sessions
async function startPractice() {
  if (starting) return; starting = true;
  enterFull();                                 // before any await: full screen needs the click itself
  await wake(); starting = false;
  const { tin, tout } = times(), t = now();
  beats = beats.filter(b => b.t > t - 5);
  run = {
    kind: 'practice', tStart: t, tin, tout, bpm: settings.bpm, mins: settings.mins, baseline: settings.baseline,
    tPaced: settings.baseline ? t + 60 : t, anxietyBefore: scaleVal('anxBefore'), samples: [], lastPhase: '', chestLog: [], chestN: 0, ...newRecording(),
  };
  run.pacer = run.baseline ? null : { t0: run.tPaced, tin, tout };
  if (!run.baseline) simPaced(tin, tout, run.tPaced); else simFree();
  $('before').hidden = true; $('after').hidden = true;
  run.tick = setInterval(practiceTick, 1000);
  run.loop = setInterval(practiceFrame, 250);   // rAF stops in hidden tabs; this keeps the pacer and timing going
  updateButtons(); requestAnimationFrame(practiceFrame);
}
function practiceFrame(fromRaf) {
  if (run?.kind !== 'practice') return;
  const t = now(); noBeatCheck(t);
  const total = run.tPaced + run.mins * 60 - run.tStart;
  $('barText').textContent = `${fmt(total - (t - run.tStart))} left`;
  if (t < run.tPaced) {
    setPhase('phase', 'Rest'); $('count').textContent = `Breathe normally\n${Math.ceil(run.tPaced - t)} s`;
    setRing('p', 0, (t - run.tStart) / total);
  } else {
    if (!run.pacer) { run.pacer = { t0: run.tPaced, tin: run.tin, tout: run.tout }; simPaced(run.tin, run.tout, run.tPaced); }
    const p = (t - run.tPaced) % (run.tin + run.tout), inhale = p < run.tin;
    const ph = inhale ? 'In' : 'Out';
    if (ph !== run.lastPhase) { run.lastPhase = ph; tone(inhale ? 523 : 392, inhale ? 1.2 : 1.6); }
    setPhase('phase', ph); $('count').textContent = settings.show === 'all' ? Math.ceil(inhale ? run.tin - p : run.tin + run.tout - p) : '';
    const feel = settings.feel && settings.show !== 'breath' && D.feelAt(t - run.tPaced, run.mins * 60) ? 'on' : '';
    if (feel !== (document.body.dataset.feel || '')) { document.body.dataset.feel = feel; note('feel it first', feel || 'off'); }
    setRing('p', D.pacerVolume(t - run.tPaced, run.tin, run.tout), (t - run.tStart) / total);
    if (t >= run.tPaced + run.mins * 60) { finishPractice(false); return; }
  }
  if (fromRaf !== false && typeof fromRaf === 'number') requestAnimationFrame(practiceFrame);
}
function practiceTick() {
  const t = now();
  if (t < run.tPaced) { showNums(metrics(null, run.tStart)); return; }
  const m = metrics(run.pacer, run.tPaced);
  showNums(m); if (m) run.samples.push(m);
}
// Resting breathing and air per minute were measured differently in the first sessions, and wrongly: left out for those.
const resultRows = s => {
  const row = (k, v) => v == null ? '' : `<div><dt>${k}</dt><dd>${v}</dd></div>`;
  return row('Paced', `${s.pacedMin} min`) + row('Swing per breath', s.rsa != null ? `${s.rsa} bpm` : null)
    + row('Steady rhythm', s.coherence != null ? `${s.coherence}%` : null) + row('Your breathing', s.breathRate != null ? `${s.breathRate} <small>pace ${s.bpm}</small>` : null)
    + row('Resting HRV', s.restRMSSD != null ? `${s.restRMSSD} ms` : null) + row('Resting heart rate', s.restHR != null ? `${Math.round(s.restHR)} bpm` : null)
    + row('Resting breathing', s.restBreath != null && s.restMethod === 'breaths' ? `${s.restBreath} / min` : null)
    + row('Air per minute vs rest', s.ventRatio != null && 'beatsLate' in s ? `${s.ventRatio}×${s.ventRatio > D.OVERBREATHE ? ' — breathe smaller next time' : ''}` : null)
    + (s.lostSec ? row('Signal lost', `${s.lostSec} s, left out of these numbers`) : '')
    + (s.artifactPct > 5 ? row('Signal', `${s.artifactPct}% of beats corrected — wet the pads, snug the strap`) : '');
};
// The swing chart of one session, live or saved. b: beats timed from the start of the session.
function sessionSwings(b, s, { tPaced = s.restHR != null ? 60 : 0, end = tPaced + s.pacedMin * 60, events = [], late = s.beatsLate ?? D.BEATS_LATE } = {}) {
  const total = end - late - tPaced, own = b.map(x => ({ ...x, t: x.t - late - tPaced })), hidden = [];
  for (const [t, name, on] of events) if (name === 'feel it first') { if (on === 'on') hidden.push([t - tPaced, total]); else if (hidden.length) hidden[hidden.length - 1][1] = t - tPaced; }
  return swingChart(D.breathSwings(D.hrSeries(own, 0, total), 0, s.tin, s.tout, D.FS, D.beatGaps(own, 0, total)), total, hidden);
}
function finishPractice(early) {
  const late = beatsLate(), measured = run.late.length > 0; clearInterval(run.tick); clearInterval(run.loop); note(early ? 'stopped' : 'finished'); const r = run; run = null; r.tEnd = r.tStop = now(); simFree(); document.body.dataset.feel = '';
  setRing('p', 0, 0); sleepScreen(); updateButtons(); bigSince = null; $('cue').hidden = true;
  $('phase').textContent = 'Done'; $('count').textContent = '';
  if (!early) { tone(659, 2.4); setTimeout(() => tone(523, 2.8), 500); }
  const paced = Math.max(0, r.tEnd - r.tPaced);
  if (paced < 60) { leaveFull(); $('before').hidden = false; $('phase').textContent = 'Ready'; syncPractice(); return; }
  // Session summary.
  const base = r.baseline ? beats.filter(b => b.t >= r.tStart + 5 && b.t < r.tPaced) : [];
  const pb = beats.filter(b => b.t >= r.tPaced + 30 && b.t <= r.tEnd);
  const hr = D.hrSeries(beats, r.tPaced + 30, r.tEnd);
  const median = k => { const v = r.samples.map(s => s[k]).filter(x => x != null).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : null; };
  const mean = k => { const v = r.samples.map(s => s[k]).filter(x => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  // Time without heartbeats is left out of every number; the phase comes from the longest unbroken stretch.
  const gaps = D.beatGaps(beats, r.tPaced, r.tEnd), lost = gaps.reduce((a, [p, q]) => a + q - p, 0);
  let clean = [0, 0], from = r.tPaced + 30;
  for (const [p, q] of [...gaps, [r.tEnd, r.tEnd]]) { if (p - from > clean[1] - clean[0]) clean = [from, p]; from = Math.max(from, q); }
  const at = clean.map(x => Math.round((x - r.tPaced - 30) * D.FS));
  const breath = Float64Array.from({ length: hr?.length || 0 }, (_, i) => D.pacerVolume(30 + i / D.FS - late, r.tin, r.tout));   // the guide when those beats happened
  const ph = hr && at[1] > at[0] ? D.phaseAt(hr.subarray(...at), breath.subarray(...at), 1 / (r.tin + r.tout)) : null;
  const s = {
    id: `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-p`, type: 'practice', device: SIM ? 'sim' : 'H10',
    start: new Date(Date.now() - (r.tEnd - r.tStart) * 1000).toISOString(), pacedMin: r1(paced / 60),
    bpm: r.bpm, tin: r.tin, tout: r.tout,
    rsa: r1(D.rsaAmplitude(hr, 30, r.tin, r.tout, D.FS, gaps.map(g => g.map(x => x - r.tPaced)))), coherence: mean('coh') == null ? null : r1(mean('coh') * 100), breathRate: r1(median('br')),
    phase: ph == null ? null : Math.round(ph), beatsLate: measured ? Math.round(late * 100) / 100 : null,
    pacedHR: r1(D.meanHR(pb)), pacedRMSSD: r1(D.rmssd(pb)),
    restHR: r1(D.meanHR(base)), restRMSSD: r1(D.rmssd(base)), restBreath: r.baseline ? r1(r.restBreath) : null, restMethod: r.restBreath ? 'breaths' : null, restVent: r.restVent ? Math.round(r.restVent * 100) / 100 : null,
    ventRatio: r1(mean('vr')), bigBreathPct: Math.round(100 * r.samples.filter(x => x.vr != null && x.vr > D.OVERBREATHE).length / Math.max(r.samples.filter(x => x.vr != null).length, 1)),
    artifactPct: r1(100 * pb.filter(b => b.art).length / Math.max(pb.length, 1)), lostSec: Math.round(lost), anxietyBefore: r.anxietyBefore,
  };
  pendingSession = { summary: s, beats: beats.filter(b => b.t >= r.tStart).map(b => [r1(b.t - r.tStart), b.rr, b.art ? 1 : 0]), chest: r.chestLog };
  stashRaw(s.id, () => recording(r, s.id));
  stash(pendingSession);                       // closing the tab now still keeps the session, just without ratings
  $('result').innerHTML = resultRows(s);
  $('swings').replaceChildren(sessionSwings(beats.map(b => ({ ...b, t: b.t - r.tStart })), s, { tPaced: r.tPaced - r.tStart, end: r.tEnd - r.tStart, events: r.events, late }));
  scale('anxAfter'); scale('focusAfter');
  $('after').hidden = false;
}
// Resting breathing rate is measured at the end of the resting minute, breath by breath; left blank if it was restless.
setInterval(() => {
  if (run?.kind === 'practice' && run.baseline && !run.restBreath && now() >= run.tPaced - 1) {
    const rb = D.breathing(acc, run.tStart + 10, run.tPaced);
    run.restBreath = rb?.steady ? rb.perMin : null; run.restVent = rb?.steady ? rb.vent : null;
  }
}, 500);

let pendingSession = null;
$('save').onclick = async () => {
  const s = pendingSession; if (!s) return;
  leaveFull();
  s.summary.anxietyAfter = scaleVal('anxAfter'); s.summary.focusAfter = scaleVal('focusAfter');
  pendingSession = null;                       // before storing: its recording may go up now
  await store(s);
  $('after').hidden = true; $('before').hidden = false; scale('anxBefore');
  $('phase').textContent = 'Saved'; syncPractice();
};
$('discard').onclick = () => { leaveFull(); if (pendingSession) { unstash(pendingSession.summary.id); unstashRaw(pendingSession.summary.id); } pendingSession = null; $('after').hidden = true; $('before').hidden = false; scale('anxBefore'); $('phase').textContent = 'Ready'; syncPractice(); };

// Saving: the server is the record; localStorage holds anything the server didn't take, retried on load.
const pending = () => JSON.parse(localStorage.getItem('bf-pending') || '[]');
function unstash(id) { localStorage.setItem('bf-pending', JSON.stringify(pending().filter(s => s.summary.id !== id))); }
function stash(s) {                            // newest copy of a session wins
  if (SIM && !SIM_SAVE) return;
  const all = JSON.stringify(pending().filter(x => x.summary.id !== s.summary.id).concat(s));
  try { localStorage.setItem('bf-pending', all); }
  catch { for (const id of raws.keys()) localStorage.removeItem(RAW + id); localStorage.setItem('bf-pending', all); }   // out of room: the session matters more than its recording
}
// Recordings travel separately and after the session itself, so a failed upload can only cost the recording. They wait in
// memory, and in localStorage when they fit.
const RAW = 'bf-raw:', raws = new Map();
function stashRaw(id, make) {
  if (SIM && !SIM_SAVE) return;
  try { const j = JSON.stringify(make()); raws.set(id, j); localStorage.setItem(RAW + id, j); } catch (e) { console.warn('recording kept in memory only', e); }
}
function unstashRaw(id) { raws.delete(id); localStorage.removeItem(RAW + id); }
async function flushRaw() {
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k.startsWith(RAW) && !raws.has(k.slice(RAW.length))) raws.set(k.slice(RAW.length), localStorage.getItem(k)); }
  const waiting = new Set(pending().map(p => p.summary.id));
  for (const [id, j] of [...raws]) {
    if (waiting.has(id) || pendingSession?.summary.id === id) continue;
    // The reply is read even though it isn't used: unread, it keeps the request open.
    try { const r = await fetch('api/raw', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: j }); await r.text(); if (r.ok) unstashRaw(id); } catch { }
  }
}
async function store(s) {
  sessions = sessions.filter(x => x.id !== s.summary.id).concat(s.summary);
  if (SIM && !SIM_SAVE) return;
  stash(s);
  await flush();
}
async function flush() {
  for (const s of pending()) { try { await api('sessions', s); unstash(s.summary.id); } catch { } }
  flushRaw();                                  // not waited for: the page doesn't need it
}

// ---------------- find my rate ----------------
function assessRates() {
  if (settings.assessMode === 'fine') {
    const c = Math.min(6.0, Math.max(5.0, settings.bpm));
    return [c + .5, c + .25, c, c - .25, c - .5];
  }
  return [6.5, 6.0, 5.5, 5.0, 4.5];
}
function syncAssessIntro() {
  const rates = assessRates();
  document.querySelectorAll('#aMode button').forEach(b => b.setAttribute('aria-pressed', b.dataset.mode === settings.assessMode));
  $('aRates').textContent = rates.map(r => r.toFixed(2).replace(/0$/, '')).join(' → ') + ' / min';
  $('aTakes').textContent = `${Math.round((60 + rates.length * 120 + (rates.length - 1) * 120) / 60)} min`;
}
$('aMode').onclick = e => { const b = e.target.closest('button'); if (b) { settings.assessMode = b.dataset.mode; saveSettings(); syncAssessIntro(); } };
$('aGo').onclick = startAssess;

async function startAssess() {
  if (starting || !beatsFlowing()) return; starting = true;
  enterFull();
  await wake(); starting = false;
  const rates = assessRates(), t = now(), steps = [];
  let c = t + 60;
  steps.push({ kind: 'rest', a: t, b: c });
  rates.forEach((bpm, i) => {
    const { tin, tout } = D.rateToTimes(bpm, settings.ratioIn);
    steps.push({ kind: 'paced', bpm, tin, tout, a: c, b: c + 120 }); c += 120;
    steps.push({ kind: 'rest', a: c, b: c + (i < rates.length - 1 ? 120 : 20), after: i }); c += i < rates.length - 1 ? 120 : 20;
  });
  beats = beats.filter(b => b.t > t - 5);
  run = { kind: 'assess', tStart: t, steps, idx: 0, blocks: [], tEnd: c, lastPhase: '', ...newRecording() };
  $('aIntro').hidden = true; $('aDone').hidden = true; $('aRun').hidden = false; $('aFail').hidden = true;
  run.loop = setInterval(assessFrame, 250);
  simFree(); updateButtons(); requestAnimationFrame(assessFrame);
}
function assessFrame() {
  if (run?.kind !== 'assess') return;
  const t = now(); let st = run.steps[run.idx];
  if (t >= st.b) {
    if (st.kind === 'paced') {
      run.blocks.push({ bpm: st.bpm, rsa: null }); run.unscored = st;      // scored below, once its last beats are in
      askComfort(run.blocks.length - 1, st.bpm);
    }
    run.idx++;
    if (run.idx >= run.steps.length) { endAssess(false); return; }
    st = run.steps[run.idx];
    if (st.kind === 'paced') { $('comfort').hidden = true; run.pacer = { t0: st.a, tin: st.tin, tout: st.tout }; simPaced(st.tin, st.tout, st.a); }
    else { run.pacer = null; simFree(); tone(330, 2); }
  }
  if (run.unscored && t >= run.unscored.b + 4) scoreLast(run);
  const nPaced = run.steps.filter(s => s.kind === 'paced').length, k = run.steps.slice(0, run.idx + 1).filter(s => s.kind === 'paced').length;
  const prog = (t - run.tStart) / (run.tEnd - run.tStart);
  // The heart line is hidden in the test, so a strap that has stopped sending must be said out loud.
  noBeatCheck(t);
  $('barText').textContent = `Rate ${Math.max(k, 1)} of ${nPaced} · ${fmt(run.tEnd - t)} left`;
  if (st.kind === 'paced') {
    const p = (t - st.a) % (st.tin + st.tout), inhale = p < st.tin, ph = inhale ? 'In' : 'Out';
    if (ph !== run.lastPhase) { run.lastPhase = ph; tone(inhale ? 523 : 392, inhale ? 1.2 : 1.6); }
    setPhase('aPhase', ph); $('aCount').textContent = `${st.bpm.toFixed(2).replace(/0$/, '')} / min · ${fmt(st.b - t)}`;
    $('aStep').textContent = `Rate ${k} of ${nPaced}: ${st.bpm.toFixed(2).replace(/0$/, '')} breaths / min`;
    setRing('a', D.pacerVolume(t - st.a, st.tin, st.tout), prog);
  } else {
    run.lastPhase = '';
    setPhase('aPhase', 'Rest'); $('aCount').textContent = `Breathe normally\n${fmt(st.b - t)}`;
    $('aStep').textContent = k < nPaced ? `Rest, then rate ${k + 1} of ${nPaced}` : 'Last rest';
    setRing('a', 0, prog);
  }
  if (typeof arguments[0] === 'number') requestAnimationFrame(assessFrame);
}
function scoreLast(r) {
  const st = r.unscored; if (!st) return; r.unscored = null;
  const late = D.beatDelay(beats, acc, st.a, st.b) ?? beatsLate();
  Object.assign(r.blocks[r.blocks.length - 1], D.scoreBlock(beats, st.a, st.b, st.tin, st.tout, acc, late), { bpm: st.bpm, late });
}
function askComfort(i, bpm) {
  $('comfort').hidden = false; $('comfortQ').textContent = `How did ${bpm.toFixed(2).replace(/0$/, '')} / min feel?`;
  $('comfort').querySelectorAll('button').forEach(b => {
    b.setAttribute('aria-pressed', 'false');
    b.onclick = () => { const blk = (run?.blocks || lastBlocks)[i]; if (blk) blk.comfort = b.dataset.c; note(`felt ${rateText(bpm)}`, b.dataset.c); $('comfort').hidden = true; if (!run) showAssessResult(lastBlocks, lastAssess); };
  });
}
let lastBlocks = null, lastAssess = null;
const rateText = x => x.toFixed(2).replace(/0$/, '');
const RECENT = 28 * 864e5;                     // a rate older than this is due a recheck
const tests = () => sessions.filter(s => s.type === 'assessment' && s.recommended != null && !s.partial && (SIM || s.device !== 'sim'));
const recentTests = () => tests().filter(s => Date.now() - Date.parse(s.start) < RECENT).slice(-3);
function syncHint() {
  const all = tests(), n = recentTests().length, el = $('rateHint');
  const days = all.length ? Math.round((Date.now() - Date.parse(all[all.length - 1].start)) / 864e5) : 0;
  el.hidden = n >= 2;
  el.firstElementChild.textContent = !all.length ? `${rateText(settings.bpm)} / min is a starting guess, not measured yet.`
    : !n ? `Your rate was last tested ${days} days ago.` : 'Your rate has been tested once. Repeat it on another day: it moves around.';
}
$('rateHint').querySelector('button').onclick = () => document.querySelector('.tabs [data-view="assess"]').click();
function endAssess(early) {
  scoreLast(run); note(early ? 'stopped' : 'finished'); const r = run; r.tStop = now(); clearInterval(r.loop); run = null; simFree(); sleepScreen(); updateButtons(); setRing('a', 0, 0);
  $('aRun').hidden = true;
  const scored = r.blocks.filter(b => b.rsa != null).length;
  if (scored < 3) {
    leaveFull(); $('aIntro').hidden = false; $('comfort').hidden = true;
    if (!early || r.blocks.length) {           // say why, and keep the beats so it can be looked into
      const lost = r.blocks.filter(b => b.rsa == null).map(b => rateText(b.bpm));
      $('aFail').textContent = (early ? `Stopped with ${scored} of ${r.steps.filter(s => s.kind === 'paced').length} rates scored; a result needs 3. The recording is saved.` : 'No result.')
        + (lost.length ? ` The heart signal dropped out during ${lost.join(', ')} / min. Check the strap before the next test.` : '');
      $('aFail').hidden = false;
      const id = `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-a`; stashRaw(id, () => recording(r, id));
      store({ summary: { id, type: 'assessment-incomplete', device: SIM ? 'sim' : 'H10', start: new Date(Date.now() - (now() - r.tStart) * 1000).toISOString(), blocks: r.blocks.map(b => ({ bpm: b.bpm, rsa: r1(b.rsa), comfort: b.comfort || null })) }, beats: beats.filter(b => b.t >= r.tStart).map(b => [r1(b.t - r.tStart), b.rr, b.art ? 1 : 0]) });
    }
    return;
  }
  tone(659, 2.4); setTimeout(() => tone(523, 2.8), 500);
  const planned = r.steps.filter(s => s.kind === 'paced').length;
  lastBlocks = r.blocks; lastAssess = { partial: r.blocks.length < planned, planned, id: `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-a`, start: new Date(Date.now() - (now() - r.tStart) * 1000).toISOString(), beats: beats.filter(b => b.t >= r.tStart).map(b => [r1(b.t - r.tStart), b.rr, b.art ? 1 : 0]) };
  stashRaw(lastAssess.id, () => recording(r, lastAssess.id));
  showAssessResult(lastBlocks, lastAssess);
}
function showAssessResult(blocks, meta) {
  const ranked = D.rankBlocks(blocks.map(b => ({ ...b })));
  const best = ranked[0];
  $('aDone').hidden = false;
  const unrated = blocks.some(b => b.rsa != null && !b.comfort);
  // Kept at once, so a 19-minute test survives Back or a closed tab; sent when every rate has been rated or you leave.
  const rec = { summary: { id: meta.id, type: 'assessment', device: SIM ? 'sim' : 'H10', start: meta.start, recommended: best?.bpm ?? null, ...(meta.partial ? { partial: true } : {}), ratioIn: settings.ratioIn,
    blocks: blocks.map(b => ({ bpm: b.bpm, rsa: r1(b.rsa), coherence: b.coherence == null ? null : r1(b.coherence * 100), phase: b.phase == null ? null : Math.round(b.phase), beatsLate: b.late == null ? null : Math.round(b.late * 100) / 100, breathRate: r1(b.breathRate), comfort: b.comfort || null, artifactPct: r1((b.artifacts || 0) * 100) })) },
    beats: meta.beats };
  const save = async () => { if (meta.saved) return; meta.saved = true; await store(rec); renderHistory(); syncHint(); };
  if (!unrated) save(); else if (!meta.saved) stash(rec);
  // A test stopped early never tried the slowest rates, so it doesn't count towards the pooled rate.
  const recent = recentTests().filter(s => s.id !== meta.id).concat(best && !meta.partial ? rec.summary : []).slice(-3), use = best ? (recent.length ? D.pooledRate(recent.map(s => s.recommended)) : best.bpm) : null;
  $('aVerdict').textContent = best ? `${meta.partial ? `Best of the ${blocks.length} rates tested` : 'Your best rate today'}: ${best.bpm.toFixed(2).replace(/0$/, '')} breaths / min` : 'No usable rate — every rate was hard or the signal dropped';
  const ph = (p, coh) => p == null || coh == null || coh < 0.4 ? '–' : Math.abs(p) <= 30 ? 'in step' : p < 0 ? `lags ${Math.round(-p)}°` : `leads ${Math.round(p)}°`;
  $('aTable').innerHTML = `<tr><th>Rate</th><th>Swing per breath</th><th>Steady rhythm</th><th>Heart vs breath</th><th>You breathed</th><th>Felt</th></tr>` +
    blocks.map(b => `<tr class="${best && b.bpm === best.bpm ? 'best' : ''}"><td>${b.bpm.toFixed(2).replace(/0$/, '')} / min</td><td>${b.rsa != null ? b.rsa.toFixed(1) + ' bpm' : '–'}</td><td>${b.coherence != null ? Math.round(b.coherence * 100) + '%' : '–'}</td><td>${ph(b.phase, b.coherence)}</td><td>${b.breathRate != null ? b.breathRate.toFixed(1) : '–'}</td><td>${b.comfort || (b.rsa != null ? `<span class="rateit" data-i="${blocks.indexOf(b)}">${['easy', 'ok', 'hard'].map(c => `<button class="small" type="button" data-c="${c}">${c}</button>`).join('')}</span>` : '–')}${(b.artifacts || 0) > 0.05 ? ' · <i>noisy signal</i>' : ''}</td></tr>`).join('');
  $('aWhy').textContent = (meta.partial ? `Stopped after ${blocks.length} of ${meta.planned} rates, so a slower one may suit you better. ${recent.length === 1 ? `The button keeps ${rateText(use ?? recent[0].recommended)} / min, from your last full test. ` : ''}` : '') + (use != null && recent.length > 1 ? `Across your last ${recent.length} full tests (${recent.map(s => rateText(s.recommended)).join(', ')}) the middle is ${rateText(use)} / min. ` : '') + (unrated ? 'Unrated rates count as OK. ' : '') +
    'Ranked on: heart rate rising and falling in step with the breath, the biggest swing per breath, and one clean rhythm. If two are close, the easier one wins. Rates marked hard are left out. "You breathed" is measured from the chest strap; if it is far from the rate, the pacer was hard to follow.';
  $('aUse').textContent = use != null ? `Use ${rateText(use)} / min for practice` : 'Back';
  const leave = () => { leaveFull(); save(); $('comfort').hidden = true; $('aDone').hidden = true; $('aIntro').hidden = false; };
  $('aUse').onclick = () => { if (use != null) { settings.bpm = use; saveSettings(); syncPractice(); } leave(); };
  $('aAgain').onclick = leave;
  $('comfort').hidden = true;
  $('aTable').onclick = e => { const c = e.target.closest('.rateit button'); if (c) { blocks[+c.parentNode.dataset.i].comfort = c.dataset.c; showAssessResult(blocks, meta); } };
}
function renderHistory() {
  const a = sessions.filter(s => s.type === 'assessment').slice(-8).reverse();
  $('aHist').innerHTML = a.length ? `<tr><th>Date</th><th>Best rate</th><th>Swing at best</th></tr>` + a.map(s => {
    const b = s.blocks?.find(x => x.bpm === s.recommended);
    return `<tr><td>${esc(new Date(s.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</td><td>${esc(s.recommended)} / min${s.partial ? ' (stopped early)' : ''}</td><td>${esc(b?.rsa)} bpm</td></tr>`;
  }).join('') : '<tr><td class="note">None yet.</td></tr>';
}

// ---------------- progress ----------------
const DAY = 864e5;
function tip(e, html) { const t = $('tip'); if (!html) { t.hidden = true; return; } t.innerHTML = html; t.hidden = false; t.style.left = Math.min(e.clientX + 12, innerWidth - t.offsetWidth - 8) + 'px'; t.style.top = (e.clientY - t.offsetHeight - 10) + 'px'; }

// Every Progress chart covers the same whole weeks, Monday to Sunday, ending with this one, on the same axis, so they can be read against each other.
const WEEKS = 8;
function weekStarts() {             // WEEKS + 1 Mondays at midnight; stepped by calendar day, so a clock change doesn't shift them
  const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - 7 * (WEEKS - 1));
  return Array.from({ length: WEEKS + 1 }, (_, i) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7 * i).getTime());
}
const weekAxis = (starts, X, bottom, H) => starts.map((t, i) => `<line class="grid" x1="${X(t).toFixed(1)}" x2="${X(t).toFixed(1)}" y1="${bottom}" y2="${bottom + 4}"/>` +
  (i % 2 || i === WEEKS ? '' : `<text class="axis" x="${X(t).toFixed(1)}" y="${H - 4}" text-anchor="middle">${new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</text>`)).join('');

// One-axis time chart ('' until a series has two points): dots (+ optional 7-day line) per series, hover crosshair with every series' value.
// The practice just done: a dot per breath, and a line through the average of five, because single breaths vary a lot.
// The scale is the same for every session unless one goes off it. hidden: stretches [from, to] in seconds when the heart line was away.
function swingChart(s, end, hidden) {
  if (s.length < 5) return '';
  const fig = document.createElement('figure'); fig.className = 'pfig';
  const W = 440, H = 150, L = 36, B = 20, T = 8, w = W - L - 8, h = H - B - T, hi = Math.max(40, Math.ceil(Math.max(...s.map(p => p.v)) / 10) * 10);
  const X = t => (L + t / end * w).toFixed(1), Y = v => (T + h - v / hi * h).toFixed(1);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Swing per breath through the session, bpm">`;
  for (const [a, b] of hidden) svg += `<rect class="hid" x="${X(a)}" y="${T}" width="${((Math.min(b, end) - a) / end * w).toFixed(1)}" height="${h}" fill="var(--line)" opacity=".5"/>`;
  for (let v = 0; v <= hi; v += 10) svg += `<line class="grid" x1="${L}" x2="${W - 8}" y1="${Y(v)}" y2="${Y(v)}"/><text class="axis" x="${L - 6}" y="${+Y(v) + 3}" text-anchor="end">${v}</text>`;
  const every = end > 420 ? 120 : 60;
  for (let t = 0; t <= end + 5; t += every) svg += `<text class="axis" x="${X(Math.min(t, end))}" y="${H - 4}" text-anchor="middle">${t / 60}${t ? '' : ' min'}</text>`;
  for (const p of s) svg += `<circle cx="${X(p.t)}" cy="${Y(p.v)}" r="2.2" fill="var(--heart)" opacity=".35"/>`;
  let d = '', last = null;
  s.forEach((p, i) => {
    if (last != null && p.t - last > 30) last = null;               // signal lost: no line across it
    const near = s.slice(Math.max(0, i - 2), i + 3).filter(q => Math.abs(q.t - p.t) < 30);
    d += `${last == null ? 'M' : 'L'}${X(p.t)},${Y(near.reduce((a, q) => a + q.v, 0) / near.length)}`; last = p.t;
  });
  svg += `<path d="${d}" fill="none" stroke="var(--heart)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  fig.innerHTML = `<figcaption>Swing per breath, bpm</figcaption>${svg}${hidden.length ? '<div class="key"><span class="k hid"></span>heart line hidden</div>' : ''}`;
  return fig;
}
function timeChart({ title, series, unit, fmtY = v => v }) {
  const starts = weekStarts(), t0 = starts[0], t1 = starts[WEEKS];
  series = series.map(s => ({ ...s, every: s.pts, pts: s.pts.filter(p => p.x >= t0 && p.x < t1) }));
  if (Math.max(...series.map(s => s.pts.length)) < 2) return '';      // nothing to compare yet: no chart
  const fig = document.createElement('figure'); fig.className = 'pfig';
  fig.innerHTML = `<figcaption>${title}</figcaption>`;
  const all = series.flatMap(s => s.pts);
  const W = 440, H = 170, L = 36, B = 20, T = 8, w = W - L - 8, h = H - B - T;
  let lo = Math.min(...all.map(p => p.y)), hi = Math.max(...all.map(p => p.y)); const pad = (hi - lo) * 0.15 || 1; lo -= pad; hi += pad;
  const X = t => L + (t - t0) / (t1 - t0) * w, Y = v => T + h - (v - lo) / (hi - lo) * h;
  const step = niceStep((hi - lo) / 4);
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${title}">`;
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) svg += `<line class="grid" x1="${L}" x2="${W - 8}" y1="${Y(v)}" y2="${Y(v)}"/><text class="axis" x="${L - 6}" y="${Y(v) + 3}" text-anchor="end">${fmtY(+v.toFixed(2))}</text>`;
  svg += weekAxis(starts, X, T + h, H);
  for (const s of series) {
    const pts = [...s.pts].sort((a, b) => a.x - b.x);
    if (s.avg && pts.length > 3) {
      const avg = pts.map(p => { const w7 = s.every.filter(q => q.x > p.x - 7 * DAY && q.x <= p.x); return [p.x, w7.reduce((a, q) => a + q.y, 0) / w7.length]; });
      svg += `<path d="${avg.map(([x, y], i) => `${i ? 'L' : 'M'}${X(x).toFixed(1)},${Y(y).toFixed(1)}`).join('')}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round"/>`;
    }
    for (const p of pts) svg += `<circle cx="${X(p.x).toFixed(1)}" cy="${Y(p.y).toFixed(1)}" r="${s.avg ? 2.5 : 4}" fill="${s.hollow ? 'var(--bone)' : s.color}" stroke="${s.color}" stroke-width="${s.hollow ? 1.5 : 0}" opacity="${s.avg ? .45 : 1}"/>`;
  }
  svg += `<line class="xh" x1="0" x2="0" y1="${T}" y2="${T + h}" stroke="var(--ink-soft)" stroke-dasharray="2 3" visibility="hidden"/>`;
  svg += `<rect x="${L}" y="${T}" width="${w}" height="${h}" fill="transparent" class="hit"/></svg>`;
  fig.insertAdjacentHTML('beforeend', svg);
  if (series.length > 1) fig.insertAdjacentHTML('beforeend', `<div class="key">${series.map(s => `<span class="k" style="background:${s.hollow ? 'transparent' : s.color};border:${s.hollow ? `1.5px solid ${s.color}` : 0};width:9px;height:9px;border-radius:50%"></span>${s.name}`).join('')}</div>`);
  const el = fig.querySelector('svg'), xh = el.querySelector('.xh');
  el.querySelector('.hit').addEventListener('mousemove', e => {
    const r = el.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * W, tx = t0 + (x - L) / w * (t1 - t0);
    let near = null;
    for (const s of series) for (const p of s.pts) if (!near || Math.abs(p.x - tx) < Math.abs(near.x - tx)) near = p;
    if (!near || Math.abs(near.x - tx) > 4 * DAY) { xh.setAttribute('visibility', 'hidden'); tip(e, null); return; }
    xh.setAttribute('x1', X(near.x)); xh.setAttribute('x2', X(near.x)); xh.setAttribute('visibility', 'visible');
    const day = new Date(near.x).toDateString();
    const rows = series.map(s => { const p = s.pts.find(q => new Date(q.x).toDateString() === day); return p ? `${s.name}: <b>${fmtY(r1(p.y))}${unit}</b>` : null; }).filter(Boolean);
    tip(e, `${new Date(near.x).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}<br>${rows.join('<br>')}`);
  });
  el.querySelector('.hit').addEventListener('mouseleave', e => { xh.setAttribute('visibility', 'hidden'); tip(e, null); });
  return fig;
}
function niceStep(x) { const p = 10 ** Math.floor(Math.log10(x || 1)), n = x / p; return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * p; }

// Stacked weekly minutes: strap practice (heart colour) under Breathe-app pacer sessions (air colour).
function weekChart(pr, pacer = []) {
  const fig = document.createElement('figure'); fig.className = 'pfig';
  fig.innerHTML = '<figcaption>Practice minutes per week</figcaption>' + (pacer.length
    ? '<div class="key"><span class="k" style="background:var(--heart);width:10px;height:10px;border-radius:2px"></span>with the strap<span class="k" style="background:var(--air);width:10px;height:10px;border-radius:2px"></span>Breathe app</div>' : '');
  const starts = weekStarts();
  const mins = (list, a, b) => list.filter(s => { const t = Date.parse(s.start); return t >= a && t < b; }).reduce((x, s) => x + (s.pacedMin || 0), 0);
  const weeks = starts.slice(0, WEEKS).map((a, i) => { const s1 = mins(pr, a, starts[i + 1]), s2 = mins(pacer, a, starts[i + 1]); return { a, s1, s2, m: s1 + s2 }; });
  const W = 440, H = 150, L = 36, B = 20, T = 8, w = W - L - 8, h = H - B - T, max = Math.max(70, ...weeks.map(x => x.m)), bw = w / weeks.length;
  const Y = v => T + h - v / max * h;
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Practice minutes per week">`;
  for (const v of [0, 35, 70].filter(v => v <= max)) svg += `<line class="grid" x1="${L}" x2="${W - 8}" y1="${Y(v)}" y2="${Y(v)}"/><text class="axis" x="${L - 6}" y="${Y(v) + 3}" text-anchor="end">${v}</text>`;
  weeks.forEach((x, i) => {
    const bx = L + i * bw + 3, bh = h - (Y(x.m) - T);
    const tip = `<title>${new Date(x.a).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}: ${Math.round(x.m)} min${x.s2 ? ` (${Math.round(x.s1)} with the strap, ${Math.round(x.s2)} Breathe app)` : ''}</title>`;
    // Bottom segment square-topped when something sits on it; 2px surface gap between segments; rounded data end on top.
    const top = (y0, y1, fill) => `<path d="M${bx},${y0}V${y1 + 4}q0,-4 4,-4h${bw - 14}q4,0 4,4V${y0}z" fill="${fill}">${tip}</path>`;
    if (x.s1 > 0 && x.s2 > 0) svg += `<rect x="${bx}" y="${Y(x.s1)}" width="${bw - 6}" height="${T + h - Y(x.s1)}" fill="var(--heart)">${tip}</rect>` + top(Y(x.s1) - 2, Y(x.m), 'var(--air)');
    else if (x.m > 0) svg += top(T + h, Y(x.m), x.s1 > 0 ? 'var(--heart)' : 'var(--air)');
    if (x.m > 0) svg += `<text class="axis" x="${bx + (bw - 6) / 2}" y="${Y(x.m) - 4}" text-anchor="middle">${Math.round(x.m)}</text>`;
  });
  svg += weekAxis(starts, t => L + (t - starts[0]) / (starts[WEEKS] - starts[0]) * w, T + h, H);
  svg += `<line x1="${L}" x2="${W - 8}" y1="${Y(70)}" y2="${Y(70)}" stroke="var(--brass)" stroke-dasharray="4 3"/><text class="axis" x="${W - 8}" y="${Y(70) - 4}" text-anchor="end">10 min a day</text></svg>`;
  fig.insertAdjacentHTML('beforeend', svg);
  return fig;
}

// Past practices, one at a time, newest first.
let past = [], pastAt = 0;
async function showPast(i) {
  pastAt = Math.max(0, Math.min(past.length - 1, i)); const s = past[pastAt];
  $('past').hidden = !s; if (!s) return;
  $('older').disabled = pastAt === past.length - 1; $('fresher').disabled = pastAt === 0;
  $('pastWhen').textContent = new Date(s.start).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const pair = (k, v) => v == null ? '' : `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`;
  $('pastRows').innerHTML = pair('Anxiety', s.anxietyBefore != null && s.anxietyAfter != null ? `${s.anxietyBefore} → ${s.anxietyAfter}` : null) + pair('Focus after', s.focusAfter) + resultRows(s);
  let got = null;
  try { got = await api('session?id=' + encodeURIComponent(s.id)); } catch { got = pending().find(p => p.summary.id === s.id); }
  if (past[pastAt] !== s) return;               // moved on while it loaded
  const { tPaced, end, events } = got || {}, opt = Object.fromEntries(Object.entries({ tPaced, end, events }).filter(e => e[1] != null));
  $('pastSwings').replaceChildren(got && s.tin ? sessionSwings(got.beats.map(([t, rr, art]) => ({ t, rr, art: !!art })), s, opt) : '');
}
$('older').onclick = () => showPast(pastAt + 1);
$('fresher').onclick = () => showPast(pastAt - 1);
document.addEventListener('keydown', e => {
  if ($('view-progress').hidden || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'ArrowLeft') showPast(pastAt + 1); else if (e.key === 'ArrowRight') showPast(pastAt - 1);
});
async function renderProgress() {
  past = sessions.filter(s => s.type === 'practice' && (SIM || s.device !== 'sim')).sort((a, b) => Date.parse(b.start) - Date.parse(a.start)); showPast(0);
  let sleep = [];
  try { sleep = (await api('sleep?days=120')).rows || []; } catch { }
  const pr = sessions.filter(s => s.type === 'practice' && (SIM || s.device !== 'sim'));
  const pacer = sessions.filter(s => s.type === 'pacer');
  const d = s => Date.parse(s.start), nd = r => Date.parse(r.date + 'T12:00:00');
  const avg = (rows, k, from, to) => { const v = rows.filter(r => r.x >= from && r.x < to).map(r => r.y); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const nightBR = sleep.filter(r => r.resp_rate != null).map(r => ({ x: nd(r), y: r.resp_rate }));
  const nightHRV = sleep.filter(r => r.hrv_rmssd != null).map(r => ({ x: nd(r), y: r.hrv_rmssd }));
  const firstPractice = pr.length ? Math.min(...pr.map(d)) : null;
  const withUnit = (v, u) => v == null ? null : v.toFixed(1) + u;
  const card = (l, v, dd) => `<div class="card"><span class="l">${l}</span><span class="v">${v ?? '–'}</span><span class="d">${dd || ''}</span></div>`;
  const t = Date.now(), wk = pr.concat(pacer).filter(s => d(s) > t - 7 * DAY);
  const change = (rows, unit, dec = 1) => {
    if (!firstPractice) return `30-night average`;
    const before = avg(rows, 0, firstPractice - 30 * DAY, firstPractice), after = avg(rows, 0, Math.max(firstPractice, t - 30 * DAY), t);
    if (before == null || after == null || t - firstPractice < 14 * DAY) return 'before practice: ' + (before != null ? before.toFixed(dec) + unit : '–');
    const dlt = after - before; return `${Math.abs(dlt) < 0.05 ? 'held' : (dlt > 0 ? '+' : '−') + Math.abs(dlt).toFixed(dec) + unit} vs the 30 nights before practice`;
  };
  const anx = pr.filter(s => s.anxietyBefore != null && s.anxietyAfter != null);
  $('cards').innerHTML =
    card('Practice this week', `${Math.round(wk.reduce((a, s) => a + (s.pacedMin || 0), 0))} min`, `${wk.length} session${wk.length === 1 ? '' : 's'}`) +
    card('Night breathing', withUnit(avg(nightBR, 0, t - 30 * DAY, t), ' / min'), change(nightBR, '/min')) +
    card('Night HRV', withUnit(avg(nightHRV, 0, t - 30 * DAY, t), ' ms'), change(nightHRV, ' ms')) +
    card('Anxiety, before → after', anx.length ? `${(anx.reduce((a, s) => a + s.anxietyBefore, 0) / anx.length).toFixed(1)} → ${(anx.reduce((a, s) => a + s.anxietyAfter, 0) / anx.length).toFixed(1)}` : null, anx.length ? `average of ${anx.length} session${anx.length === 1 ? "" : "s"}, 0–10` : 'rate it before and after a session');
  const figs = $('figs'); figs.innerHTML = '';
  figs.append(weekChart(pr, pacer));
  figs.append(timeChart({ title: 'Breathing rate at night (lower is the goal)', unit: '/min', series: [{ name: 'night', color: 'var(--air)', pts: nightBR, avg: true }] }));
  figs.append(timeChart({ title: 'HRV at night (RMSSD, higher is the goal)', unit: ' ms', series: [{ name: 'night', color: 'var(--heart)', pts: nightHRV, avg: true }] }));
  figs.append(timeChart({ title: 'Resting breathing rate, the minute before practice (lower is the goal)', unit: '/min', series: [{ name: 'resting', color: 'var(--air)', pts: pr.filter(s => s.restBreath != null && s.restMethod === 'breaths').map(s => ({ x: d(s), y: s.restBreath })) }] }));
  figs.append(timeChart({ title: 'Resting HRV, the minute before practice', unit: ' ms', series: [{ name: 'resting', color: 'var(--heart)', pts: pr.filter(s => s.restRMSSD != null).map(s => ({ x: d(s), y: s.restRMSSD })) }] }));
  figs.append(timeChart({ title: 'Heart-rate swing per breath during practice', unit: ' bpm', series: [{ name: 'swing', color: 'var(--heart)', pts: pr.filter(s => s.rsa != null).map(s => ({ x: d(s), y: s.rsa })) }] }));
  figs.append(timeChart({ title: 'Anxiety before and after (0–10)', unit: '', series: [
    { name: 'before', color: 'var(--heart)', hollow: true, pts: anx.map(s => ({ x: d(s), y: s.anxietyBefore })) },
    { name: 'after', color: 'var(--air)', pts: anx.map(s => ({ x: d(s), y: s.anxietyAfter })) }] }));
  figs.append(timeChart({ title: 'Focus after practice (0–10)', unit: '', series: [{ name: 'focus', color: 'var(--air)', pts: pr.filter(s => s.focusAfter != null).map(s => ({ x: d(s), y: s.focusAfter })) }] }));
}

// ---------------- tabs + boot ----------------
document.querySelector('.tabs').onclick = e => {
  const b = e.target.closest('button'); if (!b || b.disabled) return;
  document.querySelectorAll('.tabs button').forEach(x => x.setAttribute('aria-selected', x === b));
  document.querySelectorAll('.view').forEach(v => v.hidden = v.id !== 'view-' + b.dataset.view);
  if (b.dataset.view === 'progress') renderProgress();
};

// A tab can stay open for days: say so when the server has newer code than this page.
const checkVersion = () => api('version').then(v => { $('newer').hidden = v.version === version; }, () => { });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkVersion(); });
setInterval(checkVersion, 600000);
$('newer').querySelector('button').onclick = () => location.reload();

(async () => {
  if (!SIM) { try { const s = await api('settings'); if (s && s.bpm) Object.assign(settings, s); } catch { } }
  syncPractice(); updateButtons(); setRing('p', 0, 0);
  checkVersion();
  await flush();                               // first, so a session recovered from a closed tab is in the list
  try { sessions = await api('sessions'); } catch { sessions = []; }
  sessions.push(...pending().map(p => p.summary).filter(p => !sessions.some(s => s.id === p.id)));
  renderHistory(); syncHint();
  if (SIM) { $('strapText').textContent = 'Simulator — connect to start'; window.__bf = { get beats() { return beats; }, get run() { return run; }, get chest() { return chest; }, swingChart }; }
})();
