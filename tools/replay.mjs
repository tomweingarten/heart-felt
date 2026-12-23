// Run a session's recorded strap packets through the current code again.
//   node tools/replay.mjs data/raw/<id>.strap.json.gz     prints a summary
//   import { load, replay } from './replay.mjs'           {beats, acc, rr, summary parts} in seconds from the session start
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { H10 } from '../web/h10.js';
import { RRCleaner, cleanBeats, beatGaps, breathing } from '../web/dsp.js';

export const load = path => JSON.parse(gunzipSync(readFileSync(path)));

export function replay(rec) {
  const beats = [], acc = [], rr = [], cleaner = new RRCleaner();
  const strap = new H10({ onBeat: b => { rr.push([b.t, b.rr]); beats.push(...cleanBeats(cleaner, b)); }, onAcc: s => acc.push(...s) });
  for (const [t, kind, b64] of rec.packets) {
    if (kind === 'open') { strap._resetClocks(); continue; }
    strap.now = () => t;
    const b = Buffer.from(b64, 'base64'), v = new DataView(b.buffer, b.byteOffset, b.length);
    if (kind === 'hr') strap._hr(v); else strap._accData(v);
  }
  return { beats, acc, rr };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rec = load(process.argv[2]), { beats, acc, rr } = replay(rec), end = rec.end, inside = beats.filter(b => b.t >= 0 && b.t <= end);
  console.log(`${rec.id}  app ${rec.app}  ${Math.round(end)} s  ${rec.packets.length} packets`);
  console.log(`beats ${inside.length} (${inside.filter(b => b.art).length} corrected), as sent ${rr.filter(([t]) => t >= 0 && t <= end).length}, gaps ${JSON.stringify(beatGaps(beats, 0, end))}`);
  console.log(`chest samples ${acc.filter(s => s.t >= 0 && s.t <= end).length}`);
  if (rec.tPaced >= 30) { const q = breathing(acc, 10, rec.tPaced); console.log(`resting breathing ${q?.perMin?.toFixed(1)} / min, steady ${q?.steady}`); }
  for (const e of rec.events) console.log(' ', ...e);
}
