/* Safe Cracker — pure game engine (no DOM, no network) */

export const WHEEL_COUNT = 5;   // default board size
export const MIN_WHEELS = 1;
export const MAX_WHEELS = 10;
export const SLOT_COUNT = 2;    // legacy default; wheels now store their own notch count
export const DEFAULT_NOTCHES = 2;
export const MAX_NOTCHES = 5;
export const STEP_COUNT = 12;
export const MAX_PORTS = 5;
export const BOARD_VERSION = 3;
export const DESIGN_WIDTH = 640;
export const DESIGN_TOP = 214;
export const DIAL_POSITIONS = 100;
export const DIAL_MIN_STEPS = 3;
export const DIAL_MAX_STEPS = 5;
export const DIAL_MIN_CLICKS = 1;
export const DIAL_MAX_CLICKS = 99;
export const DEFAULT_DIAL_STEPS = [15, 10, 20];

export const COLORS = {
  yellow: { name: 'Yellow', hex: '#f2c21b', dark: '#a87b00', ink: '#3b2a00' },
  green:  { name: 'Green',  hex: '#2f9e5f', dark: '#176a38', ink: '#062d16' },
  red:    { name: 'Red',    hex: '#d63b3b', dark: '#8d1e1e', ink: '#3a0707' },
  orange: { name: 'Orange', hex: '#ef8b2c', dark: '#a9540b', ink: '#3b1a00' }
};

export const PLAYER_DEFS = {
  p1: { name: 'Player 1', colors: ['yellow', 'green'] },
  p2: { name: 'Player 2', colors: ['red', 'orange'] }
};

export const other = (id) => (id === 'p1' ? 'p2' : 'p1');
export const mod = (n, m) => ((n % m) + m) % m;

/*
 * Board model
 * -----------
 * Each wheel has a radius, a notch count (1–5), an optional board position,
 * and up to five entries and exits. Angles are in 30° steps, with 0 at the
 * top and increasing clockwise.
 *
 * Entry sources:  { type: 'chute' } or { type: 'exit', wheel, exit } or { type: 'none' }
 * Exit targets:   { type: 'entry', wheel, entry } or { type: 'tray' }
 *
 * The default is the non-crossing zigzag shown in suggested-routes.jpg:
 *   top chute -> W1 -> W2 -> W3 -> W4 -> W5 -> tray
 * Wheel 1 has a single entry point (the two colour chutes merge into it) and
 * a single exit. Every other wheel also has one entry and one exit.
 *
 * Each notch can pick up at most one disc per turn, and each exit can release
 * at most one disc per turn. You may spin a wheel as far as you like, but a
 * notch that has already taken a disc or an exit that has already delivered
 * one stays empty until the next turn.
 */
export const DEFAULT_BOARD = {
  wheels: [
    {
      radius: 62,
      notches: 2,
      entries: [{ angle: 0, source: { type: 'chute' } }],
      exits: [{ angle: 5, target: { type: 'entry', wheel: 1, entry: 0 } }]
    },
    {
      radius: 66,
      notches: 2,
      entries: [{ angle: 11, source: { type: 'exit', wheel: 0, exit: 0 } }],
      exits: [{ angle: 7, target: { type: 'entry', wheel: 2, entry: 0 } }]
    },
    {
      radius: 64,
      notches: 2,
      entries: [{ angle: 1, source: { type: 'exit', wheel: 1, exit: 0 } }],
      exits: [{ angle: 5, target: { type: 'entry', wheel: 3, entry: 0 } }]
    },
    {
      radius: 70,
      notches: 2,
      entries: [{ angle: 11, source: { type: 'exit', wheel: 2, exit: 0 } }],
      exits: [{ angle: 7, target: { type: 'entry', wheel: 4, entry: 0 } }]
    },
    {
      radius: 72,
      notches: 2,
      entries: [{ angle: 1, source: { type: 'exit', wheel: 3, exit: 0 } }],
      exits: [{ angle: 5, target: { type: 'tray' } }]
    }
  ],
  dial: { steps: DEFAULT_DIAL_STEPS.slice() }
};

const X_OFFSETS = [0, 92, -70, 54, -74];

/* Base notch positions for each possible notch count. */
const NOTCH_BASES = {
  1: [0],
  2: [0, 6],
  3: [0, 4, 8],
  4: [0, 3, 6, 9],
  5: [0, 2, 5, 7, 10]
};

/**
 * Small wheels cannot physically fit five wide keyhole notches, so the
 * maximum grows with the rim. The designer will clamp to this value.
 */
export function maxNotchesForRadius(radius) {
  const r = Number.isFinite(radius) ? radius : 62;
  if (r >= 76) return 5;
  if (r >= 64) return 4;
  if (r >= 52) return 3;
  return 2;
}

export function notchBaseAngles(count) {
  return (NOTCH_BASES[count] || NOTCH_BASES[2]).slice();
}

function clampInt(value, min, max, fallback) {
  const n = Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function validIndex(value, length) {
  const n = Number.isFinite(value) ? Math.round(value) : -1;
  return n >= 0 && n < length ? n : -1;
}

function normalizeAngle(value) {
  return mod(clampInt(value, 0, STEP_COUNT - 1, 0), STEP_COUNT);
}

function normalizeSource(source, wheels) {
  if (source && source.type === 'chute') return { type: 'chute' };
  if (source && source.type === 'exit') {
    const wi = validIndex(source.wheel, wheels.length);
    const xi = validIndex(source.exit, MAX_PORTS);
    const targetWheel = wheels[wi];
    if (targetWheel && targetWheel.exits[xi]) {
      return { type: 'exit', wheel: wi, exit: xi };
    }
  }
  return { type: 'none' };
}

function normalizeTarget(target, wheels) {
  if (target && target.type === 'entry') {
    const wi = validIndex(target.wheel, wheels.length);
    const ei = validIndex(target.entry, MAX_PORTS);
    const targetWheel = wheels[wi];
    if (targetWheel && targetWheel.entries[ei]) {
      return { type: 'entry', wheel: wi, entry: ei };
    }
  }
  return { type: 'tray' };
}

export function cloneBoard(board) {
  return JSON.parse(JSON.stringify(board));
}

/**
 * Keep a Dial combination safe and usable. Directions are implicit: every
 * combination starts clockwise and alternates.
 */
export function normalizeDial(raw) {
  const source = raw && Array.isArray(raw.steps) ? raw.steps : DEFAULT_DIAL_STEPS;
  const steps = source
    .slice(0, DIAL_MAX_STEPS)
    .map((value) => clampInt(value, DIAL_MIN_CLICKS, DIAL_MAX_CLICKS, DIAL_MIN_CLICKS));
  while (steps.length < DIAL_MIN_STEPS) {
    steps.push(DEFAULT_DIAL_STEPS[steps.length % DEFAULT_DIAL_STEPS.length]);
  }
  return { steps };
}

/**
 * Returns a safe, fully-populated board of 1–10 wheels. Invalid references
 * are repaired rather than throwing, so a hand-edited or old saved design
 * cannot brick the game.
 */
export function normalizeBoard(raw) {
  const sourceWheels = raw && Array.isArray(raw.wheels) && raw.wheels.length
    ? raw.wheels
    : DEFAULT_BOARD.wheels;
  const count = clampInt(sourceWheels.length, MIN_WHEELS, MAX_WHEELS, WHEEL_COUNT);
  const wheels = [];
  let autoY = DESIGN_TOP;

  for (let i = 0; i < count; i++) {
    const rw = sourceWheels[i] || {};
    const fallback = DEFAULT_BOARD.wheels[i % DEFAULT_BOARD.wheels.length];
    const radius = clampInt(rw.radius, 44, 92, fallback.radius);
    const notchMax = maxNotchesForRadius(radius);
    const notches = clampInt(rw.notches, 1, notchMax, Math.min(DEFAULT_NOTCHES, notchMax));

    let rawEntries = Array.isArray(rw.entries) ? rw.entries.slice(0, MAX_PORTS) : [];
    if (!rawEntries.length) rawEntries = [{ angle: 0, source: { type: 'none' } }];
    const entries = rawEntries.map((e) => ({
      angle: normalizeAngle(e && e.angle),
      source: (e && e.source) || { type: 'none' }
    }));

    let rawExits = Array.isArray(rw.exits) ? rw.exits.slice(0, MAX_PORTS) : [];
    if (!rawExits.length) rawExits = [{ angle: 6, target: { type: 'tray' } }];
    const exits = rawExits.map((x) => ({
      angle: normalizeAngle(x && x.angle),
      target: (x && x.target) || { type: 'tray' }
    }));

    if (i > 0) {
      const prev = wheels[i - 1];
      autoY += Math.max(108, (prev.radius + radius) * 0.72 + 34);
    }

    const defaultX = DESIGN_WIDTH / 2 + X_OFFSETS[i % X_OFFSETS.length];
    const x = Number.isFinite(rw.x) ? clampInt(rw.x, 40, DESIGN_WIDTH - 40, defaultX) : defaultX;
    const y = Number.isFinite(rw.y) ? clampInt(rw.y, 80, 2000, autoY) : Math.round(autoY);

    wheels.push({ radius, notches, x, y, entries, exits });
  }

  /* Repair port references now that every wheel exists. */
  wheels.forEach((wheel) => {
    wheel.entries.forEach((entry) => {
      entry.source = normalizeSource(entry.source, wheels);
    });
    wheel.exits.forEach((exit) => {
      exit.target = normalizeTarget(exit.target, wheels);
    });
  });

  return { version: BOARD_VERSION, wheels, dial: normalizeDial(raw && raw.dial) };
}

function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeQueues(board) {
  return board.wheels.map((wheel) => wheel.entries.map(() => []));
}

function seedChutes(board, player, queues) {
  const chutes = [];
  board.wheels.forEach((wheel, wi) => {
    wheel.entries.forEach((entry, ei) => {
      if (entry.source.type === 'chute') chutes.push({ wi, ei });
    });
  });
  if (!chutes.length) return;

  if (chutes.length === 1) {
    const { wi, ei } = chutes[0];
    /* One merged chute: interleave the colours so both sides flow evenly. */
    for (let n = 1; n <= 5; n++) {
      for (const color of player.colors) queues[wi][ei].push({ color, num: n });
    }
    return;
  }

  /* Separate chutes: give each colour its own ordered run. */
  player.colors.forEach((color, ci) => {
    if (ci >= chutes.length) return;
    const { wi, ei } = chutes[ci];
    for (let n = 1; n <= 5; n++) queues[wi][ei].push({ color, num: n });
  });
}

function blankPicked(board) {
  return board.wheels.map((wheel) => Array(wheel.notches).fill(false));
}

function blankExits(board) {
  return board.wheels.map((wheel) => Array(wheel.exits.length).fill(false));
}

function resetPicked(state) {
  for (const pid of ['p1', 'p2']) {
    state.players[pid].picked = blankPicked(state.board);
    state.players[pid].exited = blankExits(state.board);
  }
}

function makePlayer(id, rng, board) {
  const def = PLAYER_DEFS[id];
  const sideShift = id === 'p1' ? 0 : 1;
  const offsets = board.wheels.map((wheel) => {
    const shift = Math.floor(rng() * STEP_COUNT);
    return notchBaseAngles(wheel.notches).map(
      (v) => mod(v + shift + sideShift, STEP_COUNT)
    );
  });

  const queues = makeQueues(board);
  const player = {
    id,
    name: def.name,
    colors: def.colors.slice(),
    offsets,
    queues,
    riding: board.wheels.map((wheel) => Array(wheel.notches).fill(null)),
    picked: blankPicked(board),
    exited: blankExits(board),
    tray: { [def.colors[0]]: [], [def.colors[1]]: [] },
    next: { [def.colors[0]]: 1, [def.colors[1]]: 1 },
    status: 'playing'
  };
  seedChutes(board, player, queues);
  return player;
}

export function createGame(opts = {}) {
  const board = normalizeBoard(opts.board);
  const seed = (opts.seed ?? ((Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0)) >>> 0;
  const rng = mulberry32(seed);
  const players = { p1: makePlayer('p1', rng, board), p2: makePlayer('p2', rng, board) };

  return {
    version: BOARD_VERSION,
    seed,
    board,
    phase: 'playing',
    turn: opts.first === 'p2' ? 'p2' : 'p1',
    lastWheel: -1,
    turnWheel: -1,
    turnClicks: 0,
    wheelAngle: board.wheels.map(() => 0),
    actionCount: 0,
    players,
    winner: null,
    endDetail: null
  };
}

export function slotAngle(state, playerId, wheel, slot) {
  const p = state.players[playerId];
  return mod(state.wheelAngle[wheel] + p.offsets[wheel][slot], STEP_COUNT);
}

export function canRotate(state, seat, wheel) {
  if (state.phase !== 'playing') return { ok: false, reason: 'The game is over.' };
  if (state.turn !== seat) return { ok: false, reason: 'It is not your turn.' };
  if (!Number.isInteger(wheel) || wheel < 0 || wheel >= state.board.wheels.length) {
    return { ok: false, reason: 'Choose a valid wheel.' };
  }
  if (state.turnWheel !== -1 && state.turnWheel !== wheel) {
    return { ok: false, reason: `You must keep turning wheel ${state.turnWheel + 1} this turn.` };
  }
  if (state.lastWheel === wheel) {
    return { ok: false, reason: `Wheel ${wheel + 1} was turned on the last turn.` };
  }
  return { ok: true };
}

export function canEndTurn(state, seat) {
  if (state.phase !== 'playing') return { ok: false, reason: 'The game is over.' };
  if (state.turn !== seat) return { ok: false, reason: 'It is not your turn.' };
  if (state.turnClicks < 1) return { ok: false, reason: 'Turn a wheel at least once first.' };
  return { ok: true };
}

function tryPickupEntry(state, pid, wheel, entryIndex, events, immediate = false) {
  const p = state.players[pid];
  const queue = p.queues[wheel][entryIndex];
  if (!queue || queue.length === 0) return false;
  const target = state.board.wheels[wheel].entries[entryIndex].angle;

  for (let s = 0; s < p.riding[wheel].length; s++) {
    if (p.riding[wheel][s]) continue;
    /* One disc per notch per turn, however far the wheel is spun. */
    if (p.picked[wheel][s]) continue;
    if (slotAngle(state, pid, wheel, s) !== target) continue;

    const disc = queue.shift();
    p.riding[wheel][s] = disc;
    p.picked[wheel][s] = true;
    events.push({
      type: 'pickup', pid, wheel, slot: s, entry: entryIndex,
      color: disc.color, num: disc.num, immediate
    });
    return true;
  }
  return false;
}

function trayDisc(state, pid, disc, events) {
  const p = state.players[pid];
  const { color, num } = disc;
  const expected = p.next[color];
  p.tray[color].push(num);
  events.push({ type: 'tray', pid, color, num, wrong: num !== expected });

  if (num !== expected) {
    p.status = 'lost';
    state.phase = 'over';
    state.winner = other(pid);
    state.endDetail = { type: 'outOfOrder', pid, color, num, expected };
    events.push({ type: 'lose', pid, color, num, expected });
    return;
  }

  p.next[color] = num + 1;
  if (p.next[p.colors[0]] > 5 && p.next[p.colors[1]] > 5) {
    p.status = 'won';
    state.phase = 'over';
    state.winner = pid;
    state.endDetail = { type: 'completed', pid };
    events.push({ type: 'win', pid });
  }
}

function releaseDisc(state, pid, wheel, slot, exitIndex, events) {
  const p = state.players[pid];
  const disc = p.riding[wheel][slot];
  if (!disc) return;

  /* One disc per exit per turn, however far the wheel is spun. */
  if (!p.exited) p.exited = blankExits(state.board);
  if (p.exited[wheel][exitIndex]) return;
  p.exited[wheel][exitIndex] = true;
  p.riding[wheel][slot] = null;

  const exit = state.board.wheels[wheel].exits[exitIndex];
  const target = exit.target;

  if (target.type === 'tray') {
    trayDisc(state, pid, disc, events);
    return;
  }

  if (target.type === 'entry') {
    p.queues[target.wheel][target.entry].push({ color: disc.color, num: disc.num });
    events.push({
      type: 'release', pid, wheel, slot, exit: exitIndex,
      toWheel: target.wheel, toEntry: target.entry,
      color: disc.color, num: disc.num
    });
    /* A disc can immediately settle into the next wheel if a free notch is waiting. */
    tryPickupEntry(state, pid, target.wheel, target.entry, events, true);
    return;
  }

  /* 'none' targets should not survive normalisation, but never lose a disc. */
  p.queues[wheel][0].push({ color: disc.color, num: disc.num });
}

function processWheel(state, pid, wheel, events) {
  const p = state.players[pid];
  const wheelCfg = state.board.wheels[wheel];

  for (let s = 0; s < p.riding[wheel].length; s++) {
    const disc = p.riding[wheel][s];
    if (!disc) continue;
    const a = slotAngle(state, pid, wheel, s);
    const exitIndex = wheelCfg.exits.findIndex((exit) => exit.angle === a);
    if (exitIndex !== -1) {
      releaseDisc(state, pid, wheel, s, exitIndex, events);
      if (state.phase === 'over') return;
    }
  }

  for (let e = 0; e < wheelCfg.entries.length; e++) {
    tryPickupEntry(state, pid, wheel, e, events);
    if (state.phase === 'over') return;
  }
}

export function rotate(state, seat, wheel, dir) {
  const check = canRotate(state, seat, wheel);
  if (!check.ok) return check;
  if (state.phase !== 'playing') return { ok: false, reason: 'The game is over.' };

  /*
   * Player 2 sits on the far side of the shared board, so their view is
   * mirrored. "Right" from their seat is the opposite physical step.
   */
  const localStep = dir >= 0 ? 1 : -1;
  const step = seat === 'p2' ? -localStep : localStep;

  if (state.turnWheel === -1) state.turnWheel = wheel;
  state.turnClicks += 1;
  state.wheelAngle[wheel] += step;
  state.actionCount += 1;

  const events = [];
  for (const pid of [seat, other(seat)]) {
    processWheel(state, pid, wheel, events);
    if (state.phase === 'over') break;
  }
  return { ok: true, events };
}

export function endTurn(state, seat) {
  const check = canEndTurn(state, seat);
  if (!check.ok) return check;

  state.lastWheel = state.turnWheel;
  state.turnWheel = -1;
  state.turnClicks = 0;
  state.turn = other(seat);
  resetPicked(state);
  state.actionCount += 1;
  return { ok: true, events: [{ type: 'turn', turn: state.turn }] };
}
