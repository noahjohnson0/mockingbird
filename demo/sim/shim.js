// Glue between the unmodified dashboard page and the in-page backend:
// starts the simulated room, answers the page's fetch('/api/...') calls from
// the ported backend instead of the network, and adds the "simulated" badge,
// a ground-truth overlay toggle and a layout for narrow screens.
(function (root) {
  'use strict';
  const MB = root.MB;

  // ---- embed protocol ----
  // Parent page (portfolio card) posts {type:'demo-visibility', visible}; we
  // hold animation frames and API calls while hidden. We post
  // {type:'demo-ready'} once a frame with live data has been drawn.
  let paused = false;
  const heldFrames = [];
  const realRaf = root.requestAnimationFrame.bind(root);
  root.requestAnimationFrame = (cb) => {
    if (paused) { heldFrames.push(cb); return 0; }
    return realRaf(cb);
  };
  const heldCalls = new Map();   // method+path -> {args, waiters}
  function setPaused(p) {
    if (p === paused) return;
    paused = p;
    if (paused) return;
    for (const cb of heldFrames.splice(0)) realRaf(cb);
    const calls = [...heldCalls.values()];
    heldCalls.clear();
    for (const c of calls) {
      const res = answer(...c.args);
      for (const w of c.waiters) w(res);
    }
  }
  root.addEventListener('message', (ev) => {
    const d = ev.data;
    if (d && d.type === 'demo-visibility') setPaused(!d.visible);
  });

  // ---- the room and the backend (started on the first API call, which
  // the page makes after its first frame) ----
  let backend = null, world = null;
  function start() {
    // 70 s of history so the leaf-advert calibration has data, then 25 s of
    // 2 Hz /api/live polls so tracks and entities exist on the first poll.
    const realNow = Date.now() / 1000;
    let fakeNow = realNow - 25;
    const clock = () => (fakeNow != null ? fakeNow : Date.now() / 1000);
    const seed = (Math.floor(realNow / 600) * 2654435761) >>> 0;   // new layout every 10 min
    world = MB.world.createWorld({ seed, t0: realNow - 95 });
    backend = MB.backend.createBackend({ world, clock });
    backend.tick();
    for (let t = realNow - 25; t <= realNow; t += 0.5) { fakeNow = t; backend.handle('GET', '/api/live'); }
    fakeNow = null;
    root.__mockingbirdDemo.world = world;
    root.__mockingbirdDemo.backend = backend;
  }
  function answer(method, path, body) {
    if (!backend) start();
    const [status, out] = backend.handle(method, path, body);
    const text = typeof out === 'string' ? out : JSON.stringify(out);
    if (path === '/api/live' && status === 200) liveDelivered = true;
    if (path === '/api/room' && !snapped) { snapped = true; setTimeout(snapIso, 30); }
    return { status, text, type: typeof out === 'string' ? 'text/plain' : 'application/json' };
  }
  let liveDelivered = false, snapped = false;
  // Frame the whole room with the page's own "iso" quick-view button.
  function snapIso() {
    const b = document.querySelector('#view-controls [data-view="iso"]');
    if (b) b.click();
  }

  // ---- fetch shim: same URLs, same JSON, no network ----
  const realFetch = root.fetch ? root.fetch.bind(root) : null;
  root.fetch = async function (input, init = {}) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url.startsWith('/api/')) return realFetch(input, init);
    const method = (init.method || 'GET').toUpperCase();
    const path = url.split('?')[0];
    const args = [method, path, init.body || null];
    let res;
    if (paused) {
      const key = method === 'GET' ? 'GET ' + path : method + ' ' + path + ' ' + Math.random();
      let c = heldCalls.get(key);
      if (!c) { c = { args, waiters: [] }; heldCalls.set(key, c); }
      res = await new Promise(r => c.waiters.push(r));
    } else {
      await new Promise(r => setTimeout(r, 0));
      res = answer(...args);
    }
    return new Response(res.text, { status: res.status, headers: { 'Content-Type': res.type } });
  };

  // Open on the Live tab (the page only starts polling once a tab is set).
  // In a small frame start with 3D labels off (the page's own "Labels"
  // toggle), without persisting that choice for full-size visits.
  try {
    if (!localStorage.getItem('mockingbird.activeTab')) localStorage.setItem('mockingbird.activeTab', 'live');
    if (root.innerWidth <= 760 && localStorage.getItem('mockingbird.showAllLabels') == null) {
      localStorage.setItem('mockingbird.showAllLabels', 'false');
      document.addEventListener('DOMContentLoaded', () => {
        try { localStorage.removeItem('mockingbird.showAllLabels'); } catch (_) { /* ignore */ }
      });
    }
  } catch (_) { /* storage unavailable */ }

  // ---- ground-truth overlay (hooked into the page's three.js scene) ----
  let gtGroup = null, gtMeshes = [], THREE_ = null, gtOn = false;
  let firstFrameAt = null, readyAt = null;
  function attachScene(scene, THREE) {
    THREE_ = THREE;
    gtGroup = new THREE.Group();
    gtGroup.visible = false;
    scene.add(gtGroup);
    // three calls scene.onAfterRender at the end of every renderer.render().
    scene.onAfterRender = () => {
      if (firstFrameAt == null) { firstFrameAt = performance.now(); clearFailure(); }
      if (readyAt == null && liveDelivered) {
        readyAt = performance.now();
        root.__mockingbirdDemo.timing = { firstFrameMs: Math.round(firstFrameAt), readyMs: Math.round(readyAt) };
        if (root.parent && root.parent !== root) root.parent.postMessage({ type: 'demo-ready' }, '*');
        scene.onAfterRender = () => {};
      }
    };
  }

  // ---- fallback when the 3D view cannot start ----
  // No WebGL, a failed module/CDN load, a script error before the first frame,
  // or 20 s without one: stop the spinner and say so instead of spinning forever.
  let failNote = null;
  function fail(why) {
    if (firstFrameAt != null || failNote) return;
    const probe = document.createElement('canvas');
    if (!(probe.getContext('webgl2') || probe.getContext('webgl'))) why = 'webgl';
    root.__mockingbirdDemo.failed = why;
    const loader = document.getElementById('scene-loader');
    if (loader) loader.classList.add('hidden', 'gone');
    const scene = document.getElementById('scene');
    if (!scene) return;
    failNote = document.createElement('div');
    failNote.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;' +
      'color:#6b7280;font:12px ui-monospace,"SF Mono",monospace;text-align:center;padding:24px;z-index:5';
    failNote.textContent = why === 'webgl'
      ? '3D view unavailable: this browser has WebGL turned off.'
      : '3D view unavailable: the 3D engine did not load.';
    scene.appendChild(failNote);
  }
  function clearFailure() { if (failNote) { failNote.remove(); failNote = null; } }
  root.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.tagName === 'SCRIPT') fail('script');
    else if (e instanceof ErrorEvent) fail('error');
  }, true);
  setTimeout(() => fail('timeout'), 20000);
  function updateTruth() {
    if (!gtOn || !gtGroup || !backend) return;
    backend.tick();
    const gt = world.groundTruth();
    while (gtMeshes.length < gt.length) {
      const m = new THREE_.LineSegments(
        new THREE_.EdgesGeometry(new THREE_.OctahedronGeometry(0.06, 0)),
        new THREE_.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 }));
      gtGroup.add(m);
      gtMeshes.push(m);
    }
    gt.forEach((g, i) => gtMeshes[i].position.set(g.x, g.z, g.y));   // room -> three axes
    requestAnimationFrame(updateTruth);
  }

  root.__mockingbirdDemo = { attachScene, setPaused };

  // ---- badge, panel toggle, narrow-screen layout ----
  const css = `
    #mb-demo-badge {
      position: absolute; left: 50%; bottom: 12px; transform: translateX(-50%);
      z-index: 2147483000; display: flex; align-items: center; gap: 4px 8px; flex-wrap: wrap; white-space: nowrap;
      justify-content: center; max-width: calc(100% - 120px);
      background: rgba(20,22,26,0.92); border: 1px solid #f59e0b; border-radius: 4px;
      padding: 3px 9px; color: #fbbf24; font: 10px ui-monospace, "SF Mono", monospace;
    }
    #mb-demo-badge label { display: flex; align-items: center; gap: 5px; color: #cdd1d7; cursor: pointer; }
    #mb-demo-badge input { margin: 0; accent-color: #f59e0b; }
    #mb-panel-toggle {
      display: none; position: fixed; right: 12px; bottom: 12px; z-index: 2147483001; margin: 0;
      background: rgba(20,22,26,0.92); border: 1px solid #2a2e36; color: #cdd1d7;
      font: 11px ui-monospace, "SF Mono", monospace; padding: 5px 10px;
    }
    @media (max-width: 760px) and (min-height: 560px) {
      html body { flex-direction: column; height: 100dvh; }
      html #scene { flex: 0 0 56%; min-height: 0; }
      html #side { width: auto; flex: 1 1 auto; min-height: 0; border-left: 0; border-top: 1px solid #1f2227; }
    }
    @media (max-width: 760px) and (max-height: 559.98px) {
      html #side {
        position: fixed; top: 0; right: 0; bottom: 0; width: min(360px, 86vw); z-index: 2147482999;
        transform: translateX(100%); transition: transform 180ms ease-out;
        box-shadow: -8px 0 24px rgba(0,0,0,0.5);
      }
      html body.mb-panel-open #side { transform: none; }
      #mb-panel-toggle { display: block; }
    }`;
  // Added now, while <head> is still parsing, so the page's first fit()
  // already sees the narrow-screen layout. The `html` prefix outranks the
  // page's own rules, which come later in <head>.
  const style = document.createElement('style');
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);
  document.addEventListener('DOMContentLoaded', () => {
    document.title = 'mockingbird · simulated room';
    const probe = document.createElement('canvas');
    if (!(probe.getContext('webgl2') || probe.getContext('webgl'))) fail('webgl');

    const badge = document.createElement('div');
    badge.id = 'mb-demo-badge';
    badge.innerHTML = '<span>Simulated room: no real devices</span>' +
      '<label title="White wireframes mark where each simulated device really is">' +
      '<input type="checkbox" id="mb-gt"> ground truth</label>';
    document.getElementById('scene').appendChild(badge);
    badge.querySelector('#mb-gt').addEventListener('change', (ev) => {
      gtOn = ev.target.checked;
      if (gtGroup) gtGroup.visible = gtOn;
      if (gtOn) requestAnimationFrame(updateTruth);
    });

    const btn = document.createElement('button');
    btn.id = 'mb-panel-toggle';
    btn.type = 'button';
    btn.textContent = 'panel';
    btn.addEventListener('click', () => {
      const open = document.body.classList.toggle('mb-panel-open');
      btn.textContent = open ? 'close panel' : 'panel';
    });
    document.body.appendChild(btn);
  });
})(globalThis);
