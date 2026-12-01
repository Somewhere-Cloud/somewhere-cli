import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  formatVerifyReport,
  normalizeVerifyFlow,
  runVerification,
  verifyFlowSchema,
} = await import('../dist/commands/verify.js');

const actions = [
  { fill: '#name', value: 'Potluck' },
  { click: '#save' },
  { expect: { selector: '#status', text: 'Saved' } },
];

test('verify --help includes a parser-valid flow and the full-schema command', () => {
  const home = mkdtempSync(join(tmpdir(), 'sw-verify-help-home-'));
  const result = spawnSync(process.execPath, [join(process.cwd(), 'dist/index.js'), 'verify', '--help'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`,
      USERPROFILE: home,
      CI: '1',
      SOMEWHERE_NO_NOTIFICATIONS: '1',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const match = result.stdout.match(/Minimal --flow JSON:\n([\s\S]*?)\n\nSave that object/);
  assert.ok(match, result.stdout);
  const example = JSON.parse(match[1].replace(/^  /gm, ''));
  assert.deepEqual(normalizeVerifyFlow(example), {
    actions: [
      { click: '#save' },
      { expect: { selector: '#status', text: 'Saved' } },
    ],
    expect_requests: [{ path: '/api/save', status: 200 }],
    visible_only: false,
    viewports: ['desktop', 'mobile'],
  });
  assert.match(result.stdout, /somewhere docs browser/);
  rmSync(home, { recursive: true, force: true });
});

function browserReport(overrides = {}) {
  return {
    passed: true,
    final_url: 'https://fixture.somewhere.site/',
    console_errors: [],
    page_errors: [],
    failed_requests: [],
    request_expectations: [{ path: '/api/private', status: 401, ok: true }],
    steps: actions.map((action, step) => ({ step, action: Object.keys(action)[0], ok: true, duration_ms: 3 })),
    screenshots: [{ label: 'page', fs_path: '/_browser_tests/run/page.jpg', url: 'https://api.test/signed/page.jpg' }],
    ...overrides,
  };
}

function fixtureClient(reports, bodies = []) {
  return {
    async call(method, path, body) {
      assert.equal(method, 'POST');
      assert.equal(path, '/browser/test');
      bodies.push(body);
      return reports[bodies.length - 1] ?? reports.at(-1);
    },
  };
}

test('missing flow uses the default health check and desktop + phone viewports', () => {
  const flow = normalizeVerifyFlow(undefined);
  assert.deepEqual(flow, { actions: [], expect_requests: [], visible_only: false, viewports: ['desktop', 'mobile'] });
});

test('passing flow returns one report with every step, expected 401 excluded, and two screenshots', async () => {
  const flow = normalizeVerifyFlow({
    actions,
    expect_requests: [{ path: '/api/private', status: 401 }],
    visible_only: true,
    viewports: ['desktop', 'mobile'],
  });
  const bodies = [];
  const report = await runVerification(
    { project_id: 'fixture' },
    flow,
    fixtureClient([browserReport(), browserReport()], bodies),
  );
  assert.equal(report.passed, true, report.verdict);
  assert.equal(report.steps.length, 6);
  assert.equal(report.screenshots.length, 2);
  assert.equal(report.health.console.passed, true);
  assert.equal(report.health.network.passed, true);
  assert.equal(report.health.network.failed_requests.length, 0);
  assert.deepEqual(bodies.map((body) => body.viewport), ['desktop', 'mobile']);
  assert.ok(bodies.every((body) => body.capture_after === true && body.inline === false && body.visible_only === true));
  assert.ok(bodies.every((body) => !('session_id' in body)), 'verification never leaves a reconnectable browser session');
  assert.equal('refusals' in report, false, 'all-success JSON remains unchanged');
});

test('one viewport refusal waits for its admitted delayed sibling and reports both outcomes', async () => {
  let mobileFinished = false;
  const report = await runVerification(
    { project_id: 'fixture' },
    normalizeVerifyFlow({ actions: [], viewports: ['desktop', 'mobile'] }),
    { async call(_method, _path, body) {
      if (body.viewport === 'desktop') throw new Error('capacity refused');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
      mobileFinished = true;
      return browserReport({ steps: [], final_url: 'https://fixture.somewhere.site/mobile' });
    } },
  );
  assert.equal(mobileFinished, true, 'the admitted sibling must finish before verify returns');
  assert.equal(report.passed, false);
  assert.deepEqual(report.viewports.map(({ label, passed }) => [label, passed]), [['desktop', false], ['mobile', true]]);
  assert.equal(report.viewports[1].final_url, 'https://fixture.somewhere.site/mobile');
  assert.equal(report.refusals[0].viewport, 'desktop');
  assert.match(report.refusals[0].detail.message, /capacity refused/);
  assert.match(formatVerifyReport(report).join('\n'), /refused: \[desktop\] capacity refused/);
  assert.match(formatVerifyReport(report).join('\n'), /page_health: UNKNOWN/);
});

test('two viewport refusals retain both reasons and never report success', async () => {
  const report = await runVerification(
    { project_id: 'fixture' },
    normalizeVerifyFlow({ actions: [], viewports: ['desktop', 'mobile'] }),
    { async call(_method, _path, body) { throw new Error(`${body.viewport} refused`); } },
  );
  assert.equal(report.passed, false);
  assert.deepEqual(report.refusals.map(({ viewport, detail }) => [viewport, detail.message]), [
    ['desktop', 'desktop refused'], ['mobile', 'mobile refused'],
  ]);
  assert.deepEqual(report.viewports.map(({ passed }) => passed), [false, false]);
  assert.match(report.verdict, /refused at desktop, mobile/);
});

test('dialog answers validate locally and pass through hosted requests without echoing prompt text', async () => {
  const flow = normalizeVerifyFlow({ actions: [
    { dialog: 'accept', text: 'private prompt answer' },
    { click: '#delete' },
    { dialog: 'dismiss' },
  ], viewports: ['desktop'] });
  const bodies = [];
  const report = await runVerification(
    { project_id: 'fixture' }, flow,
    fixtureClient([browserReport({
      steps: [{ step: 0, action: 'dialog', ok: true }, { step: 1, action: 'click', ok: true }, { step: 2, action: 'dialog', ok: true }],
      dialogs: [{ step: 1, type: 'confirm', message: 'Delete task?', answer: 'accept', handled: 'unconfirmed', by: 'dialog_action' }],
      dialogs_truncated: true,
      dialog_actions_unused: [{ step: 2, answer: 'dismiss' }],
    })], bodies),
  );
  assert.deepEqual(bodies[0].actions, flow.actions);
  assert.equal(report.passed, true);
  assert.equal(report.dialogs[0].viewport, 'desktop');
  assert.equal(report.dialogs[0].detail.handled, 'unconfirmed');
  assert.equal(report.dialogs[0].detail.answer, 'accept');
  assert.equal(report.dialogs_truncated, true);
  assert.deepEqual(report.dialog_actions_unused, [{ viewport: 'desktop', detail: { step: 2, answer: 'dismiss' } }]);
  assert.match(formatVerifyReport(report).join('\n'), /dialog answer unused: \[desktop\] step 3/);
  assert.match(formatVerifyReport(report).join('\n'), /confirm accept unconfirmed by dialog_action/);
  assert.equal(JSON.stringify(report).includes('private prompt answer'), false);
  assert.match(report.steps[0].name, /dialog accept/);
});

test('dialog contract refuses invalid answers and documents both valid variants', async () => {
  assert.throws(() => normalizeVerifyFlow({ actions: [{ dialog: 'yes' }] }), /dialog must be/);
  assert.throws(() => normalizeVerifyFlow({ actions: [{ dialog: 'dismiss', text: 'x' }] }), /only with "accept"/);
  assert.throws(() => normalizeVerifyFlow({ actions: [{ dialog: 'accept', text: 'x'.repeat(1001) }] }), /at most 1000/);
  assert.deepEqual(normalizeVerifyFlow({ actions: [{ dialog: 'dismiss' }] }).actions, [{ dialog: 'dismiss' }]);
  const actionVariants = verifyFlowSchema().oneOf[0].properties.actions.items.oneOf;
  assert.ok(actionVariants.some((item) => item.properties.dialog?.const === 'accept' && item.properties.text?.maxLength === 1000));
  assert.ok(actionVariants.some((item) => item.properties.dialog?.const === 'dismiss' && !item.properties.text));
  await assert.rejects(
    () => runVerification({ url: 'http://127.0.0.1:65534' }, normalizeVerifyFlow({ actions: [{ dialog: 'accept' }] })),
    /require a hosted project browser; no local browser actions ran/,
  );
});

test('authenticated flow fields reach every hosted viewport without changing anonymous requests', async () => {
  const authenticated = normalizeVerifyFlow({
    actions: [
      { upload: '#avatar', file: 'data:image/png;base64,cG5n', name: 'shot.png' },
      { screenshot: 'signed-in' },
    ],
    auth: { user_id: 'usr_fixture' },
    local_storage: { sw_auth: 'session_fixture' },
    cookies: [{ name: '__Host-token', value: 'cookie_fixture' }],
    headers: { Authorization: 'Bearer user_fixture' },
    viewports: ['desktop', 'mobile'],
  });
  const bodies = [];
  await runVerification(
    { project_id: 'fixture', url: 'https://fixture.somewhere.site/account' },
    authenticated,
    fixtureClient([browserReport(), browserReport()], bodies),
  );
  assert.equal(bodies.length, 2);
  assert.ok(bodies.every((body) => body.auth.user_id === 'usr_fixture'));
  assert.ok(bodies.every((body) => body.local_storage.sw_auth === 'session_fixture'));
  assert.ok(bodies.every((body) => body.cookies[0].name === '__Host-token'));
  assert.ok(bodies.every((body) => body.headers.Authorization === 'Bearer user_fixture'));
  assert.ok(bodies.every((body) => body.actions[0].upload === '#avatar' && body.actions[1].screenshot === 'signed-in'));

  const anonymousBodies = [];
  await runVerification(
    { project_id: 'fixture' },
    normalizeVerifyFlow({ viewports: ['desktop'] }),
    fixtureClient([browserReport()], anonymousBodies),
  );
  for (const field of ['auth', 'local_storage', 'cookies', 'headers']) {
    assert.equal(field in anonymousBodies[0], false, `anonymous verification must omit ${field}`);
  }
});

test('verification refuses session data without project scope and local impersonation before opening a browser', async () => {
  await assert.rejects(
    () => runVerification(
      { url: 'https://third-party.test' },
      normalizeVerifyFlow({ cookies: [{ name: 'session', value: 'secret' }] }),
      fixtureClient([browserReport()]),
    ),
    /needs --project/,
  );
  await assert.rejects(
    () => runVerification(
      { url: 'http://127.0.0.1:65534' },
      normalizeVerifyFlow({ auth: { user_id: 'usr_fixture' } }),
    ),
    /impersonation is not available against a local address/,
  );
});

test('verification rejects malformed and oversized session seed fields', () => {
  assert.throws(() => normalizeVerifyFlow({ auth: { user_id: '' } }), /auth must be/);
  assert.throws(() => normalizeVerifyFlow({ cookies: [{ name: '', value: 'x' }] }), /cookies\[0\]/);
  assert.throws(() => normalizeVerifyFlow({ headers: { Authorization: 42 } }), /only string values/);
  assert.throws(
    () => normalizeVerifyFlow({ local_storage: { sw_auth: 'x'.repeat(9 * 1024) } }),
    /session data is too large.*Remove unused local storage entries, cookies, or headers/,
  );
});

test('verify --session and repeatable --cookie seed both hosted viewports', async () => {
  const bodies = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/v1/browser/test') {
        bodies.push(JSON.parse(body));
        res.end(JSON.stringify({ ok: true, data: browserReport({ steps: [] }) }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: req.url }));
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  const home = mkdtempSync(join(tmpdir(), 'sw-verify-session-home-'));
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({ token: 'smt_fixture' }));

  const result = await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [
      join(process.cwd(), 'dist/index.js'),
      'verify', '--project', 'fixture', '--url', 'https://fixture.somewhere.site/account',
      '--session', 'session_fixture',
      '--cookie', 'session=cookie_fixture',
      '--cookie', 'theme=dark',
      '--json',
    ], {
      env: {
        ...process.env,
        HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`,
        USERPROFILE: home,
        SOMEWHERE_API_URL: `http://127.0.0.1:${port}/v1`,
        CI: '1',
        SOMEWHERE_NO_NOTIFICATIONS: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
  await new Promise((resolvePromise) => server.close(resolvePromise));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).passed, true);
  assert.equal(bodies.length, 2);
  assert.ok(bodies.every((body) => body.local_storage.sw_auth === 'session_fixture'));
  assert.ok(bodies.every((body) => body.cookies.length === 2));
  assert.deepEqual(bodies.map((body) => body.viewport).sort(), ['desktop', 'mobile']);
});

test('a third action failure names step 3 and its viewport', async () => {
  const failed = browserReport({
    passed: false,
    steps: [
      { step: 0, action: 'fill', ok: true },
      { step: 1, action: 'click', ok: true },
      { step: 2, action: 'expect', ok: false, error: 'Expected #status to contain Saved.' },
    ],
  });
  const report = await runVerification(
    { project_id: 'fixture' },
    normalizeVerifyFlow({ actions, viewports: ['desktop', 'mobile'] }),
    fixtureClient([browserReport(), failed]),
  );
  assert.equal(report.passed, false);
  assert.match(report.verdict, /step 3 \(expect #status\) failed at mobile/);
  assert.ok(formatVerifyReport(report)[0].includes('step 3'));
});

test('an unexpected 500 fails network health and the one-line verdict', async () => {
  const failed = browserReport({
    passed: false,
    failed_requests: [{ status: 500, method: 'GET', url: 'https://fixture.somewhere.site/api/broken' }],
  });
  const report = await runVerification(
    { project_id: 'fixture' },
    normalizeVerifyFlow({ actions: [], viewports: ['desktop'] }),
    fixtureClient([failed]),
  );
  assert.equal(report.passed, false);
  assert.equal(report.health.network.passed, false);
  assert.match(report.verdict, /^FAIL — GET \/api\/broken answered 500 at desktop, which the flow did not declare\. .*A 500 is a server error: fix it/);
});

test('a transport failure with no HTTP status keeps the generic request-failure verdict', async () => {
  const report = await runVerification(
    { project_id: 'fixture' },
    normalizeVerifyFlow({ actions: [], viewports: ['desktop'] }),
    fixtureClient([browserReport({ passed: false, failed_requests: [{ status: 0, method: 'GET', url: 'https://fixture.somewhere.site/api/x', error_text: 'net::ERR_FAILED' }] })]),
  );
  assert.equal(report.passed, false);
  assert.match(report.verdict, /unexpected request failure/);
  assert.deepEqual(report.undeclared_statuses, []);
});

test('a missing final screenshot fails verification instead of returning a false green', async () => {
  const report = await runVerification(
    { project_id: 'fixture' },
    normalizeVerifyFlow({ actions: [], viewports: ['mobile'] }),
    fixtureClient([browserReport({ screenshots: [] })]),
  );
  assert.equal(report.passed, false);
  assert.match(report.verdict, /screenshot capture failed at mobile/);
});

test('deploy --verify runs the flow after deploy and includes its structured report in JSON', async () => {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/v1/deploy') {
        res.end(JSON.stringify({
          ok: true,
          data: { project_id: 'fixture', url: 'https://fixture.somewhere.site', has_functions: false, files: 1 },
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/browser/test') {
        res.end(JSON.stringify({ ok: true, data: browserReport() }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: req.url }));
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  const home = mkdtempSync(join(tmpdir(), 'sw-verify-home-'));
  const project = mkdtempSync(join(tmpdir(), 'sw-verify-project-'));
  mkdirSync(join(home, '.somewhere'), { recursive: true });
  writeFileSync(join(home, '.somewhere', 'config.json'), JSON.stringify({ token: 'smt_fixture' }));
  writeFileSync(join(project, '.somewhere.json'), JSON.stringify({ project_id: 'fixture', name: 'fixture', subdomain: 'fixture' }));
  writeFileSync(join(project, 'index.html'), '<h1>Fixture</h1>');
  writeFileSync(join(project, 'flow.json'), JSON.stringify({ actions, expect_requests: [{ path: '/api/private', status: 401 }] }));

  const result = await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [join(process.cwd(), 'dist/index.js'), 'deploy', '--verify', 'flow.json', '--json'], {
      cwd: project,
      env: {
        ...process.env,
        HOME: home, SOMEWHERE_CONFIG_DIR: `${home}/.somewhere`,
        USERPROFILE: home,
        SOMEWHERE_API_URL: `http://127.0.0.1:${port}/v1`,
        CI: '1',
        SOMEWHERE_NO_NOTIFICATIONS: '1',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
  await new Promise((resolvePromise) => server.close(resolvePromise));
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.verification.passed, true);
  assert.equal(payload.verification.screenshots.length, 2);
});

test('verify URL keeps linked ownership only for authenticated matching origins', async () => {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const token = req.headers.authorization;
      if (req.method === 'GET' && req.url === '/v1/projects/linked/urls') {
        requests.push({ kind: 'lookup', token });
        res.end(JSON.stringify({ ok: true, data: {
          prod_fallback: 'https://linked.somewhere.site',
          prod: 'https://custom.example',
        } }));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/projects/temp/urls') {
        requests.push({ kind: 'temp-lookup', token });
        res.end(JSON.stringify({ ok: true, data: { prod_fallback: 'https://temp.somewhere.site' } }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/browser/test') {
        const body = JSON.parse(raw);
        requests.push({ kind: 'browser', token, body });
        if (body.project_id === 'linked' && body.url.startsWith('https://other.somewhere.site')) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: 'VALIDATION_ERROR', message: 'url origin is not routed to this project' }));
          return;
        }
        if (body.actions.length && !body.project_id) {
          res.statusCode = 403;
          res.end(JSON.stringify({ ok: false, error: 'BROWSER_ORIGIN_NOT_AUTHORIZED', message: 'Project context is required.' }));
          return;
        }
        res.end(JSON.stringify({ ok: true, data: browserReport({
          steps: body.actions.map((action, step) => ({ step, action: Object.keys(action)[0], ok: true })),
          request_expectations: [],
        }) }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: req.url }));
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = server.address();
  const app = mkdtempSync(join(tmpdir(), 'sw-verify-context-app-'));
  const configDir = mkdtempSync(join(tmpdir(), 'sw-verify-context-config-'));
  writeFileSync(join(app, '.somewhere.json'), JSON.stringify({ project_id: 'linked', name: 'linked', subdomain: 'linked' }));
  writeFileSync(join(app, 'flow.json'), JSON.stringify({ actions: [{ click: '#save' }], viewports: ['desktop'] }));
  writeFileSync(join(app, 'inspect.json'), JSON.stringify({ viewports: ['desktop'] }));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_primary', user: { email: '', username: '' } }));
  const env = {
    ...process.env,
    SOMEWHERE_CONFIG_DIR: configDir,
    SOMEWHERE_API_URL: `http://127.0.0.1:${port}/v1`,
    CI: '1',
    SOMEWHERE_NO_NOTIFICATIONS: '1',
  };
  async function run(args) {
    return await new Promise((resolvePromise) => {
      const child = spawn(process.execPath, [join(process.cwd(), 'dist/index.js'), 'verify', ...args], { cwd: app, env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
    });
  }
  try {
    let result = await run(['--url', 'https://linked.somewhere.site/account', '--flow', 'flow.json', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(requests.at(-1).body.project_id, 'linked');
    assert.equal(requests.at(-1).body.url, 'https://linked.somewhere.site/account');

    result = await run(['--url', 'https://custom.example/account', '--flow', 'flow.json', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(requests.at(-1).body.project_id, 'linked');

    rmSync(join(app, '.somewhere.json'));
    result = await run(['--url', 'https://linked.somewhere.site', '--flow', 'flow.json']);
    assert.equal(result.status, 2);
    assert.match(result.stdout, /BROWSER_ORIGIN_NOT_AUTHORIZED/);
    assert.equal(requests.at(-1).body.project_id, undefined);
    writeFileSync(join(app, '.somewhere.json'), JSON.stringify({ project_id: 'linked', name: 'linked', subdomain: 'linked' }));

    result = await run(['--url', 'https://third-party.example', '--flow', 'inspect.json', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(requests.at(-1).body.project_id, undefined);

    const beforeDenied = requests.length;
    result = await run(['--url', 'https://third-party.example', '--flow', 'flow.json']);
    assert.equal(result.status, 2);
    assert.match(result.stdout, /BROWSER_ORIGIN_NOT_AUTHORIZED, HTTP 403/);
    assert.match(result.stdout, /--project <your-project-id>/);
    assert.equal(requests.length, beforeDenied + 2);
    assert.equal(requests.at(-1).body.project_id, undefined);

    const beforeSeed = requests.length;
    result = await run(['--url', 'https://third-party.example', '--flow', 'inspect.json', '--cookie', 'session=secret']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /needs --project/);
    assert.equal(requests.length, beforeSeed + 1, 'no browser request may receive a seed for an unrelated origin');
    assert.equal(requests.at(-1).kind, 'lookup');

    result = await run(['--project', 'linked', '--url', 'https://other.somewhere.site', '--flow', 'flow.json']);
    assert.equal(result.status, 2);
    assert.match(result.stdout, /not routed to this project/);
    assert.equal(requests.at(-1).body.project_id, 'linked');

    result = await run(['--project', 'linked', '--url', 'https://linked.somewhere.site', '--flow', 'flow.json', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(requests.at(-1).body.project_id, 'linked');

    writeFileSync(join(configDir, 'temp-session.json'), JSON.stringify({
      token: 'smt_temporary',
      temp_expires_at: new Date(Date.now() + 60_000).toISOString(),
      project: { project_id: 'temp', name: 'temp', subdomain: 'temp' },
    }));
    result = await run(['--url', 'https://temp.somewhere.site', '--flow', 'flow.json', '--json']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(requests.at(-1).body.project_id, 'temp');
    assert.equal(requests.at(-1).token, 'Bearer smt_temporary');
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
    rmSync(app, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});


test('verify --path selects an app path and rejects URL escapes without changing defaults', async () => {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && /^\/v1\/projects\/(linked|chosen)\/urls$/.test(req.url)) {
        requests.push({ method: 'GET', path: req.url });
        res.end(JSON.stringify({ ok: true, data: { prod_fallback: 'https://app.somewhere.site/' } }));
      } else if (req.method === 'POST' && req.url === '/v1/browser/test') {
        const body = JSON.parse(raw);
        requests.push({ method: 'POST', body });
        res.end(JSON.stringify({ ok: true, data: browserReport({ steps: [], request_expectations: [] }) }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND', message: req.url }));
      }
    });
  });
  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const app = mkdtempSync(join(tmpdir(), 'sw-verify-path-app-'));
  const configDir = mkdtempSync(join(tmpdir(), 'sw-verify-path-config-'));
  writeFileSync(join(app, '.somewhere.json'), JSON.stringify({ project_id: 'linked', name: 'linked' }));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_fixture', user: { email: '', username: '' } }));
  const env = { ...process.env, SOMEWHERE_CONFIG_DIR: configDir,
    SOMEWHERE_API_URL: `http://127.0.0.1:${server.address().port}/v1`, CI: '1', SOMEWHERE_NO_NOTIFICATIONS: '1' };
  const cli = join(process.cwd(), 'dist/index.js');
  const run = (args, json = true) => new Promise(resolvePromise => {
    const child = spawn(process.execPath, [cli, 'verify', ...args, ...(json ? ['--json'] : [])], { cwd: app, env });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', status => resolvePromise({ status, stdout, stderr }));
  });
  try {
    for (const [args, project, url] of [
      [['--path', '/settings'], 'linked', 'https://app.somewhere.site/settings'],
      [['--project', 'chosen', '--path', 'settings/profile?tab=security%20keys&return=%2Fhome#password'], 'chosen',
        'https://app.somewhere.site/settings/profile?tab=security%20keys&return=%2Fhome#password'],
    ]) {
      requests.length = 0;
      const result = await run(args);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(requests[0], { method: 'GET', path: `/v1/projects/${project}/urls` });
      const browser = requests.filter(row => row.method === 'POST');
      assert.equal(browser.length, 2);
      for (const row of browser) {
        assert.equal(row.body.project_id, project);
        assert.equal(row.body.url, url);
      }
    }
    for (const path of ['https://other.example/settings', '//other.example/settings', 'javascript:alert(1)', '/\\other.example/settings', ' /settings']) {
      requests.length = 0;
      const result = await run(['--path', path]);
      assert.equal(result.status, 1);
      assert.match(JSON.parse(result.stdout).message, /--path must be a relative app path/);
      assert.deepEqual(requests, [], 'invalid paths make no API or browser request');
    }
    for (const args of [
      ['--url', 'https://app.somewhere.site', '--path', '/settings'],
      ['https://app.somewhere.site', '--path', '/settings'],
    ]) {
      requests.length = 0;
      const result = await run(args);
      assert.equal(result.status, 1);
      assert.match(JSON.parse(result.stdout).message, /Pass --url or --path, not both/);
      assert.deepEqual(requests, []);
    }
    requests.length = 0;
    const unchanged = await run([]);
    assert.equal(unchanged.status, 0, unchanged.stdout + unchanged.stderr);
    assert.equal(requests.length, 2, 'default still lets the platform resolve the linked URL');
    for (const row of requests) {
      assert.equal(row.body.project_id, 'linked');
      assert.equal(row.body.url, undefined);
      assert.deepEqual(row.body.actions, []);
    }
    const reportPath = join(configDir, 'explicit-report.json');
    const summary = await run(['--out', reportPath]);
    assert.equal(summary.status, 0, summary.stdout + summary.stderr);
    assert.deepEqual(Object.keys(JSON.parse(summary.stdout)).slice(0, 2), ['passed', 'mode']);
    assert.equal(JSON.parse(summary.stdout).passed, true);
    assert.equal(JSON.parse(summary.stdout).outcome, 'passed');
    assert.equal(JSON.parse(readFileSync(reportPath, 'utf8')).passed, true);
    assert.equal(statSync(reportPath).mode & 0o777, 0o600);
    requests.length = 0;
    const existing = await run(['--out', reportPath]);
    assert.equal(existing.status, 1, 'an existing report is never overwritten');
    assert.deepEqual(requests, [], 'an existing output path refuses before a paid browser run');
    assert.equal(JSON.parse(readFileSync(reportPath, 'utf8')).passed, true);
    const unusualPath = join(configDir, 'private\nreport.json');
    const human = await run(['--out', unusualPath], false);
    assert.equal(human.status, 0, human.stdout + human.stderr);
    assert.match(human.stdout, /full report saved to --out destination/);
    assert.doesNotMatch(human.stdout, /private|report\.json/);
    assert.equal(JSON.parse(readFileSync(unusualPath, 'utf8')).passed, true);
    requests.length = 0;
    const explicit = await run(['--project', 'chosen', '--url', 'https://app.somewhere.site/existing?x=1']);
    assert.equal(explicit.status, 0, explicit.stdout + explicit.stderr);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].body.url, 'https://app.somewhere.site/existing?x=1');
  } finally {
    await new Promise(resolvePromise => server.close(resolvePromise));
    rmSync(app, { recursive: true, force: true });
    rmSync(configDir, { recursive: true, force: true });
  }
});
