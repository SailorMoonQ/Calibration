import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardPayload, restoreBoard, DEFAULT_BOARD_MARKER_M, DEFAULT_CHESS_BOARD } from './board.js';

test('switching from chess to ChArUco includes a valid default marker', () => {
  const board = { ...DEFAULT_CHESS_BOARD, type: 'charuco', dictionary: 'DICT_4X4_50' };
  assert.equal(boardPayload(board).marker, DEFAULT_BOARD_MARKER_M);
  assert.equal(boardPayload(board).dictionary, board.dictionary);
  assert.equal(boardPayload(board).square, board.sq);
});

test('chessboards ignore retained marker sizes', () => {
  assert.equal(boardPayload({ ...DEFAULT_CHESS_BOARD, marker: 0.01 }).marker, null);
});

test('reloading an exported target preserves the physical ChArUco settings', () => {
  const board = { type: 'charuco', cols: 7, rows: 5, sq: 0.025, marker: 0.019, dictionary: 'DICT_4X4_50' };
  assert.deepEqual(restoreBoard(boardPayload(board), DEFAULT_CHESS_BOARD), board);
  assert.equal(restoreBoard(null, DEFAULT_CHESS_BOARD), DEFAULT_CHESS_BOARD);
});
