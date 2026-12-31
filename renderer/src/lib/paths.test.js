import assert from 'node:assert/strict';
import { test } from 'node:test';
import { basename, childPath } from './paths.js';

test('hand-eye pose keys use just the image filename on every platform', () => {
  for (const dir of ['/data/标定', 'D:\\data\\标定', '\\\\server\\share', 'D:\\mixed/paths']) {
    assert.equal(basename(childPath(dir, '目标 1.jpg')), '目标 1.jpg');
  }
  assert.equal(basename(null), '');
});

test('pose files follow the dataset separator, including drive roots', () => {
  assert.equal(childPath('D:\\', 'poses.json'), 'D:\\poses.json');
  assert.equal(childPath('/data/', 'poses.json'), '/data/poses.json');
  assert.equal(childPath('\\\\server\\share', 'poses.json'), '\\\\server\\share\\poses.json');
});
