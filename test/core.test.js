'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  scanLine, ageDays, isStale, parseMaxAge,
} = require('../src/core.js');

// Shared input→output vectors. The Python port (tests/test_core.py) runs the
// exact same table, so both languages are proven to agree byte-for-byte.
//
// Each row: [name, line, tags-or-null, expected {tag,text} | null]
const VECTORS = [
  // --- each comment style fires ---
  ['js line comment', '// TODO: refactor this loop', null, { tag: 'TODO', text: 'refactor this loop' }],
  ['hash comment (py/sh/yaml)', '# FIXME handle empty input', null, { tag: 'FIXME', text: 'handle empty input' }],
  ['block comment open', '/* HACK: works on my machine */', null, { tag: 'HACK', text: 'works on my machine' }],
  ['jsdoc leading star', ' * XXX revisit before launch', null, { tag: 'XXX', text: 'revisit before launch' }],
  ['html comment', '<!-- BUG: layout breaks on Safari -->', null, { tag: 'BUG', text: 'layout breaks on Safari' }],
  ['sql double-dash', '-- TODO add an index here', null, { tag: 'TODO', text: 'add an index here' }],
  ['lisp/ini semicolon', '; FIXME: magic number', null, { tag: 'FIXME', text: 'magic number' }],

  // --- separators & whitespace ---
  ['dash separator', '// TODO - wire up auth', null, { tag: 'TODO', text: 'wire up auth' }],
  ['no separator no text', '# TODO', null, { tag: 'TODO', text: '' }],
  ['extra leading space', '//    HACK   loosen the timeout', null, { tag: 'HACK', text: 'loosen the timeout' }],
  ['indented code keeps text', '    // FIXME: off-by-one', null, { tag: 'FIXME', text: 'off-by-one' }],

  // --- multi-tag line: first marker wins ---
  ['multi-tag first wins', '// TODO then FIXME later', null, { tag: 'TODO', text: 'then FIXME later' }],

  // --- non-matches: identifiers that merely contain the word ---
  ['todomvc identifier ignored', 'const todomvc = require("todomvc");', null, null],
  ['fixme_helper identifier ignored', 'def fixme_helper(): pass', null, null],
  ['lowercase todo in prose ignored', '// todo this is lowercase, skip it', null, null],
  ['debugger word not a tag', '// debugger here please', null, null],
  ['TODOS plural not a tag', '// TODOS for the sprint', null, null],
  ['BUGGY not BUG', '// BUGGY code below', null, null],
  ['plain code line', 'const x = computeBudget();', null, null],
  ['blank line', '', null, null],

  // --- custom tag set ---
  ['custom tag matches', '// NOTE: ship it', ['NOTE'], { tag: 'NOTE', text: 'ship it' }],
  ['default tag absent from custom set', '// TODO not in custom set', ['NOTE'], null],
];

for (const [name, line, tags, expected] of VECTORS) {
  test(`scanLine: ${name}`, () => {
    assert.deepEqual(scanLine(line, tags), expected);
  });
}

// Fixed "now" so age math is deterministic across both ports.
const NOW = 1_700_000_000_000; // ms

test('ageDays: floors to whole days, clamps negatives', () => {
  assert.equal(ageDays(NOW, NOW), 0);
  assert.equal(ageDays(NOW - 86400000, NOW), 1);
  assert.equal(ageDays(NOW - 200 * 86400000, NOW), 200);
  assert.equal(ageDays(NOW - 86400000 - 1, NOW), 1); // a hair over 1 day floors to 1
  assert.equal(ageDays(NOW + 5000, NOW), 0);         // future commit (skew) → 0
});

test('isStale: strictly older than threshold', () => {
  assert.equal(isStale(91, 90), true);
  assert.equal(isStale(90, 90), false);
  assert.equal(isStale(0, 90), false);
});

test('parseMaxAge: bare days and unit suffixes', () => {
  assert.equal(parseMaxAge('90'), 90);
  assert.equal(parseMaxAge('90d'), 90);
  assert.equal(parseMaxAge('12w'), 84);
  assert.equal(parseMaxAge('6m'), 180);
  assert.equal(parseMaxAge('1y'), 365);
  assert.throws(() => parseMaxAge('soon'));
  assert.throws(() => parseMaxAge('90x'));
});
