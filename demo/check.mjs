// Headless check of the simulated room: runs the ported backend against the
// simulator on a fake clock (2 Hz /api/live polls, like the dashboard) and
// reports estimator error against ground truth, entity purity and poll cost.
//   node demo/check.mjs [minutes] [seed]
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
for (const f of ['obsstore.js', 'calibration.js', 'tracks.js', 'world.js', 'backend.js']) {
  vm.runInThisContext(fs.readFileSync(path.join(here, 'sim', f), 'utf8'), { filename: f });
}
const MB = globalThis.MB;
const minutes = Number(process.argv[2] || 6);
const seed = Number(process.argv[3] || 20261207);

let now = 1_800_000_000;
const params = process.env.SIM_PARAMS ? JSON.parse(process.env.SIM_PARAMS) : {};
const world = MB.world.createWorld({ seed, t0: now - 70, params });
const backend = MB.backend.createBackend({ world, clock: () => now });

const errs = [], errsOut = [], entStats = [], counts = [], costs = [];
const coverage = [];
let mle = 0, total = 0, impure = 0, entTotal = 0;
const end = now + minutes * 60;
for (let i = 0; now < end; i++) {
  now += 0.5;
  const t0 = performance.now();
  const [, live] = backend.handle('GET', '/api/live');
  costs.push(performance.now() - t0);
  if (now - (end - minutes * 60) < 30) continue;   // warm-up
  const truth = new Map(world.groundTruth().map(g => [g.mac, g]));
  counts.push(live.devices.length);
  for (const d of live.devices) {
    total++;
    if (d.pos_method === 'mle+kf') mle++;
    const g = truth.get(d.mac);
    if (!g) continue;
    const e = Math.hypot(d.x - g.x, d.y - g.y, d.z - g.z);
    (g.inRoom ? errs : errsOut).push(e);
  }
  const macToPerson = new Map(world.groundTruth().map(g => [g.mac, g.person ?? (/MacBook|charger/.test(g.label) && g.inRoom ? 'desk' : g.label + g.x)]));
  const covered = new Set();
  const tidToMac = new Map(live.devices.map(d => [d.track_id, d.mac]));
  for (const e of live.entities) {
    entTotal++;
    const groups = new Set(e.track_ids.map(t => macToPerson.get(tidToMac.get(t))).filter(p => p !== undefined));
    if (groups.size > 1) impure++;
    for (const g of groups) if (typeof g === 'number') covered.add(g);
  }
  entStats.push(live.entities.length);
  const inRoomPeople = world.people.filter(p => !p.outside).length;
  coverage.push(covered.size / Math.max(1, inRoomPeople));
}
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(p * (s.length - 1))]; };
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const c = backend.getCalibrationParams();
console.log(`calibration: P0=${c?.p0} n=${c?.n} rmse=${c?.rmse_dbm} dB`);
console.log(`devices in view: mean ${mean(counts).toFixed(1)}, min ${Math.min(...counts)}, max ${Math.max(...counts)}`);
console.log(`mle+kf share: ${(100 * mle / total).toFixed(0)}%`);
console.log(`in-room error m: median ${q(errs, 0.5).toFixed(2)} p90 ${q(errs, 0.9).toFixed(2)} (n=${errs.length})`);
if (errsOut.length) console.log(`outside error m: median ${q(errsOut, 0.5).toFixed(2)}`);
console.log(`entities per poll: mean ${mean(entStats).toFixed(1)}; mixed entity share ${(100 * impure / Math.max(1, entTotal)).toFixed(0)}%; people with an entity ${(100 * mean(coverage)).toFixed(0)}%`);
console.log(`tracks alive: ${backend.store.tracks.size}; poll cost ms: median ${q(costs, 0.5).toFixed(2)} p99 ${q(costs, 0.99).toFixed(2)}`);
