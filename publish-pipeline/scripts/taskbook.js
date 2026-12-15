'use strict';
// Stage-scoped loading for markdown task books: list headings, print ONE section, or fail
// closed. Motivation: the daily task books are 30-70 KB; loading the whole file every turn
// pays for stages the current step does not need. This tool never edits the source.
const fs = require('fs');
const path = require('path');

const USAGE = [
  'Usage:',
  '  node taskbook.js --file <book.md> --list [--json]',
  '  node taskbook.js --file <book.md> --stage <heading substring> [--json] [--max-bytes N]',
  'Exit: 0 ok, 2 usage/not found/unreadable, 3 ambiguous stage, 4 output truncated.',
].join('\n');

function usage(message) {
  if (message) process.stderr.write(message + '\n');
  process.stderr.write(USAGE + '\n');
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { list: false, json: false, file: '', stage: '', maxBytes: 40000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') opts.list = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--file' || arg === '--stage' || arg === '--max-bytes') {
      const value = argv[++i];
      if (value === undefined) usage('Missing value for ' + arg);
      if (arg === '--file') opts.file = value;
      else if (arg === '--stage') opts.stage = value;
      else {
        if (!/^\d{3,7}$/.test(value)) usage('Invalid --max-bytes: ' + value);
        opts.maxBytes = Number(value);
      }
    } else usage('Unknown argument: ' + arg);
  }
  if (!opts.file) usage('--file is required');
  if (opts.list === Boolean(opts.stage)) usage('Pass exactly one of --list or --stage');
  if (opts.maxBytes < 200) usage('--max-bytes must be >= 200');
  return opts;
}

function splitSections(raw) {
  const lines = raw.split('\n');
  const lineStarts = [];
  let cursor = 0;
  for (const line of lines) { lineStarts.push(cursor); cursor += line.length + 1; }
  const heads = [];
  lines.forEach((line, index) => {
    const match = /^(#{1,6})[ \t]+(.+?)[ \t\r]*$/.exec(line);
    if (match) heads.push({ level: match[1].length, title: match[2], start: index });
  });
  return heads.map((head, index) => {
    let endLine = lines.length;
    for (let next = index + 1; next < heads.length; next++) {
      if (heads[next].level <= head.level) { endLine = heads[next].start; break; }
    }
    const startChar = lineStarts[head.start];
    const endChar = endLine < lineStarts.length ? lineStarts[endLine] : raw.length;
    const text = raw.slice(startChar, endChar);
    return { level: head.level, title: head.title, start: head.start + 1, bytes: Buffer.byteLength(text, 'utf8'), text };
  });
}

function truncate(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false, omitted: 0 };
  let cut = maxBytes;
  const lastNewline = buffer.lastIndexOf(0x0a, maxBytes - 1);
  if (lastNewline > 0) cut = lastNewline + 1;
  while (cut > 0 && buffer[cut] !== undefined && (buffer[cut] & 0xc0) === 0x80) cut--;
  const kept = buffer.subarray(0, cut).toString('utf8');
  const marker = `\n[taskbook] truncated at ${cut} of ${buffer.length} bytes; narrow --stage or raise --max-bytes\n`;
  return { text: kept.replace(/\n$/, '') + marker, truncated: true, omitted: buffer.length - cut };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let raw;
  try { raw = fs.readFileSync(path.resolve(opts.file), 'utf8'); }
  catch (error) { usage('Cannot read ' + opts.file + ': ' + error.message); }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const sections = splitSections(raw);
  if (opts.list) {
    if (opts.json) {
      process.stdout.write(JSON.stringify({ file: opts.file, sections: sections.map(({ level, title, bytes, start }) => ({ level, title, bytes, start })) }) + '\n');
    } else {
      for (const section of sections) process.stdout.write(`${section.level}\t${section.bytes}\t${section.title}\n`);
    }
    return 0;
  }
  const needle = opts.stage.trim().toLowerCase();
  if (!needle) usage('--stage must not be empty');
  const hits = sections.filter((section) => section.title.toLowerCase().includes(needle));
  if (hits.length === 0) {
    process.stderr.write(`No section title contains "${opts.stage}". Use --list to inspect headings.\n`);
    return 2;
  }
  if (hits.length > 1) {
    process.stderr.write(`Ambiguous stage "${opts.stage}" matches ${hits.length} sections:\n`);
    for (const hit of hits) process.stderr.write(`  L${hit.level} ${hit.title}\n`);
    return 3;
  }
  const hit = hits[0];
  const result = truncate(hit.text, opts.maxBytes);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ file: opts.file, stage: opts.stage, title: hit.title, level: hit.level, bytes: hit.bytes, truncated: result.truncated, omitted: result.omitted, text: result.text }) + '\n');
  } else {
    process.stdout.write(result.text.endsWith('\n') ? result.text : result.text + '\n');
  }
  return result.truncated ? 4 : 0;
}

if (require.main === module) {
  try { process.exitCode = main(); }
  catch (error) { process.stderr.write(error.stack + '\n'); process.exitCode = 1; }
}

module.exports = { splitSections, truncate };
