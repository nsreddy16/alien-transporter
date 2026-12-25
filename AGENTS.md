# Alien Transporter — project instructions

Quick-start context for any agent session. Read this before changing gameplay,
levels, audio, online play, or deployment.

## What this is

Browser game "Alien Transporter": a cozy cavern space-taxi where you fly a small
shuttle, pick up aliens, and drop them gently on matching village pads.
Vanilla HTML/CSS/JS + canvas (1200x720 world). **No framework, no build step, no
package.json.** Keep it that way unless explicitly asked.

Live site: https://alientransporter.vercel.app
Repo: `nsreddy16/alien-transporter` on `main`.
Vercel project is already linked in `.vercel/` (gitignored).

## Files

- `game.js` — almost all gameplay, physics/collision, levels loading, pickups,
  passengers, portal, endless mode, online co-op host/guest, menus/overlays,
  HUD, rendering, main loop, save data.
- `levels.js` — `WORLD`, `THEMES`, `LEVELS` (14 campaign levels), upgrade data
  (`UPGRADES`), helper functions (`makeBorders`, `padOn`, etc.), laser arrays.
- `audio.js` — `window.SoundEngine`: procedural WebAudio SFX + ambient music.
  Handles mute and tab-close cleanup.
- `index.html` — toolbar/HUD markup (`#hud-goal-label`, `#hud-time-label`,
  `#hud-goal`, `#hud-time`, `#btn-mute`, etc.) and asset `<script>` tags with
  cache-busting `?v=N`.
- `styles.css` — overlays, menus, toolbar, level select.
- `peerjs.min.js` — vendored PeerJS 1.5.5. Do not edit.

Production code must **not** contain `window.__alienDebug`; that debug hook is
injected only by the local test harness.

## Product rules / design decisions

- Auto-leveling assist is the default (`save.autoLevel: true`, save migration
  version 3). Manual toggle must remain.
- Landings should feel bouncy but controlled: reduced bounce ratios, strong
  resting friction, quick settle after touchdown, **no idle sliding on the
  ground**. Over-tilt/overturn while holding tilt on the ground must still work
  in both assisted and manual modes (assisted longer hold → overturn).
- Full ship exterior is hard collision against terrain/objects (7 collision
  circles, not just a center circle).
- Portal appears only after all deliveries are complete, at a random valid
  clear spot; in co-op all living players must enter it to finish. Gate visual
  radius is 46px and a living player is absorbed once their center is within
  `portal.radius` of the gate (~half the shuttle overlapping the hole), not a
  tiny center-only threshold.
- HUD lives on the canvas/header corners; no letter labels on pads (icons/
  beams/pointer instead). Destination beam and ship pointer stay. Header
  HUD/toolbar/badge/footer are hidden outside gameplay via `body.in-run`.
- Controls: solo P1 flies with Arrows **or** WASD; local P2 drops in with
  **Enter** (no longer W) and uses WASD, after which P1 keeps Arrows. Online
  guest forwards WASD/Arrows. Keep footer/menu/level-select/pause copy in sync.
- Run safety: starting from active play (including Endless), `R`, toolbar
  Restart, or Menu opens a confirm dialog before discarding progress. Direct
  Restart from Pause/Complete/Game Over stays immediate. Window `blur` /
  hidden `visibilitychange` clears keys/thrust and auto-pauses local/host play
  during gameplay (never guest). `Esc` closes overlays (levels→menu, shop→
  return target, online→menu, confirm→cancel); disable/prevent global Space
  and Enter hijacking when an interactive control is focused. Shop opened
  from Game Over returns to Game Over using `game.lastSalvage`; from Complete
  returns to Complete.
- Level 1 has on-canvas coach prompts until `save.tutorialDone` (set when L1
  is cleared; migration treats existing `unlocked > 1` saves as done). A short
  level-name/subtitle intro banner fades in at campaign level start.
- Canvas backing store is DPR-scaled (capped at 2) via `syncCanvasResolution`;
  the stage keeps its 5:3 ratio and fits shorter viewport heights, aligned with
  the 1200px top bar.
- Endless Run is **solo-only**: no local P2 drop-in (`addPlayer2`/Enter blocked
  with feedback), no join HUD card or footer P2 hint, and no online co-op
  (starting a run closes any room, guests are refused with `bye` reason
  `endless-solo`; online UI is labeled campaign-only).
- Endless Run: infinitely generated vertical map, random every run, endless
  until death, high score persisted (`save.endlessBest`,
  `save.endlessBestDrops`). Vertical scrolling camera (`game.cameraY` <= 0);
  560px sectors generated upward; `game.level.endless = true`; seamless strata
  backdrop; sectors contain side walls, ledges, pads, coins, occasional lasers.
  Stilts do not form there. Aliens are the core loop: HUD shows SCORE / ALIENS /
  ALT, passenger destinations are chosen on higher pads so ferrying climbs the
  spires, deliveries are the primary score (`140 + maxSector * 25 + capped
  streak bonus`, streak resets on crash) and refuel/repair extra, while sector
  advance only grants +25. Pause help and the intro banner explain the loop.
- Lasers: axis-aligned thin rects `{x, y, w, h, on, off, phase}` cycling
  deterministically from `game.elapsed` (`laserCycle` / `laserIsActive`), so
  online snapshots need no extra laser state. Render active beam + dashed
  warning guide + pylons. Collision uses `shipHitsRect`.
- Campaign: 14 levels with themes (including `lantern`, `frost`, `ember`,
  `starlit`), wall/cave-integrated ledges and flush pads, restrained obstacle
  density, laser barriers on levels 11–14.
- Online co-op: PeerJS public cloud broker + WebRTC data channel. 5-char room
  code from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`; peer id
  `alientransporter-v1-<CODE>`. Online co-op is campaign-only (Endless Run is
  solo). Host is authoritative simulation; guest renders host snapshots. Host
  sends `{t:"level"}`, periodic `{t:"s"}` snapshots, and legacy `{t:"sector"}`
  handling; guest sends `{t:"in", l,r,u}`. Room code is
  shown only after the peer is open. Clear actionable connection errors for bad
  codes, timeouts, and strict/symmetric NAT failures. **No TURN relay is
  bundled**: the old public OpenRelay service is retired/dead; only public
  STUN is configured. Do not re-add dead TURN entries. Keep the 5s disconnected
  grace/ICE failure watcher and signaling-blip resilience so an active direct
  link survives broker hiccups.
- Audio: procedural calming futuristic ambient music + SFX, unlocked on first
  user gesture, respects persisted mute, `Sound On/Off` button label. On
  `pagehide` / `beforeunload` / `freeze`, `SoundEngine.shutdown()` clears the
  music interval, stops thrust, and closes the `AudioContext` so sound stops
  immediately on tab close. `pageshow` restores if sound was wanted.

## Conventions

- Preserve existing vanilla JS/HTML/CSS structure and visual style.
- After changing `game.js`, `levels.js`, `audio.js`, or `styles.css`, bump the
  `?v=N` query strings in `index.html` so browsers fetch fresh assets. Current
  version: `v=7`.
- Run `node --check game.js && node --check levels.js && node --check audio.js`
  after JS edits.
- Keep save changes backward compatible with `saveVersion` migration and
  `persistSave()`. Save object is in `game.js` near the top.
- Collision rect cache (`_collisionRects`) must be invalidated when terrain
  changes (level load, endless sector growth). Village border flags are
  kind-first (`floor/ceiling/leftwall/rightwall`) so endless wall slabs work.
- Keep popups/HUD/theme rendering consistent with existing styles; no external
  assets or network dependencies besides PeerJS broker/STUN.
- Do not commit `.vercel/` or test artifacts/screenshots.

## Local test harness (machine-local, not in git)

Path: `/private/var/folders/ks/dgd81q6j5b7ghm1zc_4483vr0000gn/T/opencode/`
Test copy: `.../alientest/`
Runner: `.../shot.mjs`

Workflow:

1. Ensure local server and headless Chromes are running (check first; reuse if
   alive):
   - `python3 -m http.server 8765` from `.../alientest/` (log often
     `/tmp/alientest_server.log`).
   - Chrome A on CDP port 9333 and Chrome B on 9334:
     ```
     /Applications/Google Chrome.app/Contents/MacOS/Google Chrome \
       --headless=new --disable-gpu --no-first-run --no-default-browser-check \
       --autoplay-policy=no-user-gesture-required \
       --remote-debugging-port=9333 \
       --user-data-dir=.../T/opencode/chrome-profile8 \
       --window-size=1280,900 about:blank
     ```
     (copy for port 9334 / `chrome-profile9` for online tests).
2. `cd ".../alientest" && ./sync.sh` — copies current repo
   `game.js levels.js styles.css index.html audio.js peerjs.min.js` into the
   test dir and injects `window.__alienDebug` into the temp `game.js`.
3. `node ../shot.mjs <out.png> <steps.mjs>` — navigates `localhost:8765`,
   runs the step list, prints `EVAL:` results/exceptions, saves screenshot.
   Use `grep -E "EXCEPTION|EVAL ERROR|EVAL:"` to filter output.

`window.__alienDebug` exposes `game`, `save`, `keys`, `net`, `loadLevel`,
`openPortal`, `pickPortalSpot`, `shipHitsCircle`, `shipWorldCircles`,
`SHIP_COLLIDERS`, `updateSpawners`, `updateRocks`, `updatePlayers`,
`resolveTerrainCollisions`, `detectPadRest`, `stepGameplay`, `hostRoom`,
`joinRoom`, `closeNet`, `setPaused`, `setScreen`, `getHouseForPad`, `getStats`,
`hitsAnyTerrain`, `setSave`, `rewriteSave`, `startEndlessRun`,
`buildEndlessLevel`, `applySnapshot`, `updateEndlessCamera`,
`generateEndlessSector`, `ensureEndlessSectors`, `renderGameOverOverlay`,
`spawnPassenger`, `getCollisionRects`, `laserIsActive`, `shipHitsRect`.

Useful step files in `alientest/`:

- `steps_validate.mjs` — validates all 14 levels (terrain/pads/pickup positions;
  prints `issue levels` — should be empty).
- `steps_phys1.mjs`, `steps_physics_check.mjs` — landing/bounce/idle-slide/
  airborne tilt checks.
- `steps_overturn2.mjs`, `steps_overturn3.mjs` — assisted/manual overturn.
- `steps_fuzz4.mjs` — collision fuzz, must report `"no fail"`.
- `steps_misc.mjs`, `steps_portal2.mjs` — fuel/gravity/co-op/portal placement.
- `steps_endless2.mjs`, `steps_climb_shot.mjs`, `steps_lv11..14.mjs`,
  `steps_menu2.mjs` — endless and campaign levels/screenshots.
- `steps_audio.mjs`, `steps_lifecycle.mjs` — music start/mute/teardown.
- `online_test2.mjs` — two-tab online test (requires both Chromes + local
  server; host/guest join, portal/Next Level, guest guards, host-close notice,
  nonexistent room error). Run `node online_test2.mjs`.
- `online_endless_test.mjs` — two-tab endless online test (mid-run join,
  sector/camera/score sync, game over/new run, host close).

Notes: tests often set `muted: true` via `d.setSave({muted:true})`/`d.setSave`
to avoid audio noise; headless Chrome uses no-user-gesture-required. Screenshots
are saved in `alientest/`. Test scripts may include stale sleeps/timing; inspect
`EVAL:` output and screenshot rather than only exit code. Do not ship any test
file or debug hook into the repo.

## Deploy workflow

1. Verify with syntax checks + relevant tests above.
2. Commit on `main` and push:
   `git add ... && git commit -m "..." && git push origin main`
3. Deploy production (Vercel CLI via npx; not globally installed):
   `npx --yes vercel --prod --yes`
4. Verify live: `curl -s https://alientransporter.vercel.app/index.html | grep v=`
   and spot-check changed files/markers, or run a quick live CDP smoke test
   (navigate to the live URL in a headless Chrome and inspect
   `#act-endless`/`#act-online`/overlay text/console errors).
