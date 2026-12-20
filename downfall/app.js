import {
  createGame, rotate, endTurn, canRotate, canEndTurn,
  slotAngle, other, normalizeBoard, cloneBoard,
  maxNotchesForRadius, notchBaseAngles,
  STEP_COUNT, MAX_PORTS, MAX_WHEELS,
  COLORS, PLAYER_DEFS, DEFAULT_BOARD
} from './game.js?v=6';
import { encodeBoardCode, decodeBoardCode } from './boardcode.js?v=6';
import {
  createDial, dialTurn, dialMinimum, dialDirectionLabel,
  DIAL_KICKER, DIAL_LABEL, DIAL_POSITION_DEGREES
} from './dial.js?v=6';
import {
  DIAL_POSITIONS, DIAL_MIN_STEPS, DIAL_MAX_STEPS,
  DIAL_MIN_CLICKS, DIAL_MAX_CLICKS
} from './game.js?v=6';
import { LanPub } from './lanpub.js?v=1';

/* ============================================================
   Board geometry (all in a 640 × dynamic design space)
   ============================================================ */

const DESIGN_W = 640;
const TOP_Y = 214;
const X_OFFSETS = [0, 92, -70, 54, -74];
const QUEUE_SPACING = 24;
const QUEUE_FRONT_GAP = 17;
const MIN_WHEEL_X = 56;
const MAX_WHEEL_X = DESIGN_W - 56;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const mod = (n, m) => ((n % m) + m) % m;
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function polar(cx, cy, r, angleStep) {
  const a = (angleStep / STEP_COUNT) * Math.PI * 2;
  return { x: cx + r * Math.sin(a), y: cy - r * Math.cos(a) };
}

function viewAngle(side, angleStep) {
  return side === 'p2' ? mod(-angleStep, STEP_COUNT) : mod(angleStep, STEP_COUNT);
}

function viewRotationDeg(side, global) {
  return (side === 'p2' ? -global : global) * 30;
}

function viewSlotAngle(state, side, wheel, slot) {
  const physical = slotAngle(state, side, wheel, slot);
  return side === 'p2' ? mod(-physical, STEP_COUNT) : physical;
}

/**
 * Wheels can be auto-stacked or positioned by the designer. Missing positions
 * fall back to an alternating zigzag; the tray and board height always sit
 * below the lowest wheel.
 */
function computeLayout(board, side) {
  const mirror = side === 'p2';
  const wheels = [];
  let autoY = TOP_Y;

  board.wheels.forEach((cfg, i) => {
    if (i > 0) {
      const prev = board.wheels[i - 1];
      autoY += Math.max(108, (prev.radius + cfg.radius) * 0.72 + 34);
    }
    const baseX = Number.isFinite(cfg.x) ? cfg.x : DESIGN_W / 2 + X_OFFSETS[i % X_OFFSETS.length];
    const baseY = Number.isFinite(cfg.y) ? cfg.y : autoY;
    wheels.push({
      x: mirror ? DESIGN_W - baseX : baseX,
      y: baseY,
      r: cfg.radius,
      index: i
    });
  });

  const lowest = wheels.reduce((m, w) => Math.max(m, w.y + w.r), 0);
  const trayY = lowest + 58;
  const height = Math.max(940, trayY + 96);
  return {
    width: DESIGN_W,
    height,
    wheels,
    tray: { x: DESIGN_W / 2, y: trayY, rowGap: 30, colGap: 31 },
    mirror
  };
}

function portPoint(wheel, angleStep, side, extra = 11) {
  return polar(wheel.x, wheel.y, wheel.r + extra, viewAngle(side, angleStep));
}

function routePath(layout, side, fromWi, fromExit, toWi, toEntry) {
  const from = layout.wheels[fromWi];
  const to = layout.wheels[toWi];
  const start = portPoint(from, fromExit.angle, side, 11);
  const end = portPoint(to, toEntry.angle, side, 11);
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dir = dy >= 0 ? 1 : -1;
  const bend = Math.max(26, Math.abs(dy) * 0.34);
  const c1 = { x: start.x + dx * 0.14, y: start.y + dir * bend };
  const c2 = { x: end.x - dx * 0.14, y: end.y - dir * bend };
  return `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)} ${c2.x.toFixed(1)} ${c2.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
}

function chutePath(layout, side, wi, entry, lane) {
  const wheel = layout.wheels[wi];
  const end = portPoint(wheel, entry.angle, side, 12);
  const start = lane === 0 ? { x: 128, y: 72 } : { x: 512, y: 72 };
  const c1 = {
    x: start.x + (end.x - start.x) * 0.34,
    y: start.y + Math.max(42, (end.y - start.y) * 0.2)
  };
  const c2 = {
    x: end.x + (start.x - end.x) * 0.3,
    y: end.y - Math.max(38, (end.y - start.y) * 0.16)
  };
  return `M ${start.x} ${start.y} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)} ${c2.x.toFixed(1)} ${c2.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
}

function trayPath(layout, side, wi, exit) {
  const wheel = layout.wheels[wi];
  const start = portPoint(wheel, exit.angle, side, 11);
  const end = { x: layout.tray.x, y: layout.tray.y - 14 };
  const c1 = { x: start.x, y: start.y + 34 };
  const c2 = { x: end.x + (start.x - end.x) * 0.24, y: end.y - 44 };
  return `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)} ${c2.x.toFixed(1)} ${c2.y.toFixed(1)} ${end.x} ${end.y}`;
}

/* ============================================================
   App state / refs
   ============================================================ */

const els = {
  boardWrap: $('#boardWrap'),
  boardStage: $('#boardStage'),
  boardSvg: $('#boardSvg'),
  chipLayer: $('#chipLayer'),
  boardGlow: $('#boardGlow'),
  boardSideCaption: $('#boardSideCaption'),
  turnCard: $('#turnCard'),
  turnEyebrow: $('#turnEyebrow'),
  turnName: $('#turnName'),
  turnSub: $('#turnSub'),
  turnDot: $('#turnDot'),
  statusText: $('#statusText'),
  wheelPanel: $('#wheelPanel'),
  wheelButtons: $('#wheelButtons'),
  rotatePanel: $('#rotatePanel'),
  rotateLeft: $('#rotateLeft'),
  rotateRight: $('#rotateRight'),
  clickCount: $('#clickCount'),
  clickLabel: $('#clickLabel'),
  endTurnBtn: $('#endTurnBtn'),
  progressRows: $('#progressRows'),
  trayCount: $('#trayCount'),
  traySection: $('.tray-progress'),
  soloPanel: $('#soloPanel'),
  soloStatus: $('#soloStatus'),
  soloNewBtn: $('#soloNewBtn'),
  panelHint: $('#panelHint'),
  netStatus: $('#netStatus'),
  netDot: $('#netDot'),
  netText: $('#netText'),
  copyRoomBtn: $('#copyRoomBtn'),
  toast: $('#toast'),
  startModal: $('#startModal'),
  passModal: $('#passModal'),
  endModal: $('#endModal'),
  rulesModal: $('#rulesModal'),
  settingsModal: $('#settingsModal'),
  designerModal: $('#designerModal')
};

const app = {
  mode: null,                 // 'local' | 'online' | 'solo'
  state: null,
  viewer: 'p1',
  selectedWheel: -1,
  quietRender: false,
  boardSide: null,
  board: {
    entryMeta: [],
    routeMeta: [],
    wheelUnits: [],
    chipEls: {},
    firstRender: true
  },
  layout: null,
  boardSize: null,
  boardConfig: normalizeBoard(DEFAULT_BOARD),
  designer: null,
  drag: null,
  timer: null,
  settings: {
    sound: true,
    serverUrl: ''
  },
  online: {
    pubnub: null,
    channel: null,
    room: null,
    seat: null,
    host: false,
    clientId: null,
    peerClientId: null,
    connected: false,
    guestPresent: false,
    seen: new Set(),
    seq: 0
  }
};

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, v);
  }
  return el;
}

/* ============================================================
   Board construction
   ============================================================ */

function defsMarkup() {
  return `
    <defs>
      <linearGradient id="boardGrad" x1="0" y1="0" x2="0.35" y2="1">
        <stop offset="0" stop-color="#3a83df"/>
        <stop offset="0.46" stop-color="#2168ca"/>
        <stop offset="1" stop-color="#124a9a"/>
      </linearGradient>
      <linearGradient id="edgeGrad" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#6ba7ef" stop-opacity=".55"/>
        <stop offset="0.18" stop-color="#0b3a7b" stop-opacity=".15"/>
        <stop offset="0.8" stop-color="#0b3a7b" stop-opacity=".1"/>
        <stop offset="1" stop-color="#7db4f5" stop-opacity=".4"/>
      </linearGradient>
      <radialGradient id="wellGrad" cx="42%" cy="35%" r="75%">
        <stop offset="0" stop-color="#082349"/>
        <stop offset="1" stop-color="#0b1730"/>
      </radialGradient>
      <radialGradient id="wheelGrad" cx="34%" cy="26%" r="82%">
        <stop offset="0" stop-color="#ffffff"/>
        <stop offset="0.58" stop-color="#eef1f4"/>
        <stop offset="0.88" stop-color="#d2d9e0"/>
        <stop offset="1" stop-color="#b5bfc9"/>
      </radialGradient>
      <radialGradient id="axleGrad" cx="34%" cy="27%" r="80%">
        <stop offset="0" stop-color="#ffffff"/>
        <stop offset="0.5" stop-color="#f1f3f5"/>
        <stop offset="0.85" stop-color="#ccd4dc"/>
        <stop offset="1" stop-color="#a9b5c1"/>
      </radialGradient>
      <linearGradient id="clipGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#ffffff"/>
        <stop offset="0.55" stop-color="#e9edf0"/>
        <stop offset="1" stop-color="#bcc6cf"/>
      </linearGradient>
      <linearGradient id="baseGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#d6e6f1"/>
        <stop offset="0.6" stop-color="#a8c9df"/>
        <stop offset="1" stop-color="#7ea9c7"/>
      </linearGradient>
      <linearGradient id="baseFront" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#9fc1d8"/>
        <stop offset="1" stop-color="#6b95b5"/>
      </linearGradient>
      <radialGradient id="trayGrad" cx="50%" cy="20%" r="90%">
        <stop offset="0" stop-color="#173a63"/>
        <stop offset="1" stop-color="#07182e"/>
      </radialGradient>
      <linearGradient id="goldGrad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#ffe873"/>
        <stop offset="0.5" stop-color="#f2c21b"/>
        <stop offset="1" stop-color="#b78b00"/>
      </linearGradient>
      <filter id="wheelDrop" x="-30%" y="-30%" width="160%" height="160%">
        <feDropShadow dx="0" dy="5" stdDeviation="5" flood-color="#031228" flood-opacity=".55"/>
      </filter>
      <filter id="softShadow" x="-30%" y="-30%" width="160%" height="160%">
        <feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="#000" flood-opacity=".3"/>
      </filter>
    </defs>`;
}

function boardPanelMarkup(layout) {
  const bottom = layout.height - 36;
  const trayY = layout.tray.y;
  const seams = [];
  for (let i = 1; i < layout.wheels.length; i++) {
    const y = (layout.wheels[i - 1].y + layout.wheels[i].y) / 2;
    seams.push(`
      <path class="seam" d="M 72 ${y.toFixed(1)} H 568" stroke-width="2"/>
      <path class="seam-light" d="M 72 ${(y + 2.5).toFixed(1)} H 568" stroke-width="1.5"/>
    `);
  }

  const emboss = layout.wheels.map((w, i) => {
    const right = i % 2 === 0;
    const x = w.x + (right ? w.r + 54 : -(w.r + 54));
    return `<text class="emboss" x="${x.toFixed(1)}" y="${(w.y - w.r * 0.35).toFixed(1)}" font-size="38" text-anchor="middle">${i + 1}</text>`;
  }).join('');

  return `
    <g aria-hidden="true">
      <path d="M 96 38 H 544 Q 560 38 561 54 L 572 ${bottom - 20} Q 573 ${bottom - 3} 556 ${bottom} H 84 Q 67 ${bottom - 3} 68 ${bottom - 20} L 79 54 Q 80 38 96 38 Z"
            fill="url(#boardGrad)" stroke="#082b5d" stroke-width="3"/>
      <path d="M 96 38 H 544 Q 560 38 561 54 L 572 ${bottom - 20} Q 573 ${bottom - 3} 556 ${bottom} H 84 Q 67 ${bottom - 3} 68 ${bottom - 20} L 79 54 Q 80 38 96 38 Z"
            fill="none" stroke="url(#edgeGrad)" stroke-width="8"/>
      <path d="M 79 54 Q 80 38 96 38 H 544" fill="none" stroke="rgba(255,255,255,.28)" stroke-width="2"/>
      <path d="M 84 ${bottom - 14} H 556" fill="none" stroke="rgba(4,24,54,.5)" stroke-width="5"/>

      <g class="seams">${seams.join('')}</g>
      <g class="emboss-numbers">${emboss}</g>

      <g opacity=".7">
        <circle cx="112" cy="76" r="5" fill="#0a2c5c" stroke="rgba(255,255,255,.2)" stroke-width="1"/>
        <path d="M 109 76 H 115 M 112 73 V 79" stroke="rgba(255,255,255,.22)" stroke-width="1"/>
        <circle cx="528" cy="76" r="5" fill="#0a2c5c" stroke="rgba(255,255,255,.2)" stroke-width="1"/>
        <path d="M 525 76 H 531 M 528 73 V 79" stroke="rgba(255,255,255,.22)" stroke-width="1"/>
        <circle cx="112" cy="${bottom - 34}" r="5" fill="#0a2c5c" stroke="rgba(255,255,255,.2)" stroke-width="1"/>
        <path d="M 109 ${bottom - 34} H 115 M 112 ${bottom - 37} V ${bottom - 31}" stroke="rgba(255,255,255,.22)" stroke-width="1"/>
        <circle cx="528" cy="${bottom - 34}" r="5" fill="#0a2c5c" stroke="rgba(255,255,255,.2)" stroke-width="1"/>
        <path d="M 525 ${bottom - 34} H 531 M 528 ${bottom - 37} V ${bottom - 31}" stroke="rgba(255,255,255,.22)" stroke-width="1"/>
      </g>

      <path d="M 136 74 Q 320 28 504 74" fill="none" stroke="rgba(5,22,48,.3)" stroke-width="10" stroke-linecap="round"/>
      <path d="M 136 74 Q 320 28 504 74" fill="none" stroke="rgba(54,112,186,.16)" stroke-width="4" stroke-linecap="round"/>
    </g>`;
}

function buildTracks(layout, side) {
  const board = app.state.board;
  const group = svgEl('g', { 'aria-hidden': 'true' });
  app.board.entryMeta = board.wheels.map((w) => w.entries.map(() => null));
  app.board.routeMeta = board.wheels.map((w) => w.exits.map(() => null));
  app.board.chuteMeta = board.wheels.map((w) => w.entries.map(() => null));

  const addTrack = (d, widths) => {
    const [outer, inner, gloss] = widths;
    group.appendChild(svgEl('path', { d, class: 'track track-outer', 'stroke-width': outer }));
    group.appendChild(svgEl('path', { d, class: 'track track-inner', 'stroke-width': inner }));
    group.appendChild(svgEl('path', {
      d, class: 'track track-gloss', 'stroke-width': gloss, 'stroke-dasharray': '1 10'
    }));
    const measure = svgEl('path', { d, fill: 'none', stroke: 'none' });
    group.appendChild(measure);
    return measure;
  };

  /* Every exit draws its groove: either across to a target entry or into the tray. */
  board.wheels.forEach((wheel, wi) => {
    wheel.exits.forEach((exit, xi) => {
      let d;
      let widths;
      if (exit.target.type === 'entry') {
        const targetWheel = board.wheels[exit.target.wheel];
        const targetEntry = targetWheel.entries[exit.target.entry];
        d = routePath(layout, side, wi, exit, exit.target.wheel, targetEntry);
        widths = [24, 14, 1.6];
      } else {
        d = trayPath(layout, side, wi, exit);
        widths = [22, 12, 1.4];
      }
      const measure = addTrack(d, widths);
      app.board.routeMeta[wi][xi] = { path: measure, d };
    });
  });

  /* Chute entries get two colour lanes that merge at the entry point. */
  board.wheels.forEach((wheel, wi) => {
    wheel.entries.forEach((entry, ei) => {
      if (entry.source.type !== 'chute') return;
      const lanes = [0, 1].map((lane) => {
        const d = chutePath(layout, side, wi, entry, lane);
        const measure = addTrack(d, [24, 14, 1.6]);
        return { path: measure, d };
      });
      app.board.chuteMeta[wi][ei] = { lanes };
    });
  });

  /* Choose the path used to draw waiting discs for each entry. */
  board.wheels.forEach((wheel, wi) => {
    wheel.entries.forEach((entry, ei) => {
      if (app.board.chuteMeta[wi][ei]) {
        app.board.entryMeta[wi][ei] = app.board.chuteMeta[wi][ei];
        return;
      }
      if (entry.source.type === 'exit') {
        const meta = app.board.routeMeta[entry.source.wheel]?.[entry.source.exit];
        if (meta) {
          app.board.entryMeta[wi][ei] = meta;
          return;
        }
      }
      for (let sw = 0; sw < board.wheels.length; sw++) {
        const sx = board.wheels[sw].exits.findIndex(
          (x) => x.target.type === 'entry' && x.target.wheel === wi && x.target.entry === ei
        );
        if (sx !== -1) {
          app.board.entryMeta[wi][ei] = app.board.routeMeta[sw][sx];
          return;
        }
      }
    });
  });

  return group;
}

function buildWheel(layout, index, side) {
  const w = layout.wheels[index];
  const p = app.state.players[app.boardSide];
  const offsets = p.offsets[index];
  const g = svgEl('g', { class: 'wheel-unit', 'data-wheel': index });
  const hub = Math.max(16, w.r * 0.36);
  const notchCount = Math.max(1, offsets.length);
  const baseNotchW = Math.max(16, w.r * 0.34);
  const maxNotchW = ((2 * Math.PI * (w.r - 6)) / notchCount) * 0.62;
  const notchW = Math.max(12, Math.min(baseNotchW, maxNotchW));

  g.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: w.r + 14, fill: 'url(#wellGrad)',
    stroke: 'rgba(4,19,42,.6)', 'stroke-width': 2
  }));
  g.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: w.r + 18, fill: 'none',
    stroke: 'rgba(120,175,240,.12)', 'stroke-width': 2
  }));

  const rot = svgEl('g', { class: 'wheel-rot' });
  rot.style.transformOrigin = `${w.x}px ${w.y}px`;
  rot.style.transform = `rotate(${viewRotationDeg(side, app.state.wheelAngle[index])}deg)`;

  rot.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: w.r, fill: 'url(#wheelGrad)',
    stroke: '#8b97a3', 'stroke-width': 2.2, filter: 'url(#wheelDrop)'
  }));
  rot.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: w.r - 2, fill: 'none',
    stroke: 'rgba(255,255,255,.7)', 'stroke-width': 1
  }));

  for (let i = 0; i < 24; i++) {
    const a = i * 0.5;
    const long = i % 4 === 0;
    const inner = polar(w.x, w.y, w.r - (long ? 20 : 16), a);
    const outer = polar(w.x, w.y, w.r - 8, a);
    rot.appendChild(svgEl('line', {
      x1: inner.x, y1: inner.y, x2: outer.x, y2: outer.y,
      stroke: 'rgba(18,48,86,.32)', 'stroke-width': long ? 1.7 : 1.1,
      'stroke-linecap': 'round'
    }));
  }

  rot.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: w.r, fill: 'none',
    stroke: 'rgba(95,112,130,.55)', 'stroke-width': 2.4
  }));

  for (const rawOffset of offsets) {
    const offset = viewAngle(side, rawOffset);
    /* A keyhole slot cut in from the rim: rounded at the inside, open at the edge. */
    rot.appendChild(svgEl('rect', {
      x: w.x - notchW / 2,
      y: w.y - w.r + 1,
      width: notchW,
      height: w.r * 0.46,
      rx: notchW / 2,
      fill: 'rgba(7,31,64,.96)',
      stroke: 'rgba(244,248,251,.62)',
      'stroke-width': 1.4,
      class: 'notch',
      transform: `rotate(${offset * 30} ${w.x} ${w.y})`
    }));
    rot.appendChild(svgEl('rect', {
      x: w.x - notchW * 0.3,
      y: w.y - w.r + 11,
      width: notchW * 0.6,
      height: w.r * 0.22,
      rx: notchW * 0.3,
      fill: 'rgba(2,14,34,.62)',
      class: 'notch',
      transform: `rotate(${offset * 30} ${w.x} ${w.y})`
    }));
    const rim = polar(w.x, w.y, w.r - 6, offset);
    rot.appendChild(svgEl('circle', {
      cx: rim.x, cy: rim.y, r: 2.4,
      fill: 'rgba(233,242,250,.55)',
      class: 'notch'
    }));
  }
  rot.appendChild(svgEl('path', {
    d: `M ${w.x - w.r * 0.6} ${w.y - w.r * 0.62} A ${w.r * 0.8} ${w.r * 0.8} 0 0 1 ${w.x - w.r * 0.1} ${w.y - w.r * 0.82}`,
    fill: 'none', stroke: 'rgba(255,255,255,.5)', 'stroke-width': 4, 'stroke-linecap': 'round'
  }));
  g.appendChild(rot);

  g.appendChild(svgEl('circle', {
    cx: w.x + 1, cy: w.y + 4, r: hub + 1, fill: 'rgba(0,0,0,.22)'
  }));
  g.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: hub, fill: 'url(#axleGrad)',
    stroke: '#8a959f', 'stroke-width': 2
  }));
  g.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: hub * 0.73, fill: 'none',
    stroke: 'rgba(255,255,255,.8)', 'stroke-width': 1.4
  }));
  g.appendChild(svgEl('rect', {
    x: w.x - hub * 0.11, y: w.y - hub * 0.38, width: hub * 0.22, height: hub * 0.76, rx: hub * 0.11,
    fill: 'rgba(100,115,130,.28)'
  }));
  g.appendChild(svgEl('path', {
    d: `M ${w.x - hub * 0.33} ${w.y - hub * 0.5} A ${hub * 0.67} ${hub * 0.67} 0 0 1 ${w.x + hub * 0.25} ${w.y - hub * 0.63}`,
    fill: 'none', stroke: 'rgba(255,255,255,.85)', 'stroke-width': 2.4, 'stroke-linecap': 'round'
  }));

  g.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: w.r + 9, fill: 'none',
    class: 'wheel-hover', stroke: 'rgba(255,255,255,.75)', 'stroke-width': 3
  }));
  g.appendChild(svgEl('circle', {
    cx: w.x, cy: w.y, r: w.r + 12, fill: 'none',
    class: 'select-ring', stroke: 'url(#goldGrad)', 'stroke-width': 4,
    'stroke-dasharray': '3 7', 'stroke-linecap': 'round'
  }));

  const badge = svgEl('g', { class: 'lock-badge' });
  const bx = w.x + w.r * 0.76;
  const by = w.y - w.r * 0.76;
  badge.appendChild(svgEl('circle', {
    cx: bx, cy: by, r: 15, fill: 'rgba(8,15,24,.94)',
    stroke: 'rgba(242,194,27,.75)', 'stroke-width': 1.8
  }));
  badge.appendChild(svgEl('path', {
    d: `M ${bx - 5} ${by - 1} v -3 a 5 5 0 0 1 10 0 v 3 M ${bx - 7} ${by - 1} h 14 v 9 h -14 z`,
    fill: 'none', stroke: '#f2c21b', 'stroke-width': 1.8,
    'stroke-linejoin': 'round', 'stroke-linecap': 'round'
  }));
  g.appendChild(badge);

  const hit = svgEl('circle', {
    cx: w.x, cy: w.y, r: w.r + 10, fill: 'transparent',
    class: 'wheel-hit', tabindex: '-1', role: 'button',
    'aria-label': `Wheel ${index + 1}`
  });
  hit.dataset.wheel = index;
  hit.addEventListener('click', (e) => {
    e.preventDefault();
    onWheelClick(index);
  });
  hit.addEventListener('pointerdown', (e) => beginWheelDrag(e, index));
  g.appendChild(hit);

  return g;
}

function buildBoard(side) {
  if (app.mode === 'solo') {
    buildDialView();
    return;
  }
  app.boardSide = side;
  app.board.firstRender = true;
  app.board.chipEls = {};
  const layout = computeLayout(app.state.board, side);
  app.layout = layout;
  app.boardSize = { w: layout.width, h: layout.height };

  els.boardSvg.innerHTML = defsMarkup() + boardPanelMarkup(layout);
  els.boardSvg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
  els.boardSvg.setAttribute('width', layout.width);
  els.boardSvg.setAttribute('height', layout.height);
  els.boardSvg.style.width = `${layout.width}px`;
  els.boardSvg.style.height = `${layout.height}px`;
  els.boardStage.style.width = `${layout.width}px`;
  els.boardStage.style.height = `${layout.height}px`;

  els.boardSvg.appendChild(buildTracks(layout, side));

  const wheelGroup = svgEl('g', { class: 'wheels' });
  app.board.wheelUnits = [];
  for (let i = 0; i < app.state.board.wheels.length; i++) {
    const g = buildWheel(layout, i, side);
    app.board.wheelUnits.push(g);
    wheelGroup.appendChild(g);
  }
  els.boardSvg.appendChild(wheelGroup);

  const baseTop = layout.tray.y - 44;
  const bottom = layout.height - 16;
  const trayY = layout.tray.y;
  const base = svgEl('g', { 'aria-hidden': 'true' });
  base.innerHTML = `
    <path d="M 44 ${baseTop} Q 38 ${bottom - 8} 92 ${bottom} H 548 Q 602 ${bottom - 8} 596 ${baseTop} Z" fill="rgba(0,0,0,.28)"/>
    <path d="M 52 ${baseTop - 2} H 588 Q 604 ${baseTop - 2} 602 ${baseTop + 16} L 598 ${bottom - 38} Q 596 ${bottom - 20} 576 ${bottom - 17} H 64 Q 44 ${bottom - 20} 42 ${bottom - 38} L 38 ${baseTop + 16} Q 36 ${baseTop - 2} 52 ${baseTop - 2} Z" fill="url(#baseGrad)" stroke="#5f8aaa" stroke-width="2"/>
    <path d="M 52 ${bottom - 38} H 588 L 584 ${bottom - 14} Q 582 ${bottom - 2} 568 ${bottom} H 72 Q 58 ${bottom - 2} 56 ${bottom - 14} Z" fill="url(#baseFront)"/>
    <path d="M 58 ${baseTop + 4} H 582" stroke="rgba(255,255,255,.65)" stroke-width="2"/>
    <rect x="228" y="${(trayY - 20).toFixed(1)}" width="184" height="65" rx="14" fill="url(#trayGrad)" stroke="#4f7d9e" stroke-width="2"/>
    <rect x="235" y="${(trayY - 14).toFixed(1)}" width="170" height="53" rx="10" fill="rgba(8,26,48,.5)" stroke="rgba(160,205,235,.18)" stroke-width="1"/>
    <path d="M 286 ${(trayY - 32).toFixed(1)} H 354 L 364 ${(trayY - 22).toFixed(1)} H 276 Z" fill="#b7d2e4" stroke="#6f98b6" stroke-width="1.5"/>
    <text x="320" y="${(trayY + 59).toFixed(1)}" text-anchor="middle" font-family="Arial Black, sans-serif" font-size="11" letter-spacing="3" fill="rgba(20,55,88,.32)">SAFE CRACKER</text>
  `;
  els.boardSvg.appendChild(base);

  const clips = svgEl('g', { 'aria-hidden': 'true' });
  clips.innerHTML = `
    <g>
      <rect x="92" y="24" width="164" height="42" rx="12" fill="url(#clipGrad)" stroke="#93a1ad" stroke-width="1.5"/>
      <rect x="108" y="34" width="118" height="11" rx="5.5" fill="#234a77" opacity=".75"/>
      <rect x="108" y="37" width="118" height="4" rx="2" fill="#6fa5dc" opacity=".55"/>
      <circle cx="112" cy="53" r="2.6" fill="#8d9aa5"/>
      <circle cx="236" cy="53" r="2.6" fill="#8d9aa5"/>
    </g>
    <g>
      <rect x="384" y="24" width="164" height="42" rx="12" fill="url(#clipGrad)" stroke="#93a1ad" stroke-width="1.5"/>
      <rect x="414" y="34" width="118" height="11" rx="5.5" fill="#234a77" opacity=".75"/>
      <rect x="414" y="37" width="118" height="4" rx="2" fill="#6fa5dc" opacity=".55"/>
      <circle cx="404" cy="53" r="2.6" fill="#8d9aa5"/>
      <circle cx="528" cy="53" r="2.6" fill="#8d9aa5"/>
    </g>
  `;
  els.boardSvg.appendChild(clips);

  /* measure every groove now that the nodes are in the document */
  for (const row of app.board.routeMeta) {
    for (const meta of row) {
      if (meta) meta.length = meta.path.getTotalLength();
    }
  }
  for (const row of app.board.chuteMeta) {
    for (const meta of row) {
      if (meta) for (const lane of meta.lanes) lane.length = lane.path.getTotalLength();
    }
  }

  buildChips(side);
  fitBoard();
  updateBoardCaption();
}

function buildDialView() {
  const width = 640;
  const height = 940;
  const cx = 320;
  const cy = 470;
  const r = 272;

  app.boardSide = 'p1';
  app.board.firstRender = false;
  app.board.chipEls = {};
  app.board.wheelUnits = [];
  app.board.entryMeta = [];
  app.board.routeMeta = [];
  app.board.chuteMeta = [];
  app.layout = null;
  app.boardSize = { w: width, h: height };
  els.chipLayer.innerHTML = '';

  const svg = els.boardSvg;
  svg.innerHTML = `
    <defs>
      <radialGradient id="dialWell" cx="44%" cy="36%" r="70%">
        <stop offset="0" stop-color="#0c2f58"/>
        <stop offset="1" stop-color="#051426"/>
      </radialGradient>
      <radialGradient id="dialFaceGrad" cx="36%" cy="28%" r="78%">
        <stop offset="0" stop-color="#ffffff"/>
        <stop offset="0.58" stop-color="#eef2f6"/>
        <stop offset="0.9" stop-color="#d3dbe3"/>
        <stop offset="1" stop-color="#b6c1cc"/>
      </radialGradient>
      <linearGradient id="dialRim" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#dce7f0"/>
        <stop offset="0.5" stop-color="#8fa4b7"/>
        <stop offset="1" stop-color="#52697e"/>
      </linearGradient>
      <radialGradient id="dialHub" cx="38%" cy="30%" r="80%">
        <stop offset="0" stop-color="#ffffff"/>
        <stop offset="0.6" stop-color="#e7ecf1"/>
        <stop offset="1" stop-color="#aeb9c4"/>
      </radialGradient>
      <linearGradient id="goldGrad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#ffe873"/>
        <stop offset="0.5" stop-color="#f2c21b"/>
        <stop offset="1" stop-color="#b78b00"/>
      </linearGradient>
      <filter id="dialShadow" x="-30%" y="-30%" width="160%" height="160%">
        <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#010914" flood-opacity=".65"/>
      </filter>
    </defs>
    <circle cx="${cx}" cy="${cy}" r="${r + 40}" fill="#061426" stroke="rgba(120,175,240,.14)" stroke-width="2"/>
    <circle cx="${cx}" cy="${cy}" r="${r + 26}" fill="url(#dialWell)" stroke="url(#dialRim)" stroke-width="10" filter="url(#dialShadow)"/>
  `;
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('width', width);
  svg.setAttribute('height', height);
  svg.style.width = `${width}px`;
  svg.style.height = `${height}px`;
  els.boardStage.style.width = `${width}px`;
  els.boardStage.style.height = `${height}px`;

  const face = svgEl('g', { class: 'dial-face' });
  face.style.transformOrigin = `${cx}px ${cy}px`;
  face.appendChild(svgEl('circle', {
    cx, cy, r, fill: 'url(#dialFaceGrad)', stroke: 'rgba(52,74,96,.65)', 'stroke-width': 2
  }));
  face.appendChild(svgEl('circle', {
    cx, cy, r: r - 14, fill: 'none', stroke: 'rgba(255,255,255,.8)', 'stroke-width': 2
  }));
  face.appendChild(svgEl('circle', {
    cx, cy, r: r - 94, fill: 'none', stroke: 'rgba(24,58,94,.16)', 'stroke-width': 1.5
  }));

  for (let i = 0; i < DIAL_POSITIONS; i++) {
    const angle = i * DIAL_POSITION_DEGREES;
    const a = (angle / 360) * Math.PI * 2;
    const major = i % 5 === 0;
    const outer = r - 20;
    const inner = outer - (major ? 30 : 14);
    const x1 = cx + Math.sin(a) * inner;
    const y1 = cy - Math.cos(a) * inner;
    const x2 = cx + Math.sin(a) * outer;
    const y2 = cy - Math.cos(a) * outer;
    face.appendChild(svgEl('line', {
      x1, y1, x2, y2,
      stroke: major ? '#123a63' : 'rgba(24,58,94,.5)',
      'stroke-width': major ? 2.6 : 1.2,
      'stroke-linecap': 'round'
    }));

    if (major) {
      const lr = r - 76;
      const x = cx + Math.sin(a) * lr;
      const y = cy - Math.cos(a) * lr;
      const label = svgEl('text', {
        x, y: y + 7,
        'text-anchor': 'middle',
        'font-family': 'var(--font-display), Arial Black, sans-serif',
        'font-size': 20,
        fill: '#0c2c52'
      });
      label.textContent = String(i);
      face.appendChild(label);
    }
  }

  svg.appendChild(face);

  const hub = svgEl('g', { 'aria-hidden': 'true' });
  hub.appendChild(svgEl('circle', { cx: cx + 2, cy: cy + 6, r: 73, fill: 'rgba(0,0,0,.18)' }));
  hub.appendChild(svgEl('circle', {
    cx, cy, r: 71, fill: 'url(#dialHub)', stroke: '#7c8e9e', 'stroke-width': 2.5
  }));
  hub.appendChild(svgEl('circle', {
    cx, cy, r: 55, fill: 'none', stroke: 'rgba(255,255,255,.85)', 'stroke-width': 1.5
  }));
  hub.appendChild(svgEl('rect', {
    x: cx - 7, y: cy - 36, width: 14, height: 72, rx: 7,
    fill: 'rgba(24,58,94,.18)'
  }));
  hub.appendChild(svgEl('circle', { cx, cy, r: 13, fill: '#123a63', stroke: '#e9f0f5', 'stroke-width': 2 }));
  svg.appendChild(hub);

  const index = svgEl('g', { 'aria-hidden': 'true' });
  index.appendChild(svgEl('path', {
    d: `M ${cx - 15} ${cy - r - 42} H ${cx + 15} L ${cx} ${cy - r + 6} Z`,
    fill: 'url(#goldGrad)', stroke: '#5f4700', 'stroke-width': 1.5, 'stroke-linejoin': 'round'
  }));
  index.appendChild(svgEl('text', {
    x: cx, y: cy - r - 54,
    'text-anchor': 'middle',
    'font-family': 'var(--font-display), Arial Black, sans-serif',
    'font-size': 12,
    'letter-spacing': 3,
    fill: 'rgba(243,237,224,.62)'
  })).textContent = 'INDEX';
  svg.appendChild(index);

  const hit = svgEl('circle', {
    cx, cy, r: r + 2, fill: 'transparent',
    class: 'dial-hit', role: 'slider',
    'aria-label': 'Safe dial. Drag clockwise or anticlockwise.',
    'aria-valuemin': '0', 'aria-valuemax': '99'
  });
  hit.addEventListener('pointerdown', beginDialDrag);
  svg.appendChild(hit);

  renderDialState();
  fitBoard();
  updateBoardCaption();
}

function beginDialDrag(e) {
  if (!app.state || app.mode !== 'solo' || app.state.status === 'open') return;
  const hit = e.currentTarget;
  const rect = hit.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const angle = Math.atan2(e.clientY - cy, e.clientX - cx) * (180 / Math.PI);
  app.drag = {
    type: 'dial', cx, cy, last: angle, accum: 0,
    pointerId: e.pointerId, moved: false
  };
  try { hit.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  hit.addEventListener('pointermove', onDialDragMove);
  hit.addEventListener('pointerup', endDialDrag);
  hit.addEventListener('pointercancel', endDialDrag);
  e.preventDefault();
}

function onDialDragMove(e) {
  const d = app.drag;
  if (!d || d.type !== 'dial' || e.pointerId !== d.pointerId) return;
  const angle = Math.atan2(e.clientY - d.cy, e.clientX - d.cx) * (180 / Math.PI);
  let delta = angle - d.last;
  while (delta > 180) delta -= 360;
  while (delta < -180) delta += 360;
  d.last = angle;
  d.accum += delta;
  d.moved = true;
  const step = DIAL_POSITION_DEGREES;
  while (d.accum >= step) {
    d.accum -= step;
    doDialTurn(1);
  }
  while (d.accum <= -step) {
    d.accum += step;
    doDialTurn(-1);
  }
}

function endDialDrag(e) {
  const d = app.drag;
  if (!d || d.type !== 'dial') return;
  const hit = e.currentTarget;
  hit.removeEventListener('pointermove', onDialDragMove);
  hit.removeEventListener('pointerup', endDialDrag);
  hit.removeEventListener('pointercancel', endDialDrag);
  try { hit.releasePointerCapture(d.pointerId); } catch { /* ignore */ }
  app.drag = null;
}

function buildChips(side) {
  const p = app.state.players[side];
  els.chipLayer.innerHTML = '';
  app.board.chipEls = {};

  for (const color of p.colors) {
    for (let num = 1; num <= 5; num++) {
      const el = document.createElement('div');
      el.className = 'chip';
      el.dataset.disc = `${color}-${num}`;
      el.textContent = String(num);
      el.style.setProperty('--chip', COLORS[color].hex);
      el.style.setProperty('--chip-dark', COLORS[color].dark);
      el.style.setProperty('--chip-ink', COLORS[color].ink);
      el.style.transition = 'none';
      els.chipLayer.appendChild(el);
      app.board.chipEls[`${color}-${num}`] = el;
    }
  }

  requestAnimationFrame(() => {
    for (const el of Object.values(app.board.chipEls)) el.style.transition = '';
  });
}

function updateBoardCaption() {
  const note = $('#boardCaptionNote');
  if (app.mode === 'solo') {
    els.boardSideCaption.textContent = `Solo · ${DIAL_LABEL}`;
    if (note) {
      note.textContent = '100 positions · audio clues';
      note.previousElementSibling?.classList.remove('hidden');
    }
    return;
  }
  if (note) {
    note.textContent = 'Shared wheels, mirrored for each player';
    note.previousElementSibling?.classList.remove('hidden');
  }
  const p = app.state.players[app.boardSide];
  const online = app.mode === 'online';
  const sideNote = app.boardSide === 'p2' ? 'mirrored far side' : 'near side';
  els.boardSideCaption.textContent = online
    ? `${p.name} · your side of the board`
    : `${p.name} · ${sideNote}`;
}

/* ============================================================
   Positioning
   ============================================================ */

function discPosition(p, color, num) {
  const side = app.boardSide;
  const layout = app.layout;

  for (let w = 0; w < p.riding.length; w++) {
    for (let s = 0; s < p.riding[w].length; s++) {
      const d = p.riding[w][s];
      if (d && d.color === color && d.num === num) {
        const a = viewSlotAngle(app.state, side, w, s);
        const wheel = layout.wheels[w];
        const pos = polar(wheel.x, wheel.y, wheel.r - 9, a);
        return { ...pos, where: 'riding' };
      }
    }
  }

  for (let wi = 0; wi < p.queues.length; wi++) {
    const row = p.queues[wi];
    for (let ei = 0; ei < row.length; ei++) {
      const queue = row[ei];
      const idx = queue.findIndex((d) => d.color === color && d.num === num);
      if (idx === -1) continue;
      const meta = app.board.entryMeta[wi]?.[ei];
      if (meta?.lanes?.length) {
        const laneIndex = Math.max(0, p.colors.indexOf(color)) % meta.lanes.length;
        const lane = meta.lanes[laneIndex];
        let sameColorAhead = 0;
        for (let i = 0; i < idx; i++) {
          if (queue[i].color === color) sameColorAhead++;
        }
        const dist = Math.max(6, lane.length - QUEUE_FRONT_GAP - sameColorAhead * QUEUE_SPACING);
        const pt = lane.path.getPointAtLength(dist);
        return { x: pt.x, y: pt.y, where: 'queue' };
      }
      if (meta?.length) {
        const dist = Math.max(6, meta.length - QUEUE_FRONT_GAP - idx * QUEUE_SPACING);
        const pt = meta.path.getPointAtLength(dist);
        return { x: pt.x, y: pt.y, where: 'queue' };
      }
      const wheel = layout.wheels[wi];
      return { x: wheel.x, y: wheel.y - wheel.r - 26, where: 'queue' };
    }
  }

  const trayIdx = p.tray[color].indexOf(num);
  if (trayIdx !== -1) {
    const ci = p.colors.indexOf(color);
    const x = layout.tray.x + (Math.min(trayIdx, 4) - 2) * layout.tray.colGap;
    const y = layout.tray.y + ci * layout.tray.rowGap;
    return { x, y, where: 'tray' };
  }

  return { x: layout.width / 2, y: 160, where: 'queue' };
}

function renderDialState() {
  if (!app.state || app.mode !== 'solo') return;
  const face = els.boardSvg.querySelector('.dial-face');
  if (face) face.style.transform = `rotate(${app.state.angle * DIAL_POSITION_DEGREES}deg)`;
  const hit = els.boardSvg.querySelector('.dial-hit');
  if (hit) hit.setAttribute('aria-valuenow', String(app.state.position));
}

function renderChips() {
  if (app.mode === 'solo') return;

  const p = app.state.players[app.boardSide];
  for (const color of p.colors) {
    for (let num = 1; num <= 5; num++) {
      const el = app.board.chipEls[`${color}-${num}`];
      if (!el) continue;
      const pos = discPosition(p, color, num);
      el.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0) translate(-50%, -50%)`;
      el.classList.toggle('riding', pos.where === 'riding');
    }
  }
}

/* ============================================================
   Sizing
   ============================================================ */

function fitBoard() {
  if (!app.boardSize) return;
  const width = els.boardWrap.clientWidth;
  if (!width) return;

  const viewportH = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  const compact = window.innerWidth <= 900;
  const availableH = Math.max(340, viewportH - (compact ? 88 : 148));
  const scale = Math.min(width / app.boardSize.w, availableH / app.boardSize.h);

  els.boardStage.style.left = '50%';
  els.boardStage.style.marginLeft = `${-(app.boardSize.w * scale) / 2}px`;
  els.boardStage.style.transformOrigin = 'top left';
  els.boardStage.style.transform = `scale(${scale})`;
  els.boardWrap.style.height = `${app.boardSize.h * scale}px`;
}

/* ============================================================
   Rendering panel / board state
   ============================================================ */

function viewerIsActive() {
  return app.state && app.state.phase === 'playing' && app.state.turn === app.viewer;
}

function wheelAllowed(w) {
  return app.state ? canRotate(app.state, app.viewer, w).ok : false;
}

function selectedWheel() {
  if (app.selectedWheel >= 0) return app.selectedWheel;
  return app.state && app.state.turnWheel >= 0 ? app.state.turnWheel : -1;
}

function renderBoardState() {
  if (!app.state) return;

  if (app.mode === 'solo') {
    renderDialState();
    return;
  }
  if (!app.board.wheelUnits.length) return;

  const active = viewerIsActive();
  const turnWheel = app.state.turnWheel;

  app.board.wheelUnits.forEach((g, w) => {
    const rot = g.querySelector('.wheel-rot');
    if (rot) rot.style.transform = `rotate(${viewRotationDeg(app.boardSide, app.state.wheelAngle[w])}deg)`;

    const locked = active && app.state.lastWheel === w && turnWheel === -1;
    const used = active && turnWheel === w;
    const selected = app.selectedWheel === w || (active && turnWheel === w);
    g.classList.toggle('locked', !!locked);
    g.classList.toggle('turn-used', !!used);
    g.classList.toggle('selected', !!selected);
    g.classList.toggle('disabled', !active);
  });

  renderChips();
}

const HINT_NORMAL = `<span class="hint-group"><span class="keycap">←</span><span class="keycap">→</span> turn</span>
  <span class="hint-sep">·</span>
  <span class="hint-group"><span class="keycap">1</span>–<span class="keycap">0</span> wheel</span>
  <span class="hint-sep">·</span>
  <span class="hint-group"><span class="keycap">Enter</span> end turn</span>`;

const HINT_SOLO = `<span class="hint-group"><span class="keycap">←</span><span class="keycap">→</span> turn dial</span>
  <span class="hint-sep">·</span>
  <span class="hint-group">drag the dial</span>`;

function renderPanel() {
  if (!app.state) return;
  if (app.mode === 'solo') {
    renderDialPanel();
    return;
  }
  if (els.panelHint) els.panelHint.innerHTML = HINT_NORMAL;
  els.wheelPanel.classList.remove('hidden');
  els.endTurnBtn.classList.remove('hidden');
  els.traySection.classList.remove('hidden');
  els.soloPanel.classList.add('hidden');
  els.turnCard.classList.remove('solo-turn-card');
  els.clickLabel.textContent = 'clicks';
  els.rotateLeft.setAttribute('aria-label', 'Turn wheel anticlockwise');
  els.rotateRight.setAttribute('aria-label', 'Turn wheel clockwise');
  const s = app.state;
  const p = s.players[app.viewer];
  const active = viewerIsActive();
  const selected = selectedWheel();
  const colors = p.colors.map((c) => COLORS[c].name).join(' & ');

  els.turnName.textContent = app.mode === 'online'
    ? (active ? 'Your turn' : `${s.players[s.turn].name}'s turn`)
    : `${p.name}`;
  els.turnEyebrow.textContent = s.phase === 'playing'
    ? (active ? 'YOUR TURN' : 'WAITING')
    : 'GAME OVER';
  els.turnSub.textContent = `${colors} · ${p.name}`;
  els.turnDot.style.background = COLORS[p.colors[0]].hex;
  els.turnDot.style.boxShadow = `0 0 0 4px ${hexA(COLORS[p.colors[0]].hex, 0.15)}`;
  els.turnCard.style.borderColor = hexA(COLORS[p.colors[0]].hex, 0.3);

  const last = s.lastWheel;
  let status = '';
  if (s.phase === 'over') {
    status = s.winner === app.viewer ? 'You won the game.' : `${s.players[s.winner].name} won the game.`;
  } else if (!active) {
    status = app.mode === 'online'
      ? `Waiting while ${s.players[s.turn].name} turns a wheel.`
      : `Pass the device to ${s.players[s.turn].name}.`;
  } else if (s.turnClicks > 0 && selected >= 0) {
    status = `Wheel ${selected + 1} · ${s.turnClicks} click${s.turnClicks === 1 ? '' : 's'}. Keep turning or end your turn.`;
    const used = p.picked[selected] || [];
    if (used.length && used.every(Boolean)) {
      status = `Wheel ${selected + 1} · every notch has taken a disc this turn. End your turn.`;
    }
  } else if (selected >= 0) {
    status = `Wheel ${selected + 1} selected. Turn it with the arrows or drag it.`;
  } else if (last >= 0) {
    status = `Choose a wheel. Wheel ${last + 1} was used last turn, so it is locked.`;
  } else {
    status = 'Choose a wheel to turn.';
  }
  els.statusText.textContent = status;

  /* wheel buttons */
  els.wheelButtons.innerHTML = '';
  for (let w = 0; w < s.board.wheels.length; w++) {
    const b = document.createElement('button');
    b.className = 'wheel-btn';
    b.type = 'button';
    const allowed = wheelAllowed(w);
    const isSel = selected === w;
    const isLast = last === w && s.phase === 'playing';
    b.classList.toggle('selected', isSel);
    b.classList.toggle('locked', (!allowed && active) || (isLast && s.turnClicks === 0));
    b.disabled = !active || (!allowed && !isSel) || s.phase === 'over';
    b.innerHTML = `<span>${w + 1}</span><small>${isLast ? 'LAST' : isSel ? 'TURN' : 'WHEEL'}</small>`;
    b.addEventListener('click', () => onWheelClick(w));
    els.wheelButtons.appendChild(b);
  }

  els.clickCount.textContent = String(s.turnClicks);
  const rotatable = active && selected >= 0 && wheelAllowed(selected);
  els.rotateLeft.disabled = !rotatable;
  els.rotateRight.disabled = !rotatable;
  els.endTurnBtn.disabled = !active || s.turnClicks < 1;

  /* progress */
  renderProgress();
}

function renderDialPanel() {
  const s = app.state;
  const open = s.status === 'open';

  if (els.panelHint) els.panelHint.innerHTML = HINT_SOLO;
  els.wheelPanel.classList.add('hidden');
  els.soloPanel.classList.remove('hidden');
  els.endTurnBtn.classList.add('hidden');
  els.traySection.classList.add('hidden');
  els.wheelButtons.innerHTML = '';

  els.turnCard.classList.add('solo-turn-card');
  els.turnEyebrow.textContent = DIAL_KICKER;
  els.turnName.textContent = DIAL_LABEL;
  els.turnSub.textContent = '100 positions · audio clues';
  els.turnDot.style.background = COLORS.yellow.hex;
  els.turnDot.style.boxShadow = `0 0 0 4px ${hexA(COLORS.yellow.hex, 0.15)}`;
  els.turnCard.style.borderColor = hexA(COLORS.yellow.hex, 0.3);

  els.soloStatus.textContent = open
    ? `Opened in ${s.clicks} clicks.`
    : 'Turn the dial. Listen and feel for the combination.';

  els.clickCount.textContent = String(s.clicks);
  els.clickLabel.textContent = 'clicks';
  els.rotateLeft.disabled = open;
  els.rotateRight.disabled = open;
  els.rotateLeft.setAttribute('aria-label', 'Turn the dial anticlockwise');
  els.rotateRight.setAttribute('aria-label', 'Turn the dial clockwise');
  els.soloNewBtn.disabled = false;

  renderNetStatus();
}

function renderProgress() {
  const p = app.state.players[app.viewer];
  els.progressRows.innerHTML = '';
  let total = 0;
  for (const color of p.colors) {
    const got = Math.min(p.next[color] - 1, 5);
    total += got;
    const row = document.createElement('div');
    row.className = 'progress-row';
    const pips = [];
    for (let n = 1; n <= 5; n++) {
      const done = n <= got;
      const next = n === p.next[color] && got < 5;
      pips.push(`<span class="pip ${done ? 'done' : ''} ${next ? 'next' : ''}"
        style="--pip:${COLORS[color].hex};--pip-dark:${COLORS[color].dark};--pip-ink:${COLORS[color].ink}">${n}</span>`);
    }
    row.innerHTML = `
      <span class="progress-swatch" style="background:${COLORS[color].hex}"></span>
      <span class="progress-name">${COLORS[color].name}</span>
      <span class="progress-pips">${pips.join('')}</span>
    `;
    els.progressRows.appendChild(row);
  }
  els.trayCount.textContent = `${total} / 10`;
}

function renderNetStatus() {
  if (app.mode !== 'online') {
    els.netStatus.classList.add('hidden');
    return;
  }
  els.netStatus.classList.remove('hidden');
  const o = app.online;
  const online = o.connected;
  els.netDot.className = 'net-dot ' + (online ? 'online' : 'waiting');
  els.netText.textContent = online
    ? `${o.host ? 'Host' : 'Guest'} · room ${o.room}`
    : `Connecting · room ${o.room}`;
  els.copyRoomBtn.classList.toggle('hidden', !o.room);
}

function renderAll(options = {}) {
  renderBoardState();
  renderPanel();
  renderNetStatus();
}

function hexA(hex, alpha) {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function onWheelClick(index) {
  if (!app.state) return;
  if (!viewerIsActive()) return;
  const check = canRotate(app.state, app.viewer, index);
  if (!check.ok) {
    toast(check.reason);
    return;
  }
  if (app.state.turnWheel !== -1 && app.state.turnWheel !== index) {
    toast(`You are already turning wheel ${app.state.turnWheel + 1}.`);
    return;
  }
  app.selectedWheel = index;
  renderAll();
  playClick(true);
}

function beginWheelDrag(e, index) {
  if (!app.state) return;
  if (!viewerIsActive()) return;
  const check = canRotate(app.state, app.viewer, index);
  if (!check.ok) return;
  if (app.state.turnWheel !== -1 && app.state.turnWheel !== index) return;
  app.selectedWheel = index;
  renderAll();

  const hit = e.currentTarget;
  const rect = hit.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const angle = Math.atan2(e.clientY - cy, e.clientX - cx) * (180 / Math.PI);
  app.drag = { wheel: index, cx, cy, last: angle, accum: 0, pointerId: e.pointerId, moved: false };
  try { hit.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  hit.addEventListener('pointermove', onWheelDragMove);
  hit.addEventListener('pointerup', endWheelDrag);
  hit.addEventListener('pointercancel', endWheelDrag);
  e.preventDefault();
}

function onWheelDragMove(e) {
  const d = app.drag;
  if (!d || e.pointerId !== d.pointerId) return;
  const angle = Math.atan2(e.clientY - d.cy, e.clientX - d.cx) * (180 / Math.PI);
  let delta = angle - d.last;
  while (delta > 180) delta -= 360;
  while (delta < -180) delta += 360;
  d.last = angle;
  d.accum += delta;
  d.moved = true;
  /* Trig angles rarely land exactly on 30°, so allow a tiny epsilon. */
  const EPS = 1e-6;
  while (d.accum >= 30 - EPS) {
    d.accum -= 30;
    doRotate(d.wheel, 1);
  }
  while (d.accum <= -30 + EPS) {
    d.accum += 30;
    doRotate(d.wheel, -1);
  }
}

function endWheelDrag(e) {
  const d = app.drag;
  if (!d) return;
  const hit = e.currentTarget;
  hit.removeEventListener('pointermove', onWheelDragMove);
  hit.removeEventListener('pointerup', endWheelDrag);
  hit.removeEventListener('pointercancel', endWheelDrag);
  try { hit.releasePointerCapture(d.pointerId); } catch { /* ignore */ }
  app.drag = null;
}

/* exported to later sections */
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(app.timer);
  app.timer = setTimeout(() => els.toast.classList.remove('show'), 2600);
}

/* ============================================================
   Audio
   ============================================================ */

let audioCtx = null;
let noiseBuffer = null;

function ensureAudio() {
  if (!app.settings.sound) return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    audioCtx = new Ctx();
    const len = Math.floor(audioCtx.sampleRate * 0.12);
    noiseBuffer = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

function tone(freq, dur = 0.08, type = 'sine', gain = 0.03, slideTo = null, delay = 0) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const t0 = ctx.currentTime + delay;
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g).connect(ctx.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.02);
}

function noise(dur = 0.035, gain = 0.018, freq = 1800, delay = 0) {
  const ctx = ensureAudio();
  if (!ctx || !noiseBuffer) return;
  const t0 = ctx.currentTime + delay;
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer;
  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = freq;
  filter.Q.value = 0.8;
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  src.connect(filter).connect(g).connect(ctx.destination);
  src.start(t0);
  src.stop(t0 + dur + 0.02);
}

function playClick(selectOnly = false) {
  if (!app.settings.sound) return;
  if (selectOnly) {
    tone(520, 0.045, 'triangle', 0.018, 660);
    noise(0.02, 0.006, 2600);
    return;
  }
  noise(0.025, 0.012, 2400);
  tone(190, 0.045, 'square', 0.012, 150);
  tone(620, 0.03, 'triangle', 0.008, 700);
}

function playPickup() {
  tone(880, 0.04, 'sine', 0.012, 1180);
}

function playDrop() {
  tone(160, 0.09, 'sine', 0.028, 90);
  noise(0.05, 0.01, 900);
}

function playTray() {
  tone(520, 0.1, 'triangle', 0.022, 720);
  tone(780, 0.12, 'sine', 0.016, 980, 0.045);
}

function playWrong() {
  tone(180, 0.35, 'sawtooth', 0.03, 70);
  tone(120, 0.4, 'square', 0.018, 60, 0.08);
}

function playWin() {
  [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.22, 'triangle', 0.03, null, i * 0.09));
}

function playLose() {
  [392, 330, 262, 196].forEach((f, i) => tone(f, 0.26, 'sine', 0.025, null, i * 0.11));
}

function playEvents(events, pid) {
  if (!events || !app.settings.sound) return;
  let pickups = 0, releases = 0, trays = 0;
  for (const e of events) {
    if (e.type === 'pickup' && !e.immediate) pickups++;
    if (e.type === 'release') releases++;
    if (e.type === 'tray') trays++;
    if (e.type === 'win') playWin();
    if (e.type === 'lose') playWrong();
  }
  if (pickups) playPickup();
  if (releases) playDrop();
  if (trays) playTray();
}

/* ---------- Dial feedback: sound plus haptics ---------- */

function vibrate(pattern) {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
  try { navigator.vibrate(pattern); } catch { /* ignore */ }
}

function playDialClick() {
  if (!app.settings.sound) return;
  noise(0.02, 0.011, 2500);
  tone(160, 0.03, 'square', 0.01, 120);
}

function playDialStage() {
  if (!app.settings.sound) return;
  tone(190, 0.16, 'sine', 0.035, 110);
  noise(0.08, 0.018, 700);
}

function playDialOpen() {
  if (!app.settings.sound) return;
  tone(130, 0.32, 'sine', 0.05, 68);
  noise(0.16, 0.03, 480);
  tone(520, 0.18, 'triangle', 0.024, 780, 0.12);
}

function playDialSlip() {
  if (!app.settings.sound) return;
  noise(0.07, 0.013, 900);
  tone(220, 0.08, 'sine', 0.012, 170);
}

/* ============================================================
   Game actions / turn flow
   ============================================================ */

function isMyTurn() {
  return !!app.state && app.state.phase === 'playing' && app.state.turn === app.viewer;
}

function doDialTurn(dir) {
  if (!app.state || app.mode !== 'solo' || app.state.status === 'open') return;
  ensureAudio();
  const res = dialTurn(app.state, dir);
  if (!res.ok) return;

  const events = res.events || [];
  const sawSpecial = events.some((e) => e.type === 'stage' || e.type === 'open' || e.type === 'slip');
  let didClick = false;
  for (const event of events) {
    if (event.type === 'click') {
      didClick = true;
      playDialClick();
    } else if (event.type === 'stage') {
      playDialStage();
      vibrate(45);
    } else if (event.type === 'open') {
      playDialOpen();
      vibrate([30, 50, 140]);
    } else if (event.type === 'slip') {
      playDialSlip();
      vibrate(20);
    }
  }
  if (didClick && !sawSpecial) vibrate(8);

  renderAll();
  if (app.state.status === 'open') {
    clearTimeout(app.endTimer);
    app.endTimer = setTimeout(() => showDialResult(), 760);
  }
}

function doRotate(wheel, dir) {
  if (!app.state) return;
  if (app.mode === 'solo') {
    doDialTurn(dir);
    return;
  }
  if (!isMyTurn()) return;
  const res = rotate(app.state, app.viewer, wheel, dir);
  if (!res.ok) {
    toast(res.reason);
    return;
  }
  app.selectedWheel = wheel;
  ensureAudio();
  playClick();
  playEvents(res.events, app.viewer);
  renderAll();
  if (app.mode === 'online') publishAction({ type: 'rotate', wheel, dir });
  afterAction(res.events);
}

function doEndTurn() {
  if (app.mode === 'solo') return;
  if (!app.state || !isMyTurn()) return;
  const res = endTurn(app.state, app.viewer);
  if (!res.ok) {
    toast(res.reason);
    return;
  }
  app.selectedWheel = -1;
  playClick(true);
  if (app.mode === 'online') publishAction({ type: 'endTurn' });
  renderAll();
  if (app.state.phase === 'playing' && app.mode === 'local') {
    showPass();
  }
}

function applyRemoteAction(action) {
  if (!app.state || app.state.phase !== 'playing') return;
  if (action.from === app.viewer) return; // our own echo
  if (action.from !== app.state.turn) return;

  let res = null;
  if (action.type === 'rotate') {
    res = rotate(app.state, action.from, action.wheel, action.dir);
  } else if (action.type === 'endTurn') {
    res = endTurn(app.state, action.from);
  }
  if (!res) return;
  if (!res.ok) {
    // Out of sync — quietly request a fresh state if we are the guest.
    if (app.mode === 'online' && !app.online.host) requestSync();
    return;
  }
  app.selectedWheel = -1;
  if (res.events) playEvents(res.events, action.from);
  renderAll();
  afterAction(res.events || []);
}

function afterAction(events) {
  if (!app.state) return;
  if (app.state.phase === 'over') {
    clearTimeout(app.endTimer);
    app.endTimer = setTimeout(() => showGameOver(), 520);
    return;
  }
  if (app.mode === 'local' && app.state.turn !== app.viewer) {
    // endTurn already shows the pass screen; rotations cannot change the turn.
  }
}

function showPass() {
  const s = app.state;
  const next = s.players[s.turn];
  const color = COLORS[next.colors[0]].hex;
  $('#passTitle').textContent = `${next.name}, you're up`;
  $('#passCopy').textContent = `Hand the device to ${next.name}. ${s.players[other(s.turn)].name}, look away — the other side of the board is private.`;
  $('#revealBtn').textContent = `I'm ${next.name} — show my board`;
  const flourish = $('#passFlourish');
  flourish.style.background = `radial-gradient(circle, ${hexA(color, 0.22)}, transparent 68%)`;
  document.body.classList.add('pass-mode');
  openModal(els.passModal);
}

function revealPass() {
  if (!app.state) return;
  app.viewer = app.state.turn;
  app.selectedWheel = -1;
  document.body.classList.remove('pass-mode');
  closeModal(els.passModal);
  buildBoard(app.viewer);
  renderAll();
}

function showGameOver() {
  if (!app.state || app.state.phase !== 'over') return;
  document.body.classList.remove('pass-mode');
  closeModal(els.passModal);
  const s = app.state;
  const winner = s.players[s.winner];
  const loser = s.players[other(s.winner)];
  const viewerWon = s.winner === app.viewer;

  $('#endEyebrow').textContent = viewerWon ? 'VICTORY' : 'DEFEAT';
  $('#endTitle').textContent = `${winner.name} wins`;
  let reason = '';
  if (s.endDetail?.type === 'completed') {
    reason = `${winner.name} got all ten discs into the tray in numerical order.`;
  } else if (s.endDetail?.type === 'outOfOrder') {
    const d = s.endDetail;
    const cName = COLORS[d.color].name.toLowerCase();
    reason = `${loser.name}'s ${cName} ${d.num} reached the tray before ${cName} ${d.expected}. ${winner.name} takes the win.`;
  } else {
    reason = `${winner.name} wins the race to the bottom.`;
  }
  $('#endReason').textContent = reason;

  const summary = $('#endSummary');
  summary.innerHTML = ['p1', 'p2'].map((pid) => {
    const p = s.players[pid];
    const detail = p.colors.map((c) => {
      const got = Math.min(p.next[c] - 1, 5);
      return `${COLORS[c].name} ${got}/5`;
    }).join(' · ');
    const tag = pid === s.winner ? 'Winner' : 'Defeated';
    return `<div class="summary-card">
      <div class="summary-name">${p.name} · ${tag}</div>
      <div class="summary-detail">${detail}</div>
    </div>`;
  }).join('');

  const isOnline = app.mode === 'online';
  const canRematch = !isOnline || app.online.host;
  $('#rematchBtn').textContent = 'Rematch';
  $('#rematchBtn').classList.toggle('hidden', !canRematch);
  $('#endWaitNote').classList.toggle('hidden', canRematch);
  if (isOnline && !app.online.host) {
    $('#endWaitNote').textContent = 'Waiting for the host to start a rematch…';
  }

  makeConfetti(viewerWon ? winner.colors : []);
  if (viewerWon) playWin(); else playLose();
  openModal(els.endModal);
}

function makeConfetti(colors) {
  const box = $('#endBurst');
  box.innerHTML = '';
  if (!colors.length) return;
  const palette = colors.map((c) => COLORS[c].hex).concat(['#f2c21b', '#f3ede0']);
  for (let i = 0; i < 34; i++) {
    const el = document.createElement('span');
    el.className = 'confetti';
    el.style.left = `${Math.random() * 100}%`;
    el.style.background = palette[i % palette.length];
    el.style.animationDelay = `${Math.random() * 0.9}s`;
    el.style.animationDuration = `${1.9 + Math.random() * 1.5}s`;
    el.style.transform = `rotate(${Math.random() * 180}deg)`;
    box.appendChild(el);
  }
}

function startDialGame() {
  stopOnline();
  const board = app.boardConfig;
  const error = validateDraft(board);
  if (error) {
    toast(`This board cannot be used for The Dial: ${error}`);
    return;
  }

  let state;
  try {
    state = createDial({ board });
  } catch (err) {
    toast(err && err.message ? err.message : 'Could not set the dial.');
    return;
  }

  app.mode = 'solo';
  app.state = state;
  app.viewer = 'p1';
  app.selectedWheel = -1;
  clearTimeout(app.endTimer);
  document.body.classList.remove('pass-mode');
  document.body.classList.add('solo-mode');
  closeModal(els.startModal);
  closeModal(els.passModal);
  closeModal(els.endModal);
  buildBoard('p1');
  renderAll();
  toast('The dial is set. Turn clockwise first — ' + state.steps.length + ' steps.');
}

function showDialResult() {
  const state = app.state;
  if (!state || app.mode !== 'solo' || state.status !== 'open') return;
  const minimum = dialMinimum(state);

  $('#endEyebrow').textContent = DIAL_KICKER;
  $('#endTitle').textContent = 'Safe opened!';
  $('#endReason').textContent = `Opened in ${state.clicks} clicks.`;
  $('#endSummary').innerHTML = `
    <div class="end-stat"><span>Clicks</span><strong>${state.clicks}</strong></div>
    <div class="end-stat"><span>Minimum</span><strong>${minimum}</strong></div>
  `;
  $('#rematchBtn').textContent = 'New crack';
  $('#endWaitNote').classList.add('hidden');
  clearTimeout(app.endTimer);
  openModal(els.endModal);
}

function startLocalGame() {
  stopOnline();
  app.mode = 'local';
  document.body.classList.remove('solo-mode');
  app.state = createGame({ first: 'p1', board: app.boardConfig });
  app.viewer = 'p1';
  app.selectedWheel = -1;
  clearTimeout(app.endTimer);
  document.body.classList.remove('pass-mode');
  closeModal(els.startModal);
  closeModal(els.passModal);
  closeModal(els.endModal);
  buildBoard(app.viewer);
  renderAll();
  toast('Player 1 starts. Wheel 1 is the top wheel.');
}

function startOnlineGame({ rematch = false } = {}) {
  app.mode = 'online';
  document.body.classList.remove('solo-mode');
  app.state = createGame({ first: 'p1', board: app.state?.board || app.boardConfig });
  app.viewer = 'p1';
  app.selectedWheel = -1;
  clearTimeout(app.endTimer);
  document.body.classList.remove('pass-mode');
  closeModal(els.passModal);
  closeModal(els.endModal);
  closeModal(els.startModal);
  buildBoard(app.viewer);
  renderAll();
  if (rematch) toast('Rematch started.');
}

function rematch() {
  if (!app.state) return;
  if (app.mode === 'solo') {
    closeModal(els.endModal);
    startDialGame();
    return;
  }
  if (app.mode === 'local') {
    document.body.classList.remove('pass-mode');
    closeModal(els.passModal);
    closeModal(els.endModal);
    app.state = createGame({ first: 'p1', board: app.state?.board || app.boardConfig });
    app.viewer = 'p1';
    app.selectedWheel = -1;
    buildBoard(app.viewer);
    renderAll();
    toast('New game. Player 1 starts.');
    return;
  }
  if (app.mode === 'online' && app.online.host) {
    startOnlineGame({ rematch: true });
    publishSync(true);
  }
}

function goMenu() {
  clearTimeout(app.endTimer);
  document.body.classList.remove('pass-mode');
  document.body.classList.remove('solo-mode');
  closeModal(els.startModal);
  closeModal(els.passModal);
  closeModal(els.endModal);
  closeModal(els.rulesModal);
  closeModal(els.settingsModal);
  stopOnline();
  app.mode = null;
  app.selectedWheel = -1;
  renderNetStatus();
  resetLobbyUI();
  showModeGrid();
  openModal(els.startModal);
}

/* ============================================================
   Modals
   ============================================================ */

function openModal(el) {
  if (!el) return;
  el.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeModal(el) {
  if (!el) return;
  el.classList.add('hidden');
  if (!$('.modal:not(.hidden)')) document.body.style.overflow = '';
}

function anyModalOpen() {
  return !!$('.modal:not(.hidden)');
}

/* ============================================================
   LANPub / online play
   ============================================================ */

const CHANNEL_PREFIX = 'safecracker-v1-';

function getClientId() {
  let id = sessionStorage.getItem('safecracker.clientId');
  if (!id) {
    id = (crypto.randomUUID && crypto.randomUUID()) || `c-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
    sessionStorage.setItem('safecracker.clientId', id);
  }
  return id;
}

function randomRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  const buf = new Uint32Array(5);
  if (crypto.getRandomValues) crypto.getRandomValues(buf);
  for (let i = 0; i < 5; i++) {
    const n = buf[i] || Math.floor(Math.random() * 0xffffffff);
    out += alphabet[n % alphabet.length];
  }
  return out;
}

function resolveServerUrl() {
  let raw = String(app.settings.serverUrl || '').trim();
  if (!raw) {
    if (location.protocol === 'http:' || location.protocol === 'https:') raw = location.origin;
    else raw = 'http://192.168.43.1:8787';
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  return raw.replace(/\/+$/, '');
}

function serverHelpText() {
  return `Couldn't reach LANPub at ${resolveServerUrl()}. Check the server phone is running, both devices are on the same Wi-Fi, and this address is right in Settings.`;
}

function pub(message) {
  const o = app.online;
  if (!o.pubnub || !o.channel) return;
  o.pubnub.publish(
    { channel: o.channel, message, storeInHistory: false },
    (status) => {
      if (status && status.error) {
        console.warn('LANPub publish error', status);
        if (!o.publishErrorShown) {
          o.publishErrorShown = true;
          toast('Could not send to LANPub. Check that the server phone is still reachable.');
        }
      }
    }
  );
}

function connectServer() {
  const o = app.online;
  const serverUrl = resolveServerUrl();
  let pb;
  try {
    pb = new LanPub({
      serverUrl,
      userId: o.clientId,
      name: o.host ? 'Safe Cracker host' : 'Safe Cracker guest',
      app: 'Safe Cracker'
    });
  } catch (err) {
    setLobbyStatus(err.message || 'That LANPub address is not valid. Check Settings.');
    return;
  }
  o.pubnub = pb;
  o.publishErrorShown = false;

  pb.addListener({
    status: (st) => {
      const cat = st.category || '';
      if (cat === 'PNConnectedCategory' || cat === 'PNReconnectedCategory' || cat === 'PNNetworkUpCategory') {
        const first = !o.connected;
        o.connected = true;
        renderNetStatus();
        if (first) {
          onServerConnected();
        } else if (!o.host) {
          sendHello();
        }
      } else if (cat === 'PNNetworkDownCategory' || cat === 'PNNetworkIssuesCategory' || cat === 'PNDisconnectedCategory' || cat === 'PNUnexpectedDisconnectCategory') {
        o.connected = false;
        renderNetStatus();
        if (st.error) setLobbyStatus(serverHelpText());
        else setLobbyStatus('Connection lost — trying to reconnect…');
      }
    },
    message: (env) => {
      if (env.channel !== o.channel) return;
      handleIncoming(env.message);
    },
    error: (err) => {
      console.warn('LANPub error', err);
    }
  });

  pb.subscribe({
    channels: [o.channel],
    state: { app: 'Safe Cracker', game: 'Safe Cracker', room: o.room, seat: o.seat, status: o.host ? 'hosting' : 'joining' }
  });
  setLobbyStatus(`Connecting to LANPub at ${serverUrl}…`);
}

function onServerConnected() {
  const o = app.online;
  if (!o.host) {
    sendHello();
    clearInterval(o.helloInterval);
    let attempts = 0;
    o.helloInterval = setInterval(() => {
      if (!app.online.pubnub || app.mode !== 'online' || app.online.stateReceived) {
        clearInterval(app.online.helloInterval);
        return;
      }
      attempts++;
      sendHello();
      if (attempts > 8) {
        clearInterval(app.online.helloInterval);
        setLobbyStatus('Still looking for the host. Check the room code, or ask them to create a fresh room.');
      }
    }, 2000);
  } else {
    setLobbyStatus('Connected. Waiting for Player 2…');
    if (o.guestPresent) publishSync();
  }
}

function sendHello() {
  pub({
    kind: 'hello',
    v: 1,
    room: app.online.room,
    clientId: app.online.clientId
  });
}

/* Lets the LANPub dashboard (and anything else watching presence) show whether
   a room is still waiting for an opponent or already in play. */
function setServerPresence(status) {
  const o = app.online;
  if (!o.pubnub || !o.channel) return;
  o.pubnub.setState({
    channel: o.channel,
    state: { app: 'Safe Cracker', game: 'Safe Cracker', room: o.room, seat: o.seat, status }
  });
}

function publishAction(action) {
  if (app.mode !== 'online' || !app.online.pubnub) return;
  const o = app.online;
  const id = `${o.clientId}:${++o.seq}`;
  o.seen.add(id);
  pub({
    kind: 'action',
    v: 1,
    room: o.room,
    id,
    from: app.viewer,
    clientId: o.clientId,
    ...action
  });
}

function publishSync(rematch = false) {
  if (!app.online.host || !app.state) return;
  pub({
    kind: 'sync',
    v: 1,
    room: app.online.room,
    hostClientId: app.online.clientId,
    rematch,
    state: app.state
  });
}

function requestSync() {
  if (!app.mode || app.mode !== 'online' || app.online.host) return;
  sendHello();
}

function handleIncoming(msg) {
  if (!msg || typeof msg !== 'object') return;
  const o = app.online;
  if (msg.room && msg.room !== o.room) return;
  if (msg.clientId && msg.clientId === o.clientId) return;

  if (msg.kind === 'hello') {
    if (!o.host) return;
    if (o.peerClientId && o.peerClientId !== msg.clientId && o.guestPresent) {
      if (app.state && app.state.actionCount > 0 && app.state.phase === 'playing') {
        pub({ kind: 'full', v: 1, room: o.room, target: msg.clientId });
        return;
      }
    }
    o.peerClientId = msg.clientId;
    o.guestPresent = true;
    o.stateReceived = true;
    clearInterval(o.helloInterval);
    closeModal(els.startModal);
    renderNetStatus();
    publishSync();
    setServerPresence('playing');
    if (!app.state) return;
    renderAll();
    toast('Player 2 joined. Game on.');
    return;
  }

  if (msg.kind === 'sync') {
    if (o.host) return;
    if (msg.hostClientId) o.peerClientId = msg.hostClientId;
    if (!msg.state) return;
    o.stateReceived = true;
    o.connected = true;
    clearInterval(o.helloInterval);
    app.mode = 'online';
    app.state = msg.state;
    app.viewer = 'p2';
    app.selectedWheel = -1;
    document.body.classList.remove('pass-mode');
    closeModal(els.passModal);
    closeModal(els.startModal);
    lobbyEls.lobbyWait.classList.add('hidden');
    if (!app.boardSide || app.boardSide !== 'p2') buildBoard('p2');
    renderAll();
    renderNetStatus();
    setServerPresence('playing');
    if (!msg.rematch) {
      toast('Connected. You are on the far side of the board.');
    } else {
      closeModal(els.endModal);
      toast('Rematch started by the host.');
    }
    return;
  }

  if (msg.kind === 'full') {
    if (msg.target && msg.target !== o.clientId) return;
    stopOnline();
    app.mode = null;
    renderNetStatus();
    resetLobbyUI();
    openModal(els.startModal);
    toast('That room already has two players.');
    return;
  }

  if (msg.kind === 'bye') {
    if (msg.clientId !== o.peerClientId) return;
    toast('Your opponent left the room.');
    o.guestPresent = false;
    o.peerClientId = null;
    if (o.host) setServerPresence('waiting');
    return;
  }

  if (msg.kind === 'action') {
    if (!app.state) return;
    if (msg.clientId !== o.peerClientId) return;
    if (msg.id && o.seen.has(msg.id)) return;
    if (msg.id) o.seen.add(msg.id);
    applyRemoteAction(msg);
  }
}

function createRoom() {
  stopOnline();
  const room = randomRoomCode();
  const o = app.online;
  o.clientId = getClientId();
  o.host = true;
  o.seat = 'p1';
  o.room = room;
  o.channel = CHANNEL_PREFIX + room;
  o.connected = false;
  o.guestPresent = false;
  o.stateReceived = false;
  o.seen.clear();
  o.seq = 0;
  app.mode = 'online';
  document.body.classList.remove('solo-mode');
  app.state = createGame({ first: 'p1', board: app.boardConfig });
  app.viewer = 'p1';
  app.selectedWheel = -1;
  closeModal(els.endModal);
  buildBoard('p1');
  renderAll();
  showLobbyWait(true, room);
  connectServer();
  renderNetStatus();
}

function joinRoom(codeRaw) {
  const room = String(codeRaw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (room.length < 4) {
    toast('Enter a 4–6 character room code.');
    return;
  }
  stopOnline();
  const o = app.online;
  o.clientId = getClientId();
  o.host = false;
  o.seat = 'p2';
  o.room = room;
  o.channel = CHANNEL_PREFIX + room;
  o.connected = false;
  o.guestPresent = false;
  o.stateReceived = false;
  o.seen.clear();
  o.seq = 0;
  app.mode = 'online';
  app.state = null;
  app.viewer = 'p2';
  closeModal(els.endModal);
  showLobbyWait(false, room);
  connectServer();
  renderNetStatus();
}

function stopOnline() {
  const o = app.online;
  clearInterval(o.helloInterval);
  if (o.pubnub) {
    try {
      if (o.channel && o.connected) {
        o.pubnub.publish({
          channel: o.channel,
          message: { kind: 'bye', v: 1, room: o.room, clientId: o.clientId },
          storeInHistory: false
        });
      }
      o.pubnub.unsubscribeAll();
      if (o.pubnub.destroy) o.pubnub.destroy();
    } catch (err) {
      console.warn('LANPub shutdown', err);
    }
  }
  o.pubnub = null;
  o.channel = null;
  o.room = null;
  o.seat = null;
  o.host = false;
  o.peerClientId = null;
  o.connected = false;
  o.guestPresent = false;
  o.stateReceived = false;
  o.seen.clear();
  o.seq = 0;
  app.mode = null;
  renderNetStatus();
}

/* -------- lobby UI -------- */

const lobbyEls = {
  modeGrid: $('#modeGrid'),
  onlinePanel: $('#onlinePanel'),
  lobbyWait: $('#lobbyWait'),
  roomCode: $('#roomCodeDisplay'),
  roomHint: $('#roomCodeHint'),
  label: $('#lobbyWaitLabel'),
  status: $('#lobbyStatus'),
  cancel: $('#cancelLobbyBtn'),
  codeInput: $('#roomCodeInput'),
  joinForm: $('#joinForm')
};

function showLobbyWait(host, room) {
  lobbyEls.modeGrid.classList.add('hidden');
  lobbyEls.onlinePanel.classList.add('hidden');
  lobbyEls.lobbyWait.classList.remove('hidden');
  lobbyEls.roomCode.textContent = room;
  lobbyEls.label.textContent = host ? 'Waiting for player 2' : 'Joining room';
  lobbyEls.roomHint.textContent = host
    ? 'Share this code with your opponent, or copy the invite link.'
    : 'Looking for the host on this channel…';
  lobbyEls.status.textContent = 'Connecting to LANPub…';
  els.startModal.classList.remove('hidden');
  activateRoomCodeCopy();
}

function setLobbyStatus(text) {
  if (lobbyEls.status) lobbyEls.status.textContent = text;
}

function resetLobbyUI() {
  lobbyEls.modeGrid.classList.remove('hidden');
  lobbyEls.onlinePanel.classList.add('hidden');
  lobbyEls.lobbyWait.classList.add('hidden');
  lobbyEls.roomCode.textContent = '----';
  lobbyEls.codeInput.value = '';
  closeModal(els.startModal);
  openModal(els.startModal);
}

function showOnlinePanel() {
  lobbyEls.modeGrid.classList.add('hidden');
  lobbyEls.onlinePanel.classList.remove('hidden');
  lobbyEls.lobbyWait.classList.add('hidden');
  const params = new URLSearchParams(location.search);
  const room = (params.get('room') || '').toUpperCase();
  if (room) lobbyEls.codeInput.value = room;
  setTimeout(() => {
    if (room) lobbyEls.codeInput.focus(); else $('#createRoomBtn').focus();
  }, 30);
}

function showModeGrid() {
  lobbyEls.modeGrid.classList.remove('hidden');
  lobbyEls.onlinePanel.classList.add('hidden');
  lobbyEls.lobbyWait.classList.add('hidden');
}

function cancelLobby() {
  stopOnline();
  document.body.classList.remove('pass-mode');
  app.mode = null;
  app.state = createGame({ seed: 42, board: app.boardConfig });
  app.viewer = 'p1';
  app.selectedWheel = -1;
  buildBoard('p1');
  renderAll();
  showModeGrid();
}

function activateRoomCodeCopy() {
  lobbyEls.roomCode.onclick = () => copyText(lobbyEls.roomCode.textContent, 'Room code copied.');
}

function copyText(text, message) {
  const done = () => toast(message);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch { /* ignore */ }
  ta.remove();
  done();
}

/* ============================================================
   Settings / sound UI
   ============================================================ */

const SETTINGS_KEY = 'safecracker.settings.v1';
const BOARD_KEY = 'safecracker.board.v1';

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (typeof parsed.sound === 'boolean') app.settings.sound = parsed.sound;
      if (typeof parsed.serverUrl === 'string') app.settings.serverUrl = parsed.serverUrl;
    }
  } catch (err) {
    console.warn('Could not load settings', err);
  }
}

function persistSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      sound: app.settings.sound,
      serverUrl: app.settings.serverUrl
    }));
  } catch (err) {
    console.warn('Could not store settings', err);
  }
}

function updateSoundUI() {
  document.body.classList.toggle('muted', !app.settings.sound);
  const btn = $('#soundBtn');
  btn.setAttribute('aria-pressed', String(app.settings.sound));
  btn.title = app.settings.sound ? 'Sound on' : 'Sound off';
  const toggle = $('#soundToggle');
  if (toggle) toggle.checked = app.settings.sound;
}

function setSound(enabled, persist = true) {
  app.settings.sound = !!enabled;
  if (persist) persistSettings();
  updateSoundUI();
  if (app.settings.sound) {
    ensureAudio();
    playClick(true);
  }
}

function openSettings() {
  $('#serverUrlInput').value = app.settings.serverUrl;
  $('#soundToggle').checked = app.settings.sound;
  $('#keysAppliedNote').textContent = app.mode === 'online'
    ? 'You are online now. A new server address applies after you leave and reconnect.'
    : 'Leave this blank when the game is opened from the LANPub Games page.';
  openModal(els.settingsModal);
}

function saveSettings() {
  const serverUrl = $('#serverUrlInput').value.trim();
  const changed = serverUrl !== app.settings.serverUrl;
  app.settings.serverUrl = serverUrl;
  app.settings.sound = $('#soundToggle').checked;
  persistSettings();
  updateSoundUI();
  closeModal(els.settingsModal);
  toast(changed && app.mode === 'online'
    ? 'Settings saved. Leave and reconnect to use the new server address.'
    : 'Settings saved.');
}

/* ============================================================
   Board designer
   ============================================================ */

function loadBoardConfig() {
  try {
    const raw = localStorage.getItem(BOARD_KEY);
    if (raw) app.boardConfig = normalizeBoard(JSON.parse(raw));
  } catch (err) {
    console.warn('Could not load board design', err);
  }
}

function persistBoardConfig() {
  try {
    localStorage.setItem(BOARD_KEY, JSON.stringify(app.boardConfig));
  } catch (err) {
    console.warn('Could not store board design', err);
  }
}

function angleLabel(a) {
  if (a === 0) return 'Top';
  if (a === 3) return 'Right';
  if (a === 6) return 'Bottom';
  if (a === 9) return 'Left';
  return `${a} · ${a * 30}°`;
}

function angleOptions(selected) {
  return Array.from({ length: STEP_COUNT }, (_, a) => (
    `<option value="${a}" ${a === selected ? 'selected' : ''}>${angleLabel(a)}</option>`
  )).join('');
}

function sourceValue(source) {
  if (!source || source.type === 'none') return 'none';
  if (source.type === 'chute') return 'chute';
  return `x:${source.wheel}:${source.exit}`;
}

function targetValue(target) {
  if (!target || target.type === 'tray') return 'tray';
  return `e:${target.wheel}:${target.entry}`;
}

function sourceOptions(board, selected) {
  const rows = [
    `<option value="none" ${selected === 'none' ? 'selected' : ''}>Unconnected</option>`,
    `<option value="chute" ${selected === 'chute' ? 'selected' : ''}>Top chute</option>`
  ];
  board.wheels.forEach((wheel, wi) => {
    wheel.exits.forEach((exit, xi) => {
      const value = `x:${wi}:${xi}`;
      rows.push(`<option value="${value}" ${selected === value ? 'selected' : ''}>Wheel ${wi + 1} · exit ${xi + 1}</option>`);
    });
  });
  return rows.join('');
}

function targetOptions(board, selected) {
  const rows = [`<option value="tray" ${selected === 'tray' ? 'selected' : ''}>Bottom tray</option>`];
  board.wheels.forEach((wheel, wi) => {
    wheel.entries.forEach((entry, ei) => {
      const value = `e:${wi}:${ei}`;
      rows.push(`<option value="${value}" ${selected === value ? 'selected' : ''}>Wheel ${wi + 1} · entry ${ei + 1}</option>`);
    });
  });
  return rows.join('');
}

function clearEntrySource(entry) {
  entry.source = { type: 'none' };
}

function setEntrySource(board, wi, ei, value) {
  const entry = board.wheels[wi].entries[ei];
  if (entry.source.type === 'exit') {
    const oldExit = board.wheels[entry.source.wheel].exits[entry.source.exit];
    if (oldExit && oldExit.target.type === 'entry'
      && oldExit.target.wheel === wi && oldExit.target.entry === ei) {
      oldExit.target = { type: 'tray' };
    }
  }

  if (value === 'chute') {
    entry.source = { type: 'chute' };
    return;
  }
  if (value === 'none' || !value.startsWith('x:')) {
    entry.source = { type: 'none' };
    return;
  }

  const [, sw, sx] = value.split(':').map((part, i) => (i === 0 ? part : Number(part)));
  const exit = board.wheels[sw].exits[sx];
  if (!exit) {
    entry.source = { type: 'none' };
    return;
  }
  entry.source = { type: 'exit', wheel: sw, exit: sx };
  exit.target = { type: 'entry', wheel: wi, entry: ei };
}

function setExitTarget(board, wi, xi, value) {
  const exit = board.wheels[wi].exits[xi];
  if (exit.target.type === 'entry') {
    const oldEntry = board.wheels[exit.target.wheel].entries[exit.target.entry];
    if (oldEntry && oldEntry.source.type === 'exit'
      && oldEntry.source.wheel === wi && oldEntry.source.exit === xi) {
      clearEntrySource(oldEntry);
    }
  }

  if (value === 'tray' || !value.startsWith('e:')) {
    exit.target = { type: 'tray' };
    return;
  }

  const [, tw, te] = value.split(':').map((part, i) => (i === 0 ? part : Number(part)));
  const targetEntry = board.wheels[tw]?.entries[te];
  if (!targetEntry) {
    exit.target = { type: 'tray' };
    return;
  }
  if (targetEntry.source.type === 'exit') {
    const oldExit = board.wheels[targetEntry.source.wheel].exits[targetEntry.source.exit];
    if (oldExit && oldExit.target.type === 'entry'
      && oldExit.target.wheel === tw && oldExit.target.entry === te) {
      oldExit.target = { type: 'tray' };
    }
  }
  targetEntry.source = { type: 'exit', wheel: wi, exit: xi };
  exit.target = { type: 'entry', wheel: tw, entry: te };
}

function removeEntry(board, wi, ei) {
  const wheel = board.wheels[wi];
  board.wheels.forEach((w, sw) => {
    w.exits.forEach((exit) => {
      if (exit.target.type !== 'entry' || exit.target.wheel !== wi) return;
      if (exit.target.entry === ei) exit.target = { type: 'tray' };
      else if (exit.target.entry > ei) exit.target.entry -= 1;
    });
  });
  wheel.entries.forEach((entry) => {
    if (entry.source.type === 'exit' && entry.source.wheel === wi && entry.source.exit > ei) {
      /* source.exit refers to an exit index, not an entry; nothing to shift. */
    }
  });
  wheel.entries.splice(ei, 1);
}

function removeExit(board, wi, xi) {
  const wheel = board.wheels[wi];
  board.wheels.forEach((w) => {
    w.entries.forEach((entry) => {
      if (entry.source.type !== 'exit' || entry.source.wheel !== wi) return;
      if (entry.source.exit === xi) entry.source = { type: 'none' };
      else if (entry.source.exit > xi) entry.source.exit -= 1;
    });
  });
  wheel.exits.splice(xi, 1);
}

function nextFreeAngle(list, fallback = 0) {
  const used = new Set(list.map((p) => p.angle));
  for (let a = 0; a < STEP_COUNT; a++) if (!used.has(a)) return a;
  return fallback;
}

function addWheel(board) {
  const index = board.wheels.length;
  if (index >= MAX_WHEELS) return -1;
  const prev = board.wheels[index - 1];
  const y = prev ? Math.min(prev.y + prev.radius + 120, 1700) : TOP_Y;
  const x = DESIGN_W / 2 + X_OFFSETS[index % X_OFFSETS.length];
  const wheel = {
    radius: 62,
    notches: 2,
    x,
    y,
    entries: [{ angle: 0, source: prev ? { type: 'exit', wheel: index - 1, exit: 0 } : { type: 'chute' } }],
    exits: [{ angle: 6, target: { type: 'tray' } }]
  };
  if (prev && prev.exits[0]) {
    prev.exits[0].target = { type: 'entry', wheel: index, entry: 0 };
  }
  board.wheels.push(wheel);
  return index;
}

function removeWheel(board, wi) {
  if (board.wheels.length <= 1) return false;
  board.wheels.splice(wi, 1);
  board.wheels.forEach((wheel) => {
    wheel.entries.forEach((entry) => {
      if (entry.source.type !== 'exit') return;
      if (entry.source.wheel === wi) entry.source = { type: 'none' };
      else if (entry.source.wheel > wi) entry.source.wheel -= 1;
    });
    wheel.exits.forEach((exit) => {
      if (exit.target.type !== 'entry') return;
      if (exit.target.wheel === wi) exit.target = { type: 'tray' };
      else if (exit.target.wheel > wi) exit.target.wheel -= 1;
    });
  });
  return true;
}

function validateDraft(board) {
  if (!board.wheels.length) return 'Add at least one wheel.';
  if (board.wheels.length > MAX_WHEELS) return `The board can have at most ${MAX_WHEELS} wheels.`;

  const steps = board.dial && board.dial.steps;
  if (!Array.isArray(steps)) return 'The Dial combination is missing.';
  if (steps.length < DIAL_MIN_STEPS || steps.length > DIAL_MAX_STEPS) {
    return `The Dial needs ${DIAL_MIN_STEPS}–${DIAL_MAX_STEPS} steps.`;
  }
  for (const step of steps) {
    if (!Number.isInteger(step) || step < DIAL_MIN_CLICKS || step > DIAL_MAX_CLICKS) {
      return `Each Dial step must be a whole number from ${DIAL_MIN_CLICKS} to ${DIAL_MAX_CLICKS}.`;
    }
  }

  for (let wi = 0; wi < board.wheels.length; wi++) {
    const wheel = board.wheels[wi];
    if (!wheel.entries.length) return `Wheel ${wi + 1} needs at least one entry.`;
    if (wheel.entries.length > MAX_PORTS) return `Wheel ${wi + 1} can have at most ${MAX_PORTS} entries.`;
    if (!wheel.exits.length) return `Wheel ${wi + 1} needs at least one exit.`;
    if (wheel.exits.length > MAX_PORTS) return `Wheel ${wi + 1} can have at most ${MAX_PORTS} exits.`;

    const notchMax = maxNotchesForRadius(wheel.radius);
    if (!Number.isInteger(wheel.notches) || wheel.notches < 1 || wheel.notches > notchMax) {
      return `Wheel ${wi + 1} can have at most ${notchMax} notches at this size.`;
    }

    const entryAngles = new Set();
    for (const entry of wheel.entries) {
      if (entryAngles.has(entry.angle)) {
        return `Wheel ${wi + 1} has two entries at the same angle. Give each entry its own angle.`;
      }
      entryAngles.add(entry.angle);
    }

    const exitAngles = new Set();
    for (const exit of wheel.exits) {
      if (exitAngles.has(exit.angle)) {
        return `Wheel ${wi + 1} has two exits at the same angle. Give each exit its own angle.`;
      }
      exitAngles.add(exit.angle);
      if (exit.target.type === 'entry') {
        if (exit.target.wheel === wi) {
          return `Wheel ${wi + 1} cannot feed its own entry. Choose another wheel or the tray.`;
        }
        if (!board.wheels[exit.target.wheel]?.entries[exit.target.entry]) {
          return `Wheel ${wi + 1} has an exit pointing at a missing entry.`;
        }
      }
    }
  }

  const chutes = board.wheels.reduce((n, wheel) => (
    n + wheel.entries.filter((entry) => entry.source.type === 'chute').length
  ), 0);
  if (!chutes) return 'Add at least one top chute so the discs have a starting point.';

  const trayExits = board.wheels.reduce((n, wheel) => (
    n + wheel.exits.filter((exit) => exit.target.type === 'tray').length
  ), 0);
  if (!trayExits) return 'At least one exit must lead to the bottom tray.';

  return null;
}

function renderDesignerPreview() {
  const state = app.designer;
  const draft = state?.draft;
  const svg = $('#designerPreview');
  if (!draft || !svg) return;
  const layout = computeLayout(draft, 'p1');
  svg.setAttribute('viewBox', `0 0 ${layout.width} ${layout.height}`);
  const link = state.link;
  const parts = [];

  draft.wheels.forEach((wheel, wi) => {
    wheel.entries.forEach((entry) => {
      if (entry.source.type !== 'chute') return;
      [0, 1].forEach((lane) => {
        parts.push(`<path class="designer-route designer-chute" d="${chutePath(layout, 'p1', wi, entry, lane)}"/>`);
      });
    });
    wheel.exits.forEach((exit, xi) => {
      const linked = link && link.wheel === wi && link.exit === xi;
      if (exit.target.type === 'entry') {
        const targetEntry = draft.wheels[exit.target.wheel].entries[exit.target.entry];
        parts.push(`<path class="designer-route ${linked ? 'is-linked' : ''}" d="${routePath(layout, 'p1', wi, exit, exit.target.wheel, targetEntry)}"/>`);
      } else {
        parts.push(`<path class="designer-route designer-tray-route ${linked ? 'is-linked' : ''}" d="${trayPath(layout, 'p1', wi, exit)}"/>`);
      }
    });
  });

  layout.wheels.forEach((wheel, wi) => {
    const cfg = draft.wheels[wi];
    const active = wi === state.wheel;
    parts.push(`<g class="designer-wheel-handle ${active ? 'active' : ''}" data-drag-wheel="${wi}">`);
    parts.push(`<circle class="designer-wheel" cx="${wheel.x}" cy="${wheel.y}" r="${wheel.r}"/>`);
    /* Notch ticks show where the wheel can hold a disc. */
    notchBaseAngles(cfg.notches).forEach((base) => {
      const inner = polar(wheel.x, wheel.y, Math.max(8, wheel.r * 0.52), base);
      const outer = polar(wheel.x, wheel.y, wheel.r - 2, base);
      parts.push(`<line class="designer-notch" x1="${inner.x.toFixed(1)}" y1="${inner.y.toFixed(1)}" x2="${outer.x.toFixed(1)}" y2="${outer.y.toFixed(1)}"/>`);
    });
    parts.push(`<text class="designer-wheel-label" x="${wheel.x}" y="${wheel.y + 6}" text-anchor="middle">${wi + 1}</text>`);
    parts.push('</g>');
  });

  layout.wheels.forEach((wheel, wi) => {
    draft.wheels[wi].entries.forEach((entry, ei) => {
      const pt = portPoint(wheel, entry.angle, 'p1', 11);
      const armed = link && link.wheel !== wi;
      parts.push([
        `<g class="designer-port designer-entry-port ${armed ? 'is-link-target' : ''}"`,
        ` data-entry-port="${wi}:${ei}" role="button" aria-label="Wheel ${wi + 1} entry ${ei + 1}">`,
        `<circle class="port-hit" cx="${pt.x}" cy="${pt.y}" r="14"/>`,
        `<circle class="port-dot" cx="${pt.x}" cy="${pt.y}" r="6"/>`,
        '</g>'
      ].join(''));
    });
    draft.wheels[wi].exits.forEach((exit, xi) => {
      const pt = portPoint(wheel, exit.angle, 'p1', 11);
      const selected = link && link.wheel === wi && link.exit === xi;
      parts.push([
        `<g class="designer-port designer-exit-port ${selected ? 'is-selected' : ''}"`,
        ` data-exit-port="${wi}:${xi}" role="button" aria-label="Wheel ${wi + 1} exit ${xi + 1}">`,
        `<circle class="port-hit" cx="${pt.x}" cy="${pt.y}" r="14"/>`,
        `<rect class="port-dot" x="${pt.x - 5}" y="${pt.y - 5}" width="10" height="10" transform="rotate(45 ${pt.x} ${pt.y})"/>`,
        '</g>'
      ].join(''));
    });
  });

  svg.innerHTML = parts.join('');
}

function renderDesignerControls() {
  const state = app.designer;
  if (!state) return;
  const board = state.draft;
  state.wheel = clamp(state.wheel, 0, board.wheels.length - 1);
  const wi = state.wheel;
  const wheel = board.wheels[wi];
  const notchMax = maxNotchesForRadius(wheel.radius);
  const link = state.link;

  $('#designerTabs').innerHTML = board.wheels.map((w, i) => (
    `<button type="button" class="designer-tab ${i === wi ? 'active' : ''}" data-wheel-tab="${i}">Wheel ${i + 1}</button>`
  )).join('') + (
    `<button type="button" class="designer-tab designer-add-wheel" data-kind="wheel-add" ${board.wheels.length >= MAX_WHEELS ? 'disabled' : ''} aria-label="Add wheel">+ Wheel</button>`
  );

  const entryRows = wheel.entries.map((entry, ei) => `
    <div class="port-row">
      <span class="port-tag">Entry ${ei + 1}</span>
      <label class="port-field">At
        <select data-kind="entry-angle" data-w="${wi}" data-i="${ei}">${angleOptions(entry.angle)}</select>
      </label>
      <label class="port-field">From
        <select data-kind="entry-source" data-w="${wi}" data-i="${ei}">${sourceOptions(board, sourceValue(entry.source))}</select>
      </label>
      <button type="button" class="port-remove" data-kind="entry-remove" data-w="${wi}" data-i="${ei}" ${wheel.entries.length <= 1 ? 'disabled' : ''} aria-label="Remove entry ${ei + 1}">×</button>
    </div>
  `).join('');

  const exitRows = wheel.exits.map((exit, xi) => `
    <div class="port-row">
      <span class="port-tag port-tag-exit">Exit ${xi + 1}</span>
      <label class="port-field">At
        <select data-kind="exit-angle" data-w="${wi}" data-i="${xi}">${angleOptions(exit.angle)}</select>
      </label>
      <label class="port-field">To
        <select data-kind="exit-target" data-w="${wi}" data-i="${xi}">${targetOptions(board, targetValue(exit.target))}</select>
      </label>
      <button type="button" class="port-remove" data-kind="exit-remove" data-w="${wi}" data-i="${xi}" ${wheel.exits.length <= 1 ? 'disabled' : ''} aria-label="Remove exit ${xi + 1}">×</button>
    </div>
  `).join('');

  const linkHint = link
    ? `<p class="designer-link-hint active">Exit ${link.exit + 1} on wheel ${link.wheel + 1} is selected. Shift-click another wheel's entry to connect it — or click the exit again to cancel.</p>`
    : `<p class="designer-link-hint">Click an exit, then Shift-click an entry to connect them. Click a port and drag it around its wheel to move it.</p>`;

  const dialRows = board.dial.steps.map((step, si) => `
    <div class="port-row">
      <span class="port-tag ${si % 2 === 0 ? '' : 'port-tag-exit'}">${dialDirectionLabel(si)}</span>
      <label class="port-field">Clicks
        <input type="number" class="port-number" data-kind="dial-step" data-i="${si}" min="${DIAL_MIN_CLICKS}" max="${DIAL_MAX_CLICKS}" step="1" value="${step}" />
      </label>
      <button type="button" class="port-remove" data-kind="dial-remove" data-i="${si}" ${board.dial.steps.length <= DIAL_MIN_STEPS ? 'disabled' : ''} aria-label="Remove step ${si + 1}">×</button>
    </div>
  `).join('');

  $('#designerControls').innerHTML = `
    <div class="designer-port-group designer-dial-group">
      <div class="designer-port-head"><h3>The Dial combination</h3><span>${board.dial.steps.length} / ${DIAL_MAX_STEPS}</span></div>
      <p class="designer-help small">Click counts for solo The Dial. It always starts clockwise and alternates direction. Each step counts from where the dial stops.</p>
      ${dialRows}
      <button type="button" class="secondary-btn small designer-add" data-kind="dial-add" ${board.dial.steps.length >= DIAL_MAX_STEPS ? 'disabled' : ''}>+ Add step</button>
    </div>

    <div class="designer-wheel-meta">
      <span>Wheel ${wi + 1} of ${board.wheels.length}</span>
      <button type="button" class="secondary-btn small danger-quiet" data-kind="wheel-remove" data-w="${wi}" ${board.wheels.length <= 1 ? 'disabled' : ''}>Remove wheel</button>
    </div>

    <div class="designer-size-row">
      <label for="designerRadius">Size</label>
      <input id="designerRadius" data-kind="radius" data-w="${wi}" type="range" min="44" max="92" step="1" value="${wheel.radius}" />
      <output id="designerRadiusOut">${wheel.radius}</output>
    </div>

    <div class="designer-size-row">
      <label for="designerNotches">Notches</label>
      <input id="designerNotches" data-kind="notches" data-w="${wi}" type="range" min="1" max="${notchMax}" step="1" value="${wheel.notches}" />
      <output id="designerNotchesOut">${wheel.notches}</output>
    </div>
    <p class="designer-help small notch-hint">Up to ${notchMax} notches fit on this wheel size. Each notch can hold one disc per turn.</p>

    ${linkHint}

    <div class="designer-port-group">
      <div class="designer-port-head"><h3>Entries</h3><span>${wheel.entries.length} / ${MAX_PORTS}</span></div>
      <p class="designer-help small">A disc waits in an entry until one of this wheel's ${wheel.notches} notch${wheel.notches === 1 ? '' : 'es'} lines up with it.</p>
      ${entryRows}
      <button type="button" class="secondary-btn small designer-add" data-kind="entry-add" data-w="${wi}" ${wheel.entries.length >= MAX_PORTS ? 'disabled' : ''}>+ Add entry</button>
    </div>

    <div class="designer-port-group">
      <div class="designer-port-head"><h3>Exits</h3><span>${wheel.exits.length} / ${MAX_PORTS}</span></div>
      <p class="designer-help small">A disc drops from the first exit its notch reaches. Aim for non-crossing routes.</p>
      ${exitRows}
      <button type="button" class="secondary-btn small designer-add" data-kind="exit-add" data-w="${wi}" ${wheel.exits.length >= MAX_PORTS ? 'disabled' : ''}>+ Add exit</button>
    </div>

    <div class="designer-legend">
      <span><i class="legend-dot legend-entry"></i> entry</span>
      <span><i class="legend-dot legend-exit"></i> exit</span>
      <span><i class="legend-line"></i> disc route</span>
      <span><i class="legend-drag"></i> drag to move</span>
    </div>

  `;

  renderDesignerPreview();

  const codeEl = $('#designerCode');
  if (codeEl && document.activeElement !== codeEl) {
    try {
      codeEl.value = encodeBoardCode(normalizeBoard(board));
    } catch (err) {
      codeEl.value = '';
    }
  }

  const error = validateDraft(board);
  const errorEl = $('#designerError');
  errorEl.textContent = error || '';
  errorEl.classList.toggle('hidden', !error);
  $('#designerSaveBtn').disabled = !!error;
}

function openDesigner() {
  app.designer = { draft: cloneBoard(app.boardConfig), wheel: 0, link: null, drag: null };
  renderDesignerControls();
  openModal(els.designerModal);
}

function saveDesigner() {
  const state = app.designer;
  if (!state) return;
  const error = validateDraft(state.draft);
  if (error) {
    toast(error);
    return;
  }
  app.boardConfig = normalizeBoard(state.draft);
  persistBoardConfig();
  closeModal(els.designerModal);

  const liveGame = app.mode && app.state && app.state.phase === 'playing' && app.state.actionCount > 0;
  if (!liveGame && app.mode === 'solo') {
    app.state = createDial({ board: app.boardConfig });
    app.viewer = 'p1';
    app.selectedWheel = -1;
    buildBoard('p1');
    renderAll();
  } else if (!liveGame) {
    const viewer = app.mode === 'online' && app.online.seat === 'p2' ? 'p2' : 'p1';
    app.state = createGame({ seed: app.state?.seed || 424242, board: app.boardConfig });
    app.viewer = viewer;
    app.selectedWheel = -1;
    buildBoard(viewer);
    renderAll();
  }
  toast(liveGame
    ? 'Board design saved. It will be used for the next game.'
    : 'Board design saved.');
}

function copyDesignerCode() {
  const state = app.designer;
  if (!state) return;
  const error = validateDraft(state.draft);
  if (error) {
    toast(`Finish the board before sharing it: ${error}`);
    return;
  }
  const code = encodeBoardCode(normalizeBoard(state.draft));
  const codeEl = $('#designerCode');
  if (codeEl) {
    codeEl.value = code;
    codeEl.focus();
    codeEl.select();
  }
  copyText(code, 'Board code copied. Send it to a friend.');
}

function loadDesignerCode() {
  const state = app.designer;
  if (!state) return;
  const codeEl = $('#designerCode');
  const raw = codeEl ? codeEl.value.trim() : '';
  if (!raw) {
    toast('Paste a board code first.');
    return;
  }
  try {
    state.draft = decodeBoardCode(raw);
    state.wheel = 0;
    state.link = null;
    state.drag = null;
    renderDesignerControls();
    toast('Board code loaded. Save to keep it.');
  } catch (err) {
    toast(err && err.message ? err.message : 'That board code is not valid.');
  }
}

function handleDesignerChange(e) {
  const target = e.target;
  const kind = target.dataset.kind;
  const state = app.designer;
  if (!kind || !state) return;
  const board = state.draft;
  const w = Number(target.dataset.w);
  const i = Number(target.dataset.i);

  if (kind === 'radius') {
    const wheel = board.wheels[w];
    wheel.radius = Number(target.value);
    wheel.notches = Math.min(wheel.notches, maxNotchesForRadius(wheel.radius));
    renderDesignerControls();
    return;
  }
  if (kind === 'notches') {
    const wheel = board.wheels[w];
    wheel.notches = clamp(Number(target.value), 1, maxNotchesForRadius(wheel.radius));
    renderDesignerControls();
    return;
  }
  if (kind === 'dial-step') {
    const value = Number(target.value);
    board.dial.steps[i] = Number.isFinite(value)
      ? clamp(Math.round(value), DIAL_MIN_CLICKS, DIAL_MAX_CLICKS)
      : DIAL_MIN_CLICKS;
    renderDesignerControls();
    return;
  }
  if (kind === 'entry-angle') board.wheels[w].entries[i].angle = Number(target.value);
  if (kind === 'exit-angle') board.wheels[w].exits[i].angle = Number(target.value);
  if (kind === 'entry-source') setEntrySource(board, w, i, target.value);
  if (kind === 'exit-target') setExitTarget(board, w, i, target.value);
  renderDesignerControls();
}

function handleDesignerClick(e) {
  const target = e.target.closest('button');
  if (!target) return;
  const state = app.designer;
  if (!state) return;
  const board = state.draft;

  if (target.dataset.wheelTab !== undefined) {
    state.wheel = Number(target.dataset.wheelTab);
    state.link = null;
    renderDesignerControls();
    return;
  }

  const kind = target.dataset.kind;
  if (!kind) return;
  const w = Number(target.dataset.w);
  const i = Number(target.dataset.i);

  if (kind === 'wheel-add') {
    const index = addWheel(board);
    if (index !== -1) {
      state.wheel = index;
      state.link = null;
    }
  } else if (kind === 'wheel-remove') {
    if (removeWheel(board, w)) {
      state.wheel = clamp(state.wheel, 0, board.wheels.length - 1);
      state.link = null;
    }
  } else if (kind === 'entry-add') {
    const list = board.wheels[w].entries;
    if (list.length < MAX_PORTS) {
      list.push({ angle: nextFreeAngle(list, 0), source: { type: 'none' } });
    }
  } else if (kind === 'exit-add') {
    const list = board.wheels[w].exits;
    if (list.length < MAX_PORTS) {
      list.push({ angle: nextFreeAngle(list, 6), target: { type: 'tray' } });
    }
  } else if (kind === 'entry-remove') {
    if (board.wheels[w].entries.length > 1) removeEntry(board, w, i);
  } else if (kind === 'exit-remove') {
    if (board.wheels[w].exits.length > 1) removeExit(board, w, i);
  } else if (kind === 'dial-add') {
    if (board.dial.steps.length < DIAL_MAX_STEPS) board.dial.steps.push(10);
  } else if (kind === 'dial-remove') {
    if (board.dial.steps.length > DIAL_MIN_STEPS) board.dial.steps.splice(i, 1);
  }
  renderDesignerControls();
}

/* ---------- Drag and connect ---------- */

function designerPoint(svg, e) {
  const pt = svg.createSVGPoint();
  pt.x = e.clientX;
  pt.y = e.clientY;
  const ctm = svg.getScreenCTM();
  if (!ctm) return { x: 0, y: 0 };
  return pt.matrixTransform(ctm.inverse());
}

function designerAngleAt(wheel, point) {
  const dx = point.x - wheel.x;
  const dy = point.y - wheel.y;
  const a = Math.atan2(dx, -dy);
  return mod(Math.round((a / (Math.PI * 2)) * STEP_COUNT), STEP_COUNT);
}

function designerPortKey(node, attr) {
  const raw = node.dataset[attr];
  if (!raw) return null;
  const [wi, pi] = raw.split(':').map(Number);
  return { wi, pi };
}

function handleDesignerPointerDown(e) {
  const state = app.designer;
  const svg = $('#designerPreview');
  if (!state || !svg || e.button !== 0) return;
  const point = designerPoint(svg, e);

  const entryNode = e.target.closest('[data-entry-port]');
  const exitNode = e.target.closest('[data-exit-port]');
  const wheelNode = e.target.closest('[data-drag-wheel]');

  if (entryNode) {
    const key = designerPortKey(entryNode, 'entryPort');
    const wheel = state.draft.wheels[key.wi];
    if (state.link && e.shiftKey) {
      if (state.link.wheel === key.wi) {
        toast('An exit cannot feed an entry on its own wheel.');
        return;
      }
      setExitTarget(state.draft, state.link.wheel, state.link.exit, `e:${key.wi}:${key.pi}`);
      state.link = null;
      renderDesignerControls();
      return;
    }
    state.wheel = key.wi;
    state.drag = { type: 'entry', wi: key.wi, pi: key.pi, moved: false, start: point, movedDist: 0 };
    svg.setPointerCapture?.(e.pointerId);
    e.preventDefault();
    return;
  }

  if (exitNode) {
    const key = designerPortKey(exitNode, 'exitPort');
    const wheel = state.draft.wheels[key.wi];
    if (state.link && e.shiftKey) {
      state.link = null;
      renderDesignerControls();
      return;
    }
    state.wheel = key.wi;
    state.drag = { type: 'exit', wi: key.wi, pi: key.pi, moved: false, start: point, movedDist: 0 };
    svg.setPointerCapture?.(e.pointerId);
    e.preventDefault();
    return;
  }

  if (wheelNode) {
    const wi = Number(wheelNode.dataset.dragWheel);
    const wheel = state.draft.wheels[wi];
    state.wheel = wi;
    state.link = null;
    state.drag = {
      type: 'wheel', wi,
      offsetX: wheel.x - point.x,
      offsetY: wheel.y - point.y,
      moved: false
    };
    svg.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  }
}

function handleDesignerPointerMove(e) {
  const state = app.designer;
  const svg = $('#designerPreview');
  if (!state || !state.drag || !svg) return;
  const drag = state.drag;
  const point = designerPoint(svg, e);
  const wheel = state.draft.wheels[drag.wi];

  if (drag.type === 'wheel') {
    const nextX = clamp(point.x + drag.offsetX, MIN_WHEEL_X, MAX_WHEEL_X);
    const nextY = clamp(point.y + drag.offsetY, 90, 1900);
    if (Math.abs(nextX - wheel.x) > 0.5 || Math.abs(nextY - wheel.y) > 0.5) drag.moved = true;
    wheel.x = Math.round(nextX);
    wheel.y = Math.round(nextY);
    renderDesignerPreview();
    return;
  }

  const list = drag.type === 'entry' ? wheel.entries : wheel.exits;
  const port = list[drag.pi];
  if (!port) return;
  const angle = designerAngleAt({ x: wheel.x, y: wheel.y }, point);
  if (angle !== port.angle) {
    port.angle = angle;
    drag.moved = true;
    renderDesignerPreview();
  }
}

function handleDesignerPointerUp(e) {
  const state = app.designer;
  const svg = $('#designerPreview');
  if (!state || !state.drag || !svg) return;
  const drag = state.drag;
  svg.releasePointerCapture?.(e.pointerId);

  if (!drag.moved && (drag.type === 'exit' || drag.type === 'entry')) {
    if (drag.type === 'exit') {
      if (state.link && state.link.wheel === drag.wi && state.link.exit === drag.pi) {
        state.link = null;
      } else {
        state.link = { wheel: drag.wi, exit: drag.pi };
      }
      state.drag = null;
      renderDesignerControls();
      return;
    }
    if (drag.type === 'entry' && state.link) {
      if (state.link.wheel === drag.wi) {
        toast('An exit cannot feed an entry on its own wheel.');
        state.drag = null;
        renderDesignerControls();
        return;
      }
      setExitTarget(state.draft, state.link.wheel, state.link.exit, `e:${drag.wi}:${drag.pi}`);
      state.link = null;
      state.drag = null;
      renderDesignerControls();
      return;
    }
  }

  state.drag = null;
  renderDesignerControls();
}

function resetDesigner() {
  if (!app.designer) return;
  app.designer.draft = normalizeBoard(DEFAULT_BOARD);
  app.designer.wheel = 0;
  app.designer.link = null;
  app.designer.drag = null;
  renderDesignerControls();
  toast('Default zigzag restored in the designer. Save to keep it.');
}

/* ============================================================
   Init / wiring
   ============================================================ */

function createPreview() {
  app.mode = null;
  app.state = createGame({ seed: 424242, board: app.boardConfig });
  app.viewer = 'p1';
  app.selectedWheel = -1;
  buildBoard('p1');
  renderAll({ silent: true });
}

function selectedRotate(dir) {
  if (app.mode === 'solo') {
    doDialTurn(dir);
    return;
  }
  if (!isMyTurn()) return;
  const w = selectedWheel();
  if (w < 0) {
    toast('Choose a wheel first.');
    return;
  }
  doRotate(w, dir);
}

function wireUI() {
  $('#localModeBtn').addEventListener('click', startLocalGame);
  $('#onlineModeBtn').addEventListener('click', showOnlinePanel);
  $('#soloModeBtn').addEventListener('click', startDialGame);
  $('#onlineBackBtn').addEventListener('click', showModeGrid);
  $('#soloNewBtn').addEventListener('click', () => {
    if (app.mode === 'solo') startDialGame();
  });
  $('#createRoomBtn').addEventListener('click', createRoom);
  lobbyEls.joinForm.addEventListener('submit', (e) => {
    e.preventDefault();
    joinRoom(lobbyEls.codeInput.value);
  });
  lobbyEls.codeInput.addEventListener('input', () => {
    lobbyEls.codeInput.value = lobbyEls.codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });
  $('#cancelLobbyBtn').addEventListener('click', cancelLobby);
  $('#roomCodeDisplay').addEventListener('click', () => copyText(lobbyEls.roomCode.textContent, 'Room code copied.'));
  $('#copyRoomBtn').addEventListener('click', () => copyText(app.online.room || '', 'Room code copied.'));

  $('#rotateLeft').addEventListener('click', () => selectedRotate(-1));
  $('#rotateRight').addEventListener('click', () => selectedRotate(1));
  $('#endTurnBtn').addEventListener('click', doEndTurn);
  $('#revealBtn').addEventListener('click', revealPass);
  $('#rematchBtn').addEventListener('click', rematch);
  $('#endMenuBtn').addEventListener('click', goMenu);

  $('#rulesBtn').addEventListener('click', () => openModal(els.rulesModal));
  $('#rulesFromStart').addEventListener('click', () => openModal(els.rulesModal));
  $('#settingsBtn').addEventListener('click', openSettings);
  $('#settingsFromStart').addEventListener('click', openSettings);
  $('#openKeysFromLobby').addEventListener('click', openSettings);
  $('#saveSettingsBtn').addEventListener('click', saveSettings);
  $('#boardDesignFromStart').addEventListener('click', openDesigner);
  $('#boardDesignFromSettings').addEventListener('click', openDesigner);
  $('#designerControls').addEventListener('change', handleDesignerChange);
  $('#designerTabs').addEventListener('click', handleDesignerClick);
  $('#designerControls').addEventListener('click', handleDesignerClick);
  $('#designerPreview').addEventListener('pointerdown', handleDesignerPointerDown);
  $('#designerPreview').addEventListener('pointermove', handleDesignerPointerMove);
  $('#designerPreview').addEventListener('pointerup', handleDesignerPointerUp);
  $('#designerPreview').addEventListener('pointercancel', handleDesignerPointerUp);
  $('#designerSaveBtn').addEventListener('click', saveDesigner);
  $('#designerResetBtn').addEventListener('click', resetDesigner);
  $('#designerCopyCodeBtn').addEventListener('click', copyDesignerCode);
  $('#designerLoadCodeBtn').addEventListener('click', loadDesignerCode);
  $('#leaveGameBtn').addEventListener('click', () => {
    if (app.state && app.state.actionCount > 0 && app.state.phase === 'playing') {
      if (!window.confirm('Leave the current game?')) return;
    }
    goMenu();
  });

  $('#soundBtn').addEventListener('click', () => setSound(!app.settings.sound));
  $('#soundToggle').addEventListener('change', (e) => setSound(e.target.checked));

  $$('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(document.getElementById(btn.dataset.close)));
  });

  [els.rulesModal, els.settingsModal, els.designerModal].forEach((modal) => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal(modal);
    });
  });

  $('#brandLink').addEventListener('click', (e) => {
    e.preventDefault();
    if (app.state && app.state.phase === 'playing' && app.state.actionCount > 0) {
      if (!window.confirm('Return to the main menu? The current game will be lost.')) return;
    }
    goMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (anyModalOpen()) {
      if (e.key === 'Escape') {
        if (!els.rulesModal.classList.contains('hidden')) closeModal(els.rulesModal);
        else if (!els.settingsModal.classList.contains('hidden')) closeModal(els.settingsModal);
        else if (!els.designerModal.classList.contains('hidden')) closeModal(els.designerModal);
      }
      return;
    }
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (!app.state) return;

    const digit = /^[0-9]$/.test(e.key) ? Number(e.key) : -1;
    if (digit >= 1 && digit <= 9) {
      e.preventDefault();
      onWheelClick(digit - 1);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      onWheelClick(9);
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      selectedRotate(-1);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      selectedRotate(1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      doEndTurn();
    }
  });

  window.addEventListener('resize', fitBoard);
  if (window.ResizeObserver) {
    new ResizeObserver(fitBoard).observe(els.boardWrap);
  }

  /* Best-effort goodbye so the other player is not left waiting on a closed tab. */
  window.addEventListener('pagehide', () => {
    const o = app.online;
    if (app.mode !== 'online' || !o.pubnub || !o.channel || !o.connected) return;
    try {
      o.pubnub.publish({
        channel: o.channel,
        message: { kind: 'bye', v: 1, room: o.room, clientId: o.clientId },
        storeInHistory: false
      });
    } catch { /* ignore */ }
  });
}

function boot() {
  loadSettings();
  loadBoardConfig();
  app.online.clientId = getClientId();
  updateSoundUI();
  wireUI();
  createPreview();
  document.body.style.overflow = 'hidden';

  const params = new URLSearchParams(location.search);
  const roomFromUrl = (params.get('room') || '').toUpperCase();
  if (roomFromUrl) {
    showOnlinePanel();
    lobbyEls.codeInput.value = roomFromUrl;
  }
  if (params.get('play') === 'local') {
    setTimeout(() => startLocalGame(), 60);
  }

  // Keep the preview scale correct after fonts / layout settle.
  requestAnimationFrame(fitBoard);
  setTimeout(fitBoard, 250);
}

boot();

/* A small debug handle is handy on GitHub Pages and in the console. */
window.safeCracker = {
  get state() { return app.state; },
  get viewer() { return app.viewer; },
  app,
  startLocalGame,
  startDialGame,
  openDesigner,
  createGame,
  rotate,
  endTurn
};
