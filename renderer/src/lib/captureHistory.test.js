import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushCaptureUndo } from './captureHistory.js';

test('undo restores a dropped image before undoing its capture', () => {
  const stack = [];
  for (const path of ['a.jpg', 'b.jpg', 'c.jpg']) pushCaptureUndo(stack, { kind: 'snap', path });
  pushCaptureUndo(stack, { kind: 'drop', path: 'c.jpg', trashPath: '.trash/c.jpg' });
  assert.equal(stack.pop().kind, 'drop');
  assert.equal(stack.pop().path, 'c.jpg');
  assert.equal(stack.pop().path, 'b.jpg');
});

test('bounded history discards the oldest action', () => {
  const stack = [];
  for (let i = 1; i <= 21; i++) pushCaptureUndo(stack, { kind: 'snap', path: i });
  assert.equal(stack.length, 20);
  assert.equal(stack.pop().path, 21);
  assert.equal(stack[0].path, 2);
});
