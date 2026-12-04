// Toast Assist (mod by Mano-Craft): keys while a level is being played.
//   Q      back to the last safe spot the toast rested on
//   W      fly straight up while held; let go and the toast hovers there
//   S      fly down while held (lands the hovering toast)
//   Space  a jump at 45° up and to the right, also in the air (as often as you like)
//   A / D  move left / right while held (on the ground in small hops)
//   Ctrl   held together with W / S / A / D: twice as fast
//   E      straight into the goal toaster
//   1      NoClip on / off: flying with W / A / S / D goes through everything
//          (shelves, walls, stoves, saws, forks, ...), and with fly mode on
//          also a toast flying from a flip
//   2      set a checkpoint where the toast is now
//   3      back to the checkpoint
//   4      fly mode on / off: the toast can be flipped in the air too
// The keys are set in ASSIST_KEYS below.
//
// A mod script (src/mod-scripts/, added to the game page by the mod loader):
// it changes no game file, so it works next to every other mod. It reaches
// the running game by wrapping Game.prototype._loop, which the game calls
// every frame, and only sets the toast's own fields, the same ones game.js
// sets for a launch or a respawn.
//
// Off in multiplayer races (the other player plays fair) and while the
// toast is dying or already in the toaster. A run in which one of the keys
// was used sends no time to the online leaderboards.
import { Game } from '../game.js';
import * as settings from '../settings.js';
import * as i18n from '../i18n.js';

const JUMP_SPEED = 1000; // px/s at 45° (707 up, 707 right): about 130 px high (gravity is 1900)
const FLY_SPEED = 450; // px/s up while W is held, down while S is held
const GRAVITY = 1900; // game.js GRAVITY: a hovering toast is held against it
const MOVE_SPEED = 500; // px/s sideways while A / D is held
const FAST_FACTOR = 2; // W / S / A / D with Ctrl held
const HOP_SPEED = 260; // px/s upwards: the small hop that moves a resting toast
const SAFE_REST_TIME = 0.1; // seconds lying still before a spot counts as safe
const NOCLIP_FLOOR = 950; // lowest y NoClip flies to (the game respawns a toast below 1000)
const NOCLIP_CEILING = -300; // highest y NoClip flies to
const ASSIST_KEYS = {
  KeyQ: 'safe', KeyW: 'up', KeyS: 'down', Space: 'jump', KeyE: 'goal', KeyA: 'left', KeyD: 'right',
  Digit1: 'noclip', Numpad1: 'noclip',
  Digit2: 'setCheckpoint', Numpad2: 'setCheckpoint',
  Digit3: 'toCheckpoint', Numpad3: 'toCheckpoint',
  Digit4: 'flyMode', Numpad4: 'flyMode',
};

let game = null;
let safeSpot = null; // { level, x, y, angle, faceUp, faceTrackingAngle, solid, groundY }
let restCandidate = null; // the spot the toast lies on now, and since when
let assistedRun = Symbol('none'); // levelStartTime of a run the keys were used in
const held = { up: false, down: false, left: false, right: false, fast: false }; // W / S / A / D / Ctrl held down right now
let hovering = false; // after W: the toast floats until it lands, jumps or is moved by Q / E
let noclip = false; // key 1: flying goes through everything
let flyMode = false; // key 4: flips in the air
let checkpoint = null; // key 2 / 3: { level, x, y, angle, faceUp, faceTrackingAngle, resting, solid, groundY }
let ghosting = false; // true during a game step in which the toast flies with NoClip
const toastBoxes = new WeakSet(); // the toast's hitboxes in such a step

// ---------------------------------------------------------------- the game

const originalLoop = Game.prototype._loop;
Game.prototype._loop = function assistLoop(now) {
  if (!game) attach(this);
  return originalLoop.call(this, now);
};

const originalUpdate = Game.prototype._update;
Game.prototype._update = function assistUpdate(dt) {
  if (this !== game) return originalUpdate.call(this, dt);
  steer(dt);
  ghosting = noclipFlight();
  try {
    return originalUpdate.call(this, dt);
  } finally {
    ghosting = false;
    trackSafeSpot(dt);
    showStatus();
  }
};

function attach(instance) {
  game = instance;
  // Assisted runs keep their time on this device only: every way game.js
  // sends a time is wrapped. The game's own leaderboard reads a missing
  // answer as "no rank"; PlayFab and the cloud profile get an error, which
  // game.js already handles as "not saved online".
  const skip = () => game && game.levelStartTime === assistedRun;
  const wrap = (target, method, onSkip) => {
    const original = target?.[method];
    if (typeof original !== 'function') return;
    target[method] = function assistSubmit(...args) {
      return skip() ? onSkip() : original.apply(this, args);
    };
  };
  const noAnswer = () => Promise.resolve(null);
  const refused = () => Promise.reject(new Error('Assisted run (Toast Assist): the time stays on this device.'));
  for (const method of ['submit', 'submitCommunity', 'submitEndless']) wrap(game.onlineLeaderboard, method, noAnswer);
  wrap(game.playFabStore, 'submitLevelCompletion', refused);
  wrap(game.cloudStore, 'completeLevel', refused);
  attachNoclip();
  attachFlyMode();
}

// NoClip: during a step in which the toast flies with NoClip, its hitbox
// touches nothing (shelves, walls, plates, forks, drawers, ...), the saws
// miss it and nothing can kill it. Everything else in the level runs as usual,
// the goal toaster included.
function attachNoclip() {
  const override = (method, replacement) => {
    const original = game[method];
    if (typeof original !== 'function') return;
    game[method] = function assistNoclip(...args) {
      return replacement(original.bind(this), args);
    };
  };
  override('_getToastAABB', (original, args) => {
    const box = original(...args);
    if (ghosting && box && typeof box === 'object') toastBoxes.add(box);
    return box;
  });
  override('_rectRectCollision', (original, args) => (ghosting && (toastBoxes.has(args[0]) || toastBoxes.has(args[1])) ? null : original(...args)));
  override('_toastHitsBreadcutter', (original, args) => (ghosting ? false : original(...args)));
  override('_toastHitsSkyCutter', (original, args) => (ghosting ? false : original(...args)));
  override('_startDeathAnimation', (original, args) => (ghosting ? undefined : original(...args)));
}

// Fly mode: the game lets the player aim at any time, but launches only a
// toast that lies on the ground (_canLaunchFlip). With fly mode on, a toast in
// the air can be flipped too.
function attachFlyMode() {
  const canLaunch = game._canLaunchFlip;
  if (typeof canLaunch === 'function') {
    game._canLaunchFlip = function assistCanLaunch(...args) {
      return canLaunch.apply(this, args) || (flyMode && canAssist());
    };
  }
  const releaseFlip = game._releaseFlip;
  if (typeof releaseFlip === 'function') {
    game._releaseFlip = function assistReleaseFlip(...args) {
      const t = this.toast;
      const inAir = Boolean(t && !t.resting && !t.settling && !t.butterSliding);
      const flipsBefore = this.flips;
      const result = releaseFlip.apply(this, args);
      if (this.flips !== flipsBefore) {
        hovering = false; // the flip takes over
        if (inAir) markAssisted();
      }
      return result;
    };
  }
}

// NoClip applies while the toast flies with W / A / S / D (hovering), and
// with fly mode on also while it flies from a flip.
function inAir(t) {
  return Boolean(t && !t.resting && !t.settling && !t.butterSliding);
}

function noclipFlight() {
  return noclip && canAssist() && (hovering || (flyMode && inAir(game.toast)));
}

function toastIsAlive(t) {
  return t && !t.burning && !t.deathType && !t.hidden;
}

function canAssist() {
  return Boolean(game && game.state === 'PLAY' && game.toast && game.level
    && !game.won && !game.launchIntroActive && game.gameMode !== 'RACE'
    && !game.settingsOpen && !game.levelSelectOpen && !game.leaderboardOpen
    && toastIsAlive(game.toast));
}

// Ground the toast may be put back on: not plates (they break), drawers
// (they move), stoves (they heat up), honey or jelly.
function isSafeGround(solid) {
  if (!solid) return true; // plain shelf or floor
  if (solid.isPlate || solid.isHoney || solid.isGello || solid.isButter) return false;
  if (solid.axis || Number.isFinite(solid.travel)) return false; // drawer
  if (solid.type === 1 || solid.type === 2) return false; // stove
  return true;
}

// Remembers where the toast last lay still for a moment on safe ground.
function trackSafeSpot(dt) {
  const t = game.toast;
  if (safeSpot && safeSpot.level !== game.level) safeSpot = null; // another level
  if (!t || game.state !== 'PLAY' || game.won || game.launchIntroActive || !toastIsAlive(t)
    || !t.resting || !t.onGround || t.settling || t.butterSliding || !isSafeGround(t.settleGroundSolid)) {
    restCandidate = null;
    return;
  }
  if (!restCandidate || Math.hypot(t.x - restCandidate.x, t.y - restCandidate.y) > 2) {
    restCandidate = { x: t.x, y: t.y, time: 0 };
    return;
  }
  restCandidate.time += dt;
  if (restCandidate.time >= SAFE_REST_TIME) {
    safeSpot = {
      level: game.level,
      x: t.x,
      y: t.y,
      angle: t.angle,
      faceUp: t.faceUp,
      faceTrackingAngle: t.faceTrackingAngle,
      solid: t.settleGroundSolid || null,
      groundY: t.settleGroundY ?? null,
    };
  }
}

// ---------------------------------------------------------------- the keys

function markAssisted() {
  assistedRun = game.levelStartTime;
}

// The toast leaves the ground (or its current flight) like after a launch.
function freeToast(t) {
  t.resting = false;
  t.onGround = false;
  t.settling = false;
  t.settleGroundY = null;
  t.settleGroundSolid = null;
  t.settleDelay = 0;
  t.butterSliding = false;
  t.honeyIgnore = null;
  t.impactCrumbBurstEmitted = false;
  t.floorToppingSpotEmitted = false;
  t.landingSoundPlayed = false;
}

function backToSafeSpot() {
  if (!safeSpot || safeSpot.level !== game.level) return false;
  hovering = false;
  const t = game.toast;
  game.pull = null;
  t.x = safeSpot.x;
  t.y = safeSpot.y;
  t.vx = 0;
  t.vy = 0;
  t.angVel = 0;
  t.angle = safeSpot.angle;
  t.faceUp = safeSpot.faceUp;
  t.faceTrackingAngle = safeSpot.faceTrackingAngle;
  t.resting = true;
  t.onGround = true;
  t.settling = false;
  t.settleGroundSolid = safeSpot.solid;
  t.settleGroundY = safeSpot.groundY;
  t.settleDelay = 0;
  t.butterSliding = false;
  t.hitWardrobeInAir = false;
  t.honeyIgnore = null;
  t.trail = [];
  game.audioManager?.playSound?.('respawn');
  return true;
}

// Key 2: the toast's spot right now, on the ground or in the air.
function setCheckpoint() {
  const t = game.toast;
  const resting = Boolean(t.resting && t.onGround && !t.settling && !t.butterSliding);
  checkpoint = {
    level: game.level,
    x: t.x,
    y: t.y,
    angle: t.angle,
    faceUp: t.faceUp,
    faceTrackingAngle: t.faceTrackingAngle,
    resting,
    solid: resting ? t.settleGroundSolid || null : null,
    groundY: resting ? t.settleGroundY ?? null : null,
  };
  flash(text('checkpointSet'));
  return true;
}

// Key 3: back to the checkpoint. One set in the air: the toast hovers there.
function toCheckpoint() {
  if (!checkpoint || checkpoint.level !== game.level) {
    flash(text('noCheckpoint'));
    return false;
  }
  const t = game.toast;
  game.pull = null;
  if (checkpoint.resting) {
    hovering = false;
    t.resting = true;
    t.onGround = true;
    t.settling = false;
    t.settleGroundSolid = checkpoint.solid;
    t.settleGroundY = checkpoint.groundY;
    t.settleDelay = 0;
    t.butterSliding = false;
    t.honeyIgnore = null;
  } else {
    freeToast(t);
    hovering = true;
  }
  t.x = checkpoint.x;
  t.y = checkpoint.y;
  t.vx = 0;
  t.vy = 0;
  t.angVel = 0;
  t.angle = checkpoint.angle;
  t.faceUp = checkpoint.faceUp;
  t.faceTrackingAngle = checkpoint.faceTrackingAngle;
  t.hitWardrobeInAir = false;
  t.trail = [];
  game.audioManager?.playSound?.('respawn');
  return true;
}

function toggleNoclip() {
  noclip = !noclip;
  flash(text(noclip ? 'noclipOn' : 'noclipOff'));
  return true;
}

function toggleFlyMode() {
  flyMode = !flyMode;
  flash(text(flyMode ? 'flyOn' : 'flyOff'));
  return true;
}

// ---------------------------------------------------------------- messages

const TEXTS = {
  en: {
    noclipOn: 'NoClip on (1)', noclipOff: 'NoClip off (1)',
    flyOn: 'Fly mode on (4): flip in the air', flyOff: 'Fly mode off (4)',
    checkpointSet: 'Checkpoint set (3 = back to it)', noCheckpoint: 'No checkpoint yet: set one with 2',
    status: { noclip: 'NoClip', fly: 'Fly mode' },
  },
  de: {
    noclipOn: 'NoClip an (1)', noclipOff: 'NoClip aus (1)',
    flyOn: 'Flugmodus an (4): Flippen in der Luft', flyOff: 'Flugmodus aus (4)',
    checkpointSet: 'Checkpoint gesetzt (3 = zurück dorthin)', noCheckpoint: 'Noch kein Checkpoint: mit 2 setzen',
    status: { noclip: 'NoClip', fly: 'Flugmodus' },
  },
};

function text(key) {
  let language = 'en';
  try { language = String(i18n.getLanguage?.() || 'en'); } catch { /* English */ }
  return (TEXTS[language] || TEXTS.en)[key];
}

let flashBox = null;
let flashTimer = 0;
// A short message at the top of the screen.
function flash(message) {
  if (!flashBox) {
    flashBox = document.createElement('div');
    flashBox.style.cssText = `position:fixed; top:14px; left:50%; transform:translateX(-50%); z-index:9999;
      padding:8px 16px; border-radius:12px; background:rgba(51,32,20,0.86); color:#fff8e8; pointer-events:none;
      font:18px 'Lonos',system-ui,sans-serif; transition:opacity .25s; opacity:0;`;
    document.body.appendChild(flashBox);
  }
  flashBox.textContent = message;
  flashBox.style.opacity = '1';
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { flashBox.style.opacity = '0'; }, 1600);
}

let statusBox = null;
let statusText = '';
// Bottom left while playing: which of NoClip / fly mode is on.
function showStatus() {
  const playing = game && game.state === 'PLAY' && game.gameMode !== 'RACE';
  const words = text('status');
  const parts = playing ? [noclip && words.noclip, flyMode && words.fly].filter(Boolean) : [];
  const next = parts.join(' · ');
  if (next === statusText) return;
  statusText = next;
  if (!statusBox) {
    statusBox = document.createElement('div');
    statusBox.style.cssText = `position:fixed; left:12px; bottom:12px; z-index:9999; padding:4px 10px; border-radius:10px;
      background:rgba(51,32,20,0.7); color:#fff8e8; pointer-events:none; font:14px 'Lonos',system-ui,sans-serif;`;
    document.body.appendChild(statusBox);
  }
  statusBox.textContent = next;
  statusBox.style.display = next ? '' : 'none';
}

// At 45° up and to the right; whatever speed the toast had is replaced.
function jump() {
  hovering = false;
  const t = game.toast;
  freeToast(t);
  t.vx = JUMP_SPEED * Math.SQRT1_2;
  t.vy = -JUMP_SPEED * Math.SQRT1_2;
  game.audioManager?.playSound?.('flip', { rate: 1.05 });
  return true;
}

function intoGoal() {
  if (game.gameMode === 'ENDLESS') return false; // no toaster at the end
  hovering = false;
  const goal = game.level.goal;
  const t = game.toast;
  game.pull = null;
  freeToast(t);
  // The goal's suction point (game.js _startWinSuction): the next frame's
  // flight check pulls the toast in and the level is won as usual.
  t.x = goal.x + goal.w / 2;
  t.y = goal.y + goal.h * 0.4;
  t.vx = 0;
  t.vy = 0;
  t.angVel = 0;
  t.trail = [];
  return true;
}

// Every simulation step, before the game's own step. W / S fly up / down at
// FLY_SPEED; after W the toast hovers (no falling) until it lands, jumps
// (Space) or is moved by Q / E. A / D: sideways at MOVE_SPEED; a toast lying
// on the ground gets a small hop first, so the game's flight physics move it
// (and land it again) as usual.
// Ctrl held: W / S / A / D twice as fast.
function speedFactor() {
  return held.fast ? FAST_FACTOR : 1;
}

function steer(dt) {
  if (!canAssist()) {
    if (!game?.toast || !toastIsAlive(game.toast) || game.won) hovering = false;
    return;
  }
  const t = game.toast;
  const grounded = t.resting || t.settling;
  if (hovering && grounded) hovering = false; // landed
  // NoClip + fly mode: a flipped toast flies through everything, so it never
  // lands. At the bottom of the world it stops and hovers (flip it again or
  // fly on with W / A / S / D); at the sides it stops moving sideways.
  if (noclip && flyMode && !hovering && inAir(t)) {
    const width = Number(game.level.width) || Infinity;
    if (t.x < 0 || t.x > width) {
      t.x = Math.min(Math.max(t.x, 0), width);
      t.vx = 0;
    }
    if (t.vy >= 0 && t.y + 2 * t.vy * dt >= NOCLIP_FLOOR) {
      hovering = true;
      t.vx = 0;
      t.angVel = 0;
    }
  }
  const direction = (held.right ? 1 : 0) - (held.left ? 1 : 0);
  let vertical = held.up ? -1 : held.down && (!grounded || noclip) ? 1 : 0;

  if (held.up) hovering = true;
  // NoClip: A / D / S fly too (no hops: gravity would pull the toast through
  // the floor), and the toast stays inside the world.
  if (noclip && (direction || vertical)) {
    if (!hovering) freeToast(t);
    hovering = true;
  }
  if (noclip && hovering) {
    if (vertical > 0 && t.y >= NOCLIP_FLOOR) vertical = 0;
    if (vertical < 0 && t.y <= NOCLIP_CEILING) vertical = 0;
    const width = Number(game.level.width) || Infinity;
    if ((direction < 0 && t.x <= 0) || (direction > 0 && t.x >= width)) {
      t.vx = 0;
      t.vy = vertical * FLY_SPEED * speedFactor() - GRAVITY * dt;
      t.angVel = 0;
      markAssisted();
      return;
    }
  }
  if (hovering || vertical) {
    if (held.up) freeToast(t);
    // The game adds GRAVITY * dt before it moves the toast; starting one
    // step's gravity higher leaves exactly the wanted speed (0 = hover).
    t.vy = vertical * FLY_SPEED * speedFactor() - GRAVITY * dt;
    t.vx = direction * MOVE_SPEED * speedFactor();
    t.angVel = 0;
    markAssisted();
    return;
  }
  if (!held.left && !held.right) return;
  if (!direction) { // A and D both held: stand still in the air
    if (!grounded) t.vx = 0;
    return;
  }
  if (grounded || t.onGround) {
    freeToast(t);
    t.vy = -HOP_SPEED;
  }
  t.vx = direction * MOVE_SPEED * speedFactor();
  markAssisted();
}

// Letting go of A / D in the air ends the sideways movement. W / S need
// nothing: the hovering toast just stops climbing or sinking.
function release(key) {
  held[key] = false;
  if (!canAssist()) return;
  const t = game.toast;
  if (t.resting || t.settling) return;
  if ((key === 'left' || key === 'right') && !held.left && !held.right) t.vx = 0;
}

// A key the player has bound to a game action in the settings stays theirs.
function boundToGame(code) {
  const binding = settings.keyBinding?.(code);
  const actions = settings.BINDING_KEYS || ['aimBinding', 'cancelBinding', 'resetBinding'];
  return actions.some((action) => game.settings?.[action] === binding);
}

window.addEventListener('keydown', (event) => {
  const action = ASSIST_KEYS[event.code];
  held.fast = event.ctrlKey; // Ctrl is allowed (it makes W / S / A / D faster)
  if (!action || event.repeat || !event.isTrusted || event.altKey || event.metaKey) return;
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
  if (!canAssist() || boundToGame(event.code)) return;
  if (action === 'up' || action === 'down' || action === 'left' || action === 'right') {
    held[action] = true;
    event.preventDefault();
    return;
  }
  if (action === 'noclip' || action === 'flyMode' || action === 'setCheckpoint') {
    // Switching or setting alone doesn't count as help; using it does.
    if (action === 'noclip') toggleNoclip();
    else if (action === 'flyMode') toggleFlyMode();
    else setCheckpoint();
    event.preventDefault();
    return;
  }
  const done = action === 'safe' ? backToSafeSpot() : action === 'jump' ? jump()
    : action === 'toCheckpoint' ? toCheckpoint() : intoGoal();
  if (done) {
    markAssisted();
    event.preventDefault();
  }
});

window.addEventListener('keyup', (event) => {
  held.fast = event.ctrlKey && event.code !== 'ControlLeft' && event.code !== 'ControlRight';
  const action = ASSIST_KEYS[event.code];
  if (action === 'up' || action === 'down' || action === 'left' || action === 'right') release(action);
});
// Switching to another window must not leave W / A / D held.
window.addEventListener('blur', () => {
  held.up = false;
  held.down = false;
  held.left = false;
  held.right = false;
  held.fast = false;
});
