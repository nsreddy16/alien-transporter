(() => {
  const { WORLD, THEMES, LEVELS, UPGRADES, SKINS, ALIEN_PALETTE } = window.GAME_DATA;
  const SFX = window.SoundEngine;

  const SAVE_KEY = "alien_transporter_save_v2";
  const TAXI_RADIUS = 17;
  const MAX_ACTIVE_ALIENS = 2;
  const THRUSTER_X = 13.5;
  const THRUSTER_Y = 16;
  const THRUSTER_HIT_SHARE = 0.85;

  // Full ship exterior as a set of collision circles (local space, +y is down).
  // Covers nose, hull, both thruster pods and both landing skids so no part of
  // the shuttle can pass through terrain or objects.
  const SHIP_COLLIDERS = [
    { lx: 0, ly: -14.5, r: 7.5 }, // nose cone
    { lx: 0, ly: -3, r: 11 }, // upper hull / canopy
    { lx: -10.5, ly: 5, r: 7.5 }, // left thruster pod / flank
    { lx: 10.5, ly: 5, r: 7.5 }, // right thruster pod / flank
    { lx: -17, ly: 14.5, r: 4 }, // left skid
    { lx: 17, ly: 14.5, r: 4 }, // right skid
    { lx: 0, ly: 10, r: 8.5 }, // lower hull
  ];
  // How far the lowest collision point sits below the shuttle center when upright.
  const SHIP_REST_OFFSET = 18.5;
  // Tiny contact skin so a resting shuttle keeps registering ground contact every frame.
  const SHIP_CONTACT_SKIN = 0.12;
  // Holding hard tilt while sitting still on the ground can tip the ship past
  // its balance point and overturn it (killing that life).
  const OVERTURN_ANGLE = 1.08;
  const OVERTURN_MAX_SPEED = 1.2;

  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");
  const overlay = document.getElementById("overlay");
  const levelBadge = document.getElementById("level-badge");

  // Render the canvas backing store at device pixel ratio so the art stays crisp on Retina screens.
  function syncCanvasResolution() {
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const w = Math.round(WORLD.width * dpr);
    const h = Math.round(WORLD.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  syncCanvasResolution();
  window.addEventListener("resize", syncCanvasResolution);

  // Cached HUD refs (the top strip; player gauges are drawn on the canvas itself)
  const hudRefs = {
    goal: document.getElementById("hud-goal"),
    goalLabel: document.getElementById("hud-goal-label"),
    coins: document.getElementById("hud-coins"),
    coinsLabel: document.getElementById("hud-coins-label"),
    time: document.getElementById("hud-time"),
    timeLabel: document.getElementById("hud-time-label"),
    btnMute: document.getElementById("btn-mute"),
    btnRestart: document.getElementById("btn-restart"),
    btnPause: document.getElementById("btn-pause"),
    btnMenu: document.getElementById("btn-menu"),
    hintP2: document.getElementById("hint-p2"),
  };

  function defaultSave() {
    return {
      saveVersion: 3,
      bank: 0,
      unlocked: 1,
      stars: {},
      bestTimes: {},
      upgrades: { fuel: 0, thrust: 0, hull: 0, magnet: 0 },
      ownedSkins: ["mint", "cobalt"],
      selectedSkin: "mint",
      autoLevel: true, // assisted auto-leveling is the default
      tutorialDone: false,
      muted: false,
      endlessBest: 0,
      endlessBestDrops: 0,
    };
  }

  function loadSave() {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return defaultSave();
      const parsed = JSON.parse(raw);
      const { hardcore: _legacyHardcore, ...rest } = parsed;
      // Saves from before v3 had manual flight as the default; migrate them to auto-leveling.
      const migrated = parsed.saveVersion !== 3;
      return {
        ...defaultSave(),
        ...rest,
        saveVersion: 3,
        autoLevel: migrated ? true : parsed.autoLevel !== false,
        // Existing players who already moved past level 1 don't need the level-1 coach prompts.
        tutorialDone:
          parsed.tutorialDone === true ||
          (parsed.tutorialDone === undefined && (parsed.unlocked || 1) > 1),
        upgrades: { ...defaultSave().upgrades, ...(parsed.upgrades || {}) },
        ownedSkins: Array.isArray(parsed.ownedSkins) ? parsed.ownedSkins : ["mint", "cobalt"],
      };
    } catch {
      return defaultSave();
    }
  }

  function persistSave() {
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(save));
    } catch {
      // Ignore storage quota errors
    }
  }

  const save = loadSave();
  SFX.setMuted(save.muted);
  updateMuteButton();

  const keys = new Set();

  const game = {
    screen: "menu", // menu | levels | shop | playing | paused | complete | gameover
    coopJoined: false,
    levelIndex: 0,
    level: LEVELS[0],
    cameraY: 0,
    endless: null,
    lastEndlessResult: null,
    elapsed: 0,
    animTime: 0,
    lastTimestamp: 0,
    hitstop: 0,
    shake: 0,
    runCoins: 0,
    runDeliveries: 0,
    runCrashes: 0,
    tutMoved: false,
    lastSalvage: 0,
    players: [],
    passengers: [],
    leaving: [],
    coins: [],
    pickups: [],
    pickupSpawnTimer: 0,
    pickupSpawnsRemaining: 0,
    missiles: [],
    barrels: [],
    rocks: [],
    spawners: [],
    debris: [],
    particles: [],
    explosions: [],
    popups: [],
    motes: [],
    village: null,
    portal: null,
    lastResult: null,
  };

  // Online co-op connection state (WebRTC data channel via PeerJS)
  const net = {
    mode: "offline", // offline | host | guest
    code: "",
    peer: null,
    conn: null,
    guestConnected: false,
    keys: { left: false, right: false, thrust: false },
    lastInputAt: 0,
    sendTimer: 0,
    inputDirty: false,
    inputSendTimer: 0,
    lastSentInput: "",
    guestOverlayShown: false,
    guestMenuOpen: false,
    guestLevelLoaded: false,
    onlineMessage: "",
    onlineMessageIsError: false,
    connectTimer: 0,
    openTimer: null,
    connTimer: null,
    statusTimer: null,
    levelTimer: null,
  };

  const PEER_PREFIX = "alientransporter-v1-";
  const ROOM_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  // Public STUN servers so online co-op discovers a direct route across home networks/NATs.
  // (No TURN relay is bundled: the old public openrelay service is retired, and dead TURN
  // entries slow ICE gathering. If both peers sit behind strict/symmetric NATs, the ICE
  // failure path reports an actionable message instead of hanging silently.)
  const PEER_ICE_SERVERS = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:global.stun.twilio.com:3478" },
  ];
  const PEER_OPTIONS = {
    debug: 0,
    config: {
      iceServers: PEER_ICE_SERVERS,
      iceCandidatePoolSize: 4,
    },
  };
  let menuNotice = "";
  let overlayBack = null; // Esc handler for the currently visible overlay (levels/shop/online/confirm)
  let confirmCancel = null; // Cancel handler while a confirm dialog is open
  let chromeInRun = null; // Cached body class state for hiding game chrome on menu screens

  // Deterministic PRNG for rock shapes & village props (zero jitter!)
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a += 0x6d2b79f5;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function initMotes() {
    game.motes = [];
    for (let i = 0; i < 42; i += 1) {
      game.motes.push({
        x: Math.random() * WORLD.width,
        y: Math.random() * WORLD.height,
        r: 1 + Math.random() * 2.1,
        vx: (Math.random() - 0.5) * 0.22,
        vy: -0.06 - Math.random() * 0.18,
        phase: Math.random() * Math.PI * 2,
      });
    }
  }
  initMotes();

  function getSkin(id) {
    return SKINS.find((s) => s.id === id) || SKINS[0];
  }

  function getStats() {
    const u = save.upgrades;
    return {
      maxFuel: 100 + u.fuel * 26,
      fuelBurn: Math.max(0.1, 0.185 - u.fuel * 0.018),
      thrust: 0.106 + u.thrust * 0.01,
      sideForce: 0.044 + u.thrust * 0.007,
      maxHull: 100 + u.hull * 28,
      damageScale: Math.max(0.55, 1 - u.hull * 0.1),
      magnetRadius: u.magnet === 0 ? 0 : 72 + u.magnet * 38,
      thrusterHp: 50 + u.hull * 8,
    };
  }

  // ---------- Procedural rocky village generator ----------
  function buildVillageCache(level) {
    const rand = mulberry32(level.id * 9973 + 137);
    const theme = THEMES[level.theme] || THEMES.outpost;

    // Generate organic jagged polygon outlines & strata for every terrain block
    const rockShapes = level.terrain.map((rect, idx) => {
      const kind = rect.kind || "";
      const isFloor = kind ? kind === "floor" : idx === 1;
      const isCeiling = kind ? kind === "ceiling" : idx === 0;
      const isLeftWall = kind ? kind === "leftwall" : idx === 2;
      const isRightWall = kind ? kind === "rightwall" : idx === 3;
      const isBorder = kind
        ? kind === "floor" || kind === "leftwall" || kind === "rightwall" || kind === "ceiling"
        : idx < 4;

      const pts = [];
      if (!isBorder) {
        // Floating rocky island / cliff ledge
        const topSteps = Math.max(4, Math.floor(rect.w / 28));
        for (let i = 0; i <= topSteps; i += 1) {
          const x = rect.x + (rect.w * i) / topSteps;
          const jitter = i === 0 || i === topSteps ? 0 : (rand() - 0.5) * 3;
          pts.push({ x, y: rect.y + jitter });
        }
        // Craggy right face
        pts.push({ x: rect.x + rect.w + 4 + rand() * 5, y: rect.y + rect.h * 0.45 });
        pts.push({ x: rect.x + rect.w - 2 + rand() * 4, y: rect.y + rect.h + 2 });
        // Tapered rocky underside with little hanging crags/stalactites
        const botSteps = Math.max(3, Math.floor(rect.w / 26));
        const depthBase = Math.min(34, Math.max(12, rect.h * 0.72));
        for (let i = botSteps - 1; i >= 1; i -= 1) {
          const t = i / botSteps;
          const x = rect.x + rect.w * t;
          const bulge = Math.sin(t * Math.PI) * depthBase * (0.45 + rand() * 0.8);
          const spike = rect.w > 110 && rand() < 0.35 ? 10 + rand() * 14 : 0;
          pts.push({ x, y: rect.y + rect.h + bulge + spike });
        }
        // Craggy left face
        pts.push({ x: rect.x + 2 - rand() * 4, y: rect.y + rect.h + 2 });
        pts.push({ x: rect.x - 4 - rand() * 5, y: rect.y + rect.h * 0.45 });
      } else if (isFloor) {
        // Uneven rocky ground rim along cavern floor
        const steps = 26;
        for (let i = 0; i <= steps; i += 1) {
          const x = rect.x + (rect.w * i) / steps;
          pts.push({ x, y: rect.y + (rand() - 0.5) * 5 });
        }
        pts.push({ x: rect.x + rect.w, y: rect.y + rect.h });
        pts.push({ x: rect.x, y: rect.y + rect.h });
      } else if (isCeiling) {
        // Stalactite-lined ceiling
        pts.push({ x: rect.x, y: rect.y });
        pts.push({ x: rect.x + rect.w, y: rect.y });
        const steps = 34;
        for (let i = steps; i >= 0; i -= 1) {
          const x = rect.x + (rect.w * i) / steps;
          const nearSpawner = (level.rockSpawners || []).some((s) => Math.abs(s.x - x) < 28);
          const drop = nearSpawner ? 0 : rand() < 0.28 ? 8 + rand() * 16 : rand() * 6;
          pts.push({ x, y: rect.y + rect.h + drop });
        }
      } else if (isLeftWall) {
        pts.push({ x: rect.x, y: rect.y });
        pts.push({ x: rect.x + rect.w, y: rect.y });
        const steps = 18;
        for (let i = 1; i < steps; i += 1) {
          const y = rect.y + (rect.h * i) / steps;
          pts.push({ x: rect.x + rect.w + (rand() - 0.2) * 10, y });
        }
        pts.push({ x: rect.x + rect.w, y: rect.y + rect.h });
        pts.push({ x: rect.x, y: rect.y + rect.h });
      } else if (isRightWall) {
        pts.push({ x: rect.x + rect.w, y: rect.y });
        pts.push({ x: rect.x, y: rect.y });
        const steps = 18;
        for (let i = 1; i < steps; i += 1) {
          const y = rect.y + (rect.h * i) / steps;
          pts.push({ x: rect.x - (rand() - 0.2) * 10, y });
        }
        pts.push({ x: rect.x, y: rect.y + rect.h });
        pts.push({ x: rect.x + rect.w, y: rect.y + rect.h });
      }

      // Cracks & mineral striations inside rock
      const cracks = [];
      const count = isBorder ? 12 : Math.max(2, Math.floor((rect.w * rect.h) / 1800));
      for (let i = 0; i < count; i += 1) {
        const cx = rect.x + 10 + rand() * Math.max(10, rect.w - 20);
        const cy = rect.y + 6 + rand() * Math.max(8, rect.h - 10);
        cracks.push({
          x1: cx,
          y1: cy,
          x2: cx + (rand() - 0.5) * 26,
          y2: cy + 6 + rand() * 14,
          mineral: rand() < 0.28,
        });
      }

      // Surface boulders / pebbles / flora tufts on non-pad ledge edges
      const props = [];
      if (!isBorder && rect.h < 60 && rect.w > 80) {
        const padOnRect = level.pads.find(
          (p) => Math.abs(p.y + p.h - rect.y) < 2 && p.x >= rect.x && p.x + p.w <= rect.x + rect.w,
        );
        const leftGap = padOnRect ? padOnRect.x - rect.x : rect.w * 0.4;
        const rightGap = padOnRect ? rect.x + rect.w - (padOnRect.x + padOnRect.w) : rect.w * 0.4;
        if (leftGap > 14) {
          props.push({
            x: rect.x + 8 + rand() * Math.max(4, leftGap - 14),
            y: rect.y,
            type: rand() < 0.55 ? "rock" : "flora",
            size: 5 + rand() * 5,
          });
        }
        if (rightGap > 14) {
          props.push({
            x: (padOnRect ? padOnRect.x + padOnRect.w : rect.x + rect.w * 0.6) + 6 + rand() * Math.max(4, rightGap - 12),
            y: rect.y,
            type: rand() < 0.55 ? "rock" : "flora",
            size: 5 + rand() * 5,
          });
        }
      }

      return { rect, pts, cracks, props, isBorder, isFloor, isCeiling, isWall: isLeftWall || isRightWall };
    });

    // Scattered floor boulders & glowing mushrooms away from pads/barrels
    const floorProps = [];
    for (let x = 58; x < WORLD.width - 58; x += 48 + rand() * 52) {
      const blocked =
        level.pads.some((p) => p.y > 620 && x > p.x - 24 && x < p.x + p.w + 24) ||
        level.barrels.some((b) => Math.abs(b.x - x) < 34);
      if (blocked) continue;
      floorProps.push({
        x,
        y: WORLD.height - 42,
        type: rand() < 0.5 ? "boulder" : rand() < 0.72 ? "mushroom" : "crystal",
        size: 6 + rand() * 9,
      });
    }

    // Alien houses seated cleanly on every landing pad!
    const houseStyles = ["dome", "mushroom", "tower"];
    const houseColors = [
      { wall: "#d7c9a8", roof: theme.rim, accent: "#ffd97d" },
      { wall: "#b8cad6", roof: "#ff9b71", accent: "#fff0a8" },
      { wall: "#c7d4c0", roof: "#7fd6d6", accent: "#ffe394" },
      { wall: "#d8c4d4", roof: "#e8a0ff", accent: "#fff3b5" },
    ];
    const houses = level.pads.map((pad, idx) => {
      // Place house on the right side (unless repair icon is on right & fuel on left, then center-right!)
      const side = idx % 2 === 0 ? "right" : "left";
      const hw = 34;
      const hh = 28 + (idx % 3 === 2 ? 7 : 0);
      const hx = side === "right" ? pad.x + pad.w - hw - 18 : pad.x + 18;
      // Wait spot is closer to center of pad so ship lands right beside the cottage
      const waitX = side === "right" ? pad.x + pad.w * 0.44 : pad.x + pad.w * 0.56;
      const doorX = hx + hw / 2;
      const pal = houseColors[(idx + level.id) % houseColors.length];
      return {
        padId: pad.id,
        style: houseStyles[(idx + level.id) % houseStyles.length],
        side,
        x: hx,
        y: pad.y - hh,
        w: hw,
        h: hh,
        doorX,
        waitX,
        doorOpen: 0,
        chimneyX: hx + (side === "right" ? hw - 7 : 7),
        palette: pal,
        lampX: side === "right" ? pad.x + pad.w - 8 : pad.x + 8,
        padY: pad.y,
        smokePhase: rand() * Math.PI * 2,
      };
    });

    // Warm string-light cables connecting nearby village homes!
    const strings = [];
    for (let i = 0; i < houses.length; i += 1) {
      for (let j = i + 1; j < houses.length; j += 1) {
        const a = houses[i];
        const b = houses[j];
        const dist = Math.hypot(a.doorX - b.doorX, a.padY - b.padY);
        if (dist > 150 && dist < 440 && Math.abs(a.padY - b.padY) < 220) {
          strings.push({
            x1: a.lampX,
            y1: a.padY - 26,
            x2: b.lampX,
            y2: b.padY - 26,
            sag: 22 + rand() * 24,
            lights: Math.max(4, Math.floor(dist / 42)),
          });
          if (strings.length >= 4) break;
        }
      }
      if (strings.length >= 4) break;
    }

    // Background cliffside village burrows (warm distant windows in rock)
    const burrows = [];
    for (let i = 0; i < 16; i += 1) {
      const bx = 90 + rand() * (WORLD.width - 180);
      const ridgeY = 420 + Math.sin(bx * 0.008 + level.id) * 65 + Math.cos(bx * 0.021) * 28;
      const by = ridgeY + 28 + rand() * 140;
      if (by > WORLD.height - 65) continue;
      burrows.push({
        x: bx,
        y: by,
        w: 12 + rand() * 10,
        h: 8 + rand() * 7,
        glow: 0.45 + rand() * 0.45,
        phase: rand() * Math.PI * 2,
      });
    }

    // Support stilts anchoring floating ledges into rock below
    const stilts = [];
    rockShapes.forEach((shape) => {
      if (shape.isBorder) return;
      const rect = shape.rect;
      if (rect.h > 60) return;
      const below = level.terrain.find(
        (other) =>
          other !== rect &&
          other.y > rect.y + rect.h &&
          other.x < rect.x + rect.w &&
          other.x + other.w > rect.x,
      );
      if (below && below.y - (rect.y + rect.h) < 170) {
        stilts.push({
          x1: rect.x + 20,
          x2: rect.x + rect.w - 20,
          y1: rect.y + rect.h + 4,
          y2: below.y + 4,
        });
      }
    });

    return { rockShapes, floorProps, houses, strings, burrows, stilts };
  }

  // ---------- Endless vertical run generator ----------
  const ENDLESS_SECTOR_H = 560;
  const ENDLESS_FLOOR_Y = WORLD.height - 42;

  function rectsOverlap(a, b, margin = 0) {
    return (
      a.x < b.x + b.w + margin &&
      a.x + a.w + margin > b.x &&
      a.y < b.y + b.h + margin &&
      a.y + a.h + margin > b.y
    );
  }

  function endlessPad(id, x, rectY, w, opts = {}) {
    return {
      id,
      label: "",
      x,
      y: rectY - 12,
      w,
      h: 12,
      fuel: Boolean(opts.fuel),
      repair: Boolean(opts.repair),
    };
  }

  function buildEndlessLevel() {
    const themeKeys = Object.keys(THEMES);
    const theme = themeKeys[Math.floor(Math.random() * themeKeys.length)];
    const seed = (Math.floor(Math.random() * 0x7fffffff) ^ (Date.now() & 0xffffff)) >>> 0;
    return {
      id: 2000 + (seed % 7000),
      name: "Endless Skies",
      subtitle: "Climb the spires and carry aliens to higher pads for score, fuel and repairs",
      theme,
      goal: 999999999,
      versusTime: 9999,
      parTime: 9999,
      silverTime: 9999,
      gravity: 0.056,
      endless: true,
      endlessSeed: seed,
      endlessSector: 0,
      spawn: { p1: { x: 600, y: 560 }, p2: { x: 720, y: 560 } },
      exit: { x: 600, y: 90 },
      terrain: [],
      pads: [],
      coins: [],
      pickups: [],
      missiles: [],
      barrels: [],
      rockSpawners: [],
      lasers: [],
    };
  }

  function generateEndlessSector(i) {
    const end = game.endless;
    const level = game.level;
    const rand = end.rng;
    const top = 118 - i * ENDLESS_SECTOR_H;
    const newTerrain = [];
    const newPads = [];
    const newCoins = [];
    const newLasers = [];
    const addTerrain = (r) => { level.terrain.push(r); newTerrain.push(r); return r; };
    const addPad = (p) => { level.pads.push(p); newPads.push(p); return p; };

    if (i === 0) {
      addTerrain({ x: 0, y: ENDLESS_FLOOR_Y, w: WORLD.width, h: 42, kind: "floor" });
      addTerrain({ x: 0, y: top, w: WORLD.wall, h: ENDLESS_FLOOR_Y - top, kind: "leftwall" });
      addTerrain({ x: WORLD.width - WORLD.wall, y: top, w: WORLD.wall, h: ENDLESS_FLOOR_Y - top, kind: "rightwall" });
      addPad(endlessPad("e0a", 92, ENDLESS_FLOOR_Y, 138, { fuel: true }));
      addPad(endlessPad("e0b", 536, ENDLESS_FLOOR_Y, 128, { repair: true }));
      addPad(endlessPad("e0c", 970, ENDLESS_FLOOR_Y, 138, { fuel: true }));
      addTerrain({ x: 468, y: 408, w: 264, h: 24 });
      addPad(endlessPad("e0d", 536, 408, 128));
      const startCoins = [
        { x: 300, y: 575 }, { x: 900, y: 575 }, { x: 600, y: 320 },
        { x: 350, y: 480 }, { x: 850, y: 480 }, { x: 720, y: 610 },
      ];
      startCoins.forEach((c) => { level.coins.push(c); newCoins.push(c); });
      level.pickups.push({ x: 600, y: 300, type: "shield" });
      const payload = { i, top, terrain: newTerrain, pads: newPads, coins: newCoins, lasers: newLasers };
      if (end.sectors) end.sectors[i] = payload;
      return payload;
    }

    // Continuous side walls for this cave layer
    addTerrain({ x: 0, y: top, w: WORLD.wall, h: ENDLESS_SECTOR_H, kind: "leftwall" });
    addTerrain({ x: WORLD.width - WORLD.wall, y: top, w: WORLD.wall, h: ENDLESS_SECTOR_H, kind: "rightwall" });

    const ySlots = [top + 92, top + 246, top + 400];
    const kinds = ["left", "center", "right"];
    const rot = i % 3;
    const order = [kinds[rot], kinds[(rot + 1) % 3], kinds[(rot + 2) % 3]];
    const fuelSlot = i % 3;
    const repairSlot = i % 2 === 0 ? (fuelSlot + 1) % 3 : -1;

    for (let k = 0; k < 3; k += 1) {
      const y = ySlots[k];
      const kind = order[k];
      const padW = kind === "center" ? 112 + Math.floor(rand() * 20) : 116 + Math.floor(rand() * 18);
      let padX;
      let ledge;
      if (kind === "left") {
        padX = 54 + Math.floor(rand() * 58);
        ledge = { x: 26, y, w: padX + padW + 24 - 26, h: 24 };
      } else if (kind === "right") {
        padX = WORLD.width - 26 - 40 - padW - Math.floor(rand() * 52);
        ledge = { x: padX - 24, y, w: WORLD.width - 26 - (padX - 24), h: 24 };
      } else {
        padX = 450 + Math.floor(rand() * 190);
        ledge = { x: padX - 28, y, w: padW + 56, h: 24 };
      }
      addTerrain(ledge);
      addPad(endlessPad(`e${i}_${k}`, padX, y, padW, {
        fuel: k === fuelSlot,
        repair: k === repairSlot,
      }));
    }

    // A few easy-to-grab coins scattered between terraces
    const coinYs = [top + 170, top + 323, top + 492, top + 60];
    for (let k = 0; k < 3; k += 1) {
      let placed = null;
      for (let tries = 0; tries < 14 && !placed; tries += 1) {
        const x = 120 + rand() * (WORLD.width - 240);
        const y = coinYs[k] + (rand() - 0.5) * 20;
        const test = { x: x - 10, y: y - 10, w: 20, h: 20 };
        const blocked =
          level.terrain.slice(-7).some((r) => rectsOverlap(test, r, 8)) ||
          newPads.some((p) => rectsOverlap(test, p, 14));
        if (!blocked) placed = { x, y };
      }
      if (placed) { level.coins.push(placed); newCoins.push(placed); }
    }
    level.pickups.push({ x: 600, y: top + 323 });

    // Sparse timed laser gates: only occasional layers and always with clear lanes.
    if (i >= 3 && i % 2 === 1 && rand() < 0.8) {
      for (let tries = 0; tries < 26; tries += 1) {
        const horizontal = rand() < 0.55;
        const len = 120 + Math.floor(rand() * 120);
        let lz;
        if (horizontal) {
          lz = {
            x: 190 + rand() * 540,
            y: top + 135 + rand() * 290,
            w: len, h: 6,
            on: 0.8 + rand() * 0.3, off: 2.2 + rand() * 0.6, phase: rand() * 2,
          };
        } else {
          lz = {
            x: 190 + rand() * 820,
            y: top + 110 + rand() * 240,
            w: 6, h: len,
            on: 0.8 + rand() * 0.3, off: 2.2 + rand() * 0.6, phase: rand() * 2,
          };
        }
        if (lz.x < 86 || lz.x + lz.w > WORLD.width - 86) continue;
        if (lz.y < top + 40 || lz.y + lz.h > top + 520) continue;
        const clearance = { x: lz.x - 16, y: lz.y - 16, w: lz.w + 32, h: lz.h + 32 };
        const blocked =
          level.terrain.some((r) =>
            r.kind !== "leftwall" && r.kind !== "rightwall" && rectsOverlap(clearance, r, 26)) ||
          newPads.some((p) =>
            rectsOverlap({ x: lz.x - 68, y: lz.y - 68, w: lz.w + 136, h: lz.h + 136 }, p, 0));
        if (blocked) continue;
        level.lasers.push(lz);
        newLasers.push(lz);
        break;
      }
    }

    const payload = { i, top, terrain: newTerrain, pads: newPads, coins: newCoins, lasers: newLasers };
    if (end.sectors) end.sectors[i] = payload;
    return payload;
  }

  function initEndlessState() {
    const level = game.level;
    const seed = level.endlessSeed || ((Math.random() * 0x7fffffff) | 0);
    level.endlessSeed = seed;
    level.terrain = [];
    level.pads = [];
    level.coins = [];
    level.pickups = [];
    level.missiles = [];
    level.barrels = [];
    level.rockSpawners = [];
    level.lasers = [];
    game.endless = {
      active: true,
      seed,
      rng: mulberry32(seed),
      sectorIndex: 0,
      cameraY: 0,
      maxSector: 0,
      score: 0,
      altitude: 0,
      streak: 0,
      startBest: save.endlessBest || 0,
      sectors: [],
    };
    game.cameraY = 0;
    for (let i = 0; i < 3; i += 1) {
      generateEndlessSector(i);
      game.endless.sectorIndex = i;
    }
    level.endlessSector = game.endless.sectorIndex;
    level._collisionRectKey = "";
    level._collisionRects = null;
  }

  function initEndlessStateFromLevel() {
    const level = game.level;
    const seed = level.endlessSeed || 1;
    const sectorIndex = Math.max(0, Number(level.endlessSector) || 0);
    game.endless = {
      active: true,
      seed,
      rng: mulberry32(seed),
      sectorIndex,
      cameraY: 0,
      maxSector: 0,
      score: 0,
      altitude: 0,
      streak: 0,
      startBest: save.endlessBest || 0,
      sectors: [],
    };
    game.cameraY = 0;
    level._collisionRectKey = "";
    level._collisionRects = null;
  }

  function ensureEndlessSectors() {
    const end = game.endless;
    if (!end || net.mode === "guest") return;
    const targetTop = game.cameraY - 900;
    let guard = 0;
    while (118 - end.sectorIndex * ENDLESS_SECTOR_H > targetTop && guard < 8) {
      guard += 1;
      const idx = end.sectorIndex + 1;
      const payload = generateEndlessSector(idx);
      end.sectorIndex = idx;
      game.level.endlessSector = idx;
      if (game.coins) {
        payload.coins.forEach((c) => {
          const id = game.coins.length;
          game.coins.push({ id, x: c.x, y: c.y, baseY: c.y, active: true, phase: id * 0.7 });
        });
      }
      if (game.village) game.village = buildVillageCache(game.level);
      if (net.mode === "host" && net.guestConnected) {
        sendToGuest({ t: "sector", terrain: payload.terrain, pads: payload.pads, coins: payload.coins, lasers: payload.lasers });
      }
    }
  }

  function addEndlessScore(amount) {
    if (!game.endless || !game.level.endless) return;
    const gain = Math.max(0, Math.round(amount));
    game.endless.score += gain;
    if (game.endless.score > (save.endlessBest || 0)) {
      save.endlessBest = game.endless.score;
      save.endlessBestDrops = Math.max(save.endlessBestDrops || 0, game.runDeliveries);
      persistSave();
    }
  }

  function updateEndlessCamera(dt) {
    const end = game.endless;
    if (!end || !game.level.endless) return;
    const alive = game.players.filter((p) => p.lives > 0 && !p.exited && p.respawnTimer <= 0);
    let focusY;
    if (alive.length > 1) {
      focusY = alive.reduce((sum, p) => sum + p.y, 0) / alive.length;
    } else if (alive.length === 1) {
      focusY = alive[0].y;
    } else if (game.players[0]) {
      focusY = game.players[0].y;
    } else {
      return;
    }
    const target = Math.min(0, focusY - 470);
    end.cameraY += (target - end.cameraY) * (1 - Math.pow(0.88, dt));
    if (focusY < end.cameraY + 110) end.cameraY = focusY - 110;
    if (end.cameraY > 0) end.cameraY = 0;
    game.cameraY = end.cameraY;

    const altitude = Math.max(0, Math.round((ENDLESS_FLOOR_Y - focusY) / 10));
    if (altitude > end.altitude) end.altitude = altitude;

    const sector = Math.max(0, Math.ceil((118 - focusY) / ENDLESS_SECTOR_H));
    if (sector > end.maxSector) {
      const gained = (sector - end.maxSector) * 25;
      end.maxSector = sector;
      addEndlessScore(gained);
      const px = alive[0] ? alive[0].x : WORLD.width / 2;
      addPopup(px, focusY - 54, `SECTOR ${sector + 1}! +${gained}`, "#9be2ff");
    }
    ensureEndlessSectors();
  }

  function findEndlessSafeSpot() {
    const cam = game.cameraY;
    const pads = game.level.pads
      .filter((p) => p.y > cam + 140 && p.y < cam + 600)
      .sort((a, b) => Math.abs(a.y - (cam + 420)) - Math.abs(b.y - (cam + 420)));
    for (const pad of pads) {
      const x = pad.x + pad.w / 2;
      const y = pad.y - 58;
      if (!hitsAnyTerrain(x, y, 30)) return { x, y };
    }
    for (let i = 0; i < 40; i += 1) {
      const x = 110 + Math.random() * (WORLD.width - 220);
      const y = cam + 140 + Math.random() * 400;
      if (!hitsAnyTerrain(x, y, 34)) return { x, y };
    }
    return { x: WORLD.width / 2, y: cam + 340 };
  }

  function spawnEndlessPassenger() {
    const pads = game.level.pads;
    const cam = game.cameraY;
    const viewPads = pads.filter((p) => p.y > cam + 80 && p.y < cam + 610);
    const occupied = new Set(game.passengers.filter((p) => p.active).map((p) => p.startPad));
    let candidates = viewPads.filter((p) => !occupied.has(p.id));
    if (candidates.length === 0) {
      candidates = pads.filter((p) => !occupied.has(p.id) && p.y > cam - 450 && p.y < cam + 900);
    }
    if (candidates.length === 0) return;
    const freeFromPlayers = candidates.filter(
      (pad) => !game.players.some((pl) => pl.landedPad === pad.id),
    );
    const pool = freeFromPlayers.length > 0 ? freeFromPlayers : candidates;
    const start = pool[Math.floor(Math.random() * pool.length)];
    // Endless fares always head upward: drop-offs are higher pads so ferrying aliens
    // is the natural way to climb the spires.
    const riseTo = (p) => start.y - p.y;
    const above = pads.filter((p) => p.id !== start.id && riseTo(p) > 40 && riseTo(p) < 900);
    const destPool = above.length > 0
      ? above
      : pads.filter((p) => p.id !== start.id && Math.abs(p.y - start.y) < 760);
    if (destPool.length === 0) return;
    const closePool = destPool.filter((p) => {
      const rise = riseTo(p);
      return rise > 60 && rise < 560;
    });
    const destList = closePool.length > 0 ? closePool : destPool;
    const dest = destList[Math.floor(Math.random() * destList.length)];
    const palette = ALIEN_PALETTE[Math.floor(Math.random() * ALIEN_PALETTE.length)];
    const house = getHouseForPad(start.id);
    if (house) house.doorOpen = 1;
    game.passengers.push({
      id: `${Date.now()}-${Math.random()}`,
      startPad: start.id,
      destPad: dest.id,
      palette,
      active: true,
      phase: Math.random() * Math.PI * 2,
      walkProgress: 0,
    });
  }

  // ---------- Level setup ----------
  function loadLevelScene(index, activePlay = true, overrideLevel = null) {
    const isOverride = Boolean(overrideLevel);
    game.levelIndex = isOverride ? (overrideLevel.endless ? -1 : index) : Math.max(0, Math.min(LEVELS.length - 1, index));
    game.level = isOverride ? overrideLevel : LEVELS[game.levelIndex];
    game.level._collisionRectKey = "";
    game.level._collisionRects = null;
    game.coopJoined = false;
    game.elapsed = 0;
    game.hitstop = 0;
    game.shake = 0;
    game.runCoins = 0;
    game.runDeliveries = 0;
    game.runCrashes = 0;
    game.tutMoved = false;
    game.lastSalvage = 0;
    game.lastResult = null;
    game.lastEndlessResult = null;
    game.cameraY = 0;
    game.endless = null;
    keys.clear();

    if (game.level.endless) {
      if (overrideLevel && net.mode === "guest") initEndlessStateFromLevel();
      else initEndlessState();
    }

    game.village = buildVillageCache(game.level);

    // Exit portal: hidden until every alien is delivered, then it materialises at a random
    // open spot in the cavern and the players fly into it to leave.
    game.portal = {
      x: 0,
      y: 0,
      radius: 46,
      placed: false,
      open: false,
      openT: 0,
    };

    game.coins = game.level.coins.map((c, idx) => ({
      id: idx,
      x: c.x,
      y: c.y,
      baseY: c.y,
      active: true,
      phase: idx * 0.7,
    }));

    // Bonus pickups DO NOT spawn at the start and NEVER respawn once collected!
    game.pickups = [];
    game.pickupSpawnsRemaining = game.level.endless
      ? 9999
      : Math.min(3, Math.max(2, (game.level.pickups || []).length));
    game.pickupSpawnTimer = 14 + Math.random() * 8;

    game.missiles = game.level.missiles.map((m, idx) => {
      const vertical = Math.abs(m.y2 - m.y1) > Math.abs(m.x2 - m.x1);
      return {
        id: idx,
        x1: m.x1,
        y1: m.y1,
        x2: m.x2,
        y2: m.y2,
        x: m.speed > 0 ? m.x1 : m.x2,
        y: m.speed > 0 ? m.y1 : m.y2,
        speed: Math.abs(m.speed),
        dir: m.speed > 0 ? 1 : -1,
        vertical,
        radius: 10,
      };
    });

    game.barrels = game.level.barrels.map((b, idx) => ({
      id: idx,
      x: b.x,
      y: b.y,
      radius: b.radius || 15,
      spent: false,
      fuse: 0,
    }));

    game.spawners = (game.level.rockSpawners || []).map((s) => ({
      x: s.x,
      interval: s.interval,
      timer: s.phase || 1,
      telegraph: 0,
    }));

    game.rocks = [];
    game.debris = [];
    game.particles = [];
    game.explosions = [];
    game.popups = [];
    game.leaving = [];

    const skinP1 = getSkin(save.selectedSkin);
    const stats = getStats();

    // Every level starts 1-player. Press Enter during campaign play to drop in local
    // Player 2; Endless Run is solo-only.
    game.players = [
      createPlayer({
        id: 1,
        name: "P1",
        spawnX: game.level.spawn.p1.x,
        spawnY: game.level.spawn.p1.y,
        skin: skinP1,
        stats,
        controls: { left: "arrowleft", right: "arrowright", thrust: "arrowup" },
      }),
    ];

    game.passengers = [];
    for (let i = 0; i < MAX_ACTIVE_ALIENS; i += 1) {
      spawnPassenger();
    }

    // Online host: re-create the remote P2 shuttle every time a level (re)starts.
    if (net.mode === "host" && net.guestConnected && !game.level.endless) {
      addPlayer2({ remote: true, silent: true });
    }

    if (activePlay) {
      game.screen = "playing";
      overlay.classList.add("hidden");
      if (document.activeElement && overlay.contains(document.activeElement)) document.activeElement.blur();
      hudRefs.btnPause.textContent = "Pause";
    }

    updateLevelBadge();
    updateHudDom();

    // Host tells the guest which level to load and sends the initial snapshot.
    if (net.mode === "host" && net.guestConnected) {
      sendLevelToGuest();
    }
  }



  function startEndlessRun() {
    // Endless Run is strictly solo: never carry an online room into the run.
    if (net.mode !== "offline") closeNet(true, "host-left");
    loadLevelScene(-1, true, buildEndlessLevel());
  }

  function restartCurrentRun() {
    if (game.level.endless) startEndlessRun();
    else loadLevelScene(game.levelIndex, true);
  }

  function sendLevelToGuest() {
    if (net.mode !== "host" || !net.guestConnected) return;
    net.sendTimer = 0;
    if (game.level.endless && game.endless) game.level.endlessSector = game.endless.sectorIndex;
    const msg = { t: "level", idx: game.levelIndex, snapshot: buildSnapshot() };
    if (game.level.endless) {
      const levelCopy = { ...game.level };
      delete levelCopy._collisionRects;
      delete levelCopy._collisionRectKey;
      msg.level = levelCopy;
    }
    sendToGuest(msg);
  }

  function updateLevelBadge() {
    let tag = "";
    if (net.mode === "host") tag = net.guestConnected ? " · Online Co-op" : " · Online Room";
    else if (net.mode === "guest") tag = " · Online Co-op";
    else if (game.coopJoined) tag = " · Co-op";
    let text;
    if (game.level.endless) {
      const alt = game.endless ? game.endless.altitude : 0;
      const pts = game.endless ? game.endless.score : 0;
      text = `Endless Skies · ${alt}m · ${pts} pts${tag}`;
    } else {
      text = `Lv ${game.level.id} · ${game.level.name}${tag}`;
    }
    if (levelBadge.textContent !== text) levelBadge.textContent = text;
  }

  function addPlayer2(cfg = {}) {
    if (game.level.endless) return null; // Endless Run is a solo flight
    if (game.players.some((p) => p.id === 2)) return null;
    game.coopJoined = true;
    const skinP2 = save.selectedSkin === "nebula" ? getSkin("cobalt") : getSkin("nebula");
    const stats = getStats();
    const p2 = createPlayer({
      id: 2,
      name: "P2",
      spawnX: game.level.spawn.p2.x,
      spawnY: game.level.spawn.p2.y,
      skin: skinP2,
      stats,
      controls: { left: "a", right: "d", thrust: "w" },
    });
    p2.invuln = 2.0;
    p2.remote = Boolean(cfg.remote);
    game.players.push(p2);
    if (!cfg.silent) {
      SFX.powerup();
      emitParticles(p2.x, p2.y, 18, "#ff86a8", 3.0, 2.8, 0.7);
      addPopup(p2.x, p2.y - 34, cfg.remote ? "P2 JOINED ONLINE!" : "P2 JOINED CO-OP!", "#ff86a8");
    }
    updateLevelBadge();
    updateHudDom();
    return p2;
  }

  function dropInPlayer2() {
    if (net.mode === "host") return; // online room: P2 is the connected guest
    if (game.coopJoined || game.screen !== "playing") return;
    if (game.level.endless) {
      const p1 = game.players[0];
      if (p1) addPopup(p1.x, p1.y - 40, "ENDLESS RUN IS SOLO", "#9be2ff");
      return;
    }
    addPlayer2({ remote: false, silent: false });
  }

  // Reads flight input for a player. Solo P1 accepts WASD as well as the arrows; once a local
  // P2 joins, WASD belongs to P2 and P1 keeps the arrows.
  function getPlayerInput(pl) {
    if (pl.remote) {
      return { left: net.keys.left, right: net.keys.right, thrust: net.keys.thrust };
    }
    const soloP1 = pl.id === 1 && !game.players.some((p) => p.id === 2 && !p.remote);
    return {
      left: keys.has(pl.controls.left) || (soloP1 && keys.has("a")),
      right: keys.has(pl.controls.right) || (soloP1 && keys.has("d")),
      thrust: keys.has(pl.controls.thrust) || (soloP1 && keys.has("w")),
    };
  }

  function createPlayer(cfg) {
    return {
      id: cfg.id,
      name: cfg.name,
      controls: cfg.controls,
      skin: cfg.skin,
      spawnX: cfg.spawnX,
      spawnY: cfg.spawnY,
      x: cfg.spawnX,
      y: cfg.spawnY,
      vx: 0,
      vy: 0,
      angle: 0,
      angVel: 0,
      fuel: cfg.stats.maxFuel,
      maxFuel: cfg.stats.maxFuel,
      hull: cfg.stats.maxHull,
      maxHull: cfg.stats.maxHull,
      deliveries: 0,
      coins: 0,
      score: 0,
      lives: 3,
      landed: false,
      landedPad: null,
      passenger: null,
      shield: false,
      magnetTimer: 0,
      invuln: 0,
      respawnTimer: 0,
      exited: false,
      flash: 0,
      thrusting: false,
      pickupCooldown: 0,
      squish: 0,
      thrusters: {
        left: { hp: cfg.stats.thrusterHp, maxHp: cfg.stats.thrusterHp, broken: false, hitFlash: 0 },
        right: { hp: cfg.stats.thrusterHp, maxHp: cfg.stats.thrusterHp, broken: false, hitFlash: 0 },
      },
      sideContact: false,
      sideRolling: false,
      groundContact: false,
      tipTime: 0,
      tipDamaged: false,
      damagedSkid: false,
      smokeTimer: 0,
      remote: false,
      overturnStrain: 0,
      tipWarned: false,
      groundedTimer: 0,
    };
  }

  function getHouseForPad(padId) {
    return game.village ? game.village.houses.find((h) => h.padId === padId) : null;
  }

  function spawnPassenger() {
    if (game.level.endless) {
      spawnEndlessPassenger();
      return;
    }
    const pads = game.level.pads;
    const occupied = new Set(game.passengers.filter((p) => p.active).map((p) => p.startPad));
    const candidates = pads.filter((p) => !occupied.has(p.id));
    if (candidates.length === 0) return;

    const freeFromPlayers = candidates.filter(
      (pad) => !game.players.some((pl) => pl.landedPad === pad.id),
    );
    const pool = freeFromPlayers.length > 0 ? freeFromPlayers : candidates;
    const start = pool[Math.floor(Math.random() * pool.length)];

    let dest = pads[Math.floor(Math.random() * pads.length)];
    let guard = 0;
    while (dest.id === start.id && guard < 20) {
      dest = pads[Math.floor(Math.random() * pads.length)];
      guard += 1;
    }

    const palette = ALIEN_PALETTE[Math.floor(Math.random() * ALIEN_PALETTE.length)];
    const house = getHouseForPad(start.id);
    if (house) house.doorOpen = 1;

    game.passengers.push({
      id: `${Date.now()}-${Math.random()}`,
      startPad: start.id,
      destPad: dest.id,
      palette,
      active: true,
      phase: Math.random() * Math.PI * 2,
      walkProgress: 0, // 0 = inside house doorway, 1 = waiting on pad!
    });
  }

  // ---------- Confirm dialog & run safety ----------
  function hasRunProgress() {
    if (game.screen === "gameover") return false;
    if (game.level.endless) return true;
    return game.elapsed > 2.5 || game.runDeliveries > 0 || game.runCoins > 0;
  }

  function renderConfirmOverlay({ eyebrow = "Confirm", title, body, confirmLabel, cancelLabel = "Keep Flying", onConfirm }) {
    const prevScreen = game.screen;
    game.screen = "paused";
    SFX.setThrust(0);
    hudRefs.btnPause.textContent = "Resume";
    overlayBack = null;
    confirmCancel = () => {
      confirmCancel = null;
      if (prevScreen === "paused") {
        renderPauseOverlay();
      } else {
        game.screen = "playing";
        game.lastTimestamp = performance.now();
        overlay.classList.add("hidden");
        hudRefs.btnPause.textContent = "Pause";
        if (document.activeElement && overlay.contains(document.activeElement)) document.activeElement.blur();
      }
    };
    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">${eyebrow}</p>
        <h2>${title}</h2>
        <p class="subtitle">${body}</p>
        <div class="btn-row">
          <button class="btn btn-primary" id="act-confirm-yes">${confirmLabel}</button>
          <button class="btn btn-ghost" id="act-confirm-no">${cancelLabel}</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");
    overlay.querySelector("#act-confirm-yes").addEventListener("click", () => {
      SFX.click();
      confirmCancel = null;
      onConfirm();
    });
    overlay.querySelector("#act-confirm-no").addEventListener("click", () => {
      SFX.click();
      if (confirmCancel) confirmCancel();
    });
  }

  function confirmRestartRun() {
    if (net.mode === "guest") return;
    const endless = Boolean(game.level.endless);
    renderConfirmOverlay({
      eyebrow: endless ? "Endless Run" : `Level ${game.level.id}`,
      title: endless ? "Start a new run?" : "Restart this level?",
      body: endless
        ? "Your current endless score and altitude will be lost."
        : "Your progress on this run will be lost.",
      confirmLabel: endless ? "New Run" : "Restart Level",
      onConfirm: () => restartCurrentRun(),
    });
  }

  function confirmLeaveRun() {
    renderConfirmOverlay({
      eyebrow: net.mode === "host" ? "Online Co-op · Host" : net.mode === "guest" ? "Online Co-op" : "Main Menu",
      title: "Leave this run?",
      body:
        net.mode === "host"
          ? "Leaving closes the online room for both pilots."
          : net.mode === "guest"
            ? "Leaving disconnects you from the host's room."
            : "Your progress on this run will be lost.",
      confirmLabel: net.mode === "offline" ? "Main Menu" : "Leave Room",
      cancelLabel: "Keep Flying",
      onConfirm: () => showMenu(),
    });
  }

  // ---------- Input ----------
  document.addEventListener("keydown", (event) => {
    const key = event.key.toLowerCase();
    const target = event.target;
    const interactive = Boolean(
      target &&
        typeof target.closest === "function" &&
        target.closest("button, input, textarea, select, a, [contenteditable='true']"),
    );
    // Let focused buttons/inputs handle Enter and Space themselves.
    if (interactive && (key === " " || key === "enter")) return;

    const guestInRoom = net.mode === "guest" && net.guestLevelLoaded;
    const playingLike = game.screen === "playing" || guestInRoom;
    if (playingLike && ["arrowup", "arrowdown", "arrowleft", "arrowright", " "].includes(key)) {
      event.preventDefault();
    }
    SFX.unlock();

    // Guest in an online room: input is forwarded to the host; Esc/P toggles the room menu.
    if (guestInRoom) {
      if ((key === "p" || key === "escape") && !event.repeat) {
        if (net.guestMenuOpen) closeGuestLeaveOverlay();
        else openGuestLeaveOverlay();
        return;
      }
      if (key === "m" && !event.repeat) {
        toggleMute();
        return;
      }
      if (["arrowup", "arrowdown", "arrowleft", "arrowright", "w", "a", "s", "d"].includes(key)) {
        keys.add(key);
      }
      return;
    }

    if ((key === "p" || key === "escape") && !event.repeat) {
      if (confirmCancel) {
        confirmCancel();
        return;
      }
      if (key === "escape" && overlayBack) {
        SFX.click();
        overlayBack();
        return;
      }
    }

    if ((key === "p" || key === "escape") && !event.repeat) {
      if (game.screen === "playing") {
        setPaused(true);
        return;
      }
      if (game.screen === "paused") {
        setPaused(false);
        return;
      }
    }

    if (key === "enter" && !event.repeat && game.screen === "playing" && !game.coopJoined) {
      dropInPlayer2();
      return;
    }

    if (key === "r" && !event.repeat) {
      if (game.screen === "playing") {
        if (hasRunProgress()) {
          confirmRestartRun();
          return;
        }
      } else if (game.screen === "paused") {
        SFX.click();
        restartCurrentRun();
        return;
      } else if (game.screen === "gameover") {
        SFX.click();
        restartCurrentRun();
        return;
      }
    }

    if (key === "m" && !event.repeat) {
      toggleMute();
      return;
    }

    if ((key === " " || key === "enter") && !event.repeat) {
      if (game.screen === "complete" && game.levelIndex < LEVELS.length - 1) {
        event.preventDefault();
        SFX.click();
        loadLevelScene(game.levelIndex + 1, true);
        return;
      }
      if (game.screen === "gameover") {
        event.preventDefault();
        SFX.click();
        restartCurrentRun();
        return;
      }
    }

    if (game.screen === "playing" && ["arrowup", "arrowdown", "arrowleft", "arrowright", "w", "a", "s", "d", " "].includes(key)) {
      keys.add(key);
    }
  });

  document.addEventListener("keyup", (event) => {
    keys.delete(event.key.toLowerCase());
  });

  function autoPauseOnBlur() {
    keys.clear();
    SFX.setThrust(0);
    if (game.screen !== "playing" || net.mode === "guest" || confirmCancel) return;
    setPaused(true);
  }

  window.addEventListener("blur", autoPauseOnBlur);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) autoPauseOnBlur();
  });

  hudRefs.btnMute.addEventListener("click", () => {
    SFX.unlock();
    toggleMute();
  });
  hudRefs.btnRestart.addEventListener("click", () => {
    SFX.unlock();
    if (net.mode === "guest") return; // only the host restarts the shared run
    SFX.click();
    if (game.screen === "playing") {
      if (hasRunProgress()) confirmRestartRun();
      else restartCurrentRun();
    } else if (game.screen === "paused") {
      if (!confirmCancel) restartCurrentRun();
    } else if (game.screen === "complete" || game.screen === "gameover") {
      restartCurrentRun();
    }
  });
  hudRefs.btnPause.addEventListener("click", () => {
    SFX.unlock();
    if (net.mode === "guest") {
      if (net.guestLevelLoaded) {
        if (net.guestMenuOpen) closeGuestLeaveOverlay();
        else openGuestLeaveOverlay();
      }
      return;
    }
    if (game.screen === "playing") setPaused(true);
    else if (game.screen === "paused") setPaused(false);
  });
  hudRefs.btnMenu.addEventListener("click", () => {
    SFX.unlock();
    SFX.click();
    if (game.screen === "playing") {
      confirmLeaveRun();
      return;
    }
    showMenu();
  });

  function toggleMute() {
    save.muted = SFX.toggleMute();
    persistSave();
    updateMuteButton();
  }

  function updateMuteButton() {
    hudRefs.btnMute.textContent = save.muted ? "Sound Off" : "Sound On";
    hudRefs.btnMute.classList.toggle("active", save.muted);
  }

  function setPaused(paused) {
    if (paused) {
      if (game.screen !== "playing") return;
      game.screen = "paused";
      SFX.setThrust(0);
      renderPauseOverlay();
    } else {
      game.screen = "playing";
      game.lastTimestamp = performance.now();
      overlay.classList.add("hidden");
      confirmCancel = null;
      overlayBack = null;
      if (document.activeElement && overlay.contains(document.activeElement)) document.activeElement.blur();
    }
    hudRefs.btnPause.textContent = paused ? "Resume" : "Pause";
  }

  // ---------- Overlays ----------
  function showMenu(notice = "") {
    closeNet(true, "host-left");
    menuNotice = notice || "";
    game.screen = "menu";
    SFX.setThrust(0);
    hudRefs.btnPause.textContent = "Pause";
    confirmCancel = null;
    overlayBack = null;
    loadLevelScene(Math.min(save.unlocked - 1, LEVELS.length - 1), false);
    renderMenuOverlay();
  }

  function renderMenuOverlay() {
    game.screen = "menu";
    overlayBack = null;
    const totalStars = Object.values(save.stars).reduce((a, b) => a + b, 0);
    const maxStars = LEVELS.length * 3;
    const noticeHtml = menuNotice ? `<p class="online-notice">${escapeHtml(menuNotice)}</p>` : "";
    menuNotice = "";
    overlay.innerHTML = `
      <div class="card">
        <p class="eyebrow">Classic Cavern Space-Taxi · Solo &amp; Co-op</p>
        <h2 class="title-xl">Alien Transporter</h2>
        <p class="subtitle">
          Ferry aliens between village homes. Fly with the arrow keys or WASD, land gently, refuel,
          and keep both side thrusters in one piece. Press <strong>Enter</strong> to drop in a
          second local pilot, host an online room to fly with a friend, or take on the solo Endless Run.
        </p>
        ${noticeHtml}

        <div class="stat-strip">
          <div class="stat-box"><small>Bank</small><strong style="color:#f6b83f">${save.bank} Coins</strong></div>
          <div class="stat-box"><small>Stars</small><strong>${totalStars} / ${maxStars} ★</strong></div>
          <div class="stat-box"><small>Unlocked</small><strong>${save.unlocked} / ${LEVELS.length}</strong></div>
          <div class="stat-box"><small>Endless Best</small><strong>${save.endlessBest || 0} pts</strong></div>
        </div>

        <div class="btn-row">
          <button class="btn btn-primary" id="act-play">Play Campaign</button>
          <button class="btn btn-secondary" id="act-endless">Endless Run (Solo)</button>
          <button class="btn btn-secondary" id="act-online">Online Co-op</button>
          <button class="btn btn-ghost" id="act-levels">Select Level</button>
          <button class="btn btn-ghost" id="act-shop">Hangar Shop</button>
        </div>

        <label class="toggle-chip">
          <input type="checkbox" id="act-auto-level" ${save.autoLevel ? "checked" : ""} />
          <span>Keep ship level automatically (off = manual tilt)</span>
        </label>
      </div>
    `;
    overlay.classList.remove("hidden");

    overlay.querySelector("#act-play").addEventListener("click", () => {
      SFX.unlock();
      SFX.click();
      loadLevelScene(Math.min(save.unlocked - 1, LEVELS.length - 1), true);
    });
    overlay.querySelector("#act-endless").addEventListener("click", () => {
      SFX.unlock();
      SFX.click();
      startEndlessRun();
    });
    overlay.querySelector("#act-online").addEventListener("click", () => {
      SFX.unlock();
      SFX.click();
      net.onlineMessage = "";
      net.onlineMessageIsError = false;
      renderOnlineOverlay();
    });
    overlay.querySelector("#act-levels").addEventListener("click", () => {
      SFX.unlock();
      SFX.click();
      renderLevelSelectOverlay();
    });
    overlay.querySelector("#act-shop").addEventListener("click", () => {
      SFX.unlock();
      SFX.click();
      renderShopOverlay("menu");
    });
    overlay.querySelector("#act-auto-level").addEventListener("change", (e) => {
      save.autoLevel = e.target.checked;
      persistSave();
    });
  }

  function renderLevelSelectOverlay() {
    game.screen = "levels";
    overlayBack = () => renderMenuOverlay();
    const tiles = LEVELS.map((lvl, idx) => {
      const unlocked = idx + 1 <= save.unlocked;
      const stars = save.stars[lvl.id] || 0;
      const starHtml = [1, 2, 3].map((n) => `<span class="${n <= stars ? "" : "dim"}">★</span>`).join("");
      const best = save.bestTimes[lvl.id]
        ? `Best time ${formatTime(save.bestTimes[lvl.id])}`
        : "Not cleared yet";
      const target = `3★ under ${formatTime(lvl.parTime)}`;
      return `
        <button class="level-tile" data-idx="${idx}" ${unlocked ? "" : "disabled"}>
          <div class="level-tile-head">
            <span>${lvl.id}. ${lvl.name}</span>
            <span class="stars">${unlocked ? starHtml : "Locked"}</span>
          </div>
          <div class="level-tile-meta">${unlocked ? lvl.subtitle : "Clear the previous village to unlock"}</div>
          <div class="level-tile-meta">${unlocked ? `${lvl.goal} aliens · ${target} · ${best}` : ""}</div>
        </button>
      `;
    }).join("");

    overlay.innerHTML = `
      <div class="card">
        <p class="eyebrow">Solo or Drop-in Co-op (Press Enter)</p>
        <h2>Select a Village</h2>
        <div class="level-grid">${tiles}</div>
        <div class="btn-row">
          <button class="btn btn-ghost" id="act-back">Back</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");

    overlay.querySelectorAll(".level-tile").forEach((btn) => {
      btn.addEventListener("click", () => {
        SFX.unlock();
        SFX.click();
        loadLevelScene(Number(btn.dataset.idx), true);
      });
    });
    overlay.querySelector("#act-back").addEventListener("click", () => {
      SFX.click();
      renderMenuOverlay();
    });
  }

  function renderShopOverlay(returnTo = "menu") {
    game.screen = "shop";
    const finishShop = () => {
      if (returnTo === "complete" && game.lastResult) renderCompleteOverlay(game.lastResult);
      else if (returnTo === "gameover") renderGameOverOverlay(game.lastSalvage || 0);
      else showMenu();
    };
    overlayBack = finishShop;
    const itemsHtml = UPGRADES.map((up) => {
      const lvl = save.upgrades[up.id] || 0;
      const maxed = lvl >= up.maxLevel;
      const cost = maxed ? 0 : up.costs[lvl];
      const canBuy = !maxed && save.bank >= cost;
      const pips = Array.from({ length: up.maxLevel }, (_, i) => `<span class="pip ${i < lvl ? "filled" : ""}"></span>`).join("");
      return `
        <div class="shop-item">
          <div class="shop-item-head">
            <strong>${up.name}</strong>
            <div class="pips">${pips}</div>
          </div>
          <p>${up.desc}</p>
          <button class="btn ${canBuy ? "btn-primary" : "btn-ghost"}" data-upgrade="${up.id}" ${canBuy ? "" : "disabled"}>
            ${maxed ? "MAXED" : `Upgrade · ${cost} coins`}
          </button>
        </div>
      `;
    }).join("");

    const skinsHtml = SKINS.map((skin) => {
      const owned = save.ownedSkins.includes(skin.id);
      const selected = save.selectedSkin === skin.id;
      return `
        <button class="skin-chip ${selected ? "selected" : ""}" data-skin="${skin.id}">
          <span class="swatch" style="background:${skin.body}"></span>
          <span>${skin.name}${owned ? (selected ? " ✓" : "") : ` · ${skin.cost}c`}</span>
        </button>
      `;
    }).join("");

    overlay.innerHTML = `
      <div class="card">
        <p class="eyebrow">Hangar Upgrades</p>
        <h2>Tune Your Taxi · <span style="color:#f6b83f">${save.bank} Coins</span></h2>
        <div class="shop-grid">${itemsHtml}</div>
        <div>
          <p class="eyebrow" style="margin-bottom:8px">Shuttle Paint</p>
          <div class="skin-row">${skinsHtml}</div>
        </div>
        <div class="btn-row">
          <button class="btn btn-secondary" id="act-shop-done">${returnTo === "complete" ? "Continue" : returnTo === "gameover" ? "Back to Results" : "Back to Menu"}</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");

    overlay.querySelectorAll("[data-upgrade]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.upgrade;
        const up = UPGRADES.find((u) => u.id === id);
        const lvl = save.upgrades[id] || 0;
        if (!up || lvl >= up.maxLevel) return;
        const cost = up.costs[lvl];
        if (save.bank < cost) return;
        save.bank -= cost;
        save.upgrades[id] = lvl + 1;
        persistSave();
        SFX.powerup();
        renderShopOverlay(returnTo);
      });
    });

    overlay.querySelectorAll("[data-skin]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.skin;
        const skin = getSkin(id);
        if (save.ownedSkins.includes(id)) {
          save.selectedSkin = id;
          persistSave();
          SFX.click();
          renderShopOverlay(returnTo);
        } else if (save.bank >= skin.cost) {
          save.bank -= skin.cost;
          save.ownedSkins.push(id);
          save.selectedSkin = id;
          persistSave();
          SFX.powerup();
          renderShopOverlay(returnTo);
        }
      });
    });

    overlay.querySelector("#act-shop-done").addEventListener("click", () => {
      SFX.click();
      finishShop();
    });
  }

  function renderPauseOverlay() {
    overlayBack = null;
    confirmCancel = null;
    const endless = Boolean(game.level.endless);
    const p2Help = endless ? "" : `<span><strong>P2</strong> Press Enter to join · WASD</span>`;
    const legend = endless
      ? "Deliver aliens to higher pads for big score, fuel &amp; repairs · Green pads refuel · Blue pads repair"
      : "Green pads refuel · Blue pads repair · Yellow beams mark drop-offs · Fly into the portal when it opens";
    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">${net.mode === "host" ? "Paused · Online Co-op" : endless ? "Paused · Solo Endless Run" : "Paused"}</p>
        <h2>Paused</h2>
        <p class="subtitle">${net.mode === "host" ? "The room is paused for both pilots. Returning to the main menu closes the room." : "Your shuttle is safely on hold."}</p>
        <div class="pause-help">
          <div class="pause-keys">
            <span><strong>P1</strong> Arrows or WASD</span>
            ${p2Help}
            <span><strong>Sound</strong> M</span>
          </div>
          <p class="legend-line">${legend}</p>
        </div>
        <label class="toggle-chip">
          <input type="checkbox" id="pause-auto-level" ${save.autoLevel ? "checked" : ""} />
          <span>Keep ship level automatically (off = manual tilt)</span>
        </label>
        <div class="btn-row">
          <button class="btn btn-primary" id="act-resume">Resume</button>
          <button class="btn btn-ghost" id="act-restart">${game.level.endless ? "New Run" : "Restart Level"}</button>
          <button class="btn btn-ghost" id="act-menu">Main Menu</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");

    overlay.querySelector("#pause-auto-level").addEventListener("change", (e) => {
      save.autoLevel = e.target.checked;
      persistSave();
    });
    overlay.querySelector("#act-resume").addEventListener("click", () => {
      SFX.click();
      setPaused(false);
    });
    overlay.querySelector("#act-restart").addEventListener("click", () => {
      SFX.click();
      restartCurrentRun();
    });
    overlay.querySelector("#act-menu").addEventListener("click", () => {
      SFX.click();
      showMenu();
    });
  }

  function renderCompleteOverlay(res) {
    game.screen = "complete";
    overlayBack = null;
    confirmCancel = null;
    SFX.setThrust(0);

    const starHtml = [1, 2, 3].map((n) => `<span class="${n <= res.stars ? "" : "dim"}">★</span>`).join("");
    const hasNext = game.levelIndex < LEVELS.length - 1;
    const isFinale = !hasNext && !game.level.endless;
    const lvl = game.level;

    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">${isFinale ? "Campaign Complete" : `Level ${lvl.id} Complete`}${res.coop ? " · Co-op Team!" : ""}</p>
        <h2>${isFinale ? "All Villages Served!" : lvl.name}</h2>
        <div class="stars big">${starHtml}</div>
        <div class="stat-strip">
          <div class="stat-box"><small>Time</small><strong>${formatTime(res.time)}</strong></div>
          <div class="stat-box"><small>2★ under</small><strong>${formatTime(lvl.silverTime)}</strong></div>
          <div class="stat-box"><small>3★ under</small><strong>${formatTime(lvl.parTime)}</strong></div>
          <div class="stat-box"><small>Earned</small><strong style="color:#f6b83f">+${res.earnedCoins}c</strong></div>
        </div>
        <p class="subtitle">
          ${isFinale ? `You cleared all ${LEVELS.length} campaign villages! Your shuttles have earned a rest. ` : ""}Bank balance: <strong>${save.bank} coins</strong>${res.isNewBest ? " · New best time!" : ""}
        </p>
        <div class="btn-row">
          ${hasNext ? `<button class="btn btn-primary" id="act-next">Next Level →</button>` : `<button class="btn btn-primary" id="act-replay">Fly Again</button>`}
          <button class="btn btn-secondary" id="act-shop">Hangar Shop</button>
          <button class="btn btn-ghost" id="act-levels">Levels</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");

    const nextBtn = overlay.querySelector("#act-next");
    if (nextBtn) nextBtn.addEventListener("click", () => { SFX.click(); loadLevelScene(game.levelIndex + 1, true); });
    const replayBtn = overlay.querySelector("#act-replay");
    if (replayBtn) replayBtn.addEventListener("click", () => { SFX.click(); restartCurrentRun(); });
    overlay.querySelector("#act-shop").addEventListener("click", () => { SFX.click(); renderShopOverlay("complete"); });
    overlay.querySelector("#act-levels").addEventListener("click", () => { SFX.click(); renderLevelSelectOverlay(); });
  }

  function renderGameOverOverlay(bankedCoins) {
    game.screen = "gameover";
    overlayBack = null;
    confirmCancel = null;
    SFX.setThrust(0);
    const salvageLine = bankedCoins > 0
      ? `You salvaged <strong style="color:#f6b83f">${bankedCoins} coins</strong> (60% of this run's coins) for upgrades.`
      : "No coins were salvaged this run.";
    const end = game.level.endless ? game.endless : null;
    if (end) {
      const prevBest = end.startBest || 0;
      const isNewBest = end.score > prevBest;
      const best = Math.max(prevBest, end.score, save.endlessBest || 0);
      save.endlessBest = best;
      if (isNewBest) save.endlessBestDrops = Math.max(save.endlessBestDrops || 0, game.runDeliveries);
      persistSave();
      game.lastEndlessResult = {
        score: end.score,
        altitude: end.altitude,
        deliveries: game.runDeliveries,
        isNewBest,
        best,
      };
      overlay.innerHTML = `
        <div class="card compact">
          <p class="eyebrow">Endless Run Over${isNewBest ? " · New High Score!" : ""}</p>
          <h2>${game.coopJoined ? "Both Shuttles Down" : "Shuttle Down"}</h2>
          <div class="stat-strip">
            <div class="stat-box"><small>Score</small><strong style="color:#f6b83f">${end.score} pts</strong></div>
            <div class="stat-box"><small>Altitude</small><strong>${end.altitude}m</strong></div>
            <div class="stat-box"><small>Deliveries</small><strong>${game.runDeliveries}</strong></div>
            <div class="stat-box"><small>Best</small><strong>${best} pts</strong></div>
          </div>
          <p class="subtitle">
            ${isNewBest ? "A new personal best high score!" : `Your best is <strong>${best} pts</strong>.`}
            ${salvageLine}
          </p>
          <div class="btn-row">
            <button class="btn btn-primary" id="act-retry">New Run (R)</button>
            <button class="btn btn-secondary" id="act-shop">Hangar Shop</button>
            <button class="btn btn-ghost" id="act-menu">Menu</button>
          </div>
        </div>
      `;
    } else {
      overlay.innerHTML = `
        <div class="card compact">
          <p class="eyebrow">Run Over</p>
          <h2>${game.coopJoined ? "Both Shuttles Down" : "Shuttle Down"}</h2>
          <p class="subtitle">
            You delivered <strong>${game.runDeliveries} / ${game.level.goal}</strong> aliens.
            ${salvageLine}
          </p>
          <div class="btn-row">
            <button class="btn btn-primary" id="act-retry">Retry (R)</button>
            <button class="btn btn-secondary" id="act-shop">Hangar Shop</button>
            <button class="btn btn-ghost" id="act-menu">Menu</button>
          </div>
        </div>
      `;
    }
    overlay.classList.remove("hidden");

    overlay.querySelector("#act-retry").addEventListener("click", () => { SFX.click(); restartCurrentRun(); });
    overlay.querySelector("#act-shop").addEventListener("click", () => { SFX.click(); renderShopOverlay("gameover"); });
    overlay.querySelector("#act-menu").addEventListener("click", () => { SFX.click(); showMenu(); });
  }

  // ---------- Online Co-op (rooms + join codes over WebRTC) ----------
  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function makeRoomCode() {
    let code = "";
    for (let i = 0; i < 5; i += 1) {
      code += ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)];
    }
    return code;
  }

  function peerAvailable() {
    return typeof window.Peer === "function";
  }

  function setOnlineStatus(text, isError = false) {
    net.onlineMessage = text;
    net.onlineMessageIsError = isError;
    const el = overlay.querySelector("#online-status");
    if (el) {
      el.textContent = text;
      el.classList.toggle("error", isError);
    }
  }

  function clearNetTimers() {
    if (net.openTimer) { clearTimeout(net.openTimer); net.openTimer = null; }
    if (net.connTimer) { clearTimeout(net.connTimer); net.connTimer = null; }
    if (net.statusTimer) { clearTimeout(net.statusTimer); net.statusTimer = null; }
    if (net.levelTimer) { clearTimeout(net.levelTimer); net.levelTimer = null; }
  }

  // Watches the underlying WebRTC transport. Brief "disconnected" blips get a grace
  // period to recover on their own; a hard failure / close tears the link down cleanly.
  function watchIceFailure(conn, onFail) {
    const pc = conn.peerConnection;
    if (!pc || typeof pc.addEventListener !== "function") return;
    let graceTimer = null;
    let fired = false;
    const clearGrace = () => {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    };
    const trigger = () => {
      if (fired) return;
      fired = true;
      clearGrace();
      onFail();
    };
    const check = () => {
      if (net.conn !== conn) { clearGrace(); return; }
      const state = pc.iceConnectionState;
      if (state === "failed" || state === "closed") {
        trigger();
      } else if (state === "disconnected") {
        if (!graceTimer) {
          graceTimer = setTimeout(() => {
            graceTimer = null;
            if (net.conn !== conn) return;
            const now = pc.iceConnectionState;
            if (now === "disconnected" || now === "failed") trigger();
          }, 5000);
        }
      } else {
        clearGrace();
      }
    };
    pc.addEventListener("iceconnectionstatechange", check);
    if (typeof conn.on === "function") conn.on("iceStateChanged", check);
    conn.on("open", clearGrace);
    conn.on("close", clearGrace);
  }

  function teardownPeer() {
    clearNetTimers();
    if (net.conn) {
      const conn = net.conn;
      net.conn = null;
      try { conn.close(); } catch { /* ignore */ }
    }
    if (net.peer) {
      const peer = net.peer;
      net.peer = null;
      try { peer.destroy(); } catch { /* ignore */ }
    }
    net.guestConnected = false;
    net.keys = { left: false, right: false, thrust: false };
  }

  function closeNet(notify = true, reason = "left") {
    if (net.mode === "offline") return;
    const wasMode = net.mode;
    if (notify && net.conn && net.conn.open) {
      try { net.conn.send({ t: "bye", reason }); } catch { /* ignore */ }
    }
    teardownPeer();
    net.mode = "offline";
    net.code = "";
    net.guestOverlayShown = false;
    net.guestMenuOpen = false;
    net.guestLevelLoaded = false;
    net.lastSentInput = "";
    net.sendTimer = 0;
    if (wasMode === "host") {
      game.players = game.players.filter((p) => !p.remote);
      if (game.players.length < 2) game.coopJoined = false;
    } else {
      game.coopJoined = false;
    }
    updateLevelBadge();
    updateHudDom();
  }

  function sendToGuest(msg) {
    if (net.mode !== "host" || !net.conn || !net.conn.open) return;
    try { net.conn.send(msg); } catch { /* ignore */ }
  }

  function sendToHost(msg) {
    if (net.mode !== "guest" || !net.conn || !net.conn.open) return;
    try { net.conn.send(msg); } catch { /* ignore */ }
  }

  function renderOnlineOverlay() {
    game.screen = "online";
    SFX.setThrust(0);
    hudRefs.btnPause.textContent = "Pause";
    overlayBack = () => {
      closeNet(true, "left");
      net.onlineMessage = "";
      net.onlineMessageIsError = false;
      renderMenuOverlay();
    };
    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">Online Co-op · Campaign</p>
        <h2>Play with a Friend</h2>
        <p class="subtitle">
          Create a campaign room and share the 5-character code, or type a friend's code to join as Player 2.
          Both pilots can fly with WASD or the arrow keys. Both shuttles must escape the portal together.
          Endless Run is solo-only.
        </p>
        <div class="online-create">
          <button class="btn btn-primary" id="act-create-room">Create Room</button>
        </div>
        <div class="online-join">
          <input id="online-code-input" class="code-input" maxlength="5" placeholder="ROOM CODE"
            autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="Room code" />
          <button class="btn btn-secondary" id="act-join-room">Join Room</button>
        </div>
        <p class="online-status ${net.onlineMessageIsError ? "error" : ""}" id="online-status">${escapeHtml(net.onlineMessage || "")}</p>
        <div class="btn-row">
          <button class="btn btn-ghost" id="act-online-back">Back</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");

    const input = overlay.querySelector("#online-code-input");
    overlay.querySelector("#act-create-room").addEventListener("click", () => {
      SFX.unlock();
      SFX.click();
      hostRoom(0);
    });
    const doJoin = () => {
      SFX.unlock();
      SFX.click();
      joinRoom(input.value);
    };
    overlay.querySelector("#act-join-room").addEventListener("click", doJoin);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        doJoin();
      }
    });
    input.addEventListener("input", () => {
      input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 5);
    });
    overlay.querySelector("#act-online-back").addEventListener("click", () => {
      SFX.click();
      closeNet(true, "left");
      net.onlineMessage = "";
      net.onlineMessageIsError = false;
      renderMenuOverlay();
    });
  }

  function renderOnlineWaitingOverlay() {
    game.screen = "online";
    overlayBack = () => {
      closeNet(true, "host-left");
      renderOnlineOverlay();
    };
    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">Online Co-op · Hosting</p>
        <h2>Room Created</h2>
        <p class="subtitle">Share this code with Player 2 once the room is live. The flight starts automatically when they join.</p>
        <div class="room-code" id="room-code" aria-live="polite">· · · · ·</div>
        <p class="online-status" id="online-status">Opening room…</p>
        <div class="btn-row">
          <button class="btn btn-secondary" id="act-host-retry">New Room</button>
          <button class="btn btn-ghost" id="act-cancel-room">Cancel Room</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");
    overlay.querySelector("#act-host-retry").addEventListener("click", () => {
      SFX.click();
      hostRoom(0);
    });
    overlay.querySelector("#act-cancel-room").addEventListener("click", () => {
      SFX.click();
      closeNet(true, "host-left");
      renderOnlineOverlay();
    });
  }

  function hostRoom(attempt = 0) {
    if (!peerAvailable()) {
      setOnlineStatus("Online service failed to load. Check your connection and reload.", true);
      return;
    }
    teardownPeer();
    net.mode = "host";
    net.code = makeRoomCode();
    net.onlineMessage = "";
    net.onlineMessageIsError = false;
    renderOnlineWaitingOverlay();

    let peer;
    try {
      peer = new window.Peer(PEER_PREFIX + net.code, PEER_OPTIONS);
    } catch {
      net.mode = "offline";
      net.code = "";
      renderOnlineOverlay();
      setOnlineStatus("Could not start the online service. Check your connection and reload.", true);
      return;
    }
    net.peer = peer;
    let opened = false;
    let settled = false;

    const bailHost = (message) => {
      if (settled) return;
      settled = true;
      clearNetTimers();
      net.mode = "offline";
      net.code = "";
      const oldPeer = net.peer;
      net.peer = null;
      if (oldPeer) { try { oldPeer.destroy(); } catch { /* ignore */ } }
      if (net.conn) {
        const oldConn = net.conn;
        net.conn = null;
        try { oldConn.close(); } catch { /* ignore */ }
      }
      net.guestConnected = false;
      renderOnlineOverlay();
      setOnlineStatus(message, true);
    };

    net.statusTimer = setTimeout(() => {
      if (net.mode !== "host" || net.peer !== peer || settled) return;
      if (!opened) {
        setOnlineStatus("Still reaching the online service… Check your network or firewall, or try New Room.", false);
      } else if (!net.guestConnected) {
        setOnlineStatus("Room is live — still waiting for Player 2 to join…", false);
      }
    }, 9000);

    net.openTimer = setTimeout(() => {
      if (net.mode !== "host" || net.peer !== peer || settled || opened) return;
      bailHost("Could not open the online room (matchmaking timed out). Check your connection and try again.");
    }, 20000);

    peer.on("open", () => {
      if (net.mode !== "host" || net.peer !== peer || settled) return;
      opened = true;
      if (net.openTimer) { clearTimeout(net.openTimer); net.openTimer = null; }
      const codeEl = overlay.querySelector("#room-code");
      if (codeEl) codeEl.textContent = net.code;
      setOnlineStatus("Room is live — waiting for Player 2 to join…");
    });

    peer.on("disconnected", () => {
      if (net.mode !== "host" || net.peer !== peer || settled || net.guestConnected) return;
      try { peer.reconnect(); } catch { /* ignore */ }
    });

    peer.on("error", (err) => {
      if (net.mode !== "host" || net.peer !== peer || settled) return;
      const type = err && err.type ? err.type : "network";
      if (type === "unavailable-id" && attempt < 3) {
        clearNetTimers();
        net.peer = null;
        try { peer.destroy(); } catch { /* ignore */ }
        hostRoom(attempt + 1);
        return;
      }
      if (type === "peer-unavailable") return;
      const signalingTypes = ["network", "server-error", "socket-error", "socket-closed"];
      // Once Player 2 is linked, a matchmaking-server blip must not tear down the
      // working peer-to-peer flight; only the signaling channel was affected.
      if (opened && net.guestConnected && signalingTypes.includes(type)) return;
      const fatal = [...signalingTypes, "browser-incompatible", "ssl-unavailable", "invalid-id", "unavailable-id"];
      if (fatal.includes(type) || !opened) {
        bailHost(`Could not open the online room (${type}). Check your connection and try again.`);
        return;
      }
      setOnlineStatus(`Room notice (${type}). If Player 2 can't join, press New Room.`, true);
    });

    peer.on("connection", (conn) => {
      if (net.mode !== "host" || net.peer !== peer || settled || net.guestConnected) {
        try { conn.close(); } catch { /* ignore */ }
        return;
      }
      if (net.conn && net.conn !== conn) {
        const previous = net.conn;
        net.conn = null;
        try { previous.close(); } catch { /* ignore */ }
      }
      net.conn = conn;
      setOnlineStatus("Player 2 found — establishing direct link…");
      if (net.connTimer) clearTimeout(net.connTimer);
      net.connTimer = setTimeout(() => {
        if (net.mode !== "host" || net.conn !== conn || net.guestConnected) return;
        try { conn.close(); } catch { /* ignore */ }
        if (net.conn === conn) net.conn = null;
        setOnlineStatus("Direct link timed out. Ask Player 2 to enter the room code again.", true);
      }, 15000);
      conn.on("open", () => {
        if (net.mode !== "host" || net.conn !== conn || settled) {
          try { conn.close(); } catch { /* ignore */ }
          return;
        }
        if (net.connTimer) { clearTimeout(net.connTimer); net.connTimer = null; }
        onGuestConnected();
      });
      conn.on("data", (data) => {
        if (net.conn === conn) onHostData(data);
      });
      conn.on("close", () => {
        if (net.conn === conn) onGuestDisconnected();
      });
      conn.on("error", () => {
        if (net.conn !== conn) return;
        if (!net.guestConnected) {
          if (net.conn === conn) net.conn = null;
          try { conn.close(); } catch { /* ignore */ }
          setOnlineStatus("Direct link failed. Ask Player 2 to try the room code again.", true);
        } else {
          onGuestDisconnected();
        }
      });
      watchIceFailure(conn, () => {
        if (net.conn !== conn || settled) return;
        if (net.guestConnected) {
          try { conn.close(); } catch { /* ignore */ }
          onGuestDisconnected();
          setOnlineStatus("Direct link lost. Waiting for Player 2 to rejoin…", true);
        } else {
          if (net.conn === conn) net.conn = null;
          try { conn.close(); } catch { /* ignore */ }
          setOnlineStatus("Direct link failed (network/NAT). Ask Player 2 to try the room code again.", true);
        }
      });
    });
  }

  function onGuestConnected() {
    if (net.mode !== "host" || net.guestConnected) return;
    // Endless Run is solo-only: politely refuse a guest while the host is in an endless run.
    if (game.level.endless) {
      const conn = net.conn;
      net.conn = null;
      if (conn) {
        try { conn.send({ t: "bye", reason: "endless-solo" }); } catch { /* ignore */ }
        try { conn.close(); } catch { /* ignore */ }
      }
      net.keys = { left: false, right: false, thrust: false };
      return;
    }
    net.guestConnected = true;
    net.keys = { left: false, right: false, thrust: false };
    net.lastInputAt = performance.now();
    SFX.unlock();
    SFX.powerup();

    if (game.screen === "playing" || game.screen === "paused") {
      // Guest joined mid-run: drop their shuttle into the current level.
      const p2 = addPlayer2({ remote: true, silent: false });
      if (game.screen === "paused" && p2) setPaused(false);
      updateLevelBadge();
      sendLevelToGuest();
    } else {
      const startIdx = Math.min(save.unlocked - 1, LEVELS.length - 1);
      loadLevelScene(startIdx, true);
      const p2 = game.players.find((p) => p.remote);
      if (p2) addPopup(p2.x, p2.y - 34, "P2 JOINED ONLINE!", "#ff86a8");
    }
  }

  function onGuestDisconnected() {
    if (net.mode !== "host") return;
    net.conn = null;
    if (!net.guestConnected) return;
    net.guestConnected = false;
    net.keys = { left: false, right: false, thrust: false };
    const remote = game.players.find((p) => p.remote);
    game.players = game.players.filter((p) => !p.remote);
    game.coopJoined = false;
    if (remote && game.screen === "playing") {
      addPopup(
        Math.max(70, Math.min(WORLD.width - 70, remote.x)),
        Math.max(90, remote.y - 30),
        "P2 DISCONNECTED",
        "#ff86a8",
      );
    }
    updateLevelBadge();
    updateHudDom();
  }

  function onHostData(data) {
    if (!data || typeof data !== "object") return;
    if (data.t === "in") {
      net.keys.left = Boolean(data.l);
      net.keys.right = Boolean(data.r);
      net.keys.thrust = Boolean(data.u);
      net.lastInputAt = performance.now();
    } else if (data.t === "bye") {
      if (net.conn) {
        try { net.conn.close(); } catch { /* ignore */ }
      }
      onGuestDisconnected();
    }
  }

  function joinRoom(rawCode) {
    const code = String(rawCode || "").trim().toUpperCase();
    if (!/^[A-Z0-9]{5}$/.test(code)) {
      setOnlineStatus("Enter the 5-character room code.", true);
      return;
    }
    if (!peerAvailable()) {
      setOnlineStatus("Online service failed to load. Check your connection and reload.", true);
      return;
    }
    teardownPeer();
    net.mode = "guest";
    net.code = code;
    net.guestLevelLoaded = false;
    net.guestOverlayShown = false;
    net.guestMenuOpen = false;
    net.lastSentInput = "";
    setOnlineStatus(`Connecting to room ${code}…`);

    let peer;
    try {
      peer = new window.Peer(undefined, PEER_OPTIONS);
    } catch {
      net.mode = "offline";
      net.code = "";
      setOnlineStatus("Could not start the online service. Check your connection and reload.", true);
      return;
    }
    net.peer = peer;
    let conn = null;
    let opened = false;
    let settled = false;

    const failGuest = (message) => {
      if (settled) return;
      settled = true;
      clearNetTimers();
      net.mode = "offline";
      net.code = "";
      net.guestLevelLoaded = false;
      net.guestMenuOpen = false;
      net.guestOverlayShown = false;
      net.lastSentInput = "";
      game.coopJoined = false;
      const oldPeer = net.peer;
      net.peer = null;
      if (oldPeer) { try { oldPeer.destroy(); } catch { /* ignore */ } }
      if (net.conn) {
        const oldConn = net.conn;
        net.conn = null;
        try { oldConn.close(); } catch { /* ignore */ }
      }
      net.guestConnected = false;
      renderOnlineOverlay();
      setOnlineStatus(message, true);
    };

    const tryConnect = () => {
      if (net.mode !== "guest" || net.peer !== peer || settled) return;
      let attemptConn;
      try {
        attemptConn = peer.connect(PEER_PREFIX + code, { reliable: true });
      } catch {
        failGuest("Could not start the room connection. Try again.");
        return;
      }
      conn = attemptConn;
      net.conn = conn;
      if (net.connTimer) { clearTimeout(net.connTimer); net.connTimer = null; }
      net.connTimer = setTimeout(() => {
        if (net.mode !== "guest" || net.conn !== conn || net.guestLevelLoaded || settled) return;
        failGuest(`Could not reach room ${code} (connection timed out). Make sure the host is still on the Room Created screen, then try again.`);
      }, 16000);
      conn.on("open", () => {
        if (net.mode !== "guest" || net.conn !== conn || settled) return;
        if (net.connTimer) { clearTimeout(net.connTimer); net.connTimer = null; }
        setOnlineStatus(`Connected to room ${code}! Starting flight…`);
        try { conn.send({ t: "hello", name: "P2" }); } catch { /* ignore */ }
        if (net.levelTimer) clearTimeout(net.levelTimer);
        net.levelTimer = setTimeout(() => {
          if (net.mode !== "guest" || net.conn !== conn || net.guestLevelLoaded || settled) return;
          failGuest(`Connected to room ${code}, but the flight didn't start. Ask the host to try a new room or press New Room.`);
        }, 12000);
      });
      conn.on("data", (data) => {
        if (net.conn === conn) onGuestData(data);
      });
      conn.on("close", () => {
        if (net.mode !== "guest" || net.conn !== conn || settled) return;
        if (!net.guestLevelLoaded) failGuest(`Could not connect to room ${code}. Check the code and try again.`);
        else guestLostHost("The host closed the room.");
      });
      conn.on("error", () => {
        if (net.mode !== "guest" || net.conn !== conn || settled) return;
        if (!net.guestLevelLoaded) {
          failGuest(`Could not connect to room ${code}. Check the code and try again.`);
        } else {
          guestLostHost("Connection to the host was lost.");
        }
      });
      watchIceFailure(conn, () => {
        if (net.mode !== "guest" || net.conn !== conn || settled) return;
        if (!net.guestLevelLoaded) {
          failGuest(`Could not establish a direct link to room ${code} (network/NAT). Try again, or use the same Wi-Fi network if possible.`);
        } else {
          guestLostHost("Connection to the host was lost.");
        }
      });
    };

    net.openTimer = setTimeout(() => {
      if (net.mode !== "guest" || net.peer !== peer || settled || opened) return;
      failGuest("Couldn't reach the online matchmaking service (timed out). Check your connection/firewall and try again.");
    }, 15000);

    net.statusTimer = setTimeout(() => {
      if (net.mode !== "guest" || net.peer !== peer || settled) return;
      if (opened && !net.guestLevelLoaded) {
        setOnlineStatus(`Still connecting to room ${code}… Make sure the host is still on the Room Created screen.`, false);
      }
    }, 9000);

    peer.on("open", () => {
      if (net.mode !== "guest" || net.peer !== peer || settled) return;
      opened = true;
      if (net.openTimer) { clearTimeout(net.openTimer); net.openTimer = null; }
      setOnlineStatus(`Reaching room ${code}…`);
      tryConnect();
    });

    peer.on("disconnected", () => {
      if (net.mode !== "guest" || net.peer !== peer || settled || net.conn) return;
      try { peer.reconnect(); } catch { /* ignore */ }
    });

    peer.on("error", (err) => {
      if (net.mode !== "guest" || net.peer !== peer || settled) return;
      const type = err && err.type ? err.type : "network";
      const signalingTypes = ["network", "server-error", "socket-error", "socket-closed"];
      // Keep a working direct link alive even if the matchmaking server hiccups.
      if (net.guestLevelLoaded && net.conn && signalingTypes.includes(type)) return;
      if (type === "peer-unavailable") {
        failGuest(`No open room found with code ${code}. Make sure the host is still on the Room Created screen and the code matches, then try again.`);
      } else {
        failGuest(`Could not connect to room ${code} (${type}). Check your connection and try again.`);
      }
    });
  }

  function guestLostHost(message) {
    if (net.mode !== "guest") return;
    teardownPeer();
    net.mode = "offline";
    net.code = "";
    net.guestLevelLoaded = false;
    net.guestMenuOpen = false;
    net.guestOverlayShown = false;
    net.lastSentInput = "";
    game.coopJoined = false;
    showMenu(message);
  }

  function onGuestData(data) {
    if (net.mode !== "guest" || !data || typeof data !== "object") return;
    if (data.t === "level") {
      if (net.levelTimer) { clearTimeout(net.levelTimer); net.levelTimer = null; }
      net.guestLevelLoaded = true;
      net.guestMenuOpen = false;
      if (data.level) loadLevelScene(Number(data.idx) || 0, true, data.level);
      else loadLevelScene(Number(data.idx) || 0, true);
      net.guestOverlayShown = false;
      overlay.classList.add("hidden");
      applySnapshot(data.snapshot || data);
      updateHudDom();
    } else if (data.t === "sector") {
      if (!game.level.endless) return;
      (data.terrain || []).forEach((r) => game.level.terrain.push(r));
      (data.pads || []).forEach((p) => game.level.pads.push(p));
      (data.lasers || []).forEach((l) => game.level.lasers.push(l));
      (data.coins || []).forEach((c) => {
        const id = game.coins.length;
        game.coins.push({ id, x: c.x, y: c.y, baseY: c.y, active: true, phase: id * 0.7 });
      });
      game.village = buildVillageCache(game.level);
    } else if (data.t === "s") {
      if (!net.guestLevelLoaded) return;
      applySnapshot(data);
      updateHudDom();
      updateGuestOverlay(data);
    } else if (data.t === "bye") {
      guestLostHost(
        data.reason === "endless-solo"
          ? "The host started a solo Endless Run."
          : "The host closed the room.",
      );
    }
  }

  function hideGuestOverlay() {
    if (!net.guestOverlayShown) return;
    net.guestOverlayShown = false;
    overlay.classList.add("hidden");
  }

  function updateGuestOverlay(s) {
    if (net.mode !== "guest" || net.guestMenuOpen) return;
    if (s.screen === "playing") {
      hideGuestOverlay();
      return;
    }
    let title = "Host Paused";
    let body = "Waiting for the host to resume the flight…";
    let eyebrow = "Host Paused";
    if (s.screen === "complete") {
      eyebrow = "Level Complete";
      title = "Great Flying!";
      body = "Waiting for the host to pick the next level…";
    } else if (s.screen === "gameover") {
      eyebrow = "Shuttles Down";
      title = "Mission Failed";
      body = s.endless
        ? `Endless run over (${s.endless.score || 0} pts · ${s.endless.altitude || 0}m) — waiting for the host to start a new run…`
        : "Waiting for the host to retry…";
    } else if (!["paused"].includes(s.screen)) {
      eyebrow = "In Lobby";
      title = "Waiting for Host";
      body = "The host is choosing what to do next…";
    }
    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">Online Co-op · ${eyebrow} · Room ${escapeHtml(net.code)}</p>
        <h2>${title}</h2>
        <p class="subtitle">${body}</p>
        <p class="online-status">You are Player 2 · Press <strong>Esc</strong> to leave the room</p>
      </div>
    `;
    overlay.classList.remove("hidden");
    net.guestOverlayShown = true;
  }

  function openGuestLeaveOverlay() {
    if (net.mode !== "guest") return;
    net.guestMenuOpen = true;
    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">Online Co-op · Room ${escapeHtml(net.code)}</p>
        <h2>Playing as P2</h2>
        <p class="subtitle">
          Fly with <strong>W A S D</strong> or the <strong>Arrow Keys</strong>. Both shuttles must
          escape the portal to finish the level.
        </p>
        <div class="btn-row">
          <button class="btn btn-primary" id="act-guest-resume">Resume</button>
          <button class="btn btn-ghost" id="act-guest-leave">Leave Room</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");
    overlay.querySelector("#act-guest-resume").addEventListener("click", () => {
      SFX.click();
      closeGuestLeaveOverlay();
    });
    overlay.querySelector("#act-guest-leave").addEventListener("click", () => {
      SFX.click();
      net.guestMenuOpen = false;
      closeNet(true, "guest-left");
      showMenu("You left the room.");
    });
  }

  function closeGuestLeaveOverlay() {
    net.guestMenuOpen = false;
    overlay.classList.add("hidden");
    net.guestOverlayShown = false;
    net.lastSentInput = "";
    game.lastTimestamp = performance.now();
  }

  // ---- State snapshots: the host simulates, the guest renders the same world ----
  const r1 = (v) => Math.round(v * 10) / 10;
  const r2 = (v) => Math.round(v * 100) / 100;
  const r3 = (v) => Math.round(v * 1000) / 1000;

  function snapPlayer(pl) {
    return {
      id: pl.id,
      name: pl.name,
      skinId: pl.skin.id,
      x: r1(pl.x), y: r1(pl.y), vx: r2(pl.vx), vy: r2(pl.vy),
      angle: r3(pl.angle), angVel: r3(pl.angVel),
      fuel: r1(pl.fuel), maxFuel: pl.maxFuel, hull: r1(pl.hull), maxHull: pl.maxHull,
      deliveries: pl.deliveries, coins: pl.coins, score: pl.score, lives: pl.lives,
      landed: Boolean(pl.landed), landedPad: pl.landedPad || null,
      passenger: pl.passenger
        ? {
            startPad: pl.passenger.startPad,
            destPad: pl.passenger.destPad,
            palette: pl.passenger.palette,
            phase: 0,
            walkProgress: 1,
            active: false,
          }
        : null,
      shield: Boolean(pl.shield),
      magnetTimer: r1(pl.magnetTimer),
      invuln: r2(pl.invuln),
      respawnTimer: r1(pl.respawnTimer),
      exited: Boolean(pl.exited),
      flash: r1(pl.flash),
      thrusting: Boolean(pl.thrusting),
      squish: r2(pl.squish),
      damagedSkid: Boolean(pl.damagedSkid),
      thrusters: {
        left: {
          hp: r1(pl.thrusters.left.hp), maxHp: pl.thrusters.left.maxHp,
          broken: Boolean(pl.thrusters.left.broken), hitFlash: r1(pl.thrusters.left.hitFlash),
        },
        right: {
          hp: r1(pl.thrusters.right.hp), maxHp: pl.thrusters.right.maxHp,
          broken: Boolean(pl.thrusters.right.broken), hitFlash: r1(pl.thrusters.right.hitFlash),
        },
      },
    };
  }

  function buildSnapshot() {
    const portal = game.portal;
    return {
      t: "s",
      screen: game.screen,
      elapsed: r2(game.elapsed),
      cameraY: r1(game.cameraY || 0),
      endless: game.endless
        ? {
            score: game.endless.score,
            altitude: game.endless.altitude,
            maxSector: game.endless.maxSector,
          }
        : null,
      runDeliveries: game.runDeliveries,
      runCoins: game.runCoins,
      coopJoined: Boolean(game.coopJoined),
      portal: portal
        ? {
            x: r1(portal.x), y: r1(portal.y), radius: portal.radius,
            placed: Boolean(portal.placed), open: Boolean(portal.open), openT: r2(portal.openT),
          }
        : null,
      spawners: game.spawners.map((sp) => [r2(sp.telegraph)]),
      players: game.players.map(snapPlayer),
      passengers: game.passengers.map((p) => ({
        id: p.id, startPad: p.startPad, destPad: p.destPad, palette: p.palette,
        active: Boolean(p.active), phase: r2(p.phase), walkProgress: r2(p.walkProgress),
      })),
      leaving: game.leaving.map((p) => ({
        destPad: p.destPad, startX: r1(p.startX), palette: p.palette,
        walkProgress: r2(p.walkProgress), phase: r2(p.phase),
      })),
      coins: game.coins.map((c) => [c.active ? 1 : 0, r1(c.x), r1(c.y)]),
      pickups: game.pickups.map((p) => ({
        id: p.id, x: r1(p.x), y: r1(p.y), type: p.type, active: Boolean(p.active), phase: r2(p.phase),
      })),
      missiles: game.missiles.map((m) => [r1(m.x), r1(m.y), m.vertical, m.dir]),
      barrels: game.barrels.map((b) => [b.spent ? 1 : 0, r1(b.fuse)]),
      rocks: game.rocks.map((r) => [
        r1(r.x), r1(r.y), r1(r.radius), r2(r.rot), r2(r.vx), r2(r.vy), r3(r.rotVel),
      ]),
      explosions: game.explosions.slice(-8).map((e) => ({
        x: r1(e.x), y: r1(e.y), radius: e.radius, life: r2(e.life), maxLife: e.maxLife, color: e.color,
      })),
      popups: game.popups.slice(-14).map((p) => ({
        x: r1(p.x), y: r1(p.y), text: p.text, color: p.color, life: r2(p.life),
      })),
    };
  }

  function applySnapshot(s) {
    if (!s) return;
    if (typeof s.elapsed === "number") game.elapsed = s.elapsed;
    if (typeof s.cameraY === "number") game.cameraY = s.cameraY;
    if (s.endless && game.endless) {
      if (typeof s.endless.score === "number") game.endless.score = s.endless.score;
      if (typeof s.endless.altitude === "number") game.endless.altitude = s.endless.altitude;
      if (typeof s.endless.maxSector === "number") game.endless.maxSector = s.endless.maxSector;
    }
    if (typeof s.runDeliveries === "number") game.runDeliveries = s.runDeliveries;
    if (typeof s.runCoins === "number") game.runCoins = s.runCoins;
    if (typeof s.coopJoined === "boolean") game.coopJoined = s.coopJoined;

    if (game.portal && s.portal) {
      game.portal.x = s.portal.x;
      game.portal.y = s.portal.y;
      game.portal.radius = s.portal.radius;
      game.portal.placed = Boolean(s.portal.placed);
      game.portal.open = Boolean(s.portal.open);
      game.portal.openT = s.portal.openT || 0;
    }

    if (Array.isArray(s.spawners)) {
      s.spawners.forEach((arr, i) => {
        const sp = game.spawners[i];
        if (sp) sp.telegraph = arr[0];
      });
    }

    if (Array.isArray(s.players)) {
      game.players = s.players.map((p) => {
        const spawn = game.level.spawn[p.id === 1 ? "p1" : "p2"] || game.level.spawn.p1;
        return {
          id: p.id,
          name: p.name,
          skin: getSkin(p.skinId),
          controls: p.id === 1
            ? { left: "arrowleft", right: "arrowright", thrust: "arrowup" }
            : { left: "a", right: "d", thrust: "w" },
          remote: p.id === 2 && net.mode === "guest",
          spawnX: spawn.x,
          spawnY: spawn.y,
          x: p.x, y: p.y, vx: p.vx, vy: p.vy,
          angle: p.angle, angVel: p.angVel,
          fuel: p.fuel, maxFuel: p.maxFuel, hull: p.hull, maxHull: p.maxHull,
          deliveries: p.deliveries, coins: p.coins, score: p.score, lives: p.lives,
          landed: p.landed, landedPad: p.landedPad, passenger: p.passenger,
          shield: p.shield, magnetTimer: p.magnetTimer, invuln: p.invuln,
          respawnTimer: p.respawnTimer, exited: p.exited, flash: p.flash,
          thrusting: p.thrusting, pickupCooldown: 0, squish: p.squish,
          thrusters: p.thrusters,
          sideContact: false, sideRolling: false, groundContact: false,
          tipTime: 0, tipDamaged: false, damagedSkid: p.damagedSkid, smokeTimer: 0,
          overturnStrain: 0, tipWarned: false, groundedTimer: 0,
        };
      });
    }

    if (Array.isArray(s.passengers)) game.passengers = s.passengers.map((p) => ({ ...p }));
    if (Array.isArray(s.leaving)) game.leaving = s.leaving.map((p) => ({ ...p }));

    if (Array.isArray(s.coins)) {
      s.coins.forEach((c, i) => {
        const coin = game.coins[i];
        if (!coin) return;
        coin.active = Boolean(c[0]);
        coin.x = c[1];
        coin.y = c[2];
      });
    }
    if (Array.isArray(s.pickups)) {
      game.pickups = s.pickups.map((p) => ({ ...p, baseY: p.y }));
    }
    if (Array.isArray(s.missiles)) {
      s.missiles.forEach((m, i) => {
        const missile = game.missiles[i];
        if (!missile) return;
        missile.x = m[0];
        missile.y = m[1];
        missile.dir = m[3];
      });
    }
    if (Array.isArray(s.barrels)) {
      s.barrels.forEach((b, i) => {
        const barrel = game.barrels[i];
        if (!barrel) return;
        barrel.spent = Boolean(b[0]);
        barrel.fuse = b[1];
      });
    }
    if (Array.isArray(s.rocks)) {
      game.rocks = s.rocks.map((r) => ({
        x: r[0], y: r[1], radius: r[2], rot: r[3], vx: r[4], vy: r[5], rotVel: r[6], dead: false,
      }));
    }
    if (Array.isArray(s.explosions)) game.explosions = s.explosions.map((e) => ({ ...e }));
    if (Array.isArray(s.popups)) game.popups = s.popups.map((p) => ({ ...p }));
  }

  function netHostTick(sec) {
    if (net.mode !== "host" || !net.guestConnected) return;
    // If the guest goes silent (closed tab without closing the channel), free their shuttle.
    if (performance.now() - net.lastInputAt > 12000) {
      if (net.conn) {
        try { net.conn.close(); } catch { /* ignore */ }
      }
      onGuestDisconnected();
      return;
    }
    net.sendTimer += sec;
    if (net.sendTimer >= 0.05) {
      net.sendTimer = 0;
      sendToGuest(buildSnapshot());
    }
  }

  function netGuestTick(sec) {
    if (net.mode !== "guest" || !net.guestLevelLoaded) return;
    const active = !net.guestMenuOpen;
    const l = active && (keys.has("arrowleft") || keys.has("a"));
    const r = active && (keys.has("arrowright") || keys.has("d"));
    const u = active && (keys.has("arrowup") || keys.has("w"));
    const sig = `${l ? 1 : 0}${r ? 1 : 0}${u ? 1 : 0}`;
    net.inputSendTimer += sec;
    if (sig !== net.lastSentInput || net.inputSendTimer >= 0.15) {
      net.lastSentInput = sig;
      net.inputSendTimer = 0;
      sendToHost({ t: "in", l, r, u });
    }
  }

  // Cosmetic-only effects for the guest (thruster exhaust, portal sparkles).
  function updateGuestCosmetics() {
    if (net.mode !== "guest" || !net.guestLevelLoaded) return;
    game.players.forEach((pl) => {
      if (!pl.thrusting || pl.lives <= 0 || pl.exited || pl.respawnTimer > 0) return;
      if (Math.random() > 0.3) return;
      const side = Math.random() < 0.5 ? "left" : "right";
      if (pl.thrusters[side].broken) return;
      const pt = localToWorld(pl, side === "left" ? -THRUSTER_X : THRUSTER_X, THRUSTER_Y + 2);
      game.particles.push({
        x: pt.x, y: pt.y,
        vx: (Math.random() - 0.5) * 1.2,
        vy: 1.8 + Math.random() * 1.2,
        r: 2.4 + Math.random() * 2.4,
        color: Math.random() < 0.5 ? "#ffe37f" : "#ff8c42",
        life: 0.4, maxLife: 0.6,
      });
    });
    const portal = game.portal;
    if (portal && portal.placed && portal.open && Math.random() < 0.25) {
      const a = Math.random() * Math.PI * 2;
      game.particles.push({
        x: portal.x + Math.cos(a) * portal.radius * 0.9,
        y: portal.y + Math.sin(a) * portal.radius * 0.9,
        vx: 0, vy: 0, r: 2.2,
        color: Math.random() < 0.5 ? "#b79bff" : "#8ff0ff",
        life: 0.5, maxLife: 0.6,
      });
    }
  }

  // ---------- Loop ----------
  function loop(timestamp) {
    const rawMs = game.lastTimestamp ? timestamp - game.lastTimestamp : 16.67;
    const deltaMs = Math.min(34, Math.max(4, rawMs));
    const dt = deltaMs / 16.6667;
    const sec = deltaMs / 1000;
    game.lastTimestamp = timestamp;
    game.animTime += sec;

    updateMotes(dt);
    updateDoorsAndAliens(sec);

    const isGuest = net.mode === "guest" && net.guestLevelLoaded && !net.guestMenuOpen;
    const isGuestMenu = net.mode === "guest" && net.guestMenuOpen;
    const activeSim = game.screen === "playing" && net.mode !== "guest";
    const bgSim = game.screen === "menu" || game.screen === "levels" || game.screen === "shop" || game.screen === "online";

    if (isGuest) {
      // Guest renders the host's authoritative snapshots and only ticks cosmetics locally.
      netGuestTick(sec);
      updateParticles(dt);
      updateExplosions(dt);
      updatePopups(dt);
      updateGuestCosmetics();
      if (game.screen === "playing") updateHudDom();
    } else if (isGuestMenu) {
      // Keep the input heartbeat alive while the guest has the room menu open.
      netGuestTick(sec);
      updateParticles(dt);
      updateExplosions(dt);
    } else if (activeSim) {
      if (game.hitstop > 0) game.hitstop -= dt;
      else stepGameplay(dt, sec);
      updateHudDom();
    } else if (bgSim) {
      updateMissiles(dt);
      updateParticles(dt);
      updateExplosions(dt);
    } else {
      updateParticles(dt);
      updateExplosions(dt);
    }

    if (net.mode === "host") netHostTick(sec);

    if (game.shake > 0) game.shake = Math.max(0, game.shake - 0.55 * dt);

    render();
    requestAnimationFrame(loop);
  }

  function stepGameplay(dt, sec) {
    game.elapsed += sec;

    updateSpawners(sec);
    updateMissiles(dt);
    updateRocks(dt);
    updateBarrels(dt);
    updateDebris(dt);
    updatePickups(sec);
    updatePlayers(dt, sec);
    if (game.level.endless) updateEndlessCamera(dt);
    updatePortal(dt, sec);
    if (game.screen !== "playing") return;
    resolvePlayerVsPlayer();
    updatePassengers();
    updateParticles(dt);
    updateExplosions(dt);
    updatePopups(dt);

    const maxThrust = game.players.some((p) => p.lives > 0 && !p.exited && p.thrusting && p.respawnTimer <= 0) ? 1 : 0;
    SFX.setThrust(maxThrust);
  }

  function updateDoorsAndAliens(sec) {
    // Animate aliens walking out of their homes
    game.passengers.forEach((p) => {
      if (!p.active) return;
      if (p.walkProgress < 1) {
        p.walkProgress = Math.min(1, p.walkProgress + sec * 0.9);
        const h = getHouseForPad(p.startPad);
        if (h) h.doorOpen = Math.max(h.doorOpen, 0.95);
      }
    });

    // Animate delivered aliens walking back inside their homes
    game.leaving.forEach((p) => {
      p.walkProgress += sec * 1.15;
      const h = getHouseForPad(p.destPad);
      if (h) h.doorOpen = Math.max(h.doorOpen, 0.95);
    });
    game.leaving = game.leaving.filter((p) => p.walkProgress < 1);

    // Smoothly close sliding doors
    if (game.village) {
      game.village.houses.forEach((h) => {
        if (h.doorOpen > 0) h.doorOpen = Math.max(0, h.doorOpen - sec * 1.4);
      });
    }
  }

  function updateMotes(dt) {
    game.motes.forEach((m) => {
      m.x += m.vx * dt;
      m.y += m.vy * dt;
      if (m.y < -10) {
        m.y = WORLD.height + 10;
        m.x = Math.random() * WORLD.width;
      }
      if (m.x < 0) m.x = WORLD.width;
      if (m.x > WORLD.width) m.x = 0;
    });
  }

  function updateSpawners(sec) {
    game.spawners.forEach((sp) => {
      sp.timer -= sec;
      if (sp.timer <= 1.15 && sp.timer > 0) {
        sp.telegraph = 1 - sp.timer / 1.15;
        if (Math.random() < 0.25) {
          emitParticles(sp.x + (Math.random() - 0.5) * 26, WORLD.wall + 4, 1, "#a8b5be", 0.5, 1.5);
        }
      } else {
        sp.telegraph = 0;
      }

      if (sp.timer <= 0) {
        sp.timer = sp.interval;
        sp.telegraph = 0;
        if (game.rocks.length < 7) {
          // Spawn the rock fully clear of the ceiling collider, otherwise it instantly
          // "collides" with the roof on its first update and vanishes before it can fall.
          const radius = 13 + Math.random() * 6;
          game.rocks.push({
            x: sp.x + (Math.random() - 0.5) * 18,
            y: WORLD.wall + radius + 6,
            vx: (Math.random() - 0.5) * 0.65,
            vy: 0.55,
            radius,
            rot: Math.random() * Math.PI * 2,
            rotVel: (Math.random() - 0.5) * 0.08,
            dead: false,
          });
        }
      }
    });
  }

  function updateMissiles(dt) {
    game.missiles.forEach((m) => {
      if (m.vertical) {
        m.y += m.speed * m.dir * dt;
        const minY = Math.min(m.y1, m.y2);
        const maxY = Math.max(m.y1, m.y2);
        if (m.y >= maxY) { m.y = maxY; m.dir = -1; }
        else if (m.y <= minY) { m.y = minY; m.dir = 1; }
        if (Math.random() < 0.45) emitParticles(m.x, m.y - m.dir * 12, 1, "#ffae61", 0.8, 1.1, 0.35);
      } else {
        m.x += m.speed * m.dir * dt;
        const minX = Math.min(m.x1, m.x2);
        const maxX = Math.max(m.x1, m.x2);
        if (m.x >= maxX) { m.x = maxX; m.dir = -1; }
        else if (m.x <= minX) { m.x = minX; m.dir = 1; }
        if (Math.random() < 0.45) emitParticles(m.x - m.dir * 14, m.y, 1, "#ffae61", 0.8, 1.1, 0.35);
      }
    });
  }

  function updateRocks(dt) {
    game.rocks.forEach((r) => {
      r.vy += 0.048 * dt;
      r.x += r.vx * dt * 2.0;
      r.y += r.vy * dt * 2.0;
      r.rot += r.rotVel * dt;

      if (hitsAnyTerrain(r.x, r.y, r.radius)) {
        r.dead = true;
        emitParticles(r.x, r.y, 9, "#8998a3", 2.2, 2.6, 0.7);
        game.explosions.push({ x: r.x, y: r.y, radius: 22, life: 0.7, maxLife: 0.7, color: "#9db0bd" });
      }
    });
    game.rocks = game.rocks.filter((r) => !r.dead && r.y < WORLD.height + 40);
  }

  function updateBarrels(dt) {
    game.barrels.forEach((b) => {
      if (b.spent) return;
      if (b.fuse > 0) {
        b.fuse -= dt;
        if (b.fuse <= 0) detonateBarrel(b);
      }
    });
  }

  function updateDebris(dt) {
    game.debris.forEach((d) => {
      d.vy += 0.08 * dt;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.rot += d.rotVel * dt;
      d.life -= 0.008 * dt;
      if (hitsAnyTerrain(d.x, d.y, 6)) {
        d.vy = -Math.abs(d.vy) * 0.42;
        d.vx *= 0.72;
        d.rotVel *= 0.7;
        d.y -= 2;
      }
      if (Math.random() < 0.25) {
        emitParticles(d.x, d.y, 1, "#6f7d86", 0.5, 1.8, 0.4);
      }
    });
    game.debris = game.debris.filter((d) => d.life > 0 && d.y < WORLD.height + 30);
  }

  function detonateBarrel(barrel) {
    if (barrel.spent) return;
    barrel.spent = true;
    const blastRadius = 88;
    game.explosions.push({ x: barrel.x, y: barrel.y, radius: blastRadius, life: 1, maxLife: 1, color: "#ff9b42" });
    emitParticles(barrel.x, barrel.y, 22, "#ff7b3b", 4.2, 3.6, 0.9);
    emitParticles(barrel.x, barrel.y, 12, "#ffe17d", 3.1, 2.4, 0.75);
    SFX.explosion(true);
    game.shake = Math.max(game.shake, 11);
    game.hitstop = Math.max(game.hitstop, 2.2);

    game.barrels.forEach((other) => {
      if (other !== barrel && !other.spent && other.fuse <= 0) {
        if (Math.hypot(other.x - barrel.x, other.y - barrel.y) < blastRadius + 16) other.fuse = 11;
      }
    });

    game.players.forEach((pl) => {
      if (pl.respawnTimer > 0 || pl.exited) return;
      const dist = Math.hypot(pl.x - barrel.x, pl.y - barrel.y);
      if (dist < blastRadius + TAXI_RADIUS || shipHitsCircle(pl, barrel.x, barrel.y, blastRadius)) {
        const ang = Math.atan2(pl.y - barrel.y, pl.x - barrel.x);
        const push = (1 - dist / (blastRadius + TAXI_RADIUS + 10)) * 2.1 + 0.5;
        pl.vx += Math.cos(ang) * push;
        pl.vy += Math.sin(ang) * push - 0.5;
        damagePlayer(pl, 34, "BLAST!", sideTowardSource(pl, barrel.x, barrel.y));
      }
    });
  }

  function updatePickups(sec) {
    if (game.level.endless && game.pickupSpawnsRemaining <= 0) game.pickupSpawnsRemaining = 1;
    // Spawn bonus pickups randomly later in the level — one-time only, no respawns!
    const activeBonusCount = game.pickups.filter((p) => p.active).length;
    if (game.pickupSpawnsRemaining > 0 && activeBonusCount < 1) {
      game.pickupSpawnTimer -= sec;
      if (game.pickupSpawnTimer <= 0) {
        spawnRandomBonus();
        game.pickupSpawnsRemaining -= 1;
        game.pickupSpawnTimer = 18 + Math.random() * 11;
      }
    }
  }

  function spawnRandomBonus() {
    let spot = null;
    if (game.level.endless) {
      for (let i = 0; i < 40 && !spot; i += 1) {
        const x = 130 + Math.random() * (WORLD.width - 260);
        const y = game.cameraY + 130 + Math.random() * 430;
        const clear =
          !hitsAnyTerrain(x, y, 24) &&
          !game.level.pads.some((p) => x > p.x - 18 && x < p.x + p.w + 18 && Math.abs(y - p.y) < 34);
        if (clear) spot = { x, y };
      }
      if (!spot) spot = { x: 600, y: game.cameraY + 320 };
    } else {
      const spots = game.level.pickups || [];
      if (spots.length === 0) return;
      spot = spots[Math.floor(Math.random() * spots.length)];
    }

    const alive = game.players.filter((p) => p.lives > 0 && !p.exited);
    const anyMissingLife = alive.some((p) => p.lives < 3);
    const pool = ["fuel", "repair", "shield", "magnet"];
    if (anyMissingLife) pool.push("life");

    const type = pool[Math.floor(Math.random() * pool.length)];
    game.pickups.push({
      id: `${Date.now()}-${Math.random()}`,
      x: spot.x,
      y: spot.y,
      baseY: spot.y,
      type,
      active: true,
      phase: Math.random() * Math.PI * 2,
    });
    emitParticles(spot.x, spot.y, 12, "#fff3b0", 2.2, 2.2, 0.6);
    addPopup(spot.x, spot.y - 22, "BONUS!", "#ffe88a");
    SFX.pickup();
  }

  function updatePlayers(dt, sec) {
    const stats = getStats();
    const gravity = game.level.gravity;

    game.players.forEach((pl) => {
      if (pl.lives <= 0 || pl.exited) {
        pl.thrusting = false;
        return;
      }
      if (pl.respawnTimer > 0) {
        pl.respawnTimer -= dt;
        pl.thrusting = false;
        if (pl.respawnTimer <= 0) respawnPlayer(pl);
        return;
      }

      if (pl.invuln > 0) pl.invuln = Math.max(0, pl.invuln - sec);
      if (pl.magnetTimer > 0) pl.magnetTimer = Math.max(0, pl.magnetTimer - sec);
      if (pl.flash > 0) pl.flash = Math.max(0, pl.flash - dt);
      if (pl.pickupCooldown > 0) pl.pickupCooldown = Math.max(0, pl.pickupCooldown - sec);
      if (pl.squish > 0) pl.squish = Math.max(0, pl.squish - sec * 3.8);
      ["left", "right"].forEach((side) => {
        const thr = pl.thrusters[side];
        if (thr.hitFlash > 0) thr.hitFlash = Math.max(0, thr.hitFlash - dt);
      });

      const hullPct = pl.hull / pl.maxHull;
      const assisted = save.autoLevel;

      // Smoke & sparks emit visibly when the hull or a side thruster is damaged!
      const hurtThrusters = ["left", "right"].filter((side) => {
        const thr = pl.thrusters[side];
        return thr.broken || thr.hp / thr.maxHp < 0.45;
      });
      if (hullPct < 0.65 || hurtThrusters.length > 0) {
        pl.smokeTimer -= sec;
        const bad = hullPct < 0.35 || pl.thrusters.left.broken || pl.thrusters.right.broken;
        const rate = bad ? 0.07 : 0.14;
        if (pl.smokeTimer <= 0) {
          pl.smokeTimer = rate;
          let sx = pl.x + (Math.random() - 0.5) * 10;
          let sy = pl.y + 6;
          if (hurtThrusters.length > 0) {
            const side = hurtThrusters[Math.floor(Math.random() * hurtThrusters.length)];
            const pt = localToWorld(pl, side === "left" ? -THRUSTER_X : THRUSTER_X, THRUSTER_Y - 2);
            sx = pt.x;
            sy = pt.y;
          }
          emitParticles(sx, sy, 1, bad ? "#484f57" : "#7e8a94", 0.55, bad ? 4.2 : 3.1, 0.85);
          if (bad && Math.random() < 0.5) {
            emitParticles(sx, sy, 1, "#ffae52", 1.8, 1.8, 0.35);
          }
        }
      }

      if (hullPct > 0.62 && pl.damagedSkid) {
        pl.damagedSkid = false;
      }

      const { left, right, thrust: wantThrust } = getPlayerInput(pl);
      if (left || right || wantThrust) game.tutMoved = true;

      const thrustLeft = !pl.thrusters.left.broken;
      const thrustRight = !pl.thrusters.right.broken;
      const singleThruster = thrustLeft !== thrustRight;
      const hasThruster = thrustLeft || thrustRight;
      const thrusting = wantThrust && pl.fuel > 0 && hasThruster;
      pl.thrusting = thrusting;

      // Grounded hard lean tracking: holding tilt hard while sitting still can tip the ship
      // past its balance point and overturn it. groundedTimer bridges the single frames where
      // the shuttle rocks up onto a skid edge and briefly loses contact.
      const groundedAtStart =
        pl.landed || pl.sideContact || pl.groundContact || pl.groundedTimer > 0;
      if (pl.groundedTimer > 0) pl.groundedTimer = Math.max(0, pl.groundedTimer - sec);
      const tiltDir = right && !left ? 1 : left && !right ? -1 : 0;
      const speedNow = Math.hypot(pl.vx, pl.vy);
      const canOverturn =
        groundedAtStart && !thrusting && tiltDir !== 0 && speedNow < OVERTURN_MAX_SPEED;
      const leaningDir = Math.abs(pl.angle) > 0.5 ? Math.sign(pl.angle) : 0;
      if (canOverturn && leaningDir !== 0 && leaningDir === tiltDir) {
        pl.overturnStrain += sec;
        if (Math.abs(pl.angle) > 0.74 && !pl.tipWarned) {
          pl.tipWarned = true;
          addPopup(pl.x, pl.y - 34, "TIPPING OVER!", "#ffb347");
          SFX.bump(0.3);
        }
      } else {
        pl.overturnStrain = Math.max(0, pl.overturnStrain - sec * 2.2);
        if (Math.abs(pl.angle) < 0.62) pl.tipWarned = false;
      }

      if (!assisted) {
        // Manual flight: real rotational inertia — you have to level the ship yourself.
        if (left) pl.angVel -= 0.008 * dt;
        if (right) pl.angVel += 0.008 * dt;
        // Grounded hard lean: once past the normal limit, keep cranking over slowly.
        if (canOverturn && Math.abs(pl.angle) > 0.5 && Math.sign(pl.angle) === tiltDir) {
          pl.angle += tiltDir * 0.0105 * dt;
        }
        pl.angVel *= Math.pow(0.9, dt);
        pl.angVel = Math.max(-0.16, Math.min(0.16, pl.angVel));
        pl.angle += pl.angVel * dt;
      } else {
        // Assisted auto-leveling (DEFAULT): ship rights itself when you let go of tilt.
        // In the air (or while thrusting) tilt is capped at normalMax. Sitting still on the
        // ground and leaning hard into one side creeps past the cap until the ship tips over.
        const tiltSpeed = 0.04;
        const normalMax = 0.5;
        const overHold =
          canOverturn &&
          tiltDir !== 0 &&
          Math.abs(pl.angle) > normalMax - 0.06 &&
          Math.sign(pl.angle) === tiltDir;
        const tiltRate = tiltSpeed * (overHold ? 0.22 : 1);
        const tiltLimit = OVERTURN_ANGLE + 0.35;
        if (left) {
          const limit = overHold ? -tiltLimit : -normalMax;
          pl.angle = Math.max(limit, pl.angle - tiltRate * dt);
          pl.vx -= stats.sideForce * 0.24 * dt * (overHold ? 0.2 : 1);
        }
        if (right) {
          const limit = overHold ? tiltLimit : normalMax;
          pl.angle = Math.min(limit, pl.angle + tiltRate * dt);
          pl.vx += stats.sideForce * 0.24 * dt * (overHold ? 0.2 : 1);
        }
        if (!left && !right) {
          pl.angle *= Math.pow(0.89, dt);
          if (Math.abs(pl.angle) < 0.005) pl.angle = 0;
        }
      }

      if (thrusting) {
        // Two side thrusters each give half the lift. If one breaks off, the survivor runs hot
        // (72% total lift) but pushes from one side, so the ship constantly pulls to that side.
        const power = singleThruster ? 0.72 : 1;
        pl.vx += Math.sin(pl.angle) * stats.thrust * power * dt;
        pl.vy -= Math.cos(pl.angle) * stats.thrust * power * dt;
        pl.fuel = Math.max(0, pl.fuel - stats.fuelBurn * (singleThruster ? 0.86 : 1) * dt);
        pl.landed = false;
        pl.landedPad = null;

        if (singleThruster) {
          // Left thruster gone -> only the right one fires -> nose gets pushed left (counter-clockwise).
          const dir = thrustRight ? -1 : 1;
          if (assisted) {
            if (dir > 0) pl.angle = Math.min(Math.max(0.5, pl.angle), pl.angle + 0.017 * dt);
            else pl.angle = Math.max(Math.min(-0.5, pl.angle), pl.angle - 0.017 * dt);
          } else {
            pl.angVel = Math.max(-0.16, Math.min(0.16, pl.angVel + dir * 0.0027 * dt));
          }
        }

        // Exhaust wisps from each working thruster
        ["left", "right"].forEach((side) => {
          if (pl.thrusters[side].broken) return;
          if (Math.random() > 0.82) return;
          const noz = localToWorld(pl, side === "left" ? -THRUSTER_X : THRUSTER_X, THRUSTER_Y + 2);
          const spread = (Math.random() - 0.5) * 0.8;
          game.particles.push({
            x: noz.x + (Math.random() - 0.5) * 4,
            y: noz.y + (Math.random() - 0.5) * 3,
            vx: -Math.sin(pl.angle) * (2.0 + Math.random() * 1.2) + spread,
            vy: Math.cos(pl.angle) * (2.0 + Math.random() * 1.2) + Math.random() * 0.6,
            r: 2.4 + Math.random() * 3.0,
            color: Math.random() < 0.5 ? "#ffe37f" : "#ff8c42",
            life: 0.42 + Math.random() * 0.22,
            maxLife: 0.68,
          });
        });
      }

      // Stronger gravity pulls the ship down quicker...
      if (!pl.landed) {
        pl.vy += gravity * dt;
      }

      // ...while drag and tighter speed caps keep crashes gentler and bounces lively!
      const dragX = assisted ? 0.992 : 0.995;
      const dragY = assisted ? 0.993 : 0.994;
      pl.vx *= Math.pow(dragX, dt);
      pl.vy *= Math.pow(dragY, dt);

      const maxFall = assisted ? 2.45 : 2.7;
      const maxRise = assisted ? 2.7 : 2.9;
      const maxSide = assisted ? 3.0 : 3.15;
      if (pl.vy > maxFall) pl.vy = maxFall;
      if (pl.vy < -maxRise) pl.vy = -maxRise;
      if (pl.vx > maxSide) pl.vx = maxSide;
      if (pl.vx < -maxSide) pl.vx = -maxSide;

      pl.x += pl.vx * dt * 2.45;
      pl.y += pl.vy * dt * 2.45;

      const wasLanded = pl.landed;
      pl.landed = false;
      pl.landedPad = null;
      pl.sideContact = false;

      resolveTerrainCollisions(pl, wasLanded, dt, sec);

      // Leaning too far on the ground tips the shuttle past balance -> it overturns and is lost.
      if (
        pl.overturnStrain > 0.12 &&
        tiltDir !== 0 &&
        Math.sign(pl.angle) === tiltDir &&
        Math.abs(pl.angle) >= OVERTURN_ANGLE &&
        (pl.landed || pl.groundContact || pl.sideContact || pl.groundedTimer > 0)
      ) {
        overturnPlayer(pl);
        return;
      }

      // Side-landing recovery: if the ship touches down on its side/flank it gets a short moment
      // to roll onto its legs. Roll with your momentum and you're fine; stay stuck on your side
      // and it scrapes the hull. High-force slams are handled directly in the collision code.
      const legsDown = Math.cos(pl.angle) > 0.25;
      if (legsDown || pl.landed) {
        pl.tipTime = 0;
        pl.tipDamaged = false;
        pl.sideRolling = false;
      } else if (pl.sideContact) {
        const diff = Math.atan2(Math.sin(-pl.angle), Math.cos(-pl.angle));
        const rollDir = Math.abs(diff) > 0.04 ? Math.sign(diff) : (pl.angVel >= 0 ? 1 : -1);
        const hasRollMomentum =
          pl.sideRolling || Math.abs(pl.vx) > 0.5 || Math.abs(pl.angVel) > 0.02 || pl.tipDamaged;
        if (hasRollMomentum) {
          if (assisted) {
            pl.angle += rollDir * 0.055 * dt;
            if (Math.abs(pl.angle) < 0.04) pl.angle = 0;
          } else {
            pl.angVel = Math.max(-0.16, Math.min(0.16, pl.angVel + rollDir * 0.009 * dt));
          }
        }
        pl.tipTime += sec;
        if (pl.tipTime > 0.4 && !pl.tipDamaged) {
          pl.tipDamaged = true;
          damagePlayer(pl, 14, "CRASH LANDING", sideFromTilt(pl));
        }
      } else {
        pl.tipTime = Math.max(0, pl.tipTime - sec * 0.8);
      }

      detectPadRest(pl, sec);
      handleCoinsAndPickups(pl, stats, dt);
      handleHazardCollisions(pl);
    });
  }

  function localToWorld(pl, lx, ly) {
    const c = Math.cos(pl.angle);
    const s = Math.sin(pl.angle);
    return { x: pl.x + lx * c - ly * s, y: pl.y + lx * s + ly * c };
  }

  function sideFromTilt(pl) {
    const s = Math.sin(pl.angle);
    if (s > 0.18) return "right";
    if (s < -0.18) return "left";
    return "both";
  }

  function sideTowardSource(pl, sx, sy) {
    const dx = pl.x - sx;
    const dy = pl.y - sy;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return "both";
    const localX = dx * Math.cos(pl.angle) + dy * Math.sin(pl.angle);
    if (Math.abs(localX) < dist * 0.22) return "both";
    return localX < 0 ? "left" : "right";
  }

  function circleRectContact(cx, cy, r, rect) {
    // Tiny skin so a shuttle resting on a surface keeps registering contact every frame
    // (without it the ship sinks a hair, touches, gets pushed out, and flickers airborne).
    const reach = r + SHIP_CONTACT_SKIN;
    const qx = Math.max(rect.x, Math.min(cx, rect.x + rect.w));
    const qy = Math.max(rect.y, Math.min(cy, rect.y + rect.h));
    const dx = cx - qx;
    const dy = cy - qy;
    const d2 = dx * dx + dy * dy;
    if (d2 >= reach * reach) return null;
    if (d2 > 1e-8) {
      const d = Math.sqrt(d2);
      // Within the skin but not actually overlapping: a zero-depth touch contact.
      const depth = d >= r ? 0 : r - d;
      return { nx: dx / d, ny: dy / d, depth, px: qx, py: qy };
    }
    // Circle center is inside the rectangle: push out through the nearest face.
    const left = cx - rect.x;
    const right = rect.x + rect.w - cx;
    const top = cy - rect.y;
    const bottom = rect.y + rect.h - cy;
    const min = Math.min(left, right, top, bottom);
    if (min === left) return { nx: -1, ny: 0, depth: left + r, px: rect.x, py: cy };
    if (min === right) return { nx: 1, ny: 0, depth: right + r, px: rect.x + rect.w, py: cy };
    if (min === top) return { nx: 0, ny: -1, depth: top + r, px: cx, py: rect.y };
    return { nx: 0, ny: 1, depth: bottom + r, px: cx, py: rect.y + rect.h };
  }

  // Ship exterior circles in world space (used for hazards, bounds & debugging).
  function shipWorldCircles(pl) {
    const c = Math.cos(pl.angle);
    const s = Math.sin(pl.angle);
    return SHIP_COLLIDERS.map((shape) => ({
      x: pl.x + shape.lx * c - shape.ly * s,
      y: pl.y + shape.lx * s + shape.ly * c,
      r: shape.r,
    }));
  }

  // True when any part of the ship exterior touches a hazard circle (x, y, r).
  function shipHitsCircle(pl, x, y, r) {
    const c = Math.cos(pl.angle);
    const s = Math.sin(pl.angle);
    for (const shape of SHIP_COLLIDERS) {
      const wx = pl.x + shape.lx * c - shape.ly * s;
      const wy = pl.y + shape.lx * s + shape.ly * c;
      const rr = shape.r + r;
      const dx = wx - x;
      const dy = wy - y;
      if (dx * dx + dy * dy < rr * rr) return true;
    }
    return false;
  }

  // Collision rects for the current level. Pads sit directly on top of their supporting
  // terrain, so merge each supported pad into that terrain block: otherwise a ship pushing
  // out of the thin pad can be shoved straight down into the block underneath.
  function getCollisionRects() {
    // Terrain and pads only grow when an endless sector is appended, so cache the merged
    // collision list between rebuilds instead of re-deriving it every frame.
    const level = game.level;
    const cacheKey = `${level.terrain.length}:${level.pads.length}`;
    if (level._collisionRectKey === cacheKey && level._collisionRects) {
      return level._collisionRects;
    }
    const rects = [];
    const mergedPads = new Set();
    for (const t of game.level.terrain) {
      let rect = t;
      let supported = null;
      for (const p of game.level.pads) {
        if (
          Math.abs(p.y + p.h - t.y) < 0.5 &&
          p.x >= t.x - 0.5 &&
          p.x + p.w <= t.x + t.w + 0.5
        ) {
          if (supported) {
            supported = null; // more than one pad on this block: keep pads separate
            break;
          }
          supported = p;
        }
      }
      if (supported) {
        rect = { x: t.x, y: supported.y, w: t.w, h: t.h + supported.h, padId: supported.id };
        mergedPads.add(supported);
      }
      rects.push(rect);
    }
    for (const p of game.level.pads) {
      if (!mergedPads.has(p)) rects.push(p);
    }
    level._collisionRectKey = cacheKey;
    level._collisionRects = rects;
    return rects;
  }

  function resolveTerrainCollisions(pl, wasLanded, dt, sec) {
    const rects = getCollisionRects();
    const assisted = save.autoLevel;
    let hitAnyImpact = false;
    let topHandled = false;
    let wallHandled = false;
    let ceilingHandled = false;
    pl.groundContact = false;

    // Contact detection uses every exterior circle, but each terrain rect is resolved as a
    // whole against the shuttle's full exterior AABB along a single axis. That keeps a ship
    // straddling a pillar or landing between two blocks from being pushed back and forth.
    for (let iter = 0; iter < 10; iter += 1) {
      const ca = Math.cos(pl.angle);
      const sa = Math.sin(pl.angle);
      let best = null; // deepest actual overlap to push out
      let grazing = null; // resting / touching contact (zero push, still counts as contact)
      for (let i = 0; i < rects.length; i += 1) {
        const r = rects[i];
        let touch = null;
        // How far the overlapping circles reach past each face of the rect (skin included).
        let up = 0;
        let down = 0;
        let left = 0;
        let right = 0;
        let anyOverlap = false;
        for (const shape of SHIP_COLLIDERS) {
          const cx = pl.x + shape.lx * ca - shape.ly * sa;
          const cy = pl.y + shape.lx * sa + shape.ly * ca;
          const contact = circleRectContact(cx, cy, shape.r, r);
          if (!contact) continue;
          anyOverlap = true;
          if (!touch || contact.depth > touch.depth) touch = contact;
          up = Math.max(up, cy + shape.r + SHIP_CONTACT_SKIN - r.y);
          down = Math.max(down, r.y + r.h - (cy - shape.r - SHIP_CONTACT_SKIN));
          left = Math.max(left, cx + shape.r + SHIP_CONTACT_SKIN - r.x);
          right = Math.max(right, r.x + r.w - (cx - shape.r - SHIP_CONTACT_SKIN));
        }
        if (!anyOverlap) continue;

        // Shift needed to clear this rect on each axis; pick the smallest.
        const opts = [
          { nx: 0, ny: -1, amt: up },
          { nx: 0, ny: 1, amt: down },
          { nx: -1, ny: 0, amt: left },
          { nx: 1, ny: 0, amt: right },
        ];
        let pick = opts[0];
        for (const o of opts) {
          if (o.amt < pick.amt) pick = o;
        }
        if (pick.amt <= 0.0005) continue;
        const push = Math.max(0, pick.amt - SHIP_CONTACT_SKIN);
        const cand = { rect: r, nx: pick.nx, ny: pick.ny, depth: push, px: touch.px, py: touch.py };
        if (push > 0.0005) {
          if (!best || push < best.depth) best = cand;
        } else if (!grazing || (grazing.ny > -0.55 && cand.ny < -0.55)) {
          // Prefer a surface-underneath touch over a wall/ceiling graze for resting contact.
          grazing = cand;
        }
      }
      if (!best && !grazing) break;
      const hit = best || grazing;
      const rect = hit.rect;

      // Hard positional correction: the whole shuttle is pushed so no part stays embedded.
      pl.x += hit.nx * hit.depth;
      pl.y += hit.ny * hit.depth;

          if (hit.ny < -0.55) {
            // Surface below the shuttle (floor / ledge / pad top).
            pl.groundContact = true;
            pl.groundedTimer = 0.14;
            if (topHandled) {
              if (pl.landed) pl.vy = 0;
              continue;
            }
            topHandled = true;

            const impactVy = Math.abs(pl.vy);
            const impactVx = Math.abs(pl.vx);
            // Legs/skids point down when the ship is within ~75° of upright -> that's a leg landing.
            const onLegs = Math.cos(pl.angle) > 0.25;
            const softLimit = assisted ? 0.55 : 0.5;
            const hardLimit = assisted ? 1.85 : 1.65;

            if (onLegs) {
              // 1) Graceful touchdown on one or both legs -> clean settle, NEVER any fall damage.
              if (impactVy <= softLimit && impactVx <= (assisted ? 1.9 : 1.6)) {
                if (!wasLanded) {
                  if (impactVy > 0.25) {
                    SFX.land(true);
                    pl.squish = Math.max(pl.squish, Math.min(0.45, impactVy * 0.7));
                    emitParticles(pl.x, rect.y, 4, "rgba(220,238,245,0.65)", 1.0, 2.4, 0.4);
                    pl.vx *= 0.62;
                    pl.angle *= 0.65;
                  } else {
                    // Barely grazing the ground again (e.g. rocking up on a skid while leaning):
                    // don't snap the angle back, or the ship could never lean past its skids.
                    pl.vx *= 0.9;
                  }
                  pl.angVel = 0;
                } else {
                  // Resting on the ground: settle quickly and stay put unless the pilot
                  // deliberately leans / thrusts.
                  pl.vx *= Math.pow(0.62, dt);
                  if (Math.abs(pl.vx) < 0.035) pl.vx = 0;
                  pl.angVel *= Math.pow(assisted ? 0.7 : 0.86, dt);
                }
                pl.vy = 0;
                pl.landed = true;
                if (rect.padId || rect.id) pl.landedPad = rect.padId || rect.id;
              } else if (impactVy <= hardLimit) {
                // 2) Medium drop on the legs -> light springy bounce, NO damage even if tilted a bit.
                if (!hitAnyImpact) {
                  hitAnyImpact = true;
                  // Still a springy hop, just softer than before so landings feel composed.
                  const bounceRatio = 0.42 + Math.min(0.1, Math.max(0, impactVy - softLimit) * 0.07);
                  pl.vy = -Math.max(0.34, impactVy * bounceRatio);
                  pl.vx *= 0.82;
                  pl.angle *= 0.86;
                  pl.angVel *= 0.7;
                  pl.squish = Math.min(1, 0.5 + impactVy * 0.24);
                  SFX.bounce(impactVy / hardLimit);
                  emitParticles(pl.x, rect.y, 6, "rgba(225,240,245,0.7)", 1.6, 2.5, 0.48);
                } else {
                  pl.vy = -Math.max(0.28, impactVy * 0.42);
                }
                pl.landed = false;
                pl.landedPad = null;
              } else {
                // 3) Very high-force slam from a big drop -> big bounce + damage to that side's thruster.
                if (!hitAnyImpact) {
                  hitAnyImpact = true;
                  pl.vy = -Math.max(0.55, impactVy * 0.36);
                  pl.vx *= 0.76;
                  pl.squish = 1;
                  pl.angVel *= 0.6;
                  SFX.land(false);
                  emitParticles(pl.x, rect.y, 10, "#ffbf6b", 2.6, 2.5, 0.55);
                  damagePlayer(
                    pl,
                    Math.max(12, Math.round((impactVy - hardLimit) * 22 + Math.max(0, impactVx - 2.0) * 6)),
                    "HARD LANDING",
                    sideFromTilt(pl),
                  );
                } else {
                  pl.vy = -Math.max(0.42, impactVy * 0.32);
                }
                pl.landed = false;
                pl.landedPad = null;
              }
            } else {
              // Flank / nose / roof contact: springy bounce; damage only on a hard slam or if the
              // ship just lies there on its side without rolling onto its legs (timer in updatePlayers).
              pl.sideContact = true;
              if (Math.abs(pl.vx) > 0.5 || Math.abs(pl.angVel) > 0.02) pl.sideRolling = true;
              if (impactVy > hardLimit && !hitAnyImpact) {
                hitAnyImpact = true;
                const diffH = Math.atan2(Math.sin(-pl.angle), Math.cos(-pl.angle));
                const rollDirH = Math.abs(diffH) > 0.04 ? Math.sign(diffH) : (pl.angVel >= 0 ? 1 : -1);
                pl.vy = -Math.max(0.5, impactVy * 0.34);
                pl.vx *= 0.74;
                pl.squish = 1;
                pl.angVel = Math.max(-0.16, Math.min(0.16, pl.angVel + rollDirH * 0.05));
                SFX.land(false);
                emitParticles(pl.x, rect.y, 10, "#ffbf6b", 2.6, 2.5, 0.55);
                damagePlayer(
                  pl,
                  Math.max(12, Math.round((impactVy - hardLimit) * 24 + impactVx * 4)),
                  "HARD LANDING",
                  sideFromTilt(pl),
                );
              } else if (impactVy > softLimit && !hitAnyImpact) {
                // Springy flank bounce on a medium hit
                hitAnyImpact = true;
                const sideBounce = 0.36 + Math.min(0.1, Math.max(0, impactVy) * 0.06);
                pl.vy = -Math.max(0.3, impactVy * sideBounce);
                pl.vx *= 0.82;
                pl.squish = Math.min(1, 0.5 + impactVy * 0.24);
                SFX.bounce(0.5);
                emitParticles(pl.x, rect.y, 5, "rgba(225,240,245,0.6)", 1.4, 2.3, 0.42);
              } else {
                // Low-speed flank touchdown: settle onto the side instead of endlessly jittering.
                // The ship then has a short moment (tipTime) to roll onto its legs before scraping.
                if (!hitAnyImpact && impactVy > 0.2) {
                  hitAnyImpact = true;
                  pl.squish = Math.max(pl.squish, Math.min(0.4, impactVy * 0.5));
                  SFX.bounce(0.25);
                  emitParticles(pl.x, rect.y, 4, "rgba(225,240,245,0.5)", 1.1, 2.2, 0.38);
                }
                pl.vy = 0;
                pl.vx *= 0.9;
              }
              pl.landed = false;
              pl.landedPad = null;
            }
          } else if (hit.ny > 0.55) {
            // Underside of terrain / ceiling above the shuttle.
            if (ceilingHandled) {
              pl.vy = Math.max(pl.vy, 0.22);
              continue;
            }
            ceilingHandled = true;
            const impact = Math.abs(pl.vy);
            pl.vy = Math.max(0.24, impact * 0.3);
            if (impact > 0.9 && !hitAnyImpact) {
              hitAnyImpact = true;
              emitParticles(hit.px, hit.py, 6, "#ffe494", 2.0, 2.0, 0.45);
              damagePlayer(pl, Math.round(impact * 12), "BUMP", sideFromTilt(pl));
              SFX.bump(impact / 2.5);
            }
          } else {
            // Vertical wall / side of an obstacle: solid lateral boundary.
            if (wallHandled) {
              pl.vx *= -0.2;
              continue;
            }
            wallHandled = true;
            const pushDir = hit.nx < 0 ? -1 : 1;
            const impact = Math.abs(pl.vx);
            pl.vx *= -0.4;
            if (impact > 0.85 && !hitAnyImpact) {
              hitAnyImpact = true;
              emitParticles(hit.px, hit.py, 6, "#ffe494", 2.2, 2.0, 0.45);
              damagePlayer(pl, Math.round(impact * 12.5), "SCRAPE", pushDir < 0 ? "left" : "right");
              SFX.bump(impact / 2.5);
            }
          }
    }

    // Idle ground friction: with no pilot input the shuttle should settle and stay put
    // instead of creeping/sliding along a pad. Deliberate leaning still nudges it.
    const { left: leftHeld, right: rightHeld, thrust: thrustHeld } = getPlayerInput(pl);
    if ((pl.groundContact || pl.landed || pl.sideContact) && !thrustHeld && !leftHeld && !rightHeld) {
      pl.vx *= Math.pow(0.45, dt);
      if (Math.abs(pl.vx) < 0.03) pl.vx = 0;
    }

    // Final hard bounds guard over every exterior collider point.
    let extMinX = Infinity;
    let extMaxX = -Infinity;
    let extMinY = Infinity;
    let extMaxY = -Infinity;
    const c = Math.cos(pl.angle);
    const s = Math.sin(pl.angle);
    for (const shape of SHIP_COLLIDERS) {
      const wx = pl.x + shape.lx * c - shape.ly * s;
      const wy = pl.y + shape.lx * s + shape.ly * c;
      extMinX = Math.min(extMinX, wx - shape.r);
      extMaxX = Math.max(extMaxX, wx + shape.r);
      extMinY = Math.min(extMinY, wy - shape.r);
      extMaxY = Math.max(extMaxY, wy + shape.r);
    }
    const bMinX = WORLD.wall;
    const bMaxX = WORLD.width - WORLD.wall;
    // Endless runs scroll upward forever, so only the starting floor bounds them below.
    const bMinY = game.level.endless ? -Infinity : WORLD.wall;
    const bMaxY = WORLD.height - 42;
    if (extMinX < bMinX) pl.x += bMinX - extMinX;
    if (extMaxX > bMaxX) pl.x -= extMaxX - bMaxX;
    if (extMinY < bMinY) pl.y += bMinY - extMinY;
    if (extMaxY > bMaxY) pl.y -= extMaxY - bMaxY;
  }

  function overturnPlayer(pl) {
    if (pl.lives <= 0 || pl.respawnTimer > 0 || pl.exited) return;
    addPopup(pl.x, pl.y - 46, "OVERTURNED!", "#ff7c87");
    pl.hull = 0;
    destroyPlayer(pl);
  }

  function detectPadRest(pl, sec) {
    let pad = pl.landedPad ? game.level.pads.find((p) => p.id === pl.landedPad) : null;
    if (!pad && !pl.thrusting && Math.abs(pl.vy) < 0.35 && Math.abs(pl.angle) < 0.55) {
      pad = game.level.pads.find(
        (p) =>
          pl.x >= p.x + 4 &&
          pl.x <= p.x + p.w - 4 &&
          Math.abs(pl.y + SHIP_REST_OFFSET - p.y) < 4.5,
      );
      if (pad) {
        pl.landed = true;
        pl.landedPad = pad.id;
      }
    }

    if (!pad || !pl.landed) return;

    if (pad.fuel && pl.fuel < pl.maxFuel) {
      pl.fuel = Math.min(pl.maxFuel, pl.fuel + 36 * sec);
      SFX.refuelTick();
      if (Math.random() < 0.35) emitParticles(pl.x + (Math.random() - 0.5) * 18, pad.y - 2, 1, "#5de0b2", 0.9, 2.2, 0.5);
    }

    if (pad.repair && pl.hull < pl.maxHull) {
      pl.hull = Math.min(pl.maxHull, pl.hull + 24 * sec);
      if (Math.random() < 0.28) emitParticles(pl.x + (Math.random() - 0.5) * 18, pad.y - 2, 1, "#70d6ff", 0.9, 2.0, 0.45);
    }
    // Repair pads also patch up any intact (not broken-off) thrusters
    if (pad.repair) repairThrusters(pl, 18 * sec);

    // Deliver passenger -> alien walks into the pad's home!
    if (pl.passenger && pl.passenger.destPad === pad.id) {
      const delivered = pl.passenger;
      pl.passenger = null;
      pl.deliveries += 1;
      game.runDeliveries += 1;

      const endlessRun = Boolean(game.level.endless);
      const coinReward = 5;
      pl.coins += coinReward;
      pl.score += 100;
      game.runCoins += coinReward;

      // Delivering a fare refuels and patches the shuttle; Endless relies on this to keep flying.
      pl.fuel = Math.min(pl.maxFuel, pl.fuel + pl.maxFuel * (endlessRun ? 0.2 : 0.14));
      pl.hull = Math.min(pl.maxHull, pl.hull + (endlessRun ? 14 : 10));
      repairThrusters(pl, endlessRun ? 12 : 8);
      pl.pickupCooldown = 0.45;

      const house = getHouseForPad(pad.id);
      if (house) {
        house.doorOpen = 1;
        game.leaving.push({
          destPad: pad.id,
          startX: pl.x,
          palette: delivered.palette,
          walkProgress: 0,
          phase: Math.random() * Math.PI * 2,
        });
      }

      let endlessGain = 0;
      if (game.level.endless) {
        if (game.endless) {
          game.endless.streak = (game.endless.streak || 0) + 1;
          const streakBonus = Math.min(10, game.endless.streak - 1) * 20;
          endlessGain = 140 + game.endless.maxSector * 25 + streakBonus;
          game.endless.altitude = Math.max(game.endless.altitude, Math.round((ENDLESS_FLOOR_Y - pl.y) / 10));
        } else {
          endlessGain = 140;
        }
        addEndlessScore(endlessGain);
      }

      game.passengers = game.passengers.filter((p) => p.id !== delivered.id);
      SFX.dropoff();
      emitParticles(pl.x, pl.y - 6, 16, delivered.palette.body, 2.6, 3.0, 0.8);
      addPopup(
        pl.x,
        pl.y - 34,
        game.level.endless ? `DELIVERED! +${endlessGain} pts` : `DELIVERED! +${coinReward}c`,
        "#5de0b2",
      );
      if (game.level.endless && game.endless && game.endless.streak >= 2) {
        addPopup(pl.x, pl.y - 56, `STREAK ×${game.endless.streak}`, "#ff86a8");
      }

      // All aliens delivered? The exit portal lights up — players must fly into it to leave!
      if (game.runDeliveries >= game.level.goal) openPortal();
      return;
    }

    // Pick up waiting passenger (allow pickup once mostly out the door)
    if (!pl.passenger && pl.pickupCooldown <= 0) {
      const waiting = game.passengers.find(
        (p) => p.active && p.startPad === pad.id && p.walkProgress > 0.35,
      );
      if (waiting) {
        waiting.active = false;
        pl.passenger = waiting;
        SFX.pickup();
        emitParticles(pl.x, pad.y - 10, 10, waiting.palette.body, 1.8, 2.4, 0.6);
        addPopup(pl.x, pl.y - 34, "ALIEN ABOARD!", "#ffe17d");
      }
    }
  }

  function handleCoinsAndPickups(pl, stats, dt) {
    const magnetRange = pl.magnetTimer > 0 ? Math.max(175, stats.magnetRadius) : stats.magnetRadius;

    game.coins.forEach((c) => {
      if (!c.active) return;
      const dx = pl.x - c.x;
      const dy = pl.y - c.y;
      const dist = Math.hypot(dx, dy);

      if (magnetRange > 0 && dist < magnetRange && dist > 1) {
        const pull = (1 - dist / magnetRange) * 4.2 + 1.2;
        c.x += (dx / dist) * pull * dt;
        c.y += (dy / dist) * pull * dt;
      }

      if (dist < TAXI_RADIUS + 12) {
        c.active = false;
        pl.coins += 1;
        pl.score += 15;
        game.runCoins += 1;
        if (game.level.endless) addEndlessScore(15);
        SFX.coin();
        emitParticles(c.x, c.y, 7, "#ffe066", 1.8, 2.2, 0.45);
        addPopup(c.x, c.y - 12, "+1", "#ffe066");
      }
    });

    game.pickups.forEach((p) => {
      if (!p.active) return;
      const dist = Math.hypot(pl.x - p.x, pl.y - p.y);
      if (dist < TAXI_RADIUS + 16) {
        p.active = false; // One-time bonus — never respawns!
        SFX.powerup();
        if (p.type === "fuel") {
          pl.fuel = Math.min(pl.maxFuel, pl.fuel + pl.maxFuel * 0.55);
          addPopup(p.x, p.y - 14, "+FUEL", "#ffe066");
          emitParticles(p.x, p.y, 10, "#ffd452", 2.1, 2.4, 0.6);
        } else if (p.type === "repair") {
          pl.hull = Math.min(pl.maxHull, pl.hull + pl.maxHull * 0.55);
          repairThrusters(pl, pl.thrusters.left.maxHp * 0.55);
          addPopup(p.x, p.y - 14, "+HULL", "#5de0b2");
          emitParticles(p.x, p.y, 10, "#5de0b2", 2.1, 2.4, 0.6);
        } else if (p.type === "shield") {
          pl.shield = true;
          addPopup(p.x, p.y - 14, "SHIELD!", "#70d6ff");
          emitParticles(p.x, p.y, 12, "#70d6ff", 2.5, 2.5, 0.65);
        } else if (p.type === "magnet") {
          pl.magnetTimer = 14;
          addPopup(p.x, p.y - 14, "MAGNET!", "#f3a0ff");
          emitParticles(p.x, p.y, 12, "#f3a0ff", 2.5, 2.5, 0.65);
        } else if (p.type === "life") {
          pl.lives = Math.min(4, pl.lives + 1);
          addPopup(p.x, p.y - 14, "+1 LIFE!", "#ff6b7b");
          emitParticles(p.x, p.y, 14, "#ff6b7b", 2.6, 2.6, 0.7);
        }
      }
    });
  }

  function laserCycle(laser) {
    const on = Math.max(0.2, laser.on || 1.0);
    const off = Math.max(0.2, laser.off || 1.6);
    return { on, off, period: on + off };
  }

  function laserIsActive(laser, elapsed = game.elapsed) {
    const { on, period } = laserCycle(laser);
    const t = (((elapsed + (laser.phase || 0)) % period) + period) % period;
    return t < on;
  }

  function shipHitsRect(pl, rect) {
    const c = Math.cos(pl.angle);
    const s = Math.sin(pl.angle);
    for (const shape of SHIP_COLLIDERS) {
      const wx = pl.x + shape.lx * c - shape.ly * s;
      const wy = pl.y + shape.lx * s + shape.ly * c;
      const qx = Math.max(rect.x, Math.min(wx, rect.x + rect.w));
      const qy = Math.max(rect.y, Math.min(wy, rect.y + rect.h));
      const dx = wx - qx;
      const dy = wy - qy;
      if (dx * dx + dy * dy < shape.r * shape.r) return true;
    }
    return false;
  }

  function handleHazardCollisions(pl) {
    (game.level.lasers || []).forEach((lz) => {
      if (!laserIsActive(lz) || !shipHitsRect(pl, lz)) return;
      const cx = lz.x + lz.w / 2;
      const cy = lz.y + lz.h / 2;
      if (pl.invuln > 0) return;
      const dx = pl.x - cx;
      const dy = pl.y - cy;
      const dist = Math.hypot(dx, dy) || 1;
      pl.vx += (dx / dist) * 0.95;
      pl.vy += (dy / dist) * 0.95 - 0.15;
      emitParticles(pl.x, pl.y, 12, "#ff8aa0", 2.6, 2.4, 0.5);
      emitParticles(cx, cy, 6, "#fff0f4", 1.8, 1.8, 0.35);
      game.shake = Math.max(game.shake, 4);
      damagePlayer(pl, 18, "LASER!", sideTowardSource(pl, cx, cy));
    });

    game.missiles.forEach((m) => {
      if (shipHitsCircle(pl, m.x, m.y, m.radius)) {
        const ang = Math.atan2(pl.y - m.y, pl.x - m.x);
        pl.vx += Math.cos(ang) * 1.9;
        pl.vy += Math.sin(ang) * 1.9 - 0.3;
        m.dir *= -1;
        game.explosions.push({ x: m.x, y: m.y, radius: 42, life: 0.9, maxLife: 0.9, color: "#ff7a4f" });
        emitParticles(m.x, m.y, 14, "#ff9955", 3.1, 2.6, 0.6);
        damagePlayer(pl, 28, "MISSILE!", sideTowardSource(pl, m.x, m.y));
      }
    });

    game.rocks.forEach((r) => {
      if (r.dead) return;
      if (shipHitsCircle(pl, r.x, r.y, r.radius)) {
        r.dead = true;
        emitParticles(r.x, r.y, 12, "#97a9b6", 2.8, 2.8, 0.65);
        damagePlayer(pl, 22, "ROCK!", sideTowardSource(pl, r.x, r.y));
      }
    });

    game.barrels.forEach((b) => {
      if (b.spent) return;
      if (shipHitsCircle(pl, b.x, b.y, b.radius + 2)) {
        detonateBarrel(b);
      }
    });
  }

  function resolvePlayerVsPlayer() {
    if (!game.coopJoined || game.players.length < 2) return;
    const [a, b] = game.players;
    if (a.lives <= 0 || b.lives <= 0 || a.respawnTimer > 0 || b.respawnTimer > 0) return;
    if (a.exited || b.exited) return;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dist = Math.hypot(dx, dy);
    const minDist = 38;
    if (dist > 0 && dist < minDist) {
      const nx = dx / dist;
      const ny = dy / dist;
      const overlap = (minDist - dist) * 0.5;
      a.x -= nx * overlap; a.y -= ny * overlap;
      b.x += nx * overlap; b.y += ny * overlap;
      a.vx -= nx * 0.85; a.vy -= ny * 0.85;
      b.vx += nx * 0.85; b.vy += ny * 0.85;
      SFX.bump(0.35);
      emitParticles((a.x + b.x) / 2, (a.y + b.y) / 2, 5, "#ffffff", 1.8, 1.8, 0.3);
    }
  }

  function breakThruster(pl, side) {
    const thr = pl.thrusters[side];
    if (thr.broken) return;
    thr.broken = true;
    thr.hp = 0;
    const dir = side === "left" ? -1 : 1;
    const pt = localToWorld(pl, dir * THRUSTER_X, THRUSTER_Y - 3);
    game.debris.push({
      x: pt.x,
      y: pt.y,
      vx: pl.vx + dir * (1.6 + Math.random() * 1.0),
      vy: pl.vy - 1.6 - Math.random(),
      rot: pl.angle,
      rotVel: dir * (0.16 + Math.random() * 0.1),
      color: pl.skin.body,
      side: dir,
      life: 2.2,
    });
    emitParticles(pt.x, pt.y, 12, "#ffba61", 2.8, 2.4, 0.6);
    emitParticles(pt.x, pt.y, 7, "#5c6b76", 2.0, 2.6, 0.7);
    SFX.thrusterBreak();
    game.shake = Math.max(game.shake, 6);
    addPopup(pl.x, pl.y - 44, side === "left" ? "LEFT THRUSTER LOST!" : "RIGHT THRUSTER LOST!", "#ff7c87");
  }

  function damageThrusters(pl, amount, side = "both") {
    if (amount <= 0) return;
    const sides = side === "left" || side === "right" ? [side] : ["left", "right"];
    const share = sides.length === 1 ? THRUSTER_HIT_SHARE : 0.5;
    sides.forEach((s) => {
      const thr = pl.thrusters[s];
      if (thr.broken) return;
      const dmg = Math.max(2, Math.round(amount * share));
      thr.hp = Math.max(0, thr.hp - dmg);
      thr.hitFlash = 7;
      if (thr.hp <= 0) breakThruster(pl, s);
    });
    // Losing both thrusters leaves the shuttle helpless -> it breaks up
    if (pl.hull > 0 && pl.lives > 0 && pl.thrusters.left.broken && pl.thrusters.right.broken) {
      pl.hull = 0;
      addPopup(pl.x, pl.y - 58, "NO THRUSTERS!", "#ff7c87");
      destroyPlayer(pl);
    }
  }

  function repairThrusters(pl, amount) {
    if (amount <= 0) return;
    ["left", "right"].forEach((side) => {
      const thr = pl.thrusters[side];
      if (thr.broken) return; // broken-off thrusters only come back with a fresh ship
      thr.hp = Math.min(thr.maxHp, thr.hp + amount);
    });
  }

  function damagePlayer(pl, amount, label = "", side = "both") {
    if (pl.respawnTimer > 0 || pl.invuln > 0 || pl.exited) return;

    if (pl.shield) {
      pl.shield = false;
      pl.invuln = 1.0;
      addPopup(pl.x, pl.y - 30, "SHIELD SAVED!", "#70d6ff");
      emitParticles(pl.x, pl.y, 14, "#70d6ff", 3.0, 2.5, 0.55);
      SFX.powerup();
      game.shake = Math.max(game.shake, 4);
      return;
    }

    const scaled = Math.max(4, Math.round(amount * getStats().damageScale));
    pl.hull -= scaled;
    pl.flash = 8;
    pl.invuln = 0.35;
    game.shake = Math.max(game.shake, Math.min(9, scaled * 0.25));
    if (label) addPopup(pl.x, pl.y - 28, `${label} -${scaled}`, "#ff7c87");
    SFX.bump(scaled / 30);

    const hullPct = pl.hull / pl.maxHull;
    if (hullPct < 0.6 && !pl.damagedSkid) {
      pl.damagedSkid = true;
    }

    if (pl.hull <= 0) {
      pl.hull = 0;
      destroyPlayer(pl);
      return;
    }
    // Hits also chew through the thruster on the struck side
    damageThrusters(pl, scaled, side);
  }

  function destroyPlayer(pl) {
    game.explosions.push({ x: pl.x, y: pl.y, radius: 74, life: 1, maxLife: 1, color: "#ff7f3c" });
    emitParticles(pl.x, pl.y, 26, "#ffaa4f", 4.0, 3.4, 0.85);
    emitParticles(pl.x, pl.y, 14, pl.skin.body, 3.2, 2.6, 0.75);
    // Scatter both thruster pods on full destruction
    [-1, 1].forEach((dir) => {
      game.debris.push({
        x: pl.x + dir * 12,
        y: pl.y,
        vx: dir * (2.2 + Math.random() * 1.4),
        vy: -2.0 - Math.random() * 1.5,
        rot: 0,
        rotVel: dir * 0.18,
        color: pl.skin.body,
        side: dir,
        life: 2.0,
      });
    });

    SFX.explosion(true);
    game.shake = Math.max(game.shake, 13);
    game.hitstop = 3;
    game.runCrashes += 1;
    if (game.endless) game.endless.streak = 0;

    if (pl.passenger) {
      pl.passenger.active = true;
      pl.passenger.walkProgress = 0;
      const h = getHouseForPad(pl.passenger.startPad);
      if (h) h.doorOpen = 1;
      pl.passenger = null;
    }

    pl.lives -= 1;
    const anyAlive = game.players.some((p) => p.lives > 0);
    if (!anyAlive) {
      const salvaged = Math.max(0, Math.round(game.runCoins * 0.6));
      save.bank += salvaged;
      game.lastSalvage = salvaged;
      persistSave();
      SFX.gameOver();
      renderGameOverOverlay(salvaged);
      return;
    }

    if (pl.lives <= 0) {
      addPopup(pl.x, pl.y - 30, `${pl.name} OUT!`, "#ff7c87");
      return;
    }

    pl.respawnTimer = 68;
  }

  function respawnPlayer(pl) {
    let spawnX = pl.spawnX;
    let spawnY = pl.spawnY;
    if (game.level.endless && game.endless) {
      // Respawn into the current stretch of sky rather than back at the starting floor.
      const spot = findEndlessSafeSpot();
      spawnX = spot.x;
      spawnY = spot.y;
    }
    pl.x = spawnX;
    pl.y = spawnY;
    pl.vx = 0;
    pl.vy = 0;
    pl.angle = 0;
    pl.angVel = 0;
    pl.hull = pl.maxHull;
    pl.fuel = pl.maxFuel;
    pl.invuln = 2.0;
    pl.respawnTimer = 0;
    pl.landed = false;
    pl.landedPad = null;
    // Fresh shuttle comes with both side thrusters restored
    ["left", "right"].forEach((side) => {
      const thr = pl.thrusters[side];
      thr.hp = thr.maxHp;
      thr.broken = false;
      thr.hitFlash = 0;
    });
    pl.sideContact = false;
    pl.sideRolling = false;
    pl.groundContact = false;
    pl.tipTime = 0;
    pl.tipDamaged = false;
    pl.damagedSkid = false;
    pl.squish = 0;
    pl.overturnStrain = 0;
    pl.groundedTimer = 0;
    pl.tipWarned = false;
    addPopup(pl.x, pl.y - 30, `${pl.lives} ${pl.lives === 1 ? "LIFE" : "LIVES"} LEFT`, "#70d6ff");
  }

  function updatePassengers() {
    if (game.level.endless) {
      const cam = game.cameraY;
      const padById = (id) => game.level.pads.find((p) => p.id === id);
      game.passengers = game.passengers.filter((p) => {
        if (!p.active) return true;
        const sp = padById(p.startPad);
        const dp = padById(p.destPad);
        if (!sp || !dp) return false;
        return sp.y < cam + 1150 && dp.y < cam + 1150 && sp.y > cam - 900 && dp.y > cam - 900;
      });
      // Any fare still aboard whose drop-off scrolled far below gets a fresh nearby pad.
      game.players.forEach((pl) => {
        if (!pl.passenger) return;
        const dest = padById(pl.passenger.destPad);
        if (!dest || dest.y > cam + 1150) {
          const near = game.level.pads.filter((p) => p.y > cam + 120 && p.y < cam + 600);
          if (near.length > 0) {
            pl.passenger.destPad = near[Math.floor(Math.random() * near.length)].id;
            addPopup(pl.x, pl.y - 42, "NEW DESTINATION!", "#ffe17d");
          }
        }
      });
      const activeCount = game.passengers.filter((p) => p.active).length;
      if (activeCount < MAX_ACTIVE_ALIENS) spawnPassenger();
      return;
    }
    // Once the exit portal is open, stop sending out new fares — get to the portal!
    if (game.portal && game.portal.open) return;
    const activeCount = game.passengers.filter((p) => p.active).length;
    if (activeCount < MAX_ACTIVE_ALIENS) {
      spawnPassenger();
    }
  }

  // ---------- Exit portal ----------
  // Picks a random open spot in the cavern for the exit portal. Rejects any location
  // where the gate (plus a safety margin) would overlap terrain, pads, ships or rock vents.
  function pickPortalSpot() {
    const radius = (game.portal && game.portal.radius) || 46;
    const margin = radius + 14;
    const minX = WORLD.wall + margin;
    const maxX = WORLD.width - WORLD.wall - margin;
    const minY = WORLD.wall + margin;
    const maxY = WORLD.height - 42 - margin;
    const blockers = [...game.level.terrain, ...game.level.pads];

    const clearanceAt = (x, y) => {
      let best = Infinity;
      for (const r of blockers) {
        const cx = Math.max(r.x, Math.min(x, r.x + r.w));
        const cy = Math.max(r.y, Math.min(y, r.y + r.h));
        const d = Math.hypot(x - cx, y - cy) - radius - 6;
        if (d < best) best = d;
      }
      for (const pl of game.players) {
        if (pl.lives > 0 && !pl.exited && pl.respawnTimer <= 0) {
          const d = Math.hypot(x - pl.x, y - pl.y) - radius - 50;
          if (d < best) best = d;
        }
      }
      for (const sp of game.spawners) {
        const d = Math.hypot(x - sp.x, y - (WORLD.wall + 50)) - radius - 20;
        if (d < best) best = d;
      }
      return best;
    };

    let bestSpot = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    let bestClear = -Infinity;
    for (let i = 0; i < 260; i += 1) {
      const x = minX + Math.random() * (maxX - minX);
      const y = minY + Math.random() * (maxY - minY);
      const cl = clearanceAt(x, y);
      if (cl > 8) return { x, y };
      if (cl > bestClear) {
        bestClear = cl;
        bestSpot = { x, y };
      }
    }
    // Deterministic grid fallback: pick the most open spot available.
    for (let gx = minX; gx <= maxX; gx += 30) {
      for (let gy = minY; gy <= maxY; gy += 30) {
        const cl = clearanceAt(gx, gy);
        if (cl > bestClear) {
          bestClear = cl;
          bestSpot = { x: gx, y: gy };
        }
      }
    }
    return bestSpot;
  }

  function openPortal() {
    const portal = game.portal;
    if (!portal || portal.open) return;
    // The portal only appears now, at a random open spot for this run.
    const spot = pickPortalSpot();
    portal.x = spot.x;
    portal.y = spot.y;
    portal.placed = true;
    portal.open = true;
    portal.openT = 0;
    SFX.portalOpen();
    emitParticles(portal.x, portal.y, 26, "#b79bff", 3.2, 3.0, 0.9);
    emitParticles(portal.x, portal.y, 16, "#8ff0ff", 2.4, 2.6, 0.8);
    const popupY = Math.min(WORLD.height - 80, Math.max(WORLD.wall + 34, portal.y + portal.radius + 6));
    addPopup(portal.x, popupY, "PORTAL OPEN!", "#d7c4ff");
    game.shake = Math.max(game.shake, 3);
  }

  function updatePortal(dt, sec) {
    const portal = game.portal;
    if (!portal || !portal.placed) return;
    if (!portal.open) return;
    portal.openT = Math.min(1, portal.openT + sec * 1.5);

    // Gentle ambient sparkles swirling around the open gate
    if (Math.random() < 0.28) {
      const a = Math.random() * Math.PI * 2;
      emitParticles(
        portal.x + Math.cos(a) * portal.radius * 0.9,
        portal.y + Math.sin(a) * portal.radius * 0.9,
        1,
        Math.random() < 0.5 ? "#b79bff" : "#8ff0ff",
        0.7,
        1.9,
        0.55,
      );
    }

    // Every still-active player has to fly into the portal to leave the level.
    // Enter once the shuttle center is inside the gate radius (~half the ship over the hole).
    for (const pl of game.players) {
      if (pl.lives <= 0 || pl.exited || pl.respawnTimer > 0) continue;
      const dist = Math.hypot(pl.x - portal.x, pl.y - portal.y);
      if (dist <= portal.radius) {
        absorbPlayerIntoPortal(pl);
        if (game.screen !== "playing") return;
      }
    }

    const remaining = game.players.filter((p) => p.lives > 0 && !p.exited);
    if (remaining.length === 0) finishLevel();
  }

  function absorbPlayerIntoPortal(pl) {
    pl.exited = true;
    pl.thrusting = false;
    pl.vx = 0;
    pl.vy = 0;
    emitParticles(pl.x, pl.y, 22, "#b79bff", 3.0, 2.8, 0.8);
    emitParticles(pl.x, pl.y, 12, pl.skin.body, 2.0, 2.4, 0.7);
    SFX.portalEnter();
    addPopup(pl.x, pl.y - 34, game.coopJoined ? `${pl.name} ESCAPED!` : "ESCAPED!", "#d7c4ff");
    game.shake = Math.max(game.shake, 3);
  }

  function finishLevel() {
    const lvl = game.level;
    const time = game.elapsed;
    let stars = 1;
    if (time <= lvl.parTime) stars = 3;
    else if (time <= lvl.silverTime) stars = 2;

    const starBonus = stars * 5;
    const totalEarned = game.runCoins + starBonus;

    save.bank += totalEarned;
    if (stars > (save.stars[lvl.id] || 0)) save.stars[lvl.id] = stars;
    const prevBest = save.bestTimes[lvl.id];
    const isNewBest = !prevBest || time < prevBest;
    if (isNewBest) save.bestTimes[lvl.id] = time;
    if (lvl.id >= save.unlocked && lvl.id < LEVELS.length) save.unlocked = lvl.id + 1;
    // Level 1 doubles as the tutorial; once it's cleared the coach prompts stay off.
    if (lvl.id === 1 && !save.tutorialDone) save.tutorialDone = true;

    persistSave();
    SFX.levelComplete();

    const result = { coop: game.coopJoined, stars, time, earnedCoins: totalEarned, isNewBest };
    game.lastResult = result;
    renderCompleteOverlay(result);
  }

  // ---------- FX helpers ----------
  function emitParticles(x, y, count, color, speed, size, life = 0.6) {
    for (let i = 0; i < count; i += 1) {
      const ang = Math.random() * Math.PI * 2;
      const spd = (0.35 + Math.random() * 0.85) * speed;
      game.particles.push({
        x, y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        r: Math.max(1.2, size * (0.6 + Math.random() * 0.6)),
        color,
        life: life * (0.7 + Math.random() * 0.5),
        maxLife: life * 1.1,
      });
    }
  }

  function updateParticles(dt) {
    game.particles.forEach((p) => {
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.96;
      p.vy *= 0.96;
      p.life -= 0.025 * dt;
    });
    game.particles = game.particles.filter((p) => p.life > 0);
  }

  function updateExplosions(dt) {
    game.explosions.forEach((e) => { e.life -= 0.045 * dt; });
    game.explosions = game.explosions.filter((e) => e.life > 0);
  }

  function addPopup(x, y, text, color = "#ffffff") {
    game.popups.push({ x, y, text, color, life: 1.0 });
  }

  function updatePopups(dt) {
    game.popups.forEach((p) => { p.y -= 0.85 * dt; p.life -= 0.018 * dt; });
    game.popups = game.popups.filter((p) => p.life > 0);
  }

  function hitsAnyTerrain(x, y, r) {
    return game.level.terrain.some((rect) => {
      const cx = Math.max(rect.x, Math.min(x, rect.x + rect.w));
      const cy = Math.max(rect.y, Math.min(y, rect.y + rect.h));
      const dx = x - cx;
      const dy = y - cy;
      return dx * dx + dy * dy < r * r;
    });
  }

  function formatTime(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
  }

  function updateHudDom() {
    const endless = Boolean(game.level.endless && game.endless);
    if (hudRefs.hintP2) hudRefs.hintP2.hidden = Boolean(game.level.endless);
    if (endless) {
      if (hudRefs.goalLabel) hudRefs.goalLabel.textContent = "SCORE";
      hudRefs.goal.textContent = `${game.endless.score}`;
      if (hudRefs.coinsLabel) hudRefs.coinsLabel.textContent = "ALIENS";
      hudRefs.coins.textContent = `${game.runDeliveries}`;
      hudRefs.coins.classList.remove("coin");
      hudRefs.coins.classList.add("fare");
      if (hudRefs.timeLabel) hudRefs.timeLabel.textContent = "ALT";
      hudRefs.time.textContent = `${game.endless.altitude}m`;
    } else {
      if (hudRefs.goalLabel) hudRefs.goalLabel.textContent = "GOAL";
      hudRefs.goal.textContent = `${game.runDeliveries}/${game.level.goal}`;
      if (hudRefs.coinsLabel) hudRefs.coinsLabel.textContent = "COINS";
      hudRefs.coins.textContent = `${game.runCoins}`;
      hudRefs.coins.classList.add("coin");
      hudRefs.coins.classList.remove("fare");
      if (hudRefs.timeLabel) hudRefs.timeLabel.textContent = "TIME";
      hudRefs.time.textContent = formatTime(game.elapsed);
    }
    updateLevelBadge();
  }

  // ---------- Rendering ----------
  function render() {
    const inRun =
      game.screen === "playing" ||
      game.screen === "paused" ||
      game.screen === "complete" ||
      game.screen === "gameover";
    if (chromeInRun !== inRun) {
      chromeInRun = inRun;
      document.body.classList.toggle("in-run", inRun);
    }
    const theme = THEMES[game.level.theme] || THEMES.outpost;
    const camY = game.level.endless ? game.cameraY || 0 : 0;

    ctx.save();
    if (game.shake > 0.2) {
      ctx.translate((Math.random() - 0.5) * game.shake, (Math.random() - 0.5) * game.shake);
    }

    // Backdrop lives in screen space so the vertical endless scroll gets a calm parallax.
    drawBackdrop(theme, camY);

    ctx.save();
    if (camY !== 0) ctx.translate(0, -camY);
    drawVillageStrings();
    drawVillageStilts();
    drawMissileRails();
    drawSpawners();
    drawTerrain(theme);
    drawFloorProps(theme);
    drawDestinationColumns();
    drawAlienHomes(theme);
    drawPads();
    drawLasers();
    drawPortal();
    drawCoins();
    drawPickups();
    drawBarrels();
    drawPassengers();
    drawLeavingPassengers();
    drawMissiles();
    drawRocks();
    drawDebris();
    drawPlayers();
    drawParticles();
    drawExplosions();
    drawPopups();
    drawDiegeticArrows();
    ctx.restore();

    ctx.restore();

    // Compact corner gauges are drawn on the game screen itself (not affected by screen shake)
    if (game.screen === "playing" || game.screen === "paused") drawHud();
  }

  function drawBackdrop(theme, camY = 0) {
    const grad = ctx.createLinearGradient(0, 0, 0, WORLD.height);
    grad.addColorStop(0, theme.skyTop);
    grad.addColorStop(0.55, theme.skyMid);
    grad.addColorStop(1, theme.skyBot);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, WORLD.width, WORLD.height);

    // Atmospheric cavern skylights drift gently with the camera
    const shaftShift = ((-camY * 0.12) % 520 + 520) % 520;
    const shaft1Y = 60 + shaftShift;
    const shaft1 = ctx.createRadialGradient(420, shaft1Y, 20, 420, shaft1Y + 180, 460);
    shaft1.addColorStop(0, theme.glow);
    shaft1.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = shaft1;
    ctx.fillRect(0, 0, WORLD.width, WORLD.height);

    const shaft2Y = 80 + ((shaftShift + 260) % 520);
    const shaft2 = ctx.createRadialGradient(840, shaft2Y, 20, 840, shaft2Y + 210, 480);
    shaft2.addColorStop(0, theme.glow);
    shaft2.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = shaft2;
    ctx.fillRect(0, 0, WORLD.width, WORLD.height);

    const endless = Boolean(game.level.endless);
    const ridgeFarBand = (base, shift, alpha = 1) => {
      ctx.globalAlpha = alpha;
      ctx.fillStyle = theme.ridgeFar;
      ctx.beginPath();
      ctx.moveTo(0, WORLD.height + 800);
      for (let x = 0; x <= WORLD.width; x += 48) {
        const y = base + Math.sin(x * 0.008 + game.level.id) * 65 + Math.cos(x * 0.021) * 28;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(WORLD.width, WORLD.height + 800);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 1;
    };
    const ridgeNearBand = (base) => {
      ctx.fillStyle = theme.ridgeNear;
      ctx.beginPath();
      ctx.moveTo(0, WORLD.height + 800);
      for (let x = 0; x <= WORLD.width; x += 42) {
        const y = base + Math.sin(x * 0.011 + 2.4 + game.level.id) * 44 + Math.cos(x * 0.03) * 18;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(WORLD.width, WORLD.height + 800);
      ctx.closePath();
      ctx.fill();
    };

    if (endless) {
      // Stacked cliff strata scroll by like a long vertical cavern shaft. Each stratum is
      // a wavy rock slab (top + underside) repeated on a fixed period so the loop wraps
      // seamlessly as the camera climbs.
      const farPeriod = 340;
      const farOff = ((-camY * 0.28) % farPeriod + farPeriod) % farPeriod;
      ctx.fillStyle = theme.ridgeFar;
      for (let k = -2; k <= 4; k += 1) {
        const base = k * farPeriod + farOff + 90;
        ctx.beginPath();
        for (let x = 0; x <= WORLD.width; x += 48) {
          const y = base + Math.sin(x * 0.008 + game.level.id) * 46 + Math.cos(x * 0.021) * 22;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        for (let x = WORLD.width; x >= 0; x -= 48) {
          const y =
            base + 250 +
            Math.sin(x * 0.008 + game.level.id + 0.9) * 30 +
            Math.cos(x * 0.021 + 1.4) * 14;
          ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fill();
      }
    } else {
      // Far rocky cavern wall ridge
      ridgeFarBand(395, 0);
    }

    // Distant cliffside village burrow windows glowing in the cavern walls!
    if (game.village) {
      const burrowTile = 520;
      const burrowOff = endless ? ((-camY * 0.28) % burrowTile + burrowTile) % burrowTile : 0;
      const copies = endless ? [-1, 0, 1, 2] : [0];
      copies.forEach((k) => {
        game.village.burrows.forEach((b) => {
          const by = b.y + k * burrowTile + burrowOff;
          if (by < -40 || by > WORLD.height + 40) return;
          const flicker = 0.78 + 0.22 * Math.sin(game.animTime * 2.2 + b.phase);
          // Subtle glow halo
          ctx.fillStyle = `rgba(255, 208, 118, ${0.14 * b.glow * flicker})`;
          ctx.beginPath();
          ctx.arc(b.x, by, b.w * 1.4, 0, Math.PI * 2);
          ctx.fill();

          // Cozy arched window
          ctx.fillStyle = `rgba(255, 221, 138, ${0.72 * b.glow * flicker})`;
          ctx.beginPath();
          ctx.roundRect(b.x - b.w / 2, by - b.h / 2, b.w, b.h, [b.w / 2, b.w / 2, 2, 2]);
          ctx.fill();
        });
      });
    }

    if (endless) {
      const nearPeriod = 440;
      const nearOff = ((-camY * 0.5) % nearPeriod + nearPeriod) % nearPeriod;
      ctx.fillStyle = theme.ridgeNear;
      for (let k = -2; k <= 3; k += 1) {
        const base = k * nearPeriod + nearOff + 300;
        ctx.beginPath();
        for (let x = 0; x <= WORLD.width; x += 42) {
          const y = base + Math.sin(x * 0.011 + 2.4 + game.level.id) * 38 + Math.cos(x * 0.03) * 16;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        for (let x = WORLD.width; x >= 0; x -= 42) {
          const y =
            base + 230 +
            Math.sin(x * 0.011 + game.level.id + 1.7) * 26 +
            Math.cos(x * 0.03 + 0.8) * 12;
          ctx.lineTo(x, y);
        }
        ctx.closePath();
        ctx.fill();
      }
    } else {
      // Near rocky ridge silhouette
      ridgeNearBand(520);
    }

    // Ambient floating dust motes / fireflies
    ctx.fillStyle = theme.mote;
    game.motes.forEach((m) => {
      const a = 0.25 + 0.22 * Math.sin(game.animTime * 1.5 + m.phase);
      const my = ((m.y - camY * 0.4) % WORLD.height + WORLD.height) % WORLD.height;
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(m.x, my, m.r, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.globalAlpha = 1;
  }

  function drawVillageStrings() {
    if (!game.village) return;
    game.village.strings.forEach((s) => {
      const mx = (s.x1 + s.x2) / 2;
      const my = (s.y1 + s.y2) / 2 + s.sag;
      ctx.strokeStyle = "rgba(25, 38, 48, 0.72)";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(s.x1, s.y1);
      ctx.quadraticCurveTo(mx, my, s.x2, s.y2);
      ctx.stroke();

      for (let i = 1; i < s.lights; i += 1) {
        const t = i / s.lights;
        const lx = (1 - t) * (1 - t) * s.x1 + 2 * (1 - t) * t * mx + t * t * s.x2;
        const ly = (1 - t) * (1 - t) * s.y1 + 2 * (1 - t) * t * my + t * t * s.y2;
        const glow = 0.65 + 0.35 * Math.sin(game.animTime * 2.5 + i * 1.3);
        ctx.fillStyle = `rgba(255, 224, 132, ${0.22 * glow})`;
        ctx.beginPath();
        ctx.arc(lx, ly + 2, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = `rgba(255, 240, 178, ${0.9 * glow})`;
        ctx.beginPath();
        ctx.arc(lx, ly + 2, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    });
  }

  function drawVillageStilts() {
    if (!game.village) return;
    game.village.stilts.forEach((st) => {
      ctx.strokeStyle = "rgba(20, 32, 42, 0.78)";
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.moveTo(st.x1, st.y1);
      ctx.lineTo(st.x1, st.y2);
      ctx.moveTo(st.x2, st.y1);
      ctx.lineTo(st.x2, st.y2);
      ctx.stroke();

      // Subtle diagonal cross-bracing
      ctx.lineWidth = 2;
      ctx.strokeStyle = "rgba(42, 62, 78, 0.62)";
      ctx.beginPath();
      ctx.moveTo(st.x1, st.y1 + 8);
      ctx.lineTo(st.x2, st.y2 - 8);
      ctx.moveTo(st.x2, st.y1 + 8);
      ctx.lineTo(st.x1, st.y2 - 8);
      ctx.stroke();
    });
  }

  function drawTerrain(theme) {
    if (!game.village) return;
    game.village.rockShapes.forEach((shape) => {
      const { rect, pts, cracks, props, isBorder, isCeiling, isWall } = shape;

      // Craggy organic rock polygon
      ctx.save();
      ctx.beginPath();
      pts.forEach((pt, idx) => {
        if (idx === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.closePath();

      const g = ctx.createLinearGradient(rect.x, rect.y, rect.x, rect.y + rect.h + (isBorder ? 0 : 28));
      g.addColorStop(0, theme.rock);
      g.addColorStop(1, theme.rockDark);
      ctx.fillStyle = g;
      ctx.fill();

      // Subtle bevel edge stroke
      ctx.strokeStyle = "rgba(8, 16, 24, 0.55)";
      ctx.lineWidth = 2;
      ctx.stroke();

      // Clip interior for rock striations & mineral veins
      ctx.clip();
      cracks.forEach((c) => {
        ctx.strokeStyle = c.mineral ? `${theme.rim}55` : "rgba(0, 0, 0, 0.25)";
        ctx.lineWidth = c.mineral ? 1.8 : 1.3;
        ctx.beginPath();
        ctx.moveTo(c.x1, c.y1);
        ctx.lineTo(c.x2, c.y2);
        ctx.stroke();
      });
      ctx.restore();

      // Cozy moss/mineral cap along top walkable surface (not on vertical wall slabs)
      if (!isCeiling && !isWall) {
        ctx.fillStyle = theme.rim;
        ctx.globalAlpha = 0.42;
        ctx.fillRect(rect.x + 2, rect.y, rect.w - 4, 4);
        ctx.globalAlpha = 1;
      }

      // Scattered tiny boulders & flora tufts on ledge corners
      props.forEach((pr) => {
        if (pr.type === "rock") {
          ctx.fillStyle = "#526675";
          ctx.beginPath();
          ctx.ellipse(pr.x, pr.y - pr.size * 0.45, pr.size * 0.9, pr.size * 0.55, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = "rgba(255,255,255,0.14)";
          ctx.beginPath();
          ctx.ellipse(pr.x - pr.size * 0.2, pr.y - pr.size * 0.65, pr.size * 0.4, pr.size * 0.22, 0, 0, Math.PI * 2);
          ctx.fill();
        } else {
          // Tiny alien grass/crystal tuft
          ctx.strokeStyle = theme.rim;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(pr.x, pr.y);
          ctx.quadraticCurveTo(pr.x - 5, pr.y - pr.size, pr.x - 8, pr.y - pr.size * 1.1);
          ctx.moveTo(pr.x, pr.y);
          ctx.quadraticCurveTo(pr.x + 4, pr.y - pr.size * 1.2, pr.x + 7, pr.y - pr.size * 1.0);
          ctx.stroke();
        }
      });
    });
  }

  function drawFloorProps(theme) {
    if (!game.village) return;
    game.village.floorProps.forEach((pr) => {
      if (pr.type === "boulder") {
        ctx.fillStyle = "#3f5160";
        ctx.beginPath();
        ctx.ellipse(pr.x, pr.y - pr.size * 0.4, pr.size * 1.25, pr.size * 0.72, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.12)";
        ctx.beginPath();
        ctx.ellipse(pr.x - pr.size * 0.3, pr.y - pr.size * 0.7, pr.size * 0.55, pr.size * 0.25, 0, 0, Math.PI * 2);
        ctx.fill();
      } else if (pr.type === "mushroom") {
        // Glowing village mushroom
        ctx.fillStyle = "#d9d0b8";
        ctx.fillRect(pr.x - 2, pr.y - pr.size, 4, pr.size);
        ctx.fillStyle = theme.rim;
        ctx.beginPath();
        ctx.arc(pr.x, pr.y - pr.size, pr.size * 0.85, Math.PI, 0);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,220,0.4)";
        ctx.beginPath();
        ctx.arc(pr.x - 2, pr.y - pr.size - 2, 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Little crystal cluster
        ctx.fillStyle = theme.rim;
        ctx.globalAlpha = 0.75;
        ctx.beginPath();
        ctx.moveTo(pr.x - 5, pr.y);
        ctx.lineTo(pr.x - 2, pr.y - pr.size * 1.4);
        ctx.lineTo(pr.x + 2, pr.y);
        ctx.closePath();
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(pr.x, pr.y);
        ctx.lineTo(pr.x + 5, pr.y - pr.size);
        ctx.lineTo(pr.x + 8, pr.y);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    });
  }

  function drawAlienHomes() {
    if (!game.village) return;
    game.village.houses.forEach((h) => {
      const { x, y, w, h: hh, palette, style, doorX, doorOpen, lampX, padY } = h;

      // Tiny cozy warm streetlamp beside pad
      ctx.strokeStyle = "#364b5c";
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(lampX, padY);
      ctx.lineTo(lampX, padY - 26);
      ctx.stroke();
      ctx.fillStyle = "rgba(255, 224, 130, 0.25)";
      ctx.beginPath();
      ctx.arc(lampX, padY - 27, 9, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "#ffec99";
      ctx.beginPath();
      ctx.arc(lampX, padY - 27, 3.2, 0, Math.PI * 2);
      ctx.fill();

      // Tiny chimney smoke puff
      const puffT = (game.animTime * 0.55 + h.smokePhase) % 1;
      ctx.fillStyle = `rgba(220, 232, 240, ${(1 - puffT) * 0.3})`;
      ctx.beginPath();
      ctx.arc(h.chimneyX + Math.sin(puffT * 4) * 3, y - 4 - puffT * 18, 2.5 + puffT * 3.5, 0, Math.PI * 2);
      ctx.fill();

      // Little chimney
      ctx.fillStyle = "#485966";
      ctx.fillRect(h.chimneyX - 2.5, y - 6, 5, 9);

      if (style === "dome") {
        // Domed stone-and-glass alien cottage
        ctx.fillStyle = palette.wall;
        ctx.beginPath();
        ctx.roundRect(x, y + 6, w, hh - 6, [14, 14, 2, 2]);
        ctx.fill();
        ctx.fillStyle = palette.roof;
        ctx.beginPath();
        ctx.arc(x + w / 2, y + 12, w * 0.54, Math.PI, 0);
        ctx.closePath();
        ctx.fill();
      } else if (style === "mushroom") {
        // Cozy mushroom-cap village hut
        ctx.fillStyle = palette.wall;
        ctx.beginPath();
        ctx.roundRect(x + 4, y + 10, w - 8, hh - 10, [6, 6, 2, 2]);
        ctx.fill();
        ctx.fillStyle = palette.roof;
        ctx.beginPath();
        ctx.ellipse(x + w / 2, y + 11, w * 0.68, 12, 0, Math.PI, 0);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = "rgba(255,255,255,0.45)";
        ctx.beginPath();
        ctx.arc(x + w * 0.35, y + 5, 2.5, 0, Math.PI * 2);
        ctx.arc(x + w * 0.65, y + 7, 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        // Rounded turret home with little antenna
        ctx.fillStyle = palette.wall;
        ctx.beginPath();
        ctx.roundRect(x + 2, y + 4, w - 4, hh - 4, [10, 10, 2, 2]);
        ctx.fill();
        ctx.fillStyle = palette.roof;
        ctx.beginPath();
        ctx.moveTo(x - 2, y + 8);
        ctx.lineTo(x + w / 2, y - 5);
        ctx.lineTo(x + w + 2, y + 8);
        ctx.closePath();
        ctx.fill();
      }

      // Cozy glowing side porthole window
      ctx.fillStyle = "#ffe89e";
      ctx.beginPath();
      ctx.arc(x + (h.side === "right" ? w - 8 : 8), y + hh * 0.56, 3.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#364654";
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // Sliding doorway (lights up warm yellow when alien walks in/out!)
      const dw = 11;
      const dh = 15;
      const dy = padY - dh;
      ctx.fillStyle = doorOpen > 0.08 ? "#ffd97d" : "#223442";
      ctx.beginPath();
      ctx.roundRect(doorX - dw / 2, dy, dw, dh, [5, 5, 0, 0]);
      ctx.fill();

      // Warm doorway light spill onto the pad when open
      if (doorOpen > 0.08) {
        ctx.fillStyle = `rgba(255, 224, 128, ${0.22 * doorOpen})`;
        ctx.beginPath();
        ctx.moveTo(doorX - dw / 2, padY);
        ctx.lineTo(doorX + dw / 2, padY);
        ctx.lineTo(doorX + dw + 6, padY + 3);
        ctx.lineTo(doorX - dw - 6, padY + 3);
        ctx.closePath();
        ctx.fill();
      }

      // Sliding door leaf
      const slide = doorOpen * (dw * 0.85);
      ctx.fillStyle = "#3b5263";
      ctx.fillRect(doorX - dw / 2, dy + 2, Math.max(0, dw - slide), dh - 2);
    });
  }

  function drawDestinationColumns() {
    game.players.forEach((pl) => {
      if (pl.exited || !pl.passenger) return;
      const dest = game.level.pads.find((p) => p.id === pl.passenger.destPad);
      if (!dest) return;
      const pulse = 0.5 + 0.5 * Math.sin(game.animTime * 6);
      const cx = dest.x + dest.w / 2;
      const beamH = 132;

      // Tall translucent light bar rising from the drop-off pad
      const grad = ctx.createLinearGradient(0, dest.y - beamH, 0, dest.y);
      grad.addColorStop(0, "rgba(255, 232, 130, 0)");
      grad.addColorStop(0.55, `rgba(255, 228, 120, ${0.12 + pulse * 0.12})`);
      grad.addColorStop(1, `rgba(255, 224, 102, ${0.3 + pulse * 0.24})`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.roundRect(dest.x - 4, dest.y - beamH, dest.w + 8, beamH, [10, 10, 0, 0]);
      ctx.fill();

      // Bright inner core of the bar
      const core = ctx.createLinearGradient(0, dest.y - beamH * 0.8, 0, dest.y);
      core.addColorStop(0, "rgba(255, 245, 180, 0)");
      core.addColorStop(1, `rgba(255, 246, 190, ${0.22 + pulse * 0.28})`);
      ctx.fillStyle = core;
      ctx.fillRect(cx - 5, dest.y - beamH * 0.8, 10, beamH * 0.8);

      // Bouncing double-chevron pointer above the pad
      const bob = Math.sin(game.animTime * 7) * 6;
      for (let i = 0; i < 2; i += 1) {
        const arrowY = dest.y - 62 + bob + i * 13;
        const alpha = (0.95 - i * 0.35) * (0.65 + pulse * 0.35);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.strokeStyle = "rgba(8, 16, 24, 0.55)";
        ctx.lineWidth = 7;
        ctx.beginPath();
        ctx.moveTo(cx - 14, arrowY - 9);
        ctx.lineTo(cx, arrowY + 6);
        ctx.lineTo(cx + 14, arrowY - 9);
        ctx.stroke();
        ctx.strokeStyle = `rgba(255, 242, 160, ${alpha})`;
        ctx.lineWidth = 3.8;
        ctx.beginPath();
        ctx.moveTo(cx - 14, arrowY - 9);
        ctx.lineTo(cx, arrowY + 6);
        ctx.lineTo(cx + 14, arrowY - 9);
        ctx.stroke();
      }
    });
  }

  function drawPads() {
    game.level.pads.forEach((pad) => {
      const isTargeted = game.players.some((p) => p.passenger && p.passenger.destPad === pad.id);
      const color = pad.fuel && pad.repair ? "#6ee7ff" : pad.fuel ? "#48d6a8" : pad.repair ? "#6ec4ff" : "#f5b841";
      const glow = isTargeted ? "#fff08a" : color;

      ctx.fillStyle = "#101e2b";
      ctx.fillRect(pad.x + 10, pad.y + 4, 6, 8);
      ctx.fillRect(pad.x + pad.w - 16, pad.y + 4, 6, 8);

      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.roundRect(pad.x, pad.y, pad.w, pad.h, 4);
      ctx.fill();

      ctx.fillStyle = "rgba(8, 20, 30, 0.55)";
      for (let x = pad.x + 12; x < pad.x + pad.w - 14; x += 22) {
        ctx.fillRect(x, pad.y + 3, 10, 6);
      }

      const blink = 0.6 + 0.4 * Math.sin(game.animTime * 5 + pad.x);
      ctx.fillStyle = isTargeted ? `rgba(255, 245, 140, ${blink})` : color;
      ctx.beginPath();
      ctx.arc(pad.x + 6, pad.y, 3.8, 0, Math.PI * 2);
      ctx.arc(pad.x + pad.w - 6, pad.y, 3.8, 0, Math.PI * 2);
      ctx.fill();

      // Targeted drop-off pad: pulsing landing halo (no letter labels — the beacon bar + ship pointer do the talking)
      if (isTargeted) {
        const haloPad = 0.55 + 0.45 * Math.sin(game.animTime * 6);
        ctx.save();
        ctx.strokeStyle = `rgba(255, 240, 138, ${0.55 + haloPad * 0.4})`;
        ctx.lineWidth = 2.4;
        ctx.shadowColor = "rgba(255, 232, 130, 0.8)";
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.roundRect(pad.x - 3.5, pad.y - 3.5, pad.w + 7, pad.h + 7, 7);
        ctx.stroke();
        ctx.restore();
      }

      // Fuel station dispenser icon (droplet symbol, no letters)
      if (pad.fuel) {
        const px = pad.x + 2;
        ctx.fillStyle = "#2b4252";
        ctx.beginPath();
        ctx.roundRect(px, pad.y - 21, 13, 21, [3, 3, 0, 0]);
        ctx.fill();
        ctx.fillStyle = "#0c2a24";
        ctx.fillRect(px + 1.5, pad.y - 19.5, 10, 12);
        ctx.fillStyle = "#48d6a8";
        ctx.beginPath();
        ctx.moveTo(px + 6.5, pad.y - 18);
        ctx.quadraticCurveTo(px + 10.5, pad.y - 12.5, px + 6.5, pad.y - 9.5);
        ctx.quadraticCurveTo(px + 2.5, pad.y - 12.5, px + 6.5, pad.y - 18);
        ctx.fill();
        ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
        ctx.beginPath();
        ctx.arc(px + 5.2, pad.y - 13.6, 1.1, 0, Math.PI * 2);
        ctx.fill();
      }

      // Repair beacon cross
      if (pad.repair) {
        const rx = pad.x + pad.w - 15;
        ctx.fillStyle = "#2b4252";
        ctx.beginPath();
        ctx.roundRect(rx, pad.y - 21, 13, 21, [3, 3, 0, 0]);
        ctx.fill();
        ctx.fillStyle = "#6ec4ff";
        ctx.fillRect(rx + 5.5, pad.y - 18, 2, 12);
        ctx.fillRect(rx + 2.5, pad.y - 13.5, 8, 2);
      }
    });
  }

  function drawLasers() {
    const lasers = game.level.lasers || [];
    if (lasers.length === 0) return;
    const t = game.animTime;
    lasers.forEach((lz) => {
      const { on, off, period } = laserCycle(lz);
      const local = (((game.elapsed + (lz.phase || 0)) % period) + period) % period;
      const active = local < on;
      const warn = !active && local > period - 0.38;
      const vertical = lz.h > lz.w;
      const cx = lz.x + lz.w / 2;
      const cy = lz.y + lz.h / 2;
      const x1 = vertical ? cx : lz.x;
      const y1 = vertical ? lz.y : cy;
      const x2 = vertical ? cx : lz.x + lz.w;
      const y2 = vertical ? lz.y + lz.h : cy;

      // Emitter pylons at both ends
      [0, 1].forEach((end) => {
        const px = end === 0 ? x1 : x2;
        const py = end === 0 ? y1 : y2;
        ctx.save();
        ctx.fillStyle = "#22323f";
        ctx.strokeStyle = "rgba(8, 16, 24, 0.8)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        if (vertical) ctx.roundRect(px - 7, py - 8, 14, 12, 3);
        else ctx.roundRect(px - 8, py - 7, 12, 14, 3);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = active ? "#ff6b86" : warn ? `rgba(255, 130, 150, ${0.4 + 0.4 * Math.sin(t * 28)})` : "rgba(255, 107, 134, 0.32)";
        ctx.beginPath();
        ctx.arc(px, py, 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      });

      if (active) {
        const flicker = 0.86 + 0.14 * Math.sin(t * 42 + lz.x * 0.1);
        ctx.save();
        ctx.lineCap = "round";
        // Soft outer glow
        ctx.strokeStyle = `rgba(255, 80, 118, ${0.28 * flicker})`;
        ctx.lineWidth = 15;
        ctx.shadowColor = "rgba(255, 80, 118, 0.9)";
        ctx.shadowBlur = 16;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        // Main beam
        ctx.strokeStyle = `rgba(255, 108, 142, ${0.95 * flicker})`;
        ctx.lineWidth = 5.5;
        ctx.shadowBlur = 10;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        // White-hot core
        ctx.strokeStyle = `rgba(255, 242, 248, ${0.9 * flicker})`;
        ctx.lineWidth = 1.8;
        ctx.shadowBlur = 0;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
      } else {
        // Idle guide line (dashed) so players can read where the barrier will fire.
        ctx.save();
        ctx.strokeStyle = warn
          ? `rgba(255, 130, 150, ${0.3 + 0.3 * Math.sin(t * 28)})`
          : "rgba(255, 130, 150, 0.16)";
        ctx.lineWidth = warn ? 2 : 1.3;
        ctx.setLineDash(warn ? [4, 5] : [3, 9]);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
      }
    });
  }

  function drawPortal() {
    const portal = game.portal;
    if (!portal || !portal.placed) return;
    const r = portal.radius;
    const open = portal.openT; // 0 = sealed, 1 = fully open
    const t = game.animTime;

    ctx.save();
    ctx.translate(portal.x, portal.y);

    // Slow orbiting outer ring framing the open gate
    ctx.save();
    ctx.rotate(t * 0.4);
    ctx.strokeStyle = `rgba(160, 146, 255, ${0.22 + open * 0.35})`;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 8]);
    ctx.beginPath();
    ctx.arc(0, 0, r + 7, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    if (open < 0.02) {
      // Sealed gate: dim ring + dark core, clearly dormant until all aliens are home.
      const sealed = ctx.createRadialGradient(0, 0, 2, 0, 0, r * 0.92);
      sealed.addColorStop(0, "rgba(14, 18, 42, 0.82)");
      sealed.addColorStop(0.7, "rgba(22, 26, 62, 0.78)");
      sealed.addColorStop(1, "rgba(46, 42, 104, 0.6)");
      ctx.fillStyle = sealed;
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.9, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = "rgba(142, 132, 222, 0.5)";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.9, 0, Math.PI * 2);
      ctx.stroke();

      // Dormant slit in the middle
      ctx.strokeStyle = "rgba(170, 160, 255, 0.4)";
      ctx.lineWidth = 2.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(-11, 0);
      ctx.lineTo(11, 0);
      ctx.stroke();
      ctx.restore();
      return;
    }

    const ease = open * open * (3 - 2 * open);

    // Expanding ignition shockwave while the portal is waking up
    if (open < 1) {
      const shock = 1 - open;
      ctx.strokeStyle = `rgba(170, 235, 255, ${shock * 0.75})`;
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(0, 0, r * (1 + shock * 1.4), 0, Math.PI * 2);
      ctx.stroke();
    }

    // Luminous outer halo
    const halo = ctx.createRadialGradient(0, 0, r * 0.35, 0, 0, r * 1.7);
    halo.addColorStop(0, `rgba(150, 105, 255, ${0.5 * ease})`);
    halo.addColorStop(0.55, `rgba(112, 214, 255, ${0.2 * ease})`);
    halo.addColorStop(1, "rgba(112, 214, 255, 0)");
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(0, 0, r * 1.7, 0, Math.PI * 2);
    ctx.fill();

    // Deep vortex disc
    const core = ctx.createRadialGradient(0, 0, 1, 0, 0, r);
    core.addColorStop(0, `rgba(5, 4, 22, ${0.96 * ease})`);
    core.addColorStop(0.42, `rgba(46, 22, 110, ${0.93 * ease})`);
    core.addColorStop(0.78, `rgba(90, 84, 240, ${0.9 * ease})`);
    core.addColorStop(1, `rgba(142, 236, 255, ${0.95 * ease})`);
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();

    // Rotating spiral arms clipped inside the gate
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.96, 0, Math.PI * 2);
    ctx.clip();
    const arms = 5;
    for (let i = 0; i < arms; i += 1) {
      const dir = i % 2 === 0 ? 1 : -1;
      const base = t * 1.9 * dir + (i / arms) * Math.PI * 2;
      ctx.strokeStyle = i % 2 === 0
        ? `rgba(175, 242, 255, ${0.62 * ease})`
        : `rgba(220, 165, 255, ${0.55 * ease})`;
      ctx.lineWidth = 3.2;
      ctx.lineCap = "round";
      ctx.beginPath();
      for (let s = 0; s <= 22; s += 1) {
        const k = s / 22;
        const rad = r * (0.1 + 0.85 * k);
        const a = base + dir * k * 2.7;
        const px = Math.cos(a) * rad;
        const py = Math.sin(a) * rad;
        if (s === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
    }
    ctx.restore();

    // Bright gradient rim
    const rimGrad = ctx.createLinearGradient(-r, -r, r, r);
    rimGrad.addColorStop(0, `rgba(142, 246, 255, ${0.95 * ease})`);
    rimGrad.addColorStop(0.5, `rgba(172, 132, 255, ${0.92 * ease})`);
    rimGrad.addColorStop(1, `rgba(255, 142, 222, ${0.95 * ease})`);
    ctx.strokeStyle = rimGrad;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(0, 0, r * (0.98 + 0.02 * Math.sin(t * 5)), 0, Math.PI * 2);
    ctx.stroke();

    // Fast counter-rotating outer orbit ring
    ctx.save();
    ctx.rotate(-t * 1.1);
    ctx.strokeStyle = `rgba(190, 238, 255, ${0.62 * ease})`;
    ctx.lineWidth = 2.2;
    ctx.setLineDash([5, 9]);
    ctx.beginPath();
    ctx.arc(0, 0, r + 7, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // Orbiting sparks
    for (let i = 0; i < 7; i += 1) {
      const a = t * (1.25 + (i % 3) * 0.35) * (i % 2 ? 1 : -1) + i * 1.9;
      const rad = r * (0.44 + (i % 4) * 0.16);
      ctx.fillStyle = i % 2
        ? `rgba(182, 246, 255, ${0.9 * ease})`
        : `rgba(255, 196, 246, ${0.85 * ease})`;
      ctx.beginPath();
      ctx.arc(Math.cos(a) * rad, Math.sin(a) * rad, 2.1 + (i % 2), 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  function drawMissileRails() {
    ctx.save();
    game.missiles.forEach((m) => {
      ctx.strokeStyle = "rgba(255, 118, 82, 0.28)";
      ctx.lineWidth = 2;
      ctx.setLineDash([7, 7]);
      ctx.beginPath();
      ctx.moveTo(m.x1, m.y1);
      ctx.lineTo(m.x2, m.y2);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = "rgba(255, 118, 82, 0.55)";
      ctx.beginPath();
      ctx.arc(m.x1, m.y1, 4, 0, Math.PI * 2);
      ctx.arc(m.x2, m.y2, 4, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  }

  function drawSpawners() {
    game.spawners.forEach((sp) => {
      ctx.fillStyle = "#15212b";
      ctx.fillRect(sp.x - 16, WORLD.wall - 6, 32, 10);
      if (sp.telegraph > 0) {
        const pulse = 0.4 + 0.6 * Math.sin(game.animTime * 22);
        ctx.fillStyle = `rgba(255, 115, 76, ${sp.telegraph * pulse * 0.85})`;
        ctx.beginPath();
        ctx.moveTo(sp.x, WORLD.wall + 24);
        ctx.lineTo(sp.x - 9, WORLD.wall + 8);
        ctx.lineTo(sp.x + 9, WORLD.wall + 8);
        ctx.closePath();
        ctx.fill();
      }
    });
  }

  function drawCoins() {
    game.coins.forEach((c) => {
      if (!c.active) return;
      const bob = Math.sin(game.animTime * 3.5 + c.phase) * 3.2;
      const spin = 0.72 + 0.28 * Math.abs(Math.cos(game.animTime * 3 + c.phase));

      ctx.save();
      ctx.translate(c.x, c.y + bob);
      ctx.fillStyle = "rgba(255, 224, 102, 0.2)";
      ctx.beginPath();
      ctx.arc(0, 0, 14, 0, Math.PI * 2);
      ctx.fill();

      ctx.scale(spin, 1);
      ctx.fillStyle = "#ffd954";
      ctx.beginPath();
      ctx.arc(0, 0, 9.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#b5740d";
      ctx.lineWidth = 2;
      ctx.stroke();

      ctx.fillStyle = "#fff6c2";
      ctx.fillRect(-1.5, -5, 3, 10);
      ctx.restore();
    });
  }

  function drawPickups() {
    game.pickups.forEach((p) => {
      if (!p.active) return;
      const bob = Math.sin(game.animTime * 3 + p.phase) * 4;
      ctx.save();
      ctx.translate(p.x, p.y + bob);

      if (p.type === "fuel") {
        // Soft aura
        ctx.fillStyle = "rgba(255, 196, 61, 0.2)";
        ctx.beginPath();
        ctx.arc(0, 0, 19, 0, Math.PI * 2);
        ctx.fill();
        // Classic jerrycan body
        ctx.fillStyle = "#e0483d";
        ctx.beginPath();
        ctx.roundRect(-10, -8, 20, 20, 3);
        ctx.fill();
        ctx.strokeStyle = "#6e1a14";
        ctx.lineWidth = 1.6;
        ctx.stroke();
        // Top handle cutout
        ctx.fillStyle = "#0b1a26";
        ctx.fillRect(-5, -6, 7, 3);
        // Angled spout & cap
        ctx.fillStyle = "#ffd452";
        ctx.save();
        ctx.translate(6, -10);
        ctx.rotate(0.45);
        ctx.fillRect(-2.5, -3, 5, 5);
        ctx.restore();
        // Golden fuel droplet emblem
        ctx.fillStyle = "#ffe375";
        ctx.beginPath();
        ctx.moveTo(0, -1);
        ctx.quadraticCurveTo(5, 5, 0, 8.5);
        ctx.quadraticCurveTo(-5, 5, 0, -1);
        ctx.fill();
      } else if (p.type === "repair") {
        ctx.fillStyle = "rgba(93, 224, 178, 0.22)";
        ctx.beginPath();
        ctx.arc(0, 0, 19, 0, Math.PI * 2);
        ctx.fill();
        // Gleaming angled wrench
        ctx.save();
        ctx.rotate(-0.75);
        ctx.fillStyle = "#d9e8f2";
        ctx.beginPath();
        ctx.roundRect(-3, -10, 6, 20, 2);
        ctx.fill();
        ctx.strokeStyle = "#2b4d5e";
        ctx.lineWidth = 1.4;
        ctx.stroke();
        // Open wrench jaw (top)
        ctx.fillStyle = "#d9e8f2";
        ctx.beginPath();
        ctx.arc(0, -10, 6.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = "#0d2633";
        ctx.beginPath();
        ctx.rect(-2.5, -16.5, 5, 6.5);
        ctx.fill();
        // Mint grip stripe
        ctx.fillStyle = "#48d6a8";
        ctx.fillRect(-2.5, 2, 5, 5);
        ctx.restore();
      } else if (p.type === "shield") {
        ctx.fillStyle = "rgba(112, 214, 255, 0.24)";
        ctx.beginPath();
        ctx.arc(0, 0, 19, 0, Math.PI * 2);
        ctx.fill();
        // Faceted energy crest shield
        ctx.fillStyle = "#3ebeff";
        ctx.beginPath();
        ctx.moveTo(0, -13);
        ctx.lineTo(11, -8);
        ctx.lineTo(9, 4);
        ctx.lineTo(0, 13);
        ctx.lineTo(-9, 4);
        ctx.lineTo(-11, -8);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = "#dcf6ff";
        ctx.lineWidth = 2;
        ctx.stroke();
        // Inner sheen facet
        ctx.fillStyle = "rgba(255,255,255,0.45)";
        ctx.beginPath();
        ctx.moveTo(0, -10);
        ctx.lineTo(0, 9.5);
        ctx.lineTo(-7, 2.5);
        ctx.lineTo(-8, -6.5);
        ctx.closePath();
        ctx.fill();
      } else if (p.type === "magnet") {
        ctx.fillStyle = "rgba(240, 158, 255, 0.22)";
        ctx.beginPath();
        ctx.arc(0, 0, 19, 0, Math.PI * 2);
        ctx.fill();
        // Pulsing magnetic wave arcs
        const wave = 0.5 + 0.5 * Math.sin(game.animTime * 8);
        ctx.strokeStyle = `rgba(245, 190, 255, ${0.4 + wave * 0.5})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(0, -9, 10 + wave * 3, Math.PI * 1.15, Math.PI * 1.85);
        ctx.stroke();
        // Classic U-shaped horseshoe magnet
        ctx.strokeStyle = "#e6424a";
        ctx.lineWidth = 5.5;
        ctx.lineCap = "butt";
        ctx.beginPath();
        ctx.arc(0, 2, 7.5, 0, Math.PI, false);
        ctx.moveTo(-7.5, 2);
        ctx.lineTo(-7.5, -7);
        ctx.moveTo(7.5, 2);
        ctx.lineTo(7.5, -7);
        ctx.stroke();
        // Silver metallic tips
        ctx.fillStyle = "#e3edf5";
        ctx.fillRect(-10.2, -10.5, 5.4, 5.2);
        ctx.fillRect(4.8, -10.5, 5.4, 5.2);
      } else if (p.type === "life") {
        ctx.fillStyle = "rgba(255, 107, 123, 0.24)";
        ctx.beginPath();
        ctx.arc(0, 0, 19, 0, Math.PI * 2);
        ctx.fill();
        // Glowing Extra Life heart
        ctx.fillStyle = "#ff5e72";
        ctx.beginPath();
        ctx.moveTo(0, 11);
        ctx.bezierCurveTo(-15, 2, -15, -11, -6.5, -11);
        ctx.bezierCurveTo(-2.5, -11, 0, -7.5, 0, -5);
        ctx.bezierCurveTo(0, -7.5, 2.5, -11, 6.5, -11);
        ctx.bezierCurveTo(15, -11, 15, 2, 0, 11);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = "#ffd6dc";
        ctx.lineWidth = 1.6;
        ctx.stroke();
        // Highlight glint
        ctx.fillStyle = "rgba(255,255,255,0.6)";
        ctx.beginPath();
        ctx.ellipse(-4.5, -5.5, 2.5, 1.5, -0.5, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();
    });
  }

  function drawBarrels() {
    game.barrels.forEach((b) => {
      if (b.spent) return;
      const pulse = b.fuse > 0 ? 0.5 + 0.5 * Math.sin(game.animTime * 36) : 0.35 + 0.25 * Math.sin(game.animTime * 4 + b.id);
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.fillStyle = b.fuse > 0 && pulse > 0.6 ? "#fff2a6" : "#d94f43";
      ctx.beginPath();
      ctx.roundRect(-b.radius + 2, -b.radius, (b.radius - 2) * 2, b.radius * 2, 5);
      ctx.fill();
      ctx.strokeStyle = "#5c1712";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = "#2b0d0b";
      ctx.fillRect(-b.radius + 2, -5, (b.radius - 2) * 2, 10);
      ctx.fillStyle = `rgba(255, 224, 112, ${0.4 + pulse * 0.6})`;
      ctx.beginPath();
      ctx.arc(0, 0, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    });
  }

  function drawAlienSprite(x, y, palette, phase, waving = true, walkT = 1) {
    const hop = walkT < 1 ? Math.abs(Math.sin(walkT * Math.PI * 4)) * 3.5 : Math.abs(Math.sin(game.animTime * 3.8 + phase)) * 2.5;
    ctx.save();
    ctx.translate(x, y - hop);

    // Little walking feet
    const stride = walkT < 1 ? Math.sin(walkT * Math.PI * 6) * 4 : 0;
    ctx.fillStyle = palette.spot;
    ctx.beginPath();
    ctx.arc(-3 + stride, 8.5, 2.3, 0, Math.PI * 2);
    ctx.arc(3 - stride, 8.5, 2.3, 0, Math.PI * 2);
    ctx.fill();

    // Antenna
    ctx.strokeStyle = palette.spot;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, -9);
    ctx.lineTo(Math.sin(game.animTime * 6 + phase) * 3, -16);
    ctx.stroke();
    ctx.fillStyle = "#fff8b5";
    ctx.beginPath();
    ctx.arc(Math.sin(game.animTime * 6 + phase) * 3, -16, 2.2, 0, Math.PI * 2);
    ctx.fill();

    if (waving) {
      const wave = Math.sin(game.animTime * 9 + phase) * 0.55 - 0.5;
      ctx.strokeStyle = palette.body;
      ctx.lineWidth = 2.8;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(6.5, -1);
      ctx.lineTo(12.5, -7 + wave * 6);
      ctx.stroke();
    }

    // Body
    ctx.fillStyle = palette.body;
    ctx.beginPath();
    ctx.ellipse(0, 0, 8, 9.5, 0, 0, Math.PI * 2);
    ctx.fill();

    // Blinking eyes
    const blink = Math.sin(game.animTime * 1.4 + phase) > 0.94;
    ctx.fillStyle = palette.eye;
    if (blink) {
      ctx.fillRect(-4, -3, 2.8, 1.4);
      ctx.fillRect(1.2, -3, 2.8, 1.4);
    } else {
      ctx.beginPath();
      ctx.arc(-2.8, -2.5, 1.9, 0, Math.PI * 2);
      ctx.arc(2.8, -2.5, 1.9, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function drawPassengers() {
    game.passengers.forEach((p) => {
      if (!p.active) return;
      const pad = game.level.pads.find((entry) => entry.id === p.startPad);
      const dest = game.level.pads.find((entry) => entry.id === p.destPad);
      const house = getHouseForPad(p.startPad);
      if (!pad || !dest) return;

      const fromX = house ? house.doorX : pad.x + pad.w * 0.5;
      const toX = house ? house.waitX : pad.x + pad.w * 0.62;
      const x = fromX + (toX - fromX) * Math.min(1, p.walkProgress);
      const y = pad.y - 10;

      // Scale gently as alien steps out of the doorway
      const scale = p.walkProgress < 0.25 ? 0.4 + (p.walkProgress / 0.25) * 0.6 : 1;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(scale, scale);
      drawAlienSprite(0, 0, p.palette, p.phase, p.walkProgress >= 1, p.walkProgress);
      ctx.restore();

      if (p.walkProgress > 0.6) {
        const bx = x;
        const by = pad.y - 40;
        // Little thought bubble with a house icon (coloured like the alien's destination home) — no letters!
        const destHouse = getHouseForPad(p.destPad);
        ctx.fillStyle = "rgba(255, 250, 232, 0.96)";
        ctx.beginPath();
        ctx.roundRect(bx - 14, by - 10, 28, 19, 8);
        ctx.fill();
        ctx.beginPath();
        ctx.moveTo(bx - 4, by + 8.5);
        ctx.lineTo(bx, by + 13.5);
        ctx.lineTo(bx + 4, by + 8.5);
        ctx.fill();

        ctx.fillStyle = destHouse ? destHouse.palette.roof : "#f6b83f";
        ctx.beginPath();
        ctx.moveTo(bx - 8.5, by - 0.5);
        ctx.lineTo(bx, by - 7.5);
        ctx.lineTo(bx + 8.5, by - 0.5);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = "#2b6f8f";
        ctx.fillRect(bx - 5.5, by - 0.5, 11, 6.5);
        ctx.fillStyle = "#ffe89e";
        ctx.fillRect(bx - 1.7, by + 1.2, 3.4, 4.8);
      }
    });
  }

  function drawLeavingPassengers() {
    game.leaving.forEach((p) => {
      const house = getHouseForPad(p.destPad);
      if (!house) return;
      const x = p.startX + (house.doorX - p.startX) * p.walkProgress;
      const y = house.padY - 10;
      const scale = p.walkProgress > 0.78 ? 1 - ((p.walkProgress - 0.78) / 0.22) * 0.7 : 1;
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(scale, scale);
      drawAlienSprite(0, 0, p.palette, p.phase, false, p.walkProgress);
      ctx.restore();
    });
  }

  function drawMissiles() {
    game.missiles.forEach((m) => {
      ctx.save();
      ctx.translate(m.x, m.y);
      const ang = m.vertical ? (m.dir > 0 ? Math.PI / 2 : -Math.PI / 2) : m.dir > 0 ? 0 : Math.PI;
      ctx.rotate(ang);

      const fl = 8 + Math.random() * 7;
      ctx.fillStyle = "#ffd166";
      ctx.beginPath();
      ctx.moveTo(-13, -4);
      ctx.lineTo(-13 - fl, 0);
      ctx.lineTo(-13, 4);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "#ff5c5c";
      ctx.beginPath();
      ctx.moveTo(15, 0);
      ctx.lineTo(4, -7.5);
      ctx.lineTo(-13, -7);
      ctx.lineTo(-13, 7);
      ctx.lineTo(4, 7.5);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "#fff1e0";
      ctx.fillRect(-4, -6.5, 5, 13);
      ctx.fillStyle = "#912222";
      ctx.fillRect(-13, -11, 5, 4);
      ctx.fillRect(-13, 7, 5, 4);
      ctx.restore();
    });
  }

  function drawRocks() {
    game.rocks.forEach((r) => {
      ctx.save();
      ctx.translate(r.x, r.y);
      ctx.rotate(r.rot);
      ctx.fillStyle = "#7a8d9a";
      ctx.beginPath();
      for (let i = 0; i < 7; i += 1) {
        const a = (i / 7) * Math.PI * 2;
        const rad = r.radius * (i % 2 === 0 ? 1.0 : 0.8);
        const px = Math.cos(a) * rad;
        const py = Math.sin(a) * rad;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#41525e";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    });
  }

  function drawDebris() {
    game.debris.forEach((d) => {
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, d.life));
      ctx.translate(d.x, d.y);
      ctx.rotate(d.rot);
      ctx.fillStyle = "#2b3e4f";
      ctx.beginPath();
      ctx.moveTo(0, -7);
      ctx.lineTo(d.side * 9, 6);
      ctx.lineTo(-d.side * 2, 6);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = d.color;
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();
    });
  }

  function drawPlayers() {
    game.players.forEach((pl) => {
      if (pl.lives <= 0 || pl.respawnTimer > 0 || pl.exited) return;
      if (pl.invuln > 0 && Math.floor(game.animTime * 16) % 2 === 0) return;

      const hullPct = pl.hull / pl.maxHull;
      const aliveEngines = (pl.thrusters.left.broken ? 0 : 1) + (pl.thrusters.right.broken ? 0 : 1);

      ctx.save();
      ctx.translate(pl.x, pl.y);

      if (pl.magnetTimer > 0) {
        ctx.strokeStyle = `rgba(240, 158, 255, ${0.3 + 0.25 * Math.sin(game.animTime * 9)})`;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(0, 0, 30 + Math.sin(game.animTime * 8) * 3, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.rotate(pl.angle);

      // Twin side-thruster flames (each working thruster burns on its own)
      if (pl.thrusting && game.screen === "playing") {
        ["left", "right"].forEach((side) => {
          const thr = pl.thrusters[side];
          if (thr.broken) return;
          const thrPct = thr.hp / thr.maxHp;
          const sputter =
            ((thrPct < 0.35 && Math.random() < 0.3) || (hullPct < 0.35 && Math.random() < 0.22)) ? 0.55 : 1;
          // A lone surviving thruster burns hotter and longer
          const soloBoost = aliveEngines === 1 ? 1.28 : 1;
          const flameLen = (15 + Math.random() * 13) * sputter * soloBoost;
          const fx = side === "left" ? -THRUSTER_X : THRUSTER_X;
          const halfW = aliveEngines === 1 ? 4.4 : 3.8;
          const baseY = 16;

          ctx.fillStyle = "#ff8533";
          ctx.beginPath();
          ctx.moveTo(fx - halfW, baseY);
          ctx.lineTo(fx, baseY + flameLen);
          ctx.lineTo(fx + halfW, baseY);
          ctx.closePath();
          ctx.fill();

          ctx.fillStyle = "#fff19e";
          ctx.beginPath();
          ctx.moveTo(fx - halfW * 0.5, baseY);
          ctx.lineTo(fx, baseY + flameLen * 0.62);
          ctx.lineTo(fx + halfW * 0.5, baseY);
          ctx.closePath();
          ctx.fill();
        });
      }

      // Two side-mounted thruster pods (each takes damage and can break off on its own!)
      ["left", "right"].forEach((side) => {
        const dir = side === "left" ? -1 : 1;
        const thr = pl.thrusters[side];
        const thrPct = thr.hp / thr.maxHp;
        const px = dir * THRUSTER_X;
        const flash = thr.hitFlash > 0;

        if (thr.broken) {
          // Charred mounting stub where the thruster used to be
          ctx.fillStyle = "#2b1d1b";
          ctx.beginPath();
          ctx.roundRect(px - 4.4, 5, 8.8, 8, [2, 2, 3, 3]);
          ctx.fill();
          ctx.fillStyle = "#15100f";
          ctx.beginPath();
          ctx.moveTo(px - 4, 12);
          ctx.lineTo(px - 1.6, 16.4);
          ctx.lineTo(px + 1.6, 13.4);
          ctx.lineTo(px + 4.2, 15.4);
          ctx.lineTo(px + 4.2, 12);
          ctx.closePath();
          ctx.fill();
          if ((game.animTime * 1.7 + (side === "left" ? 0 : 0.5)) % 1 < 0.32) {
            ctx.fillStyle = "rgba(255, 170, 80, 0.85)";
            ctx.beginPath();
            ctx.arc(px + dir * 1.4, 13.4, 1.6, 0, Math.PI * 2);
            ctx.fill();
          }
          return;
        }

        // Pod body
        ctx.fillStyle = flash ? "#ffffff" : "#35506a";
        ctx.beginPath();
        ctx.roundRect(px - 4.6, 2.5, 9.2, 12.4, [3.5, 3.5, 2, 2]);
        ctx.fill();
        ctx.strokeStyle = "rgba(8, 18, 28, 0.65)";
        ctx.lineWidth = 1.2;
        ctx.stroke();

        // Pod highlight strip
        ctx.fillStyle = flash ? "#ffffff" : "rgba(180, 220, 245, 0.35)";
        ctx.fillRect(px - 2.8, 4, 1.8, 8);

        // Nozzle
        ctx.fillStyle = flash ? "#ffffff" : "#1d2c3a";
        ctx.beginPath();
        ctx.moveTo(px - 3.6, 14.4);
        ctx.lineTo(px + 3.6, 14.4);
        ctx.lineTo(px + 4.4, 17.6);
        ctx.lineTo(px - 4.4, 17.6);
        ctx.closePath();
        ctx.fill();

        // Colored band matching the ship
        ctx.fillStyle = flash ? "#ffffff" : pl.skin.body;
        ctx.fillRect(px - 4.6, 9.6, 9.2, 2.1);

        // Damage cues: cracks when hurt, blinking warning light when close to breaking
        if (thrPct < 0.6) {
          ctx.strokeStyle = thrPct < 0.3 ? "#ff8b4a" : "rgba(20, 14, 14, 0.82)";
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(px - 2.4, 4.6);
          ctx.lineTo(px + 0.6, 7.2);
          ctx.lineTo(px - 1.2, 9.2);
          ctx.stroke();
        }
        if (thrPct < 0.34) {
          const warn = 0.5 + 0.5 * Math.sin(game.animTime * 16 + dir);
          ctx.fillStyle = `rgba(255, 96, 72, ${0.4 + warn * 0.6})`;
          ctx.beginPath();
          ctx.arc(px + dir * 1.8, 4.3, 1.5, 0, Math.PI * 2);
          ctx.fill();
        }
      });

      // Springy landing skids (compress vertically on bounce!)
      const skidY = 18.5 - pl.squish * 4.5;
      const leftBend = pl.damagedSkid ? 3.2 : 0;
      ctx.strokeStyle = "#b8d2e3";
      ctx.lineWidth = 2.5;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(-15, 12.5);
      ctx.lineTo(-17 - leftBend, skidY);
      ctx.moveTo(-22 - leftBend, skidY + (pl.damagedSkid ? 1.4 : 0));
      ctx.lineTo(-12 - leftBend * 0.5, skidY);
      ctx.moveTo(15, 12.5);
      ctx.lineTo(17, skidY);
      ctx.moveTo(12, skidY);
      ctx.lineTo(22, skidY);
      ctx.stroke();

      // Main upright rocket shuttle hull
      ctx.fillStyle = pl.flash > 0 ? "#ffffff" : pl.skin.body;
      ctx.beginPath();
      ctx.moveTo(0, -21);
      ctx.quadraticCurveTo(11.5, -8, 11.5, 9);
      ctx.lineTo(7, 13);
      ctx.lineTo(-7, 13);
      ctx.lineTo(-11.5, 9);
      ctx.quadraticCurveTo(-11.5, -8, 0, -21);
      ctx.closePath();
      ctx.fill();

      // Racing stripe
      ctx.fillStyle = pl.skin.stripe;
      ctx.fillRect(-10.5, 4, 21, 4);

      // Visible progressive damage: scorch marks & cracks!
      if (hullPct < 0.78) {
        ctx.strokeStyle = "rgba(25, 18, 18, 0.72)";
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(-5, -15);
        ctx.lineTo(-1, -11);
        ctx.lineTo(-4, -8);
        ctx.stroke();

        ctx.fillStyle = "rgba(28, 22, 20, 0.36)";
        ctx.beginPath();
        ctx.ellipse(5, 7, 4.5, 2.8, 0.4, 0, Math.PI * 2);
        ctx.fill();
      }
      if (hullPct < 0.5) {
        ctx.strokeStyle = "rgba(20, 12, 12, 0.85)";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(6, -12);
        ctx.lineTo(3, -5);
        ctx.lineTo(7, 1);
        ctx.stroke();

        ctx.fillStyle = "rgba(22, 16, 16, 0.48)";
        ctx.beginPath();
        ctx.ellipse(-5, 5, 5, 3.6, -0.3, 0, Math.PI * 2);
        ctx.fill();
      }

      // Cockpit canopy
      ctx.fillStyle = "#10283d";
      ctx.beginPath();
      ctx.arc(0, -4, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,0.45)";
      ctx.lineWidth = 1.4;
      ctx.stroke();

      if (pl.passenger) {
        ctx.fillStyle = pl.passenger.palette.body;
        ctx.beginPath();
        ctx.arc(0, -3, 4.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = "rgba(180, 235, 255, 0.35)";
        ctx.beginPath();
        ctx.arc(-2.5, -6.5, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }

      if (pl.shield) {
        ctx.strokeStyle = "rgba(112, 214, 255, 0.85)";
        ctx.fillStyle = "rgba(112, 214, 255, 0.14)";
        ctx.lineWidth = 2.4;
        ctx.beginPath();
        ctx.arc(0, -1, 25, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      ctx.restore();

      if (game.coopJoined) {
        ctx.fillStyle = pl.id === 1 ? "#70d6ff" : "#ff86a8";
        ctx.font = "900 10px Trebuchet MS, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText(pl.name, pl.x, pl.y - 31);
      }
    });
  }

  function drawShipPointer(pl, tx, ty, color, minDist = 108) {
    const dx = tx - pl.x;
    const dy = ty - pl.y;
    if (Math.hypot(dx, dy) < minDist) return;
    const ang = Math.atan2(dy, dx);
    const dist = 42 + Math.sin(game.animTime * 6) * 2.5;
    ctx.save();
    ctx.translate(pl.x + Math.cos(ang) * dist, pl.y + Math.sin(ang) * dist);
    ctx.rotate(ang);

    // Dark backing keeps the pointer readable over bright terrain
    ctx.fillStyle = "rgba(4, 14, 22, 0.72)";
    ctx.beginPath();
    ctx.moveTo(13, 0);
    ctx.lineTo(-7, -9.5);
    ctx.lineTo(-3.5, 0);
    ctx.lineTo(-7, 9.5);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(10.5, 0);
    ctx.lineTo(-5, -6.5);
    ctx.lineTo(-2.2, 0);
    ctx.lineTo(-5, 6.5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function drawDiegeticArrows() {
    if (game.screen !== "playing") return;
    const portal = game.portal;
    game.players.forEach((pl) => {
      if (pl.lives <= 0 || pl.respawnTimer > 0 || pl.exited) return;

      // Once the exit portal is lit, every ship gets a pointer toward it.
      if (portal && portal.open) {
        drawShipPointer(pl, portal.x, portal.y, "#d7c4ff");
        return;
      }

      // Carrying an alien: pointer aims at the drop-off pad (which also rises as a glowing bar).
      if (!pl.passenger) return;
      const dest = game.level.pads.find((p) => p.id === pl.passenger.destPad);
      if (!dest) return;
      drawShipPointer(pl, dest.x + dest.w / 2, dest.y, "#ffe67a");
    });
  }

  // ---------- On-canvas player HUD (compact corner gauges) ----------
  const HUD_CARD_W = 226;
  const HUD_CARD_H = 44;
  const HUD_MARGIN = 12;
  const HUD_TOP = 10;

  function drawHudHeart(x, y, s, filled) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(s, s);
    ctx.beginPath();
    ctx.moveTo(0, 0.92);
    ctx.bezierCurveTo(-1.35, 0.12, -1.35, -1.05, -0.62, -1.05);
    ctx.bezierCurveTo(-0.25, -1.05, 0, -0.75, 0, -0.46);
    ctx.bezierCurveTo(0, -0.75, 0.25, -1.05, 0.62, -1.05);
    ctx.bezierCurveTo(1.35, -1.05, 1.35, 0.12, 0, 0.92);
    ctx.closePath();
    ctx.fillStyle = filled ? "#ff6b7b" : "rgba(255, 255, 255, 0.17)";
    ctx.fill();
    if (filled) {
      ctx.strokeStyle = "rgba(255, 220, 226, 0.75)";
      ctx.lineWidth = 0.18;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawHudFuelIcon(x, y, size) {
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = "#ffd95e";
    ctx.beginPath();
    ctx.moveTo(0, -size * 0.58);
    ctx.bezierCurveTo(size * 0.56, -size * 0.02, size * 0.52, size * 0.54, 0, size * 0.54);
    ctx.bezierCurveTo(-size * 0.52, size * 0.54, -size * 0.56, -size * 0.02, 0, -size * 0.58);
    ctx.fill();
    ctx.fillStyle = "rgba(255, 255, 255, 0.6)";
    ctx.beginPath();
    ctx.arc(-size * 0.17, size * 0.16, size * 0.13, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawHudHullIcon(x, y, size) {
    ctx.save();
    ctx.translate(x, y);
    ctx.fillStyle = "#74efc3";
    ctx.beginPath();
    ctx.moveTo(0, -size * 0.58);
    ctx.lineTo(size * 0.52, -size * 0.3);
    ctx.lineTo(size * 0.44, size * 0.22);
    ctx.lineTo(0, size * 0.58);
    ctx.lineTo(-size * 0.44, size * 0.22);
    ctx.lineTo(-size * 0.52, -size * 0.3);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(6, 26, 32, 0.55)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, -size * 0.3);
    ctx.lineTo(0, size * 0.32);
    ctx.stroke();
    ctx.restore();
  }

  function drawHudBar(x, y, w, h, pct, color, low) {
    ctx.save();
    ctx.fillStyle = "rgba(0, 0, 0, 0.56)";
    ctx.strokeStyle = "rgba(255, 255, 255, 0.2)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, h / 2);
    ctx.fill();
    ctx.stroke();
    const fillW = Math.max(0, Math.min(1, pct)) * (w - 2);
    if (fillW > 0.5) {
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(x + 1, y + 1, w - 2, h - 2, (h - 2) / 2);
      ctx.clip();
      if (low) ctx.globalAlpha = 0.65 + 0.35 * Math.sin(game.animTime * 12);
      ctx.fillStyle = color;
      ctx.fillRect(x + 1, y + 1, fillW, h - 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.28)";
      ctx.fillRect(x + 1, y + 1.5, fillW, Math.max(1.5, (h - 2) * 0.35));
      ctx.restore();
    }
    ctx.restore();
  }

  function drawPlayerHudCard(pl, x, y) {
    const W = HUD_CARD_W;
    const H = HUD_CARD_H;
    const isP1 = pl.id === 1;
    const accent = isP1 ? "#70d6ff" : "#ff86a8";

    ctx.save();
    ctx.fillStyle = "rgba(6, 18, 30, 0.74)";
    ctx.strokeStyle = isP1 ? "rgba(112, 214, 255, 0.45)" : "rgba(255, 134, 168, 0.48)";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(x, y, W, H, 10);
    ctx.fill();
    ctx.stroke();

    // Top row: indicator dot, name, lives (hearts), cargo dot
    const row1 = y + 14;
    ctx.save();
    ctx.shadowColor = accent;
    ctx.shadowBlur = 7;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.arc(x + 14, row1, 3.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    ctx.font = "900 10px 'Trebuchet MS', sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = isP1 ? "#c9efff" : "#ffd3df";
    ctx.fillText(pl.name, x + 22, row1 + 0.5);

    const maxLives = Math.max(3, pl.lives);
    for (let i = 0; i < maxLives; i += 1) {
      drawHudHeart(x + 52 + i * 13, row1, 4.3, i < pl.lives);
    }

    // Cargo indicator: faint empty ring normally, glowing alien-colour dot while carrying
    const cargoX = x + W - 15;
    if (pl.lives > 0 && pl.passenger && !pl.exited) {
      ctx.save();
      ctx.shadowColor = pl.passenger.palette.body;
      ctx.shadowBlur = 9;
      ctx.fillStyle = pl.passenger.palette.body;
      ctx.beginPath();
      ctx.arc(cargoX, row1, 4.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
      ctx.lineWidth = 1.3;
      ctx.beginPath();
      ctx.arc(cargoX, row1, 4.6, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cargoX, row1, 3.6, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Bottom row: fuel droplet + gauge, hull shield + gauge
    const row2 = y + 32;
    const fPct = Math.max(0, Math.min(1, pl.fuel / pl.maxFuel));
    const hPct = Math.max(0, Math.min(1, pl.hull / pl.maxHull));

    drawHudFuelIcon(x + 15, row2, 9.5);
    drawHudBar(x + 25, row2 - 3.5, 76, 7, fPct, fPct < 0.25 ? "#ff5e6c" : "#ffd452", fPct < 0.25);

    drawHudHullIcon(x + 114, row2, 10);
    drawHudBar(x + 124, row2 - 3.5, 87, 7, hPct, hPct < 0.35 ? "#ff5e6c" : "#5de0b2", hPct < 0.35);

    if (pl.exited) {
      ctx.font = "800 9px 'Trebuchet MS', sans-serif";
      ctx.textAlign = "right";
      ctx.fillStyle = "#d7c4ff";
      ctx.fillText("ESCAPED", x + W - 24, row1 + 0.5);
    }

    ctx.restore();
  }

  function drawJoinHudCard(x, y) {
    const W = HUD_CARD_W;
    const H = HUD_CARD_H;
    const pulse = 0.5 + 0.5 * Math.sin(game.animTime * 4.2);

    ctx.save();
    ctx.fillStyle = `rgba(30, 15, 28, ${0.72 + pulse * 0.08})`;
    ctx.strokeStyle = `rgba(255, 134, 168, ${0.5 + pulse * 0.42})`;
    ctx.lineWidth = 1.6;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.roundRect(x, y, W, H, 10);
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = "800 11px 'Trebuchet MS', sans-serif";
    const label = "P2 · Press";
    const tail = "to Join Co-op";
    const lw = ctx.measureText(label).width;
    const tw = ctx.measureText(tail).width;
    ctx.font = "900 8.5px 'Trebuchet MS', sans-serif";
    const keyLabel = "ENTER";
    const keyW = Math.max(24, ctx.measureText(keyLabel).width + 12);
    const dotW = 13;
    const gap = 5;
    const total = dotW + lw + gap + keyW + gap + tw;
    let cx = x + (W - total) / 2;
    const cy = y + H / 2;
    ctx.font = "800 11px 'Trebuchet MS', sans-serif";

    ctx.save();
    ctx.shadowColor = "#ff86a8";
    ctx.shadowBlur = 8;
    ctx.fillStyle = "#ff86a8";
    ctx.beginPath();
    ctx.arc(cx + 4, cy, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    cx += dotW;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#ffd6e2";
    ctx.fillText(label, cx, cy + 0.5);
    cx += lw + gap;

    // Keycap ENTER
    ctx.fillStyle = `rgba(255, 134, 168, ${0.24 + pulse * 0.2})`;
    ctx.strokeStyle = "rgba(255, 176, 200, 0.95)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(cx, cy - 10, keyW, 20, 5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#fff2f6";
    ctx.font = "900 8.5px 'Trebuchet MS', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText(keyLabel, cx + keyW / 2, cy + 0.8);
    cx += keyW + gap;

    ctx.font = "800 11px 'Trebuchet MS', sans-serif";
    ctx.textAlign = "left";
    ctx.fillStyle = "#ffd6e2";
    ctx.fillText(tail, cx, cy + 0.5);
    ctx.restore();
  }

  function drawLevelIntroBanner() {
    if (game.screen !== "playing") return;
    const endless = Boolean(game.level.endless);
    const showFor = endless ? 4.4 : 3.6;
    if (game.elapsed > showFor) return;
    const fadeIn = Math.min(1, game.elapsed / 0.3);
    const fadeOut = Math.min(1, (showFor - game.elapsed) / 0.6);
    const alpha = Math.max(0, Math.min(1, fadeIn * fadeOut));
    if (alpha <= 0.01) return;
    const lvl = game.level;
    const title = endless ? "Endless Skies · Solo" : `Level ${lvl.id} · ${lvl.name}`;
    const sub = endless
      ? "Deliver aliens to higher pads for big score, fuel & repairs"
      : lvl.subtitle || "";

    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = "800 14px 'Trebuchet MS', sans-serif";
    const tw = ctx.measureText(title).width;
    ctx.font = "700 11px 'Trebuchet MS', sans-serif";
    const sw = sub ? ctx.measureText(sub).width : 0;
    const boxW = Math.min(520, Math.max(tw, sw) + 36);
    const boxX = WORLD.width / 2 - boxW / 2;
    const boxY = 64;
    ctx.fillStyle = "rgba(6, 18, 30, 0.78)";
    ctx.strokeStyle = "rgba(132, 204, 240, 0.3)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, sub ? 44 : 30, 12);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#eef7ff";
    ctx.font = "800 14px 'Trebuchet MS', sans-serif";
    ctx.fillText(title, WORLD.width / 2, boxY + (sub ? 16 : 15));
    if (sub) {
      ctx.fillStyle = "#a9c7db";
      ctx.font = "700 11px 'Trebuchet MS', sans-serif";
      ctx.fillText(sub, WORLD.width / 2, boxY + 32);
    }
    ctx.restore();
  }

  function drawTutorialPrompt() {
    if (game.screen !== "playing") return;
    if (save.tutorialDone || game.level.id !== 1 || game.level.endless) return;
    const p1 = game.players[0];
    let text = "";
    if (game.portal && game.portal.open) text = "All aliens delivered — fly into the portal!";
    else if (p1 && p1.passenger) text = "Follow the yellow beam and land on the glowing pad";
    else if (game.runDeliveries > 0) text = "Grab the next alien · Green pads refuel · Blue pads repair";
    else if (game.tutMoved) text = "Land gently on a glowing pad to pick up an alien";
    else text = "Thrust with ↑ or W · Tilt with ← → or A D";
    if (!text) return;

    ctx.save();
    ctx.font = "800 12px 'Trebuchet MS', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const tw = ctx.measureText(text).width;
    const boxW = tw + 34;
    const boxH = 28;
    const boxX = WORLD.width / 2 - boxW / 2;
    const boxY = WORLD.height - 35;
    ctx.fillStyle = "rgba(6, 18, 30, 0.88)";
    ctx.strokeStyle = "rgba(132, 204, 240, 0.36)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, boxH, 14);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#eef7ff";
    ctx.fillText(text, WORLD.width / 2, boxY + boxH / 2 + 0.5);
    ctx.restore();
  }

  function drawHud() {
    const [p1, p2] = game.players;
    if (p1) drawPlayerHudCard(p1, HUD_MARGIN, HUD_TOP);
    const rightX = WORLD.width - HUD_MARGIN - HUD_CARD_W;
    if (game.coopJoined && p2) {
      drawPlayerHudCard(p2, rightX, HUD_TOP);
    } else if (!game.level.endless) {
      drawJoinHudCard(rightX, HUD_TOP);
    }
    drawLevelIntroBanner();
    drawTutorialPrompt();
  }

  function drawParticles() {
    game.particles.forEach((p) => {
      const a = Math.max(0, Math.min(1, p.life / p.maxLife));
      ctx.globalAlpha = a;
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * a + 0.5, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.globalAlpha = 1;
  }

  function drawExplosions() {
    game.explosions.forEach((e) => {
      const t = 1 - e.life / e.maxLife;
      const r = e.radius * (0.35 + t * 0.85);
      ctx.save();
      ctx.globalAlpha = Math.max(0, e.life / e.maxLife);
      ctx.fillStyle = e.color;
      ctx.beginPath();
      ctx.arc(e.x, e.y, r * 0.72, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#fff1b8";
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.arc(e.x, e.y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    });
  }

  function drawPopups() {
    ctx.font = "900 13px Trebuchet MS, sans-serif";
    ctx.textAlign = "center";
    game.popups.forEach((p) => {
      ctx.globalAlpha = Math.max(0, Math.min(1, p.life * 1.4));
      ctx.fillStyle = "rgba(4, 14, 22, 0.75)";
      ctx.fillText(p.text, p.x + 1, p.y + 1);
      ctx.fillStyle = p.color;
      ctx.fillText(p.text, p.x, p.y);
    });
    ctx.globalAlpha = 1;
  }

  showMenu();
  requestAnimationFrame(loop);
})();
