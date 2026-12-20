(() => {
  const { WORLD, THEMES, LEVELS, UPGRADES, SKINS, ALIEN_PALETTE } = window.GAME_DATA;
  const SFX = window.SoundEngine;

  const SAVE_KEY = "alien_transporter_save_v2";
  const TAXI_RADIUS = 17;
  const MAX_ACTIVE_ALIENS = 2;
  const THRUSTER_X = 13.5;
  const THRUSTER_Y = 16;
  const THRUSTER_HIT_SHARE = 0.85;

  const canvas = document.getElementById("game");
  const ctx = canvas.getContext("2d");
  const overlay = document.getElementById("overlay");
  const levelBadge = document.getElementById("level-badge");

  // Cached HUD refs (the top strip; player gauges are drawn on the canvas itself)
  const hudRefs = {
    goal: document.getElementById("hud-goal"),
    coins: document.getElementById("hud-coins"),
    time: document.getElementById("hud-time"),
    btnMute: document.getElementById("btn-mute"),
    btnRestart: document.getElementById("btn-restart"),
    btnPause: document.getElementById("btn-pause"),
    btnMenu: document.getElementById("btn-menu"),
  };

  function defaultSave() {
    return {
      bank: 0,
      unlocked: 1,
      stars: {},
      bestTimes: {},
      upgrades: { fuel: 0, thrust: 0, hull: 0, magnet: 0 },
      ownedSkins: ["mint", "cobalt"],
      selectedSkin: "mint",
      autoLevel: false, // off by default: manual flight, you level the ship yourself
      muted: false,
    };
  }

  function loadSave() {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return defaultSave();
      const parsed = JSON.parse(raw);
      const { hardcore: _legacyHardcore, ...rest } = parsed;
      return {
        ...defaultSave(),
        ...rest,
        autoLevel: parsed.autoLevel === true,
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
    elapsed: 0,
    animTime: 0,
    lastTimestamp: 0,
    hitstop: 0,
    shake: 0,
    runCoins: 0,
    runDeliveries: 0,
    runCrashes: 0,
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
      const isBorder = idx < 4;
      const isFloor = idx === 1;
      const isCeiling = idx === 0;
      const isLeftWall = idx === 2;
      const isRightWall = idx === 3;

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
          const x = (WORLD.width * i) / steps;
          pts.push({ x, y: rect.y + (rand() - 0.5) * 5 });
        }
        pts.push({ x: WORLD.width, y: WORLD.height });
        pts.push({ x: 0, y: WORLD.height });
      } else if (isCeiling) {
        // Stalactite-lined ceiling
        pts.push({ x: 0, y: 0 });
        pts.push({ x: WORLD.width, y: 0 });
        const steps = 34;
        for (let i = steps; i >= 0; i -= 1) {
          const x = (WORLD.width * i) / steps;
          const nearSpawner = (level.rockSpawners || []).some((s) => Math.abs(s.x - x) < 28);
          const drop = nearSpawner ? 0 : rand() < 0.28 ? 8 + rand() * 16 : rand() * 6;
          pts.push({ x, y: rect.h + drop });
        }
      } else if (isLeftWall) {
        pts.push({ x: 0, y: 0 });
        pts.push({ x: rect.w, y: 0 });
        const steps = 18;
        for (let i = 1; i < steps; i += 1) {
          const y = (WORLD.height * i) / steps;
          pts.push({ x: rect.w + (rand() - 0.2) * 10, y });
        }
        pts.push({ x: rect.w, y: WORLD.height });
        pts.push({ x: 0, y: WORLD.height });
      } else if (isRightWall) {
        pts.push({ x: WORLD.width, y: 0 });
        pts.push({ x: rect.x, y: 0 });
        const steps = 18;
        for (let i = 1; i < steps; i += 1) {
          const y = (WORLD.height * i) / steps;
          pts.push({ x: rect.x - (rand() - 0.2) * 10, y });
        }
        pts.push({ x: rect.x, y: WORLD.height });
        pts.push({ x: WORLD.width, y: WORLD.height });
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

      return { rect, pts, cracks, props, isBorder, isFloor, isCeiling };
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
    level.terrain.slice(4).forEach((rect) => {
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

  // ---------- Level setup ----------
  function loadLevelScene(index, activePlay = true) {
    game.levelIndex = Math.max(0, Math.min(LEVELS.length - 1, index));
    game.level = LEVELS[game.levelIndex];
    game.coopJoined = false;
    game.elapsed = 0;
    game.hitstop = 0;
    game.shake = 0;
    game.runCoins = 0;
    game.runDeliveries = 0;
    game.runCrashes = 0;
    game.lastResult = null;

    game.village = buildVillageCache(game.level);

    // Exit portal: sealed until every alien is delivered, then the players fly into it to leave.
    const exitPos = game.level.exit || { x: 600, y: 110 };
    game.portal = {
      x: exitPos.x,
      y: exitPos.y,
      radius: 38,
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
    game.pickupSpawnsRemaining = Math.min(3, Math.max(2, (game.level.pickups || []).length));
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

    // Every level starts 1-player; pressing W anytime drops in Player 2 for co-op!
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

    if (activePlay) {
      game.screen = "playing";
      overlay.classList.add("hidden");
      hudRefs.btnPause.textContent = "Pause";
    }

    updateLevelBadge();
    updateHudDom();
  }

  function updateLevelBadge() {
    levelBadge.textContent = `Lv ${game.level.id} · ${game.level.name}${game.coopJoined ? " · Co-op" : ""}`;
  }

  function dropInPlayer2() {
    if (game.coopJoined || game.screen !== "playing") return;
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
    game.players.push(p2);
    SFX.powerup();
    emitParticles(p2.x, p2.y, 18, "#ff86a8", 3.0, 2.8, 0.7);
    addPopup(p2.x, p2.y - 34, "P2 JOINED CO-OP!", "#ff86a8");
    updateLevelBadge();
    updateHudDom();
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
      tipTime: 0,
      tipDamaged: false,
      damagedSkid: false,
      smokeTimer: 0,
    };
  }

  function getHouseForPad(padId) {
    return game.village ? game.village.houses.find((h) => h.padId === padId) : null;
  }

  function spawnPassenger() {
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

  // ---------- Input ----------
  document.addEventListener("keydown", (event) => {
    const key = event.key.toLowerCase();
    if (["arrowup", "arrowdown", "arrowleft", "arrowright", " ", "enter"].includes(key)) {
      event.preventDefault();
    }
    SFX.unlock();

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

    if (key === "w" && !event.repeat && game.screen === "playing" && !game.coopJoined) {
      dropInPlayer2();
    }

    if (key === "r" && !event.repeat && (game.screen === "playing" || game.screen === "paused" || game.screen === "gameover")) {
      SFX.click();
      loadLevelScene(game.levelIndex, true);
      return;
    }

    if (key === "m" && !event.repeat) {
      toggleMute();
      return;
    }

    if ((key === " " || key === "enter") && !event.repeat) {
      if (game.screen === "complete" && game.levelIndex < LEVELS.length - 1) {
        SFX.click();
        loadLevelScene(game.levelIndex + 1, true);
        return;
      }
      if (game.screen === "gameover") {
        SFX.click();
        loadLevelScene(game.levelIndex, true);
        return;
      }
    }

    keys.add(key);
  });

  document.addEventListener("keyup", (event) => {
    keys.delete(event.key.toLowerCase());
  });

  window.addEventListener("blur", () => {
    keys.clear();
    SFX.setThrust(0);
  });

  hudRefs.btnMute.addEventListener("click", () => {
    SFX.unlock();
    toggleMute();
  });
  hudRefs.btnRestart.addEventListener("click", () => {
    SFX.unlock();
    SFX.click();
    if (game.screen === "playing" || game.screen === "paused" || game.screen === "complete" || game.screen === "gameover") {
      loadLevelScene(game.levelIndex, true);
    }
  });
  hudRefs.btnPause.addEventListener("click", () => {
    SFX.unlock();
    if (game.screen === "playing") setPaused(true);
    else if (game.screen === "paused") setPaused(false);
  });
  hudRefs.btnMenu.addEventListener("click", () => {
    SFX.unlock();
    SFX.click();
    showMenu();
  });

  function toggleMute() {
    save.muted = SFX.toggleMute();
    persistSave();
    updateMuteButton();
  }

  function updateMuteButton() {
    hudRefs.btnMute.textContent = save.muted ? "SFX Off" : "SFX On";
    hudRefs.btnMute.classList.toggle("active", save.muted);
  }

  function setPaused(paused) {
    if (paused) {
      game.screen = "paused";
      SFX.setThrust(0);
      renderPauseOverlay();
    } else {
      game.screen = "playing";
      game.lastTimestamp = performance.now();
      overlay.classList.add("hidden");
    }
    hudRefs.btnPause.textContent = paused ? "Resume" : "Pause";
  }

  // ---------- Overlays ----------
  function showMenu() {
    game.screen = "menu";
    SFX.setThrust(0);
    hudRefs.btnPause.textContent = "Pause";
    loadLevelScene(Math.min(save.unlocked - 1, LEVELS.length - 1), false);
    renderMenuOverlay();
  }

  function renderMenuOverlay() {
    const totalStars = Object.values(save.stars).reduce((a, b) => a + b, 0);
    const maxStars = LEVELS.length * 3;
    overlay.innerHTML = `
      <div class="card">
        <p class="eyebrow">Classic Cavern Space-Taxi · Drop-in Co-op</p>
        <h2 class="title-xl">Alien Transporter</h2>
        <p class="subtitle">
          Ferry aliens between cozy underground village homes, manage momentum and fuel, land gently
          on your legs, and mind your two side thrusters — knock one out and you'll have to limp along
          on the other! Press <strong>W</strong> anytime for 2P Co-op!
        </p>

        <div class="stat-strip">
          <div class="stat-box"><small>Bank</small><strong style="color:#f6b83f">${save.bank} Coins</strong></div>
          <div class="stat-box"><small>Stars</small><strong>${totalStars} / ${maxStars} ★</strong></div>
          <div class="stat-box"><small>Unlocked</small><strong>${save.unlocked} / ${LEVELS.length}</strong></div>
        </div>

        <div class="btn-row">
          <button class="btn btn-primary" id="act-play">Play Campaign</button>
          <button class="btn btn-secondary" id="act-levels">Select Level</button>
          <button class="btn btn-ghost" id="act-shop">Hangar Shop</button>
        </div>

        <label class="toggle-chip">
          <input type="checkbox" id="act-auto-level" ${save.autoLevel ? "checked" : ""} />
          <span>Auto-leveling assist (off = manual flight)</span>
        </label>
      </div>
    `;
    overlay.classList.remove("hidden");

    overlay.querySelector("#act-play").addEventListener("click", () => {
      SFX.unlock();
      SFX.click();
      loadLevelScene(Math.min(save.unlocked - 1, LEVELS.length - 1), true);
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
    const tiles = LEVELS.map((lvl, idx) => {
      const unlocked = idx + 1 <= save.unlocked;
      const stars = save.stars[lvl.id] || 0;
      const starHtml = [1, 2, 3].map((n) => `<span class="${n <= stars ? "" : "dim"}">★</span>`).join("");
      const best = save.bestTimes[lvl.id] ? `Best ${formatTime(save.bestTimes[lvl.id])}` : `Par ${formatTime(lvl.parTime)}`;
      return `
        <button class="level-tile" data-idx="${idx}" ${unlocked ? "" : "disabled"}>
          <div class="level-tile-head">
            <span>${lvl.id}. ${lvl.name}</span>
            <span class="stars">${unlocked ? starHtml : "Locked"}</span>
          </div>
          <div class="level-tile-meta">${lvl.subtitle}</div>
          <div class="level-tile-meta">${lvl.goal} Aliens · ${best}</div>
        </button>
      `;
    }).join("");

    overlay.innerHTML = `
      <div class="card">
        <p class="eyebrow">Solo or Drop-in Co-op (Press W)</p>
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
          <button class="btn btn-secondary" id="act-shop-done">${returnTo === "complete" ? "Continue" : "Back to Menu"}</button>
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
      if (returnTo === "complete" && game.lastResult) renderCompleteOverlay(game.lastResult);
      else showMenu();
    });
  }

  function renderPauseOverlay() {
    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">Flight On Hold</p>
        <h2>Paused</h2>
        <p class="subtitle">Take a breather — your shuttle is safely suspended.</p>
        <label class="toggle-chip">
          <input type="checkbox" id="pause-auto-level" ${save.autoLevel ? "checked" : ""} />
          <span>Auto-leveling assist (off = manual flight)</span>
        </label>
        <div class="btn-row">
          <button class="btn btn-primary" id="act-resume">Resume</button>
          <button class="btn btn-ghost" id="act-restart">Restart Level</button>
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
      loadLevelScene(game.levelIndex, true);
    });
    overlay.querySelector("#act-menu").addEventListener("click", () => {
      SFX.click();
      showMenu();
    });
  }

  function renderCompleteOverlay(res) {
    game.screen = "complete";
    SFX.setThrust(0);

    const starHtml = [1, 2, 3].map((n) => `<span class="${n <= res.stars ? "" : "dim"}">★</span>`).join("");
    const hasNext = game.levelIndex < LEVELS.length - 1;

    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">Level ${game.level.id} Complete${res.coop ? " · Co-op Team!" : ""}</p>
        <h2>${game.level.name}</h2>
        <div class="stars big">${starHtml}</div>
        <div class="stat-strip">
          <div class="stat-box"><small>Time</small><strong>${formatTime(res.time)}</strong></div>
          <div class="stat-box"><small>Par (3★)</small><strong>${formatTime(game.level.parTime)}</strong></div>
          <div class="stat-box"><small>Earned</small><strong style="color:#f6b83f">+${res.earnedCoins}c</strong></div>
        </div>
        <p class="subtitle">Bank balance: <strong>${save.bank} coins</strong>${res.isNewBest ? " · New best time!" : ""}</p>
        <div class="btn-row">
          ${hasNext ? `<button class="btn btn-primary" id="act-next">Next Level →</button>` : `<button class="btn btn-primary" id="act-replay">Play Again</button>`}
          <button class="btn btn-secondary" id="act-shop">Hangar Shop</button>
          <button class="btn btn-ghost" id="act-levels">Levels</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");

    const nextBtn = overlay.querySelector("#act-next");
    if (nextBtn) nextBtn.addEventListener("click", () => { SFX.click(); loadLevelScene(game.levelIndex + 1, true); });
    const replayBtn = overlay.querySelector("#act-replay");
    if (replayBtn) replayBtn.addEventListener("click", () => { SFX.click(); loadLevelScene(game.levelIndex, true); });
    overlay.querySelector("#act-shop").addEventListener("click", () => { SFX.click(); renderShopOverlay("complete"); });
    overlay.querySelector("#act-levels").addEventListener("click", () => { SFX.click(); renderLevelSelectOverlay(); });
  }

  function renderGameOverOverlay(bankedCoins) {
    game.screen = "gameover";
    SFX.setThrust(0);
    overlay.innerHTML = `
      <div class="card compact">
        <p class="eyebrow">Hull Lost</p>
        <h2>${game.coopJoined ? "Both Shuttles Down" : "Shuttle Down"}</h2>
        <p class="subtitle">
          You delivered <strong>${game.runDeliveries} / ${game.level.goal}</strong> aliens
          and salvaged <strong style="color:#f6b83f">${bankedCoins} coins</strong> for upgrades.
        </p>
        <div class="btn-row">
          <button class="btn btn-primary" id="act-retry">Retry (R)</button>
          <button class="btn btn-secondary" id="act-shop">Hangar Shop</button>
          <button class="btn btn-ghost" id="act-menu">Menu</button>
        </div>
      </div>
    `;
    overlay.classList.remove("hidden");

    overlay.querySelector("#act-retry").addEventListener("click", () => { SFX.click(); loadLevelScene(game.levelIndex, true); });
    overlay.querySelector("#act-shop").addEventListener("click", () => { SFX.click(); renderShopOverlay("menu"); });
    overlay.querySelector("#act-menu").addEventListener("click", () => { SFX.click(); showMenu(); });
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

    const activeSim = game.screen === "playing";
    const bgSim = game.screen === "menu" || game.screen === "levels" || game.screen === "shop";

    if (activeSim) {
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
          game.rocks.push({
            x: sp.x + (Math.random() - 0.5) * 18,
            y: WORLD.wall + 14,
            vx: (Math.random() - 0.5) * 0.65,
            vy: 0.55,
            radius: 13 + Math.random() * 6,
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
      if (dist < blastRadius + TAXI_RADIUS) {
        const ang = Math.atan2(pl.y - barrel.y, pl.x - barrel.x);
        const push = (1 - dist / (blastRadius + TAXI_RADIUS + 10)) * 2.1 + 0.5;
        pl.vx += Math.cos(ang) * push;
        pl.vy += Math.sin(ang) * push - 0.5;
        damagePlayer(pl, 34, "BLAST!", sideTowardSource(pl, barrel.x, barrel.y));
      }
    });
  }

  function updatePickups(sec) {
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
    const spots = game.level.pickups || [];
    if (spots.length === 0) return;
    const spot = spots[Math.floor(Math.random() * spots.length)];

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

      const left = keys.has(pl.controls.left);
      const right = keys.has(pl.controls.right);
      const wantThrust = keys.has(pl.controls.thrust);

      const thrustLeft = !pl.thrusters.left.broken;
      const thrustRight = !pl.thrusters.right.broken;
      const singleThruster = thrustLeft !== thrustRight;
      const hasThruster = thrustLeft || thrustRight;
      const thrusting = wantThrust && pl.fuel > 0 && hasThruster;
      pl.thrusting = thrusting;

      if (!assisted) {
        // Manual flight (DEFAULT): real rotational inertia — you have to level the ship yourself.
        if (left) pl.angVel -= 0.008 * dt;
        if (right) pl.angVel += 0.008 * dt;
        pl.angVel *= Math.pow(0.9, dt);
        pl.angVel = Math.max(-0.16, Math.min(0.16, pl.angVel));
        pl.angle += pl.angVel * dt;
      } else {
        // Assisted auto-leveling (optional): ship rights itself when you let go of tilt.
        const tiltSpeed = 0.04;
        const maxTilt = 0.5;
        if (left) {
          pl.angle = Math.max(-maxTilt, pl.angle - tiltSpeed * dt);
          pl.vx -= stats.sideForce * 0.24 * dt;
        }
        if (right) {
          pl.angle = Math.min(maxTilt, pl.angle + tiltSpeed * dt);
          pl.vx += stats.sideForce * 0.24 * dt;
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
            pl.angle = Math.max(-0.5, Math.min(0.5, pl.angle + dir * 0.017 * dt));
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

  function resolveTerrainCollisions(pl, wasLanded, dt, sec) {
    const rects = [...game.level.terrain, ...game.level.pads];
    const assisted = save.autoLevel;
    let hitAnyImpact = false;

    for (let iter = 0; iter < 3; iter += 1) {
      let resolved = false;
      for (let i = 0; i < rects.length; i += 1) {
        const rect = rects[i];
        const closestX = Math.max(rect.x, Math.min(pl.x, rect.x + rect.w));
        const closestY = Math.max(rect.y, Math.min(pl.y, rect.y + rect.h));
        const dx = pl.x - closestX;
        const dy = pl.y - closestY;
        const distSq = dx * dx + dy * dy;

        if (distSq >= TAXI_RADIUS * TAXI_RADIUS) continue;
        resolved = true;

        const cx = rect.x + rect.w / 2;
        const cy = rect.y + rect.h / 2;
        const overX = rect.w / 2 + TAXI_RADIUS - Math.abs(pl.x - cx);
        const overY = rect.h / 2 + TAXI_RADIUS - Math.abs(pl.y - cy);

        if (overX < overY) {
          const sign = pl.x < cx ? -1 : 1;
          pl.x += sign * overX;
          const impact = Math.abs(pl.vx);
          pl.vx *= -0.4;
          if (impact > 0.85 && !hitAnyImpact) {
            hitAnyImpact = true;
            emitParticles(closestX, closestY, 6, "#ffe494", 2.2, 2.0, 0.45);
            damagePlayer(pl, Math.round(impact * 12.5), "SCRAPE", sign < 0 ? "left" : "right");
            SFX.bump(impact / 2.5);
          }
        } else {
          const onTop = pl.y < cy;
          pl.y += onTop ? -overY : overY;

          if (onTop) {
            const impactVy = Math.abs(pl.vy);
            const impactVx = Math.abs(pl.vx);
            // Legs/skids point down when the ship is within ~75° of upright -> that's a leg landing.
            const onLegs = Math.cos(pl.angle) > 0.25;
            const softLimit = assisted ? 0.55 : 0.5;
            const hardLimit = assisted ? 1.85 : 1.65;

            if (onLegs) {
              // 1) Graceful touchdown on one or both legs -> clean settle, NEVER any fall damage.
              if (impactVy <= softLimit && impactVx <= (assisted ? 1.9 : 1.6)) {
                if (!wasLanded && impactVy > 0.25) {
                  SFX.land(true);
                  pl.squish = Math.max(pl.squish, Math.min(0.45, impactVy * 0.7));
                  emitParticles(pl.x, rect.y, 4, "rgba(220,238,245,0.65)", 1.0, 2.4, 0.4);
                }
                pl.vy = 0;
                pl.vx *= 0.72;
                pl.angle *= 0.65;
                pl.angVel = 0;
                pl.landed = true;
                if (rect.id) pl.landedPad = rect.id;
              } else if (impactVy <= hardLimit) {
                // 2) Medium drop on the legs -> light springy bounce, NO damage even if tilted a bit.
                if (!hitAnyImpact) {
                  hitAnyImpact = true;
                  const bounceRatio = 0.58 + Math.min(0.14, Math.max(0, impactVy - softLimit) * 0.09);
                  pl.vy = -Math.max(0.5, impactVy * bounceRatio);
                  pl.vx *= 0.86;
                  pl.angle *= 0.86;
                  pl.angVel *= 0.7;
                  pl.squish = Math.min(1, 0.5 + impactVy * 0.24);
                  SFX.bounce(impactVy / hardLimit);
                  emitParticles(pl.x, rect.y, 6, "rgba(225,240,245,0.7)", 1.6, 2.5, 0.48);
                } else {
                  pl.vy = -Math.max(0.4, impactVy * 0.55);
                }
                pl.landed = false;
                pl.landedPad = null;
              } else {
                // 3) Very high-force slam from a big drop -> big bounce + damage to that side's thruster.
                if (!hitAnyImpact) {
                  hitAnyImpact = true;
                  pl.vy = -Math.max(0.75, impactVy * 0.5);
                  pl.vx *= 0.78;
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
                  pl.vy = -Math.max(0.6, impactVy * 0.45);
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
                pl.vy = -Math.max(0.65, impactVy * 0.45);
                pl.vx *= 0.75;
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
                const sideBounce = 0.5 + Math.min(0.14, Math.max(0, impactVy) * 0.08);
                pl.vy = -Math.max(0.42, impactVy * sideBounce);
                pl.vx *= 0.86;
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
          } else {
            const impact = Math.abs(pl.vy);
            pl.vy = Math.max(0.3, impact * 0.4);
            if (impact > 0.9 && !hitAnyImpact) {
              hitAnyImpact = true;
              emitParticles(closestX, closestY, 6, "#ffe494", 2.0, 2.0, 0.45);
              damagePlayer(pl, Math.round(impact * 12), "BUMP", sideFromTilt(pl));
              SFX.bump(impact / 2.5);
            }
          }
        }
      }
      if (!resolved) break;
    }

    const minX = WORLD.wall + TAXI_RADIUS;
    const maxX = WORLD.width - WORLD.wall - TAXI_RADIUS;
    const minY = WORLD.wall + TAXI_RADIUS;
    const maxY = WORLD.height - 42 - TAXI_RADIUS;
    pl.x = Math.max(minX, Math.min(maxX, pl.x));
    pl.y = Math.max(minY, Math.min(maxY, pl.y));
  }

  function detectPadRest(pl, sec) {
    let pad = pl.landedPad ? game.level.pads.find((p) => p.id === pl.landedPad) : null;
    if (!pad && !pl.thrusting && Math.abs(pl.vy) < 0.35 && Math.abs(pl.angle) < 0.55) {
      pad = game.level.pads.find(
        (p) =>
          pl.x >= p.x + 4 &&
          pl.x <= p.x + p.w - 4 &&
          Math.abs(pl.y + TAXI_RADIUS - p.y) < 4.5,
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

      const coinReward = 5;
      pl.coins += coinReward;
      pl.score += 100;
      game.runCoins += coinReward;

      pl.fuel = Math.min(pl.maxFuel, pl.fuel + pl.maxFuel * 0.14);
      pl.hull = Math.min(pl.maxHull, pl.hull + 10);
      repairThrusters(pl, 8);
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

      game.passengers = game.passengers.filter((p) => p.id !== delivered.id);
      SFX.dropoff();
      emitParticles(pl.x, pl.y - 6, 16, delivered.palette.body, 2.6, 3.0, 0.8);
      addPopup(pl.x, pl.y - 34, `DELIVERED! +${coinReward}c`, "#5de0b2");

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

  function handleHazardCollisions(pl) {
    game.missiles.forEach((m) => {
      if (Math.hypot(pl.x - m.x, pl.y - m.y) < TAXI_RADIUS + m.radius) {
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
      if (Math.hypot(pl.x - r.x, pl.y - r.y) < TAXI_RADIUS + r.radius) {
        r.dead = true;
        emitParticles(r.x, r.y, 12, "#97a9b6", 2.8, 2.8, 0.65);
        damagePlayer(pl, 22, "ROCK!", sideTowardSource(pl, r.x, r.y));
      }
    });

    game.barrels.forEach((b) => {
      if (b.spent) return;
      if (Math.hypot(pl.x - b.x, pl.y - b.y) < TAXI_RADIUS + b.radius + 2) {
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
    const minDist = TAXI_RADIUS * 2;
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
    pl.x = pl.spawnX;
    pl.y = pl.spawnY;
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
    pl.tipTime = 0;
    pl.tipDamaged = false;
    pl.damagedSkid = false;
    pl.squish = 0;
    addPopup(pl.x, pl.y - 30, `${pl.lives} ${pl.lives === 1 ? "LIFE" : "LIVES"} LEFT`, "#70d6ff");
  }

  function updatePassengers() {
    // Once the exit portal is open, stop sending out new fares — get to the portal!
    if (game.portal && game.portal.open) return;
    const activeCount = game.passengers.filter((p) => p.active).length;
    if (activeCount < MAX_ACTIVE_ALIENS) {
      spawnPassenger();
    }
  }

  // ---------- Exit portal ----------
  function openPortal() {
    const portal = game.portal;
    if (!portal || portal.open) return;
    portal.open = true;
    SFX.portalOpen();
    emitParticles(portal.x, portal.y, 26, "#b79bff", 3.2, 3.0, 0.9);
    emitParticles(portal.x, portal.y, 16, "#8ff0ff", 2.4, 2.6, 0.8);
    addPopup(portal.x, portal.y + portal.radius + 6, "PORTAL OPEN!", "#d7c4ff");
    game.shake = Math.max(game.shake, 3);
  }

  function updatePortal(dt, sec) {
    const portal = game.portal;
    if (!portal) return;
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
    for (const pl of game.players) {
      if (pl.lives <= 0 || pl.exited || pl.respawnTimer > 0) continue;
      const dist = Math.hypot(pl.x - portal.x, pl.y - portal.y);
      if (dist <= portal.radius * 0.68) {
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
    hudRefs.goal.textContent = `${game.runDeliveries}/${game.level.goal}`;
    hudRefs.time.textContent = formatTime(game.elapsed);
    hudRefs.coins.textContent = `${game.runCoins}`;
  }

  // ---------- Rendering ----------
  function render() {
    const theme = THEMES[game.level.theme] || THEMES.outpost;

    ctx.save();
    if (game.shake > 0.2) {
      ctx.translate((Math.random() - 0.5) * game.shake, (Math.random() - 0.5) * game.shake);
    }

    drawBackdrop(theme);
    drawVillageStrings();
    drawVillageStilts();
    drawMissileRails();
    drawSpawners();
    drawTerrain(theme);
    drawFloorProps(theme);
    drawDestinationColumns();
    drawAlienHomes(theme);
    drawPads();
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

    // Compact corner gauges are drawn on the game screen itself (not affected by screen shake)
    if (game.screen === "playing" || game.screen === "paused") drawHud();
  }

  function drawBackdrop(theme) {
    const grad = ctx.createLinearGradient(0, 0, 0, WORLD.height);
    grad.addColorStop(0, theme.skyTop);
    grad.addColorStop(0.55, theme.skyMid);
    grad.addColorStop(1, theme.skyBot);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, WORLD.width, WORLD.height);

    // Atmospheric cavern skylights
    const shaft1 = ctx.createRadialGradient(420, 60, 20, 420, 240, 460);
    shaft1.addColorStop(0, theme.glow);
    shaft1.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = shaft1;
    ctx.fillRect(0, 0, WORLD.width, WORLD.height);

    const shaft2 = ctx.createRadialGradient(840, 80, 20, 840, 290, 480);
    shaft2.addColorStop(0, theme.glow);
    shaft2.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = shaft2;
    ctx.fillRect(0, 0, WORLD.width, WORLD.height);

    // Far rocky cavern wall ridge
    ctx.fillStyle = theme.ridgeFar;
    ctx.beginPath();
    ctx.moveTo(0, WORLD.height);
    for (let x = 0; x <= WORLD.width; x += 48) {
      const y = 395 + Math.sin(x * 0.008 + game.level.id) * 65 + Math.cos(x * 0.021) * 28;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(WORLD.width, WORLD.height);
    ctx.closePath();
    ctx.fill();

    // Distant cliffside village burrow windows glowing in the cavern walls!
    if (game.village) {
      game.village.burrows.forEach((b) => {
        const flicker = 0.78 + 0.22 * Math.sin(game.animTime * 2.2 + b.phase);
        // Subtle glow halo
        ctx.fillStyle = `rgba(255, 208, 118, ${0.14 * b.glow * flicker})`;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.w * 1.4, 0, Math.PI * 2);
        ctx.fill();

        // Cozy arched window
        ctx.fillStyle = `rgba(255, 221, 138, ${0.72 * b.glow * flicker})`;
        ctx.beginPath();
        ctx.roundRect(b.x - b.w / 2, b.y - b.h / 2, b.w, b.h, [b.w / 2, b.w / 2, 2, 2]);
        ctx.fill();
      });
    }

    // Near rocky ridge silhouette
    ctx.fillStyle = theme.ridgeNear;
    ctx.beginPath();
    ctx.moveTo(0, WORLD.height);
    for (let x = 0; x <= WORLD.width; x += 42) {
      const y = 520 + Math.sin(x * 0.011 + 2.4 + game.level.id) * 44 + Math.cos(x * 0.03) * 18;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(WORLD.width, WORLD.height);
    ctx.closePath();
    ctx.fill();

    // Ambient floating dust motes / fireflies
    ctx.fillStyle = theme.mote;
    game.motes.forEach((m) => {
      const a = 0.25 + 0.22 * Math.sin(game.animTime * 1.5 + m.phase);
      ctx.globalAlpha = a;
      ctx.beginPath();
      ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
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
      const { rect, pts, cracks, props, isBorder, isCeiling } = shape;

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

      // Cozy moss/mineral cap along top walkable surface
      if (!isCeiling) {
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

  function drawPortal() {
    const portal = game.portal;
    if (!portal) return;
    const r = portal.radius;
    const open = portal.openT; // 0 = sealed, 1 = fully open
    const t = game.animTime;

    ctx.save();
    ctx.translate(portal.x, portal.y);

    // Slow orbiting outer ring (always visible so players know where the exit gate is)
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
    const keyW = 20;
    const dotW = 13;
    const gap = 5;
    const total = dotW + lw + gap + keyW + gap + tw;
    let cx = x + (W - total) / 2;
    const cy = y + H / 2;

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

    // Keycap W
    ctx.fillStyle = `rgba(255, 134, 168, ${0.24 + pulse * 0.2})`;
    ctx.strokeStyle = "rgba(255, 176, 200, 0.95)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(cx, cy - 10, keyW, 20, 5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#fff2f6";
    ctx.font = "900 12px 'Trebuchet MS', sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("W", cx + keyW / 2, cy + 0.8);
    cx += keyW + gap;

    ctx.font = "800 11px 'Trebuchet MS', sans-serif";
    ctx.textAlign = "left";
    ctx.fillStyle = "#ffd6e2";
    ctx.fillText(tail, cx, cy + 0.5);
    ctx.restore();
  }

  function drawHud() {
    const [p1, p2] = game.players;
    if (p1) drawPlayerHudCard(p1, HUD_MARGIN, HUD_TOP);
    const rightX = WORLD.width - HUD_MARGIN - HUD_CARD_W;
    if (game.coopJoined && p2) {
      drawPlayerHudCard(p2, rightX, HUD_TOP);
    } else {
      drawJoinHudCard(rightX, HUD_TOP);
    }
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
