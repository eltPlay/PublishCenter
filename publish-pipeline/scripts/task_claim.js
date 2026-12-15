'use strict';

const { acquireClaim, releaseClaim, readClaim, claimPath } = require('../lib/task-claim');

function invalid(message) {
  const error = new Error(message);
  error.code = 'TASK_INVALID';
  throw error;
}

function parse(argv) {
  const [command, ...args] = argv;
  if (!['claim', 'release', 'status'].includes(command)) invalid('Unknown command; use claim, release or status');
  const allowed = new Set(['customer', 'phase', 'date', 'owner-pid', 'dir']);
  if (command === 'release') allowed.add('token');
  const values = Object.create(null);
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    if (!flag.startsWith('--') || !allowed.has(flag.slice(2))) invalid(`Unknown argument: ${flag}`);
    const name = flag.slice(2);
    if (Object.prototype.hasOwnProperty.call(values, name)) invalid(`Duplicate argument: ${flag}`);
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--') || value.trim().length === 0) {
      invalid(`Missing value for ${flag}`);
    }
    values[name] = value;
  }
  if (!values.customer || !values.phase) invalid('--customer and --phase are required');
  if (command === 'claim' && values['owner-pid'] === undefined) invalid('--owner-pid is required for claim');
  if (command === 'release' && values.token === undefined) invalid('--token is required for release');
  const spec = { customer: values.customer, phase: values.phase };
  if (values.date !== undefined) spec.date = values.date;
  const opts = {};
  if (values.dir !== undefined) opts.dir = values.dir;
  if (values['owner-pid'] !== undefined) {
    const pid = Number(values['owner-pid']);
    if (!/^[1-9]\d*$/.test(values['owner-pid']) || !Number.isSafeInteger(pid)) {
      invalid('--owner-pid must be a positive safe integer');
    }
    opts.ownerPid = pid;
  }
  return { command, spec, opts, token: values.token };
}

function main(argv) {
  try {
    const { command, spec, opts, token } = parse(argv);
    let result;
    if (command === 'claim') {
      const handle = acquireClaim(spec, opts);
      result = { file: handle.file, ...readClaim(spec, opts) };
    } else if (command === 'release') {
      result = { file: claimPath(spec, opts), released: releaseClaim(spec, token, opts) };
    } else {
      const claim = readClaim(spec, opts);
      result = { file: claimPath(spec, opts), claimed: claim !== null, claim };
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: error.code || 'TASK_IO', message: error.message, file: error.file })}\n`);
    return error.code === 'TASK_BUSY' ? 2 : 3;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
