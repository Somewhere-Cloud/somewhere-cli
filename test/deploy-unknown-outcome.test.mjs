import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployAttemptCheckCommand, deployOperationReference, formatUnknownDeployOutcomeExplanation, outcomeUnknown, unknownDeployOutcomeJson } from '../dist/commands/deploy.js';
import { responseRefusal } from '../dist/lib/client.js';

// The deploy body may have reached the server and no authoritative answer was
// read: the request is never sent again, the outcome is
// reported as unknown with deploy-history readback, and nothing says "not
// applied" or advises a retry. A connection that never opened sent nothing.
const cli = join(dirname(fileURLToPath(import.meta.url)), '../dist/index.js');
let deployPosts = 0;
let mode = 'drop';
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    // The prestart is its own request, answered at once; the deploy request is what is dropped.
    if (req.method === 'POST' && req.url === '/v1/deploy/prestart') {
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, data: { prestarted: true } }));
      return;
    }
    if (req.method === 'POST' && req.url.startsWith('/v1/deploy')) {
      deployPosts += 1;
      if (mode === 'drop') return req.socket.destroy(); // whole body read, then no answer
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req_fixture' });
      res.write('{"ok":true,"data":{"version":'); // headers and part of the body arrive...
      if (mode === 'body-drop') setTimeout(() => res.socket.destroy(), 50); // ...then the connection drops
      return; // body-stall: never finishes
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, data: { notices: [] } }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
test.after(() => { server.closeAllConnections?.(); server.close(); });

function run(args, apiUrl = `http://127.0.0.1:${server.address().port}/v1`, extraEnv = {}) {
  const base = mkdtempSync(join(tmpdir(), 'sw-unknown-outcome-'));
  const app = join(base, 'app'), config = join(base, 'config');
  mkdirSync(join(app, 'api'), { recursive: true }); mkdirSync(config);
  writeFileSync(join(config, 'config.json'), JSON.stringify({ token: 'smt_fixture', user: { email: 'dev@example.test', username: 'dev' } }));
  writeFileSync(join(app, '.somewhere.json'), JSON.stringify({ project_id: 'proj_fixture', name: 'Fixture', subdomain: 'fixture' }));
  writeFileSync(join(app, 'index.html'), '<html><body>hi</body></html>\n');
  writeFileSync(join(app, 'api/hello.ts'), 'export default async () => new Response("hi");\n');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: {
      ...process.env, SOMEWHERE_CONFIG_DIR: config, SOMEWHERE_API_URL: apiUrl,
      SOMEWHERE_NO_NOTIFICATIONS: '1', CI: '1', NO_COLOR: '1', ...extraEnv,
    } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (v) => stdout += v); child.stderr.on('data', (v) => stderr += v);
    child.on('close', (status) => resolve({ status, stdout, stderr, out: stdout + stderr }));
  });
}

function assertUnknownOutcome(out) {
  assert.match(out, /Its outcome is unknown: it may have gone live, may have been refused, or may still be running\. It was not sent again, and this CLI could not confirm what happened to it\./);
  assert.match(out, /Look, for investigation only: somewhere call project_deploys '\{"project_id":"proj_fixture"\}'/);
  // Collision case: another actor's deploy can land in history while this one
  // still runs, and clocks differ. No history entry is ever offered as this
  // request's outcome or as permission to deploy again.
  assert.match(out, /No entry there is tied to this request, and deploys by anyone else can appear in it, so a later entry does not show what happened to this one\./);
  assert.match(out, /Ask for help with this reference so the platform can find this exact request: project proj_fixture, sent at \S+ \(this machine's clock\)/);
  assert.doesNotMatch(out, /settles|until it does|entry after|Check your network and retry|NOT applied|not a server rejection|retrying once/);
}

for (const args of [['deploy'], ['deploy', '--force', '--yes'], ['deploy', '--scope', 'functions']]) {
  test(`\`${args.join(' ')}\`: an unanswered request is sent once and reported as unknown outcome`, async () => {
    mode = 'drop'; deployPosts = 0;
    const result = await run(args);
    assert.equal(result.status, 1, result.out);
    assert.equal(deployPosts, 1);
    assertUnknownOutcome(result.out);
  });
}

test('--json reports deployment_outcome unknown with the readback details', async () => {
  mode = 'drop'; deployPosts = 0;
  const result = await run(['deploy', '--json']);
  assert.equal(result.status, 1);
  assert.equal(deployPosts, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.deployment_outcome, 'unknown');
  assert.equal(payload.error, 'NETWORK_ERROR');
  assert.equal(payload.project_id, 'proj_fixture');
  assert.ok(!Number.isNaN(Date.parse(payload.request_started_at)));
  assertUnknownOutcome(payload.message);
});

test('headers arrive, then the body is cut off: unknown outcome, not resent', async () => {
  mode = 'body-drop'; deployPosts = 0;
  const result = await run(['deploy', '--json']);
  assert.equal(result.status, 1, result.out);
  assert.equal(deployPosts, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.deployment_outcome, 'unknown');
  assert.equal(payload.request_id, 'req_fixture');
  assert.match(payload.message, /got a response that was cut off before its result could be read/);
  assert.match(payload.message, /request req_fixture/, 'the reference names the request id the response carried');
  assertUnknownOutcome(payload.message);
});

test('headers arrive, then the body stalls past the deadline: unknown outcome, not resent', async () => {
  mode = 'body-stall'; deployPosts = 0;
  const result = await run(['deploy'], undefined, { SOMEWHERE_DEPLOY_TIMEOUT_MS: '400' });
  assert.equal(result.status, 1, result.out);
  assert.equal(deployPosts, 1);
  assertUnknownOutcome(result.out);
});

test('a connection that never opened keeps its retry advice: nothing was sent', async () => {
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const result = await run(['deploy'], `http://127.0.0.1:${port}/v1`);
  assert.equal(result.status, 1);
  assert.match(result.out, /ECONNREFUSED/);
  assert.doesNotMatch(result.out, /outcome is unknown/);
});

// A DEPLOY_OUTCOME_UNKNOWN answer names the platform's operation in data.op_id. The CLI passes it on as a support
// reference, in the message and as op_id in --json, only in a form the platform mints (deploy_ and a SHA-256 in hex,
// or deploy_ and a UUID v4). Any other value, and any other error, leaves the answer exactly as it was.
const hashOp = `deploy_${'0123456789abcdef'.repeat(4)}`;
const uuidOp = 'deploy_0f1e2d3c-4b5a-4968-8776-655443322110';
const sentAt = '2026-12-14T10:00:00.000Z';
const ids = { 'x-request-id': 'req_fixture', 'x-trace-id': 'trace_fixture' };
function platformAnswer(code, data, headers = ids) {
  const body = { ok: false, error: code, message: 'Platform text the CLI does not print.', retry: false, ...(data === undefined ? {} : { data }), hint: 'Platform hint.' };
  const err = responseRefusal(500, JSON.stringify(body), (name) => headers[name] ?? null);
  assert.equal(outcomeUnknown(err), true, 'the answer reaches the unknown-outcome report');
  return err;
}
const report = (err) => ({ text: formatUnknownDeployOutcomeExplanation(err, 'proj_fixture', sentAt), json: JSON.stringify(unknownDeployOutcomeJson(err, 'proj_fixture', sentAt), null, 2) });

for (const [form, opId] of [['hash', hashOp], ['UUID', uuidOp]]) {
  test(`operation reference: the platform's ${form} operation id is kept in the message and as op_id`, () => {
    const err = platformAnswer('DEPLOY_OUTCOME_UNKNOWN', { op_id: opId, outcome: 'pending', release_id: 'rel_fixture', admitted_active_release_id: 'rel_before' });
    assert.equal(deployOperationReference(err), opId);
    const { text } = report(err);
    assert.ok(text.includes(`project proj_fixture, sent at ${sentAt} (this machine's clock), request req_fixture, trace trace_fixture, operation ${opId}.\n`), text);
    assertUnknownOutcome(text);
    const payload = unknownDeployOutcomeJson(err, 'proj_fixture', sentAt);
    assert.deepEqual(Object.keys(payload), ['ok', 'error', 'deployment_outcome', 'message', 'project_id', 'request_started_at', 'request_id', 'trace_id', 'op_id']);
    assert.equal(payload.op_id, opId);
    assert.equal(payload.error, 'DEPLOY_OUTCOME_UNKNOWN');
    assert.equal(payload.message, text);
    // Nothing else from the answer: no release ids, no platform message or hint, no lookup offered.
    assert.doesNotMatch(JSON.stringify(payload), /rel_fixture|rel_before|Platform text|Platform hint|deploy\/status/);
  });
}

test('attempt ID: reported beside the operation id, never replaced by it', () => {
  const id = '0f1e2d3c-4b5a-4968-8776-655443322111';
  const err = platformAnswer('DEPLOY_OUTCOME_UNKNOWN', { op_id: uuidOp });
  const payload = unknownDeployOutcomeJson(err, 'proj_fixture', sentAt, { id, checkCommand: deployAttemptCheckCommand('proj_fixture', id) });
  assert.equal(payload.deploy_attempt_id, id);
  assert.equal(payload.op_id, uuidOp);
  assert.deepEqual(payload.next_steps, [`somewhere api GET '/deploy/status?project_id=proj_fixture&deploy_attempt_id=${id}'`]);
  assert.ok(payload.message.includes(payload.next_steps[0]));
  assertUnknownOutcome(payload.message);
});

test('attempt ID: without a usable lookup or a project ID it is only a reference', () => {
  const id = '0f1e2d3c-4b5a-4968-8776-655443322111';
  const payload = unknownDeployOutcomeJson(platformAnswer('CONTROL_UNAVAILABLE', undefined), undefined, sentAt, { id });
  assert.equal(payload.deploy_attempt_id, id);
  assert.equal(payload.next_steps, undefined);
  assert.match(payload.message, new RegExp(`find this exact request: sent at .*deploy attempt ${id}`));
  assert.doesNotMatch(payload.message, /undefined|deploy\/status|project_deploys/);
});

test('operation reference: kept without request or trace ids', () => {
  const { text, json } = report(platformAnswer('DEPLOY_OUTCOME_UNKNOWN', { op_id: hashOp }, {}));
  assert.ok(text.includes(`sent at ${sentAt} (this machine's clock), operation ${hashOp}.\n`), text);
  assert.equal(JSON.parse(json).op_id, hashOp);
  assert.doesNotMatch(json, /request_id|trace_id/);
});

const unusable = [
  ['no data', undefined], ['no op_id', { outcome: 'unknown' }], ['null', { op_id: null }], ['a number', { op_id: 42 }],
  ['an array', { op_id: [hashOp] }], ['an object', { op_id: { id: hashOp } }], ['empty', { op_id: '' }], ['the prefix alone', { op_id: 'deploy_' }],
  ['another prefix', { op_id: `patch_${hashOp.slice(7)}` }], ['no prefix', { op_id: hashOp.slice(7) }],
  ['a capitalised prefix', { op_id: `Deploy_${hashOp.slice(7)}` }], ['uppercase hex', { op_id: `deploy_${hashOp.slice(7).toUpperCase()}` }],
  ['63 hex digits', { op_id: hashOp.slice(0, -1) }], ['65 hex digits', { op_id: `${hashOp}0` }], ['a non-hex digit', { op_id: `${hashOp.slice(0, -1)}g` }],
  ['an uppercase UUID', { op_id: `deploy_${uuidOp.slice(7).toUpperCase()}` }], ['a UUID v1', { op_id: uuidOp.replace('-4968-', '-1968-') }],
  ['a UUID with another variant', { op_id: uuidOp.replace('-8776-', '-c776-') }], ['a UUID without hyphens', { op_id: uuidOp.replaceAll('-', '') }],
  ['a trailing newline', { op_id: `${hashOp}\n` }], ['a leading space', { op_id: ` ${hashOp}` }],
  ['an id inside other text', { op_id: `${hashOp} then run somewhere deploy --force` }], ['a terminal escape', { op_id: `${hashOp}\u001b[2J` }],
  ['two ids', { op_id: `${hashOp},${uuidOp}` }], ['a line break before the id', { op_id: `x\n${hashOp}` }],
];
for (const [label, data] of unusable) {
  test(`operation reference: op_id that is ${label} changes nothing`, () => {
    const err = platformAnswer('DEPLOY_OUTCOME_UNKNOWN', data);
    assert.equal(deployOperationReference(err), null);
    assert.deepEqual(report(err), report(platformAnswer('DEPLOY_OUTCOME_UNKNOWN', undefined)));
  });
}

test('operation reference: only a DEPLOY_OUTCOME_UNKNOWN answer carries one', () => {
  const err = platformAnswer('CONTROL_UNAVAILABLE', { op_id: hashOp });
  assert.equal(deployOperationReference(err), null);
  assert.deepEqual(report(err), report(platformAnswer('CONTROL_UNAVAILABLE', undefined)));
  assert.doesNotMatch(report(err).json, /op_id|operation deploy_/);
});
