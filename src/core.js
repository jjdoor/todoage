'use strict';

/**
 * todoage core — pure code-comment marker detection + age math.
 * No fs, no clock, no git, no network.
 *
 * The whole tool is one idea: find every TODO / FIXME / HACK / XXX / BUG
 * comment in a codebase, ask `git blame` how old each one is and who wrote it,
 * and shout about the ones that have been rotting longer than you'll admit.
 *
 * Everything here is a pure function of its inputs so the Node and Python ports
 * can be checked against the exact same input→output vectors. The interesting
 * one is `scanLine`: it has to fire on a real comment marker and stay silent on
 * an identifier that merely *contains* the word (`todomvc`, `fixme_helper`).
 */

// The default marker set. Case-sensitive UPPER — we never match "todo".
const DEFAULT_TAGS = ['TODO', 'FIXME', 'HACK', 'XXX', 'BUG'];

const MS_PER_DAY = 86400000;

/**
 * Build the marker-detection regex for a given tag set.
 *
 * The leading group requires a *comment context* — one of the common comment
 * lead-ins across languages — so a bare `TODO` inside a string-less identifier
 * never matches:
 *   //  #  /*  *  <!--  --  ;
 *
 * After the lead-in we allow optional whitespace, then the tag, then a word
 * boundary (so `TODOS` / `BUGGY` don't count), then optional `:`/`-`/space
 * separators, then the trailing text (with a closing `* /` or `-->` trimmed).
 *
 * @param {string[]} tags
 * @returns {RegExp}
 */
function buildPattern(tags) {
  const alt = tags.map(escapeRe).join('|');
  // (lead-in)(ws)(TAG)(boundary)(sep)(text)(optional close)
  return new RegExp(
    '(?:#|//|/\\*+|<!--|--|;|^\\s*\\*+)' +
      '\\s*(' + alt + ')\\b[:\\-\\s]*(.*?)\\s*(?:\\*/|-->)?\\s*$'
  );
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// The default-tags pattern is built once and shared.
const DEFAULT_PATTERN = buildPattern(DEFAULT_TAGS);

/**
 * Scan a single source line for a comment marker.
 *
 * @param {string} line       one raw source line (no trailing newline needed)
 * @param {string[]|null} [tags]  marker set; defaults to TODO/FIXME/HACK/XXX/BUG
 * @returns {{tag:string, text:string}|null}  match, or null when none
 */
function scanLine(line, tags) {
  const pattern =
    !tags || tags === DEFAULT_TAGS ? DEFAULT_PATTERN : buildPattern(tags);
  const m = pattern.exec(line);
  if (!m) return null;
  return { tag: m[1], text: m[2].trim() };
}

/**
 * Age in whole days between a commit time and "now", both in epoch ms.
 * Floors to a whole day; never negative (clock skew → 0).
 *
 * @param {number} commitMs
 * @param {number} nowMs
 * @returns {number}
 */
function ageDays(commitMs, nowMs) {
  const diff = nowMs - commitMs;
  if (diff <= 0) return 0;
  return Math.floor(diff / MS_PER_DAY);
}

/**
 * Is an item stale? Stale means strictly older than the threshold.
 *
 * @param {number} ageDaysValue
 * @param {number} maxDays
 * @returns {boolean}
 */
function isStale(ageDaysValue, maxDays) {
  return ageDaysValue > maxDays;
}

/**
 * Parse a `--max-age` argument: a bare number of days, or `90d` / `12w` / `6m`
 * / `1y` with a unit suffix. Returns whole days. Throws on garbage.
 *
 * @param {string} raw
 * @returns {number}
 */
function parseMaxAge(raw) {
  const s = String(raw).trim().toLowerCase();
  const m = /^(\d+)(d|w|m|y)?$/.exec(s);
  if (!m) {
    throw new Error(`invalid --max-age "${raw}" (use e.g. 90, 90d, 12w, 6m, 1y)`);
  }
  const n = parseInt(m[1], 10);
  switch (m[2]) {
    case 'w': return n * 7;
    case 'm': return n * 30;
    case 'y': return n * 365;
    default: return n; // 'd' or bare
  }
}

module.exports = {
  DEFAULT_TAGS,
  MS_PER_DAY,
  buildPattern,
  scanLine,
  ageDays,
  isStale,
  parseMaxAge,
};
