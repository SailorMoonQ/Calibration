import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promptClip } from './promptClip.js';

test('dedicated Mandarin hand-eye and lens prompts take priority over generic clips', () => {
  const clips = {
    '../assets/voice/zh/captured.mp3': 'capture',
    '../assets/voice/zh/tiltHint.mp3': 'tilt',
  };
  for (const name of ['pair', 'axis', 'roll', 'frontal']) {
    assert.equal(promptClip(clips, 'zh', name), name === 'pair' ? 'capture' : 'tilt');
    clips[`../assets/voice/zh/${name}.mp3`] = name;
    assert.equal(promptClip(clips, 'zh', name), name);
  }
});

test('missing recordings never switch languages', () => {
  const clips = { '../assets/voice/en/board.mp3': 'english' };
  assert.equal(promptClip(clips, 'en', 'board'), 'english');
  assert.equal(promptClip(clips, 'zh', 'board'), undefined);
  assert.equal(promptClip(clips, 'zh', 'tracker'), undefined);
});
