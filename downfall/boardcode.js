/*
 * Compact board share codes.
 *
 * A design is bit-packed, checksummed, then written in Crockford base32. The
 * result is short enough to paste into a chat message, for example:
 *
 *   SC-1K2M3-...
 *
 * The format deliberately omits positions that still match the default
 * zigzag, which keeps ordinary designs to roughly 40 characters. Dragged
 * wheels add their coordinates and make the code a little longer.
 */

import {
  normalizeBoard, MIN_WHEELS, MAX_WHEELS, MAX_PORTS, STEP_COUNT,
  DIAL_MIN_STEPS, DIAL_MAX_STEPS, DIAL_MIN_CLICKS, DIAL_MAX_CLICKS
} from './game.js?v=6';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const X_OFFSETS = [0, 92, -70, 54, -74];
const TOP_Y = 214;

const VERSION = 2;
const LEGACY_VERSION = 1;
const MIN_RADIUS = 44;
const MAX_RADIUS = 92;

class BitWriter {
  constructor() {
    this.bits = [];
  }

  write(value, count) {
    const v = Math.max(0, Math.round(value || 0));
    for (let i = count - 1; i >= 0; i--) {
      this.bits.push((v >> i) & 1);
    }
  }
}

class BitReader {
  constructor(bits) {
    this.bits = bits;
    this.pos = 0;
  }

  read(count) {
    let value = 0;
    for (let i = 0; i < count; i++) {
      if (this.pos >= this.bits.length) throw new Error('That board code is incomplete.');
      value = (value << 1) | this.bits[this.pos++];
    }
    return value;
  }

  skip(count) {
    this.pos += count;
    if (this.pos > this.bits.length) throw new Error('That board code is incomplete.');
  }
}

function crc8(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
    }
  }
  return crc;
}

function bitsToBase32(bits) {
  let out = '';
  for (let i = 0; i < bits.length; i += 5) {
    let value = 0;
    for (let j = 0; j < 5; j++) value = (value << 1) | (bits[i + j] || 0);
    out += ALPHABET[value];
  }
  return out;
}

function base32ToBits(text) {
  const bits = [];
  for (const ch of text) {
    const index = ALPHABET.indexOf(ch);
    if (index === -1) throw new Error(`"${ch}" is not a valid board code character.`);
    for (let j = 4; j >= 0; j--) bits.push((index >> j) & 1);
  }
  return bits;
}

function cleanCode(raw) {
  let text = String(raw || '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  /* Common typo fixes before validation. */
  text = text.replace(/[IL]/g, '1').replace(/O/g, '0');
  if (text.startsWith('SC')) text = text.slice(2);
  return text;
}

function defaultPositions(board) {
  const positions = [];
  let autoY = TOP_Y;
  board.wheels.forEach((wheel, i) => {
    if (i > 0) {
      const prev = board.wheels[i - 1];
      autoY += Math.max(108, (prev.radius + wheel.radius) * 0.72 + 34);
    }
    positions.push({
      x: 320 + X_OFFSETS[i % X_OFFSETS.length],
      y: Math.round(autoY)
    });
  });
  return positions;
}

export function encodeBoardCode(rawBoard) {
  const board = normalizeBoard(rawBoard);
  const defaults = defaultPositions(board);
  const writer = new BitWriter();

  writer.write(VERSION, 3);
  writer.write(board.wheels.length, 4);

  board.wheels.forEach((wheel, wi) => {
    const radius = Math.min(MAX_RADIUS, Math.max(MIN_RADIUS, wheel.radius));
    writer.write(radius - MIN_RADIUS, 6);
    writer.write(wheel.notches - 1, 3);

    const def = defaults[wi];
    const customPos = wheel.x !== def.x || wheel.y !== def.y;
    writer.write(customPos ? 1 : 0, 1);
    if (customPos) {
      writer.write(wheel.x, 10);
      writer.write(wheel.y, 12);
    }

    writer.write(wheel.entries.length, 3);
    writer.write(wheel.exits.length, 3);

    wheel.entries.forEach((entry) => {
      writer.write(entry.angle, 4);
      const source = entry.source || { type: 'none' };
      if (source.type === 'chute') {
        writer.write(1, 2);
      } else if (source.type === 'exit') {
        writer.write(2, 2);
        const prev = source.wheel === wi - 1;
        writer.write(prev ? 1 : 0, 1);
        writer.write(source.exit, 3);
        if (!prev) writer.write(source.wheel, 4);
      } else {
        writer.write(0, 2);
      }
    });

    wheel.exits.forEach((exit) => {
      writer.write(exit.angle, 4);
      const target = exit.target || { type: 'tray' };
      if (target.type === 'entry') {
        writer.write(1, 1);
        const next = target.wheel === wi + 1;
        writer.write(next ? 1 : 0, 1);
        writer.write(target.entry, 3);
        if (!next) writer.write(target.wheel, 4);
      } else {
        writer.write(0, 1);
      }
    });
  });

  /* Dial combination: 3–5 steps, each 1–99 clicks. Directions alternate. */
  writer.write(board.dial.steps.length - DIAL_MIN_STEPS, 2);
  board.dial.steps.forEach((step) => {
    writer.write(step - DIAL_MIN_CLICKS, 7);
  });

  /* Pad the payload to a byte boundary, then append an 8-bit checksum. */
  const payloadBits = writer.bits.length;
  while (writer.bits.length % 8 !== 0) writer.bits.push(0);
  const bytes = [];
  for (let i = 0; i < writer.bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | writer.bits[i + j];
    bytes.push(byte);
  }
  const checksum = crc8(bytes);
  for (let i = 7; i >= 0; i--) writer.bits.push((checksum >> i) & 1);

  const body = bitsToBase32(writer.bits);
  return `SC-${body.replace(/(.{5})(?=.)/g, '$1-')}`;
}

export function decodeBoardCode(raw) {
  const text = cleanCode(raw);
  if (!text) throw new Error('Enter a board code first.');

  const bits = base32ToBits(text);
  const reader = new BitReader(bits);

  const version = reader.read(3);
  if (version !== VERSION && version !== LEGACY_VERSION) {
    throw new Error('That board code is from an unsupported version.');
  }

  const count = reader.read(4);
  if (count < MIN_WHEELS || count > MAX_WHEELS) throw new Error('That board code has an invalid wheel count.');

  const wheels = [];
  let autoY = TOP_Y;
  let prevRadius = 0;

  for (let wi = 0; wi < count; wi++) {
    const radius = reader.read(6) + MIN_RADIUS;
    if (wi > 0) autoY += Math.max(108, (prevRadius + radius) * 0.72 + 34);
    prevRadius = radius;

    const notches = reader.read(3) + 1;
    const customPos = reader.read(1) === 1;
    const x = customPos ? reader.read(10) : 320 + X_OFFSETS[wi % X_OFFSETS.length];
    const y = customPos ? reader.read(12) : autoY;

    const entryCount = reader.read(3);
    const exitCount = reader.read(3);
    if (entryCount < 1 || entryCount > MAX_PORTS) throw new Error('That board code has an invalid entry count.');
    if (exitCount < 1 || exitCount > MAX_PORTS) throw new Error('That board code has an invalid exit count.');

    const entries = [];
    for (let ei = 0; ei < entryCount; ei++) {
      const angle = reader.read(4);
      if (angle >= STEP_COUNT) throw new Error('That board code has an invalid entry angle.');
      const type = reader.read(2);
      let source;
      if (type === 1) {
        source = { type: 'chute' };
      } else if (type === 2) {
        const prev = reader.read(1) === 1;
        const exit = reader.read(3);
        const wheel = prev ? wi - 1 : reader.read(4);
        source = { type: 'exit', wheel, exit };
      } else {
        source = { type: 'none' };
      }
      entries.push({ angle, source });
    }

    const exits = [];
    for (let xi = 0; xi < exitCount; xi++) {
      const angle = reader.read(4);
      if (angle >= STEP_COUNT) throw new Error('That board code has an invalid exit angle.');
      const toEntry = reader.read(1) === 1;
      let target;
      if (toEntry) {
        const next = reader.read(1) === 1;
        const entry = reader.read(3);
        const wheel = next ? wi + 1 : reader.read(4);
        target = { type: 'entry', wheel, entry };
      } else {
        target = { type: 'tray' };
      }
      exits.push({ angle, target });
    }

    wheels.push({ radius, notches, x, y, entries, exits });
  }

  let dial = null;
  if (version >= 2) {
    const stepCount = reader.read(2) + DIAL_MIN_STEPS;
    if (stepCount < DIAL_MIN_STEPS || stepCount > DIAL_MAX_STEPS) {
      throw new Error('That board code has an invalid Dial combination.');
    }
    const steps = [];
    for (let i = 0; i < stepCount; i++) {
      const step = reader.read(7) + DIAL_MIN_CLICKS;
      if (step < DIAL_MIN_CLICKS || step > DIAL_MAX_CLICKS) {
        throw new Error('That board code has an invalid Dial step.');
      }
      steps.push(step);
    }
    dial = { steps };
  }

  /* Verify the checksum over the byte-aligned payload. */
  const payloadBits = reader.pos;
  const payloadBytes = Math.ceil(payloadBits / 8);
  if (bits.length < payloadBytes * 8 + 8) throw new Error('That board code is incomplete.');
  const bytes = [];
  for (let i = 0; i < payloadBytes * 8; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    bytes.push(byte);
  }
  reader.skip(payloadBytes * 8 - payloadBits);
  const checksum = reader.read(8);
  if (checksum !== crc8(bytes)) throw new Error('That board code looks mistyped. Check it and try again.');

  return normalizeBoard({ wheels, dial: dial || undefined });
}
