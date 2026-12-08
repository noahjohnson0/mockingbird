// Shared helpers plus the in-memory stand-in for the collector's SQLite
// database: the obs table (ts-ordered, with a per-MAC index like
// idx_obs_mac_ts) and the calibration_points table.
(function (root) {
  'use strict';
  const MB = root.MB = root.MB || {};

  // Python's round(): half-to-even.
  function pyRound(x, nd = 0) {
    if (!Number.isFinite(x)) return x;
    const m = Math.pow(10, nd);
    const y = x * m;
    if (Math.abs(y - Math.trunc(y)) === 0.5) {
      const f = Math.floor(y);
      return (f % 2 === 0 ? f : f + 1) / m;
    }
    return Math.round(y) / m;
  }

  // Small seeded PRNG (mulberry32) so the simulated room is reproducible.
  function makeRng(seed) {
    let a = seed >>> 0;
    const rng = () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    rng.uniform = (lo, hi) => lo + (hi - lo) * rng();
    rng.gauss = () => {
      let u = 0, v = 0;
      while (u === 0) u = rng();
      while (v === 0) v = rng();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    };
    rng.pick = (arr) => arr[Math.floor(rng() * arr.length)];
    rng.hex = (nBytes) => {
      let s = '';
      for (let i = 0; i < nBytes; i++) s += Math.floor(rng() * 256).toString(16).padStart(2, '0');
      return s;
    };
    return rng;
  }

  // uuid.uuid4().hex[:12]
  function uuidHex12() {
    const b = new Uint8Array(6);
    if (root.crypto && root.crypto.getRandomValues) root.crypto.getRandomValues(b);
    else for (let i = 0; i < 6; i++) b[i] = Math.floor(Math.random() * 256);
    return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  }

  MB.util = { pyRound, makeRng, uuidHex12 };

  class ObsStore {
    constructor(clock) {
      this.now = clock;          // () -> seconds since epoch
      this.rows = [];            // {ts, leaf, mac, rssi, name, manuf}, ascending ts
      this.head = 0;
      this.byMac = new Map();    // mac -> {rows: [], head}
      this.calPoints = [];
      this.nextCalId = 1;
    }

    add(o) {
      this.rows.push(o);
      let m = this.byMac.get(o.mac);
      if (!m) { m = { rows: [], head: 0 }; this.byMac.set(o.mac, m); }
      m.rows.push(o);
    }

    prune(before) {
      const rows = this.rows;
      while (this.head < rows.length && rows[this.head].ts < before) this.head++;
      if (this.head > 20000 || this.head > rows.length / 2) {
        this.rows = rows.slice(this.head);
        this.head = 0;
        for (const [mac, m] of this.byMac) {
          while (m.head < m.rows.length && m.rows[m.head].ts < before) m.head++;
          if (m.head >= m.rows.length) this.byMac.delete(mac);
          else if (m.head > 0) { m.rows = m.rows.slice(m.head); m.head = 0; }
        }
      }
    }

    static lowerBound(rows, lo, t) {
      let hi = rows.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (rows[mid].ts < t) lo = mid + 1; else hi = mid;
      }
      return lo;
    }

    // SELECT ... FROM obs INDEXED BY idx_obs_ts WHERE ts >= ?
    since(t) {
      return this.rows.slice(ObsStore.lowerBound(this.rows, this.head, t));
    }

    // SELECT leaf, MAX(rssi), AVG(rssi), COUNT(*) FROM obs INDEXED BY
    // idx_obs_mac_ts WHERE mac = ? AND ts BETWEEN ? AND ? GROUP BY leaf
    macLeafAgg(mac, t0, t1) {
      const out = {};
      const m = this.byMac.get(mac);
      if (!m) return out;
      const rows = m.rows;
      for (let i = ObsStore.lowerBound(rows, m.head, t0); i < rows.length && rows[i].ts <= t1; i++) {
        const o = rows[i];
        const g = out[o.leaf] || (out[o.leaf] = { max: -Infinity, sum: 0, count: 0 });
        if (o.rssi > g.max) g.max = o.rssi;
        g.sum += o.rssi;
        g.count += 1;
      }
      return out;
    }

    calibrationPoints() { return this.calPoints.slice(); }

    insertCalibrationPoint(p) {
      const row = { id: this.nextCalId++, track_id: null, track_name: null, label: null, ...p };
      this.calPoints.push(row);
      return row;
    }

    deleteCalibrationPoints(pred) {
      this.calPoints = this.calPoints.filter(p => !pred(p));
    }
  }

  MB.ObsStore = ObsStore;
})(globalThis);
