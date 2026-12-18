const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../openrelife/static/agent-gestures.js'), 'utf8'), context);

function recognizer() {
  const moves = [];
  const handle = context.window.openrelifeInspectorGesture(delta => moves.push(delta));
  const wheel = (timeStamp, deltaX, deltaY = 0, options = {}) =>
    handle({ timeStamp, deltaX, deltaY, deltaMode: 0, ...options });
  return { wheel, moves };
}

test('A trackpad flick and its long momentum tail move once, including large accelerating samples', () => {
  const { wheel, moves } = recognizer();
  assert.equal(wheel(0, -16), true);
  assert.deepEqual(moves, []);
  wheel(8, -40); wheel(16, -200);
  const tail = [-151, -120, -99, -86, -72, -65, -44, -33, -29, -23, -18, -13, -9, -6, -8, -4, -3, -2, -1];
  tail.forEach((value, i) => wheel(24 + i * 16, value));
  assert.deepEqual(moves, [-1]);
});

test('Fresh bursts, pixel wheel notches and renewed acceleration can move again in under 180 ms', () => {
  const { wheel, moves } = recognizer();
  wheel(0, 40);
  wheel(100, 54);
  wheel(112, 23); wheel(128, 9); wheel(144, 4);
  wheel(156, 16); wheel(171, 24);
  assert.deepEqual(moves, [1, 1, 1]);
  wheel(300, 100); wheel(352, 100); wheel(402, 100);
  assert.deepEqual(moves, [1, 1, 1, 1, 1, 1]);
});

test('Fast reversals work without leaking direction changes from low-amplitude jitter', () => {
  const { wheel, moves } = recognizer();
  wheel(0, 48); wheel(8, -2); wheel(16, 43);
  assert.deepEqual(moves, [1]);
  wheel(24, -16); wheel(32, -20); wheel(40, 50); wheel(48, -44);
  assert.deepEqual(moves, [1, -1, 1, -1]);
});

test('Vertical and zoom gestures pass through, while near-horizontal diagonals accumulate', () => {
  const { wheel, moves } = recognizer();
  assert.equal(wheel(0, -10, 30), false);
  assert.equal(wheel(2, 0, 90), false);
  assert.equal(wheel(4, 90, 0, { ctrlKey: true }), false);
  assert.equal(wheel(6, 90, 0, { metaKey: true }), false);
  assert.equal(wheel(8, 17, 18), true);
  assert.equal(wheel(24, 17, 20), true);
  assert.deepEqual(moves, [1]);
});

test('Line and page steps are discrete and Shift accepts either browser axis', () => {
  const { wheel, moves } = recognizer();
  wheel(0, -1, 0, { deltaMode: 1 });
  wheel(10, -3, 0, { deltaMode: 1 });
  wheel(20, 1, 0, { deltaMode: 2 });
  wheel(30, 0, 1, { deltaMode: 1, shiftKey: true });
  wheel(40, 1, -100, { shiftKey: true });
  wheel(80, 100, 0, { shiftKey: true });
  assert.deepEqual(moves, [-1, -1, 1, 1, -1, 1]);
});

test('Interrupted sub-threshold motion and separate openings never share travel', () => {
  const a = recognizer(), b = recognizer();
  a.wheel(0, 20); a.wheel(120, 20);
  b.wheel(130, 20);
  assert.deepEqual(a.moves, []);
  assert.deepEqual(b.moves, []);
  a.wheel(140, -16); a.wheel(148, -18);
  assert.deepEqual(a.moves, [-1]);
  assert.deepEqual(b.moves, []);
});
