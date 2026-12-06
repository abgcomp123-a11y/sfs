(() => {
  'use strict';

  const oldCanvas2D = document.getElementById('gameCanvas');
  if (oldCanvas2D) {
    oldCanvas2D.style.display = 'none';
    oldCanvas2D.style.pointerEvents = 'none';
  }
  const mapLabelsLayer = document.getElementById('mapLabelsLayer');
  const $ = id => document.getElementById(id);

  const BODIES = window.SOLAR_SYSTEM;
  const BODY_MAP = Object.fromEntries(BODIES.map(b => [b.id, b]));
  if (BODY_MAP.mars) BODY_MAP.mars.soi = 55e6;
  const PARTS = window.PARTS_CATALOG;

  const GRID = 20;
  const PX_PER_M = 10;
  const M_PER_GRID = GRID / PX_PER_M; // 2.0 meters per grid unit
  const G0 = 9.81;
  const WARP_LEVELS = [1, 5, 25, 100, 1000, 10000, 100000, 1000000, 10000000, 100000000];
  const normAng = a => { a = a % (Math.PI * 2); return Math.atan2(Math.sin(a), Math.cos(a)); };

  const state = {
    mode: 'BUILD',
    simTime: 0,
    symmetryMode: 'OFF', // 'OFF' | '2x' | '4x'
    deleteMode: false,
    selectedPartType: null,
    dragPart: null,
    vabParts: [],
    nextUid: 1,
    numStages: 4,
    ship: null,
    debris: [],
    particles: [],
    currentStage: 1,
    throttle: 0,
    enginesMaster: false,
    lastAudioThrust: 0,
    warpIdx: 0,
    warpTargetTime: null,
    mapMode: false,
    mapCam: { yaw: 0, pitch: 0.55, zoom: 0.00018, focusId: 'ship', panX: 0, panY: 0 },
    mapDrag: null,
    targetId: 'moon',
    warpToWindow: false,
    windowOpen: false,
    hoveredPartUid: null,
    draggedStagePartUid: null,
    keys: {},
    snapshots: [],
    launchSnapshot: null,
    snapTimer: 0,
    toastTimer: 0,
    vabDirty: true,
    shipDirty: true
  };

  // ==================== WEB AUDIO ====================
  const audio = {
    ctx: null, noiseNode: null, gainNode: null, filterNode: null,
    init() {
      if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      this.ctx = new AC();
      const buf = this.ctx.createBuffer(1, this.ctx.sampleRate * 2, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      let last = 0;
      for (let i = 0; i < data.length; i++) {
        const w = Math.random() * 2 - 1;
        data[i] = (last + 0.04 * w) / 1.04;
        last = data[i];
      }
      this.noiseNode = this.ctx.createBufferSource();
      this.noiseNode.buffer = buf;
      this.noiseNode.loop = true;
      this.filterNode = this.ctx.createBiquadFilter();
      this.filterNode.type = 'lowpass';
      this.filterNode.frequency.value = 180;
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = 0;
      this.noiseNode.connect(this.filterNode).connect(this.gainNode).connect(this.ctx.destination);
      this.noiseNode.start();
    },
    setThrust(ratio) {
      if (!this.ctx) return;
      const t = this.ctx.currentTime;
      this.gainNode.gain.setTargetAtTime(Math.min(0.26, ratio * 0.24), t, 0.06);
      this.filterNode.frequency.setTargetAtTime(120 + ratio * 500, t, 0.06);
    },
    blip(freq = 420, dur = 0.07, type = 'triangle', vol = 0.12) {
      if (!this.ctx) return;
      const o = this.ctx.createOscillator(), g = this.ctx.createGain();
      o.type = type; o.frequency.value = freq;
      g.gain.setValueAtTime(vol, this.ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + dur);
      o.connect(g).connect(this.ctx.destination);
      o.start(); o.stop(this.ctx.currentTime + dur);
    },
    boom(dur = 0.4, vol = 0.22) {
      if (!this.ctx) return;
      const buf = this.ctx.createBuffer(1, this.ctx.sampleRate * dur, this.ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / d.length);
      const s = this.ctx.createBufferSource(), g = this.ctx.createGain();
      const f = this.ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 420;
      g.gain.value = vol;
      s.buffer = buf; s.connect(f).connect(g).connect(this.ctx.destination);
      s.start();
    }
  };

  function toast(msg) {
    const el = $('toastMsg');
    el.textContent = msg;
    el.classList.add('show');
    state.toastTimer = 2.4;
  }

  // ==================== ORBITAL MECHANICS ====================
  function getBodyRelState(body, t) {
    if (!body.parent) return { x: 0, y: 0, vx: 0, vy: 0 };
    const p = BODY_MAP[body.parent];
    const r = body.orbitRadius;
    const w = Math.sqrt(p.mu / (r * r * r));
    const ang = body.startAngle + w * t;
    const v = w * r;
    return { x: Math.cos(ang) * r, y: Math.sin(ang) * r, vx: -Math.sin(ang) * v, vy: Math.cos(ang) * v };
  }

  function getBodyWorldState(body, t) {
    let x = 0, y = 0, vx = 0, vy = 0, cur = body;
    while (cur) {
      const s = getBodyRelState(cur, t);
      x += s.x; y += s.y; vx += s.vx; vy += s.vy;
      cur = cur.parent ? BODY_MAP[cur.parent] : null;
    }
    return { x, y, vx, vy };
  }

  function getTerrainHeight(body, ang) {
    if (!body.hasSurface) return 0;
    if (body.id === 'earth') {
      const d = Math.abs(Math.atan2(Math.sin(ang - Math.PI / 2), Math.cos(ang - Math.PI / 2)));
      if (d < 0.04) return 0;
    }
    return Math.max(0, Math.sin(ang * 47) * 55 + Math.cos(ang * 113) * 35 + Math.sin(ang * 211) * 18);
  }

  function computeOrbitElements(rx, ry, rvx, rvy, mu) {
    const r = Math.hypot(rx, ry);
    if (r < 1) return { r: 1, h: 0, e: 1, a: 1, pe: 0, ap: 0, argP: 0, p: 0 };
    const v2 = rvx * rvx + rvy * rvy;
    const h = rx * rvy - ry * rvx;
    const rdotv = rx * rvx + ry * rvy;
    const ex = (v2 / mu - 1 / r) * rx - (rdotv / mu) * rvx;
    const ey = (v2 / mu - 1 / r) * ry - (rdotv / mu) * rvy;
    const e = Math.hypot(ex, ey);
    const energy = v2 / 2 - mu / r;
    const a = Math.abs(energy) > 1e-12 ? -mu / (2 * energy) : Infinity;
    const p = (h * h) / mu;
    const pe = p / (1 + e);
    const ap = e < 1 ? a * (1 + e) : Infinity;
    const argP = e > 1e-6 ? Math.atan2(ey, ex) : Math.atan2(ry, rx);
    return { r, h, e, a, pe, ap, argP, p };
  }

  // ==================== UI & VAB ====================
  function toggleDeleteMode() {
    state.deleteMode = !state.deleteMode;
    $('btnDeleteMode').classList.toggle('active', state.deleteMode);
    $('btnDeleteMode').textContent = state.deleteMode ? 'Delete Mode: ON (X)' : 'Delete Part (X)';
    if (state.deleteMode && state.selectedPartType) clearSelectedPalettePart();
  }

  function clearSelectedPalettePart() {
    state.selectedPartType = null;
    document.querySelectorAll('.part-btn').forEach(b => b.classList.remove('active'));
  }

  function initUI() {
    const pal = $('partPalette');
    const cats = {};
    Object.values(PARTS).forEach(p => { (cats[p.cat] = cats[p.cat] || []).push(p); });
    Object.entries(cats).forEach(([cat, list]) => {
      const wrap = document.createElement('div');
      wrap.innerHTML = `<div class="cat-title">${cat}</div><div class="part-grid"></div>`;
      const grid = wrap.querySelector('.part-grid');
      list.forEach(p => {
        const btn = document.createElement('button');
        btn.className = 'part-btn' + (p.id === state.selectedPartType ? ' active' : '');
        btn.dataset.pid = p.id;
        btn.innerHTML = `<span class="pname">${p.name}</span><span class="pmeta">${p.desc}</span>`;
        btn.onclick = () => {
          audio.init(); audio.blip(520, 0.05);
          if (state.selectedPartType === p.id) {
            clearSelectedPalettePart();
          } else {
            state.selectedPartType = p.id;
            if (state.deleteMode) toggleDeleteMode();
            document.querySelectorAll('.part-btn').forEach(b => b.classList.toggle('active', b.dataset.pid === p.id));
          }
        };
        grid.appendChild(btn);
      });
      pal.appendChild(wrap);
    });

    const sel = $('twTarget');
    BODIES.filter(b => b.id !== 'sun').forEach(b => {
      const opt = document.createElement('option');
      opt.value = b.id; opt.textContent = b.name;
      sel.appendChild(opt);
    });
    sel.value = state.targetId;
    sel.onchange = () => { state.targetId = sel.value; };

    $('btnSymmetry').onclick = () => {
      const order = ['OFF', '2x', '4x'];
      state.symmetryMode = order[(order.indexOf(state.symmetryMode) + 1) % order.length];
      $('btnSymmetry').textContent = `Symmetry: ${state.symmetryMode}`;
      $('btnSymmetry').classList.toggle('active', state.symmetryMode !== 'OFF');
    };
    $('btnClearCraft').onclick = () => {
      state.vabParts = [];
      state.vabDirty = true;
      updateCraftStats(); renderStages();
    };
    $('btnDeleteMode').onclick = toggleDeleteMode;
    $('btnPresetMoon').onclick = loadMoonPreset;
    $('btnPresetMars').onclick = loadMarsPreset;
    $('btnPresetShuttle').onclick = loadShuttlePreset;
    $('btnAddStage').onclick = () => { state.numStages++; renderStages(); };
    if ($('btnSubStage')) {
      $('btnSubStage').onclick = () => {
        if (state.numStages <= 1) return;
        state.numStages--;
        const activeList = state.mode === 'BUILD' ? state.vabParts : (state.ship ? state.ship.parts : []);
        activeList.forEach(p => { if (p.stage > state.numStages) p.stage = state.numStages; });
        renderStages();
        if (state.mode === 'BUILD') updateCraftStats();
      };
    }
    if ($('btnToggleStages') && $('stagingPanel')) {
      const stgPanel = $('stagingPanel');
      const syncStgBtn = () => {
        $('btnToggleStages').textContent = stgPanel.classList.contains('collapsed') ? 'Stages ▸' : 'Stages ▾';
      };
      if (window.innerWidth <= 768) stgPanel.classList.add('collapsed');
      syncStgBtn();
      $('btnToggleStages').onclick = () => {
        stgPanel.classList.toggle('collapsed');
        syncStgBtn();
      };
    }
    $('btnLaunch').onclick = launchRocket;
    $('btnLaunchRunway').onclick = launchToRunway;
    $('btnLaunchOrbit').onclick = launchToOrbit;
    $('btnCheatOrbit').onclick = () => teleportShipToOrbit();
    $('btnBuildMode').onclick = enterBuildMode;
    $('btnRevert30').onclick = () => revertSnapshots(30);
    $('btnRevert3m').onclick = () => revertSnapshots(180);
    $('btnRevertLaunch').onclick = revertToLaunch;
    $('btnOrbitMap').onclick = toggleMapMode;
    $('btnWarpDown').onclick = () => {
      state.warpTargetTime = null; state.warpToWindow = false;
      $('btnWarpWindow').textContent = 'Warp to Window'; setWarp(state.warpIdx - 1);
    };
    $('btnWarpUp').onclick = () => {
      state.warpTargetTime = null; state.warpToWindow = false;
      $('btnWarpWindow').textContent = 'Warp to Window'; setWarp(state.warpIdx + 1);
    };
    $('btnWarpWindow').onclick = () => {
      state.warpTargetTime = null;
      state.warpToWindow = !state.warpToWindow;
      if (!state.warpToWindow) setWarp(0);
      $('btnWarpWindow').textContent = state.warpToWindow ? 'Cancel Warp' : 'Warp to Window';
    };
    $('btnEngineToggle').onclick = () => toggleEngines();
    $('stageLaunchBtn').onclick = () => activateNextStage();

    const track = $('throttleTrack');
    let draggingThr = false;
    const setThrFromEvent = e => {
      if (WARP_LEVELS[state.warpIdx] > 5) { toast('Throttle locked above 5× warp'); return; }
      const rect = track.getBoundingClientRect();
      const touch = e.touches && e.touches.length ? e.touches[0] : (e.changedTouches && e.changedTouches.length ? e.changedTouches[0] : null);
      const clientY = touch ? touch.clientY : e.clientY;
      const y = clientY - rect.top;
      state.throttle = Math.max(0, Math.min(1, 1 - y / rect.height));
      if (state.throttle > 0.01) state.enginesMaster = true;
      syncThrottleUI();
    };
    track.onmousedown = e => { audio.init(); draggingThr = true; setThrFromEvent(e); };
    window.addEventListener('mousemove', e => { if (draggingThr) setThrFromEvent(e); });
    window.addEventListener('mouseup', () => { draggingThr = false; });
    track.addEventListener('touchstart', e => {
      e.preventDefault(); e.stopPropagation();
      audio.init(); draggingThr = true; setThrFromEvent(e);
    }, { passive: false });
    window.addEventListener('touchmove', e => {
      if (!draggingThr) return;
      e.preventDefault();
      setThrFromEvent(e);
    }, { passive: false });
    window.addEventListener('touchend', () => { draggingThr = false; });
    window.addEventListener('touchcancel', () => { draggingThr = false; });

    const bindTouchKeyHold = (id, keyCode) => {
      const btn = $(id);
      if (!btn) return;
      const press = e => {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        audio.init();
        state.keys[keyCode] = true;
        btn.classList.add('active');
      };
      const release = e => {
        if (e) { e.preventDefault(); e.stopPropagation(); }
        state.keys[keyCode] = false;
        btn.classList.remove('active');
      };
      btn.addEventListener('touchstart', press, { passive: false });
      btn.addEventListener('touchend', release, { passive: false });
      btn.addEventListener('touchcancel', release, { passive: false });
      btn.addEventListener('mousedown', press);
      btn.addEventListener('mouseup', release);
      btn.addEventListener('mouseleave', release);
    };
    bindTouchKeyHold('btnSteerLeft', 'ArrowLeft');
    bindTouchKeyHold('btnSteerRight', 'ArrowRight');

    const bindOrbitBtn = (id, dTheta, dPhi) => {
      const btn = $(id);
      if (!btn) return;
      let holdDelay = null, holdTimer = null;
      const stopHold = () => {
        if (holdDelay) { clearTimeout(holdDelay); holdDelay = null; }
        if (holdTimer) { clearInterval(holdTimer); holdTimer = null; }
      };
      btn.addEventListener('pointerdown', e => {
        e.preventDefault();
        e.stopPropagation();
        orbitCameraBy(dTheta, dPhi);
        stopHold();
        holdDelay = setTimeout(() => {
          holdTimer = setInterval(() => orbitCameraBy(dTheta * 0.4, dPhi * 0.4), 60);
        }, 200);
      });
      btn.addEventListener('pointerup', stopHold);
      btn.addEventListener('pointerleave', stopHold);
      btn.addEventListener('pointercancel', stopHold);
      window.addEventListener('blur', stopHold);
    };
    bindOrbitBtn('btnCamLeft', -0.25, 0);
    bindOrbitBtn('btnCamRight', 0.25, 0);
    bindOrbitBtn('btnCamUp', 0, -0.2);
    bindOrbitBtn('btnCamDown', 0, 0.2);

    loadMoonPreset();
  }

  function addVabPart(typeId, gx, gy, stage = 1, flipped = false, gz = 0, rotY = 0) {
    const part = { uid: state.nextUid++, typeId, gx, gy, gz, rotY, stage, flipped };
    state.vabParts.push(part);
    state.vabDirty = true;
    return part;
  }

  function loadMoonPreset() {
    state.vabParts = [];
    state.numStages = 4;
    addVabPart('parachute', 0, -9, 4);
    addVabPart('capsule_1', 0, -7.5, 4);
    addVabPart('heat_shield', 0, -6, 4);
    addVabPart('sep_vert', 0, -5, 4);
    addVabPart('tank_sm', 0, -3.5, 3);
    addVabPart('landing_leg', -1.5, -3.5, 3, false);
    addVabPart('landing_leg', 1.5, -3.5, 3, true);
    addVabPart('eng_terrier', 0, -2, 3);
    addVabPart('sep_vert', 0, -1, 3);
    addVabPart('tank_md', 0, 1.5, 2);
    addVabPart('eng_valiant', 0, 4.5, 2);
    addVabPart('sep_vert', 0, 6, 2);
    addVabPart('tank_lg', 0, 9.5, 1);
    addVabPart('eng_titan', 0, 13.5, 1);
    addVabPart('sep_rad', -2, 8.5, 2, false);
    addVabPart('sep_rad', 2, 8.5, 2, true);
    addVabPart('tank_md', -3.5, 9, 1);
    addVabPart('tank_md', 3.5, 9, 1);
    addVabPart('eng_hawk', -3.5, 12, 1);
    addVabPart('eng_hawk', 3.5, 12, 1);
    state.vabDirty = true;
    updateCraftStats(); renderStages();
  }

  function loadMarsPreset() {
    state.vabParts = [];
    state.numStages = 4;
    addVabPart('probe', 0, -5.5, 4);
    addVabPart('solar_panel', -1.5, -5.5, 4, false);
    addVabPart('solar_panel', 1.5, -5.5, 4, true);
    addVabPart('parachute', 0, -6.5, 4);
    addVabPart('tank_sm', 0, -4, 3);
    addVabPart('wheel_lg', -2, -4, 3, false);
    addVabPart('wheel_lg', 2, -4, 3, true);
    addVabPart('eng_kolibri', -1.5, -2.5, 3);
    addVabPart('eng_kolibri', 1.5, -2.5, 3);
    addVabPart('heat_shield', 0, -2.5, 3);
    addVabPart('sep_vert', 0, -1.5, 3);
    addVabPart('tank_md', 0, 1, 2);
    addVabPart('eng_valiant', 0, 4, 2);
    addVabPart('sep_vert', 0, 5.5, 2);
    addVabPart('tank_lg', 0, 9, 1);
    addVabPart('eng_titan', 0, 13, 1);
    addVabPart('sep_rad_3d', -2, 8, 2, false);
    addVabPart('sep_rad_3d', 2, 8, 2, true);
    addVabPart('tank_md', -3.5, 8.5, 1);
    addVabPart('tank_md', 3.5, 8.5, 1);
    addVabPart('eng_hawk', -3.5, 11.5, 1);
    addVabPart('eng_hawk', 3.5, 11.5, 1);
    state.vabDirty = true;
    updateCraftStats(); renderStages();
  }

  function loadShuttlePreset() {
    state.vabParts = [];
    state.numStages = 4;
    addVabPart('parachute', 0, -9, 4);
    addVabPart('cockpit_shuttle', 0, -7, 4);
    addVabPart('tank_md', 0, -3.5, 3);
    addVabPart('wing_delta', -2, -3.5, 3, false);
    addVabPart('wing_delta', 2, -3.5, 3, true);
    addVabPart('tank_sm', 0, -0.5, 3);
    addVabPart('wing_fin', -1.5, -0.5, 3, false);
    addVabPart('wing_fin', 1.5, -0.5, 3, true);
    addVabPart('gear_nose', 0, -6.5, 4, false, -0.55, 0);
    addVabPart('gear_main', -2, 0.5, 3, false, -0.4, 0);
    addVabPart('gear_main', 2, 0.5, 3, true, -0.4, 0);
    addVabPart('eng_valiant', 0, 1.5, 3);
    addVabPart('sep_vert', 0, 3.0, 3);
    addVabPart('tank_lg', 0, 6.5, 2);
    addVabPart('eng_titan', 0, 10.5, 1);
    addVabPart('sep_rad_3d', -2, 6.5, 2, false);
    addVabPart('sep_rad_3d', 2, 6.5, 2, true);
    addVabPart('tank_md', -3.5, 7, 1);
    addVabPart('tank_md', 3.5, 7, 1);
    addVabPart('eng_hawk', -3.5, 10, 1);
    addVabPart('eng_hawk', 3.5, 10, 1);
    state.vabDirty = true;
    updateCraftStats(); renderStages();
  }

  function updateCraftStats() {
    let mass = 0, thrust = 0;
    state.vabParts.forEach(vp => {
      const def = PARTS[vp.typeId];
      mass += def.mass + (def.fuel || 0);
      if (def.thrust && vp.stage === 1) thrust += def.thrust;
    });
    if (thrust === 0) {
      state.vabParts.forEach(vp => { if (PARTS[vp.typeId].thrust) thrust += PARTS[vp.typeId].thrust; });
    }
    const twr = mass > 0 ? thrust / (mass * G0) : 0;
    $('statMass').textContent = `Mass: ${mass.toFixed(1)} t`;
    $('statTwr').textContent = `TWR: ${twr.toFixed(2)}`;
    $('statParts').textContent = `Parts: ${state.vabParts.length}`;
  }

  function renderStages() {
    const list = $('stageList');
    list.innerHTML = '';
    const activeList = state.mode === 'BUILD' ? state.vabParts : (state.ship ? state.ship.parts : []);
    for (let s = 1; s <= state.numStages; s++) {
      const card = document.createElement('div');
      card.className = 'stage-card' + (state.mode === 'FLIGHT' && s === state.currentStage ? ' active-stage' : '');
      card.ondragover = e => { e.preventDefault(); card.style.outline = '1px solid #38bdf8'; };
      card.ondragleave = () => { card.style.outline = ''; };
      card.ondrop = e => {
        e.preventDefault();
        card.style.outline = '';
        const uid = Number(e.dataTransfer.getData('text/plain') || state.draggedStagePartUid);
        const targetPart = activeList.find(item => item.uid === uid);
        if (targetPart) {
          targetPart.stage = s;
          state.draggedStagePartUid = null;
          state.hoveredPartUid = null;
          renderStages();
          if (state.mode === 'BUILD') updateCraftStats();
        }
      };

      const items = activeList.filter(p => (PARTS[p.typeId].stageable) && p.stage === s);
      card.innerHTML = `<div class="stage-hdr"><span>Stage ${s}</span><span>${items.length}</span></div><div class="stage-items"></div>`;
      const box = card.querySelector('.stage-items');
      items.forEach(p => {
        const def = PARTS[p.typeId];
        const chip = document.createElement('span');
        chip.className = 'stage-chip';
        chip.draggable = true;
        chip.style.cursor = 'grab';
        let labelText = def.name;
        if (p.typeId === 'sep_rad' || p.typeId === 'sep_rad_3d') {
          const tag = p.typeId === 'sep_rad_3d' ? '3D Rad' : 'Rad Sep';
          const dirLbl = Math.abs(p.gz || 0) > Math.abs(p.gx) ? ((p.gz || 0) > 0 ? 'F' : 'B') : (p.gx < 0 ? 'L' : 'R');
          labelText = `${tag} (${dirLbl})`;
        } else if (p.typeId === 'sep_vert') labelText = 'Vert Sep';
        else if (def.thrust) labelText = def.name.replace(' Engine', '');

        const lblSpan = document.createElement('span');
        lblSpan.textContent = labelText;
        chip.appendChild(lblSpan);

        const moveStage = (delta, e) => {
          e.stopPropagation();
          e.preventDefault();
          const next = Math.max(1, Math.min(state.numStages, p.stage + delta));
          if (next === p.stage) return;
          state.hoveredPartUid = null;
          p.stage = next;
          renderStages();
          if (state.mode === 'BUILD') updateCraftStats();
        };
        const btnUp = document.createElement('button');
        btnUp.type = 'button';
        btnUp.className = 'stage-move-btn';
        btnUp.textContent = '▲';
        btnUp.title = 'Move to previous stage';
        btnUp.onclick = e => moveStage(-1, e);

        const btnDown = document.createElement('button');
        btnDown.type = 'button';
        btnDown.className = 'stage-move-btn';
        btnDown.textContent = '▼';
        btnDown.title = 'Move to next stage';
        btnDown.onclick = e => moveStage(1, e);

        chip.appendChild(btnUp);
        chip.appendChild(btnDown);

        chip.title = 'Drag onto a stage, tap ▲/▼, or click to cycle';
        chip.ondragstart = e => {
          state.draggedStagePartUid = p.uid;
          e.dataTransfer.setData('text/plain', String(p.uid));
        };
        chip.ondragend = () => { state.draggedStagePartUid = null; };
        chip.onmouseenter = () => { state.hoveredPartUid = p.uid; };
        chip.onmouseleave = () => { if (state.hoveredPartUid === p.uid) state.hoveredPartUid = null; };
        chip.onclick = () => {
          state.hoveredPartUid = null;
          p.stage = (p.stage % state.numStages) + 1;
          renderStages();
          if (state.mode === 'BUILD') updateCraftStats();
        };
        box.appendChild(chip);
      });
      list.appendChild(card);
    }
  }

  function createVesselFromParts(parts, soiId, rx, ry, rvx, rvy, angle, angVel) {
    return {
      soiId, rx, ry, rz: 0, rvx, rvy, rvz: 0, angle, angVel, rollAngle: 0,
      rotX3d: 0, rotY3d: 0, pitchVel3d: 0, yawVel3d: 0,
      parts: parts.map(p => {
        const def = PARTS[p.typeId];
        return {
          ...p,
          gz: p.gz || 0,
          rotY: p.rotY || 0,
          fuel: p.fuel !== undefined ? p.fuel : (def.fuel || 0),
          elec: p.elec !== undefined ? p.elec : (def.elecCap || 0),
          temp: p.temp || 300,
          engineOn: !!p.engineOn,
          thrusting: false,
          legExt: p.legExt || 0,
          legsOpen: !!p.legsOpen,
          solarExt: p.solarExt || 0,
          solarOpen: !!p.solarOpen,
          chuteState: p.chuteState || 0,
          gimbal: 0,
          elevon: 0,
          wheelComp: 0,
          wheelSpin: 0,
          separated: false
        };
      }),
      landed: false,
      heatFlux: 0,
      aeroSteer: 0
    };
  }

  function forEachPartContactSample(v, cx, cy, cb) {
    const cosA = Math.cos(v.angle - Math.PI / 2);
    const sinA = Math.sin(v.angle - Math.PI / 2);
    const cosR = Math.cos(v.rollAngle || 0);
    const sinR = Math.sin(v.rollAngle || 0);

    for (let i = 0; i < v.parts.length; i++) {
      const p = v.parts[i];
      const def = PARTS[p.typeId];
      const W = def.w * M_PER_GRID;
      const H = def.h * M_PER_GRID;
      const hw = W * 0.45;
      const hh = H * 0.5;
      const hz = def.wing ? 0.25 : (p.typeId === 'cockpit_shuttle' ? W * 0.42 : W * 0.48);

      const px0 = p.gx * M_PER_GRID - cx;
      const py0 = -(p.gy * M_PER_GRID - cy);
      const pz0 = (p.gz || 0) * M_PER_GRID;
      const rotY = p.rotY || 0;
      const cPY = rotY ? Math.cos(rotY) : 1;
      const sPY = rotY ? Math.sin(rotY) : 0;

      const emit = (dx, dy, dz, isWheel, isAeroGear) => {
        const dxr = rotY ? dx * cPY + dz * sPY : dx;
        const dzr = rotY ? -dx * sPY + dz * cPY : dz;
        const lx = px0 + dxr;
        const ly = py0 + dy;
        const lz = pz0 + dzr;
        const rx1 = lx * cosR + lz * sinR;
        const wx = v.rx + rx1 * cosA - ly * sinA;
        const wy = v.ry + rx1 * sinA + ly * cosA;
        cb(p, def, wx, wy, isWheel, isAeroGear);
      };

      const gearDeployed = !!(def.aeroGear && p.legExt > 0.35);

      if (def.aeroGear) {
        emit(-hw * 0.55, -hh * 0.65, 0, false, false);
        emit(hw * 0.55, -hh * 0.65, 0, false, false);
        emit(0, hh * 0.65, -hz * 0.55, false, false);
        emit(0, -hh * 0.65, hz * 0.55, false, false);
      } else if (def.wheel) {
        const tireDrop = -H * 0.18 - W * 0.42;
        emit(-hw, hh, 0, false, false);
        emit(hw, hh, 0, false, false);
        emit(0, hh, -hz * 0.7, false, false);
        emit(0, hh, hz * 0.7, false, false);
        emit(-W * 0.24, tireDrop, 0, true, false);
        emit(W * 0.24, tireDrop, 0, true, false);
        if (Math.abs(sinR) > 0.55) {
          emit(0, -H * 0.18, -W * 0.42, true, false);
          emit(0, -H * 0.18, W * 0.42, true, false);
        }
      } else {
        emit(-hw, -hh, 0, false, false);
        emit(hw, -hh, 0, false, false);
        emit(-hw, hh, 0, false, false);
        emit(hw, hh, 0, false, false);
        if (Math.abs(sinR) > 0.15) {
          emit(0, -hh * 0.88, -hz, false, false);
          emit(0, hh * 0.88, -hz, false, false);
          emit(0, -hh * 0.88, hz, false, false);
          emit(0, hh * 0.88, hz, false, false);
        }
      }

      if (def.leg && !def.aeroGear && p.legExt > 0.1) {
        const legReach = p.legExt * 1.4;
        const sideOut = hw + p.legExt * 1.05;
        emit(-sideOut, -hh - legReach, 0, false, false);
        emit(sideOut, -hh - legReach, 0, false, false);
        if (Math.abs(sinR) > 0.45) {
          emit(0, -hh - legReach, -(hz + p.legExt * 1.05), false, false);
          emit(0, -hh - legReach, (hz + p.legExt * 1.05), false, false);
        }
      }

      if (gearDeployed) {
        const isNose = p.typeId === 'gear_nose';
        const podD = isNose ? W * 0.95 : W * 0.65;
        const strutLen = isNose ? 3.1 : 3.0;
        const tireR = isNose ? 0.52 : 0.74;
        const ext = p.legExt;
        const dzTire = -podD * 0.15 - (strutLen + tireR) * ext;
        const dyTire = isNose ? H * 0.12 : H * 0.06;
        emit(-0.35, dyTire, dzTire, true, true);
        emit(0.35, dyTire, dzTire, true, true);
        if (Math.abs(sinR) < 0.35) {
          const dir2d = px0 < 0 ? -1 : 1;
          emit(dir2d * (hw + strutLen * 0.65 * ext), dyTire, 0, true, true);
          emit(0, -hh - strutLen * 0.65 * ext, 0, true, true);
        }
      }
    }
  }

  function settleVesselOnSurface(v, body, surfAng) {
    const { cx, cy } = getVesselMassAndCoM(v);
    const ux = Math.cos(surfAng), uy = Math.sin(surfAng);
    const baseSurfR = body.radius + getTerrainHeight(body, surfAng);
    v.rx = ux * baseSurfR;
    v.ry = uy * baseSurfR;
    let minRelRad = Infinity;
    forEachPartContactSample(v, cx, cy, (p, def, wx, wy) => {
      const relRad = (wx - v.rx) * ux + (wy - v.ry) * uy;
      if (relRad < minRelRad) minRelRad = relRad;
    });
    if (!isFinite(minRelRad)) minRelRad = -2;
    const placeR = baseSurfR - minRelRad + 0.03;
    v.rx = ux * placeR;
    v.ry = uy * placeR;
    v.rvx = 0;
    v.rvy = 0;
    v.angVel = 0;
    v.landed = true;
  }

  function launchRocket() {
    audio.init();
    if (!state.vabParts.length) { toast('Add parts first!'); return; }
    if (!state.vabParts.some(p => PARTS[p.typeId].crew > 0 || PARTS[p.typeId].probe)) {
      toast('Needs a Capsule, Cockpit, or Probe!'); return;
    }
    const rootPart = state.vabParts.find(p => PARTS[p.typeId].crew > 0 || PARTS[p.typeId].probe) || state.vabParts[0];
    const visited = new Set([rootPart.uid]);
    const q = [rootPart];
    while (q.length) {
      const cur = q.shift();
      for (const nxt of state.vabParts) {
        if (!visited.has(nxt.uid) && partsConnected(cur, nxt)) {
          visited.add(nxt.uid);
          q.push(nxt);
        }
      }
    }
    if (visited.size < state.vabParts.length) {
      toast('Cannot launch: disconnected parts found!');
      return;
    }

    const earth = BODY_MAP['earth'];
    const tempShip = createVesselFromParts(state.vabParts, 'earth', 0, earth.radius, 0, 0, Math.PI / 2, 0);
    settleVesselOnSurface(tempShip, earth, Math.PI / 2);

    state.simTime = 0;
    state.currentStage = 1;
    state.throttle = 1;
    state.enginesMaster = false;
    state.lastAudioThrust = 0;
    state.warpIdx = 0;
    state.warpTargetTime = null;
    state.hoveredPartUid = null;
    state.draggedStagePartUid = null;
    state.mapMode = false;
    state.debris = [];
    state.particles = [];
    state.snapshots = [];
    state.snapTimer = 0;
    state.ship = tempShip;
    state.shipDirty = true;

    state.launchSnapshot = cloneFlightState();
    pushSnapshot();

    state.mode = 'FLIGHT';
    $('buildHud').classList.add('hidden');
    $('flightHud').classList.remove('hidden');
    $('btnOrbitMap').classList.remove('active');
    mapLabelsLayer.classList.add('hidden');
    syncControlsForMode(true);
    setWarp(0);
    syncThrottleUI();
    renderStages();
    toast('On Launchpad! Press SPACE or F to Ignite');
  }

  function launchToRunway() {
    launchRocket();
    if (state.mode !== 'FLIGHT' || !state.ship) return;

    const earth = BODY_MAP['earth'];
    const s = state.ship;
    const startX = 48;
    const startAng = Math.PI / 2 - startX / earth.radius;
    const isPlane = s.parts.some(p => {
      const d = PARTS[p.typeId];
      return d.aeroGear || d.wing || p.typeId === 'cockpit_mk1' || p.typeId === 'cockpit_shuttle';
    });

    s.parts.forEach(p => {
      if (PARTS[p.typeId].leg) {
        p.legsOpen = true;
        p.legExt = 1.0;
      }
    });

    if (isPlane) {
      s.angle = startAng - Math.PI / 2;
      s.rollAngle = -Math.PI / 2;
    } else {
      s.angle = startAng;
      s.rollAngle = 0;
    }
    settleVesselOnSurface(s, earth, startAng);
    state.shipDirty = true;

    state.snapshots = [];
    state.launchSnapshot = cloneFlightState();
    pushSnapshot();

    if (camera && controls) {
      controls.target.set(0, 0, 0);
      camera.position.set(isPlane ? -16 : 0, isPlane ? 7 : 5, isPlane ? 28 : 24);
      camera.lookAt(controls.target);
      controls.update();
    }
    toast(isPlane
      ? 'On Runway! Press SPACE/F to Ignite, A/D Pitch, G Gear, B Brakes'
      : 'On Runway! Drive A/D, Ignite SPACE/F, B Brakes');
  }

  function teleportShipToOrbit() {
    if (!state.ship) return;
    const s = state.ship;
    const body = BODY_MAP[s.soiId];
    const minAlt = body.atmosphere ? body.atmosphere.height + 20000 : Math.max(25000, body.radius * 0.15);
    const orbitAlt = isFinite(body.soi) ? Math.min(minAlt, body.soi * 0.45 - body.radius) : minAlt;
    const rOrbit = body.radius + Math.max(5000, orbitAlt);
    const vOrb = Math.sqrt(body.mu / rOrbit);
    const ang = Math.hypot(s.rx, s.ry) > 1 ? Math.atan2(s.ry, s.rx) : Math.PI / 2;

    s.rx = Math.cos(ang) * rOrbit;
    s.ry = Math.sin(ang) * rOrbit;
    s.rz = 0;
    s.rvx = -Math.sin(ang) * vOrb;
    s.rvy = Math.cos(ang) * vOrb;
    s.rvz = 0;
    s.angle = ang + Math.PI / 2;
    s.angVel = 0;
    s.rollAngle = 0;
    s.rotX3d = 0;
    s.rotY3d = 0;
    s.pitchVel3d = 0;
    s.yawVel3d = 0;
    s.landed = false;
    s.heatFlux = 0;
    s.parts.forEach(p => {
      p.temp = 300;
      p.engineOn = false;
      p.thrusting = false;
      if (p.chuteState === 1 || p.chuteState === 2) p.chuteState = 0;
    });

    state.enginesMaster = false;
    state.warpTargetTime = null;
    state.warpToWindow = false;
    state.particles = [];
    audio.setThrust(0);
    setWarp(0);
    syncThrottleUI();
    pushSnapshot();
    const altKm = ((rOrbit - body.radius) / 1000).toFixed(1);
    toast(`Orbit Test: ${body.name} ${altKm} km (${Math.round(vOrb)} m/s)`);
  }

  function launchToOrbit() {
    launchRocket();
    if (state.mode === 'FLIGHT' && state.ship) {
      teleportShipToOrbit();
    }
  }

  function enterBuildMode() {
    state.mode = 'BUILD';
    state.mapMode = false;
    state.warpTargetTime = null;
    state.hoveredPartUid = null;
    state.draggedStagePartUid = null;
    state.vabDirty = true;
    clearSelectedPalettePart();
    audio.setThrust(0);
    $('buildHud').classList.remove('hidden');
    $('flightHud').classList.add('hidden');
    mapLabelsLayer.classList.add('hidden');
    syncControlsForMode(true);
    renderStages();
  }

  function cloneFlightPart(p) {
    return {
      uid: p.uid,
      typeId: p.typeId,
      gx: p.gx,
      gy: p.gy,
      gz: p.gz || 0,
      stage: p.stage,
      flipped: !!p.flipped,
      rotY: p.rotY || 0,
      fuel: p.fuel !== undefined ? p.fuel : 0,
      elec: p.elec !== undefined ? p.elec : 0,
      temp: p.temp !== undefined ? p.temp : 300,
      engineOn: !!p.engineOn,
      thrusting: !!p.thrusting,
      legExt: p.legExt || 0,
      legsOpen: !!p.legsOpen,
      solarExt: p.solarExt || 0,
      solarOpen: !!p.solarOpen,
      chuteState: p.chuteState || 0,
      gimbal: p.gimbal || 0,
      elevon: p.elevon || 0,
      wheelComp: p.wheelComp || 0,
      wheelSpin: p.wheelSpin || 0,
      separated: !!p.separated
    };
  }

  function cloneFlightVessel(v) {
    if (!v) return null;
    return {
      soiId: v.soiId,
      rx: v.rx,
      ry: v.ry,
      rz: v.rz || 0,
      rvx: v.rvx,
      rvy: v.rvy,
      rvz: v.rvz || 0,
      angle: v.angle,
      angVel: v.angVel,
      rollAngle: v.rollAngle || 0,
      rotX3d: v.rotX3d || 0,
      rotY3d: v.rotY3d || 0,
      pitchVel3d: v.pitchVel3d || 0,
      yawVel3d: v.yawVel3d || 0,
      landed: !!v.landed,
      heatFlux: v.heatFlux || 0,
      aeroSteer: v.aeroSteer || 0,
      noCollideTimer: v.noCollideTimer || 0,
      cacheVer: v.cacheVer || 0,
      parts: v.parts ? v.parts.map(cloneFlightPart) : []
    };
  }

  function cloneFlightState() {
    return {
      simTime: state.simTime,
      ship: cloneFlightVessel(state.ship),
      debris: state.debris ? state.debris.map(cloneFlightVessel) : [],
      currentStage: state.currentStage,
      throttle: state.throttle,
      enginesMaster: state.enginesMaster
    };
  }

  function restoreFlightState(snap) {
    if (!snap) return;
    state.simTime = snap.simTime;
    state.ship = cloneFlightVessel(snap.ship);
    state.debris = snap.debris ? snap.debris.map(cloneFlightVessel) : [];
    state.currentStage = snap.currentStage;
    state.throttle = snap.throttle;
    state.enginesMaster = snap.enginesMaster;
    state.shipDirty = true;
    if (state.ship) state.ship.cacheVer = (state.ship.cacheVer || 0) + 1;
    syncControlsForMode(false);
    setWarp(0);
    syncThrottleUI();
    renderStages();
  }

  function pushSnapshot() {
    state.snapshots.push(cloneFlightState());
    if (state.snapshots.length > 181) state.snapshots.shift();
  }

  function revertSnapshots(sec) {
    if (!state.snapshots.length) return;
    const idx = Math.max(0, state.snapshots.length - 1 - sec);
    restoreFlightState(state.snapshots[idx]);
    state.snapshots = state.snapshots.slice(0, idx + 1);
    toast(`Reverted ${sec}s`);
  }

  function revertToLaunch() {
    restoreFlightState(state.launchSnapshot);
    state.snapshots = [cloneFlightState()];
    toast('Reverted to Launchpad');
  }

  function partsConnected(a, b) {
    const da = PARTS[a.typeId], db = PARTS[b.typeId];
    const az = a.gz || 0, bz = b.gz || 0;
    const daZ = da.w, dbZ = db.w;
    return Math.abs(a.gx - b.gx) <= (da.w + db.w) / 2 + 0.15 &&
           Math.abs(a.gy - b.gy) <= (da.h + db.h) / 2 + 0.15 &&
           Math.abs(az - bz) <= (daZ + dbZ) / 2 + 0.15;
  }

  function activateNextStage() {
    if (!state.ship) return;
    audio.init();
    const ship = state.ship, b = BODY_MAP[ship.soiId];
    const alt = Math.hypot(ship.rx, ship.ry) - b.radius;
    const spd = Math.hypot(ship.rvx, ship.rvy);
    const inAtmo = b.atmosphere && alt < b.atmosphere.height;
    const s = state.currentStage;
    let activated = false;
    const seps = [];
    ship.parts.forEach(p => {
      const def = PARTS[p.typeId];
      if (p.stage === s && def.stageable) {
        activated = true;
        if (def.thrust) { p.engineOn = true; state.enginesMaster = true; }
        if (def.parachute && p.chuteState === 0) {
          if (!inAtmo) toast('Cannot deploy parachute in vacuum!');
          else if (spd > 350) toast('Too fast to deploy parachute (>350 m/s)!');
          else p.chuteState = 1;
        }
        if (def.separator && !p.separated) { p.separated = true; seps.push(p); }
      }
    });

    if (seps.length) {
      audio.blip(180, 0.18, 'sawtooth', 0.2);
      splitSeparatedParts(seps);
    } else if (activated) {
      audio.blip(320, 0.1, 'square', 0.12);
    }

    if (state.currentStage < state.numStages) state.currentStage++;
    state.shipDirty = true;
    if (state.ship) state.ship.cacheVer = (state.ship.cacheVer || 0) + 1;
    syncThrottleUI();
    renderStages();
  }

  function splitSeparatedParts(seps) {
    const ship = state.ship;
    const root = ship.parts.find(p => PARTS[p.typeId].crew > 0 || PARTS[p.typeId].probe) || ship.parts[0];
    if (!root) return;

    const oldCom = getVesselMassAndCoM(ship);
    const oldShipRx = ship.rx;
    const oldShipRy = ship.ry;
    const cosA = Math.cos(ship.angle - Math.PI / 2);
    const sinA = Math.sin(ship.angle - Math.PI / 2);

    const blocked = new Set();
    const radialSeps = [];
    seps.forEach(sep => {
      const def = PARTS[sep.typeId];
      const sx = sep.gx, sz = sep.gz || 0;
      if (def.separator === 'radial' || def.separator === 'radial3d') {
        const len = Math.hypot(sx, sz);
        const nx = len > 0.01 ? sx / len : (sep.flipped ? 1 : -1);
        const nz = len > 0.01 ? sz / len : 0;
        radialSeps.push({ sep, nx, nz, is3d: def.separator === 'radial3d' });

        // Sever ALL connections between separator / outer booster column and inner core rocket across ALL heights (gy)
        ship.parts.forEach(outer => {
          if (outer === sep) return;
          const dx = outer.gx - sx, dz = (outer.gz || 0) - sz;
          const proj = dx * nx + dz * nz;
          const perp = Math.abs(dx * (-nz) + dz * nx);
          if (proj <= 0.05 || perp > 2.5) return;
          blocked.add(`${sep.uid}-${outer.uid}`);
          blocked.add(`${outer.uid}-${sep.uid}`);
          ship.parts.forEach(inner => {
            if (inner === outer) return;
            const idx = inner.gx - sx, idz = (inner.gz || 0) - sz;
            if (idx * nx + idz * nz <= 0.05) {
              blocked.add(`${inner.uid}-${outer.uid}`);
              blocked.add(`${outer.uid}-${inner.uid}`);
            }
          });
        });
      } else {
        // Vertical separator: sever all connections to parts below separator centerline
        ship.parts.forEach(other => {
          if (other === sep || !partsConnected(sep, other)) return;
          if (def.separator === 'vertical' && other.gy > sep.gy - 0.05) {
            blocked.add(`${sep.uid}-${other.uid}`);
            blocked.add(`${other.uid}-${sep.uid}`);
          }
        });
      }
    });

    const visited = new Set([root.uid]);
    const q = [root];
    while (q.length) {
      const cur = q.shift();
      for (const nxt of ship.parts) {
        if (visited.has(nxt.uid) || !partsConnected(cur, nxt)) continue;
        if (blocked.has(`${cur.uid}-${nxt.uid}`) || blocked.has(`${nxt.uid}-${cur.uid}`)) continue;
        visited.add(nxt.uid);
        q.push(nxt);
      }
    }

    const kept = [], detached = [];
    ship.parts.forEach(p => (visited.has(p.uid) ? kept : detached).push(p));
    if (detached.length) {
      ship.parts = kept;
      state.shipDirty = true;

      // Offset main ship world position so kept parts stay at exact pre-split world coordinates
      const newShipCom = getVesselMassAndCoM(ship);
      const sDx = newShipCom.cx - oldCom.cx;
      const sDy = -(newShipCom.cy - oldCom.cy);
      ship.rx = oldShipRx + (sDx * cosA - sDy * sinA);
      ship.ry = oldShipRy + (sDx * sinA + sDy * cosA);

      const seenDet = new Set();
      let kickedForward = false;
      detached.forEach(seed => {
        if (seenDet.has(seed.uid)) return;
        const cluster = [seed];
        seenDet.add(seed.uid);
        const cq = [seed];
        while (cq.length) {
          const c = cq.shift();
          for (const nxt of detached) {
            if (!seenDet.has(nxt.uid) && partsConnected(c, nxt)) {
              seenDet.add(nxt.uid);
              cluster.push(nxt);
              cq.push(nxt);
            }
          }
        }

        const matchedRad = radialSeps.find(r => cluster.some(p => {
          const dx = p.gx - r.sep.gx, dz = (p.gz || 0) - (r.sep.gz || 0);
          return (dx * r.nx + dz * r.nz > 0.05) && Math.abs(dx * (-r.nz) + dz * r.nx) <= 2.5;
        }));

        const deb = createVesselFromParts(cluster, ship.soiId, oldShipRx, oldShipRy, ship.rvx, ship.rvy, ship.angle, ship.angVel + (Math.random() - 0.5) * 0.15);
        deb.noCollideTimer = 2.0;

        // Place detached cluster at its exact pre-split world CoM coordinates
        const debCom = getVesselMassAndCoM(deb);
        const dDx = debCom.cx - oldCom.cx;
        const dDy = -(debCom.cy - oldCom.cy);
        deb.rx = oldShipRx + (dDx * cosA - dDy * sinA);
        deb.ry = oldShipRy + (dDx * sinA + dDy * cosA);

        if (matchedRad) {
          const nx = matchedRad.nx, nz = matchedRad.nz;
          const spd = matchedRad.is3d ? 11.5 : 10.5;
          deb.rx += nx * cosA * 0.4;
          deb.ry += nx * sinA * 0.4;
          deb.rz = nz * 0.4;
          deb.rvx += nx * cosA * spd - Math.cos(ship.angle) * 1.2;
          deb.rvy += nx * sinA * spd - Math.sin(ship.angle) * 1.2;
          deb.rvz = nz * spd;
          deb.angVel += -nx * 0.45;
          deb.pitchVel3d = nz * 0.45;
        } else {
          if (!kickedForward) {
            ship.rvx += Math.cos(ship.angle) * 1.5;
            ship.rvy += Math.sin(ship.angle) * 1.5;
            kickedForward = true;
          }
          const backX = -Math.cos(ship.angle), backY = -Math.sin(ship.angle);
          deb.rx += backX * 0.4;
          deb.ry += backY * 0.4;
          deb.rvx += backX * 10.5;
          deb.rvy += backY * 10.5;
        }
        state.debris.push(deb);
        if (state.debris.length > 8) state.debris.shift();
      });
    }
  }

  function getVesselMassAndCoM(v) {
    let m = 0, mx = 0, my = 0, moi = 0;
    v.parts.forEach(p => {
      const pm = PARTS[p.typeId].mass + p.fuel;
      m += pm;
      mx += pm * p.gx * M_PER_GRID;
      my += pm * p.gy * M_PER_GRID;
    });
    if (m <= 0) return { m: 0.1, cx: 0, cy: 0, moi: 1 };
    const cx = mx / m, cy = my / m;
    v.parts.forEach(p => {
      const pm = PARTS[p.typeId].mass + p.fuel;
      const dx = p.gx * M_PER_GRID - cx, dy = p.gy * M_PER_GRID - cy;
      moi += pm * (dx * dx + dy * dy + 1.5);
    });
    return { m, cx, cy, moi: Math.max(2, moi) };
  }

  function checkSOI(v, isPlayer) {
    const now = typeof performance !== 'undefined' ? performance.now() * 0.001 : Date.now() * 0.001;
    if ((v.soiCooldown && now < v.soiCooldown) || (v._soiSimCooldown && state.simTime < v._soiSimCooldown)) return false;
    const body = BODY_MAP[v.soiId];
    const curDist = Math.hypot(v.rx, v.ry);
    if (body.parent && curDist > body.soi * 1.015) {
      const rel = getBodyRelState(body, state.simTime);
      v.rx += rel.x; v.ry += rel.y;
      v.rvx += rel.vx; v.rvy += rel.vy;
      v.soiId = body.parent;
      v.soiCooldown = now + 0.5;
      v._soiSimCooldown = state.simTime + 0.5;
      if (isPlayer) {
        if (state.warpIdx > 2) setWarp(0);
        toast(`Entered ${BODY_MAP[v.soiId].name} SOI`);
      }
      return true;
    }
    for (const child of BODIES) {
      if (child.parent !== v.soiId) continue;
      const cRel = getBodyRelState(child, state.simTime);
      const dx = v.rx - cRel.x, dy = v.ry - cRel.y;
      const dist = Math.hypot(dx, dy);
      if (dist < child.soi * 0.985) {
        v.rx = dx; v.ry = dy;
        v.rvx -= cRel.vx; v.rvy -= cRel.vy;
        v.soiId = child.id;
        v.soiCooldown = now + 0.5;
        v._soiSimCooldown = state.simTime + 0.5;
        if (isPlayer) {
          setWarp(0);
          toast(`Entered ${child.name} SOI (Warp 1×)`);
        }
        return true;
      }
    }
    return false;
  }

  function stepCoastingOrbit(v, dt, isPlayer) {
    const body = BODY_MAP[v.soiId];
    const r0 = Math.hypot(v.rx, v.ry);
    const surfaceCutoff = Math.min(3500, body.radius * 0.08);
    if (!body.hasSurface && r0 < body.radius * 0.88) {
      v.parts = [];
      if (isPlayer) { setWarp(0); toast(`Destroyed in ${body.name}!`); }
      return true;
    }
    if (body.hasSurface && r0 < body.radius + surfaceCutoff) {
      if (isPlayer && state.warpIdx > 0) setWarp(0);
      return true;
    }
    const g0 = -body.mu / (r0 * r0 * r0);
    const ax0 = v.rx * g0, ay0 = v.ry * g0;
    v.rx += v.rvx * dt + 0.5 * ax0 * dt * dt;
    v.ry += v.rvy * dt + 0.5 * ay0 * dt * dt;
    const r1 = Math.hypot(v.rx, v.ry);
    const g1 = -body.mu / (r1 * r1 * r1);
    v.rvx += 0.5 * (ax0 + v.rx * g1) * dt;
    v.rvy += 0.5 * (ay0 + v.ry * g1) * dt;
    return checkSOI(v, isPlayer);
  }

  function stepKeplerOnRails(v, dt, isPlayer) {
    if (v.landed) return false;
    const body = BODY_MAP[v.soiId];
    const mu = body.mu;
    const orb = computeOrbitElements(v.rx, v.ry, v.rvx, v.rvy, mu);
    const pxU = Math.cos(orb.argP), pyU = Math.sin(orb.argP);
    const qSign = orb.h >= 0 ? 1 : -1;
    const qxU = -pyU * qSign, qyU = pxU * qSign;
    const xO = v.rx * pxU + v.ry * pyU;
    const yO = v.rx * qxU + v.ry * qyU;

    let nxO, nyO, nvxO, nvyO;
    if (orb.e < 0.999999 && isFinite(orb.a) && orb.a > 10) {
      const a = orb.a, e = orb.e, b = a * Math.sqrt(Math.max(0, 1 - e * e));
      const cosE0 = xO / a + e, sinE0 = b > 1e-6 ? yO / b : 0;
      const E0 = Math.atan2(sinE0, cosE0);
      const M0 = E0 - e * sinE0;
      const n = Math.sqrt(mu / (a * a * a));
      const M = normAng(M0 + n * dt);
      let E = M + e * Math.sin(M);
      for (let i = 0; i < 7; i++) E -= (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
      const cE = Math.cos(E), sE = Math.sin(E);
      nxO = a * (cE - e);
      nyO = b * sE;
      const rNew = Math.max(1e-3, a * (1 - e * cE));
      const fac = Math.sqrt(mu * a) / rNew;
      nvxO = -fac * sE;
      nvyO = fac * Math.sqrt(Math.max(0, 1 - e * e)) * cE;
    } else if (orb.e > 1.000001 && isFinite(orb.a) && orb.a < -10) {
      const absA = -orb.a, e = orb.e, b = absA * Math.sqrt(e * e - 1);
      const sH0 = b > 1e-6 ? yO / b : 0;
      const H0 = Math.asinh(sH0);
      const M0 = e * sH0 - H0;
      const n = Math.sqrt(mu / (absA * absA * absA));
      const M = M0 + n * dt;
      let H = Math.asinh(M / e);
      for (let i = 0; i < 7; i++) H -= (e * Math.sinh(H) - H - M) / (e * Math.cosh(H) - 1);
      H = Math.max(-20, Math.min(20, H));
      const cH = Math.cosh(H), sH = Math.sinh(H);
      nxO = absA * (e - cH);
      nyO = b * sH;
      const rNew = Math.max(1e-3, absA * (e * cH - 1));
      const fac = Math.sqrt(mu * absA) / rNew;
      nvxO = -fac * sH;
      nvyO = fac * Math.sqrt(e * e - 1) * cH;
    } else {
      return stepCoastingOrbit(v, dt, isPlayer);
    }

    v.rx = nxO * pxU + nyO * qxU;
    v.ry = nxO * pyU + nyO * qyU;
    v.rvx = nvxO * pxU + nvyO * qxU;
    v.rvy = nvxO * pyU + nvyO * qyU;

    const rNow = Math.hypot(v.rx, v.ry);
    const altNow = rNow - body.radius;
    const surfaceCutoff = Math.min(3500, body.radius * 0.08);
    if (!body.hasSurface && rNow < body.radius * 0.88) {
      v.parts = [];
      if (isPlayer) { setWarp(0); toast(`Destroyed in ${body.name}!`); }
      return true;
    }
    if ((body.atmosphere && altNow < body.atmosphere.height) || (body.hasSurface && altNow < surfaceCutoff)) {
      if (isPlayer) { setWarp(0); toast(`Entered ${body.name} Atmosphere/Surface — Warp 1×`); }
      return true;
    }
    return checkSOI(v, isPlayer);
  }

  function getConnectedTanksForEngine(vessel, eng) {
    if (!vessel || !eng) return [];
    const vKey = `${vessel.parts.length}_${vessel.cacheVer || 0}`;
    if (eng._tanksCacheKey === vKey && eng._cachedTanks) {
      return eng._cachedTanks;
    }
    const seen = new Set([eng.uid]), q = [eng], tanks = [];
    while (q.length) {
      const cur = q.shift();
      if (PARTS[cur.typeId] && PARTS[cur.typeId].fuel) {
        tanks.push(cur);
      }
      for (const nxt of vessel.parts) {
        if (seen.has(nxt.uid) || !partsConnected(cur, nxt) || PARTS[nxt.typeId].separator) continue;
        seen.add(nxt.uid);
        q.push(nxt);
      }
    }
    eng._tanksCacheKey = vKey;
    eng._cachedTanks = tanks;
    return tanks;
  }

  function stepVessel(v, dt, isPlayer) {
    if (!v.parts.length) return 0;
    const body = BODY_MAP[v.soiId];
    const { m, cx, cy, moi } = getVesselMassAndCoM(v);
    const r = Math.hypot(v.rx, v.ry);
    const alt = r - body.radius;
    const ux = v.rx / r, uy = v.ry / r;

    const gMag = body.mu / (r * r);
    let ax = -ux * gMag;
    let ay = -uy * gMag;
    let torque = 0;

    let airRho = 0;
    if (body.atmosphere && alt < body.atmosphere.height) {
      airRho = body.atmosphere.density0 * Math.exp(-Math.max(0, alt) / body.atmosphere.scaleHeight);
    }
    const speed = Math.hypot(v.rvx, v.rvy);
    let dragArea = 0;
    let wingArea = 0;
    let fuselageLiftArea = 0;
    let totalControlAuth = 0;
    const vAng = Math.atan2(v.rvy, v.rvx);

    v.parts.forEach(p => {
      const def = PARTS[p.typeId];
      dragArea += def.w * 0.6;
      if (def.aeroGear && p.legExt > 0.2) dragArea += p.legExt * 2.4;
      if (def.liftArea) wingArea += def.liftArea;
      else if (def.fuel || def.crew || def.probe) fuselageLiftArea += def.w * def.h * 0.35;
      if (def.controlAuth) totalControlAuth += def.controlAuth;
      if (def.parachute && (p.chuteState === 1 || p.chuteState === 2)) {
        if (airRho > 0.005) {
          if (p.chuteState === 1 && alt < 2400 && speed < 350) p.chuteState = 2;
          dragArea += p.chuteState === 2 ? 1650 : 220;
        }
        if (v.landed) p.chuteState = 3;
      }
    });
    const totalLiftArea = wingArea + (wingArea > 0 ? fuselageLiftArea : fuselageLiftArea * 0.45);

    let steer = 0;
    const hasCtrl = v.parts.some(p => PARTS[p.typeId].crew > 0 || PARTS[p.typeId].probe);
    if (isPlayer && hasCtrl) {
      if (state.keys['KeyA'] || state.keys['ArrowLeft']) steer += 1;
      if (state.keys['KeyD'] || state.keys['ArrowRight']) steer -= 1;
      if (state.keys['KeyQ']) v.rollAngle = (v.rollAngle || 0) + 2.4 * dt;
      if (state.keys['KeyE']) v.rollAngle = (v.rollAngle || 0) - 2.4 * dt;
    }
    v.aeroSteer = steer;

    if (airRho > 0 && speed > 0.1) {
      const noseX = Math.cos(v.angle), noseY = Math.sin(v.angle);
      const forwardSpeed = Math.max(0, v.rvx * noseX + v.rvy * noseY);
      const aoa = normAng(v.angle - vAng);
      const absAoa = Math.abs(aoa);
      const aoaSign = aoa >= 0 ? 1 : -1;

      const liftAng = vAng + Math.PI / 2;
      const upDotLift = Math.cos(liftAng) * ux + Math.sin(liftAng) * uy;
      const skySign = upDotLift >= 0 ? 1 : -1;
      const horizFactor = Math.min(1, Math.abs(upDotLift) * 1.4);

      // Lift coefficient curve with airfoil camber + smooth stall drop-off above ~20 deg (0.349 rad) AoA
      const stallRad = 0.349;
      const attachedBlend = 1 / (1 + Math.exp((absAoa - stallRad) * 16));
      const camberCl = (wingArea > 0 ? 0.22 : 0) * skySign * horizFactor * attachedBlend;
      const clAttached = Math.sin(2.5 * Math.min(absAoa, 0.55)) * 2.15;
      const clStalled = Math.sin(2 * absAoa) * 0.72;
      const cl = aoaSign * (clAttached * attachedBlend + clStalled * (1 - attachedBlend)) + camberCl;

      const hypSpeedFactor = Math.max(0, Math.min(1, 1 - Math.max(0, speed - 350) / 350));
      const stallDrag = totalLiftArea > 0 ? Math.pow(Math.sin(aoa), 2) * totalLiftArea * 1.05 : 0;
      const hypDragBoost = speed > 400 ? Math.pow((speed - 400) / 400, 1.4) * 2.5 : 0;
      const inducedCd = totalLiftArea > 0 ? (cl * cl * totalLiftArea * (0.045 + hypDragBoost * 0.1) + stallDrag) : 0;
      const dragFactor = (totalLiftArea > 0 ? (dragArea < 40 ? 0.00055 : 0.00085) : 0.0012) * (1 + hypDragBoost);
      const fDrag = 0.5 * airRho * speed * speed * (dragArea + inducedCd) * dragFactor;
      ax -= (v.rvx / speed) * fDrag / m;
      ay -= (v.rvy / speed) * fDrag / m;

      if (dragArea > 40) {
        const diff = Math.atan2(Math.sin(vAng + Math.PI - v.angle), Math.cos(vAng + Math.PI - v.angle));
        v.angVel += diff * 1.6 * dt;
      }

      // Upward aerodynamic lift along velocity-perpendicular vector with hypersonic taper & max 1.5g clamp
      if (totalLiftArea > 0 && forwardSpeed > 4 && hypSpeedFactor > 0) {
        let fLift = 0.5 * airRho * forwardSpeed * forwardSpeed * totalLiftArea * cl * 0.0052 * hypSpeedFactor;
        const maxLiftForce = m * 1.5 * 9.81;
        if (fLift > maxLiftForce) fLift = maxLiftForce;
        const liftX = Math.cos(liftAng) * (fLift / m);
        const liftY = Math.sin(liftAng) * (fLift / m);
        const vUnitX = v.rvx / speed, vUnitY = v.rvy / speed;
        const progradeLift = Math.max(0, liftX * vUnitX + liftY * vUnitY);
        ax += liftX - progradeLift * vUnitX;
        ay += liftY - progradeLift * vUnitY;
      }

      // Weathercock glide trim & elevon control depend on total airspeed (prevents stall-lock when forwardSpeed <= 4)
      if (totalLiftArea > 0 && speed > 4) {
        const trimAoa = (wingArea > 0 && !v.landed) ? 0.055 * skySign * horizFactor : 0;
        const aoaErr = normAng(aoa - trimAoa);
        const weatherStrength = Math.min(1.6, airRho * speed * 0.03) * (v.landed ? 0.2 : 1.1);
        torque += -Math.sin(aoaErr) * weatherStrength * Math.max(18, totalLiftArea) * 28;

        if (totalControlAuth > 0 && steer !== 0) {
          torque += steer * totalControlAuth * Math.min(2.2, airRho * speed * 0.04) * 1650;
        }
      }
    }

    let flux = 0;
    if (airRho > 0 && speed > 380) flux += airRho * Math.pow((speed - 380) / 420, 2.0) * 1800;
    const sunWorld = getBodyWorldState(body, state.simTime);
    const sunDist = Math.hypot(sunWorld.x + v.rx, sunWorld.y + v.ry);
    const hz = BODY_MAP['sun'].heatZone;
    if (sunDist < hz.startRadius) {
      flux += Math.max(0, (hz.startRadius - sunDist) / (hz.startRadius - hz.lethalRadius)) * hz.maxFlux;
    }
    v.heatFlux = flux;

    const shieldPart = v.parts.find(p => PARTS[p.typeId].heatShield);
    const shieldRetro = shieldPart && speed > 30 && Math.abs(normAng(vAng - (v.angle - Math.PI))) < 0.85;
    const hasBellyTps = v.parts.some(p => p.typeId === 'cockpit_shuttle' || p.typeId === 'wing_delta');
    const aoaDeg = Math.abs(normAng(v.angle - vAng)) * (180 / Math.PI);
    const bellyEntry = hasBellyTps && speed > 30 && aoaDeg >= 20 && aoaDeg <= 110;
    let removedAny = false;

    for (let i = v.parts.length - 1; i >= 0; i--) {
      const p = v.parts[i];
      const def = PARTS[p.typeId];
      const isProtected = shieldRetro && !def.heatShield && (p.gy <= shieldPart.gy + 0.2);
      const isTpsPart = p.typeId === 'cockpit_shuttle' || p.typeId === 'wing_delta' || p.typeId === 'cockpit_mk1';
      let exposure = 1.0;
      if (isProtected || (bellyEntry && !isTpsPart)) exposure = 0.18;
      else if (bellyEntry && isTpsPart) exposure = 0.45;
      if (flux > 20) {
        p.temp += flux * exposure * 1.6 * dt;
      } else {
        p.temp += (300 - p.temp) * Math.min(1, dt * 0.25);
      }
      const maxAllowed = (bellyEntry && isTpsPart) ? Math.max(def.maxTemp || 2600, 2600) : (def.maxTemp || (def.heatShield ? 3000 : 1200));
      if (p.temp > maxAllowed) {
        spawnExplosion(v.rx, v.ry, 16);
        v.parts.splice(i, 1);
        removedAny = true;
        if (isPlayer) toast(`${def.name} burned up!`);
      }
    }
    if (removedAny && isPlayer) state.shipDirty = true;
    if (!v.parts.length) return 0;

    let totalElec = 0, totalCap = 0;
    v.parts.forEach(p => {
      const def = PARTS[p.typeId];
      if (def.elecCap) { totalElec += p.elec; totalCap += def.elecCap; }
      if (def.solar) {
        p.solarExt += ((p.solarOpen ? 1 : 0) - p.solarExt) * Math.min(1, dt * 3);
        if (p.solarExt > 0.5) totalElec += def.elecGen * p.solarExt * dt;
      }
      if (def.leg) p.legExt += ((p.legsOpen ? 1 : 0) - p.legExt) * Math.min(1, dt * 4);
      if (def.controlAuth) {
        const targetElevon = steer * 0.48;
        p.elevon += (targetElevon - (p.elevon || 0)) * Math.min(1, dt * 12);
      }
    });

    const getStageTanks = eng => {
      const allTanks = getConnectedTanksForEngine(v, eng);
      const tanks = [];
      for (let i = 0; i < allTanks.length; i++) {
        if (allTanks[i].fuel > 0.0001) tanks.push(allTanks[i]);
      }
      return tanks;
    };

    let totalThrust = 0;
    const thr = isPlayer && state.enginesMaster ? state.throttle : 0;
    v.parts.forEach(p => { p.thrusting = false; p.gimbal = 0; });

    const pRatio = Math.max(0, Math.min(1, airRho / 1.225));

    if (thr > 0) {
      v.parts.forEach(p => {
        const def = PARTS[p.typeId];
        if (!def.thrust || !p.engineOn) return;
        const engTanks = getStageTanks(p);
        if (!engTanks.length) return;
        if (def.elecDraw && totalElec <= 0.1) return;
        if (def.elecDraw) totalElec = Math.max(0, totalElec - def.elecDraw * dt);

        const ispSL = def.ispSL !== undefined ? def.ispSL : def.isp;
        const ispVac = def.ispVac !== undefined ? def.ispVac : def.isp;
        const effectiveIsp = ispSL * pRatio + ispVac * (1 - pRatio);
        const thrustSL = def.thrust * (ispSL / ispVac);
        const effectiveThrust = thrustSL * pRatio + def.thrust * (1 - pRatio);

        const f = effectiveThrust * thr;
        const need = (f / (effectiveIsp * G0)) * dt;
        const perTank = need / engTanks.length;
        let got = 0;
        engTanks.forEach(tk => {
          const take = Math.min(tk.fuel, perTank);
          tk.fuel -= take;
          got += take;
        });
        if (got > 0) {
          p.thrusting = true;
          totalThrust += f * (got / need);
          p.gimbal = steer * 0.22;
          torque += steer * f * 0.9;
        }
      });
    }

    if (totalCap > 0) {
      const caps = v.parts.filter(p => PARTS[p.typeId].elecCap);
      caps.forEach(c => { c.elec = Math.min(PARTS[c.typeId].elecCap, totalElec / caps.length); });
    }

    if (totalThrust > 0) {
      ax += Math.cos(v.angle) * (totalThrust / m);
      ay += Math.sin(v.angle) * (totalThrust / m);
      v.landed = false;
      if (state.warpIdx === 0 && Math.random() < 0.75) {
        const blueEx = v.parts.some(p => p.thrusting && (p.typeId === 'eng_ion' || p.typeId === 'eng_frontier'));
        state.particles.push({
          rx: v.rx - Math.cos(v.angle) * 6, ry: v.ry - Math.sin(v.angle) * 6, rz: (Math.random() - 0.5) * 1.6,
          soiId: v.soiId,
          vx: v.rvx - Math.cos(v.angle) * 38 + (Math.random() - 0.5) * 12,
          vy: v.rvy - Math.sin(v.angle) * 38 + (Math.random() - 0.5) * 12,
          vz: (Math.random() - 0.5) * 8,
          life: 0.38, maxLife: 0.38, color: blueEx ? '#38bdf8' : '#fb923c', size: 1.6
        });
      }
    }

    let ctrlTorque = 0;
    v.parts.forEach(p => { ctrlTorque += (PARTS[p.typeId].torque || 0); });
    torque += steer * ctrlTorque * 120;
    v.angVel += (torque / Math.max(250, moi)) * dt;
    v.angVel *= Math.pow(steer !== 0 ? 0.42 : (totalLiftArea > 0 && airRho > 0 ? 0.14 : 0.04), dt);
    v.angVel = Math.max(-1.8, Math.min(1.8, v.angVel));
    v.angle += v.angVel * dt;

    if (v.landed && totalThrust === 0) {
      const hasWheels = v.parts.some(p => PARTS[p.typeId].wheel && (!PARTS[p.typeId].aeroGear || p.legExt > 0.35));
      if (!hasWheels) {
        v.rvx = 0; v.rvy = 0;
        if (steer === 0) v.angVel = 0;
        checkSOI(v, isPlayer);
        return 0;
      }
    }

    v.rvx += ax * dt;
    v.rvy += ay * dt;
    v.rx += v.rvx * dt;
    v.ry += v.rvy * dt;
    if (v.rvz) v.rz = (v.rz || 0) + v.rvz * dt;
    if (v.pitchVel3d) v.rotX3d = (v.rotX3d || 0) + v.pitchVel3d * dt;

    if (body.hasSurface && alt < 350) {
      const newR = Math.hypot(v.rx, v.ry);
      const nux = v.rx / newR, nuy = v.ry / newR;
      const tRightX = nuy, tRightY = -nux; // +X East/Right along surface at North Pole

      let maxPen = 0;
      let hitPart = null;
      let wheelContacts = 0;
      let aeroGearContacts = 0;
      let sumPen = 0;
      let weightedArmRight = 0;

      v.parts.forEach(p => { p.wheelComp = 0; });

      forEachPartContactSample(v, cx, cy, (p, def, wx, wy, isWheel, isAeroGear) => {
        const cAng = Math.atan2(wy, wx);
        const cGroundR = body.radius + getTerrainHeight(body, cAng);
        const pen = cGroundR - Math.hypot(wx, wy);
        if (pen > 0) {
          if (pen > maxPen) {
            maxPen = pen;
            hitPart = p;
          }
          sumPen += pen;
          weightedArmRight += pen * ((wx - v.rx) * tRightX + (wy - v.ry) * tRightY);
        }
        if (isWheel && pen > -0.35) {
          p.wheelComp = Math.max(p.wheelComp || 0, Math.max(0, Math.min(0.45, pen)));
          wheelContacts++;
          if (isAeroGear) aeroGearContacts++;
        }
      });

      if (maxPen > 0) {
        v.rx += nux * maxPen;
        v.ry += nuy * maxPen;

        const vRad = v.rvx * nux + v.rvy * nuy;
        const vRight = v.rvx * tRightX + v.rvy * tRightY;
        const impact = Math.abs(vRad);

        // Ground normal-reaction restoring torque (balances tricycle gear & pivots around main gear)
        if (sumPen > 0 && isFinite(weightedArmRight)) {
          const armRight = weightedArmRight / sumPen;
          const normalAccel = Math.max(0, gMag + (vRad < 0 ? -vRad / Math.max(0.016, dt) : 0));
          const groundTorque = Math.max(-1800, Math.min(1800, armRight * Math.min(normalAccel, gMag * 3.5) * m * 0.28));
          v.angVel += (groundTorque / Math.max(250, moi)) * dt;
        }

        if (hitPart) {
          const hdef = PARTS[hitPart.typeId];
          const gearReady = hdef.aeroGear && hitPart.legExt > 0.35;
          const maxImpact = gearReady ? 38 : ((hdef.wheel && !hdef.aeroGear) || (hdef.leg && !hdef.aeroGear && hitPart.legExt > 0.5)) ? 26 : 15;
          if (impact > maxImpact) {
            spawnExplosion(v.rx, v.ry, 18);
            const idx = v.parts.indexOf(hitPart);
            if (idx >= 0) v.parts.splice(idx, 1);
            if (isPlayer) {
              state.shipDirty = true;
              toast(`${hdef.name} destroyed on impact!`);
            }
          }
        }

        if (vRad < 0) {
          const bounce = impact > 2 ? 1.02 : 1.0;
          v.rvx -= nux * vRad * bounce;
          v.rvy -= nuy * vRad * bounce;
        }

        if (wheelContacts > 0 && isPlayer) {
          let drive = 0;
          if (state.keys['KeyD'] || state.keys['ArrowRight']) drive += 1;
          if (state.keys['KeyA'] || state.keys['ArrowLeft']) drive -= 1;
          const braking = !!state.keys['KeyB'];

          if (braking) {
            const dvRight = -vRight * Math.min(1, dt * 3.4);
            v.rvx += tRightX * dvRight;
            v.rvy += tRightY * dvRight;
          } else if (aeroGearContacts > 0) {
            // Airplane landing gear: free-rolling under thrust so A/D pitches nose up cleanly!
            if (totalThrust > 0) {
              const dvRight = -vRight * Math.min(1, dt * 0.02);
              v.rvx += tRightX * dvRight;
              v.rvy += tRightY * dvRight;
            } else if (drive !== 0 && Math.abs(vRight) < 14) {
              const dvRight = (drive * 14 - vRight) * Math.min(1, dt * 1.8);
              v.rvx += tRightX * dvRight;
              v.rvy += tRightY * dvRight;
            } else {
              const rollDrag = Math.abs(vRight) < 6 ? 0.35 : 0.06;
              const dvRight = -vRight * Math.min(1, dt * rollDrag);
              v.rvx += tRightX * dvRight;
              v.rvy += tRightY * dvRight;
            }
          } else {
            // Rover wheels: motorized bidirectional A/D drive (left/right), free-roll under rocket thrust
            if (totalThrust > 0 && drive === 0) {
              const dvRight = -vRight * Math.min(1, dt * 0.04);
              v.rvx += tRightX * dvRight;
              v.rvy += tRightY * dvRight;
            } else {
              const topSpd = 32;
              const rate = drive !== 0 ? 5.0 : 0.85;
              const dvRight = (drive * topSpd - vRight) * Math.min(1, dt * rate);
              v.rvx += tRightX * dvRight;
              v.rvy += tRightY * dvRight;
            }
          }

          // Allow smooth takeoff pitch rotation with A/D while damping bounce when idle
          const angDamp = aeroGearContacts > 0 ? (steer !== 0 ? 0.55 : 0.16) : (steer !== 0 ? 0.35 : 0.08);
          v.angVel *= Math.pow(angDamp, dt);
          v.parts.forEach(p => {
            if (PARTS[p.typeId].wheel) p.wheelSpin = (p.wheelSpin || 0) - vRight * dt * 0.85;
          });
        } else {
          const skidRate = totalThrust > 0 ? 1.4 : 2.8;
          v.rvx -= tRightX * vRight * Math.min(1, dt * skidRate);
          v.rvy -= tRightY * vRight * Math.min(1, dt * skidRate);
          v.angVel *= Math.pow(0.12, dt);
        }
        v.landed = true;
      } else {
        v.landed = false;
      }
    } else {
      v.landed = false;
    }

    checkSOI(v, isPlayer);
    return totalThrust;
  }

  function spawnExplosion(rx, ry, count) {
    audio.boom(0.35, 0.22);
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const b = (Math.random() - 0.5) * Math.PI;
      const sp = Math.random() * 28 + 8;
      state.particles.push({
        rx, ry, rz: 0, soiId: state.ship ? state.ship.soiId : 'earth',
        vx: Math.cos(a) * Math.cos(b) * sp,
        vy: Math.sin(a) * Math.cos(b) * sp,
        vz: Math.sin(b) * sp,
        life: 0.7, maxLife: 0.7, color: i % 2 ? '#ef4444' : '#facc15', size: 1.8
      });
    }
  }

  // ==================== TRANSFER WINDOW & TELEMETRY ====================
  function computeTransferData() {
    if (!state.ship) return null;
    const s = state.ship;
    const tgt = BODY_MAP[state.targetId];
    if (!tgt || !tgt.parent) return null;
    let origin = BODY_MAP[s.soiId];
    if (origin.id !== tgt.parent && origin.parent && origin.parent !== tgt.parent) origin = BODY_MAP[origin.parent];

    const vShip = Math.hypot(s.rvx, s.rvy);
    const rShip = Math.hypot(s.rx, s.ry);

    if (tgt.parent === origin.id) {
      const tgtRel = getBodyRelState(tgt, state.simTime);
      const h = s.rx * s.rvy - s.ry * s.rvx;
      const dir1 = h >= 0 ? 1 : -1;
      const res = buildTransferStats(rShip, tgt.orbitRadius, origin.mu, Math.atan2(s.ry, s.rx), Math.atan2(tgtRel.y, tgtRel.x), dir1);
      if (!res) return null;
      const orb = computeOrbitElements(s.rx, s.ry, s.rvx, s.rvy, origin.mu);
      const aGoal = (rShip + tgt.orbitRadius) / 2;
      const vReq = Math.sqrt(origin.mu * (2 / rShip - 1 / aGoal));
      res.rawDv = res.isOuter ? (vReq - vShip) : (vShip - vReq);
      if (res.isOuter) {
        res.dvNeeded = (orb.e >= 1 || orb.ap >= tgt.orbitRadius * 0.995) ? 0 : Math.max(1, vReq - vShip);
      } else {
        res.dvNeeded = orb.pe <= tgt.orbitRadius * 1.005 ? 0 : Math.max(1, vShip - vReq);
      }
      res.refParent = origin;
      return res;
    }

    if (!origin.parent || origin.parent !== tgt.parent) return null;
    const parentMu = BODY_MAP[origin.parent].mu;
    const oRel = getBodyRelState(origin, state.simTime);
    const tRel = getBodyRelState(tgt, state.simTime);
    const res = buildTransferStats(origin.orbitRadius, tgt.orbitRadius, parentMu, Math.atan2(oRel.y, oRel.x), Math.atan2(tRel.y, tRel.x), 1);
    if (!res) return null;
    const vInf = res.dv;
    const vEjectReq = Math.sqrt(vInf * vInf + (2 * origin.mu) / Math.max(origin.radius, rShip));
    res.rawDv = vEjectReq - vShip;
    res.dvNeeded = Math.max(0, vEjectReq - vShip);
    res.refParent = BODY_MAP[origin.parent];
    return res;
  }

  function buildTransferStats(r1, r2, mu, ang1, ang2, dir1) {
    if (!mu || !r1 || !r2) return null;
    const aTrans = (r1 + r2) / 2;
    const tTrans = Math.PI * Math.sqrt((aTrans * aTrans * aTrans) / mu);
    const omega2 = Math.sqrt(mu / (r2 * r2 * r2));
    const omega1 = dir1 * Math.sqrt(mu / (r1 * r1 * r1));
    const idealPhase = normAng(Math.PI - omega2 * tTrans);
    const curPhase = normAng(ang2 - ang1);
    const phaseErr = normAng(curPhase - idealPhase);

    if (!state.windowOpen && Math.abs(phaseErr) <= 0.08) state.windowOpen = true;
    else if (state.windowOpen && Math.abs(phaseErr) >= 0.11) state.windowOpen = false;

    const dPhaseDt = omega2 - omega1;
    let windowIn = 0;
    if (!state.windowOpen && Math.abs(dPhaseDt) > 1e-12) {
      const twoPi = Math.PI * 2;
      const diff = dPhaseDt > 0
        ? ((idealPhase - curPhase) % twoPi + twoPi) % twoPi
        : ((curPhase - idealPhase) % twoPi + twoPi) % twoPi;
      windowIn = diff / Math.abs(dPhaseDt);
    }

    const isOuter = r2 > r1;
    const dv = Math.abs(Math.sqrt(mu * (2 / r1 - 1 / aTrans)) - Math.sqrt(mu / r1));
    return {
      idealPhase, curPhase, phaseErr,
      errDeg: phaseErr * 180 / Math.PI,
      windowIn, isOuter, dv, dvNeeded: dv, aTrans, r1, r2, ang1
    };
  }

  function getRequiredBurnVec(s, tw) {
    const sign = tw && !tw.isOuter ? -1 : 1;
    const v = Math.hypot(s.rvx, s.rvy);
    if (v > 2) return { x: (s.rvx / v) * sign, y: (s.rvy / v) * sign };
    const r = Math.hypot(s.rx, s.ry) || 1;
    return { x: (s.ry / r) * sign, y: (-s.rx / r) * sign };
  }

  function toggleEngines(forceState) {
    if (!state.ship) return;
    if (WARP_LEVELS[state.warpIdx] > 5) { toast('Throttle locked above 5× warp'); return; }
    audio.init();
    state.enginesMaster = forceState !== undefined ? forceState : !state.enginesMaster;
    if (state.enginesMaster && !state.ship.parts.some(p => PARTS[p.typeId].thrust && p.engineOn)) {
      state.ship.parts.forEach(p => { if (PARTS[p.typeId].thrust && p.stage <= state.currentStage) p.engineOn = true; });
    }
    syncThrottleUI();
    audio.blip(state.enginesMaster ? 360 : 200, 0.09, 'sawtooth', 0.14);
  }

  function syncThrottleUI() {
    const pct = Math.round(state.throttle * 100);
    $('throttlePct').textContent = `${pct}%`;
    $('throttleFill').style.height = `${pct}%`;
    $('throttleKnob').style.bottom = `${pct}%`;
    const btn = $('btnEngineToggle');
    btn.textContent = state.enginesMaster ? 'ENGINES ON (E)' : 'ENGINES OFF (E)';
    btn.className = state.enginesMaster ? 'eng-on' : 'eng-off';
  }

  function fmtWarp(w) {
    if (w >= 1e6) return `${w / 1e6}M×`;
    if (w >= 1e3) return `${w / 1e3}K×`;
    return `${w}×`;
  }

  function setWarp(idx) {
    state.warpIdx = Math.max(0, Math.min(WARP_LEVELS.length - 1, idx));
    const w = WARP_LEVELS[state.warpIdx];
    $('warpLabel').textContent = fmtWarp(w);
    if (w > 5 && state.enginesMaster) {
      state.enginesMaster = false;
      syncThrottleUI();
    }
  }

  function toggleMapMode() {
    state.mapMode = !state.mapMode;
    $('btnOrbitMap').classList.toggle('active', state.mapMode);
    mapLabelsLayer.classList.toggle('hidden', !state.mapMode);
    const camWidget = $('camOrbitWidget');
    if (camWidget) camWidget.classList.toggle('hidden', state.mapMode);
    if (controls) controls.enabled = !state.mapMode;
    if (state.mapMode && state.ship) {
      state.mapCam.panX = 0; state.mapCam.panY = 0;
      if (state.mapCam.zoom > 0.01) state.mapCam.zoom = 0.0002;
    }
  }

  function evalOrbMinDist(rx, ry, rvx, rvy, t0, centralBody, tgtBody) {
    if (!centralBody || !tgtBody) return null;
    const orb = computeOrbitElements(rx, ry, rvx, rvy, centralBody.mu);
    const pxU = Math.cos(orb.argP), pyU = Math.sin(orb.argP);
    const qSign = orb.h >= 0 ? 1 : -1;
    const qxU = -pyU * qSign, qyU = pxU * qSign;

    if (orb.e < 0.999 && isFinite(orb.a) && orb.a > 10) {
      const bSemi = orb.a * Math.sqrt(Math.max(0, 1 - orb.e * orb.e));
      const cosE0 = (rx * pxU + ry * pyU) / orb.a + orb.e;
      const sinE0 = (rx * qxU + ry * qyU) / Math.max(1, bSemi);
      const E0 = Math.atan2(sinE0, cosE0);
      const M0 = E0 - orb.e * sinE0;
      const n = Math.sqrt(centralBody.mu / (orb.a * orb.a * orb.a));
      const evalAtE = E => {
        const cE = Math.cos(E), sE = Math.sin(E);
        const M = E - orb.e * sE;
        const dtPred = ((M - M0) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) / n;
        const lx = orb.a * (cE - orb.e), ly = bSemi * sE;
        const rxRel = lx * pxU + ly * qxU, ryRel = lx * pyU + ly * qyU;
        const tRel = getBodyRelState(tgtBody, t0 + dtPred);
        return Math.hypot(rxRel - tRel.x, ryRel - tRel.y);
      };
      let bestE = E0, minD = Infinity;
      const step1 = (Math.PI * 2) / 96;
      for (let i = 0; i <= 96; i++) {
        const E = E0 + i * step1;
        const d = evalAtE(E);
        if (d < minD) { minD = d; bestE = E; }
      }
      const step2 = (step1 * 2) / 16;
      const base2 = bestE - step1;
      for (let i = 0; i <= 16; i++) {
        const E = base2 + i * step2;
        const d = evalAtE(E);
        if (d < minD) { minD = d; bestE = E; }
      }
      const step3 = (step2 * 2) / 12;
      const base3 = bestE - step2;
      for (let i = 0; i <= 12; i++) {
        const E = base3 + i * step3;
        const d = evalAtE(E);
        if (d < minD) minD = d;
      }
      return minD;
    }

    if (orb.e > 1.0001 && isFinite(orb.a) && orb.a < -10) {
      const absA = -orb.a, e = orb.e, bSemi = absA * Math.sqrt(e * e - 1);
      const yO = rx * qxU + ry * qyU;
      const sH0 = bSemi > 1e-6 ? yO / bSemi : 0;
      const H0 = Math.asinh(sH0);
      const M0 = e * sH0 - H0;
      const n = Math.sqrt(centralBody.mu / (absA * absA * absA));
      const rMax = Math.max(tgtBody.orbitRadius * 1.35, Math.hypot(rx, ry) * 1.25);
      const maxCosh = Math.min(Math.cosh(18), (rMax / absA + 1) / e);
      const maxH = maxCosh > 1 ? Math.acosh(maxCosh) : H0 + 1.5;
      if (maxH > H0 + 1e-5) {
        const evalAtH = H => {
          const Hc = Math.max(-20, Math.min(20, H));
          const cH = Math.cosh(Hc), sH = Math.sinh(Hc);
          const M = e * sH - Hc;
          const dtPred = Math.max(0, (M - M0) / n);
          const lx = absA * (e - cH), ly = bSemi * sH;
          const rxRel = lx * pxU + ly * qxU, ryRel = lx * pyU + ly * qyU;
          const tRel = getBodyRelState(tgtBody, t0 + dtPred);
          return Math.hypot(rxRel - tRel.x, ryRel - tRel.y);
        };
        let bestH = H0, minD = Infinity;
        const span = maxH - H0;
        const step1 = span / 64;
        for (let i = 0; i <= 64; i++) {
          const H = H0 + i * step1;
          const d = evalAtH(H);
          if (d < minD) { minD = d; bestH = H; }
        }
        const step2 = (step1 * 2) / 14;
        const base2 = Math.max(H0, bestH - step1);
        for (let i = 0; i <= 14; i++) {
          const H = Math.min(maxH, base2 + i * step2);
          const d = evalAtH(H);
          if (d < minD) minD = d;
        }
        return minD;
      }
    }
    return null;
  }

  function getPredictedMinDist(s, tgtBody) {
    if (!s || !tgtBody) return null;
    const curBody = BODY_MAP[s.soiId];
    if (!curBody) return null;

    if (tgtBody.parent === s.soiId) {
      const pred = evalOrbMinDist(s.rx, s.ry, s.rvx, s.rvy, state.simTime, curBody, tgtBody);
      if (pred !== null) return pred;
    } else if (curBody.parent && tgtBody.parent === curBody.parent && isFinite(curBody.soi)) {
      const orb = computeOrbitElements(s.rx, s.ry, s.rvx, s.rvy, curBody.mu);
      const pxU = Math.cos(orb.argP), pyU = Math.sin(orb.argP);
      const qSign = orb.h >= 0 ? 1 : -1;
      const qxU = -pyU * qSign, qyU = pxU * qSign;
      const xO = s.rx * pxU + s.ry * pyU, yO = s.rx * qxU + s.ry * qyU;
      let dtExit = null, rxEx = s.rx, ryEx = s.ry, vxEx = s.rvx, vyEx = s.rvy;

      if (orb.e > 1.000001 && isFinite(orb.a) && orb.a < -10) {
        const absA = -orb.a, e = orb.e, bSemi = absA * Math.sqrt(e * e - 1);
        const sH0 = bSemi > 1e-6 ? yO / bSemi : 0;
        const H0 = Math.asinh(sH0);
        const M0 = e * sH0 - H0;
        const n = Math.sqrt(curBody.mu / (absA * absA * absA));
        const maxCosh = Math.max(1, (curBody.soi / absA + 1) / e);
        const H_ex = Math.min(20, Math.acosh(maxCosh));
        if (H0 >= H_ex) {
          dtExit = 0;
        } else {
          const M_ex = e * Math.sinh(H_ex) - H_ex;
          dtExit = Math.max(0, (M_ex - M0) / n);
          const cH = Math.cosh(H_ex), sH = Math.sinh(H_ex);
          const lx = absA * (e - cH), ly = bSemi * sH;
          const rEx = Math.max(1e-3, absA * (e * cH - 1));
          const fac = Math.sqrt(curBody.mu * absA) / rEx;
          const lvx = -fac * sH, lvy = fac * Math.sqrt(e * e - 1) * cH;
          rxEx = lx * pxU + ly * qxU; ryEx = lx * pyU + ly * qyU;
          vxEx = lvx * pxU + lvy * qxU; vyEx = lvx * pyU + lvy * qyU;
        }
      } else if (orb.e < 0.999999 && isFinite(orb.a) && orb.a > 10 && orb.ap > curBody.soi) {
        const a = orb.a, e = orb.e, bSemi = a * Math.sqrt(Math.max(0, 1 - e * e));
        const E0 = Math.atan2(bSemi > 1e-6 ? yO / bSemi : 0, xO / a + e);
        const M0 = E0 - e * Math.sin(E0);
        const n = Math.sqrt(curBody.mu / (a * a * a));
        const cosE_ex = Math.max(-1, Math.min(1, (1 - curBody.soi / a) / e));
        const E_ex = Math.acos(cosE_ex);
        const M_ex = E_ex - e * Math.sin(E_ex);
        dtExit = M_ex >= M0 ? (M_ex - M0) / n : (M_ex + Math.PI * 2 - M0) / n;
        const cE = Math.cos(E_ex), sE = Math.sin(E_ex);
        const lx = a * (cE - e), ly = bSemi * sE;
        const rEx = Math.max(1e-3, a * (1 - e * cE));
        const fac = Math.sqrt(curBody.mu * a) / rEx;
        const lvx = -fac * sE, lvy = fac * Math.sqrt(Math.max(0, 1 - e * e)) * cE;
        rxEx = lx * pxU + ly * qxU; ryEx = lx * pyU + ly * qyU;
        vxEx = lvx * pxU + lvy * qxU; vyEx = lvx * pyU + lvy * qyU;
      }

      if (dtExit !== null) {
        const pRel = getBodyRelState(curBody, state.simTime + dtExit);
        const parentBody = BODY_MAP[curBody.parent];
        const pred = evalOrbMinDist(
          pRel.x + rxEx, pRel.y + ryEx,
          pRel.vx + vxEx, pRel.vy + vyEx,
          state.simTime + dtExit, parentBody, tgtBody
        );
        if (pred !== null) return pred;
      }
    }

    const sw = getBodyWorldState(curBody, state.simTime);
    const tw = getBodyWorldState(tgtBody, state.simTime);
    return Math.hypot((sw.x + s.rx) - tw.x, (sw.y + s.ry) - tw.y);
  }

  function updateTelemetry() {
    if (!state.ship) return;
    const s = state.ship;
    const body = BODY_MAP[s.soiId];
    const r = Math.hypot(s.rx, s.ry);
    const alt = Math.max(0, r - body.radius);
    const vel = Math.hypot(s.rvx, s.rvy);
    const orb = computeOrbitElements(s.rx, s.ry, s.rvx, s.rvy, body.mu);
    const fmtD = d => !isFinite(d) ? 'ESC' : (d > 1e6 ? `${(d / 1e6).toFixed(1)}Mm` : (d > 2000 ? `${(d / 1000).toFixed(1)}km` : `${Math.round(d)}m`));
    const apAlt = orb.ap === Infinity ? Infinity : Math.max(0, orb.ap - body.radius);
    const peAlt = Math.max(0, orb.pe - body.radius);

    let fuel = 0, maxFuel = 0, stgFuel = 0, stgMax = 0, maxTemp = 300;
    const seenTk = new Set();
    s.parts.forEach(p => {
      const def = PARTS[p.typeId];
      fuel += p.fuel; maxFuel += def.fuel || 0;
      if (p.temp > maxTemp) maxTemp = p.temp;
      if (def.thrust && p.engineOn) {
        const tanks = getConnectedTanksForEngine(s, p);
        for (let i = 0; i < tanks.length; i++) {
          const cur = tanks[i];
          if (!seenTk.has(cur.uid)) {
            seenTk.add(cur.uid);
            stgFuel += cur.fuel;
            stgMax += (PARTS[cur.typeId].fuel || 0);
          }
        }
      }
    });

    let apStr = fmtD(apAlt);
    if (!s.landed && orb.e < 0.999 && isFinite(orb.a) && orb.a > 10) {
      const pxU = Math.cos(orb.argP), pyU = Math.sin(orb.argP);
      const qSign = orb.h >= 0 ? 1 : -1;
      const qxU = -pyU * qSign, qyU = pxU * qSign;
      const bSemi = orb.a * Math.sqrt(Math.max(0, 1 - orb.e * orb.e));
      const E0 = Math.atan2((s.rx * qxU + s.ry * qyU) / Math.max(1, bSemi), (s.rx * pxU + s.ry * pyU) / orb.a + orb.e);
      const M0 = E0 - orb.e * Math.sin(E0);
      const n = Math.sqrt(body.mu / Math.pow(orb.a, 3));
      const dM = ((Math.PI - M0) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
      const tToAp = dM / n;
      const fmtApT = tToAp < 600 ? `${Math.round(tToAp)}s` : `${(tToAp / 60).toFixed(1)}m`;
      apStr += ` (Ap in ${fmtApT})`;
    }

    $('telBody').textContent = body.name;
    $('telAlt').textContent = fmtD(alt);
    $('telVel').textContent = `${vel.toFixed(1)} m/s`;
    $('telApPe').textContent = `${apStr} / ${fmtD(peAlt)}`;
    $('telFuel').textContent = stgMax > 0
      ? `${Math.round((stgFuel / stgMax) * 100)}% (Tot ${Math.round((fuel / maxFuel) * 100)}%)`
      : (maxFuel > 0 ? `${Math.round((fuel / maxFuel) * 100)}%` : 'N/A');
    $('telHeat').textContent = `${Math.round(maxTemp)} K`;
    $('telHeat').style.color = maxTemp > 1000 ? '#ef4444' : '#e2e8f0';

    const tw = computeTransferData();
    const fmtWin = sec => sec <= 0 ? 'NOW!' : (sec < 120 ? `${Math.round(sec)}s` : (sec < 7200 ? `${(sec / 60).toFixed(1)}m` : `${(sec / 86400).toFixed(1)}d`));
    if (tw) {
      $('twBurn').textContent = tw.isOuter ? 'PROGRADE (→)' : 'RETROGRADE (←)';
      $('twBurn').style.color = state.windowOpen ? '#10b981' : '#93c5fd';
      $('twDv').textContent = `${Math.round(tw.dvNeeded)} m/s`;
      $('twWinIn').textContent = fmtWin(tw.windowIn);
      $('twWinIn').style.color = state.windowOpen ? '#10b981' : '#f59e0b';
      $('twPhase').textContent = `${tw.errDeg.toFixed(1)}°`;

      if (state.warpToWindow) {
        const rem = tw.windowIn - 15;
        if (rem <= 0.5 || state.windowOpen) {
          state.warpToWindow = false;
          setWarp(0);
          $('btnWarpWindow').textContent = 'Warp to Window';
          toast('Transfer Window Reached (T-15s)!');
        } else {
          let bestIdx = 0;
          for (let i = WARP_LEVELS.length - 1; i >= 0; i--) {
            if (WARP_LEVELS[i] * 0.08 <= rem) { bestIdx = i; break; }
          }
          setWarp(bestIdx);
        }
      }
    } else {
      $('twBurn').textContent = '--';
      $('twDv').textContent = '-- m/s';
      $('twWinIn').textContent = '--';
      $('twPhase').textContent = '--°';
    }

    const tgtBody = BODY_MAP[state.targetId];
    const fmtDbgDist = d => {
      if (d === null || d === undefined || !isFinite(d)) return '--';
      if (d >= 1e9) return `${(d / 1e9).toFixed(1)}Gm`;
      if (d >= 1e6) return `${(d / 1e6).toFixed(1)}Mm`;
      if (d >= 1e3) return `${(d / 1e3).toFixed(1)}km`;
      return `${Math.round(d)}m`;
    };
    const minDist = tgtBody ? getPredictedMinDist(s, tgtBody) : null;
    const soiLocked = !!(tgtBody && minDist !== null && isFinite(tgtBody.soi) && minDist < tgtBody.soi * 0.985);

    let caStat = $('twCaStat');
    if (!caStat && $('transferBox')) {
      caStat = document.createElement('div');
      caStat.id = 'twCaStat';
      caStat.className = 'tw-stat';
      caStat.innerHTML = '<span class="tw-lbl" id="twCaLbl">MinDist</span><span class="tw-val" id="twMinDist">--</span>';
      const warpBtn = $('btnWarpWindow');
      if (warpBtn && warpBtn.parentNode === $('transferBox')) $('transferBox').insertBefore(caStat, warpBtn);
      else $('transferBox').appendChild(caStat);
    }
    if (caStat) {
      if (tgtBody) {
        caStat.style.display = 'flex';
        const minDistStr = fmtDbgDist(minDist);
        if (soiLocked) {
          caStat.style.background = 'rgba(21, 128, 61, 0.35)';
          caStat.style.border = '1px solid #22c55e';
          caStat.style.borderRadius = '4px';
          caStat.style.padding = '1px 6px';
          $('twCaLbl').textContent = 'SOI INTERCEPT LOCKED';
          $('twCaLbl').style.color = '#4ade80';
          $('twMinDist').textContent = `${minDistStr} (< ${fmtDbgDist(tgtBody.soi)})`;
          $('twMinDist').style.color = '#86efac';
        } else {
          caStat.style.background = 'transparent';
          caStat.style.border = 'none';
          caStat.style.padding = '0';
          $('twCaLbl').textContent = 'MinDist';
          $('twCaLbl').style.color = '';
          $('twMinDist').textContent = minDistStr;
          $('twMinDist').style.color = '#f59e0b';
        }
      } else {
        caStat.style.display = 'none';
      }
    }

    let dbg = $('twDebugLine');
    if (!dbg && $('transferBox')) {
      dbg = document.createElement('div');
      dbg.id = 'twDebugLine';
      dbg.style.cssText = 'font-size:9.5px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:#94a3b8;background:rgba(15,23,42,0.85);border:1px solid rgba(71,85,105,0.45);border-radius:4px;padding:3px 6px;margin-top:6px;line-height:1.35;word-break:break-word;';
      $('transferBox').appendChild(dbg);
    }
    if (dbg) {
      if (tgtBody) {
        const domName = (tw && tw.refParent) ? tw.refParent.name : BODY_MAP[s.soiId].name;
        const r1Val = tw && tw.r1 !== undefined ? tw.r1 : Math.hypot(s.rx, s.ry);
        const r2Val = tw && tw.r2 !== undefined ? tw.r2 : (tgtBody.orbitRadius || 0);
        const phaseStr = tw
          ? `${(((tw.curPhase * 180 / Math.PI) % 360 + 360) % 360).toFixed(1)}° vs ${(((tw.idealPhase * 180 / Math.PI) % 360 + 360) % 360).toFixed(1)}°`
          : '-- vs --';
        const minDistStr = fmtDbgDist(minDist);
        const soiStr = fmtDbgDist(tgtBody.soi);
        const rawDvVal = tw ? (tw.rawDv !== undefined ? tw.rawDv : tw.dv) : null;
        const rawDvStr = rawDvVal !== null ? `${Math.round(rawDvVal)} m/s` : '-- m/s';

        dbg.style.display = 'block';
        dbg.style.borderColor = soiLocked ? '#22c55e' : 'rgba(71,85,105,0.45)';
        dbg.style.color = soiLocked ? '#86efac' : '#94a3b8';
        dbg.textContent = (soiLocked ? 'SOI INTERCEPT LOCKED | ' : '') +
          `Dom: ${domName} | r1: ${fmtDbgDist(r1Val)} | r2: ${fmtDbgDist(r2Val)} | Phase: ${phaseStr} | MinDist: ${minDistStr} / SOI: ${soiStr} | RawΔv: ${rawDvStr}`;
      } else {
        dbg.style.display = 'none';
      }
    }

    if (state.warpTargetTime !== null) {
      const rem = state.warpTargetTime - state.simTime;
      if (rem <= 0.5) {
        state.warpTargetTime = null;
        setWarp(0);
        toast('Reached Orbit Warp Point!');
      } else {
        let bestIdx = 0;
        for (let i = WARP_LEVELS.length - 1; i >= 0; i--) {
          if (WARP_LEVELS[i] * 0.08 <= rem) { bestIdx = i; break; }
        }
        setWarp(bestIdx);
      }
    }
  }

  // ==================== THREE.JS 3D ENGINE ====================
  let THREE, RoomEnvironment, OrbitControls;
  let renderer, scene, camera, mapCamera, controls = null, isSoftwareGl = false;
  let vabRoot, flightRoot, flightHorizonGroup, mapRoot;
  let vabVesselGroup, rocketGroup, shipGroup, debrisRootGroup, particlesInstanced;
  let flightSunLight, reentryGroup, reentryBowHolder, reentryShaderMat, reentryMidMat, reentryOuterMat, flightMarkersGroup;
  let terrainMesh, launchpadGroup, starsPoints, starsMat;
  let vabGridGroup, mapGroup;
  let vabRightClick = null;
  let MATS = {};
  const planetTexCache = new Map();
  const planetMeshCache = new Map();
  const mapBodyMeshes = new Map();
  const mapOrbitLines = [];
  let mapShipMesh = null;
  let mapLinesGroup = null;
  const partHoverTint = new WeakMap();

  // Reusable math objects (zero GC in render loop)
  let _vec3A, _vec3B, _vec3C, _quatA, _mat4A, _colorA, _raycaster, _mouseNdc, _vabPlane, _spherical;
  const MAX_PARTICLES = 420;

  function orbitCameraBy(dTheta, dPhi) {
    if (!camera || !controls) return;
    const offset = _vec3A.copy(camera.position).sub(controls.target);
    _spherical.setFromVector3(offset);
    _spherical.theta += dTheta;
    _spherical.phi = THREE.MathUtils.clamp(_spherical.phi + dPhi, 0.12, Math.PI - 0.12);
    offset.setFromSpherical(_spherical);
    camera.position.copy(controls.target).add(offset);
    camera.lookAt(controls.target);
    controls.update();
  }

  function syncControlsForMode(resetPose = false) {
    const camWidget = $('camOrbitWidget');
    if (camWidget) camWidget.classList.toggle('hidden', state.mapMode);
    if (!controls) return;
    controls.enableRotate = true;
    controls.enableZoom = true;
    controls.enablePan = true;
    controls.screenSpacePanning = true;
    if (state.mode === 'BUILD') {
      controls.enabled = true;
      controls.minDistance = 4;
      controls.maxDistance = 180;
      controls.mouseButtons = {
        LEFT: null,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.PAN
      };
    } else {
      controls.minDistance = 3;
      controls.maxDistance = 400;
      controls.enabled = !state.mapMode;
      controls.mouseButtons = {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.ROTATE
      };
    }
    if (resetPose) {
      controls.target.set(0, 0, 0);
      camera.position.set(0, 4, 24);
      camera.lookAt(controls.target);
    }
    controls.update();
  }

  function initThreeJS() {
    THREE = window.THREE;
    RoomEnvironment = window.RoomEnvironment;
    OrbitControls = window.OrbitControls;
    _vec3A = new THREE.Vector3();
    _vec3B = new THREE.Vector3();
    _vec3C = new THREE.Vector3();
    _quatA = new THREE.Quaternion();
    _mat4A = new THREE.Matrix4();
    _colorA = new THREE.Color();
    _raycaster = new THREE.Raycaster();
    _mouseNdc = new THREE.Vector2();
    _vabPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
    _spherical = new THREE.Spherical();

    isSoftwareGl = (() => {
      try {
        const probe = document.createElement('canvas').getContext('webgl2');
        if (!probe) return true;
        const ext = probe.getExtension('WEBGL_debug_renderer_info');
        const param = ext ? ext.UNMASKED_RENDERER_WEBGL : probe.RENDERER;
        const gpu = String(probe.getParameter(param));
        probe.getExtension('WEBGL_lose_context')?.loseContext();
        return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
      } catch (e) {
        return true;
      }
    })();

    renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      powerPreference: 'high-performance'
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const webglEl = renderer.domElement;
    webglEl.id = 'webglCanvas';
    webglEl.style.position = 'fixed';
    webglEl.style.inset = '0';
    webglEl.style.width = '100%';
    webglEl.style.height = '100%';
    webglEl.style.zIndex = '1';
    webglEl.style.pointerEvents = 'auto';
    document.body.insertBefore(webglEl, document.body.firstChild);

    webglEl.addEventListener('webglcontextlost', e => e.preventDefault());

    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x050811);

    if (RoomEnvironment) {
      const pmrem = new THREE.PMREMGenerator(renderer);
      scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
      pmrem.dispose();
    }

    camera = new THREE.PerspectiveCamera(46, window.innerWidth / window.innerHeight, 1.5, 220000);
    camera.position.set(0, 4, 24);
    mapCamera = new THREE.PerspectiveCamera(48, window.innerWidth / window.innerHeight, 0.5, 50000);

    if (OrbitControls) {
      controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.enableRotate = true;
      controls.enableZoom = true;
      controls.screenSpacePanning = true;
      controls.mouseButtons = {
        LEFT: null,
        MIDDLE: THREE.MOUSE.ROTATE,
        RIGHT: THREE.MOUSE.ROTATE
      };
      controls.minPolarAngle = 0.12;
      controls.maxPolarAngle = Math.PI - 0.12;
      controls.target.set(0, 0, 0);
      syncControlsForMode(true);
    }

    initSharedMaterials();
    setupVabScene();
    setupFlightScene();
    setupMapScene();
    bindViewportEvents(renderer.domElement);

    window.addEventListener('resize', () => {
      const w = window.innerWidth, h = window.innerHeight;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      mapCamera.aspect = w / h;
      mapCamera.updateProjectionMatrix();
      renderer.setSize(w, h);
      renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
    });
  }

  function createTpsTileTexture() {
    const cv = document.createElement('canvas');
    cv.width = 256; cv.height = 256;
    const c = cv.getContext('2d');
    c.fillStyle = '#1e1b18';
    c.fillRect(0, 0, 256, 256);
    const tileW = 32, tileH = 16;
    for (let row = 0; row < 256 / tileH; row++) {
      const offsetX = (row % 2) * (tileW * 0.5);
      for (let col = -1; col <= 256 / tileW; col++) {
        const shade = ((row * 7 + col * 13) & 3) - 1;
        const r = 30 + shade * 3, g = 27 + shade * 2, b = 24 + shade * 2;
        c.fillStyle = `rgb(${r},${g},${b})`;
        c.fillRect(col * tileW + offsetX + 1, row * tileH + 1, tileW - 2, tileH - 2);
        c.strokeStyle = 'rgba(10, 9, 8, 0.72)';
        c.lineWidth = 1;
        c.strokeRect(col * tileW + offsetX + 0.5, row * tileH + 0.5, tileW - 1, tileH - 1);
      }
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(3, 3);
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    return tex;
  }

  function initSharedMaterials() {
    const trimPoly = { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 };
    const tpsTileTex = createTpsTileTexture();
    MATS = {
      whiteHull: new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.42, metalness: 0.14 }),
      silverHull: new THREE.MeshStandardMaterial({ color: 0xcbd5e1, roughness: 0.28, metalness: 0.72, ...trimPoly }),
      darkCarbon: new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.74, metalness: 0.22, ...trimPoly }),
      tpsBlack: new THREE.MeshStandardMaterial({ color: 0x1e1b18, roughness: 0.86, metalness: 0.08, ...trimPoly }),
      tpsTiles: new THREE.MeshStandardMaterial({ map: tpsTileTex, color: 0xffffff, roughness: 0.84, metalness: 0.08, ...trimPoly }),
      gunmetal: new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.34, metalness: 0.82, ...trimPoly }),
      darkSteel: new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.26, metalness: 0.88 }),
      copperPipe: new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.28, metalness: 0.86, ...trimPoly }),
      goldFoil: new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.22, metalness: 0.92 }),
      cyanGlass: new THREE.MeshPhysicalMaterial({
        color: 0x0ea5e9, emissive: 0x0369a1, emissiveIntensity: 0.75,
        roughness: 0.08, metalness: 0.15, clearcoat: 1.0, clearcoatRoughness: 0.08, ...trimPoly
      }),
      hazardOrange: new THREE.MeshStandardMaterial({ color: 0xf97316, roughness: 0.46, metalness: 0.15, ...trimPoly }),
      solarBlue: new THREE.MeshStandardMaterial({
        color: 0x1d4ed8, emissive: 0x0c1e4a, emissiveIntensity: 0.4,
        roughness: 0.18, metalness: 0.58
      }),
      rubberTire: new THREE.MeshStandardMaterial({ color: 0x18181b, roughness: 0.92, metalness: 0.04 }),
      chuteRed: new THREE.MeshStandardMaterial({ color: 0xef4444, roughness: 0.65, metalness: 0.05, side: THREE.DoubleSide }),
      chuteWhite: new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.65, metalness: 0.05, side: THREE.DoubleSide, ...trimPoly }),
      cable: new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.5, metalness: 0.4 }),
      ledCyan: new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 1.6, roughness: 0.2 }),
      ledGreen: new THREE.MeshStandardMaterial({ color: 0x22c55e, emissive: 0x22c55e, emissiveIntensity: 1.4, roughness: 0.2 }),
      plumeOrange: new THREE.MeshBasicMaterial({
        color: 0xfb923c, transparent: true, opacity: 0.78,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
      }),
      plumeCoreYellow: new THREE.MeshBasicMaterial({
        color: 0xfef08a, transparent: true, opacity: 0.94,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
      }),
      plumeCyan: new THREE.MeshBasicMaterial({
        color: 0x38bdf8, transparent: true, opacity: 0.82,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
      }),
      plumeCoreWhite: new THREE.MeshBasicMaterial({
        color: 0xe0f2fe, transparent: true, opacity: 0.96,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
      })
    };
  }

  // ==================== PROCEDURAL 3D PART BUILDER ====================
  function makeShadowMesh(geom, mat) {
    const m = new THREE.Mesh(geom, mat);
    m.castShadow = !isSoftwareGl;
    m.receiveShadow = !isSoftwareGl;
    return m;
  }

  function createAirfoilExtrude(span, rootChord, tipChord, sweepBack, thickness, bevel = 0.04) {
    // Wing extends in +X (0 -> span), noseward leading edge at +Y, trailing edge at -Y
    const shape = new THREE.Shape();
    shape.moveTo(0, rootChord * 0.5);
    shape.lineTo(span, rootChord * 0.5 - sweepBack);
    shape.lineTo(span, rootChord * 0.5 - sweepBack - tipChord);
    shape.lineTo(0, -rootChord * 0.5);
    shape.closePath();

    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: thickness,
      bevelEnabled: true,
      bevelThickness: bevel,
      bevelSize: bevel,
      bevelSegments: 2
    });
    geo.translate(0, 0, -thickness / 2);
    return geo;
  }

  function buildPartMesh3D(part) {
    const def = PARTS[part.typeId];
    const W = def.w * M_PER_GRID;
    const H = def.h * M_PER_GRID;
    const R = W * 0.5;
    const root = new THREE.Group();
    root.userData.uid = part.uid;
    root.userData.typeId = part.typeId;

    const inner = new THREE.Group();
    root.add(inner);

    const id = part.typeId;

    if (id === 'capsule_1' || id === 'capsule_3') {
      // Truncated conical pressure hull
      const hull = makeShadowMesh(new THREE.CylinderGeometry(R * 0.52, R * 0.97, H * 0.88, 28), MATS.whiteHull);
      inner.add(hull);
      // Dark thermal base skirt
      const baseRing = makeShadowMesh(new THREE.CylinderGeometry(R * 0.98, R * 1.01, H * 0.14, 28), MATS.darkCarbon);
      baseRing.position.y = -H * 0.43;
      inner.add(baseRing);
      // Top docking/chute ring
      const topRing = makeShadowMesh(new THREE.CylinderGeometry(R * 0.46, R * 0.55, H * 0.14, 24), MATS.darkCarbon);
      topRing.position.y = H * 0.44;
      inner.add(topRing);
      const collar = makeShadowMesh(new THREE.TorusGeometry(R * 0.48, 0.08, 10, 24), MATS.silverHull);
      collar.rotation.x = Math.PI / 2;
      collar.position.y = H * 0.49;
      inner.add(collar);
      // Recessed cockpit window frame + glowing cyan glass
      const bezel = makeShadowMesh(new THREE.BoxGeometry(W * 0.36, H * 0.28, 0.24), MATS.darkCarbon);
      bezel.position.set(0, H * 0.08, R * 0.72);
      bezel.rotation.x = -0.22;
      inner.add(bezel);
      const glass = new THREE.Mesh(new THREE.BoxGeometry(W * 0.28, H * 0.2, 0.26), MATS.cyanGlass);
      glass.position.set(0, H * 0.08, R * 0.74);
      glass.rotation.copy(bezel.rotation);
      inner.add(glass);
      // 4 vertical seam ribs
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
        const rib = makeShadowMesh(new THREE.BoxGeometry(0.09, H * 0.78, 0.09), MATS.silverHull);
        rib.position.set(Math.cos(a) * R * 0.73, 0, Math.sin(a) * R * 0.73);
        rib.rotation.y = -a;
        rib.rotation.z = Math.cos(a) * 0.16;
        inner.add(rib);
      }
    } else if (id === 'cockpit_mk1') {
      // Sleek pointed ogive fuselage nosecone
      const pts = [];
      for (let i = 0; i <= 14; i++) {
        const t = i / 14; // 0 bottom -> 1 tip
        const y = -H * 0.5 + t * H * 0.84;
        const rad = R * 0.98 * Math.pow(1 - t * 0.82, 0.72);
        pts.push(new THREE.Vector2(rad, y));
      }
      const ogive = makeShadowMesh(new THREE.LatheGeometry(pts, 28), MATS.whiteHull);
      inner.add(ogive);
      // Dark thermal nose tip cone & belly TPS heat tiles
      const noseTip = makeShadowMesh(new THREE.ConeGeometry(R * 0.29, H * 0.24, 24), MATS.tpsTiles);
      noseTip.position.y = H * 0.42;
      inner.add(noseTip);
      const mk1BellyPts = [];
      for (let i = 0; i <= 12; i++) {
        const t = i / 12;
        const y = -H * 0.5 + t * H * 0.84;
        const rad = R * 1.0 * Math.pow(1 - t * 0.82, 0.72);
        mk1BellyPts.push(new THREE.Vector2(rad, y));
      }
      const mk1Belly = makeShadowMesh(new THREE.LatheGeometry(mk1BellyPts, 14, Math.PI * 0.65, Math.PI * 0.7), MATS.tpsTiles);
      mk1Belly.scale.set(1.015, 1.0, 1.015);
      inner.add(mk1Belly);
      // Bottom adapter ring
      const baseRing = makeShadowMesh(new THREE.CylinderGeometry(R * 0.99, R * 1.0, H * 0.09, 28), MATS.darkCarbon);
      baseRing.position.y = -H * 0.455;
      inner.add(baseRing);
      // Recessed glowing cyan fighter canopy
      const canopyFrame = makeShadowMesh(new THREE.CapsuleGeometry(R * 0.36, H * 0.28, 6, 16), MATS.darkCarbon);
      canopyFrame.position.set(0, -H * 0.04, R * 0.52);
      canopyFrame.rotation.x = -0.24;
      canopyFrame.scale.set(0.95, 1.0, 0.55);
      inner.add(canopyFrame);
      const canopyGlass = new THREE.Mesh(new THREE.CapsuleGeometry(R * 0.29, H * 0.26, 6, 16), MATS.cyanGlass);
      canopyGlass.position.set(0, -H * 0.03, R * 0.57);
      canopyGlass.rotation.x = -0.24;
      canopyGlass.scale.set(0.92, 1.0, 0.52);
      inner.add(canopyGlass);
      // Side chines
      for (const s of [-1, 1]) {
        const strake = makeShadowMesh(new THREE.BoxGeometry(0.18, H * 0.55, 0.35), MATS.darkCarbon);
        strake.position.set(s * R * 0.85, -H * 0.2, 0);
        strake.rotation.z = s * 0.2;
        inner.add(strake);
      }
    } else if (id === 'cockpit_shuttle') {
      // Wide chined space-shuttle forward fuselage
      const pts = [];
      for (let i = 0; i <= 14; i++) {
        const t = i / 14;
        const y = -H * 0.5 + t * H * 0.88;
        const rad = R * 0.98 * Math.sqrt(Math.max(0.02, 1 - Math.pow(t, 1.75) * 0.92));
        pts.push(new THREE.Vector2(rad, y));
      }
      const hull = makeShadowMesh(new THREE.LatheGeometry(pts, 28), MATS.whiteHull);
      hull.scale.set(1.0, 1.0, 0.84);
      inner.add(hull);
      // Charcoal-black TPS thermal-protection tile belly shield & nose cap
      const bellyPts = [];
      for (let i = 0; i <= 12; i++) {
        const t = i / 12;
        const y = -H * 0.5 + t * H * 0.88;
        const rad = R * 1.0 * Math.sqrt(Math.max(0.03, 1 - Math.pow(t, 1.75) * 0.91));
        bellyPts.push(new THREE.Vector2(rad, y));
      }
      const tpsBelly = makeShadowMesh(new THREE.LatheGeometry(bellyPts, 16, Math.PI * 0.55, Math.PI * 0.9), MATS.tpsTiles);
      tpsBelly.scale.set(1.015, 1.0, 0.86);
      inner.add(tpsBelly);
      const noseCap = makeShadowMesh(new THREE.SphereGeometry(R * 0.32, 20, 14), MATS.tpsTiles);
      noseCap.position.y = H * 0.38;
      noseCap.scale.set(1.0, 1.15, 0.85);
      inner.add(noseCap);
      // Wide chined wing-root strakes with TPS tiles
      for (const s of [-1, 1]) {
        const chine = makeShadowMesh(new THREE.BoxGeometry(R * 0.42, H * 0.62, 0.55), MATS.tpsTiles);
        chine.position.set(s * R * 0.82, -H * 0.18, -0.15);
        chine.rotation.z = s * 0.22;
        inner.add(chine);
      }
      // Wrap-around dark-tinted cockpit windshield panes
      for (let i = -2; i <= 2; i++) {
        const a = i * 0.28;
        const pane = new THREE.Mesh(new THREE.BoxGeometry(W * 0.13, H * 0.14, 0.18), MATS.cyanGlass);
        pane.position.set(Math.sin(a) * R * 0.68, H * 0.08, Math.cos(a) * R * 0.68);
        pane.rotation.y = a;
        pane.rotation.x = -0.35;
        inner.add(pane);
      }
      const dashFrame = makeShadowMesh(new THREE.CylinderGeometry(R * 0.72, R * 0.82, H * 0.17, 16, 1, false, -0.85, 1.7), MATS.darkCarbon);
      dashFrame.position.set(0, H * 0.07, 0.05);
      dashFrame.scale.set(1, 1, 0.82);
      inner.add(dashFrame);
      // Bottom docking/payload ring
      const aftRing = makeShadowMesh(new THREE.CylinderGeometry(R * 0.99, R * 0.99, H * 0.08, 24), MATS.darkCarbon);
      aftRing.position.y = -H * 0.46;
      aftRing.scale.set(1, 1, 0.85);
      inner.add(aftRing);
    } else if (id === 'probe') {
      // Octagonal gold-foil satellite bus
      const bus = makeShadowMesh(new THREE.CylinderGeometry(R * 0.88, R * 0.88, H * 0.76, 8), MATS.goldFoil);
      inner.add(bus);
      const topPlate = makeShadowMesh(new THREE.CylinderGeometry(R * 0.94, R * 0.94, H * 0.12, 16), MATS.darkCarbon);
      topPlate.position.y = H * 0.44;
      inner.add(topPlate);
      const botPlate = makeShadowMesh(new THREE.CylinderGeometry(R * 0.94, R * 0.94, H * 0.12, 16), MATS.darkCarbon);
      botPlate.position.y = -H * 0.44;
      inner.add(botPlate);
      // Dish antenna on +Z
      const dishPts = [new THREE.Vector2(0.01, 0), new THREE.Vector2(0.42, 0.12), new THREE.Vector2(0.65, 0.34)];
      const dish = makeShadowMesh(new THREE.LatheGeometry(dishPts, 18), MATS.silverHull);
      dish.rotation.x = Math.PI / 2;
      dish.position.set(-R * 0.3, 0, R * 0.84);
      inner.add(dish);
      const horn = makeShadowMesh(new THREE.CylinderGeometry(0.04, 0.06, 0.45, 8), MATS.darkCarbon);
      horn.rotation.x = Math.PI / 2;
      horn.position.set(-R * 0.3, 0, R * 1.04);
      inner.add(horn);
      // Status LEDs
      const led1 = new THREE.Mesh(new THREE.SphereGeometry(0.11, 10, 10), MATS.ledCyan);
      led1.position.set(R * 0.35, 0.16, R * 0.82);
      inner.add(led1);
      const led2 = new THREE.Mesh(new THREE.SphereGeometry(0.11, 10, 10), MATS.ledGreen);
      led2.position.set(R * 0.35, -0.16, R * 0.82);
      inner.add(led2);
    } else if (id === 'tank_sm' || id === 'tank_md' || id === 'tank_lg') {
      const body = makeShadowMesh(new THREE.CylinderGeometry(R * 0.97, R * 0.97, H * 0.92, 28), MATS.whiteHull);
      inner.add(body);
      const topRing = makeShadowMesh(new THREE.CylinderGeometry(R * 1.018, R * 1.018, H * 0.055, 28), MATS.darkCarbon);
      topRing.position.y = H * 0.475;
      inner.add(topRing);
      const botRing = makeShadowMesh(new THREE.CylinderGeometry(R * 1.018, R * 1.018, H * 0.055, 28), MATS.darkCarbon);
      botRing.position.y = -H * 0.475;
      inner.add(botRing);
      // Mission stripe
      const band = makeShadowMesh(new THREE.CylinderGeometry(R * 1.012, R * 1.012, Math.min(0.65, H * 0.14), 28), MATS.darkCarbon);
      band.position.y = H * 0.25;
      inner.add(band);
      // Vertical stringers / ribbing
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        const rib = makeShadowMesh(new THREE.BoxGeometry(0.07, H * 0.9, 0.07), MATS.silverHull);
        rib.position.set(Math.cos(a) * R * 0.995, 0, Math.sin(a) * R * 0.995);
        rib.rotation.y = -a;
        inner.add(rib);
      }
      // Propellant feed-line pipes on front/back
      for (const s of [-1, 1]) {
        const pipe = makeShadowMesh(new THREE.CylinderGeometry(0.11, 0.11, H * 0.92, 10), MATS.silverHull);
        pipe.position.set(0, 0, s * (R * 1.02));
        inner.add(pipe);
      }
      // Underside charcoal-black TPS thermal belly tile panel
      const tankBellyTps = makeShadowMesh(
        new THREE.CylinderGeometry(R * 0.985, R * 0.985, H * 0.88, 16, 1, false, Math.PI * 0.72, Math.PI * 0.56),
        MATS.tpsTiles
      );
      inner.add(tankBellyTps);
    } else if (def.thrust) {
      // Upper turbopump / injector housing
      const turbo = makeShadowMesh(new THREE.CylinderGeometry(R * 0.68, R * 0.84, H * 0.34, 24), MATS.darkCarbon);
      turbo.position.y = H * 0.33;
      inner.add(turbo);
      const collar = makeShadowMesh(new THREE.TorusGeometry(R * 0.72, 0.11, 10, 24), MATS.copperPipe);
      collar.rotation.x = Math.PI / 2;
      collar.position.y = H * 0.22;
      inner.add(collar);
      // Side turbopump ducts
      for (const s of [-1, 1]) {
        const duct = makeShadowMesh(new THREE.CylinderGeometry(0.13, 0.13, H * 0.32, 10), MATS.silverHull);
        duct.position.set(s * R * 0.66, H * 0.28, 0.18);
        duct.rotation.z = s * 0.15;
        inner.add(duct);
      }

      // Gimballed Nozzle Pivot
      const nozzlePivot = new THREE.Group();
      nozzlePivot.position.y = H * 0.16;
      inner.add(nozzlePivot);
      root.userData.nozzlePivot = nozzlePivot;

      const isBlue = id === 'eng_ion' || id === 'eng_frontier';
      const bellH = H * 0.66;
      if (id === 'eng_ion') {
        const ionBody = makeShadowMesh(new THREE.CylinderGeometry(R * 0.85, R * 0.92, bellH * 0.75, 24), MATS.gunmetal);
        ionBody.position.y = -bellH * 0.38;
        nozzlePivot.add(ionBody);
        const gridRing = makeShadowMesh(new THREE.TorusGeometry(R * 0.76, 0.1, 10, 24), MATS.silverHull);
        gridRing.rotation.x = Math.PI / 2;
        gridRing.position.y = -bellH * 0.75;
        nozzlePivot.add(gridRing);
        const ionCore = new THREE.Mesh(new THREE.CircleGeometry(R * 0.72, 24), MATS.ledCyan);
        ionCore.rotation.x = Math.PI / 2;
        ionCore.position.y = -bellH * 0.76;
        nozzlePivot.add(ionCore);
      } else {
        // Parabolic bell nozzle via LatheGeometry
        const pts = [];
        for (let i = 0; i <= 10; i++) {
          const t = i / 10;
          const y = -t * bellH;
          const rad = R * (0.34 + 0.56 * Math.pow(t, 0.62));
          pts.push(new THREE.Vector2(rad, y));
        }
        const bell = makeShadowMesh(new THREE.LatheGeometry(pts, 28), MATS.darkSteel);
        nozzlePivot.add(bell);
        // Cooling manifold rings on bell
        for (const frac of [0.35, 0.65, 0.94]) {
          const rad = R * (0.34 + 0.56 * Math.pow(frac, 0.62));
          const ring = makeShadowMesh(new THREE.TorusGeometry(rad, 0.06, 8, 24), isBlue ? MATS.ledCyan : MATS.gunmetal);
          ring.rotation.x = Math.PI / 2;
          ring.position.y = -frac * bellH;
          nozzlePivot.add(ring);
        }
      }

      // Multi-layered 3D Exhaust Plume (hidden until thrusting)
      const plumeGroup = new THREE.Group();
      plumeGroup.position.y = -bellH;
      plumeGroup.visible = false;
      nozzlePivot.add(plumeGroup);
      root.userData.plumeGroup = plumeGroup;

      const outerCone = new THREE.Mesh(
        new THREE.ConeGeometry(R * 0.72, 1, 20, 1, true),
        isBlue ? MATS.plumeCyan : MATS.plumeOrange
      );
      outerCone.rotation.x = Math.PI;
      outerCone.position.y = -0.5;
      plumeGroup.add(outerCone);

      const innerCone = new THREE.Mesh(
        new THREE.ConeGeometry(R * 0.38, 0.68, 16, 1, true),
        isBlue ? MATS.plumeCoreWhite : MATS.plumeCoreYellow
      );
      innerCone.rotation.x = Math.PI;
      innerCone.position.y = -0.34;
      plumeGroup.add(innerCone);
    } else if (id === 'sep_vert') {
      const collar = makeShadowMesh(new THREE.CylinderGeometry(R * 0.98, R * 0.98, H * 0.9, 28), MATS.darkCarbon);
      inner.add(collar);
      const band = makeShadowMesh(new THREE.CylinderGeometry(R * 1.03, R * 1.03, H * 0.28, 28), MATS.hazardOrange);
      inner.add(band);
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        const strut = makeShadowMesh(new THREE.CylinderGeometry(0.08, 0.08, H * 0.95, 8), MATS.silverHull);
        strut.position.set(Math.cos(a) * R * 0.95, 0, Math.sin(a) * R * 0.95);
        inner.add(strut);
      }
    } else if (id === 'sep_rad' || id === 'sep_rad_3d') {
      // Radial Decoupler Pylon + Explosive Bolt Band + Pistons
      const dir = part.flipped ? 1 : -1;
      const pylon = makeShadowMesh(new THREE.BoxGeometry(W * 0.78, H * 0.88, W * 0.65), MATS.darkCarbon);
      inner.add(pylon);
      const boltBand = makeShadowMesh(new THREE.BoxGeometry(W * 0.22, H * 0.91, W * 0.72), MATS.hazardOrange);
      boltBand.position.x = dir * W * 0.22;
      inner.add(boltBand);
      for (const py of [-H * 0.3, H * 0.3]) {
        const piston = makeShadowMesh(new THREE.CylinderGeometry(0.11, 0.11, W * 0.95, 10), MATS.silverHull);
        piston.rotation.z = Math.PI / 2;
        piston.position.set(dir * W * 0.12, py, 0);
        inner.add(piston);
      }
      if (id === 'sep_rad_3d') {
        // Heavy-duty 3D wrap-around structural brackets & cross struts
        const brace = makeShadowMesh(new THREE.BoxGeometry(W * 0.4, H * 0.96, W * 1.1), MATS.gunmetal);
        brace.position.x = -dir * W * 0.28;
        inner.add(brace);
        for (const sz of [-W * 0.42, W * 0.42]) {
          const diag = makeShadowMesh(new THREE.BoxGeometry(W * 0.9, 0.16, 0.16), MATS.silverHull);
          diag.position.set(0, 0, sz);
          diag.rotation.z = dir * 0.55;
          inner.add(diag);
        }
      }
    } else if (id === 'wing_fin' || id === 'wing_delta') {
      const span = id === 'wing_delta' ? W * 1.35 : W * 1.55;
      const rootChord = H * 0.94;
      const tipChord = id === 'wing_delta' ? H * 0.18 : H * 0.36;
      const sweepBack = id === 'wing_delta' ? H * 0.74 : H * 0.54;
      const thick = id === 'wing_delta' ? 0.24 : 0.16;

      const wingPivot = new THREE.Group();
      // In local part space, extend outward from inner attachment edge toward +X (mirrored if !flipped)
      const dir = part.flipped ? 1 : -1;
      wingPivot.scale.x = dir;
      wingPivot.position.x = -dir * (W * 0.45);
      inner.add(wingPivot);

      const wingGeo = createAirfoilExtrude(span, rootChord, tipChord, sweepBack, thick, 0.04);
      const wingMesh = makeShadowMesh(wingGeo, MATS.whiteHull);
      wingPivot.add(wingMesh);

      if (id === 'wing_delta') {
        // Charcoal-black TPS thermal tile shield underside
        const tpsGeo = createAirfoilExtrude(span * 0.96, rootChord * 0.94, tipChord * 0.92, sweepBack * 0.96, 0.07, 0.02);
        const tpsMesh = makeShadowMesh(tpsGeo, MATS.tpsTiles);
        tpsMesh.position.z = -thick * 0.58;
        wingPivot.add(tpsMesh);
      }

      // Dark carbon leading edge spar
      const leLen = Math.hypot(span, sweepBack);
      const leAng = Math.atan2(-sweepBack, span);
      const leBar = makeShadowMesh(new THREE.CylinderGeometry(thick * 0.55, thick * 0.45, leLen, 10), MATS.darkCarbon);
      leBar.rotation.z = leAng - Math.PI / 2;
      leBar.position.set(span * 0.5, rootChord * 0.5 - sweepBack * 0.5, 0);
      wingPivot.add(leBar);

      // Animated trailing-edge control elevon / flap
      const elevonPivot = new THREE.Group();
      elevonPivot.position.set(span * 0.48, -rootChord * 0.48, 0);
      wingPivot.add(elevonPivot);
      root.userData.elevonPivot = elevonPivot;

      const elevon = makeShadowMesh(
        new THREE.BoxGeometry(span * 0.78, id === 'wing_delta' ? 0.65 : 0.45, thick * 0.85),
        MATS.darkCarbon
      );
      elevon.position.y = -0.25;
      elevonPivot.add(elevon);
    } else if (id === 'heat_shield') {
      const domeGeo = new THREE.SphereGeometry(R * 1.18, 28, 14, 0, Math.PI * 2, Math.PI * 0.65, Math.PI * 0.35);
      const glowMat = new THREE.MeshStandardMaterial({
        color: 0x78350f, roughness: 0.78, metalness: 0.12,
        emissive: 0x000000, emissiveIntensity: 0
      });
      root.userData.heatGlowMat = glowMat;
      const dome = makeShadowMesh(domeGeo, glowMat);
      dome.position.y = H * 0.32;
      dome.scale.set(1, 0.68, 1);
      inner.add(dome);
      const rim = makeShadowMesh(new THREE.TorusGeometry(R * 1.0, 0.14, 10, 28), MATS.darkCarbon);
      rim.rotation.x = Math.PI / 2;
      rim.position.y = -H * 0.1;
      inner.add(rim);
    } else if (id === 'landing_leg') {
      const dir = part.flipped ? 1 : -1;
      const pod = makeShadowMesh(new THREE.BoxGeometry(W * 0.65, H * 0.9, W * 0.65), MATS.darkCarbon);
      inner.add(pod);
      const legPivot = new THREE.Group();
      legPivot.position.set(0, -H * 0.32, 0);
      inner.add(legPivot);
      root.userData.legPivot = legPivot;
      root.userData.legDir = dir;

      const strut = makeShadowMesh(new THREE.CylinderGeometry(0.14, 0.11, H * 1.08, 12), MATS.silverHull);
      strut.position.y = -H * 0.54;
      legPivot.add(strut);
      const foot = makeShadowMesh(new THREE.CylinderGeometry(0.36, 0.45, 0.18, 12), MATS.darkCarbon);
      foot.position.y = -H * 1.08;
      legPivot.add(foot);
    } else if (id === 'gear_nose' || id === 'gear_main') {
      const isNose = id === 'gear_nose';
      // Streamlined wheel-well bay pod with TPS belly fairing
      const podW = isNose ? W * 0.88 : W * 0.54;
      const podD = isNose ? W * 0.95 : W * 0.65;
      const pod = makeShadowMesh(new THREE.BoxGeometry(podW, H * 0.72, podD), MATS.whiteHull);
      inner.add(pod);
      const podNose = makeShadowMesh(new THREE.ConeGeometry(podW * 0.54, H * 0.26, 14), MATS.tpsTiles);
      podNose.position.y = H * 0.46;
      inner.add(podNose);
      const podTail = makeShadowMesh(new THREE.ConeGeometry(podW * 0.54, H * 0.24, 14), MATS.darkCarbon);
      podTail.rotation.x = Math.PI;
      podTail.position.y = -H * 0.45;
      inner.add(podTail);

      // Twin hinged gear bay doors along -Z belly (hinged at outer bay edges)
      const doorW = podW * 0.46;
      const doorLGeo = new THREE.BoxGeometry(doorW, H * 0.68, 0.08);
      doorLGeo.translate(doorW * 0.5, 0, 0);
      const doorL = makeShadowMesh(doorLGeo, MATS.tpsTiles);
      doorL.position.set(-podW * 0.47, 0, -podD * 0.52);
      inner.add(doorL);
      const doorRGeo = new THREE.BoxGeometry(doorW, H * 0.68, 0.08);
      doorRGeo.translate(-doorW * 0.5, 0, 0);
      const doorR = makeShadowMesh(doorRGeo, MATS.tpsTiles);
      doorR.position.set(podW * 0.47, 0, -podD * 0.52);
      inner.add(doorR);
      root.userData.gearDoors = [doorL, doorR];

      // Retractable chrome oleo shock strut & dual aircraft bogie wheels
      const gearPivot = new THREE.Group();
      gearPivot.position.set(0, isNose ? H * 0.12 : H * 0.06, -podD * 0.15);
      inner.add(gearPivot);
      root.userData.gearPivot = gearPivot;

      const strutLen = isNose ? 3.1 : 3.0;
      const strutR = isNose ? 0.12 : 0.16;
      root.userData.gearStrutLen = strutLen;

      // Upper oleo cylinder along -Z
      const upperStrut = makeShadowMesh(new THREE.CylinderGeometry(strutR * 1.25, strutR * 1.1, strutLen * 0.58, 12), MATS.whiteHull);
      upperStrut.rotation.x = Math.PI / 2;
      upperStrut.position.z = -strutLen * 0.28;
      gearPivot.add(upperStrut);

      // Diagonal hydraulic drag brace
      const brace = makeShadowMesh(new THREE.CylinderGeometry(strutR * 0.55, strutR * 0.55, strutLen * 0.72, 8), MATS.gunmetal);
      brace.rotation.x = Math.PI / 2 - 0.55;
      brace.position.set(0, -H * 0.18, -strutLen * 0.34);
      gearPivot.add(brace);

      // Landing spotlight on nose gear
      if (isNose) {
        const lamp = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.18, 0.16, 12), MATS.ledCyan);
        lamp.position.set(0, 0.16, -strutLen * 0.45);
        gearPivot.add(lamp);
      }

      // Lower chrome shock piston + dual wheel bogie
      const gearWheelPivot = new THREE.Group();
      gearWheelPivot.position.z = -strutLen;
      gearPivot.add(gearWheelPivot);
      root.userData.gearWheelPivot = gearWheelPivot;

      const piston = makeShadowMesh(new THREE.CylinderGeometry(strutR * 0.8, strutR * 0.8, strutLen * 0.52, 12), MATS.silverHull);
      piston.rotation.x = Math.PI / 2;
      piston.position.z = strutLen * 0.24;
      gearWheelPivot.add(piston);

      const tireR = isNose ? 0.52 : 0.74;
      const axleSpread = isNose ? 0.26 : 0.42;
      const axle = makeShadowMesh(new THREE.CylinderGeometry(strutR * 0.62, strutR * 0.62, axleSpread * 2.35, 10), MATS.darkSteel);
      axle.rotation.z = Math.PI / 2;
      gearWheelPivot.add(axle);

      for (const sx of [-axleSpread, axleSpread]) {
        const tire = makeShadowMesh(new THREE.TorusGeometry(tireR * 0.72, tireR * 0.30, 12, 22), MATS.rubberTire);
        tire.rotation.y = Math.PI / 2;
        tire.position.x = sx;
        gearWheelPivot.add(tire);
        const hub = makeShadowMesh(new THREE.CylinderGeometry(tireR * 0.50, tireR * 0.50, tireR * 0.42, 14), MATS.silverHull);
        hub.rotation.z = Math.PI / 2;
        hub.position.x = sx;
        gearWheelPivot.add(hub);
        const brake = makeShadowMesh(new THREE.CylinderGeometry(tireR * 0.34, tireR * 0.34, tireR * 0.46, 10), MATS.darkCarbon);
        brake.rotation.z = Math.PI / 2;
        brake.position.x = sx;
        gearWheelPivot.add(brake);
      }
    } else if (id === 'wheel_sm' || id === 'wheel_lg') {
      const arm = makeShadowMesh(new THREE.BoxGeometry(W * 0.42, H * 0.48, W * 0.36), MATS.gunmetal);
      arm.position.y = H * 0.16;
      inner.add(arm);
      const wheelPivot = new THREE.Group();
      wheelPivot.position.y = -H * 0.18;
      inner.add(wheelPivot);
      root.userData.wheelPivot = wheelPivot;
      root.userData.wheelBaseY = -H * 0.18;

      const tireR = W * 0.42;
      const tire = makeShadowMesh(new THREE.TorusGeometry(tireR * 0.74, tireR * 0.28, 14, 24), MATS.rubberTire);
      wheelPivot.add(tire);
      const hub = makeShadowMesh(new THREE.CylinderGeometry(tireR * 0.54, tireR * 0.54, tireR * 0.45, 16), MATS.silverHull);
      hub.rotation.x = Math.PI / 2;
      wheelPivot.add(hub);
      const spoke = makeShadowMesh(new THREE.BoxGeometry(tireR * 0.92, 0.12, tireR * 0.5), MATS.darkCarbon);
      wheelPivot.add(spoke);
    } else if (id === 'solar_panel') {
      const dir = part.flipped ? 1 : -1;
      const housing = makeShadowMesh(new THREE.BoxGeometry(W * 0.62, H * 0.92, W * 0.62), MATS.whiteHull);
      inner.add(housing);
      const solarRoot = new THREE.Group();
      solarRoot.position.set(dir * W * 0.32, 0, 0);
      solarRoot.visible = false;
      inner.add(solarRoot);
      root.userData.solarRoot = solarRoot;
      root.userData.solarDir = dir;

      const seg1 = makeShadowMesh(new THREE.BoxGeometry(3.8, H * 0.72, 0.08), MATS.solarBlue);
      seg1.position.x = dir * 1.9;
      solarRoot.add(seg1);
      const seg2 = makeShadowMesh(new THREE.BoxGeometry(3.8, H * 0.72, 0.08), MATS.solarBlue);
      seg2.position.x = dir * 5.8;
      solarRoot.add(seg2);
      const hinge = makeShadowMesh(new THREE.CylinderGeometry(0.08, 0.08, H * 0.76, 8), MATS.silverHull);
      hinge.position.x = dir * 3.85;
      solarRoot.add(hinge);
    } else if (id === 'parachute') {
      const can = makeShadowMesh(new THREE.CylinderGeometry(R * 0.88, R * 0.95, H * 0.88, 20), MATS.chuteRed);
      inner.add(can);
      const cap = makeShadowMesh(new THREE.CylinderGeometry(R * 0.72, R * 0.88, H * 0.2, 20), MATS.whiteHull);
      cap.position.y = H * 0.44;
      inner.add(cap);

      const chuteGroup = new THREE.Group();
      chuteGroup.position.y = H * 0.48;
      chuteGroup.visible = false;
      inner.add(chuteGroup);
      root.userData.chuteGroup = chuteGroup;

      const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.5), MATS.chuteRed);
      dome.position.y = 1.15;
      chuteGroup.add(dome);
      const rimBand = new THREE.Mesh(new THREE.CylinderGeometry(1.015, 1.015, 0.18, 20, 1, true), MATS.chuteWhite);
      rimBand.position.y = 1.15;
      chuteGroup.add(rimBand);
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
        const cable = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 1.4, 6), MATS.cable);
        cable.position.set(Math.cos(a) * 0.45, 0.58, Math.sin(a) * 0.45);
        cable.rotation.z = -Math.cos(a) * 0.62;
        cable.rotation.x = Math.sin(a) * 0.62;
        chuteGroup.add(cable);
      }
    }

    return root;
  }

  function syncVesselGroupMeshes(vesselGroup, parts, comCx = 0, comCy = 0) {
    if (!vesselGroup.userData.partMap) vesselGroup.userData.partMap = new Map();
    const map = vesselGroup.userData.partMap;
    const activeUids = new Set(parts.map(p => p.uid));

    const cleanupMeshMaterials = m => {
      if (!m) return;
      m.traverse(ch => {
        if (partHoverTint.has(ch)) {
          const hm = partHoverTint.get(ch);
          if (hm && hm.dispose) hm.dispose();
          partHoverTint.delete(ch);
        }
        if (ch.userData && ch.userData._heatMat) {
          if (ch.userData._heatMat.dispose) ch.userData._heatMat.dispose();
          ch.userData._heatMat = null;
        }
      });
    };

    for (const [uid, mesh] of map.entries()) {
      if (!activeUids.has(uid)) {
        cleanupMeshMaterials(mesh);
        vesselGroup.remove(mesh);
        map.delete(uid);
      }
    }

    parts.forEach(p => {
      let mesh = map.get(p.uid);
      if (!mesh || mesh.userData.typeId !== p.typeId || mesh.userData.flipped !== p.flipped) {
        if (mesh) {
          cleanupMeshMaterials(mesh);
          vesselGroup.remove(mesh);
        }
        mesh = buildPartMesh3D(p);
        mesh.userData.flipped = p.flipped;
        map.set(p.uid, mesh);
        vesselGroup.add(mesh);
      }
      mesh.position.set(
        p.gx * M_PER_GRID - comCx,
        -(p.gy * M_PER_GRID - comCy),
        (p.gz || 0) * M_PER_GRID
      );
      mesh.rotation.y = p.rotY || 0;
    });
  }

  function animatePartMeshes(vesselGroup, parts, throttle, aeroSteer, isVab) {
    const map = vesselGroup.userData.partMap;
    if (!map) return;

    parts.forEach(p => {
      const mesh = map.get(p.uid);
      if (!mesh) return;

      // Hover highlight in VAB / Stage Stack + Per-part emissive thermal glow (>650 K)
      const isHovered = state.hoveredPartUid === p.uid;
      const partTemp = isVab ? 300 : (p.temp || 300);
      const heatRatio = !isVab && partTemp > 650 ? Math.min(1, Math.pow((partTemp - 650) / 600, 0.75)) : 0;
      const pg = mesh.userData.plumeGroup;
      const cg = mesh.userData.chuteGroup;

      mesh.traverse(ch => {
        if (!ch.isMesh || !ch.material) return;
        if (pg && (ch === pg || ch.parent === pg)) return;
        if (cg && (ch === cg || ch.parent === cg)) return;
        if (ch.material === MATS.ledCyan || ch.material === MATS.ledGreen) return;
        if (mesh.userData.heatGlowMat && ch.material === mesh.userData.heatGlowMat) return;
        if (!ch.userData._origMat) ch.userData._origMat = ch.material;

        if (isHovered) {
          if (!partHoverTint.has(ch)) {
            const hm = ch.userData._origMat.clone();
            if (hm.emissive) { hm.emissive.setHex(0x0284c7); hm.emissiveIntensity = 0.8; }
            partHoverTint.set(ch, hm);
          }
          ch.material = partHoverTint.get(ch);
        } else {
          if (partHoverTint.has(ch)) {
            const hm = partHoverTint.get(ch);
            if (hm && hm.dispose) hm.dispose();
            partHoverTint.delete(ch);
          }
          if (heatRatio > 0.005) {
            if (!ch.userData._heatMat) {
              ch.userData._heatMat = ch.userData._origMat.clone();
            }
            if (ch.userData._heatMat.emissive) {
              ch.userData._heatMat.emissive.setRGB(1.0, 0.24, 0.02);
              ch.userData._heatMat.emissiveIntensity = 0.25 + heatRatio * 2.4;
            }
            ch.material = ch.userData._heatMat;
          } else if (ch.material !== ch.userData._origMat) {
            ch.material = ch.userData._origMat;
          }
        }
      });

      // Engine gimbal + plume (matches physics torque direction cleanly)
      if (mesh.userData.nozzlePivot) {
        mesh.userData.nozzlePivot.rotation.z = (p.gimbal || 0);
      }
      if (pg) {
        if (!isVab && p.thrusting && throttle > 0.01) {
          pg.visible = true;
          const def = PARTS[p.typeId];
          const len = (3.4 + Math.random() * 2.4) * throttle * (def.w * (p.typeId === 'eng_frontier' ? 0.95 : 0.72));
          pg.scale.set(0.85 + Math.random() * 0.25, len, 0.85 + Math.random() * 0.25);
        } else {
          pg.visible = false;
        }
      }

      // Wing elevon deflection
      if (mesh.userData.elevonPivot) {
        const target = isVab ? 0 : (p.elevon || (aeroSteer * 0.4));
        mesh.userData.elevonPivot.rotation.x = target;
      }

      // Landing leg swing
      if (mesh.userData.legPivot) {
        const ext = isVab ? 0 : (p.legExt || 0);
        const dir = mesh.userData.legDir || 1;
        mesh.userData.legPivot.rotation.z = dir * (0.18 + ext * 0.68);
      }

      // Retractable airplane landing gear animation (bay doors + oleo swing + dual tire roll)
      if (mesh.userData.gearPivot) {
        const ext = isVab ? 0.92 : (p.legExt || 0);
        const doors = mesh.userData.gearDoors;
        if (doors) {
          doors[0].rotation.y = -1.32 * ext;
          doors[1].rotation.y = 1.32 * ext;
        }
        mesh.userData.gearPivot.visible = ext > 0.03;
        mesh.userData.gearPivot.rotation.x = (1 - ext) * -1.38;
        mesh.userData.gearPivot.scale.setScalar(0.32 + 0.68 * ext);
        if (mesh.userData.gearWheelPivot) {
          mesh.userData.gearWheelPivot.position.z = -mesh.userData.gearStrutLen + (p.wheelComp || 0);
          mesh.userData.gearWheelPivot.rotation.x = (p.wheelSpin || 0);
        }
      }

      // Rover wheel compression & spin
      if (mesh.userData.wheelPivot) {
        mesh.userData.wheelPivot.position.y = mesh.userData.wheelBaseY + (p.wheelComp || 0);
        mesh.userData.wheelPivot.rotation.z = p.wheelSpin || 0;
      }

      // Solar panel unfold
      if (mesh.userData.solarRoot) {
        const ext = isVab ? 0.35 : (p.solarExt || 0);
        mesh.userData.solarRoot.visible = ext > 0.04;
        mesh.userData.solarRoot.scale.x = Math.max(0.05, ext);
      }

      // Parachute canopy deployment
      if (cg) {
        if (!isVab && (p.chuteState === 1 || p.chuteState === 2)) {
          cg.visible = true;
          const s = p.chuteState === 2 ? 7.6 : 3.4;
          cg.scale.set(s, s * 0.92, s);
        } else {
          cg.visible = false;
        }
      }

      // Heat shield dynamic reentry glow (starts slightly earlier at 650K)
      if (mesh.userData.heatGlowMat) {
        const glow = Math.max(0, Math.min(1, (partTemp - 650) / 1400));
        mesh.userData.heatGlowMat.emissive.setRGB(glow, glow * 0.28, glow * 0.03);
        mesh.userData.heatGlowMat.emissiveIntensity = glow * 2.4;
      }
    });
  }

  // ==================== PROCEDURAL PLANET TEXTURES ====================
  function getPlanetTexture(body) {
    if (planetTexCache.has(body.id)) return planetTexCache.get(body.id);
    const cv = document.createElement('canvas');
    cv.width = 512; cv.height = 256;
    const c = cv.getContext('2d');

    c.fillStyle = body.color;
    c.fillRect(0, 0, 512, 256);

    // Deterministic seeded noise per body
    let seed = 0;
    for (let i = 0; i < body.id.length; i++) seed = (seed * 31 + body.id.charCodeAt(i)) >>> 0;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };

    if (body.id === 'earth') {
      c.fillStyle = '#1e3a8a';
      c.fillRect(0, 0, 512, 256);
      c.fillStyle = body.color2;
      for (let i = 0; i < 42; i++) {
        c.beginPath();
        c.ellipse(rand() * 512, 30 + rand() * 196, 18 + rand() * 44, 10 + rand() * 24, rand() * Math.PI, 0, Math.PI * 2);
        c.fill();
      }
      c.fillStyle = '#f8fafc';
      c.fillRect(0, 0, 512, 18);
      c.fillRect(0, 238, 512, 18);
      c.fillStyle = 'rgba(255,255,255,0.28)';
      for (let i = 0; i < 36; i++) {
        c.fillRect(rand() * 460, 25 + rand() * 200, 30 + rand() * 80, 4 + rand() * 8);
      }
    } else if (body.id === 'jupiter' || body.id === 'saturn' || body.id === 'uranus' || body.id === 'neptune' || body.id === 'venus' || body.id === 'titan') {
      for (let y = 0; y < 256; y += 6) {
        c.fillStyle = y % 12 === 0 ? body.color2 : body.color;
        c.globalAlpha = 0.25 + rand() * 0.45;
        c.fillRect(0, y, 512, 5 + rand() * 6);
      }
      c.globalAlpha = 1;
      if (body.id === 'jupiter') {
        c.fillStyle = '#b91c1c';
        c.beginPath(); c.ellipse(290, 154, 24, 14, 0, 0, Math.PI * 2); c.fill();
      }
    } else if (body.id === 'sun') {
      c.fillStyle = '#f97316';
      for (let i = 0; i < 120; i++) {
        c.globalAlpha = 0.22;
        c.beginPath(); c.arc(rand() * 512, rand() * 256, 6 + rand() * 22, 0, Math.PI * 2); c.fill();
      }
      c.globalAlpha = 1;
    } else {
      // Rocky/cratered/icy worlds
      for (let i = 0; i < 60; i++) {
        c.fillStyle = body.color2;
        c.globalAlpha = 0.2 + rand() * 0.35;
        const r = 3 + rand() * 18;
        c.beginPath(); c.arc(rand() * 512, rand() * 256, r, 0, Math.PI * 2); c.fill();
      }
      c.globalAlpha = 1;
      if (body.id === 'mars') {
        c.fillStyle = '#f8fafc';
        c.fillRect(0, 0, 512, 14);
        c.fillRect(0, 242, 512, 14);
      }
    }

    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    planetTexCache.set(body.id, tex);
    return tex;
  }

  function createAtmosphereShaderMat(colorStr) {
    const col = new THREE.Color();
    const m = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (m) col.setRGB(Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255);
    else col.setHex(0x60a5fa);

    return new THREE.ShaderMaterial({
      uniforms: { glowColor: { value: col } },
      vertexShader: `
        varying vec3 vNormal;
        varying vec3 vViewPos;
        void main() {
          vNormal = normalize(normalMatrix * normal);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vViewPos = -mv.xyz;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        uniform vec3 glowColor;
        varying vec3 vNormal;
        varying vec3 vViewPos;
        void main() {
          vec3 viewDir = normalize(vViewPos);
          float rim = pow(1.0 - abs(dot(viewDir, vNormal)), 2.6);
          gl_FragColor = vec4(glowColor, rim * 0.85);
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.BackSide
    });
  }

  function buildBodyMeshGroup(body, unitRadius = true) {
    const grp = new THREE.Group();
    const tex = getPlanetTexture(body);
    const mat = body.id === 'sun'
      ? new THREE.MeshBasicMaterial({ map: tex, color: 0xfff3b0 })
      : new THREE.MeshStandardMaterial({ map: tex, roughness: 0.82, metalness: 0.05 });

    const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 28), mat);
    sphere.receiveShadow = !isSoftwareGl && body.id !== 'sun';
    grp.add(sphere);

    if (body.atmosphere) {
      const atmoR = 1 + (body.atmosphere.height / body.radius) * 1.15;
      const atmo = new THREE.Mesh(
        new THREE.SphereGeometry(atmoR, 36, 24),
        createAtmosphereShaderMat(body.atmosphere.color)
      );
      grp.add(atmo);
    } else if (body.id === 'sun') {
      const corona = new THREE.Mesh(
        new THREE.SphereGeometry(1.18, 32, 24),
        createAtmosphereShaderMat('rgba(253, 224, 71, 0.8)')
      );
      grp.add(corona);
    }

    if (body.rings) {
      const inner = body.rings.inner / body.radius;
      const outer = body.rings.outer / body.radius;
      const ringGeo = new THREE.RingGeometry(inner, outer, 64);
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0xead6a5, transparent: true, opacity: 0.52,
        side: THREE.DoubleSide, depthWrite: false
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.rotation.x = Math.PI / 2 - 0.32;
      ring.rotation.y = 0.25;
      grp.add(ring);
    }

    if (!unitRadius) grp.scale.setScalar(body.radius);
    return grp;
  }

  // ==================== SCENE SETUPS ====================
  function setupVabScene() {
    vabRoot = new THREE.Group();
    scene.add(vabRoot);

    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x1e293b, 0.95);
    vabRoot.add(hemi);

    const key = new THREE.DirectionalLight(0xfff7ed, 1.85);
    key.position.set(22, 34, 36);
    key.castShadow = !isSoftwareGl;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.left = -35; key.shadow.camera.right = 35;
    key.shadow.camera.top = 35; key.shadow.camera.bottom = -35;
    key.shadow.bias = -0.0005;
    vabRoot.add(key);

    const rim = new THREE.DirectionalLight(0x60a5fa, 0.75);
    rim.position.set(-24, 16, -26);
    vabRoot.add(rim);

    // 3D Snap Grid Plane on Z = 0
    vabGridGroup = new THREE.Group();
    const grid = new THREE.GridHelper(64, 32, 0x3b82f6, 0x1e293b);
    grid.rotation.x = Math.PI / 2;
    grid.material.transparent = true;
    grid.material.opacity = 0.45;
    grid.material.depthWrite = false;
    vabGridGroup.add(grid);

    // Center symmetry axis line on X = 0, Z = 0
    const axisGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, -34, 0.05),
      new THREE.Vector3(0, 34, 0.05)
    ]);
    vabGridGroup.add(new THREE.Line(axisGeo, new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.8 })));

    // Hangar floor platform below rocket
    const floor = new THREE.Mesh(
      new THREE.CylinderGeometry(28, 30, 0.8, 36),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.75, metalness: 0.3 })
    );
    floor.position.y = -32.4;
    floor.receiveShadow = !isSoftwareGl;
    vabGridGroup.add(floor);
    vabRoot.add(vabGridGroup);

    vabVesselGroup = new THREE.Group();
    vabRoot.add(vabVesselGroup);
  }

  function setupFlightScene() {
    flightRoot = new THREE.Group();
    flightRoot.visible = false;
    scene.add(flightRoot);

    // 3D Starfield Dome
    const starCount = 2200;
    const starPos = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      const u = Math.random(), v = Math.random();
      const theta = 2 * Math.PI * u;
      const phi = Math.acos(2 * v - 1);
      const r = 140000;
      starPos[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      starPos[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
      starPos[i * 3 + 2] = r * Math.cos(phi);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    starsMat = new THREE.PointsMaterial({ color: 0xffffff, size: 220, sizeAttenuation: true, transparent: true, opacity: 0.9 });
    starsPoints = new THREE.Points(starGeo, starsMat);
    starsPoints.frustumCulled = false;
    flightRoot.add(starsPoints);

    // Space fill & dynamic sunlight
    flightRoot.add(new THREE.HemisphereLight(0x93c5fd, 0x1e293b, 0.58));
    flightSunLight = new THREE.DirectionalLight(0xfffbeb, 2.3);
    flightSunLight.position.set(120, 140, 80);
    flightSunLight.castShadow = !isSoftwareGl;
    flightSunLight.shadow.mapSize.set(1024, 1024);
    flightSunLight.shadow.camera.left = -48; flightSunLight.shadow.camera.right = 48;
    flightSunLight.shadow.camera.top = 48; flightSunLight.shadow.camera.bottom = -48;
    flightSunLight.shadow.camera.near = 10; flightSunLight.shadow.camera.far = 350;
    flightSunLight.shadow.bias = -0.0005;
    flightRoot.add(flightSunLight);

    flightHorizonGroup = new THREE.Group();
    flightRoot.add(flightHorizonGroup);

    // Curved 3D Terrain Ribbon (64 arc segs x 18 Z segs)
    const arcSegs = 64, zSegs = 16;
    const tGeo = new THREE.BufferGeometry();
    const verts = new Float32Array((arcSegs + 1) * (zSegs + 1) * 3);
    const cols = new Float32Array((arcSegs + 1) * (zSegs + 1) * 3);
    const indices = [];
    for (let iz = 0; iz < zSegs; iz++) {
      for (let ia = 0; ia < arcSegs; ia++) {
        const a = iz * (arcSegs + 1) + ia;
        const b = a + 1;
        const c = a + (arcSegs + 1);
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    tGeo.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    tGeo.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    tGeo.setIndex(indices);
    terrainMesh = new THREE.Mesh(tGeo, new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.9, metalness: 0.04, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1
    }));
    terrainMesh.receiveShadow = !isSoftwareGl;
    terrainMesh.frustumCulled = false;
    flightHorizonGroup.add(terrainMesh);

    // Earth Launchpad & Curved 1,400 m Runway Complex
    launchpadGroup = new THREE.Group();
    const padDeck = makeShadowMesh(new THREE.BoxGeometry(36, 1.4, 24), MATS.darkCarbon);
    padDeck.position.set(0, -0.62, 0);
    launchpadGroup.add(padDeck);
    const padStripe = makeShadowMesh(new THREE.BoxGeometry(32, 0.14, 6), MATS.hazardOrange);
    padStripe.position.set(0, 0.14, 8);
    launchpadGroup.add(padStripe);
    const tower = makeShadowMesh(new THREE.BoxGeometry(3.2, 46, 3.2), MATS.gunmetal);
    tower.position.set(-14, 23, -5);
    launchpadGroup.add(tower);

    const earthR = BODY_MAP['earth'].radius;
    const rwyStart = 22;
    const segLen = 100;
    for (let sIdx = 0; sIdx < 14; sIdx++) {
      const cxDist = rwyStart + (sIdx + 0.5) * segLen;
      const cAng = Math.PI / 2 - cxDist / earthR;
      const segGrp = new THREE.Group();
      segGrp.position.set(Math.cos(cAng) * earthR, Math.sin(cAng) * earthR - earthR, 0);
      segGrp.rotation.z = cAng - Math.PI / 2;

      const asphalt = makeShadowMesh(new THREE.BoxGeometry(segLen + 0.4, 0.45, 26), MATS.darkCarbon);
      asphalt.position.y = -0.18;
      segGrp.add(asphalt);

      for (const ez of [-12.2, 12.2]) {
        const edge = new THREE.Mesh(new THREE.BoxGeometry(segLen, 0.08, 0.55), MATS.goldFoil);
        edge.position.set(0, 0.06, ez);
        segGrp.add(edge);
      }
      for (const dxDash of [-32, -10, 12, 34]) {
        const dash = new THREE.Mesh(new THREE.BoxGeometry(11, 0.08, 0.75), MATS.whiteHull);
        dash.position.set(dxDash, 0.07, 0);
        segGrp.add(dash);
      }
      if (sIdx === 0 || sIdx === 13) {
        for (let tz = -9; tz <= 9; tz += 3) {
          const bar = new THREE.Mesh(new THREE.BoxGeometry(10, 0.08, 1.3), MATS.whiteHull);
          bar.position.set(sIdx === 0 ? -38 : 38, 0.08, tz);
          segGrp.add(bar);
        }
      }
      launchpadGroup.add(segGrp);
    }
    flightHorizonGroup.add(launchpadGroup);

    // Active Rocket Container & Debris
    rocketGroup = new THREE.Group();
    rocketGroup.rotation.order = 'ZYX';
    shipGroup = rocketGroup;
    flightHorizonGroup.add(rocketGroup);

    debrisRootGroup = new THREE.Group();
    flightHorizonGroup.add(debrisRootGroup);

    // 3D Reentry Shockwave Plasma Cones (3 layered additive shells: orange, yellow, white core)
    reentryGroup = new THREE.Group();
    reentryGroup.visible = false;
    reentryBowHolder = new THREE.Group();
    reentryGroup.add(reentryBowHolder);

    reentryShaderMat = new THREE.ShaderMaterial({
      uniforms: { time: { value: 0 }, intensity: { value: 0 } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform float time;
        uniform float intensity;
        varying vec2 vUv;
        void main() {
          float wave = 0.74 + 0.26 * sin(vUv.y * 28.0 - time * 26.0 + vUv.x * 12.0);
          float fade = smoothstep(0.0, 0.08, vUv.y) * smoothstep(1.0, 0.12, vUv.y);
          vec3 hot = mix(vec3(1.0, 0.32, 0.03), vec3(1.0, 0.97, 0.84), pow(1.0 - vUv.y, 1.45));
          gl_FragColor = vec4(hot * wave, fade * intensity * 0.95);
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide
    });
    reentryMidMat = new THREE.MeshBasicMaterial({
      color: 0xfbbf24, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    });
    reentryOuterMat = new THREE.MeshBasicMaterial({
      color: 0xf97316, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    });

    const makeBowLathe = (radMax, yTop, yLen) => {
      const pts = [];
      for (let i = 0; i <= 14; i++) {
        const t = i / 14;
        pts.push(new THREE.Vector2(0.15 + Math.pow(t, 0.56) * radMax, yTop - t * yLen));
      }
      return new THREE.LatheGeometry(pts, 28);
    };

    const innerCoreMesh = new THREE.Mesh(makeBowLathe(5.2, 4.2, 13.5), reentryShaderMat);
    const midShellMesh = new THREE.Mesh(makeBowLathe(7.4, 4.8, 17.5), reentryMidMat);
    const outerShellMesh = new THREE.Mesh(makeBowLathe(9.8, 5.4, 21.5), reentryOuterMat);
    const bowCap = new THREE.Mesh(
      new THREE.SphereGeometry(2.6, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.52),
      new THREE.MeshBasicMaterial({ color: 0xfffbeb, transparent: true, opacity: 0.85, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide })
    );
    bowCap.position.y = 2.6;
    bowCap.scale.set(1.15, 0.85, 1.15);
    reentryBowHolder.userData.bowCapMat = bowCap.material;
    reentryBowHolder.add(outerShellMesh, midShellMesh, innerCoreMesh, bowCap);
    flightHorizonGroup.add(reentryGroup);

    // Instanced 3D Particles
    particlesInstanced = new THREE.InstancedMesh(
      new THREE.SphereGeometry(0.5, 8, 8),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.88, blending: THREE.AdditiveBlending, depthWrite: false }),
      MAX_PARTICLES
    );
    particlesInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    particlesInstanced.frustumCulled = false;
    flightHorizonGroup.add(particlesInstanced);

    // 3D Tactical Direction Markers around Ship
    flightMarkersGroup = new THREE.Group();
    const ringGeo = new THREE.RingGeometry(15.5, 15.85, 48);
    const ringMesh = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.22, side: THREE.DoubleSide }));
    flightMarkersGroup.add(ringMesh);

    const velMarker = new THREE.Mesh(new THREE.ConeGeometry(0.9, 2.6, 12), new THREE.MeshBasicMaterial({ color: 0x38bdf8 }));
    velMarker.position.y = 17.5;
    const velHolder = new THREE.Group(); velHolder.add(velMarker);
    flightMarkersGroup.userData.velHolder = velHolder;
    flightMarkersGroup.add(velHolder);

    const retroMarker = new THREE.Mesh(new THREE.TorusGeometry(0.95, 0.16, 8, 18), new THREE.MeshBasicMaterial({ color: 0xfb7185 }));
    retroMarker.position.y = -17.5;
    velHolder.add(retroMarker);

    const burnMarker = new THREE.Mesh(new THREE.ConeGeometry(1.1, 3.0, 12), new THREE.MeshBasicMaterial({ color: 0xf59e0b }));
    burnMarker.position.y = 20.5;
    const burnHolder = new THREE.Group(); burnHolder.add(burnMarker);
    flightMarkersGroup.userData.burnHolder = burnHolder;
    flightMarkersGroup.add(burnHolder);

    flightHorizonGroup.add(flightMarkersGroup);
  }

  function setupMapScene() {
    mapRoot = new THREE.Group();
    mapRoot.visible = false;
    scene.add(mapRoot);

    mapRoot.add(new THREE.AmbientLight(0x94a3b8, 0.75));
    const mapSun = new THREE.PointLight(0xfffbeb, 2.2, 0, 0);
    mapRoot.userData.sunLight = mapSun;
    mapRoot.add(mapSun);

    mapGroup = new THREE.Group();
    mapRoot.add(mapGroup);

    BODIES.forEach(b => {
      const m = buildBodyMeshGroup(b, true);
      mapBodyMeshes.set(b.id, m);
      mapGroup.add(m);
    });

    mapLinesGroup = new THREE.Group();
    mapGroup.add(mapLinesGroup);

    mapShipMesh = new THREE.Mesh(
      new THREE.ConeGeometry(1.2, 3.2, 12),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8 })
    );
    mapGroup.add(mapShipMesh);
  }

  // ==================== RENDERING: VAB, FLIGHT, MAP ====================
  function renderBuildMode3D(realDt = 0.016) {
    vabRoot.visible = true;
    flightRoot.visible = false;
    mapRoot.visible = false;
    scene.background.setHex(0x090f1d);

    if (state.vabDirty) {
      syncVesselGroupMeshes(vabVesselGroup, state.vabParts, 0, 0);
      state.vabDirty = false;
    }
    animatePartMeshes(vabVesselGroup, state.vabParts, 0, 0, true);

    if (controls) {
      // Smooth WASD / Arrow keyboard panning in VAB
      let px = 0, py = 0;
      if (state.keys['KeyA'] || state.keys['ArrowLeft']) px -= 1;
      if (state.keys['KeyD'] || state.keys['ArrowRight']) px += 1;
      if (state.keys['KeyW'] || state.keys['ArrowUp']) py += 1;
      if (state.keys['KeyS'] || state.keys['ArrowDown']) py -= 1;
      if (px !== 0 || py !== 0) {
        const dist = camera.position.distanceTo(controls.target);
        const panSpd = Math.max(12, dist * 0.9) * Math.min(0.05, realDt || 0.016);
        _vec3A.setFromMatrixColumn(camera.matrixWorld, 0).multiplyScalar(px * panSpd);
        _vec3B.setFromMatrixColumn(camera.matrixWorld, 1).multiplyScalar(py * panSpd);
        _vec3C.copy(_vec3A).add(_vec3B);
        camera.position.add(_vec3C);
        controls.target.add(_vec3C);
      }
      controls.update();
    }
    renderer.render(scene, camera);
  }

  function updateTerrainMesh(body, s, upAng, alt) {
    if (!body.hasSurface || alt > 12000) {
      terrainMesh.visible = false;
      launchpadGroup.visible = false;
      return;
    }
    terrainMesh.visible = true;
    const arcSegs = 64, zSegs = 16;
    const spanDist = Math.min(28000, Math.max(2600, alt * 2.8 + 1800));
    const spanAng = Math.min(0.28, spanDist / body.radius);
    const halfZ = 220;

    const posAttr = terrainMesh.geometry.attributes.position;
    const colAttr = terrainMesh.geometry.attributes.color;
    const cBase = _colorA.set(body.color2);
    const cHigh = new THREE.Color(body.color);

    let idx = 0;
    for (let iz = 0; iz <= zSegs; iz++) {
      const zFrac = iz / zSegs;
      const z = (zFrac - 0.5) * 2 * halfZ;
      const zEdgeBoost = Math.pow(Math.abs(zFrac - 0.5) * 2, 2.2) * (body.id === 'earth' ? 14 : 26);

      for (let ia = 0; ia <= arcSegs; ia++) {
        const a = upAng - spanAng + (ia / arcSegs) * spanAng * 2;
        const skirtDrop = (ia === 0 || ia === arcSegs) ? -2800 : 0;
        const h = getTerrainHeight(body, a) + zEdgeBoost * (0.6 + 0.4 * Math.sin(a * 190 + iz * 1.7)) + skirtDrop;
        const pr = body.radius + h;
        const ox = Math.cos(a) * pr - s.rx;
        const oy = Math.sin(a) * pr - s.ry;
        posAttr.setXYZ(idx, ox, oy, z);
        const blend = Math.min(1, Math.max(0, h) / 120);
        colAttr.setXYZ(
          idx,
          THREE.MathUtils.lerp(cBase.r, cHigh.r, blend),
          THREE.MathUtils.lerp(cBase.g, cHigh.g, blend),
          THREE.MathUtils.lerp(cBase.b, cHigh.b, blend)
        );
        idx++;
      }
    }
    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    terrainMesh.geometry.computeVertexNormals();

    if (body.id === 'earth' && Math.abs(normAng(upAng - Math.PI / 2)) < 0.05) {
      launchpadGroup.visible = true;
      launchpadGroup.position.set(0 - s.rx, body.radius - s.ry, 0);
    } else {
      launchpadGroup.visible = false;
    }
  }

  function renderFlightMode3D(realDt) {
    const s = state.ship;
    if (!s) return;
    if (state.mapMode) {
      renderOrbitMap3D(realDt);
      return;
    }

    vabRoot.visible = false;
    flightRoot.visible = true;
    mapRoot.visible = false;

    const body = BODY_MAP[s.soiId];
    const r = Math.hypot(s.rx, s.ry);
    const alt = r - body.radius;

    // Sky color transition inside atmosphere
    let skyAlpha = 0;
    if (body.atmosphere && alt < body.atmosphere.height) {
      skyAlpha = Math.max(0, Math.min(1, 1 - alt / body.atmosphere.height));
    }
    _colorA.setHex(0x04070e);
    if (skyAlpha > 0.01) {
      const m = body.atmosphere.color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      const atmoC = m ? new THREE.Color(m[1] / 255, m[2] / 255, m[3] / 255) : new THREE.Color(0x3b82f6);
      _colorA.lerp(atmoC, skyAlpha * 0.72);
    }
    scene.background.copy(_colorA);
    starsMat.opacity = Math.max(0.05, 0.92 * (1 - skyAlpha * 0.9));

    // Align horizon up & keep stars fixed in inertial space
    const upAng = Math.atan2(s.ry, s.rx);
    flightHorizonGroup.rotation.z = Math.PI / 2 - upAng;
    starsPoints.rotation.z = Math.PI / 2 - upAng;

    // Floating-Origin Planet Sphere (with proportional distance scaling when > 80 km)
    for (const [bid, mesh] of planetMeshCache.entries()) mesh.visible = (bid === body.id);
    let pMesh = planetMeshCache.get(body.id);
    if (!pMesh) {
      pMesh = buildBodyMeshGroup(body, true);
      planetMeshCache.set(body.id, pMesh);
      flightHorizonGroup.add(pMesh);
    }
    // Curved 3D Terrain
    updateTerrainMesh(body, s, upAng, alt);

    pMesh.visible = true;
    const dxP = -s.rx, dyP = -s.ry;
    const distP = Math.hypot(dxP, dyP) || 1;
    const kP = distP > 80000 ? 80000 / distP : 1;
    const surfShrink = terrainMesh.visible ? 0.985 : 1.0;
    pMesh.position.set(dxP * kP, dyP * kP, 0);
    pMesh.scale.setScalar(body.radius * kP * surfShrink);

    // Dynamic sunlight direction from Sun
    const bWorld = getBodyWorldState(body, state.simTime);
    const sunDx = -(bWorld.x + s.rx), sunDy = -(bWorld.y + s.ry);
    const sunLen = Math.hypot(sunDx, sunDy) || 1;
    const rotH = Math.PI / 2 - upAng;
    const sunX = (sunDx / sunLen) * Math.cos(rotH) - (sunDy / sunLen) * Math.sin(rotH);
    const sunY = (sunDx / sunLen) * Math.sin(rotH) + (sunDy / sunLen) * Math.cos(rotH);
    flightSunLight.position.set(sunX * 160 + 20, sunY * 160 + 35, 95);

    // Player Ship at Floating Origin (0, 0, 0) inside rocketGroup
    const sCom = getVesselMassAndCoM(s);
    if (state.shipDirty) {
      if (s) s.cacheVer = (s.cacheVer || 0) + 1;
      syncVesselGroupMeshes(rocketGroup, s.parts, sCom.cx, sCom.cy);
      state.shipDirty = false;
    } else {
      // Keep CoM offset smoothly accurate as fuel burns
      const map = rocketGroup.userData.partMap;
      if (map) {
        s.parts.forEach(p => {
          const pm = map.get(p.uid);
          if (pm) pm.position.set(p.gx * M_PER_GRID - sCom.cx, -(p.gy * M_PER_GRID - sCom.cy), (p.gz || 0) * M_PER_GRID);
        });
      }
    }
    rocketGroup.position.set(0, 0, 0);
    rocketGroup.rotation.order = 'ZYX';
    rocketGroup.rotation.z = s.angle - Math.PI / 2;
    rocketGroup.rotation.y = s.rollAngle || 0;
    animatePartMeshes(rocketGroup, s.parts, state.throttle, s.aeroSteer || 0, false);

    // Debris Vessels
    const activeDebSet = new Set(state.debris);
    for (let i = debrisRootGroup.children.length - 1; i >= 0; i--) {
      const dg = debrisRootGroup.children[i];
      if (!activeDebSet.has(dg.userData.debRef)) debrisRootGroup.remove(dg);
    }
    state.debris.forEach(deb => {
      if (deb.soiId !== s.soiId) return;
      let dg = debrisRootGroup.children.find(c => c.userData.debRef === deb);
      if (!dg) {
        dg = new THREE.Group();
        dg.userData.debRef = deb;
        dg.rotation.order = 'ZXY';
        debrisRootGroup.add(dg);
      }
      const dCom = getVesselMassAndCoM(deb);
      syncVesselGroupMeshes(dg, deb.parts, dCom.cx, dCom.cy);
      dg.position.set(deb.rx - s.rx, deb.ry - s.ry, deb.rz || 0);
      dg.rotation.set(deb.rotX3d || 0, 0, deb.angle - Math.PI / 2);
      animatePartMeshes(dg, deb.parts, 0, 0, false);
    });

    // Reentry 3D Plasma Bow Shockwave (oriented into velocity vector)
    const shipSpd = Math.hypot(s.rvx, s.rvy);
    const vAng = Math.atan2(s.rvy, s.rvx);
    if (s.heatFlux > 12) {
      reentryGroup.visible = true;
      reentryGroup.position.set(0, 0, 0);
      reentryGroup.rotation.z = vAng - Math.PI / 2;

      const heatInt = Math.min(1.0, (s.heatFlux - 12) / 220);
      reentryShaderMat.uniforms.time.value = performance.now() * 0.001;
      reentryShaderMat.uniforms.intensity.value = heatInt;
      reentryMidMat.opacity = heatInt * 0.52;
      reentryOuterMat.opacity = heatInt * 0.36;
      if (reentryBowHolder.userData.bowCapMat) {
        reentryBowHolder.userData.bowCapMat.opacity = heatInt * 0.78;
      }

      // Position bow shock ahead of ship's leading face along velocity vector
      const cosRel = Math.cos(s.angle - vAng), sinRel = Math.sin(s.angle - vAng);
      let maxLead = 3.0, maxSpan = 3.0;
      for (let i = 0; i < s.parts.length; i++) {
        const p = s.parts[i], pdef = PARTS[p.typeId];
        const lx = p.gx * M_PER_GRID - sCom.cx, ly = -(p.gy * M_PER_GRID - sCom.cy);
        const pad = Math.hypot(pdef.w, pdef.h) * M_PER_GRID * 0.45;
        const py = lx * (-sinRel) + ly * cosRel + pad;
        const px = Math.abs(lx * cosRel + ly * sinRel) + pdef.w * M_PER_GRID * 0.5;
        if (py > maxLead) maxLead = py;
        if (px > maxSpan) maxSpan = px;
      }
      const wScale = Math.max(0.65, maxSpan / 4.8);
      reentryBowHolder.position.y = maxLead - 4.4;
      reentryBowHolder.scale.set(wScale, 0.9 + heatInt * 0.35, wScale);

      if (state.warpIdx === 0 && s.heatFlux > 16 && Math.random() < 0.75) {
        state.particles.push({
          rx: s.rx + (Math.random() - 0.5) * 4,
          ry: s.ry + (Math.random() - 0.5) * 4,
          rz: (Math.random() - 0.5) * 3,
          soiId: s.soiId,
          vx: -Math.cos(vAng) * (shipSpd * 0.35 + Math.random() * 25) + (Math.random() - 0.5) * 14,
          vy: -Math.sin(vAng) * (shipSpd * 0.35 + Math.random() * 25) + (Math.random() - 0.5) * 14,
          vz: (Math.random() - 0.5) * 14,
          life: 0.25, maxLife: 0.25,
          color: Math.random() < 0.5 ? '#f97316' : '#fef08a',
          size: Math.random() * 1.4 + 0.7
        });
      }
    } else {
      reentryGroup.visible = false;
    }

    // Instanced 3D Particles
    let pCount = 0;
    for (let i = 0; i < state.particles.length && pCount < MAX_PARTICLES; i++) {
      const pt = state.particles[i];
      if (pt.soiId !== s.soiId) continue;
      const sc = pt.size * (0.4 + 0.8 * (pt.life / pt.maxLife));
      _vec3A.set(pt.rx - s.rx, pt.ry - s.ry, pt.rz || 0);
      _quatA.identity();
      _vec3B.set(sc, sc, sc);
      _mat4A.compose(_vec3A, _quatA, _vec3B);
      particlesInstanced.setMatrixAt(pCount, _mat4A);
      particlesInstanced.setColorAt(pCount, _colorA.set(pt.color));
      pCount++;
    }
    particlesInstanced.count = pCount;
    particlesInstanced.instanceMatrix.needsUpdate = true;
    if (particlesInstanced.instanceColor) particlesInstanced.instanceColor.needsUpdate = true;

    // 3D Tactical Direction Markers
    if (shipSpd > 3 && !s.landed) {
      flightMarkersGroup.userData.velHolder.visible = true;
      flightMarkersGroup.userData.velHolder.rotation.z = vAng - Math.PI / 2;
    } else {
      flightMarkersGroup.userData.velHolder.visible = false;
    }
    const tw = computeTransferData();
    if (tw) {
      const bVec = getRequiredBurnVec(s, tw);
      flightMarkersGroup.userData.burnHolder.visible = true;
      flightMarkersGroup.userData.burnHolder.rotation.z = Math.atan2(bVec.y, bVec.x) - Math.PI / 2;
      flightMarkersGroup.userData.burnHolder.children[0].material.color.setHex(state.windowOpen ? 0x10b981 : 0xf59e0b);
    } else {
      flightMarkersGroup.userData.burnHolder.visible = false;
    }

    // Only update OrbitControls each frame (never overwrite camera.position or controls.target)
    if (controls) controls.update();
    renderer.render(scene, camera);
  }

  // ==================== 3D ORBIT MAP (M) ====================
  function makeMapLine(points, colorHex, dashed = false) {
    const geo = new THREE.BufferGeometry().setFromPoints(points);
    const mat = dashed
      ? new THREE.LineDashedMaterial({ color: colorHex, dashSize: 3.5, gapSize: 2.2, transparent: true, opacity: 0.78 })
      : new THREE.LineBasicMaterial({ color: colorHex, transparent: true, opacity: 0.8 });
    const line = new THREE.Line(geo, mat);
    if (dashed) line.computeLineDistances();
    return line;
  }

  function renderOrbitMap3D(realDt) {
    vabRoot.visible = false;
    flightRoot.visible = false;
    mapRoot.visible = true;
    scene.background.setHex(0x03060d);

    const s = state.ship;
    const scale = state.mapCam.zoom * 0.1;

    let focWX = 0, focWY = 0;
    if (state.mapCam.focusId === 'ship') {
      const bw = getBodyWorldState(BODY_MAP[s.soiId], state.simTime);
      focWX = bw.x + s.rx; focWY = bw.y + s.ry;
    } else {
      const bw = getBodyWorldState(BODY_MAP[state.mapCam.focusId], state.simTime);
      focWX = bw.x; focWY = bw.y;
    }

    const sunW = getBodyWorldState(BODY_MAP['sun'], state.simTime);
    mapRoot.userData.sunLight.position.set((sunW.x - focWX) * scale, (sunW.y - focWY) * scale, 0);

    // Clear old dynamic orbit lines
    while (mapLinesGroup.children.length) {
      const ch = mapLinesGroup.children[0];
      if (ch.geometry) ch.geometry.dispose();
      if (ch.material) {
        if (Array.isArray(ch.material)) {
          ch.material.forEach(m => m && m.dispose && m.dispose());
        } else if (ch.material.dispose) {
          ch.material.dispose();
        }
      }
      mapLinesGroup.remove(ch);
    }

    const labels = [];
    const projLabel = (wx, wy, wz, text, color = '#cbd5e1') => {
      _vec3A.set(wx, wy, wz).project(mapCamera);
      if (_vec3A.z > 1) return;
      const sx = ((_vec3A.x + 1) / 2) * window.innerWidth;
      const sy = (-(_vec3A.y - 1) / 2) * window.innerHeight;
      if (sx < -40 || sx > window.innerWidth + 40 || sy < -40 || sy > window.innerHeight + 40) return;
      labels.push({ sx, sy, text, color });
    };

    // Update Map Camera first so projection matches
    const dist = 120;
    const cp = Math.cos(state.mapCam.pitch), sp = Math.sin(state.mapCam.pitch);
    const cy = Math.cos(state.mapCam.yaw), sy = Math.sin(state.mapCam.yaw);
    const tx = -state.mapCam.panX * 0.1, ty = state.mapCam.panY * 0.1;
    mapCamera.position.set(tx + dist * cp * sy, ty + dist * sp, dist * cp * cy);
    mapCamera.lookAt(tx, ty, 0);
    mapCamera.updateMatrixWorld();

    BODIES.forEach(b => {
      const bw = getBodyWorldState(b, state.simTime);
      const mx = (bw.x - focWX) * scale;
      const my = (bw.y - focWY) * scale;
      const mesh = mapBodyMeshes.get(b.id);
      const drawR = Math.max(0.45, Math.min(240, b.radius * scale));
      mesh.position.set(mx, my, 0);
      mesh.scale.setScalar(drawR);
      mesh.visible = Math.abs(mx) < 12000 && Math.abs(my) < 12000;

      if (b.parent) {
        const pw = getBodyWorldState(BODY_MAP[b.parent], state.simTime);
        const orbR = b.orbitRadius * scale;
        if (orbR > 0.6 && orbR < 8000) {
          const pts = [];
          for (let i = 0; i <= 96; i++) {
            const a = (i / 96) * Math.PI * 2;
            pts.push(new THREE.Vector3((pw.x - focWX) * scale + Math.cos(a) * orbR, (pw.y - focWY) * scale + Math.sin(a) * orbR, 0));
          }
          mapLinesGroup.add(makeMapLine(pts, b.id === state.targetId ? 0xfde047 : 0x475569, true));
        }
      }

      if ((b.id === state.targetId || b.id === s.soiId) && isFinite(b.soi)) {
        const soiR = b.soi * scale;
        if (soiR > 0.6 && soiR < 6000) {
          const pts = [];
          for (let i = 0; i <= 64; i++) {
            const a = (i / 64) * Math.PI * 2;
            pts.push(new THREE.Vector3(mx + Math.cos(a) * soiR, my + Math.sin(a) * soiR, 0));
          }
          mapLinesGroup.add(makeMapLine(pts, 0x38bdf8, true));
        }
      }

      if (mesh.visible) {
        projLabel(mx, my, 0, b.name, b.id === state.targetId ? '#fde047' : '#cbd5e1');
      }
    });

    // Hohmann transfer arc
    const tw = computeTransferData();
    if (tw && tw.refParent) {
      const pw = getBodyWorldState(tw.refParent, state.simTime);
      const eTrans = (tw.r2 - tw.r1) / (tw.r2 + tw.r1);
      const pts = [];
      for (let i = 0; i <= 48; i++) {
        const nu = (i / 48) * Math.PI;
        const rad = (tw.aTrans * (1 - eTrans * eTrans)) / (1 + eTrans * Math.cos(nu));
        const a = tw.ang1 + nu;
        pts.push(new THREE.Vector3((pw.x + Math.cos(a) * rad - focWX) * scale, (pw.y + Math.sin(a) * rad - focWY) * scale, 0));
      }
      mapLinesGroup.add(makeMapLine(pts, state.windowOpen ? 0x10b981 : 0xf59e0b, true));
    }

    // Ship current orbit trajectory
    const curBody = BODY_MAP[s.soiId];
    const cbw = getBodyWorldState(curBody, state.simTime);
    const orb = computeOrbitElements(s.rx, s.ry, s.rvx, s.rvy, curBody.mu);
    const pxU = Math.cos(orb.argP), pyU = Math.sin(orb.argP);
    const qSign = orb.h >= 0 ? 1 : -1;
    const qxU = -pyU * qSign, qyU = pxU * qSign;

    const shipPts = [];
    if (orb.e < 0.999 && isFinite(orb.a) && orb.a > 10) {
      const bSemi = orb.a * Math.sqrt(Math.max(0, 1 - orb.e * orb.e));
      for (let i = 0; i <= 128; i++) {
        const E = (i / 128) * Math.PI * 2;
        const lx = orb.a * (Math.cos(E) - orb.e), ly = bSemi * Math.sin(E);
        shipPts.push(new THREE.Vector3((cbw.x + lx * pxU + ly * qxU - focWX) * scale, (cbw.y + lx * pyU + ly * qyU - focWY) * scale, 0));
      }
    } else if (orb.e > 1.001 && isFinite(orb.a)) {
      const absA = Math.abs(orb.a), bSemi = absA * Math.sqrt(orb.e * orb.e - 1);
      const maxCosh = Math.min(20, (curBody.soi / absA + 1) / orb.e);
      const maxH = maxCosh > 1 ? Math.acosh(maxCosh) : 1.5;
      for (let i = 0; i <= 96; i++) {
        const H = -maxH + (i / 96) * maxH * 2;
        const lx = absA * (orb.e - Math.cosh(H)), ly = bSemi * Math.sinh(H);
        shipPts.push(new THREE.Vector3((cbw.x + lx * pxU + ly * qxU - focWX) * scale, (cbw.y + lx * pyU + ly * qyU - focWY) * scale, 0));
      }
    }
    if (shipPts.length > 1) mapLinesGroup.add(makeMapLine(shipPts, 0x38bdf8, false));

    if (orb.pe > 100) {
      projLabel((cbw.x + pxU * orb.pe - focWX) * scale, (cbw.y + pyU * orb.pe - focWY) * scale, 0, 'Pe', '#10b981');
    }
    if (orb.e < 0.999 && orb.ap < curBody.soi) {
      projLabel((cbw.x - pxU * orb.ap - focWX) * scale, (cbw.y - pyU * orb.ap - focWY) * scale, 0, 'Ap', '#f59e0b');
    }

    // Patched-Conic SOI Intercept Prediction
    const tgtBody = BODY_MAP[state.targetId];
    if (tgtBody && tgtBody.parent === s.soiId && orb.e < 0.999 && orb.ap > tgtBody.orbitRadius * 0.7) {
      const bSemi = orb.a * Math.sqrt(Math.max(0, 1 - orb.e * orb.e));
      const eFac = Math.sqrt(Math.max(0, 1 - orb.e * orb.e));
      const cosE0 = (s.rx * pxU + s.ry * pyU) / orb.a + orb.e;
      const sinE0 = (s.rx * qxU + s.ry * qyU) / Math.max(1, bSemi);
      const E0 = Math.atan2(sinE0, cosE0);
      const M0 = E0 - orb.e * sinE0;
      const n = Math.sqrt(curBody.mu / (orb.a * orb.a * orb.a));

      const evalShipAtE = E => {
        const cE = Math.cos(E), sE = Math.sin(E);
        const M = E - orb.e * sE;
        const dtPred = ((M - M0) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) / n;
        const lx = orb.a * (cE - orb.e), ly = bSemi * sE;
        const rxRel = lx * pxU + ly * qxU, ryRel = lx * pyU + ly * qyU;
        const fac = Math.sqrt(curBody.mu * orb.a) / Math.max(1, orb.a * (1 - orb.e * cE));
        const lvx = -fac * sE, lvy = fac * eFac * cE;
        const svxRel = lvx * pxU + lvy * qxU, svyRel = lvx * pyU + lvy * qyU;
        const tRel = getBodyRelState(tgtBody, state.simTime + dtPred);
        const relRx = rxRel - tRel.x, relRy = ryRel - tRel.y;
        const relRvx = svxRel - tRel.vx, relRvy = svyRel - tRel.vy;
        return {
          E, d: Math.hypot(relRx, relRy),
          sxW: cbw.x + rxRel, syW: cbw.y + ryRel,
          txW: cbw.x + tRel.x, tyW: cbw.y + tRel.y,
          relRx, relRy, relRvx, relRvy
        };
      };

      let best = null;
      for (let i = 1; i <= 180; i++) {
        const cand = evalShipAtE(E0 + (i / 180) * Math.PI * 2);
        if (!best || cand.d < best.d) best = cand;
      }

      if (best) {
        const isHit = best.d < tgtBody.soi;
        const p1 = new THREE.Vector3((best.sxW - focWX) * scale, (best.syW - focWY) * scale, 0);
        const p2 = new THREE.Vector3((best.txW - focWX) * scale, (best.tyW - focWY) * scale, 0);
        mapLinesGroup.add(makeMapLine([p1, p2], isHit ? 0x22c55e : 0xf59e0b, true));
        projLabel(p1.x, p1.y, 0, isHit ? 'SOI INTERCEPT' : `CA ${(best.d / 1000).toFixed(0)}km`, isHit ? '#22c55e' : '#f59e0b');

        if (isHit) {
          let entry = best;
          for (let k = 1; k <= 24; k++) {
            const cand = evalShipAtE(best.E - (k / 24) * (Math.PI / 18));
            if (cand.d <= tgtBody.soi) entry = cand; else break;
          }
          const secOrb = computeOrbitElements(entry.relRx, entry.relRy, entry.relRvx, entry.relRvy, tgtBody.mu);
          const spU = Math.cos(secOrb.argP), spyU = Math.sin(secOrb.argP);
          const sqSign = secOrb.h >= 0 ? 1 : -1;
          const sqxU = -spyU * sqSign, sqyU = spU * sqSign;

          const secPts = [];
          if (secOrb.e < 0.999 && isFinite(secOrb.a) && secOrb.a > 10) {
            const bSec = secOrb.a * Math.sqrt(Math.max(0, 1 - secOrb.e * secOrb.e));
            for (let i = 0; i <= 64; i++) {
              const E = (i / 64) * Math.PI * 2;
              const lx = secOrb.a * (Math.cos(E) - secOrb.e), ly = bSec * Math.sin(E);
              secPts.push(new THREE.Vector3((entry.txW + lx * spU + ly * sqxU - focWX) * scale, (entry.tyW + lx * spyU + ly * sqyU - focWY) * scale, 0));
            }
          } else if (secOrb.e > 1.001 && isFinite(secOrb.a)) {
            const absA = Math.abs(secOrb.a), bSec = absA * Math.sqrt(secOrb.e * secOrb.e - 1);
            const maxCosh = Math.min(20, (tgtBody.soi / absA + 1) / secOrb.e);
            const maxH = maxCosh > 1 ? Math.acosh(maxCosh) : 1.5;
            for (let i = 0; i <= 64; i++) {
              const H = -maxH + (i / 64) * maxH * 2;
              const lx = absA * (secOrb.e - Math.cosh(H)), ly = bSec * Math.sinh(H);
              secPts.push(new THREE.Vector3((entry.txW + lx * spU + ly * sqxU - focWX) * scale, (entry.tyW + lx * spyU + ly * sqyU - focWY) * scale, 0));
            }
          }
          if (secPts.length > 1) mapLinesGroup.add(makeMapLine(secPts, 0x22c55e, true));

          const isImp = secOrb.pe < tgtBody.radius;
          const peAltKm = ((secOrb.pe - tgtBody.radius) / 1000).toFixed(1);
          projLabel(
            (entry.txW + spU * secOrb.pe - focWX) * scale,
            (entry.tyW + spyU * secOrb.pe - focWY) * scale,
            0,
            isImp ? `IMPACT (${peAltKm}km)` : `Tgt Pe ${peAltKm}km`,
            isImp ? '#ef4444' : '#4ade80'
          );
        }
      }
    }

    // Warp Target Marker
    if (state.warpTargetTime !== null && state.warpTargetTime > state.simTime) {
      const dtTgt = state.warpTargetTime - state.simTime;
      let wtX = null, wtY = null;
      if (orb.e < 0.999 && isFinite(orb.a) && orb.a > 10) {
        const bS = orb.a * Math.sqrt(Math.max(0, 1 - orb.e * orb.e));
        const E0 = Math.atan2((s.rx * qxU + s.ry * qyU) / Math.max(1, bS), (s.rx * pxU + s.ry * pyU) / orb.a + orb.e);
        const M = normAng((E0 - orb.e * Math.sin(E0)) + Math.sqrt(curBody.mu / Math.pow(orb.a, 3)) * dtTgt);
        let E = M + orb.e * Math.sin(M);
        for (let i = 0; i < 7; i++) E -= (E - orb.e * Math.sin(E) - M) / (1 - orb.e * Math.cos(E));
        const lx = orb.a * (Math.cos(E) - orb.e), ly = bS * Math.sin(E);
        wtX = (cbw.x + lx * pxU + ly * qxU - focWX) * scale;
        wtY = (cbw.y + lx * pyU + ly * qyU - focWY) * scale;
      } else if (orb.e > 1.001 && isFinite(orb.a) && orb.a < -10) {
        const absA = -orb.a, bS = absA * Math.sqrt(orb.e * orb.e - 1);
        const sH0 = (s.rx * qxU + s.ry * qyU) / Math.max(1, bS);
        const M = (orb.e * sH0 - Math.asinh(sH0)) + Math.sqrt(curBody.mu / Math.pow(absA, 3)) * dtTgt;
        let H = Math.asinh(M / orb.e);
        for (let i = 0; i < 7; i++) H -= (orb.e * Math.sinh(H) - H - M) / (orb.e * Math.cosh(H) - 1);
        const lx = absA * (orb.e - Math.cosh(H)), ly = bS * Math.sinh(H);
        wtX = (cbw.x + lx * pxU + ly * qxU - focWX) * scale;
        wtY = (cbw.y + lx * pyU + ly * qyU - focWY) * scale;
      }
      if (wtX !== null) projLabel(wtX, wtY, 0, 'WARP TARGET', '#22d3ee');
    }

    // Ship Icon in Map
    const shX = (cbw.x + s.rx - focWX) * scale;
    const shY = (cbw.y + s.ry - focWY) * scale;
    mapShipMesh.position.set(shX, shY, 0);
    mapShipMesh.rotation.z = s.angle - Math.PI / 2;

    // Render DOM labels
    mapLabelsLayer.innerHTML = '';
    labels.forEach(lb => {
      const div = document.createElement('div');
      div.className = 'map-label';
      div.style.left = `${lb.sx.toFixed(1)}px`;
      div.style.top = `${lb.sy.toFixed(1)}px`;
      div.style.color = lb.color;
      div.textContent = lb.text;
      mapLabelsLayer.appendChild(div);
    });

    renderer.render(scene, mapCamera);
  }

  // ==================== INPUT & RAYCASTING ====================
  function getVabGridFromMouse(clientX, clientY) {
    _mouseNdc.x = (clientX / window.innerWidth) * 2 - 1;
    _mouseNdc.y = -(clientY / window.innerHeight) * 2 + 1;
    _raycaster.setFromCamera(_mouseNdc, camera);
    const hit = _vec3A;
    if (Math.abs(_raycaster.ray.direction.z) > 0.05 && _raycaster.ray.intersectPlane(_vabPlane, hit)) {
      const gx = THREE.MathUtils.clamp(Math.round((hit.x / M_PER_GRID) * 2) / 2, -24, 24);
      const gy = THREE.MathUtils.clamp(Math.round((-hit.y / M_PER_GRID) * 2) / 2, -24, 24);
      return { gx, gy };
    }
    return { gx: 0, gy: 0 };
  }

  function bindViewportEvents(domEl) {
    // Capture-phase pointerdown configures OrbitControls mouse buttons BEFORE OrbitControls processes the click
    domEl.addEventListener('pointerdown', e => {
      if (!controls) return;
      if (state.mode === 'BUILD') {
        controls.enablePan = true;
        controls.screenSpacePanning = true;
        controls.enableRotate = true;
        controls.mouseButtons.MIDDLE = THREE.MOUSE.PAN;
        controls.mouseButtons.RIGHT = THREE.MOUSE.PAN;

        if (e.button === 0) {
          if (state.selectedPartType) {
            controls.mouseButtons.LEFT = e.shiftKey ? THREE.MOUSE.PAN : null;
          } else {
            const { gx, gy } = getVabGridFromMouse(e.clientX, e.clientY);
            const hit = state.vabParts.find(p => Math.abs(p.gx - gx) < PARTS[p.typeId].w / 2 && Math.abs(p.gy - gy) < PARTS[p.typeId].h / 2 && Math.abs(p.gz || 0) < 0.8);
            controls.mouseButtons.LEFT = hit ? null : THREE.MOUSE.PAN;
          }
        }
      } else if (state.mode === 'FLIGHT' && !state.mapMode) {
        controls.enablePan = true;
        controls.screenSpacePanning = true;
        controls.enableRotate = true;
        controls.mouseButtons.MIDDLE = THREE.MOUSE.PAN;
        controls.mouseButtons.RIGHT = THREE.MOUSE.ROTATE;
        if (e.button === 0) {
          if (e.shiftKey) {
            controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE; // shiftKey triggers PAN in OrbitControls
          } else if (state.ship && rocketGroup) {
            _mouseNdc.x = (e.clientX / window.innerWidth) * 2 - 1;
            _mouseNdc.y = -(e.clientY / window.innerHeight) * 2 + 1;
            _raycaster.setFromCamera(_mouseNdc, camera);
            const hits = _raycaster.intersectObjects(rocketGroup.children, true);
            controls.mouseButtons.LEFT = hits.length ? null : THREE.MOUSE.ROTATE;
          } else {
            controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE;
          }
        }
      }
    }, { capture: true });

    domEl.addEventListener('mousedown', e => {
      audio.init();
      if (state.mode === 'BUILD') {
        // OrbitControls handles right/middle drag panning & Shift+Left drag orbit
        if (e.button === 1 || e.button === 2) {
          if (state.selectedPartType) clearSelectedPalettePart();
          vabRightClick = { x: e.clientX, y: e.clientY, button: e.button };
          return;
        }
        if (e.button !== 0 || e.shiftKey) return;

        const { gx, gy } = getVabGridFromMouse(e.clientX, e.clientY);
        if (state.deleteMode) {
          const idx = state.vabParts.findIndex(p => Math.abs(p.gx - gx) < PARTS[p.typeId].w / 2 && Math.abs(p.gy - gy) < PARTS[p.typeId].h / 2 && Math.abs(p.gz || 0) < 0.8);
          if (idx >= 0) {
            state.vabParts.splice(idx, 1);
            state.vabDirty = true;
            updateCraftStats(); renderStages(); audio.blip(220, 0.05);
          }
          return;
        }

        // When no palette part is selected (null), dragging a placed part moves it
        if (!state.selectedPartType) {
          const existing = state.vabParts.find(p => Math.abs(p.gx - gx) < PARTS[p.typeId].w / 2 && Math.abs(p.gy - gy) < PARTS[p.typeId].h / 2 && Math.abs(p.gz || 0) < 0.8);
          if (existing) state.dragPart = existing;
          return;
        }

        const selDef = PARTS[state.selectedPartType];
        if (!selDef) { clearSelectedPalettePart(); return; }

        const existingGear = selDef.aeroGear
          ? state.vabParts.find(p => PARTS[p.typeId].aeroGear && Math.abs(p.gx - gx) < PARTS[p.typeId].w / 2 && Math.abs(p.gy - gy) < PARTS[p.typeId].h / 2)
          : null;
        if (existingGear) { state.dragPart = existingGear; clearSelectedPalettePart(); return; }

        const existing = state.vabParts.find(p => Math.abs(p.gx - gx) < PARTS[p.typeId].w / 2 && Math.abs(p.gy - gy) < PARTS[p.typeId].h / 2 && Math.abs(p.gz || 0) < 0.8);
        if (existing && !selDef.aeroGear) { state.dragPart = existing; clearSelectedPalettePart(); return; }

        const mountGz = (selDef.aeroGear && existing) ? -0.5 : 0;
        addVabPart(state.selectedPartType, gx, gy, 1, gx > 0, mountGz, 0);
        if (state.symmetryMode !== 'OFF' && Math.abs(gx) > 0.25) {
          addVabPart(state.selectedPartType, -gx, gy, 1, -gx > 0, mountGz, 0);
          if (state.symmetryMode === '4x') {
            addVabPart(state.selectedPartType, 0, gy, 1, gx > 0, gx, Math.PI / 2);
            addVabPart(state.selectedPartType, 0, gy, 1, -gx > 0, -gx, -Math.PI / 2);
          }
        }
        audio.blip(480, 0.05);
        clearSelectedPalettePart();
        updateCraftStats(); renderStages();
      } else if (state.mapMode) {
        state.mapDrag = {
          x: e.clientX, y: e.clientY, button: e.button,
          yaw0: state.mapCam.yaw, pitch0: state.mapCam.pitch,
          panX0: state.mapCam.panX, panY0: state.mapCam.panY,
          moved: false
        };
      } else if (state.mode === 'FLIGHT' && !state.mapMode && state.ship) {
        if (e.button !== 0 || e.shiftKey) return; // OrbitControls handles right/middle/off-rocket drag & Shift+Left pan
        // Left-click part interaction via 3D Raycaster
        _mouseNdc.x = (e.clientX / window.innerWidth) * 2 - 1;
        _mouseNdc.y = -(e.clientY / window.innerHeight) * 2 + 1;
        _raycaster.setFromCamera(_mouseNdc, camera);
        const hits = _raycaster.intersectObjects(rocketGroup.children, true);
        if (hits.length) {
          let obj = hits[0].object;
          while (obj && obj.userData.uid === undefined && obj.parent) obj = obj.parent;
          const clicked = obj && state.ship.parts.find(p => p.uid === obj.userData.uid);
          if (clicked) {
            const def = PARTS[clicked.typeId];
            if (def.separator && !clicked.separated) {
              clicked.separated = true;
              audio.blip(180, 0.18, 'sawtooth', 0.2);
              splitSeparatedParts([clicked]);
              renderStages();
              toast(`Decoupled ${def.name}!`);
            } else if (def.parachute) {
              if (clicked.chuteState === 1 || clicked.chuteState === 2) {
                clicked.chuteState = 3;
                toast('Parachute cut!');
              } else if (clicked.chuteState === 3) {
                if (state.ship.landed) { clicked.chuteState = 0; toast('Parachute repacked!'); }
                else toast('Cannot repack parachute while airborne!');
              } else {
                const b = BODY_MAP[state.ship.soiId];
                const alt = Math.hypot(state.ship.rx, state.ship.ry) - b.radius, spd = Math.hypot(state.ship.rvx, state.ship.rvy);
                if (!b.atmosphere || alt >= b.atmosphere.height) toast('Cannot deploy parachute in vacuum!');
                else if (spd > 350) toast('Too fast to deploy parachute (>350 m/s)!');
                else { clicked.chuteState = 1; toast('Parachute deployed!'); }
              }
            } else if (def.leg) {
              clicked.legsOpen = !clicked.legsOpen;
              const lbl = def.aeroGear ? 'Landing Gear' : 'Landing Legs';
              toast(`${lbl}: ${clicked.legsOpen ? 'EXTENDED' : 'RETRACTED'}`);
            } else if (def.solar) {
              clicked.solarOpen = !clicked.solarOpen;
              toast(`Solar Panel: ${clicked.solarOpen ? 'OPEN' : 'CLOSED'}`);
            } else if (def.thrust) {
              clicked.engineOn = !clicked.engineOn;
              state.enginesMaster = state.ship.parts.some(p => PARTS[p.typeId].thrust && p.engineOn);
              syncThrottleUI();
              toast(`${def.name}: ${clicked.engineOn ? 'IGNITED' : 'SHUT DOWN'}`);
            }
          }
        }
      }
    });

    domEl.addEventListener('mousemove', e => {
      if (state.mode === 'BUILD' && state.dragPart) {
        const { gx, gy } = getVabGridFromMouse(e.clientX, e.clientY);
        state.dragPart.gx = gx;
        state.dragPart.gy = gy;
        const sepType = PARTS[state.dragPart.typeId].separator;
        if (sepType === 'radial' || sepType === 'radial3d' || PARTS[state.dragPart.typeId].wing) {
          state.dragPart.flipped = state.dragPart.gx > 0;
        }
        state.vabDirty = true;
      } else if (state.mapMode && state.mapDrag) {
        const dx = e.clientX - state.mapDrag.x, dy = e.clientY - state.mapDrag.y;
        if (Math.hypot(dx, dy) > 4) state.mapDrag.moved = true;
        if (state.mapDrag.button === 2 || state.mapDrag.button === 1) {
          state.mapCam.yaw = state.mapDrag.yaw0 - dx * 0.007;
          state.mapCam.pitch = THREE.MathUtils.clamp(state.mapDrag.pitch0 + dy * 0.007, -1.45, 1.45);
        } else {
          state.mapCam.panX = state.mapDrag.panX0 + dx;
          state.mapCam.panY = state.mapDrag.panY0 + dy;
        }
      }
    });

    domEl.addEventListener('contextmenu', e => e.preventDefault());

    domEl.addEventListener('wheel', e => {
      if (!state.mapMode) return; // OrbitControls handles zoom in VAB & Flight modes
      e.preventDefault();
      state.mapCam.zoom = THREE.MathUtils.clamp(state.mapCam.zoom * (e.deltaY < 0 ? 1.18 : 1 / 1.18), 1e-9, 0.05);
    }, { passive: false });
  }

  window.addEventListener('mouseup', e => {
    state.dragPart = null;

    if (vabRightClick) {
      if (state.mode === 'BUILD' && vabRightClick.button === 2 && Math.hypot(e.clientX - vabRightClick.x, e.clientY - vabRightClick.y) <= 4) {
        const { gx, gy } = getVabGridFromMouse(e.clientX, e.clientY);
        const idx = state.vabParts.findIndex(p => Math.abs(p.gx - gx) < PARTS[p.typeId].w / 2 && Math.abs(p.gy - gy) < PARTS[p.typeId].h / 2 && Math.abs(p.gz || 0) < 0.8);
        if (idx >= 0) {
          state.vabParts.splice(idx, 1);
          state.vabDirty = true;
          updateCraftStats(); renderStages(); audio.blip(220, 0.05);
        }
      }
      vabRightClick = null;
    }

    if (state.mapMode && state.mapDrag && !state.mapDrag.moved && state.mapDrag.button === 0) {
      const s = state.ship;
      const scale = state.mapCam.zoom * 0.1;
      let clickedBody = null, bestD = 24;
      const focW = state.mapCam.focusId === 'ship'
        ? { x: getBodyWorldState(BODY_MAP[s.soiId], state.simTime).x + s.rx, y: getBodyWorldState(BODY_MAP[s.soiId], state.simTime).y + s.ry }
        : getBodyWorldState(BODY_MAP[state.mapCam.focusId], state.simTime);

      const toScreen = (wx, wy) => {
        _vec3A.set((wx - focW.x) * scale, (wy - focW.y) * scale, 0).project(mapCamera);
        return {
          x: ((_vec3A.x + 1) / 2) * window.innerWidth,
          y: (-(_vec3A.y - 1) / 2) * window.innerHeight
        };
      };

      BODIES.forEach(b => {
        const bw = getBodyWorldState(b, state.simTime);
        const sc = toScreen(bw.x, bw.y);
        const d = Math.hypot(e.clientX - sc.x, e.clientY - sc.y);
        if (d < Math.max(20, b.radius * state.mapCam.zoom) && d < bestD) { bestD = d; clickedBody = b; }
      });

      if (clickedBody) {
        state.mapCam.focusId = clickedBody.id;
        state.mapCam.panX = 0; state.mapCam.panY = 0;
        if (clickedBody.id !== 'sun') { state.targetId = clickedBody.id; $('twTarget').value = clickedBody.id; }
        toast(`Focused & Targeted: ${clickedBody.name}`);
      } else {
        const curBody = BODY_MAP[s.soiId];
        const cbw = getBodyWorldState(curBody, state.simTime);
        const orb = computeOrbitElements(s.rx, s.ry, s.rvx, s.rvy, curBody.mu);
        const pxU = Math.cos(orb.argP), pyU = Math.sin(orb.argP);
        const qSign = orb.h >= 0 ? 1 : -1;
        const qxU = -pyU * qSign, qyU = pxU * qSign;
        let bestDist = 18, bestDt = 0;

        if (!s.landed && orb.e < 0.999 && isFinite(orb.a) && orb.a > 10) {
          const bS = orb.a * Math.sqrt(Math.max(0, 1 - orb.e * orb.e));
          const E0 = Math.atan2((s.rx * qxU + s.ry * qyU) / Math.max(1, bS), (s.rx * pxU + s.ry * pyU) / orb.a + orb.e);
          const M0 = E0 - orb.e * Math.sin(E0);
          const n = Math.sqrt(curBody.mu / Math.pow(orb.a, 3));
          for (let i = 1; i <= 180; i++) {
            const E = E0 + (i / 180) * Math.PI * 2;
            const dM = ((E - orb.e * Math.sin(E) - M0) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
            const dtPred = dM / n;
            if (dtPred <= 1) continue;
            const lx = orb.a * (Math.cos(E) - orb.e), ly = bS * Math.sin(E);
            const sc = toScreen(cbw.x + lx * pxU + ly * qxU, cbw.y + lx * pyU + ly * qyU);
            const d = Math.hypot(e.clientX - sc.x, e.clientY - sc.y);
            if (d < bestDist) { bestDist = d; bestDt = dtPred; }
          }
        } else if (!s.landed && orb.e > 1.001 && isFinite(orb.a) && orb.a < -10) {
          const absA = -orb.a, bS = absA * Math.sqrt(orb.e * orb.e - 1);
          const sH0 = (s.rx * qxU + s.ry * qyU) / Math.max(1, bS);
          const H0 = Math.asinh(sH0);
          const M0 = orb.e * sH0 - H0;
          const n = Math.sqrt(curBody.mu / Math.pow(absA, 3));
          const maxCosh = Math.min(20, (curBody.soi / absA + 1) / orb.e);
          const maxH = maxCosh > 1 ? Math.acosh(maxCosh) : 1.5;
          if (H0 < maxH) {
            for (let i = 1; i <= 180; i++) {
              const H = H0 + (i / 180) * (maxH - H0);
              const dtPred = ((orb.e * Math.sinh(H) - H) - M0) / n;
              if (dtPred <= 1) continue;
              const lx = absA * (orb.e - Math.cosh(H)), ly = bS * Math.sinh(H);
              const sc = toScreen(cbw.x + lx * pxU + ly * qxU, cbw.y + lx * pyU + ly * qyU);
              const d = Math.hypot(e.clientX - sc.x, e.clientY - sc.y);
              if (d < bestDist) { bestDist = d; bestDt = dtPred; }
            }
          }
        }

        if (bestDt > 1) {
          state.warpTargetTime = state.simTime + bestDt;
          state.warpToWindow = false;
          $('btnWarpWindow').textContent = 'Warp to Window';
          const fmtT = bestDt < 120 ? `${Math.round(bestDt)}s` : (bestDt < 7200 ? `${(bestDt / 60).toFixed(1)}m` : `${(bestDt / 86400).toFixed(1)}d`);
          toast(`Warping to Orbit Point (${fmtT})...`);
        } else {
          state.mapCam.focusId = 'ship';
          state.mapCam.panX = 0; state.mapCam.panY = 0;
        }
      }
    }
    state.mapDrag = null;
  });

  window.addEventListener('keydown', e => {
    state.keys[e.code] = true;
    if (e.code === 'Escape') {
      if (state.selectedPartType) clearSelectedPalettePart();
      if (state.deleteMode) toggleDeleteMode();
      return;
    }
    if (state.mode === 'BUILD' && e.code === 'KeyX') { toggleDeleteMode(); return; }
    if (state.mode !== 'FLIGHT' || !state.ship) return;
    if (e.code === 'Space') { e.preventDefault(); activateNextStage(); }
    if (e.code === 'KeyF') toggleEngines();
    if (e.code === 'KeyM') toggleMapMode();
    if (e.code === 'KeyG') { state.ship.parts.forEach(p => { if (PARTS[p.typeId].leg) p.legsOpen = !p.legsOpen; }); toast('Toggled Landing Gear / Legs'); }
    if (e.code === 'KeyO') { state.ship.parts.forEach(p => { if (PARTS[p.typeId].solar) p.solarOpen = !p.solarOpen; }); toast('Toggled Solar Panels'); }
    if (e.code === 'KeyP') {
      const chutes = state.ship.parts.filter(p => PARTS[p.typeId].parachute);
      if (!chutes.length) return;
      if (chutes.some(p => p.chuteState === 1 || p.chuteState === 2)) {
        chutes.forEach(p => { if (p.chuteState === 1 || p.chuteState === 2) p.chuteState = 3; });
        toast('Parachute cut!');
      } else if (chutes.every(p => p.chuteState === 3)) {
        if (state.ship.landed) {
          chutes.forEach(p => { p.chuteState = 0; });
          toast('Parachute repacked!');
        } else toast('Cannot repack parachute while airborne!');
      } else {
        const s = state.ship, b = BODY_MAP[s.soiId];
        const alt = Math.hypot(s.rx, s.ry) - b.radius, spd = Math.hypot(s.rvx, s.rvy);
        if (!b.atmosphere || alt >= b.atmosphere.height) toast('Cannot deploy parachute in vacuum!');
        else if (spd > 350) toast('Too fast to deploy parachute (>350 m/s)!');
        else { chutes.forEach(p => { if (p.chuteState === 0) p.chuteState = 1; }); toast('Parachute deployed!'); }
      }
    }
    if (e.code === 'Period') { state.warpTargetTime = null; state.warpToWindow = false; $('btnWarpWindow').textContent = 'Warp to Window'; setWarp(state.warpIdx + 1); }
    if (e.code === 'Comma') { state.warpTargetTime = null; state.warpToWindow = false; $('btnWarpWindow').textContent = 'Warp to Window'; setWarp(state.warpIdx - 1); }
  });

  window.addEventListener('keyup', e => { state.keys[e.code] = false; });

  // ==================== MAIN SIMULATION & RENDER LOOP ====================
  let lastT = performance.now();
  function afterDraw(cb) {
    const gl = renderer.getContext();
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      const st = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (st === gl.UNSIGNALED) window.setTimeout(poll, 5);
      else {
        if (sync) gl.deleteSync(sync);
        window.setTimeout(cb, 80);
      }
    };
    window.setTimeout(poll, 5);
  }

  function frame(now) {
    const tNow = now || performance.now();
    const realDt = Math.min(0.05, Math.max(0.001, (tNow - lastT) / 1000));
    lastT = tNow;

    if (state.toastTimer > 0) {
      state.toastTimer -= realDt;
      if (state.toastTimer <= 0) $('toastMsg').classList.remove('show');
    }

    if (state.mode === 'BUILD') {
      renderBuildMode3D(realDt);
    } else if (state.ship) {
      const warpLocked = WARP_LEVELS[state.warpIdx] > 5;
      if (state.keys['KeyW'] && !warpLocked) {
        state.throttle = Math.min(1, state.throttle + realDt * 0.8);
        state.enginesMaster = true; syncThrottleUI();
      }
      if (state.keys['KeyS'] && !warpLocked) {
        state.throttle = Math.max(0, state.throttle - realDt * 0.8);
        syncThrottleUI();
      }

      const warp = WARP_LEVELS[state.warpIdx];
      const s = state.ship;
      const b = BODY_MAP[s.soiId];
      const alt = Math.hypot(s.rx, s.ry) - b.radius;
      const thrustActive = !warpLocked && state.enginesMaster && state.throttle > 0;
      const inAtmo = b.atmosphere && alt < b.atmosphere.height;
      let effectiveWarp = warp;
      if (effectiveWarp >= 100 && b.atmosphere && b.atmosphere.height > 0 && !thrustActive && !inAtmo) {
        const rNow = Math.hypot(s.rx, s.ry);
        if ((rNow - b.radius) < b.atmosphere.height + 25000) {
          const orb = computeOrbitElements(s.rx, s.ry, s.rvx, s.rvy, b.mu);
          const peAlt = orb.pe - b.radius;
          const rdotv = s.rx * s.rvx + s.ry * s.rvy;
          if (peAlt < b.atmosphere.height || (rdotv < 0 && (rNow - b.radius) < b.atmosphere.height + 25000)) {
            effectiveWarp = 1;
            setWarp(0);
            toast('Dropping out of warp for atmospheric entry');
          }
        }
      }
      const simDt = realDt * effectiveWarp;
      let frameThrust = 0;

      if (effectiveWarp >= 100 && !thrustActive && !inAtmo) {
        state.simTime += simDt;
        stepKeplerOnRails(s, simDt, true);
        state.debris.forEach(d => stepKeplerOnRails(d, simDt, false));
      } else {
        const canCoast = effectiveWarp > 5 && !s.landed && !thrustActive && !inAtmo;
        const steps = canCoast ? Math.min(120, Math.max(1, Math.ceil(simDt / 0.4))) : Math.min(80, Math.max(1, Math.ceil(simDt / 0.1)));
        const subDt = simDt / steps;
        for (let i = 0; i < steps; i++) {
          state.simTime += subDt;
          if (canCoast) {
            const stopped = stepCoastingOrbit(s, subDt, true);
            state.debris.forEach(d => stepCoastingOrbit(d, subDt, false));
            if (stopped || state.warpIdx === 0) break;
          } else {
            frameThrust = stepVessel(s, subDt, true);
            state.debris.forEach(d => stepVessel(d, subDt, false));
          }
        }
      }

      if (warp <= 5 && state.debris.length && s.parts.length) {
        const sCom = getVesselMassAndCoM(s);
        const sCos = Math.cos(s.angle - Math.PI / 2), sSin = Math.sin(s.angle - Math.PI / 2);
        for (let di = state.debris.length - 1; di >= 0; di--) {
          const deb = state.debris[di];
          if (deb.noCollideTimer > 0) { deb.noCollideTimer -= realDt; continue; }
          if (deb.soiId !== s.soiId || !deb.parts.length || Math.abs(deb.rz || 0) > 2.5) continue;
          if (Math.hypot(deb.rx - s.rx, deb.ry - s.ry) > 45) continue;

          const dCom = getVesselMassAndCoM(deb);
          const dCos = Math.cos(deb.angle - Math.PI / 2), dSin = Math.sin(deb.angle - Math.PI / 2);
          let collided = false;

          for (let si = s.parts.length - 1; si >= 0 && !collided; si--) {
            const sp = s.parts[si], sdef = PARTS[sp.typeId];
            const slx = sp.gx * M_PER_GRID - sCom.cx, sly = -(sp.gy * M_PER_GRID - sCom.cy);
            const spx = s.rx + slx * sCos - sly * sSin, spy = s.ry + slx * sSin + sly * sCos;

            for (let dpi = deb.parts.length - 1; dpi >= 0; dpi--) {
              const dp = deb.parts[dpi], ddef = PARTS[dp.typeId];
              const dlx = dp.gx * M_PER_GRID - dCom.cx, dly = -(dp.gy * M_PER_GRID - dCom.cy);
              const dpx = deb.rx + dlx * dCos - dly * dSin, dpy = deb.ry + dlx * dSin + dly * dCos;

              const dx = spx - dpx, dy = spy - dpy;
              const dist = Math.hypot(dx, dy) || 0.01;
              const minSep = ((sdef.w + ddef.w) * M_PER_GRID) * 0.42;

              if (dist < minSep) {
                const nx = dx / dist, ny = dy / dist;
                const overlap = minSep - dist;
                const totM = sCom.m + dCom.m;
                s.rx += nx * overlap * (dCom.m / totM);
                s.ry += ny * overlap * (dCom.m / totM);
                deb.rx -= nx * overlap * (sCom.m / totM);
                deb.ry -= ny * overlap * (sCom.m / totM);

                const rvx = s.rvx - deb.rvx, rvy = s.rvy - deb.rvy;
                const impactSpd = Math.hypot(rvx, rvy);
                const vn = rvx * nx + rvy * ny;
                if (vn < 0) {
                  const j = -1.45 * vn / (1 / sCom.m + 1 / dCom.m);
                  s.rvx += (j / sCom.m) * nx;
                  s.rvy += (j / sCom.m) * ny;
                  deb.rvx -= (j / dCom.m) * nx;
                  deb.rvy -= (j / dCom.m) * ny;
                  deb.angVel += (Math.random() - 0.5) * 0.8;
                  s.angVel += (Math.random() - 0.5) * 0.2;
                }

                if (impactSpd > 14) {
                  spawnExplosion((spx + dpx) / 2, (spy + dpy) / 2, 14);
                  deb.parts.splice(dpi, 1);
                  if (impactSpd > 22) {
                    s.parts.splice(si, 1);
                    state.shipDirty = true;
                    toast(`${sdef.name} destroyed in stage collision!`);
                  }
                } else {
                  audio.blip(140, 0.06, 'triangle', 0.14);
                }
                collided = true;
                break;
              }
            }
          }
          if (!deb.parts.length) state.debris.splice(di, 1);
        }
      }

      const targetAudio = frameThrust > 0 ? state.throttle : 0;
      if (Math.abs(targetAudio - state.lastAudioThrust) > 0.02 || targetAudio === 0) {
        audio.setThrust(targetAudio);
        state.lastAudioThrust = targetAudio;
      }

      for (let i = state.particles.length - 1; i >= 0; i--) {
        const pt = state.particles[i];
        pt.rx += pt.vx * realDt;
        pt.ry += pt.vy * realDt;
        pt.rz = (pt.rz || 0) + (pt.vz || 0) * realDt;
        pt.life -= realDt;
        if (pt.life <= 0) state.particles.splice(i, 1);
      }

      state.snapTimer += realDt;
      if (state.snapTimer >= 1.0) { state.snapTimer -= 1.0; pushSnapshot(); }

      updateTelemetry();
      renderFlightMode3D(realDt);
    }

    if (isSoftwareGl) afterDraw(() => frame(performance.now()));
    else requestAnimationFrame(frame);
  }

  function boot() {
    initThreeJS();
    initUI();
    requestAnimationFrame(frame);
  }

  if (window.THREE) boot();
  else window.addEventListener('three-ready', boot, { once: true });
})();
