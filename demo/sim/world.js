// Simulated room: the part of the demo that is NOT real code. It stands in
// for the physical world and the eight ESP32 leaves. People walk around a
// 4 x 4 x 2.5 m room carrying 2-4 BLE devices each, a few devices sit still,
// a few are outside the walls, and every advertisement is turned into one
// observation row per leaf that hears it, using a log-distance path-loss
// model with per-leaf receiver bias, a spatial multipath field, slow body
// shadowing, fast fading and sensitivity-limited dropouts. Apple devices
// rotate their MAC address on a timer. Only these observation rows (and the
// leaves' heartbeat counters) reach the backend; ground truth is exposed
// separately for the optional overlay.
(function (root) {
  'use strict';
  const MB = root.MB = root.MB || {};
  const { makeRng } = MB.util;

  const ROOM = { W: 4.0, D: 4.0, H: 2.5 };
  const STEP_S = 0.1;
  // Radio model parameters (overridable for experiments in check.mjs).
  const DEFAULTS = {
    n: 2.1,                  // true path-loss exponent in the simulated room
    wallLoss: 7.0,           // extra loss for devices outside the room, dB
    fastFade: 1.8,           // per-advertisement Gaussian fading, dB
    dipProb: 0.02,           // chance of a deep fade on one advertisement
    sens: -93,               // 50% reception point, dBm
    shadowWaves: 5,          // spatial multipath field per leaf: sum of plane waves
    shadowAmp: [2.6, 3.8],   // per-wave amplitude, dB (about 4.5 dB std per leaf)
    shadowLambda: [2.5, 5.0],
    shadowTilt: 0.3,         // max elevation of the wave vectors, rad
    ouSigma: 0.4,            // slow body/orientation term on carried devices, dB
    p0Jitter: 0.3,           // per-device TX power spread, dB
    p0Offset: 2.0,           // added to every device's 1 m RSSI
  };


  const DEVICE_TYPES = {
    iPhone:   { p0: -60.5, interval: 1.0, manuf: '4c001006', rot: true },
    Watch:    { p0: -60.5, interval: 1.1, manuf: '4c001005', rot: true },
    AirPods:  { p0: -60.5, interval: 1.1, manuf: '4c000719', rot: true },
    AirTag:   { p0: -60.5, interval: 1.2, manuf: '4c001219', rot: true },
    MacBook:  { p0: -58.0, interval: 1.2, manuf: '4c001007', rot: true },
    iPad:     { p0: -59.0, interval: 1.2, manuf: '4c001006', rot: true },
    HomePod:  { p0: -56.0, interval: 1.0, manuf: '4c000910', rot: false },
    AppleTV:  { p0: -56.0, interval: 1.0, manuf: '4c000910', rot: false },
    // Non-Apple: heard by the leaves (Stats, leaf counts) but filtered out
    // of /api/live by the real backend's manuf LIKE '4c00%' clause.
    SmartTV:  { p0: -57.0, interval: 0.8, manuf: '75004204', rot: false },
    Sensor:   { p0: -64.0, interval: 2.0, manuf: 'ec880100', rot: false },
    Tracker:  { p0: -63.0, interval: 2.5, manuf: null, rot: false },
  };

  // Where things are carried, relative to the person (dx, dy, height).
  const CARRY = {
    iPhone: [0.10, 0.05, 1.00],     // in hand
    Watch: [-0.12, 0.02, 1.02],     // on the other wrist
    AirPods: [0.08, -0.06, 0.95],   // case in a pocket
    AirTag: [-0.06, -0.08, 0.92],   // on keys
  };

  // Spots people walk to (room coords); random interior points are mixed in.
  const SPOTS = [[2.2, 2.9], [1.4, 2.9], [3.0, 1.3], [1.0, 1.0], [2.0, 2.0], [3.3, 2.2]];
  const DOOR_IN = [3.7, 1.9], DOOR_OUT = [5.6, 1.9];

  function createWorld({ seed = 20261207, t0, params = {} }) {
    const P = { ...DEFAULTS, ...params };
    const rng = makeRng(seed);
    const { W, D, H } = ROOM;

    // ---- leaves at the 8 corners ----
    const corners = [];
    for (const z of [0, H]) for (const y of [0, D]) for (const x of [0, W]) corners.push([x, y, z]);
    const usedIds = new Set();
    const leaves = corners.map(([x, y, z]) => {
      let tail;
      do { tail = rng.hex(3); } while (usedIds.has(tail));
      usedIds.add(tail);
      const ns = y === 0 ? 'S' : 'N';
      const ew = x === 0 ? 'W' : 'E';
      const waves = [];
      for (let k = 0; k < P.shadowWaves; k++) {
        const lambda = rng.uniform(P.shadowLambda[0], P.shadowLambda[1]);
        const th = rng.uniform(0, 2 * Math.PI), ph = rng.uniform(-P.shadowTilt, P.shadowTilt);
        const kk = 2 * Math.PI / lambda;
        waves.push({
          kx: kk * Math.cos(th) * Math.cos(ph), ky: kk * Math.sin(th) * Math.cos(ph), kz: kk * Math.sin(ph),
          phase: rng.uniform(0, 2 * Math.PI), amp: rng.uniform(P.shadowAmp[0], P.shadowAmp[1]),
        });
      }
      return {
        id: 'mockingbird-' + tail,
        bleMac: ['24', '6f', '28', rng.hex(1), rng.hex(1), rng.hex(1)].join(':'),
        location: `${z === 0 ? 'floor' : 'ceiling'} ${ns}${ew}`,
        pos: [x, y, z],
        rxBias: rng.gauss() * 1.5,
        n: P.n + rng.uniform(-0.15, 0.15),
        beaconP0: -59 + rng.gauss() * 1.2,
        waves,
        // telemetry for /api/system
        bootAgo: rng.uniform(2, 9) * 86400,
        sentBase: Math.floor(rng.uniform(4e5, 2.5e6)),
        dropBase: Math.floor(rng.uniform(0, 300)),
        sent: 0, dropped: 0,
        hbPhase: rng.uniform(0, 10),
        wifi: Math.round(rng.uniform(-66, -47)),
        heap: Math.floor(rng.uniform(118000, 152000)),
      };
    });

    function shadow(leaf, p) {
      let s = 0;
      for (const w of leaf.waves) s += w.amp * Math.sin(w.kx * p[0] + w.ky * p[1] + w.kz * p[2] + w.phase);
      return s;
    }

    function randomMac() {
      // Resolvable private address: top two bits of the first octet = 01
      const b0 = ((Math.floor(rng() * 64)) | 0x40).toString(16).padStart(2, '0');
      return [b0, rng.hex(1), rng.hex(1), rng.hex(1), rng.hex(1), rng.hex(1)].join(':');
    }

    // ---- people ----
    const people = [];
    function addPerson(style, devices, start) {
      const p = {
        idx: people.length, style,
        x: start[0], y: start[1], vx: 0, vy: 0,
        speed: rng.uniform(0.45, 0.8),
        queue: [], pauseUntil: 0, outside: false,
        devices: [],
      };
      people.push(p);
      for (const kind of devices) p.devices.push(addDevice(kind, { carrier: p }));
      return p;
    }

    // ---- devices ----
    const devices = [];
    function addDevice(kind, { carrier = null, pos = null, outside = false, label = null } = {}) {
      const T = DEVICE_TYPES[kind];
      const dev = {
        kind, label: label || kind, carrier, fixed: pos, outside,
        p0: T.p0 + P.p0Offset + rng.gauss() * P.p0Jitter,
        interval: T.interval * rng.uniform(0.9, 1.1),
        manufPrefix: T.manuf,
        mac: randomMac(),
        rotateEvery: T.rot ? (carrier ? rng.uniform(150, 300) : rng.uniform(480, 900)) : null,
        nextRotate: 0, nextAdv: 0,
        ou: new Float64Array(leaves.length),
        apple: !!(T.manuf && T.manuf.startsWith('4c00')),
      };
      dev.manuf = T.manuf ? T.manuf + rng.hex(10) : null;
      devices.push(dev);
      return dev;
    }

    addPerson('walker', ['iPhone', 'Watch', 'AirPods'], [1.0, 1.2]);
    addPerson('walker', ['iPhone', 'Watch'], [3.0, 3.0]);
    addPerson('sitter', ['iPhone', 'Watch', 'AirPods', 'AirTag'], [2.5, 3.0]);
    addPerson('walker', ['iPhone', 'AirTag'], [3.0, 1.0]);
    addPerson('visitor', ['iPhone', 'Watch', 'AirPods'], [2.0, 2.0]);

    addDevice('AppleTV', { pos: [2.0, 0.25, 0.55], label: 'Apple TV' });
    addDevice('HomePod', { pos: [3.7, 0.3, 0.95] });
    addDevice('HomePod', { pos: [0.3, 2.2, 1.6], label: 'HomePod mini' });
    addDevice('MacBook', { pos: [0.7, 3.4, 0.78] });
    addDevice('iPhone', { pos: [0.95, 3.55, 0.76], label: 'iPhone on charger' });
    addDevice('iPad', { pos: [3.1, 3.2, 0.45] });
    addDevice('AirTag', { pos: [3.6, 3.7, 0.2], label: 'AirTag in bag' });
    // neighbours, heard through the walls
    addDevice('iPhone', { pos: [-2.4, 1.4, 1.0], outside: true });
    addDevice('Watch', { pos: [-2.3, 1.6, 1.0], outside: true });
    addDevice('MacBook', { pos: [2.2, 6.2, 0.8], outside: true });
    addDevice('iPhone', { pos: [6.3, -1.2, 1.1], outside: true });
    // non-Apple
    addDevice('SmartTV', { pos: [2.0, 0.1, 1.1], label: 'TV' });
    addDevice('Sensor', { pos: [3.8, 3.8, 1.2], label: 'thermometer' });
    addDevice('Tracker', { pos: [1.6, 0.4, 0.8], label: 'tracker tag' });

    // ---- motion ----
    function pickTarget(p) {
      if (p.style === 'visitor' && !p.outside && rng() < 0.18) {
        p.queue.push({ pt: DOOR_IN, pause: 0 }, { pt: DOOR_OUT, pause: rng.uniform(15, 35), out: true },
                     { pt: DOOR_IN, pause: 0, in: true });
        return;
      }
      // Keep a little personal space: avoid points near other people (where
      // they are or where they are heading) and near the stationary devices.
      const taken = [];
      for (const o of people) {
        if (o === p) continue;
        taken.push([o.x, o.y]);
        if (o.queue.length) taken.push(o.queue[o.queue.length - 1].pt);
      }
      for (const d of devices) if (d.fixed) taken.push(d.fixed);
      let pt = null;
      for (let tries = 0; tries < 30 && !pt; tries++) {
        const c = rng() < 0.5
          ? rng.pick(SPOTS).map(v => v + rng.uniform(-0.25, 0.25))
          : [rng.uniform(0.5, W - 0.5), rng.uniform(0.5, D - 0.5)];
        if (taken.every((q, i) => Math.hypot(c[0] - q[0], c[1] - q[1]) > (q.length === 3 ? 0.8 : 1.1))) pt = c;
      }
      if (!pt) pt = [rng.uniform(0.5, W - 0.5), rng.uniform(0.5, D - 0.5)];
      const pause = p.style === 'sitter'
        ? (rng() < 0.7 ? rng.uniform(25, 70) : rng.uniform(3, 8))
        : (rng() < 0.3 ? rng.uniform(8, 20) : rng.uniform(2, 7));
      p.queue.push({ pt, pause });
    }

    function stepPeople(t, dt) {
      for (const p of people) {
        if (t < p.pauseUntil) {
          const k = Math.min(1, dt * 4);
          p.vx -= p.vx * k; p.vy -= p.vy * k;
        } else {
          if (!p.queue.length) pickTarget(p);
          const wp = p.queue[0];
          const dx = wp.pt[0] - p.x, dy = wp.pt[1] - p.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 0.12) {
            p.queue.shift();
            if (wp.out) p.outside = true;
            if (wp.in) p.outside = false;
            p.pauseUntil = t + wp.pause;
          } else {
            const sp = p.speed * Math.min(1, dist / 0.6 + 0.25);
            const k = Math.min(1, dt * 2.5);
            p.vx += (dx / dist * sp - p.vx) * k;
            p.vy += (dy / dist * sp - p.vy) * k;
          }
        }
        p.x += p.vx * dt;
        p.y += p.vy * dt;
      }
    }

    function devicePos(dev) {
      if (dev.fixed) return dev.fixed;
      const p = dev.carrier, o = CARRY[dev.kind] || [0, 0, 1.0];
      return [p.x + o[0], p.y + o[1], o[2]];
    }
    function isOutside(pos) {
      return pos[0] < 0 || pos[0] > W || pos[1] < 0 || pos[1] > D;
    }

    // ---- radio ----
    function receive(rssiMean) {
      let r = rssiMean + rng.gauss() * P.fastFade;
      if (rng() < P.dipProb) r -= rng.uniform(4, 12);  // occasional deep fade
      const pRx = 0.82 / (1 + Math.exp(-(r - P.sens) / 2));
      return rng() < pRx ? Math.round(r) : null;
    }

    function emitDevice(dev, ts, out) {
      const pos = devicePos(dev);
      const wall = isOutside(pos) ? P.wallLoss : 0;
      leaves.forEach((L, i) => {
        const d = Math.max(0.1, Math.hypot(pos[0] - L.pos[0], pos[1] - L.pos[1], pos[2] - L.pos[2]));
        const mean = dev.p0 + L.rxBias - 10 * L.n * Math.log10(d) + shadow(L, pos) + dev.ou[i] - wall;
        const r = receive(mean);
        if (r == null) { if (rng() < 0.002) L.dropped++; return; }
        L.sent++;
        out.push({ ts, leaf: L.id, mac: dev.mac, rssi: r, name: null, manuf: dev.manuf });
      });
    }

    function emitBeacon(src, ts, out) {
      leaves.forEach((L) => {
        if (L === src) return;
        const d = Math.hypot(src.pos[0] - L.pos[0], src.pos[1] - L.pos[1], src.pos[2] - L.pos[2]);
        const mean = src.beaconP0 + L.rxBias - 10 * L.n * Math.log10(d) + shadow(L, src.pos);
        const r = receive(mean);
        if (r == null) return;
        L.sent++;
        out.push({ ts, leaf: L.id, mac: src.bleMac, rssi: r, name: src.id, manuf: 'ffff4d4f434b' });
      });
    }

    let t = t0;
    for (const dev of devices) {
      dev.nextAdv = t + rng() * dev.interval;
      if (dev.rotateEvery) dev.nextRotate = t + rng() * dev.rotateEvery;
    }
    for (const L of leaves) L.nextAdv = t + rng();

    // Advance the world to time `tEnd`, pushing observation rows to `sink`.
    function advanceTo(tEnd, sink) {
      if (tEnd - t > 75) {
        t = tEnd - 75;
        for (const dev of devices) if (dev.nextAdv < t) dev.nextAdv = t + rng() * dev.interval;
        for (const L of leaves) if (L.nextAdv < t) L.nextAdv = t + rng();
      }
      while (t < tEnd - 1e-9) {
        const dt = Math.min(STEP_S, tEnd - t);
        stepPeople(t, dt);
        const t1 = t + dt;
        const batch = [];
        // slow body shadowing / orientation term: Ornstein-Uhlenbeck, tau 4 s
        const a = Math.exp(-dt / 4), s = P.ouSigma * Math.sqrt(1 - a * a);
        for (const dev of devices) {
          if (dev.carrier) for (let i = 0; i < dev.ou.length; i++) dev.ou[i] = a * dev.ou[i] + s * rng.gauss();
          if (dev.rotateEvery && dev.nextRotate <= t1) {
            dev.mac = randomMac();
            dev.nextRotate = t1 + dev.rotateEvery * rng.uniform(0.85, 1.15);
          }
          while (dev.nextAdv <= t1) {
            emitDevice(dev, dev.nextAdv, batch);
            dev.nextAdv += dev.interval * rng.uniform(0.85, 1.15);
          }
        }
        for (const L of leaves) {
          while (L.nextAdv <= t1) {
            emitBeacon(L, L.nextAdv, batch);
            L.nextAdv += rng.uniform(0.9, 1.1);
          }
        }
        batch.sort((p, q) => p.ts - q.ts);
        for (const o of batch) sink(o);
        t = t1;
      }
    }

    function groundTruth() {
      return devices.filter(d => d.apple).map(d => {
        const p = devicePos(d);
        return { mac: d.mac, kind: d.kind, label: d.label, x: p[0], y: p[1], z: p[2], inRoom: !isOutside(p),
                 person: d.carrier ? d.carrier.idx : null };
      });
    }

    return { ROOM, leaves, devices, people, advanceTo, groundTruth, rng, now: () => t };
  }

  MB.world = { createWorld, ROOM };
})(globalThis);
