import { test } from 'node:test';
import assert from 'node:assert/strict';
import { composeT, makeT } from './math3d.js';
import { guideFrame, poseCoverage, poseProblem } from './handEyeGuide.js';

const reference = makeT(0.3, -0.1, 1.6, 0.3, 0.2, 0.1);
const rotate = (rx, ry, rz) => composeT(reference, makeT(rx, ry, rz, 0, 0, 0));
const board = { image_size: [640, 480], corners: [[10, 10], [30, 10], [30, 30], [10, 30]], sharpness: 120 };
const frame = (prev, ms, T = reference, meta = board, poses = []) =>
  guideFrame(prev, meta, { T, ts: ms / 1000 }, poses, ms);

test('tracker checks reject stale, future, uninitialized and malformed readings', () => {
  assert.equal(poseProblem(null, 1200), 'tracker');
  assert.equal(poseProblem({ ts: 1, T: reference }, 1200), null);
  assert.equal(poseProblem({ ts: 1, T: reference }, 1201), 'stale');
  assert.equal(poseProblem({ ts: 1.5, T: reference }, 1200), 'stale');
  for (const T of [[], makeT(0, 0, 0, 0, 0, 0), makeT(NaN, 0, 0, 1, 0, 0),
    makeT(0, 0, 0, 1, 0, 0).map(row => [-row[0], ...row.slice(1)])]) {
    assert.equal(poseProblem({ ts: 1, T }, 1100), 'invalid');
  }
});

test('hand-eye suggests distinct axes in the reference frame before opposite signs', () => {
  const poses = [reference, rotate(0.4, 0, 0)];
  assert.deepEqual(poseCoverage(poses), { covered: new Set(['X+']), next: 'Y' });
  poses.push(rotate(0, -0.4, 0), rotate(0, 0, 0.4));
  assert.deepEqual(poseCoverage(poses), { covered: new Set(['X+', 'Y-', 'Z+']), next: 'X-' });
  poses.push(rotate(-0.4, 0, 0), rotate(0, 0.4, 0), rotate(0, 0, -0.4));
  assert.equal(poseCoverage(poses).next, undefined);
  assert.equal(poseCoverage(poses.slice(0, 1)).covered.size, 0);
});

test('ambiguous half turns and mixed axes do not fill direction indicators', () => {
  const poses = [reference, rotate(Math.PI, 0, 0), rotate(0.5, 0.5, 0)];
  assert.equal(poseCoverage(poses).covered.size, 0);
});

test('a pose must be different from every saved rotation, independent of translation', () => {
  const poses = [reference, rotate(0.5, 0, 0)];
  const translated = composeT(reference, makeT(0, 0, 0, 1, 2, 3));
  assert.equal(frame(null, 0, translated, board, poses).reason, 'axis');
  assert.equal(frame(null, 0, rotate(0.55, 0, 0), board, poses).reason, 'axis');
  assert.equal(frame(null, 0, rotate(0, 0.5, 0), board, poses).reason, 'hold');
});

test('capture needs 500 ms of stable board and tracker readings', () => {
  const started = frame(null, 0);
  const held = frame(started, 250);
  assert.equal(frame(held, 499).reason, 'hold');
  assert.equal(frame(held, 500).reason, 'ready');
  assert.equal(frame(started, 501).dwell, 0);
  assert.equal(frame(held, 500, rotate(0.05, 0, 0)).dwell, 0);
  const moved = { ...board, corners: board.corners.map(([x, y]) => [x + 10, y]) };
  assert.equal(frame(held, 500, reference, moved).dwell, 0);
});

test('losing the tracker, board or focus breaks an ongoing hold', () => {
  const held = frame(null, 0);
  assert.equal(guideFrame(held, board, null, [], 250).reason, 'tracker');
  const blurry = frame(held, 250, reference, { ...board, sharpness: 15 });
  assert.equal(blurry.reason, 'blurry');
  assert.equal(frame(blurry, 500).dwell, 0);
  assert.equal(frame(held, 250, reference, { ...board, corners: [] }).reason, 'board');
});
