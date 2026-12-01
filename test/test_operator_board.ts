// test/test_operator_board.ts
// Tests for bot operator board decoding and column selection:
// 1. Packed board decoding matches contract layout (boardA in bits 0-41, boardB in bits 42-83)
// 2. Bot selects a legal column using minimax on decoded board
// 3. Simulates active game with human move at col 0, bot answers with legal column (col 3)
// 4. Verifies multiple board scenarios (blocking opponent winning moves, taking immediate winning moves)

import assert from 'assert';
import { selectBotMove, getLegalColumns } from '../bot/minimax.ts';
import { cellIndex, COLS, ROWS, applyMove, checkWin } from '../engine/connect4.ts';

console.log('======================================================================');
console.log('Running Bot Operator Board Decoding & Engine Move Selection Tests');
console.log('======================================================================');

const BOARD_MASK = (1n << 42n) - 1n;

function decodePackedBoard(packed: bigint): { boardA: bigint; boardB: bigint } {
  const boardA = packed & BOARD_MASK;
  const boardB = (packed >> 42n) & BOARD_MASK;
  return { boardA, boardB };
}

function encodePackedBoard(boardA: bigint, boardB: bigint): bigint {
  return (boardA & BOARD_MASK) | ((boardB & BOARD_MASK) << 42n);
}

// Test 1: Bit layout encoding and decoding round-trip
console.log('Test 1: Assert packed board layout matches contract specification (BOARD_MASK = 42 bits)');
{
  const boardA = 0x123456789an & BOARD_MASK;
  const boardB = 0x9876543210n & BOARD_MASK;
  const packed = encodePackedBoard(boardA, boardB);
  const decoded = decodePackedBoard(packed);

  assert.strictEqual(decoded.boardA, boardA, 'boardA (Player 0 / Human) must match bits 0-41');
  assert.strictEqual(decoded.boardB, boardB, 'boardB (Player 1 / Bot) must match bits 42-83');
  console.log('  PASS: Board packing and bitmask decoding are exact.');
}

// Test 2: Live Game 0 scenario (Human played column 0 -> board = 0x1, turn = 1, status = 0)
console.log('Test 2: Decode live Game 0 board (board = 0x1) and pick legal bot move');
{
  const livePackedBoard = 1n; // Column 0, row 0 has stone for Human (A)
  const { boardA, boardB } = decodePackedBoard(livePackedBoard);

  assert.strictEqual(boardA, 1n);
  assert.strictEqual(boardB, 0n);

  const legalCols = getLegalColumns(boardA, boardB);
  assert.strictEqual(legalCols.length, 7, 'All 7 columns should be legal initially');

  const chosenCol = selectBotMove(boardA, boardB, 1, 'medium');
  console.log(`  Live Game 0: Bot chose column ${chosenCol}`);

  assert.ok(legalCols.includes(chosenCol), `Chosen column ${chosenCol} must be in legal columns`);
  assert.strictEqual(chosenCol, 3, 'Minimax prefers central column 3 for first response');
  console.log('  PASS: Bot picks legal and optimal central column for Game 0.');
}

// Test 3: Bot blocks human winning threat
console.log('Test 3: Bot recognizes and blocks human 3-in-a-row winning threat');
{
  // Human has row 0, cols 0, 1, 2. Col 3 is open.
  let boardA = 0n;
  let boardB = 0n;
  boardA |= 1n << BigInt(cellIndex(0, 0));
  boardA |= 1n << BigInt(cellIndex(1, 0));
  boardA |= 1n << BigInt(cellIndex(2, 0));

  // Bot has pieces in row 1 or other cols
  boardB |= 1n << BigInt(cellIndex(0, 1));
  boardB |= 1n << BigInt(cellIndex(1, 1));

  const packed = encodePackedBoard(boardA, boardB);
  const decoded = decodePackedBoard(packed);

  const blockCol = selectBotMove(decoded.boardA, decoded.boardB, 1, 'medium');
  assert.strictEqual(blockCol, 3, `Bot must play col 3 to block human horizontal win, but played ${blockCol}`);
  console.log('  PASS: Bot correctly blocked opponent win.');
}

// Test 4: Bot seizes immediate winning move
console.log('Test 4: Bot seizes immediate winning move when available');
{
  // Bot has row 0, cols 2, 3, 4. Col 5 is open.
  let boardA = 0n;
  let boardB = 0n;
  boardA |= 1n << BigInt(cellIndex(0, 0));
  boardA |= 1n << BigInt(cellIndex(1, 0));
  boardA |= 1n << BigInt(cellIndex(6, 0));

  boardB |= 1n << BigInt(cellIndex(2, 0));
  boardB |= 1n << BigInt(cellIndex(3, 0));
  boardB |= 1n << BigInt(cellIndex(4, 0));

  const packed = encodePackedBoard(boardA, boardB);
  const decoded = decodePackedBoard(packed);

  const winCol = selectBotMove(decoded.boardA, decoded.boardB, 1, 'medium');
  // Either col 1 or col 5 completes 4 in a row
  assert.ok(winCol === 1 || winCol === 5, `Bot must play col 1 or 5 to win, chose ${winCol}`);

  // Apply the move and verify win
  const res = applyMove(decoded.boardA, decoded.boardB, winCol, 1);
  assert.ok(res.win, 'Applying the move must produce a win for the bot');
  console.log(`  PASS: Bot seized immediate winning move at column ${winCol}.`);
}

console.log('----------------------------------------------------------------------');
console.log('ALL BOT OPERATOR BOARD DECODING & SELECTION TESTS PASSED.');
console.log('======================================================================\n');
