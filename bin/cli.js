#!/usr/bin/env node
'use strict';

/**
 * todoage CLI — the IO adapter. It walks files, runs `git blame`, and renders.
 * All the actual decisions (what's a marker, how old is stale) live in core.js.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const core = require('../src/core.js');
const VERSION = require('../package.json').version;

// Directories we never descend into.
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', 'dist', 'build',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', '.idea',
  '.gradle', 'target', 'vendor',
]);

// Extensions that are obviously binary; skipped up front.
const BINARY_EXTS = [
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.svg',
  '.pdf', '.zip', '.gz', '.tar', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.mp3', '.mp4', '.mov', '.avi', '.wav', '.flac', '.ogg', '.webm',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.so', '.dylib', '.dll', '.exe', '.bin', '.o', '.a', '.class',
  '.pyc', '.pyo', '.wasm', '.lock', '.min.js', '.min.css',
  '.ds_store',
];

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
let COLOR = useColor;

function c(code, s, color) {
  const on = color === undefined ? COLOR : color;
  return on ? `\x1b[${code}m${s}\x1b[0m` : s;
}
const bold = (s, color) => c('1', s, color);
const dim = (s, color) => c('2', s, color);
const red = (s, color) => c('31', s, color);
const green = (s, color) => c('32', s, color);
const yellow = (s, color) => c('33', s, color);

const HELP = `${bold('todoage')} — how old is your tech debt? Scan TODO/FIXME comments, blame them by age + author.

${bold('Usage')}
  todoage [path] [options]

  todoage                      scan the current directory
  todoage src/ --max-age 30d   flag anything older than 30 days
  todoage --json | jq .        machine-readable output
  todoage --fail-on-stale      exit 1 if any debt is stale (CI gate)

${bold('Options')}
      --max-age <days|90d>   staleness threshold (default 90). Suffixes: d w m y
      --tags <list>          comma-separated markers (default TODO,FIXME,HACK,XXX,BUG)
      --author <substr>      only items whose blame author contains this substring
      --json                 emit JSON instead of a table
      --fail-on-stale        exit 1 if any item is stale (for CI)
      --no-color             disable ANSI color
  -h, --help                 show this help
  -v, --version              print version

${bold('Exit')}  0 nothing stale · 1 stale found (with --fail-on-stale) · 2 usage error
`;

function die(msg) {
  process.stderr.write(red(`todoage: ${msg}\n`));
  process.exit(2);
}

// ----- git ------------------------------------------------------------------

function isGitRepo(target) {
  const r = spawnSync('git', ['-C', target, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() === 'true';
}

function gitRoot(target) {
  const r = spawnSync('git', ['-C', target, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function blameLine(root, filePath, lineno) {
  const r = spawnSync(
    'git',
    ['-C', root, 'blame', '--porcelain', '-w', '-L', `${lineno},${lineno}`, '--', filePath],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) return { author: null, authorTime: null };
  let author = null;
  let authorTime = null;
  for (const raw of r.stdout.split('\n')) {
    if (raw.startsWith('author ')) author = raw.slice('author '.length);
    else if (raw.startsWith('author-time ')) {
      const n = parseInt(raw.slice('author-time '.length), 10);
      if (!Number.isNaN(n)) authorTime = n * 1000;
    }
  }
  return { author, authorTime };
}

// ----- file walking ---------------------------------------------------------

function skipExt(name) {
  const low = name.toLowerCase();
  return BINARY_EXTS.some((ext) => low.endsWith(ext));
}

function* iterFiles(target) {
  const st = fs.statSync(target);
  if (st.isFile()) {
    yield target;
    return;
  }
  const stack = [target];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) stack.push(full);
      } else if (ent.isFile()) {
        if (!skipExt(ent.name)) yield full;
      }
    }
  }
}

function readLines(p) {
  let buf;
  try {
    buf = fs.readFileSync(p);
  } catch {
    return null;
  }
  if (buf.includes(0)) return null; // NUL byte → binary
  let text;
  try {
    text = buf.toString('utf8');
  } catch {
    return null;
  }
  // splitlines-equivalent: split on \n, strip a trailing \r, drop a trailing empty
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

// ----- scanning -------------------------------------------------------------

function scan(target, tags, nowMs) {
  const st = fs.statSync(target);
  const isDir = st.isDirectory();
  const root = isGitRepo(target) ? gitRoot(target) : null;
  const items = [];
  const base = isDir ? target : (path.dirname(target) || '.');
  for (const p of iterFiles(target)) {
    const lines = readLines(p);
    if (lines === null) continue;
    const rel = relpath(p, base);
    const hits = [];
    for (let idx = 0; idx < lines.length; idx++) {
      const found = core.scanLine(lines[idx], tags);
      if (found) hits.push([idx + 1, found]);
    }
    if (hits.length === 0) continue;
    for (const [lineno, found] of hits) {
      let author = null;
      let age = null;
      if (root !== null) {
        const b = blameLine(root, p, lineno);
        author = b.author;
        if (b.authorTime !== null) age = core.ageDays(b.authorTime, nowMs);
      }
      items.push({ file: rel, line: lineno, tag: found.tag, text: found.text, author, ageDays: age });
    }
  }
  return { items, hasGit: root !== null };
}

// os.path.relpath equivalent, normalized to forward slashes for stable output.
function relpath(p, base) {
  const rel = path.relative(base, p);
  return rel.split(path.sep).join('/');
}

function sortItems(items) {
  // Oldest first; items without an age sink to the bottom. Stable.
  items.sort((a, b) => {
    const ka = a.ageDays === null ? 1 : 0;
    const kb = b.ageDays === null ? 1 : 0;
    if (ka !== kb) return ka - kb;
    if (ka === 1) return 0;
    return b.ageDays - a.ageDays;
  });
}

// ----- rendering ------------------------------------------------------------

function plainLen(s) {
  let out = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === '\x1b') {
      const j = s.indexOf('m', i);
      if (j === -1) break;
      i = j + 1;
    } else {
      out++;
      i++;
    }
  }
  return out;
}

function pad(s, w) {
  return s + ' '.repeat(Math.max(0, w - plainLen(s)));
}

function fmtAge(age, color) {
  return age === null ? dim('?', color) : `${age}d`;
}

function renderTable(items, maxDays, hasGit, color) {
  if (items.length === 0) {
    return green('No TODO/FIXME markers found. Clean as a whistle.', color) + '\n';
  }

  const rows = items.map((it) => {
    const age = it.ageDays;
    const stale = age !== null && core.isStale(age, maxDays);
    return {
      stale,
      ageStr: fmtAge(age, color),
      tag: it.tag,
      loc: `${it.file}:${it.line}`,
      author: it.author || dim('—', color),
      text: it.text || dim('(no text)', color),
    };
  });

  const wAge = Math.max(3, ...rows.map((r) => plainLen(r.ageStr)));
  const wTag = Math.max(3, ...rows.map((r) => r.tag.length));
  const wLoc = Math.max(8, ...rows.map((r) => r.loc.length));
  const wAuth = Math.max(6, ...rows.map((r) => plainLen(r.author)));

  const out = [];
  out.push([
    bold(pad('AGE', wAge), color),
    bold(pad('TAG', wTag), color),
    bold(pad('LOCATION', wLoc), color),
    bold(pad('AUTHOR', wAuth), color),
    bold('TEXT', color),
  ].join('  '));

  let staleCount = 0;
  for (const r of rows) {
    if (r.stale) staleCount++;
    let line = [
      pad(r.ageStr, wAge),
      pad(r.tag, wTag),
      pad(r.loc, wLoc),
      pad(r.author, wAuth),
      r.text,
    ].join('  ');
    if (r.stale) line = red(line, color);
    out.push(line);
  }

  const total = rows.length;
  const summaryParts = [`${total} marker${total !== 1 ? 's' : ''}`];
  if (staleCount) summaryParts.push(red(`${staleCount} older than ${maxDays}d`, color));
  out.push('');
  out.push(dim(['summary:', summaryParts.join(' · ')].join('  '), color));
  if (!hasGit) {
    out.push(yellow('note: not a git repository — ages and authors are unavailable.', color));
  }
  return out.join('\n') + '\n';
}

function renderJson(items, maxDays, hasGit) {
  const payload = {
    maxAgeDays: maxDays,
    gitAvailable: hasGit,
    count: items.length,
    staleCount: items.filter((it) => it.ageDays !== null && core.isStale(it.ageDays, maxDays)).length,
    items: items.map((it) => ({
      file: it.file,
      line: it.line,
      tag: it.tag,
      text: it.text,
      author: it.author,
      ageDays: it.ageDays,
      stale: it.ageDays !== null && core.isStale(it.ageDays, maxDays),
    })),
  };
  return JSON.stringify(payload);
}

// ----- arg parsing ----------------------------------------------------------

function flagValue(argv, i) {
  if (i + 1 >= argv.length) die(`${argv[i]} needs a value`);
  return argv[i + 1];
}

function parseArgs(argv) {
  const opts = { path: null, maxDays: 90, tags: null, author: null, json: false, failOnStale: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--max-age': opts.maxDays = core.parseMaxAge(flagValue(argv, i)); i++; break;
      case '--tags': opts.tags = flagValue(argv, i).split(',').map((s) => s.trim()).filter(Boolean); i++; break;
      case '--author': opts.author = flagValue(argv, i); i++; break;
      case '--json': opts.json = true; break;
      case '--fail-on-stale': opts.failOnStale = true; break;
      case '--no-color': break; // handled globally
      default:
        if (a.startsWith('-')) die(`unknown option "${a}" (try --help)`);
        if (opts.path !== null) die(`unexpected extra argument "${a}"`);
        opts.path = a;
    }
  }
  if (opts.path === null) opts.path = '.';
  return opts;
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) { process.stdout.write(HELP); process.exit(0); }
  if (argv.includes('-v') || argv.includes('--version')) { process.stdout.write(VERSION + '\n'); process.exit(0); }
  if (argv.includes('--no-color')) COLOR = false;
  const color = COLOR;

  let opts;
  try { opts = parseArgs(argv); } catch (e) { die(e.message); }

  if (!fs.existsSync(opts.path)) die(`path not found: "${opts.path}"`);

  const nowMs = Date.now();
  let { items, hasGit } = scan(opts.path, opts.tags, nowMs);

  if (opts.author) {
    const sub = opts.author.toLowerCase();
    items = items.filter((it) => it.author && it.author.toLowerCase().includes(sub));
  }

  sortItems(items);

  if (opts.json) {
    process.stdout.write(renderJson(items, opts.maxDays, hasGit) + '\n');
  } else {
    process.stdout.write(renderTable(items, opts.maxDays, hasGit, color));
  }

  if (opts.failOnStale) {
    const stale = items.some((it) => it.ageDays !== null && core.isStale(it.ageDays, opts.maxDays));
    if (stale) process.exit(1);
  }
  process.exit(0);
}

main();
