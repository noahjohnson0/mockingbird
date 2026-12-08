// JS port of services/mockingbird-dashboard.py: the HTTP API the dashboard
// page talks to. Each handler mirrors the Python one (same windows, caches,
// thresholds and response shapes); SQLite tables become in-memory arrays.
// The leaf-calibration loop (leaf adverts -> anchor points -> path-loss fit
// every 60 s) runs from tick() instead of a thread.
(function (root) {
  'use strict';
  const MB = root.MB = root.MB || {};
  const { pyRound } = MB.util;
  const cal = MB.calibration;

  const LEAF_CAL_REFRESH_S = 60;
  const LEAF_CAL_WINDOW_S = 60;
  const ACTIVE_WINDOW_S = 60, ACTIVE_CACHE_TTL = 8;
  const STATS_WINDOW_S = 20, STATS_CACHE_TTL = 4.0;
  const ESTIMATE_TTL = 10.0, ESTIMATE_WINDOW_S = 30, ESTIMATE_MIN_DEVICES = 4;
  const OBS_RETAIN_S = 150;

  function createBackend({ world, clock }) {
    const db = new MB.ObsStore(clock);
    const store = new MB.tracks.TrackStore();
    let CALIBRATION = null;
    const KNOWN_LEAVES = {};
    for (const L of world.leaves) KNOWN_LEAVES[L.id] = L.location;
    // leaf_position table, pre-filled with the surveyed corner positions
    const leafPosition = new Map();
    for (const L of world.leaves) {
      leafPosition.set(L.id, { leaf: L.id, x: L.pos[0], y: L.pos[1], z: L.pos[2], units: 'm', notes: null });
    }
    let room = { width: world.ROOM.W, depth: world.ROOM.D, height: world.ROOM.H,
                 notes: 'simulated room', north_deg: 0, is_ground_floor: true };
    let activeCache = { ts: 0, leaves: new Set() };
    let statsCache = { ts: 0, data: {} };
    const estimateCache = new Map();
    let nextCalAt = 0;
    const bootTs = clock() - 3 * 86400 - 4 * 3600 - 1260;

    function positions() {
      const out = {};
      for (const [leaf, r] of leafPosition) out[leaf] = [r.x, r.y, r.z];
      return out;
    }

    // Advance the simulated world, trim old rows, run the calibration loop.
    function tick() {
      const now = clock();
      world.advanceTo(now, o => db.add(o));
      db.prune(now - OBS_RETAIN_S);
      if (now >= nextCalAt) {
        leafCalibrationOnce(now);
        nextCalAt = now + LEAF_CAL_REFRESH_S;
      }
      return now;
    }

    function leafCalibrationOnce(now) {
      const pos = positions();
      const rows = db.since(now - LEAF_CAL_WINDOW_S);
      for (const [leaf, p] of Object.entries(pos)) {
        const counts = new Map();
        for (const o of rows) if (o.name === leaf) counts.set(o.mac, (counts.get(o.mac) || 0) + 1);
        if (!counts.size) continue;
        let mac = null, best = -1;
        for (const [m, c] of counts) if (c > best) { best = c; mac = m; }
        const label = `leaf-advert · ${leaf}`;
        db.deleteCalibrationPoints(cp => cp.label === label);
        db.insertCalibrationPoint({
          ts_start: now - LEAF_CAL_WINDOW_S, ts_end: now, mac, track_name: 'leaf-self-advert',
          x: p[0], y: p[1], z: p[2], label, created_ts: now,
        });
      }
      if (Object.keys(pos).length >= 4) {
        const c = cal.fit_pathloss(db, pos);
        if (c != null) CALIBRATION = c;
      }
    }

    function active_leaves(now) {
      if (now - activeCache.ts < ACTIVE_CACHE_TTL) return activeCache.leaves;
      const leaves = new Set(db.since(now - ACTIVE_WINDOW_S).map(o => o.leaf));
      activeCache = { ts: now, leaves };
      return leaves;
    }

    function leaf_rssi_stats(now, active) {
      if (now - statsCache.ts < STATS_CACHE_TTL) return statsCache.data;
      const best = new Map();
      for (const o of db.since(now - STATS_WINDOW_S)) {
        const k = o.leaf + '|' + o.mac;
        const cur = best.get(k);
        if (cur == null || o.rssi > cur) best.set(k, o.rssi);
      }
      const per_leaf = {};
      for (const [k, r] of best) {
        const leaf = k.slice(0, k.indexOf('|'));
        (per_leaf[leaf] || (per_leaf[leaf] = [])).push(r);
      }
      const out = {};
      for (const [leaf, rssis] of Object.entries(per_leaf)) {
        if (!active.has(leaf)) continue;
        rssis.sort((a, b) => b - a);
        const n = rssis.length;
        out[leaf] = { n_devices: n, top_rssi: rssis[0], median_rssi: rssis[Math.floor(n / 2)] };
      }
      statsCache = { ts: now, data: out };
      return out;
    }

    function estimate_leaf_position(now, leaf_id, pos) {
      const cached = estimateCache.get(leaf_id);
      if (cached && now - cached.ts < ESTIMATE_TTL) return cached.estimate;
      const rows = db.since(now - ESTIMATE_WINDOW_S);
      const target_rssi = new Map();
      for (const o of rows) {
        if (o.leaf !== leaf_id) continue;
        const cur = target_rssi.get(o.mac);
        if (cur == null || o.rssi > cur) target_rssi.set(o.mac, o.rssi);
      }
      const done = (estimate) => { estimateCache.set(leaf_id, { ts: now, estimate }); return estimate; };
      if (!target_rssi.size || !Object.keys(pos).length) return done(null);
      const best = new Map();
      for (const o of rows) {
        if (!target_rssi.has(o.mac) || !(o.leaf in pos)) continue;
        let m = best.get(o.mac);
        if (!m) { m = {}; best.set(o.mac, m); }
        if (m[o.leaf] == null || o.rssi > m[o.leaf]) m[o.leaf] = o.rssi;
      }
      let num_x = 0, num_y = 0, num_z = 0, denom = 0, n_devices = 0;
      for (const [mac, hitsObj] of best) {
        const hits = Object.entries(hitsObj);
        if (hits.length < 2) continue;
        let dnx = 0, dny = 0, dnz = 0, dd = 0;
        for (const [leaf, rssi] of hits) {
          const w = Math.pow(10, rssi / 20);
          const [px, py, pz] = pos[leaf];
          dnx += w * px; dny += w * py; dnz += w * pz; dd += w;
        }
        const wt = Math.pow(10, target_rssi.get(mac) / 20);
        num_x += wt * dnx / dd; num_y += wt * dny / dd; num_z += wt * dnz / dd;
        denom += wt;
        n_devices++;
      }
      if (n_devices < ESTIMATE_MIN_DEVICES || denom === 0) return done(null);
      return done({
        x: pyRound(num_x / denom, 2), y: pyRound(num_y / denom, 2), z: pyRound(num_z / denom, 2),
        n_devices,
      });
    }

    // ---- GET handlers ----
    function getSystem(now) {
      const up = now - bootTs;
      const wob = Math.sin(now / 37) * 0.08;
      const memTotal = 436224;
      const memAvail = Math.round(198000 + 9000 * Math.sin(now / 53));
      const dbMb = 412.0 + (now - bootTs) / 86400 * 38;
      const pi = {
        load_avg: [pyRound(0.62 + wob, 2), pyRound(0.58 + wob / 2, 2), pyRound(0.55, 2)],
        uptime_s: Math.floor(up),
        mem_total_kb: memTotal, mem_available_kb: memAvail,
        mem_used_pct: pyRound(100 * (1 - memAvail / memTotal), 1),
        disk_total_gb: 28.7, disk_free_gb: pyRound(19.6 - dbMb / 1024, 1),
        disk_used_pct: pyRound(100 * (1 - (19.6 - dbMb / 1024) / 28.7), 1),
        db_size_mb: pyRound(dbMb, 1),
      };
      const obs_rate = {};
      for (const o of db.since(now - 30)) obs_rate[o.leaf] = (obs_rate[o.leaf] || 0) + 1;
      const leaves = world.leaves.map(L => {
        const hbTs = Math.floor((now - L.hbPhase) / 10) * 10 + L.hbPhase;
        const age = pyRound(now - hbTs, 1);
        return {
          leaf: L.id, hb_age_s: age,
          uptime_s: Math.floor(L.bootAgo + (now - bootTs) % 86400),
          n_sent: L.sentBase + L.sent, n_dropped: L.dropBase + L.dropped,
          q_depth: Math.floor(Math.abs(Math.sin(now / 7 + L.hbPhase)) * 4),
          heap_free: L.heap + Math.round(2000 * Math.sin(now / 11 + L.hbPhase)),
          wifi_rssi: L.wifi + Math.round(Math.sin(now / 5 + L.hbPhase) * 1.5),
          obs_per_s: pyRound((obs_rate[L.id] || 0) / 30, 1),
          status: age > 600 ? 'offline' : age > 60 ? 'stale' : 'ok',
        };
      });
      leaves.sort((a, b) => a.leaf < b.leaf ? -1 : a.leaf > b.leaf ? 1 : 0);
      return { as_of: now, pi, leaves };
    }

    function getCalibrationPoints(now) {
      const points = db.calibrationPoints().sort((a, b) => b.ts_start - a.ts_start).map(r => ({
        id: r.id, ts_start: r.ts_start, ts_end: r.ts_end,
        in_progress: now < r.ts_end,
        elapsed_s: pyRound(now - r.ts_start, 1),
        duration_s: pyRound(r.ts_end - r.ts_start, 1),
        mac: r.mac, track_id: r.track_id, track_name: r.track_name,
        x: r.x, y: r.y, z: r.z, label: r.label,
      }));
      return { points };
    }

    function getCalibration(now) {
      const c = CALIBRATION;
      if (c == null) return { calibrated: false };
      const per_leaf = {};
      for (const [leaf, v] of Object.entries(c.per_leaf || {})) {
        per_leaf[leaf] = {
          p0: v[0], n: v[1], sigma_dbm: v[2],
          tx_bias_dbm: (c.tx_bias || {})[leaf] ?? null,
          rx_bias_dbm: (c.rx_bias || {})[leaf] ?? null,
        };
      }
      return {
        calibrated: true, p0: c.p0, n: c.n, rmse_dbm: c.rmse_dbm,
        n_points: c.n_points, n_devices: c.n_devices,
        fit_ts: c.fit_ts, fit_age_s: pyRound(now - c.fit_ts, 1), per_leaf,
      };
    }

    function getLeaves(now) {
      const active = active_leaves(now);
      const all = new Set([...Object.keys(KNOWN_LEAVES), ...leafPosition.keys(), ...active]);
      const pos = positions();
      const stats = leaf_rssi_stats(now, active);
      return [...all].sort().map(leaf => {
        const p = leafPosition.get(leaf);
        const row = p ? { ...p } : { leaf, x: null, y: null, z: null, units: 'm', notes: null };
        row.location = KNOWN_LEAVES[leaf] ?? null;
        row.online = active.has(leaf);
        row.stats = stats[leaf] || null;
        row.estimate = (active.has(leaf) && row.x == null && Object.keys(pos).length >= 2)
          ? estimate_leaf_position(now, leaf, pos) : null;
        return row;
      });
    }

    function getLive(now) {
      const LIVE_WINDOW_S = 8;
      const pos = positions();
      if (!Object.keys(pos).length) return { as_of: now, devices: [], note: 'no positioned leaves yet' };
      const best = new Map();   // mac|leaf -> [rssi, name, manuf]
      for (const o of db.since(now - LIVE_WINDOW_S)) {
        if (!o.manuf || !o.manuf.startsWith('4c00')) continue;
        if (!(o.leaf in pos)) continue;
        const key = o.mac + '|' + o.leaf;
        const cur = best.get(key);
        if (cur == null || o.rssi > cur[0]) {
          best.set(key, [o.rssi, o.name || (cur ? cur[1] : null), o.manuf || (cur ? cur[2] : null)]);
        }
      }
      const by_mac = new Map();
      for (const [key, [rssi, name, manuf]] of best) {
        const i = key.indexOf('|');
        const mac = key.slice(0, i), leaf = key.slice(i + 1);
        if (!by_mac.has(mac)) by_mac.set(mac, []);
        by_mac.get(mac).push([leaf, rssi, name, manuf]);
      }
      const devices = [];
      const c = CALIBRATION;
      let method = 'centroid';
      const EXTRA = 15.0;
      const multilat_bounds = [-EXTRA, room.width + EXTRA, -EXTRA, room.depth + EXTRA,
                               room.is_ground_floor ? -0.5 : -EXTRA, room.height + EXTRA];
      for (const [mac, hits] of by_mac) {
        if (hits.length < 2) continue;
        let rssi_max = -999, name = null, manuf = null;
        const leaves_seen = [], rssi_per_leaf = {};
        for (const [leaf, rssi, lname, lmanuf] of hits) {
          rssi_per_leaf[leaf] = rssi;
          if (rssi > rssi_max) rssi_max = rssi;
          leaves_seen.push({ leaf, rssi });
          name = name || lname;
          manuf = manuf || lmanuf;
        }
        let px = null, py = null, pz = null, pos_method = 'centroid';
        if (c != null && Object.keys(rssi_per_leaf).length >= 4) {
          const res = cal.multilaterate(rssi_per_leaf, pos, c, multilat_bounds);
          if (res != null) {
            [px, py, pz] = res;
            pos_method = 'multilat';
            method = 'multilat';
          }
        }
        if (px == null) {
          let nx = 0, ny = 0, nz = 0, denom = 0;
          for (const [leaf, rssi] of Object.entries(rssi_per_leaf)) {
            const w = Math.pow(10, rssi / 20);
            const [ax, ay, az] = pos[leaf];
            nx += w * ax; ny += w * ay; nz += w * az; denom += w;
          }
          px = nx / denom; py = ny / denom; pz = nz / denom;
        }
        devices.push({
          mac, name, manuf, x: px, y: py, z: pz,
          rssi_max, n_leaves: hits.length, leaves: leaves_seen, pos_method,
        });
      }
      devices.sort((a, b) => b.rssi_max - a.rssi_max);
      const tracked = store.step(devices, {
        now, calibration: c, positions: pos, multilat_bounds,
      });
      const entities = store.entities_snapshot(now);
      return {
        as_of: now, window_s: LIVE_WINDOW_S, method,
        calibration: c == null ? null : {
          p0: c.p0, n: c.n, rmse_dbm: c.rmse_dbm, n_points: c.n_points, n_devices: c.n_devices,
          fit_age_s: pyRound(now - c.fit_ts, 1),
        },
        devices: tracked, entities,
      };
    }

    // ---- POST / DELETE handlers ----
    function postAutodetect(now, msg) {
      const visits = msg.visits;
      if (!Array.isArray(visits) || visits.length < 2) return [400, { error: 'need at least 2 visits' }];
      const scores = new Map();
      visits.forEach((v, idx) => {
        const leaf = v.leaf, ts_start = +v.ts_start, ts_end = +v.ts_end;
        if (!leaf || !(ts_end > ts_start)) return;
        const per = new Map();
        for (const o of db.since(ts_start)) {
          if (o.ts > ts_end) break;
          if (o.leaf !== leaf) continue;
          const cur = per.get(o.mac);
          if (cur == null || o.rssi > cur) per.set(o.mac, o.rssi);
        }
        const rows = [...per].sort((a, b) => b[1] - a[1]).slice(0, 8);
        rows.forEach(([mac, rssi], rank) => {
          let s = scores.get(mac);
          if (!s) {
            s = { mac, n_visits: 0, best_rssi: -200, per_visit: [], leaves_seen: new Set() };
            scores.set(mac, s);
          }
          s.n_visits += 1;
          s.best_rssi = Math.max(s.best_rssi, rssi);
          s.per_visit.push({ visit_idx: idx, leaf, rssi, rank: rank + 1 });
          s.leaves_seen.add(leaf);
        });
      });
      const ranked = [];
      for (const [mac, s] of scores) {
        const tid = store.mac_to_track.get(mac);
        if (tid && store.tracks.has(tid)) { s.track_name = store.tracks.get(tid).name; s.track_id = tid; }
        s.n_distinct_leaves = s.leaves_seen.size;
        delete s.leaves_seen;
        ranked.push(s);
      }
      ranked.sort((a, b) => (b.n_distinct_leaves - a.n_distinct_leaves) || (b.best_rssi - a.best_rssi));
      return [200, { candidates: ranked.slice(0, 10), n_visits: visits.length }];
    }

    function postCalibrateAt(now, msg) {
      const x = parseFloat(msg.x), y = parseFloat(msg.y), z = parseFloat(msg.z);
      if (!msg.mac || [x, y, z].some(Number.isNaN)) return [400, { error: 'need mac + x + y + z' }];
      const duration = parseFloat(msg.duration_s) || 20.0;
      if (duration < 5 || duration > 120) return [400, { error: 'duration must be 5–120 s' }];
      if (!/^[0-9a-fA-F:]{12,17}$/.test(msg.mac)) return [400, { error: 'bad mac' }];
      const row = db.insertCalibrationPoint({
        ts_start: now, ts_end: now + duration, mac: msg.mac,
        track_id: msg.track_id || null, track_name: msg.track_name || null,
        x, y, z, label: (msg.label || '').slice(0, 80) || null, created_ts: now,
      });
      return [200, { id: row.id, ts_start: now, ts_end: now + duration, duration_s: duration, in_progress: true }];
    }

    function postCalibrate(now) {
      const pos = positions();
      if (Object.keys(pos).length < 4) return [400, { error: 'need ≥4 positioned leaves for calibration' }];
      const c = cal.fit_pathloss(db, pos);
      if (c == null) return [400, { error: 'not enough data — wait a few seconds and retry' }];
      CALIBRATION = c;
      return [200, { calibrated: true, p0: c.p0, n: c.n, rmse_dbm: c.rmse_dbm,
                     n_points: c.n_points, n_devices: c.n_devices, fit_ts: c.fit_ts }];
    }

    function postRoom(now, msg) {
      const w = parseFloat(msg.width), d = parseFloat(msg.depth), h = parseFloat(msg.height);
      if ([w, d, h].some(Number.isNaN)) return [400, { error: 'width/depth/height must be numbers' }];
      const north = ((parseFloat(msg.north_deg) || 0) % 360 + 360) % 360;
      room = { width: w, depth: d, height: h, notes: (msg.notes || '').slice(0, 200) || null,
               north_deg: north, is_ground_floor: !!msg.is_ground_floor };
      return [200, { status: 'ok', width: w, depth: d, height: h, north_deg: north,
                     is_ground_floor: room.is_ground_floor }];
    }

    function postLeaves(now, msg) {
      const leaf = msg.leaf;
      if (!leaf || !/^[\w\-.]+$/.test(leaf)) return [400, { error: 'leaf name missing or invalid' }];
      const x = parseFloat(msg.x), y = parseFloat(msg.y), z = parseFloat(msg.z);
      if ([x, y, z].some(Number.isNaN)) return [400, { error: 'x/y/z must be numbers' }];
      leafPosition.set(leaf, { leaf, x, y, z, units: 'm', notes: (msg.notes || '').slice(0, 200) || null });
      return [200, { status: 'ok', leaf, x, y, z }];
    }

    // Route a request the way the Python Handler does. Returns [status, body].
    function handle(method, path, body) {
      const now = tick();
      let msg = {};
      if (body) {
        try { msg = JSON.parse(body); } catch { return [400, { error: 'bad json' }]; }
      }
      if (method === 'GET') {
        switch (path) {
          case '/api/system': return [200, getSystem(now)];
          case '/api/calibration_points': return [200, getCalibrationPoints(now)];
          case '/api/calibration': return [200, getCalibration(now)];
          case '/api/leaves': return [200, getLeaves(now)];
          case '/api/live': return [200, getLive(now)];
          case '/api/room': return [200, { ...room }];
        }
      } else if (method === 'POST') {
        switch (path) {
          case '/api/autodetect_phone': return postAutodetect(now, msg);
          case '/api/calibrate_at': return postCalibrateAt(now, msg);
          case '/api/calibrate': return postCalibrate(now);
          case '/api/room': return postRoom(now, msg);
          case '/api/leaves': return postLeaves(now, msg);
        }
      } else if (method === 'DELETE') {
        let m = path.match(/^\/api\/leaves\/([\w\-.]+)$/);
        if (m) { leafPosition.delete(m[1]); return [200, { status: 'ok' }]; }
        m = path.match(/^\/api\/calibration_points\/(\d+)$/);
        if (m) { const id = +m[1]; db.deleteCalibrationPoints(p => p.id === id); return [200, { status: 'ok' }]; }
      }
      return [404, 'not found'];
    }

    return { handle, tick, db, store, getCalibrationParams: () => CALIBRATION };
  }

  MB.backend = { createBackend };
})(globalThis);
