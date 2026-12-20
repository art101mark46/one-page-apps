/*
 * The Dial — pure logic, no DOM.
 *
 * A single 100-position safe dial. The player turns it clockwise or
 * anticlockwise; the combination is a list of click counts that start
 * clockwise and alternate direction. Each step counts from the current
 * dial position, and turning the wrong way resets only the current step.
 */

import { DIAL_POSITIONS, normalizeDial, mod } from './game.js?v=6';

export const DIAL_KICKER = 'SOLO · THE DIAL';
export const DIAL_LABEL = 'The Dial';
export const DIAL_POSITION_DEGREES = 360 / DIAL_POSITIONS;

export function dialDirection(index) {
  return index % 2 === 0 ? 1 : -1;
}

export function dialDirectionLabel(index) {
  return dialDirection(index) === 1 ? 'CW' : 'CCW';
}

export function createDial({ board, steps } = {}) {
  const source = steps ? { steps } : board && board.dial;
  const combo = normalizeDial(source);
  return {
    dial: true,
    steps: combo.steps,
    position: 0,
    angle: 0,
    stageIndex: 0,
    stageProgress: 0,
    clicks: 0,
    status: 'closed'
  };
}

export function dialMinimum(state) {
  return state ? state.steps.reduce((sum, step) => sum + step, 0) : 0;
}

export function dialStage(state) {
  return state && state.status === 'closed'
    ? {
      index: state.stageIndex,
      direction: dialDirection(state.stageIndex),
      label: dialDirectionLabel(state.stageIndex)
    }
    : null;
}

export function dialTurn(state, dir) {
  if (!state) return { ok: false, reason: 'The dial is not ready.' };
  if (state.status === 'open') return { ok: false, reason: 'The safe is already open.' };

  const step = dir >= 0 ? 1 : -1;
  state.angle += step;
  state.position = mod(state.position + step, DIAL_POSITIONS);
  state.clicks += 1;

  const events = [{ type: 'click', direction: step }];
  const required = dialDirection(state.stageIndex);

  if (step === required) {
    state.stageProgress += 1;
    if (state.stageProgress >= state.steps[state.stageIndex]) {
      const opened = state.stageIndex >= state.steps.length - 1;
      state.stageProgress = 0;
      if (opened) {
        state.status = 'open';
        events.push({ type: 'open' });
      } else {
        state.stageIndex += 1;
        events.push({ type: 'stage', stage: state.stageIndex - 1 });
      }
    }
  } else if (state.stageProgress > 0) {
    state.stageProgress = 0;
    events.push({ type: 'slip' });
  }

  return { ok: true, events };
}
