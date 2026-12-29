#!/usr/bin/env node
/**
 * Advisory ASD-STE100 (Issue 9) and house-style checker.
 *
 * Scans Markdown docs, OpenAPI/workflow YAML prose, source comments, docstrings,
 * and UI/error/log message literals. Reports violations without failing CI unless
 * --strict is passed. British English is enforced per project house rules.
 *
 * Usage:
 *   node scripts/check-ste100.mjs [--strict] [--top 20] [--json]
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const ROOT = resolve(process.cwd());
const args = process.argv.slice(2);
const STRICT = args.includes('--strict');
const AS_JSON = args.includes('--json');
const topIdx = args.indexOf('--top');
const TOP_N = topIdx >= 0 && args[topIdx + 1] ? Math.max(1, Number(args[topIdx + 1]) || 15) : 15;

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'generated',
  'coverage',
  '__pycache__',
  '.venv',
]);

const SKIP_FILES = new Set([
  'LICENSE',
  'NOTICE',
  'package-lock.json',
  'scripts/check-ste100.mjs',
  'docs/VENDORS.md',
]);

const PROPER_NOUN_ALLOWLIST = [
  /Claude Help Center/g,
  /Help Center/g,
  /Data Center/g,
  /Apache(?:-2\.0)? License/gi,
  /MIT License/gi,
  /BSD License/gi,
  /ISC License/gi,
  /Authorization\s*:/g,
  /X-TrafficPulse-[A-Za-z-]+/g,
  /align="center"/gi,
  /https?:\/\/\S+/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

const CONTRACTION_RE = /\b(?:don't|doesn't|didn't|can't|won't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|shouldn't|wouldn't|couldn't|it's|that's|there's|here's|what's|who's|you're|we're|they're|you've|we've|they've|you'll|we'll|they'll|I'm|I've|I'll|let's)\b/gi;

const US_SPELLING_MAP = new Map([
  ['color', 'colour'],
  ['colors', 'colours'],
  ['behavior', 'behaviour'],
  ['behaviors', 'behaviours'],
  ['behavioral', 'behavioural'],
  ['analyze', 'analyse'],
  ['analyzed', 'analysed'],
  ['analyzes', 'analyses'],
  ['analyzing', 'analysing'],
  ['analyzer', 'analyser'],
  ['center', 'centre'],
  ['centers', 'centres'],
  ['datacenter', 'data centre'],
  ['datacenters', 'data centres'],
  ['normalize', 'normalise'],
  ['normalized', 'normalised'],
  ['normalizes', 'normalises'],
  ['normalizing', 'normalising'],
  ['normalizer', 'normaliser'],
  ['recognize', 'recognise'],
  ['recognized', 'recognised'],
  ['recognizes', 'recognises'],
  ['recognizing', 'recognising'],
  ['unrecognized', 'unrecognised'],
  ['initialize', 'initialise'],
  ['initialized', 'initialised'],
  ['initializes', 'initialises'],
  ['initializing', 'initialising'],
  ['authorize', 'authorise'],
  ['authorized', 'authorised'],
  ['authorizes', 'authorises'],
  ['authorizing', 'authorising'],
  ['unauthorized', 'unauthorised'],
  ['customize', 'customise'],
  ['customized', 'customised'],
  ['serialize', 'serialise'],
  ['serialized', 'serialised'],
  ['serialization', 'serialisation'],
  ['summarize', 'summarise'],
  ['summarized', 'summarised'],
  ['summarizes', 'summarises'],
  ['categorize', 'categorise'],
  ['categorized', 'categorised'],
  ['optimize', 'optimise'],
  ['optimized', 'optimised'],
  ['optimization', 'optimisation'],
  ['prioritize', 'prioritise'],
  ['prioritized', 'prioritised'],
  ['sanitize', 'sanitise'],
  ['sanitized', 'sanitised'],
  ['sanitizing', 'sanitising'],
  ['defense', 'defence'],
  ['labeled', 'labelled'],
  ['labeling', 'labelling'],
  ['canceled', 'cancelled'],
  ['canceling', 'cancelling'],
  ['artifact', 'artefact'],
  ['artifacts', 'artefacts'],
  ['favor', 'favour'],
  ['favors', 'favours'],
  ['honor', 'honour'],
  ['honors', 'honours'],
  ['honored', 'honoured'],
  ['catalog', 'catalogue'],
  ['anonymize', 'anonymise'],
  ['anonymized', 'anonymised'],
  ['standardize', 'standardise'],
  ['standardized', 'standardised'],
  ['localize', 'localise'],
  ['localized', 'localised'],
  ['visualize', 'visualise'],
  ['visualized', 'visualised'],
  ['organize', 'organise'],
  ['organized', 'organised'],
  ['realize', 'realise'],
  ['realized', 'realised'],
  ['utilize', 'use'],
  ['utilized', 'used'],
  ['utilizing', 'using'],
]);

const US_SPELLING_RE = new RegExp(`\\b(${[...US_SPELLING_MAP.keys()].join('|')})\\b`, 'gi');

const ADJECTIVE_ALLOWLIST = new Set([
  'enabled', 'disabled', 'configured', 'installed', 'supported', 'required', 'stored', 'masked',
  'signed', 'verified', 'deprecated', 'reserved', 'published', 'unverified', 'claimed', 'inferred',
  'unknown', 'missing', 'pinned', 'locked', 'cached', 'buffered', 'queued', 'dropped', 'expired',
  'revoked', 'rotated', 'allowed', 'denied', 'blocked', 'rejected', 'accepted', 'approved',
  'pending', 'collecting', 'completed', 'failed', 'paused', 'closed', 'open', 'bound', 'scoped',
  'isolated', 'redacted', 'hashed', 'salted', 'encrypted', 'trusted', 'untrusted', 'valid',
  'invalid', 'calibrated', 'observed', 'declared', 'derived', 'expected', 'included', 'omitted',
  'written', 'hidden', 'shown', 'given', 'known', 'seen', 'used', 'based', 'named', 'called',
  'listed', 'marked', 'flagged', 'capped', 'bounded', 'limited', 'ordered', 'sorted', 'grouped',
  'linked', 'attached', 'connected', 'reachable', 'unreachable', 'available', 'unavailable',
  'populated', 'truncated', 'parsed', 'normalised', 'sanitised', 'authorised', 'unauthorised',
  'initialised', 'recognised', 'unrecognised', 'summarised', 'labelled', 'cancelled', 'hosted',
  'often', 'then', 'when', 'even', 'between', 'screen', 'green', 'token', 'golden', 'broken',
]);

const PASSIVE_RE = /\b(?:is|are|was|were|be|been|being)\s+([a-z]+(?:ed|en|wn))\b/gi;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const rel = relative(ROOT, full).replace(/\\/g, '/');
    if (SKIP_FILES.has(rel)) continue;
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, out);
      continue;
    }
    const ext = extname(entry).toLowerCase();
    const isTarget =
      ext === '.md' ||
      (ext === '.yml' || ext === '.yaml') && (rel.startsWith('.github/') || rel === 'docs/openapi.yaml') ||
      ((ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.mjs' || ext === '.py') &&
        (rel.startsWith('packages/') || rel.startsWith('apps/dashboard/src/') || rel.startsWith('scripts/') || rel.startsWith('examples/')));
    if (isTarget) out.push({ full, rel, ext });
  }
  return out;
}

function scrubAllowlisted(text) {
  let s = text;
  for (const re of PROPER_NOUN_ALLOWLIST) {
    s = s.replace(re, ' ');
  }
  // Remove inline code spans and markdown links target URLs.
  s = s.replace(/`[^`]*`/g, ' ');
  s = s.replace(/\]\([^)]*\)/g, ']');
  // Remove HTML entities before checking semicolons.
  s = s.replace(/&[a-zA-Z0-9#]+;/g, ' ');
  // Remove snake_case / camelCase-ish identifiers or flag names.
  s = s.replace(/--?[a-z][a-z0-9-]*/g, ' ');
  return s;
}

function splitSentences(text) {
  return text
    .replace(/\be\.g\./gi, 'eg')
    .replace(/\bi\.e\./gi, 'ie')
    .replace(/\bvs\./gi, 'vs')
    .replace(/(\d)\.(\d)/g, '$1_$2')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => /[A-Za-z]/.test(s));
}

function countWords(sentence) {
  const words = sentence.match(/[A-Za-z0-9]+(?:'[A-Za-z]+)?/g);
  return words ? words.length : 0;
}

function extractMarkdownUnits(content) {
  const lines = content.split(/\r?\n/);
  const units = [];
  let inFence = false;
  let para = [];
  let paraStart = 1;

  const flushPara = () => {
    if (para.length === 0) return;
    const text = para.join(' ').trim();
    if (text && !text.startsWith('|') && !/^<!--/.test(text) && !/^---+$/.test(text)) {
      units.push({ line: paraStart, text, isList: false });
    }
    para = [];
  };

  lines.forEach((line, idx) => {
    const ln = idx + 1;
    if (/^\s*(```|~~~)/.test(line)) {
      flushPara();
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      return;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      flushPara();
      units.push({ line: ln, text: trimmed.replace(/^#{1,6}\s+/, ''), isList: false });
      return;
    }
    if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      flushPara();
      units.push({
        line: ln,
        text: trimmed.replace(/^(?:[-*+]|\d+\.)\s+/, ''),
        isList: /^\d+\.\s+/.test(trimmed),
      });
      return;
    }
    if (/^\|/.test(trimmed) || /^>/.test(trimmed)) {
      flushPara();
      if (/^\|/.test(trimmed)) return;
      return;
    }
    if (para.length === 0) paraStart = ln;
    para.push(trimmed);
  });
  flushPara();
  return units;
}

function extractYamlUnits(content) {
  const lines = content.split(/\r?\n/);
  const units = [];
  lines.forEach((line, idx) => {
    const ln = idx + 1;
    const comment = line.match(/^\s*#\s?(.*)$/);
    if (comment && comment[1].trim()) {
      units.push({ line: ln, text: comment[1].trim(), isList: false });
      return;
    }
    const kv = line.match(/^\s*(?:description|summary|title):\s*(.+)$/);
    if (kv) {
      const val = kv[1].trim().replace(/^['"]|['"]$/g, '');
      if (val && val !== '|' && val !== '>' && val !== '|-') {
        units.push({ line: ln, text: val, isList: false });
      }
    }
  });
  return units;
}

function extractCodeUnits(content, ext) {
  const units = [];
  if (ext === '.py') {
    const lines = content.split(/\r?\n/);
    let inDoc = false;
    let docBuf = [];
    let docLine = 1;
    lines.forEach((line, idx) => {
      const ln = idx + 1;
      const trimmed = line.trim();
      if (!inDoc && (trimmed.startsWith('"""') || trimmed.startsWith("'''"))) {
        const q = trimmed.slice(0, 3);
        const rest = trimmed.slice(3);
        if (rest.includes(q)) {
          units.push({ line: ln, text: rest.slice(0, rest.indexOf(q)).trim(), isList: false });
        } else {
          inDoc = q;
          docLine = ln;
          docBuf = [rest];
        }
        return;
      }
      if (inDoc) {
        if (trimmed.includes(inDoc)) {
          docBuf.push(trimmed.slice(0, trimmed.indexOf(inDoc)));
          units.push({ line: docLine, text: docBuf.join(' ').trim(), isList: false });
          inDoc = false;
          docBuf = [];
        } else {
          docBuf.push(trimmed);
        }
        return;
      }
      const hash = line.match(/(?:^|\s)#\s?(.*)$/);
      if (hash && hash[1].trim() && !hash[1].startsWith('!')) {
        units.push({ line: ln, text: hash[1].trim(), isList: false });
      }
    });
    return units;
  }

  // JS/TS comments and block comments.
  const blockRe = /\/\*[\s\S]*?\*\//g;
  let m;
  while ((m = blockRe.exec(content)) !== null) {
    const startLine = content.slice(0, m.index).split('\n').length;
    const cleaned = m[0]
      .replace(/^\/\*\*?/, '')
      .replace(/\*\/$/, '')
      .split('\n')
      .map((l) => l.replace(/^\s*\*\s?/, '').trim())
      .filter((l) => l && !/^@(param|returns|example|see|throws)\b/.test(l))
      .join(' ');
    if (cleaned) units.push({ line: startLine, text: cleaned, isList: false });
  }

  const lines = content.split(/\r?\n/);
  lines.forEach((line, idx) => {
    const ln = idx + 1;
    // Skip URLs containing //.
    const withoutUrls = line.replace(/https?:\/\/\S+/g, '');
    const sl = withoutUrls.match(/(?:^|\s)\/\/\s?(.*)$/);
    if (sl && sl[1].trim() && !/^(?:eslint-|@ts-|TODO|FIXME)/.test(sl[1].trim())) {
      units.push({ line: ln, text: sl[1].trim(), isList: false });
    }
    // Check message/error/logger string literals with at least 4 words.
    const msgRe = /(?:new Error|logger\.(?:info|warn|error|debug)|error:|message:)\s*\(\s*(['"`])([^'"`\n]{18,220})\1|(?:error|message)\s*:\s*(['"])([^'"\n]{18,220})\3/g;
    let mm;
    while ((mm = msgRe.exec(line)) !== null) {
      const literal = mm[2] || mm[4] || '';
      if (countWords(literal) >= 4) {
        units.push({ line: ln, text: literal.replace(/\$\{[^}]*\}/g, 'value'), isList: false });
      }
    }
  });
  return units;
}

const files = walk(ROOT);
const counts = {
  emDash: 0,
  contraction: 0,
  semicolon: 0,
  usSpelling: 0,
  longSentence: 0,
  longParagraph: 0,
  passiveVoice: 0,
};
let totalSentences = 0;
let cleanSentences = 0;
const byFile = [];

for (const file of files) {
  const content = readFileSync(file.full, 'utf8');
  const units =
    file.ext === '.md'
      ? extractMarkdownUnits(content)
      : file.ext === '.yml' || file.ext === '.yaml'
        ? extractYamlUnits(content)
        : extractCodeUnits(content, file.ext);

  const fileIssues = [];
  for (const unit of units) {
    const scrubbed = scrubAllowlisted(unit.text);
    const sentences = splitSentences(scrubbed);
    if (file.ext === '.md' && sentences.length > 6) {
      counts.longParagraph++;
      fileIssues.push({ line: unit.line, kind: 'longParagraph', detail: `${sentences.length} sentences` });
    }
    for (const sentence of sentences) {
      totalSentences++;
      let bad = false;
      if (sentence.includes('\u2014')) {
        counts.emDash++;
        fileIssues.push({ line: unit.line, kind: 'emDash', detail: 'Em dash (U+2014)' });
        bad = true;
      }
      const contractions = sentence.match(CONTRACTION_RE);
      if (contractions) {
        counts.contraction += contractions.length;
        fileIssues.push({ line: unit.line, kind: 'contraction', detail: contractions.join(', ') });
        bad = true;
      }
      if (sentence.includes(';')) {
        counts.semicolon++;
        fileIssues.push({ line: unit.line, kind: 'semicolon', detail: 'Semicolon in prose' });
        bad = true;
      }
      const usMatches = [...sentence.matchAll(US_SPELLING_RE)].map((x) => x[0].toLowerCase());
      const realUs = usMatches.filter((w) => {
        if (w === 'defense' && /defense\b/i.test(unit.text) && !/\bdefence\b/i.test(unit.text)) return true;
        return US_SPELLING_MAP.has(w);
      });
      if (realUs.length > 0) {
        counts.usSpelling += realUs.length;
        fileIssues.push({ line: unit.line, kind: 'usSpelling', detail: [...new Set(realUs)].join(', ') });
        bad = true;
      }
      const words = countWords(sentence);
      const limit = unit.isList ? 20 : 25;
      if (words > limit) {
        counts.longSentence++;
        fileIssues.push({ line: unit.line, kind: 'longSentence', detail: `${words} words (max ${limit})` });
        bad = true;
      }
      let pm;
      PASSIVE_RE.lastIndex = 0;
      while ((pm = PASSIVE_RE.exec(sentence)) !== null) {
        const part = pm[1].toLowerCase();
        if (!ADJECTIVE_ALLOWLIST.has(part)) {
          counts.passiveVoice++;
          fileIssues.push({ line: unit.line, kind: 'passiveVoice', detail: pm[0] });
          bad = true;
        }
      }
      if (!bad) cleanSentences++;
    }
  }

  if (fileIssues.length > 0) {
    byFile.push({ file: file.rel, count: fileIssues.length, sample: fileIssues.slice(0, 5) });
  }
}

byFile.sort((a, b) => b.count - a.count);
const compliancePct = totalSentences > 0 ? Math.round((cleanSentences / totalSentences) * 1000) / 10 : 100;
const hardViolations = counts.emDash + counts.contraction + counts.semicolon + counts.usSpelling;

const summary = {
  filesScanned: files.length,
  totalSentences,
  cleanSentences,
  compliancePct,
  hardViolations,
  counts,
  topFiles: byFile.slice(0, TOP_N),
};

if (AS_JSON) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(`ASD-STE100 advisory check (${files.length} files, ${totalSentences} prose sentences)`);
  console.log(`Estimated sentence compliance: ${compliancePct}% (target >= 80%)`);
  console.log(`Hard style violations: ${hardViolations}`);
  console.log(`  em dashes:       ${counts.emDash}`);
  console.log(`  contractions:    ${counts.contraction}`);
  console.log(`  semicolons:      ${counts.semicolon}`);
  console.log(`  US spellings:    ${counts.usSpelling}`);
  console.log(`  long sentences:  ${counts.longSentence}`);
  console.log(`  long paragraphs: ${counts.longParagraph}`);
  console.log(`  passive voice:   ${counts.passiveVoice}`);
  if (byFile.length > 0) {
    console.log(`\nTop ${Math.min(TOP_N, byFile.length)} files with findings:`);
    for (const f of byFile.slice(0, TOP_N)) {
      const sample = f.sample.map((s) => `L${s.line} ${s.kind}(${s.detail})`).join(', ');
      console.log(`  ${String(f.count).padStart(4)}  ${f.file}  [${sample}]`);
    }
  }
}

if (STRICT && (hardViolations > 0 || compliancePct < 80)) {
  process.exit(1);
}
