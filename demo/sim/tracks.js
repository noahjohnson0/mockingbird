// JS port of services/mockingbird_tracks.py: MAC-rotation tracking, the
// constant-velocity Kalman filter (Joseph form), zero-velocity updates and
// entity clustering/fusion. Constants and control flow match the Python.
(function (root) {
  'use strict';
  const MB = root.MB = root.MB || {};
  const { pyRound, uuidHex12 } = MB.util;

  // ---- tuning constants ----
  const IN_ROOM_RSSI = -78;
  const MATCH_RMS_DBM_THRESHOLD = 6.0;
  const MIN_SHARED_LEAVES = 2;
  const FORGET_AFTER_S = 300;
  const EWMA_ALPHA = 0.35;
  const TRAIL_HISTORY_LEN = 80;
  const MIN_TRAIL_DELTA_S = 0.4;

  const ENTITY_RMS_THRESHOLD = 3.5;
  const ENTITY_MIN_SHARED_LEAVES = 3;
  const ENTITY_MIN_LIFETIME_S = 6;

  const SMOOTH_ALPHA_MIN = 0.08;
  const SMOOTH_ALPHA_MAX = 0.45;
  const SMOOTH_JUMP_SOFT = 0.40;
  const SMOOTH_JUMP_HARD = 2.00;

  function _smooth_alpha(jump_m) {
    if (jump_m <= SMOOTH_JUMP_SOFT) return SMOOTH_ALPHA_MAX;
    if (jump_m >= SMOOTH_JUMP_HARD) return SMOOTH_ALPHA_MIN;
    const t = (jump_m - SMOOTH_JUMP_SOFT) / (SMOOTH_JUMP_HARD - SMOOTH_JUMP_SOFT);
    return SMOOTH_ALPHA_MAX - t * (SMOOTH_ALPHA_MAX - SMOOTH_ALPHA_MIN);
  }

  const ADJECTIVES = [
    'ruby', 'jade', 'ash', 'copper', 'slate', 'dusk', 'dawn', 'amber',
    'frost', 'ember', 'silver', 'pearl', 'onyx', 'rust', 'smoke', 'rose',
  ];
  const BIRDS = [
    'auk', 'jay', 'owl', 'dove', 'hawk', 'wren', 'lark', 'kite',
    'gull', 'tern', 'crow', 'robin', 'raven', 'finch', 'swift', 'snipe',
    'ibis', 'egret', 'heron', 'plover', 'pipit', 'vireo', 'junco', 'oriole',
    'thrush', 'merlin', 'falcon', 'magpie', 'sparrow', 'swallow', 'shrike', 'condor',
  ];

  function _hash32(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0;
    return h;
  }

  function codename_for(track_id) {
    const a = ADJECTIVES[_hash32(track_id) % ADJECTIVES.length];
    const b = BIRDS[_hash32(track_id + ':bird') % BIRDS.length];
    const suffix = track_id.length >= 2 ? track_id.slice(-2) : '00';
    return `${a} ${b}·${suffix}`;
  }
  function codename_for_entity(entity_id) { return codename_for('entity:' + entity_id); }

  function _kf_state_looks_corrupt(state) {
    if (state.some(s => !Number.isFinite(s))) return true;
    for (const i of [0, 1, 2]) if (Math.abs(state[i]) > 50.0) return true;
    for (const i of [3, 4, 5]) if (Math.abs(state[i]) > 5.0) return true;
    return false;
  }

  const ZUPT_HISTORY_N = 4;

  // positions: array of {x,y,z} (TrailPoint) or [x,y,z] tuples
  function _is_stationary(positions, radius_m = 0.7) {
    if (positions.length < ZUPT_HISTORY_N) return false;
    const pts = positions.slice(-ZUPT_HISTORY_N);
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const cz = pts.reduce((s, p) => s + p.z, 0) / pts.length;
    const r2 = radius_m * radius_m;
    for (const p of pts) {
      if ((p.x - cx) ** 2 + (p.y - cy) ** 2 + (p.z - cz) ** 2 > r2) return false;
    }
    return true;
  }
  function _is_stationary_tuples(positions, radius_m = 0.4) {
    return _is_stationary(positions.map(p => ({ x: p[0], y: p[1], z: p[2] })), radius_m);
  }

  // Constant-velocity Kalman step on a Track or Entity (`t` carries kf_*).
  function _cv_predict(P, dt, q_pos, q_vel) {
    const new_P = P.map(row => row.slice());
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        new_P[i][j] = P[i][j] + dt * (P[i][j + 3] + P[i + 3][j]) + dt * dt * P[i + 3][j + 3];
        new_P[i][j + 3] = P[i][j + 3] + dt * P[i + 3][j + 3];
        new_P[i + 3][j] = new_P[i][j + 3];
      }
    }
    new_P[0][0] += q_pos; new_P[1][1] += q_pos; new_P[2][2] += q_pos;
    new_P[3][3] += q_vel; new_P[4][4] += q_vel; new_P[5][5] += q_vel;
    return new_P;
  }

  function _kf_init(t, z, R, now) {
    t.kf_state = [z[0], z[1], z[2], 0, 0, 0];
    t.kf_cov = [
      [R[0][0], R[0][1], R[0][2], 0, 0, 0],
      [R[1][0], R[1][1], R[1][2], 0, 0, 0],
      [R[2][0], R[2][1], R[2][2], 0, 0, 0],
      [0, 0, 0, 1.0, 0, 0],
      [0, 0, 0, 0, 1.0, 0],
      [0, 0, 0, 0, 0, 1.0],
    ];
    t.kf_last_t = now;
  }

  function _kf_update(x, P, z, R) {
    const y = [z[0] - x[0], z[1] - x[1], z[2] - x[2]];
    const S = [0, 1, 2].map(i => [0, 1, 2].map(j => P[i][j] + R[i][j]));
    const S_inv = _invert_3x3_local(_tikhonov_regularize_3x3_local(S));
    if (S_inv == null) return null;
    const K = [];
    for (let i = 0; i < 6; i++) {
      K.push([0, 0, 0]);
      for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) K[i][j] += P[i][k] * S_inv[k][j];
    }
    for (let i = 0; i < 6; i++) x[i] += K[i][0] * y[0] + K[i][1] * y[1] + K[i][2] * y[2];
    return _joseph_update(P, K, R);
  }

  function kalman_step(track, measurement_xyz, meas_cov_3x3, now) {
    let R = meas_cov_3x3 || [[1.0, 0, 0], [0, 1.0, 0], [0, 0, 0.5]];
    R = _clamp_pos_cov(R, 0.1, 5.0);
    if (track.kf_state != null) {
      const s = track.kf_state;
      const jump = Math.sqrt((s[0] - measurement_xyz[0]) ** 2 + (s[1] - measurement_xyz[1]) ** 2 +
                             (s[2] - measurement_xyz[2]) ** 2);
      if (_kf_state_looks_corrupt(s) || jump > 5.0) track.kf_state = null;
    }
    if (track.kf_state == null) {
      _kf_init(track, measurement_xyz, R, now);
      return measurement_xyz;
    }
    const dt = Math.max(0, Math.min(2.0, now - track.kf_last_t));
    track.kf_last_t = now;
    const x = track.kf_state;
    x[0] += x[3] * dt; x[1] += x[4] * dt; x[2] += x[5] * dt;
    let P = _cv_predict(track.kf_cov, dt, 0.005 * dt, 0.04 * dt);
    P = _kf_update(x, P, measurement_xyz, R);
    if (P == null) return [x[0], x[1], x[2]];
    let zupt_r;
    if (track.last_cov_3x3 != null) {
      const track_sigma = Math.sqrt(Math.max(0.01,
        (track.last_cov_3x3[0][0] + track.last_cov_3x3[1][1] + track.last_cov_3x3[2][2]) / 3));
      zupt_r = Math.min(1.2, Math.max(0.3, 1.5 * track_sigma));
    } else {
      zupt_r = 0.7;
    }
    if (_is_stationary(track.trail.slice(), zupt_r)) {
      x[3] = x[4] = x[5] = 0;
      for (let i = 3; i < 6; i++) {
        for (let j = 0; j < 6; j++) { P[i][j] *= 0.1; P[j][i] = P[i][j]; }
        P[i][i] = 0.01;
      }
      if (track.stationary_since_ts == null) {
        track.stationary_since_ts = now;
        track.stationary_anchor = measurement_xyz;
        track.stationary_count = 1;
      } else {
        const a = track.stationary_anchor, n = track.stationary_count;
        track.stationary_anchor = [
          a[0] + (measurement_xyz[0] - a[0]) / (n + 1),
          a[1] + (measurement_xyz[1] - a[1]) / (n + 1),
          a[2] + (measurement_xyz[2] - a[2]) / (n + 1),
        ];
        track.stationary_count = n + 1;
      }
      x[0] = track.stationary_anchor[0];
      x[1] = track.stationary_anchor[1];
      x[2] = track.stationary_anchor[2];
    } else {
      track.stationary_since_ts = null;
      track.stationary_anchor = null;
      track.stationary_count = 0;
    }
    if (Math.sqrt(x[3] * x[3] + x[4] * x[4] + x[5] * x[5]) < 0.20) x[3] = x[4] = x[5] = 0;
    track.kf_state = x;
    track.kf_cov = P;
    return [x[0], x[1], x[2]];
  }

  function _invert_3x3_local(M) {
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

  function _tikhonov_regularize_3x3_local(M) {
    const lam = 1e-10 * Math.abs(M[0][0] + M[1][1] + M[2][2]);
    return [
      [M[0][0] + lam, M[0][1], M[0][2]],
      [M[1][0], M[1][1] + lam, M[1][2]],
      [M[2][0], M[2][1], M[2][2] + lam],
    ];
  }

  // P_post = (I - K H) P (I - K H)^T + K R K^T, then symmetrize.
  function _joseph_update(P, K, R) {
    const A = [];
    for (let i = 0; i < 6; i++) {
      A.push([]);
      for (let j = 0; j < 6; j++) A[i][j] = (i === j ? 1 : 0) - (j < 3 ? K[i][j] : 0);
    }
    const T = [];
    for (let i = 0; i < 6; i++) {
      T.push([]);
      for (let j = 0; j < 6; j++) {
        let s = 0;
        for (let k = 0; k < 6; k++) s += A[i][k] * P[k][j];
        T[i][j] = s;
      }
    }
    const P_new = [];
    for (let i = 0; i < 6; i++) {
      P_new.push([]);
      for (let j = 0; j < 6; j++) {
        let s = 0;
        for (let k = 0; k < 6; k++) s += T[i][k] * A[j][k];
        P_new[i][j] = s;
      }
    }
    const KR = [];
    for (let i = 0; i < 6; i++) {
      KR.push([0, 0, 0]);
      for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) KR[i][j] += K[i][k] * R[k][j];
    }
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++) {
        let s = 0;
        for (let k = 0; k < 3; k++) s += KR[i][k] * K[j][k];
        P_new[i][j] += s;
      }
    }
    for (let i = 0; i < 6; i++) {
      for (let j = i + 1; j < 6; j++) {
        const avg = 0.5 * (P_new[i][j] + P_new[j][i]);
        P_new[i][j] = avg; P_new[j][i] = avg;
      }
    }
    return P_new;
  }

  function _clamp_pos_cov(C, min_std = 0.1, max_std = 5.0) {
    const out = C.map(row => row.slice());
    for (let i = 0; i < 3; i++) out[i][i] = Math.max(min_std * min_std, Math.min(max_std * max_std, out[i][i]));
    for (let i = 0; i < 3; i++) {
      for (let j = i + 1; j < 3; j++) {
        let sym = 0.5 * (out[i][j] + out[j][i]);
        const limit = 0.95 * Math.sqrt(out[i][i] * out[j][j]);
        sym = Math.max(-limit, Math.min(limit, sym));
        out[i][j] = out[j][i] = sym;
      }
    }
    return out;
  }

  class Track {
    constructor(track_id, first_seen, last_seen, current_mac) {
      this.track_id = track_id;
      this.first_seen = first_seen;
      this.last_seen = last_seen;
      this.current_mac = current_mac;
      this.mac_history = [];
      this.fingerprint = {};      // leaf -> ewma rssi
      this.trail = [];            // TrailPoint {ts,x,y,z}, maxlen TRAIL_HISTORY_LEN
      this.last_position = null;
      this.raw_position = null;
      this.last_trail_ts = 0;
      this.last_cov_3x3 = null;
      this.last_rmse_m = null;
      this.stationary_since_ts = null;
      this.stationary_anchor = null;
      this.stationary_count = 0;
      this.kf_state = null;
      this.kf_cov = null;
      this.kf_last_t = 0;
    }

    get name() { return codename_for(this.track_id); }

    update(mac, rssi_vec, pos, now) {
      if (mac !== this.current_mac) {
        if (this.current_mac && this.current_mac !== mac) {
          this.mac_history.push(this.current_mac);
          if (this.mac_history.length > 8) this.mac_history = this.mac_history.slice(-8);
        }
        this.current_mac = mac;
      }
      this.last_seen = now;
      for (const [leaf, rssi] of Object.entries(rssi_vec)) {
        const prev = this.fingerprint[leaf];
        this.fingerprint[leaf] = prev == null ? rssi : (1 - EWMA_ALPHA) * prev + EWMA_ALPHA * rssi;
      }
      if (pos == null) return;
      this.raw_position = pos;
      const is_centroid = this.last_cov_3x3 == null;
      if (this.last_position == null) {
        this.last_position = pos;
      } else {
        const [lx, ly, lz] = this.last_position;
        const jump = Math.sqrt((pos[0] - lx) ** 2 + (pos[1] - ly) ** 2 + (pos[2] - lz) ** 2);
        const a = is_centroid
          ? (jump < 0.5 ? 0.08 : jump < 2.0 ? 0.04 : 0.02)
          : _smooth_alpha(jump);
        this.last_position = [
          a * pos[0] + (1 - a) * lx,
          a * pos[1] + (1 - a) * ly,
          a * pos[2] + (1 - a) * lz,
        ];
      }
      const zupt_r = this.last_cov_3x3 == null ? 0.6 : Math.min(1.0, Math.max(0.3, 1.5 * Math.sqrt(
        (this.last_cov_3x3[0][0] + this.last_cov_3x3[1][1] + this.last_cov_3x3[2][2]) / 3)));
      const recent = this.trail.slice(-ZUPT_HISTORY_N);
      const lp = this.last_position;
      if (_is_stationary([{ ts: 0, x: lp[0], y: lp[1], z: lp[2] }, ...recent], zupt_r)) {
        if (this.stationary_since_ts == null) {
          this.stationary_since_ts = now;
          this.stationary_anchor = this.last_position;
          this.stationary_count = 1;
        } else {
          const a = this.stationary_anchor, n = this.stationary_count;
          const eff_n = Math.min(n, 40);
          this.stationary_anchor = [
            a[0] + (lp[0] - a[0]) / (eff_n + 1),
            a[1] + (lp[1] - a[1]) / (eff_n + 1),
            a[2] + (lp[2] - a[2]) / (eff_n + 1),
          ];
          this.stationary_count = n + 1;
        }
        if (this.stationary_count >= 3) this.last_position = this.stationary_anchor;
      } else {
        this.stationary_since_ts = null;
        this.stationary_anchor = null;
        this.stationary_count = 0;
      }
      if (now - this.last_trail_ts >= MIN_TRAIL_DELTA_S) {
        const p = this.last_position;
        this.trail.push({ ts: now, x: p[0], y: p[1], z: p[2] });
        if (this.trail.length > TRAIL_HISTORY_LEN) this.trail.shift();
        this.last_trail_ts = now;
      }
    }
  }

  function _rssi_rms_delta(a, b) {
    let sq = 0, n = 0;
    for (const k of Object.keys(a)) {
      if (!(k in b)) continue;
      if (a[k] >= IN_ROOM_RSSI && b[k] >= IN_ROOM_RSSI) { sq += (a[k] - b[k]) ** 2; n++; }
    }
    if (n === 0) return [Infinity, 0];
    return [Math.sqrt(sq / n), n];
  }

  class Entity {
    constructor(o) {
      this.entity_id = o.entity_id;
      this.first_seen = o.first_seen;
      this.last_seen = o.last_seen;
      this.track_ids = o.track_ids || [];
      this.fingerprint = o.fingerprint || {};
      this.last_position = o.last_position || null;
      this.last_cov_3x3 = null;
      this.n_tracks_used = 0;
      this.pos_history = [];     // maxlen 8
      this.stationary_since_ts = null;
      this.stationary_anchor = null;
      this.stationary_count = 0;
      this.kf_state = null;
      this.kf_cov = null;
      this.kf_last_t = 0;
    }
    get name() { return codename_for_entity(this.entity_id); }
  }

  function _entity_kalman_step(ent, measurement_xyz, meas_cov_3x3, now) {
    const R = _clamp_pos_cov(meas_cov_3x3, 0.05, 2.0);
    if (ent.kf_state != null) {
      const s = ent.kf_state;
      const jump = Math.sqrt((s[0] - measurement_xyz[0]) ** 2 + (s[1] - measurement_xyz[1]) ** 2 +
                             (s[2] - measurement_xyz[2]) ** 2);
      if (_kf_state_looks_corrupt(s) || jump > 5.0) ent.kf_state = null;
    }
    if (ent.kf_state == null) {
      _kf_init(ent, measurement_xyz, R, now);
      return measurement_xyz;
    }
    const dt = Math.max(0, Math.min(2.0, now - ent.kf_last_t));
    ent.kf_last_t = now;
    const x = ent.kf_state;
    x[0] += x[3] * dt; x[1] += x[4] * dt; x[2] += x[5] * dt;
    let P = _cv_predict(ent.kf_cov, dt, 0.003 * dt, 0.02 * dt);
    P = _kf_update(x, P, measurement_xyz, R);
    if (P == null) return [x[0], x[1], x[2]];
    if (Math.sqrt(x[3] * x[3] + x[4] * x[4] + x[5] * x[5]) < 0.20) x[3] = x[4] = x[5] = 0;
    ent.kf_state = x;
    ent.kf_cov = P;
    return [x[0], x[1], x[2]];
  }

  class TrackStore {
    constructor() {
      this.tracks = new Map();          // track_id -> Track (insertion order like dict)
      this.mac_to_track = new Map();
      this.entities = new Map();
      this.track_to_entity = new Map();
    }

    _cluster_entities(now) {
      const active = [...this.tracks.values()].filter(t =>
        now - t.first_seen >= ENTITY_MIN_LIFETIME_S && now - t.last_seen < 30);
      if (!active.length) {
        this.entities = new Map();
        this.track_to_entity = new Map();
        return;
      }
      const parent = new Map(active.map(t => [t.track_id, t.track_id]));
      const find = (x) => {
        while (parent.get(x) !== x) {
          parent.set(x, parent.get(parent.get(x)));
          x = parent.get(x);
        }
        return x;
      };
      const union = (a, b) => {
        const ra = find(a), rb = find(b);
        if (ra !== rb) parent.set(ra, rb);
      };
      for (let i = 0; i < active.length; i++) {
        for (let j = i + 1; j < active.length; j++) {
          const [rms, n] = _rssi_rms_delta(active[i].fingerprint, active[j].fingerprint);
          if (n < ENTITY_MIN_SHARED_LEAVES) continue;
          if (rms <= ENTITY_RMS_THRESHOLD) union(active[i].track_id, active[j].track_id);
        }
      }
      const clusters = new Map();
      for (const t of active) {
        const r = find(t.track_id);
        if (!clusters.has(r)) clusters.set(r, []);
        clusters.get(r).push(t.track_id);
      }
      const new_entities = new Map();
      const new_t2e = new Map();
      const sorted_clusters = [...clusters.entries()].sort((a, b) => b[1].length - a[1].length);
      for (const [, tids] of sorted_clusters) {
        const existing_ids = tids.map(t => this.track_to_entity.get(t))
          .filter(e => e && this.entities.has(e) && !new_entities.has(e));
        let eid, first_seen;
        if (existing_ids.length) {
          // Counter(existing_ids).most_common(1): ties go to first seen
          const counts = new Map();
          for (const e of existing_ids) counts.set(e, (counts.get(e) || 0) + 1);
          let best = null, bestN = -1;
          for (const [e, c] of counts) if (c > bestN) { best = e; bestN = c; }
          eid = best;
          first_seen = this.entities.get(eid).first_seen;
        } else {
          eid = uuidHex12();
          first_seen = now;
        }
        const agg_fp = {};
        let last_pos = null;
        for (const tid of tids) {
          const t = this.tracks.get(tid);
          for (const [leaf, rssi] of Object.entries(t.fingerprint)) {
            if (!(leaf in agg_fp) || rssi > agg_fp[leaf]) agg_fp[leaf] = rssi;
          }
          if (t.last_position != null) last_pos = t.last_position;
          new_t2e.set(tid, eid);
        }
        new_entities.set(eid, new Entity({
          entity_id: eid, first_seen, last_seen: now,
          track_ids: tids, fingerprint: agg_fp, last_position: last_pos,
        }));
      }
      for (const [eid, ent] of new_entities) {
        const prev = this.entities.get(eid);
        if (prev) {
          ent.kf_state = prev.kf_state;
          ent.kf_cov = prev.kf_cov;
          ent.kf_last_t = prev.kf_last_t;
        }
      }
      this.entities = new_entities;
      this.track_to_entity = new_t2e;
    }

    _fuse_entities(now) {
      const inv3 = MB.calibration._invert_3x3;
      for (const ent of this.entities.values()) {
        if (ent.track_ids.length < 2) continue;
        const info_M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
        const info_v = [0, 0, 0];
        let n_used = 0;
        for (const tid of ent.track_ids) {
          const t = this.tracks.get(tid);
          if (!t || t.last_position == null || t.last_cov_3x3 == null) continue;
          const Sinv = inv3(t.last_cov_3x3);
          if (Sinv == null) continue;
          for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) info_M[i][j] += Sinv[i][j];
            info_v[i] += Sinv[i][0] * t.last_position[0] + Sinv[i][1] * t.last_position[1] +
                         Sinv[i][2] * t.last_position[2];
          }
          n_used++;
        }
        ent.n_tracks_used = n_used;
        if (n_used < 2) continue;
        const Sf = inv3(info_M);
        if (Sf == null) continue;
        const mu = [0, 1, 2].map(i => Sf[i][0] * info_v[0] + Sf[i][1] * info_v[1] + Sf[i][2] * info_v[2]);
        ent.last_cov_3x3 = Sf;
        const smoothed = _entity_kalman_step(ent, mu, Sf, now);
        ent.last_position = smoothed;
        ent.pos_history.push(smoothed);
        if (ent.pos_history.length > 8) ent.pos_history.shift();
        const entity_sigma = Math.sqrt(Math.max(0.001, (Sf[0][0] + Sf[1][1] + Sf[2][2]) / 3));
        const zupt_r = Math.max(0.15, 2.0 * entity_sigma);
        if (_is_stationary_tuples(ent.pos_history, zupt_r)) {
          if (ent.kf_state != null) {
            ent.kf_state[3] = ent.kf_state[4] = ent.kf_state[5] = 0;
            if (ent.kf_cov != null) {
              for (let i = 3; i < 6; i++) {
                for (let j = 0; j < 6; j++) { ent.kf_cov[i][j] *= 0.1; ent.kf_cov[j][i] = ent.kf_cov[i][j]; }
                ent.kf_cov[i][i] = 0.01;
              }
            }
          }
          if (ent.stationary_since_ts == null) {
            ent.stationary_since_ts = now;
            ent.stationary_anchor = mu;
            ent.stationary_count = 1;
          } else {
            const a = ent.stationary_anchor, nc = ent.stationary_count;
            ent.stationary_anchor = [
              a[0] + (mu[0] - a[0]) / (nc + 1),
              a[1] + (mu[1] - a[1]) / (nc + 1),
              a[2] + (mu[2] - a[2]) / (nc + 1),
            ];
            ent.stationary_count = nc + 1;
          }
          if (ent.kf_state != null) {
            ent.kf_state[0] = ent.stationary_anchor[0];
            ent.kf_state[1] = ent.stationary_anchor[1];
            ent.kf_state[2] = ent.stationary_anchor[2];
          }
          ent.last_position = ent.stationary_anchor;
        } else {
          ent.stationary_since_ts = null;
          ent.stationary_anchor = null;
          ent.stationary_count = 0;
        }
      }
    }

    step(devices, { now, calibration = null, positions = null, multilat_bounds = null } = {}) {
      const out = [];
      this._gc(now);
      const claimed = new Set();
      for (const d of devices) {
        const mac = d.mac;
        const rssi_vec = {};
        for (const hit of (d.leaves || [])) rssi_vec[hit.leaf] = hit.rssi;
        let pos = [d.x, d.y, d.z];
        if (pos[0] == null) pos = null;
        let track;
        const tid = this.mac_to_track.get(mac);
        if (tid && this.tracks.has(tid)) {
          track = this.tracks.get(tid);
          track.update(mac, rssi_vec, pos, now);
          claimed.add(track.track_id);
        } else {
          track = this._best_match(rssi_vec, claimed, now);
          if (track == null) {
            const ntid = uuidHex12();
            track = new Track(ntid, now, now, mac);
            this.tracks.set(ntid, track);
          }
          track.update(mac, rssi_vec, pos, now);
          this.mac_to_track.set(mac, track.track_id);
          claimed.add(track.track_id);
        }

        let pos_method = d.pos_method || 'centroid';
        if (calibration != null && positions != null) {
          const track_fp = {};
          for (const [leaf, r] of Object.entries(track.fingerprint)) {
            if (leaf in positions) track_fp[leaf] = pyRound(r);
          }
          if (Object.keys(track_fp).length >= 4) {
            const res = MB.calibration.mle_multilaterate(track_fp, positions, calibration, multilat_bounds);
            if (res != null) {
              const kf_pos = kalman_step(track, [res.x, res.y, res.z], res.cov, now);
              track.update(mac, {}, kf_pos, now);
              pos_method = 'mle+kf';
              track.last_cov_3x3 = res.cov;
              track.last_rmse_m = res.rmse_m;
            }
          }
        }

        const last = track.trail[track.trail.length - 1];
        const trail = last ? [{ ts: last.ts, x: last.x, y: last.y, z: last.z }] : [];
        const smoothed = track.last_position;
        out.push({
          ...d,
          raw_x: d.x, raw_y: d.y, raw_z: d.z,
          x: smoothed ? smoothed[0] : d.x,
          y: smoothed ? smoothed[1] : d.y,
          z: smoothed ? smoothed[2] : d.z,
          track_id: track.track_id,
          track_name: track.name,
          track_age_s: pyRound(now - track.first_seen, 1),
          track_macs: [...track.mac_history, track.current_mac],
          track_leaves: Object.keys(track.fingerprint).length,
          trail,
          pos_method,
          cov: track.last_cov_3x3,
          rmse_m: track.last_rmse_m,
          velocity: track.kf_state != null ? [track.kf_state[3], track.kf_state[4], track.kf_state[5]] : null,
        });
      }
      this._cluster_entities(now);
      this._fuse_entities(now);
      for (const row of out) {
        const eid = this.track_to_entity.get(row.track_id);
        if (eid && this.entities.has(eid)) {
          const e = this.entities.get(eid);
          row.entity_id = eid;
          row.entity_name = e.name;
          row.entity_size = e.track_ids.length;
        } else {
          row.entity_id = null;
          row.entity_name = null;
          row.entity_size = 1;
        }
      }
      return out;
    }

    _best_match(rssi_vec, claimed, now) {
      const MAC_HANDOFF_GAP_S = 1.0;
      let best = null, best_rms = Infinity;
      for (const track of this.tracks.values()) {
        if (claimed.has(track.track_id)) continue;
        if (now - track.last_seen < MAC_HANDOFF_GAP_S) continue;
        const [rms, n] = _rssi_rms_delta(track.fingerprint, rssi_vec);
        if (n < MIN_SHARED_LEAVES) continue;
        if (rms < best_rms) { best_rms = rms; best = track; }
      }
      if (best != null && best_rms <= MATCH_RMS_DBM_THRESHOLD) return best;
      return null;
    }

    entities_snapshot(now) {
      const out = [];
      for (const [eid, ent] of this.entities) {
        if (ent.track_ids.length < 2 || ent.last_position == null) continue;
        const vel = ent.kf_state != null && ent.kf_state.length >= 6
          ? [ent.kf_state[3], ent.kf_state[4], ent.kf_state[5]] : null;
        out.push({
          entity_id: eid,
          entity_name: ent.name,
          n_tracks: ent.track_ids.length,
          n_tracks_used: ent.n_tracks_used,
          x: ent.last_position[0],
          y: ent.last_position[1],
          z: ent.last_position[2],
          cov: ent.last_cov_3x3,
          velocity: vel,
          age_s: pyRound(now - ent.first_seen, 1),
          track_ids: [...ent.track_ids],
          stationary_for_s: ent.stationary_since_ts != null ? pyRound(now - ent.stationary_since_ts, 1) : 0,
          stationary_samples: ent.stationary_count,
        });
      }
      out.sort((a, b) => b.n_tracks - a.n_tracks);
      return out;
    }

    _gc(now) {
      for (const [tid, t] of [...this.tracks]) {
        if (now - t.last_seen <= FORGET_AFTER_S) continue;
        this.tracks.delete(tid);
        for (const mac of [t.current_mac, ...t.mac_history]) {
          if (this.mac_to_track.get(mac) === tid) this.mac_to_track.delete(mac);
        }
      }
    }
  }

  MB.tracks = { TrackStore, Track, Entity, codename_for, codename_for_entity, kalman_step };
})(globalThis);
