// JS port of services/mockingbird_calibration.py: path-loss fit and
// multilateration. Function names, constants and control flow follow the
// Python module line for line so the two can be diffed by eye. The SQLite
// queries are replaced by calls on the in-memory ObsStore (obsstore.js).
(function (root) {
  'use strict';
  const MB = root.MB = root.MB || {};
  const { pyRound } = MB.util;

  function CalibrationParams(o) {
    return {
      p0: o.p0, n: o.n, rmse_dbm: o.rmse_dbm,
      n_points: o.n_points, n_devices: o.n_devices, fit_ts: o.fit_ts,
      per_leaf: o.per_leaf || {},   // leaf -> [p0_i, n_i, sigma_i]
      tx_bias: o.tx_bias || {},
      rx_bias: o.rx_bias || {},
    };
  }

  function _device_centroid(rssi_per_leaf, positions, p0, n) {
    const hits = Object.entries(rssi_per_leaf).filter(([leaf]) => leaf in positions);
    if (hits.length < 2) return null;
    let nx = 0, ny = 0, nz = 0, denom = 0;
    for (const [leaf, rssi] of hits) {
      let w;
      if (p0 != null && n != null && n > 0) {
        const d_est = Math.pow(10, (p0 - rssi) / (10 * n));
        w = 1 / (d_est * d_est + 0.04);
      } else {
        w = Math.pow(10, rssi / 20);
      }
      const [px, py, pz] = positions[leaf];
      nx += w * px; ny += w * py; nz += w * pz; denom += w;
    }
    return [nx / denom, ny / denom, nz / denom];
  }

  function _harvest_calibration_points(db, positions, min_rssi, min_distance_m, max_distance_m) {
    const now = db.now();
    const xs = [], ys = [];
    let n_points = 0;
    const rows = db.calibrationPoints()
      .filter(p => p.ts_end <= now)
      .sort((a, b) => b.ts_start - a.ts_start)
      .slice(0, 100);
    for (const { ts_start, ts_end, mac, x: px, y: py, z: pz } of rows) {
      if (ts_end <= ts_start) continue;
      const leaf_obs = db.macLeafAgg(mac, ts_start, ts_end);  // leaf -> {max, sum, count}
      const leaves = Object.keys(leaf_obs);
      if (leaves.length < 2) continue;
      n_points += 1;
      for (const leaf of leaves) {
        const rssi = leaf_obs[leaf].max;
        if (!(leaf in positions) || rssi < min_rssi) continue;
        const [lx, ly, lz] = positions[leaf];
        const d = Math.sqrt((px - lx) ** 2 + (py - ly) ** 2 + (pz - lz) ** 2);
        if (d < min_distance_m || d > max_distance_m) continue;
        xs.push(-10 * Math.log10(d));
        ys.push(rssi);
      }
    }
    return [xs, ys, n_points];
  }

  function fit_pathloss(db, positions, {
    window_s = 30, iterate = 2, min_rssi = -85,
    min_distance_m = 0.3, max_distance_m = 12.0,
  } = {}) {
    if (Object.keys(positions).length < 3) return null;
    const now = db.now();

    // ---- Path 1: ground-truth calibration points ----
    const [cxs, cys, n_anchors] = _harvest_calibration_points(
      db, positions, min_rssi, min_distance_m, max_distance_m);
    if (n_anchors >= 3 && cxs.length >= 8) {
      let [p0, n] = _linear_fit(cxs, cys);
      if (p0 == null) return null;
      const resids = cxs.map((x, i) => [Math.abs(cys[i] - (p0 + n * x)), x, cys[i]]);
      resids.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
      const keep = resids.slice(0, Math.trunc(resids.length * 0.85));
      const cxs_k = keep.map(r => r[1]);
      const cys_k = keep.map(r => r[2]);
      if (cxs_k.length >= 8) {
        const [p0k, nk] = _linear_fit(cxs_k, cys_k);
        if (p0k != null) { p0 = p0k; n = nk; }
      }
      const N_INDOOR_MIN = 1.8, N_INDOOR_MAX = 5.0;
      if (!(N_INDOOR_MIN <= n && n <= N_INDOOR_MAX)) {
        n = Math.min(N_INDOOR_MAX, Math.max(N_INDOOR_MIN, 2.5));
        p0 = cxs_k.reduce((s, x, i) => s + (cys_k[i] - n * x), 0) / cxs_k.length;
      }
      const residuals = cxs_k.map((x, i) => cys_k[i] - (p0 + n * x));
      const rmse = Math.sqrt(residuals.reduce((s, r) => s + r * r, 0) / residuals.length);
      const per_leaf = _fit_per_leaf_models(db, positions, now, p0, n);
      const [tx_bias, rx_bias] = _fit_leaf_biases(db, positions, p0, n, per_leaf, now);
      return CalibrationParams({
        p0: pyRound(p0, 2), n: pyRound(n, 3), rmse_dbm: pyRound(rmse, 2),
        n_points: cxs_k.length, n_devices: n_anchors, fit_ts: now,
        per_leaf, tx_bias, rx_bias,
      });
    }

    // ---- Path 2: bootstrap from current observation centroids ----
    const by_mac = {};
    for (const o of db.since(now - window_s)) {
      if (!(o.leaf in positions)) continue;
      const m = by_mac[o.mac] || (by_mac[o.mac] = {});
      if (m[o.leaf] == null || o.rssi > m[o.leaf]) m[o.leaf] = o.rssi;
    }
    for (const mac of Object.keys(by_mac)) {
      for (const leaf of Object.keys(by_mac[mac])) {
        if (by_mac[mac][leaf] < min_rssi) delete by_mac[mac][leaf];
      }
    }
    const devices = {};
    for (const [mac, rssis] of Object.entries(by_mac)) {
      if (Object.keys(rssis).length >= 3) devices[mac] = rssis;
    }
    if (Object.keys(devices).length < 5) return null;

    let p0 = null, n = null, rmse = NaN, n_points_final = 0, n_devs_final = 0;
    for (let it = 0; it < iterate + 1; it++) {
      const xs = [], ys = [];
      const device_centroids = {};
      for (const [mac, rssis] of Object.entries(devices)) {
        const c = _device_centroid(rssis, positions, p0, n);
        if (c == null) continue;
        device_centroids[mac] = c;
        for (const [leaf, rssi] of Object.entries(rssis)) {
          const [lx, ly, lz] = positions[leaf];
          const d = Math.sqrt((c[0] - lx) ** 2 + (c[1] - ly) ** 2 + (c[2] - lz) ** 2);
          if (d < min_distance_m || d > max_distance_m) continue;
          xs.push(-10 * Math.log10(d));
          ys.push(rssi);
        }
      }
      if (xs.length < 10) return null;
      let [p0_new, n_new] = _linear_fit(xs, ys);
      if (p0_new == null) return null;
      const resids = xs.map((x, i) => [Math.abs(ys[i] - (p0_new + n_new * x)), x, ys[i]]);
      resids.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
      const keep = resids.slice(0, Math.trunc(resids.length * 0.85));
      const xs_k = keep.map(r => r[1]);
      const ys_k = keep.map(r => r[2]);
      if (xs_k.length >= 10) {
        const [p0_k, n_k] = _linear_fit(xs_k, ys_k);
        if (p0_k != null) { p0_new = p0_k; n_new = n_k; }
      }
      const N_INDOOR_MIN = 2.0, N_INDOOR_MAX = 4.5;
      if (!(N_INDOOR_MIN <= n_new && n_new <= N_INDOOR_MAX)) {
        n_new = Math.min(N_INDOOR_MAX, Math.max(N_INDOOR_MIN, 2.5));
        p0_new = xs_k.reduce((s, x, i) => s + (ys_k[i] - n_new * x), 0) / xs_k.length;
      }
      const residuals = xs_k.map((x, i) => ys_k[i] - (p0_new + n_new * x));
      rmse = residuals.length
        ? Math.sqrt(residuals.reduce((s, r) => s + r * r, 0) / residuals.length)
        : Infinity;
      p0 = p0_new; n = n_new;
      n_points_final = xs_k.length;
      n_devs_final = Object.keys(device_centroids).length;
    }
    const per_leaf = _fit_per_leaf_models(db, positions, now, p0, n);
    return CalibrationParams({
      p0: pyRound(p0, 2), n: pyRound(n, 3), rmse_dbm: pyRound(rmse, 2),
      n_points: n_points_final, n_devices: n_devs_final, fit_ts: now, per_leaf,
    });
  }

  function _fit_leaf_biases(db, positions, fallback_p0, fallback_n, per_leaf, now) {
    if (Object.keys(positions).length < 3) return [{}, {}];
    const anchor_rows = db.calibrationPoints()
      .filter(p => p.ts_end <= now && (p.label || '').startsWith('leaf-advert'))
      .sort((a, b) => b.ts_start - a.ts_start);
    const mac_to_leaf = {};
    for (const p of anchor_rows) {
      const leaf_id = (p.label || '').replace('leaf-advert · ', '').trim();
      if (leaf_id in positions) mac_to_leaf[p.mac] = leaf_id;
    }
    if (!Object.keys(mac_to_leaf).length) return [{}, {}];
    const residuals = [];  // [tx, rx, residual]
    for (const { mac, x: ax, y: ay, z: az, ts_start: ts_s, ts_end: ts_e } of anchor_rows) {
      const tx = mac_to_leaf[mac];
      if (!tx) continue;
      const agg = db.macLeafAgg(mac, ts_s, ts_e);
      for (const rx of Object.keys(agg).sort()) {
        const cnt = agg[rx].count;
        const mean_rssi = agg[rx].sum / cnt;
        if (rx === tx || cnt < 3 || !(rx in positions)) continue;
        const rxp = positions[rx];
        const d = Math.sqrt((ax - rxp[0]) ** 2 + (ay - rxp[1]) ** 2 + (az - rxp[2]) ** 2);
        if (d < 0.3 || d > 12.0) continue;
        let p0_i, n_i;
        if (rx in per_leaf) [p0_i, n_i] = per_leaf[rx];
        else { p0_i = fallback_p0; n_i = fallback_n; }
        const predicted = p0_i - 10 * n_i * Math.log10(d);
        residuals.push([tx, rx, mean_rssi - predicted]);
      }
    }
    if (residuals.length < 4) return [{}, {}];
    const leaves = Object.keys(positions);
    const tx_bias = {}, rx_bias = {};
    for (const l of leaves) { tx_bias[l] = 0; rx_bias[l] = 0; }
    for (let k = 0; k < 20; k++) {
      const new_tx = {};
      for (const l of leaves) new_tx[l] = [];
      for (const [tx, rx, r] of residuals) new_tx[tx].push(r - (rx_bias[rx] ?? 0));
      for (const l of leaves) {
        if (new_tx[l].length) tx_bias[l] = new_tx[l].reduce((a, b) => a + b, 0) / new_tx[l].length;
      }
      const m = leaves.reduce((s, l) => s + tx_bias[l], 0) / leaves.length;
      for (const l of leaves) tx_bias[l] -= m;
      const new_rx = {};
      for (const l of leaves) new_rx[l] = [];
      for (const [tx, rx, r] of residuals) new_rx[rx].push(r - (tx_bias[tx] ?? 0));
      for (const l of leaves) {
        if (new_rx[l].length) rx_bias[l] = new_rx[l].reduce((a, b) => a + b, 0) / new_rx[l].length;
      }
    }
    const txr = {}, rxr = {};
    for (const l of leaves) { txr[l] = pyRound(tx_bias[l], 2); rxr[l] = pyRound(rx_bias[l], 2); }
    return [txr, rxr];
  }

  function _fit_per_leaf_models(db, positions, now, fallback_p0, fallback_n, min_pts = 3) {
    const out = {};
    if (Object.keys(positions).length < 2) return out;
    const anchor_rows = db.calibrationPoints()
      .filter(p => p.ts_end <= now)
      .sort((a, b) => b.ts_start - a.ts_start)
      .slice(0, 200);
    if (!anchor_rows.length) return out;
    // One aggregate per anchor (all receiver leaves at once) instead of the
    // Python's per-(leaf, anchor) query; same numbers.
    const aggs = anchor_rows.map(a => db.macLeafAgg(a.mac, a.ts_start, a.ts_end));
    for (const [receiver_leaf, leaf_pos] of Object.entries(positions)) {
      const xs = [], ys = [];
      anchor_rows.forEach((a, k) => {
        const dx = a.x - leaf_pos[0], dy = a.y - leaf_pos[1], dz = a.z - leaf_pos[2];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d < 0.3 || d > 12.0) return;
        const g = aggs[k][receiver_leaf];
        if (!g || !g.count || g.count < 1) return;
        const mean_rssi = g.sum / g.count;
        if (mean_rssi < -90) return;
        xs.push(-10 * Math.log10(d));
        ys.push(mean_rssi);
      });
      if (xs.length < min_pts) { out[receiver_leaf] = [fallback_p0, fallback_n, 5.0]; continue; }
      let [p0_i, n_i] = _linear_fit(xs, ys);
      if (p0_i == null) { out[receiver_leaf] = [fallback_p0, fallback_n, 5.0]; continue; }
      if (!(1.5 <= n_i && n_i <= 5.5)) {
        n_i = Math.min(5.5, Math.max(1.5, fallback_n));
        p0_i = xs.reduce((s, x, i) => s + (ys[i] - n_i * x), 0) / xs.length;
      }
      const residuals = xs.map((x, i) => ys[i] - (p0_i + n_i * x));
      const sigma = Math.sqrt(residuals.reduce((s, r) => s + r * r, 0) / residuals.length);
      out[receiver_leaf] = [pyRound(p0_i, 2), pyRound(n_i, 3), pyRound(sigma, 2)];
    }
    return out;
  }

  function _linear_fit(xs, ys) {
    const n_pts = xs.length;
    if (n_pts < 2) return [null, null];
    const mx = xs.reduce((a, b) => a + b, 0) / n_pts;
    const my = ys.reduce((a, b) => a + b, 0) / n_pts;
    let sxx = 0, sxy = 0;
    for (let i = 0; i < n_pts; i++) {
      sxx += (xs[i] - mx) ** 2;
      sxy += (xs[i] - mx) * (ys[i] - my);
    }
    if (sxx < 1e-9) return [null, null];
    const b = sxy / sxx;
    return [my - b * mx, b];
  }

  function estimate_distance(rssi, params, leaf = null) {
    let p0, n;
    if (leaf != null && leaf in params.per_leaf) [p0, n] = params.per_leaf[leaf];
    else { p0 = params.p0; n = params.n; }
    const hasRx = params.rx_bias && Object.keys(params.rx_bias).length;
    const rx_b = (leaf != null && hasRx) ? (params.rx_bias[leaf] ?? 0) : 0;
    return Math.pow(10, (p0 - (rssi - rx_b)) / (10 * n));
  }

  function mle_multilaterate(rssi_per_leaf, positions, params, bounds = null) {
    const items = [];  // [pos, d_init, w_db, rssi_corr, p0_i, n_i, sig]
    const hasRx = params.rx_bias && Object.keys(params.rx_bias).length;
    for (const [leaf, rssi] of Object.entries(rssi_per_leaf)) {
      if (!(leaf in positions)) continue;
      let p0_i, n_i, sigma_i;
      if (leaf in params.per_leaf) [p0_i, n_i, sigma_i] = params.per_leaf[leaf];
      else { p0_i = params.p0; n_i = params.n; sigma_i = params.rmse_dbm || 5.0; }
      if (n_i <= 0) continue;
      const rx_b = hasRx ? (params.rx_bias[leaf] ?? 0) : 0;
      const rssi_corr = rssi - rx_b;
      const d_init = Math.pow(10, (p0_i - rssi_corr) / (10 * n_i));
      if (!Number.isFinite(d_init) || d_init <= 0 || d_init > 30) continue;
      const sig = Math.max(sigma_i, 0.5);
      items.push([positions[leaf], d_init, 1 / (sig * sig), rssi_corr, p0_i, n_i, sig]);
    }
    if (items.length < 4) return null;

    // ---- Stage 1: weighted algebraic linearization (Bancroft-style) ----
    const [[x0, y0, z0], d0] = items[0];
    const c0 = x0 * x0 + y0 * y0 + z0 * z0 - d0 * d0;
    const A = [], b_vec = [], wvec = [];
    for (const [[xi, yi, zi], di] of items.slice(1)) {
      A.push([2 * (x0 - xi), 2 * (y0 - yi), 2 * (z0 - zi)]);
      b_vec.push(c0 - (xi * xi + yi * yi + zi * zi - di * di));
      wvec.push(1 / Math.max(di * di, 0.25));
    }
    const AtWA = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], AtWb = [0, 0, 0];
    for (let r = 0; r < A.length; r++) {
      const w = wvec[r];
      for (let i = 0; i < 3; i++) {
        AtWb[i] += w * A[r][i] * b_vec[r];
        for (let j = 0; j < 3; j++) AtWA[i][j] += w * A[r][i] * A[r][j];
      }
    }
    let p = _solve_3x3(AtWA, AtWb);
    if (p == null) return null;

    // ---- Stage 2: Gauss-Newton on the dB-domain log-likelihood ----
    const LN10 = Math.log(10);
    const HUBER_K_DB = 10.0;
    let irls_scale = items.map(() => 1.0);
    let JtWJ = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let it = 0; it < 8; it++) {
      const J = [], r_vec = [], ws = [];
      items.forEach(([[xi, yi, zi], _d, w_db, rssi_corr, p0_i, n_i], k) => {
        const dx = p[0] - xi, dy = p[1] - yi, dz = p[2] - zi;
        const dist2 = dx * dx + dy * dy + dz * dz;
        const dist = Math.sqrt(dist2);
        if (dist < 0.05) return;
        const rssi_pred = p0_i - 10 * n_i / LN10 * Math.log(dist);
        const jac_scale = -10 * n_i / (LN10 * dist2);
        J.push([jac_scale * dx, jac_scale * dy, jac_scale * dz]);
        r_vec.push(rssi_corr - rssi_pred);
        ws.push(w_db * irls_scale[k]);
      });
      if (J.length < 3) break;
      JtWJ = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      const JtWr = [0, 0, 0];
      for (let k = 0; k < J.length; k++) {
        const w = ws[k];
        for (let i = 0; i < 3; i++) {
          JtWr[i] += w * J[k][i] * r_vec[k];
          for (let j = 0; j < 3; j++) JtWJ[i][j] += w * J[k][i] * J[k][j];
        }
      }
      let dp = _solve_3x3(JtWJ, JtWr);
      if (dp == null) break;
      const step_norm = Math.sqrt(dp[0] ** 2 + dp[1] ** 2 + dp[2] ** 2);
      if (step_norm > 2.0) {
        const scale = 2.0 / step_norm;
        dp = [dp[0] * scale, dp[1] * scale, dp[2] * scale];
      }
      p = [p[0] + dp[0], p[1] + dp[1], p[2] + dp[2]];
      irls_scale = items.map(([[xi, yi, zi], _d, _w, rssi_corr, p0_i, n_i]) => {
        const dx = p[0] - xi, dy = p[1] - yi, dz = p[2] - zi;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist < 0.05) return 0.0;
        const rssi_pred = p0_i - 10 * n_i / LN10 * Math.log(dist);
        const r = Math.abs(rssi_corr - rssi_pred);
        return r <= HUBER_K_DB ? 1.0 : HUBER_K_DB / Math.max(r, 1e-3);
      });
      if (step_norm < 0.005) break;
    }

    if (bounds != null) {
      if (!(bounds[0] <= p[0] && p[0] <= bounds[1]
            && bounds[2] <= p[1] && p[1] <= bounds[3]
            && bounds[4] <= p[2] && p[2] <= bounds[5])) return null;
    }

    // ---- Stage 3: position covariance = (JtWJ)^-1 ----
    const cov_3x3 = _invert_3x3(_tikhonov_regularize_3x3(JtWJ))
      || [[0.25, 0, 0], [0, 0.25, 0], [0, 0, 0.25]];

    let sq_db = 0, sq_m = 0;
    for (const [[xi, yi, zi], d_init, _w, rssi_corr, p0_i, n_i] of items) {
      const dist = Math.sqrt((p[0] - xi) ** 2 + (p[1] - yi) ** 2 + (p[2] - zi) ** 2);
      sq_m += (dist - d_init) ** 2;
      if (dist > 0.05) {
        const rssi_pred = p0_i - 10 * n_i / LN10 * Math.log(dist);
        sq_db += (rssi_corr - rssi_pred) ** 2;
      }
    }
    return {
      x: p[0], y: p[1], z: p[2],
      rmse_m: Math.sqrt(sq_m / items.length),
      rmse_db: Math.sqrt(sq_db / items.length),
      n_leaves_used: items.length,
      cov: cov_3x3,
    };
  }

  function _invert_3x3(M) {
    const [a, b, c] = M[0], [d, e, f] = M[1], [g, h, i] = M[2];
    const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if (Math.abs(det) < 1e-12) return null;
    const inv = 1 / det;
    return [
      [(e * i - f * h) * inv, (c * h - b * i) * inv, (b * f - c * e) * inv],
      [(f * g - d * i) * inv, (a * i - c * g) * inv, (c * d - a * f) * inv],
      [(d * h - e * g) * inv, (b * g - a * h) * inv, (a * e - b * d) * inv],
    ];
  }

  function multilaterate(rssi_per_leaf, positions, params, bounds = null) {
    const hits = Object.entries(rssi_per_leaf).filter(([leaf]) => leaf in positions);
    if (hits.length < 4) return null;
    const dists = [];
    for (const [leaf, rssi] of hits) {
      const d = estimate_distance(rssi, params);
      if (!Number.isFinite(d) || d <= 0 || d > 30) continue;
      dists.push([positions[leaf], d]);
    }
    if (dists.length < 4) return null;
    const [[x0, y0, z0], d0] = dists[0];
    const c0 = x0 * x0 + y0 * y0 + z0 * z0 - d0 * d0;
    const AtA = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], Atb = [0, 0, 0];
    for (const [[xi, yi, zi], di] of dists.slice(1)) {
      const row = [2 * (x0 - xi), 2 * (y0 - yi), 2 * (z0 - zi)];
      const bi = c0 - (xi * xi + yi * yi + zi * zi - di * di);
      for (let i = 0; i < 3; i++) {
        Atb[i] += row[i] * bi;
        for (let j = 0; j < 3; j++) AtA[i][j] += row[i] * row[j];
      }
    }
    let p = _solve_3x3(AtA, Atb);
    if (p == null) return null;
    for (let k = 0; k < 2; k++) {
      const J = [], r = [];
      for (const [[xi, yi, zi], di] of dists) {
        const dx = p[0] - xi, dy = p[1] - yi, dz = p[2] - zi;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist < 0.05) continue;
        J.push([dx / dist, dy / dist, dz / dist]);
        r.push(di - dist);
      }
      if (J.length < 3) break;
      const JtJ = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], Jtr = [0, 0, 0];
      for (let q = 0; q < J.length; q++) {
        for (let i = 0; i < 3; i++) {
          Jtr[i] += J[q][i] * r[q];
          for (let j = 0; j < 3; j++) JtJ[i][j] += J[q][i] * J[q][j];
        }
      }
      const dp = _solve_3x3(JtJ, Jtr);
      if (dp == null) break;
      p = [p[0] + dp[0], p[1] + dp[1], p[2] + dp[2]];
    }
    if (bounds != null) {
      if (!(bounds[0] <= p[0] && p[0] <= bounds[1]
            && bounds[2] <= p[1] && p[1] <= bounds[3]
            && bounds[4] <= p[2] && p[2] <= bounds[5])) return null;
    }
    let sq = 0;
    for (const [[xi, yi, zi], di] of dists) {
      const dx = p[0] - xi, dy = p[1] - yi, dz = p[2] - zi;
      sq += (Math.sqrt(dx * dx + dy * dy + dz * dz) - di) ** 2;
    }
    return [p[0], p[1], p[2], Math.sqrt(sq / dists.length)];
  }

  function _solve_3x3(A, b) {
    const M = A.map((row, i) => [...row, b[i]]);
    for (let i = 0; i < 3; i++) {
      let piv = i;
      for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
      if (Math.abs(M[piv][i]) < 1e-12) return null;
      if (piv !== i) [M[i], M[piv]] = [M[piv], M[i]];
      for (let r = i + 1; r < 3; r++) {
        const f = M[r][i] / M[i][i];
        for (let c = i; c < 4; c++) M[r][c] -= f * M[i][c];
      }
    }
    const x = [0, 0, 0];
    for (let i = 2; i >= 0; i--) {
      let s = M[i][3];
      for (let j = i + 1; j < 3; j++) s -= M[i][j] * x[j];
      x[i] = s / M[i][i];
    }
    return x;
  }

  const _EPS_TIKHONOV = 1e-10;
  function _tikhonov_regularize_3x3(M) {
    const lam = _EPS_TIKHONOV * Math.abs(M[0][0] + M[1][1] + M[2][2]);
    return [
      [M[0][0] + lam, M[0][1], M[0][2]],
      [M[1][0], M[1][1] + lam, M[1][2]],
      [M[2][0], M[2][1], M[2][2] + lam],
    ];
  }

  MB.calibration = {
    CalibrationParams, fit_pathloss, mle_multilaterate, multilaterate,
    estimate_distance, _invert_3x3, _solve_3x3, _tikhonov_regularize_3x3,
    _linear_fit, _device_centroid,
  };
})(globalThis);
