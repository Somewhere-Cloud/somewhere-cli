import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

import {
  normalizeBrowserActions,
  parseExpectFlag,
  parseExpectedRequestFlag,
  parseFillFlag,
  parseSelectFlag,
  parseUploadFlag,
  MAX_BROWSER_UPLOAD_BYTES,
  matchesExpectedBrowserRequest,
  resolveBrowserRequestExpectations,
} from '../dist/lib/browser-actions.js';
import { executeLocalAction, executeLocalActions } from '../dist/lib/browser-run.js';
import { DOM_OUTLINE_SCRIPT } from '../runtime/browser-probes.mjs';

function fakeSession(mode = 'success') {
  return {
    async send(method, params) {
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('fixture png').toString('base64') };
      }
      assert.equal(method, 'Runtime.evaluate');
      const expression = String(params.expression);
      if (mode === 'missing') {
        if (expression.includes('input instanceof HTMLInputElement')) {
          return { exceptionDetails: { text: 'upload target must be an <input type="file">' } };
        }
        if (expression.includes('querySelectorAll')) {
          return { result: { value: { count: 0, text: '', textMatched: false, visible: false } } };
        }
        if (expression === 'document.title') {
          return { exceptionDetails: { text: 'ReferenceError: missing value' } };
        }
        if (expression.includes('querySelector')) {
          return { result: { value: expression.includes('return false') ? false : 'selector did not match any element' } };
        }
      }
      if (expression.includes('querySelectorAll')) {
        return { result: { value: { count: 1, text: 'Saved', textMatched: true, visible: true } } };
      }
      if (expression.includes('new File')) {
        return { result: { value: { name: 'shot.png', type: 'image/png', size: 7 } } };
      }
      if (expression.includes('querySelector') && expression.includes('return false')) {
        return { result: { value: true } };
      }
      if (expression.includes('querySelector')) return { result: { value: '' } };
      if (expression === 'document.title') return { result: { value: 'Fixture title' } };
      return { result: { value: undefined } };
    },
  };
}

test('shared JSON action contract accepts every step type in order', () => {
  const result = normalizeBrowserActions([
    { click: '#open' },
    { fill: '#email', value: 'a@b.co' },
    { upload: '#avatar', file: 'data:image/png;base64,cG5n', name: 'shot.png' },
    { select: '#plan', value: 'pro' },
    { wait: '#ready' },
    { wait: 10 },
    { expect: { selector: '.saved', text: 'Saved', visible: true, count: 1 } },
    { screenshot: 'after-save' },
    { eval: 'document.title' },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.actions.length, 9);
});

test('local text expect checks every matching DOM node without CSS-transformed casing', async () => {
  const nodes = [
    { innerText: 'FREEZE THE LAUNCH', textContent: 'Freeze the launch Hidden child', value: '', closest: () => null, getBoundingClientRect: () => ({ width: 10, height: 10 }) },
    { innerText: 'RECORD DEMO VIDEO', textContent: 'Record demo video', value: '', closest: () => null, getBoundingClientRect: () => ({ width: 10, height: 10 }) },
    { innerText: 'HIDDEN ONLY', textContent: 'Hidden only', value: '', closest: () => ({}), getBoundingClientRect: () => ({ width: 0, height: 0 }) },
  ];
  const session = {
    async send(_method, params) {
      return { result: { value: vm.runInNewContext(params.expression, {
        document: { querySelectorAll: () => nodes },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
      }) } };
    },
  };
  for (const text of ['Freeze the launch', 'Record demo video']) {
    const result = await executeLocalAction(session, { expect: { selector: '.card', text, count: 3 } }, Date.now() + 1000);
    assert.equal(result.ok, true, result.error);
  }
  const missing = await executeLocalAction(session, { expect: { selector: '.card', text: 'Not present' } }, Date.now() + 1000);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /text did not contain "Not present"/);
  const hidden = await executeLocalAction(session, { expect: { selector: '.card', text: 'Hidden only' } }, Date.now() + 1000);
  assert.equal(hidden.ok, false);
  assert.match(hidden.error, /text did not contain "Hidden only"/);
  const hiddenChild = await executeLocalAction(session, { expect: { selector: '.card', text: 'Hidden child' } }, Date.now() + 1000);
  assert.equal(hiddenChild.ok, false);
  nodes[0].textContent = 'undefined';
  nodes[0].innerText = 'undefined';
  const countOnly = await executeLocalAction(session, { expect: { selector: '.card', count: 3 } }, Date.now() + 1000);
  assert.equal(countOnly.ok, true, countOnly.error);
});

test('shared JSON action contract rejects missing selectors and invalid eval', () => {
  assert.equal(normalizeBrowserActions([{ click: '' }]).ok, false);
  assert.equal(normalizeBrowserActions([{ fill: '', value: 'x' }]).ok, false);
  assert.equal(normalizeBrowserActions([{ upload: '', file: 'cG5n' }]).ok, false);
  assert.equal(normalizeBrowserActions([{ upload: '#avatar', file: 'not base64!' }]).ok, false);
  assert.equal(normalizeBrowserActions([{ select: '', value: 'x' }]).ok, false);
  assert.equal(normalizeBrowserActions([{ wait: '' }]).ok, false);
  assert.equal(normalizeBrowserActions([{ expect: { selector: '', visible: true } }]).ok, false);
  assert.equal(normalizeBrowserActions([{ screenshot: '' }]).ok, false);
  assert.equal(normalizeBrowserActions([{ eval: '' }]).ok, false);
});

test('repeatable flag parsers map to the same JSON contract', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-browser-upload-'));
  writeFileSync(join(fixtureDir, 'shot.png'), Buffer.from('real png bytes'));
  assert.deepEqual(parseFillFlag('#email=a@b.co'), { fill: '#email', value: 'a@b.co' });
  assert.deepEqual(parseUploadFlag('#avatar=shot.png', fixtureDir), {
    upload: '#avatar',
    file: `data:image/png;base64,${Buffer.from('real png bytes').toString('base64')}`,
    name: 'shot.png',
  });
  assert.deepEqual(parseSelectFlag('#plan=pro'), { select: '#plan', value: 'pro' });
  assert.deepEqual(parseExpectFlag('.saved:text=Ready'), { expect: { selector: '.saved', text: 'Ready' } });
  assert.deepEqual(parseExpectFlag('#new-book-title:value=Kindred'), { expect: { selector: '#new-book-title', value: 'Kindred' } });
  assert.deepEqual(parseExpectFlag('.dialog:visible=false'), { expect: { selector: '.dialog', visible: false } });
  assert.deepEqual(parseExpectFlag('.row:count=2'), { expect: { selector: '.row', count: 2 } });
});

test('wait accepts the documented object selector form and rejects an ambiguous object with the accepted shape', () => {
  assert.deepEqual(normalizeBrowserActions([{ wait: { selector: '#ready' } }]), { ok: true, actions: [{ wait: { selector: '#ready' } }] });
  const invalid = normalizeBrowserActions([{ wait: { text: 'Ready' } }]);
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /\{ "selector": "#ready" \}/);
});

test('local upload paths preserve bytes, filename, and MIME type while unsafe inputs fail before navigation', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-browser-upload-contract-'));
  writeFileSync(join(fixtureDir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  mkdirSync(join(fixtureDir, 'folder'));
  writeFileSync(join(fixtureDir, 'large.bin'), Buffer.alloc(MAX_BROWSER_UPLOAD_BYTES + 1));

  const normalized = normalizeBrowserActions([{ upload: '#file', file: './shot.png' }], fixtureDir);
  assert.equal(normalized.ok, true);
  assert.equal(normalized.actions[0].name, 'shot.png');
  assert.match(normalized.actions[0].file, /^data:image\/png;base64,/);
  assert.deepEqual(
    Buffer.from(normalized.actions[0].file.split(',')[1], 'base64'),
    readFileSync(join(fixtureDir, 'shot.png')),
  );

  const directory = normalizeBrowserActions([{ upload: '#file', file: './folder' }], fixtureDir);
  assert.equal(directory.ok, false);
  assert.match(directory.error, /not a regular file/);
  const oversized = normalizeBrowserActions([{ upload: '#file', file: './large.bin' }], fixtureDir);
  assert.equal(oversized.ok, false);
  assert.match(oversized.error, /BROWSER_UPLOAD_TOO_LARGE/);
  assert.match(oversized.error, /10 MB/);
});

test('each local action succeeds and reports its own result', async () => {
  const screenshotPrefix = join(mkdtempSync(join(tmpdir(), 'sw-browser-screenshot-')), 'browser');
  const actions = [
    { click: '#open' },
    { fill: '#email', value: 'a@b.co' },
    { upload: '#avatar', file: 'data:image/png;base64,cG5n', name: 'shot.png' },
    { select: '#plan', value: 'pro' },
    { wait: '#ready' },
    { expect: { selector: '.saved', text: 'Saved', visible: true, count: 1 } },
    { screenshot: 'after-save' },
    { eval: 'document.title' },
  ];
  const results = [];
  for (const action of actions) {
    results.push(await executeLocalAction(fakeSession(), action, Date.now() + 1000, screenshotPrefix));
  }
  assert.ok(results.every((result) => result.ok));
  const screenshot = results.find((result) => result.action === 'screenshot');
  assert.equal(readFileSync(screenshot.path, 'utf8'), 'fixture png');
  assert.equal(results.at(-1).result, 'Fixture title');
});

test('selector actions fail with a reason when the selector does not exist', async () => {
  const actions = [
    { click: '#missing' },
    { fill: '#missing', value: 'x' },
    { upload: '#missing', file: 'data:image/png;base64,cG5n', name: 'shot.png' },
    { select: '#missing', value: 'x' },
    { wait: '#missing' },
    { expect: { selector: '#missing', visible: true } },
  ];
  for (const action of actions) {
    const result = await executeLocalAction(fakeSession('missing'), action, Date.now() - 1);
    assert.equal(result.ok, false);
    assert.match(result.error, /missing|did not match|timed out|upload target/i);
  }
});

test('eval failure is reported and stops being a false pass', async () => {
  const result = await executeLocalAction(fakeSession('missing'), { eval: 'document.title' }, Date.now() + 1000);
  assert.equal(result.ok, false);
  assert.match(result.error, /ReferenceError/);
});

test('a failed action stops the sequence and preserves its index in the report order', async () => {
  const results = await executeLocalActions(
    fakeSession('missing'),
    [{ click: '#missing' }, { eval: 'document.title' }],
    Date.now() + 1000,
  );
  assert.equal(results.length, 1);
  assert.equal(results[0].step, 0);
  assert.equal(results[0].action, 'click');
  assert.equal(results[0].ok, false);
});

test('expected request matching excludes only the exact expected status', () => {
  const expected = [parseExpectedRequestFlag('/api/tasks:401')];
  assert.equal(matchesExpectedBrowserRequest({ url: 'http://localhost/api/tasks', status: 401 }, expected), true);
  assert.equal(matchesExpectedBrowserRequest({ url: 'http://localhost/api/tasks', status: 500 }, expected), false);
  assert.equal(resolveBrowserRequestExpectations(expected, [{ url: 'http://localhost/api/tasks', status: 401 }])[0].ok, true);
  const missed = resolveBrowserRequestExpectations(expected, [{ url: 'http://localhost/api/tasks', status: 500 }])[0];
  assert.equal(missed.ok, false);
  assert.match(missed.error, /saw 500/);
});

test('vendored outline probe carries the platform visibility annotations', () => {
  assert.match(DOM_OUTLINE_SCRIPT, /visible/);
  assert.match(DOM_OUTLINE_SCRIPT, /disabled/);
  assert.match(DOM_OUTLINE_SCRIPT, /aria-hidden/);
});

//  — a CSS attribute selector carries its own "=", so first-"="
// splitting cut the selector in half and tried to open the remainder as a path.
test('upload mappings take the file path from the last equals so attribute selectors survive', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-upload-split-'));
  writeFileSync(join(fixtureDir, 'shot.png'), 'png');
  writeFileSync(join(fixtureDir, 'a=b.png'), 'png');

  // The reported break: this used to resolve the path "y]=./shot.png".
  const attribute = parseUploadFlag('[data-testid=file]=./shot.png', fixtureDir);
  assert.equal(attribute.upload, '[data-testid=file]');
  assert.equal(attribute.name, 'shot.png');

  // Multiple equals in the selector still leave the path whole.
  const multi = parseUploadFlag('[data-x=y][data-z=w]=./shot.png', fixtureDir);
  assert.equal(multi.upload, '[data-x=y][data-z=w]');
  assert.equal(multi.name, 'shot.png');

  // A pseudo-CLASS uses a single colon and is untouched by the "::" form.
  const pseudoClass = parseUploadFlag('input:not([disabled])=./shot.png', fixtureDir);
  assert.equal(pseudoClass.upload, 'input:not([disabled])');
  assert.equal(pseudoClass.name, 'shot.png');

  // The explicit form is there for a path that itself contains "=".
  const explicit = parseUploadFlag('[data-testid=file]::./a=b.png', fixtureDir);
  assert.equal(explicit.upload, '[data-testid=file]');
  assert.equal(explicit.name, 'a=b.png');
});

test('the simple upload mapping and the fill/select splits are byte-for-byte unchanged', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-upload-compat-'));
  writeFileSync(join(fixtureDir, 'photo.png'), 'png');

  const simple = parseUploadFlag('#avatar=./photo.png', fixtureDir);
  assert.deepEqual(
    { upload: simple.upload, name: simple.name },
    { upload: '#avatar', name: 'photo.png' },
  );

  // fill/select values routinely contain "=", so the first one still splits.
  assert.deepEqual(parseFillFlag('#q=a=b'), { fill: '#q', value: 'a=b' });
  assert.deepEqual(parseSelectFlag('#plan=pro=1'), { select: '#plan', value: 'pro=1' });
});

test('fill and select split at the first equals outside the selector brackets', () => {
  for (const [selector, value] of [
    ['[data-testid=auth-email]', 'a@b.co'],
    ['[data-testid="auth-email"]', 'a@b.co'],
    ["input[name='q']", 'x'],
    ['[data-x="a=b"]', 'c=d'],
    ['[data-x="a]=b"]', 'c'],
    [String.raw`[data-x="a\"]=b"]`, 'c'],
    ['form:not([data-x=")"]) input', 'x'],
    [String.raw`#a\=b`, 'c'],
    [String.raw`.w-\[10px`, 'c'],
    ["aria/Bob's name", 'x'],
    ['#email', ''],
    ['[data-x=y]', ''],
    ['#q', String.raw` "a=b" [c]=(d '\ `],
  ]) {
    const raw = `${selector}=${value}`;
    assert.deepEqual(parseFillFlag(raw), { fill: selector, value }, raw);
    assert.deepEqual(parseSelectFlag(raw), { select: selector, value }, raw);
  }
});

test('fill and select refuse a mapping with no clear selector and do not repeat it', () => {
  for (const raw of [
    '', '=hunter2', ' =hunter2', '#private-field', '[private-field=hunter2]', '[private-field=x=hunter2',
    '[private-field="x]=hunter2', 'input:not([private-field=x]=hunter2', '[private-field)=x]=hunter2',
    'private-field]=hunter2', String.raw`#private-field\=hunter2`,
  ]) {
    for (const [flag, parse] of [['--fill', parseFillFlag], ['--select', parseSelectFlag]]) {
      assert.throws(() => parse(raw), (err) => {
        assert.ok(err.message.startsWith(`${flag} expects <selector>=<value>`));
        assert.doesNotMatch(err.message, /private-field|hunter2/);
        return true;
      }, `expected ${flag} ${raw} to be refused`);
    }
  }
});

test('an upload mapping missing either side fails locally with actionable copy', () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'sw-upload-invalid-'));
  for (const raw of ['#avatar', '=./photo.png', '#avatar=', '#avatar::', '::./photo.png']) {
    assert.throws(
      () => parseUploadFlag(raw, fixtureDir),
      (err) => {
        assert.match(err.message, /--upload expects <selector>=<file>/);
        assert.match(err.message, /LAST "="/);
        assert.match(err.message, /<selector>::<file>/);
        return true;
      },
      `expected ${raw} to be rejected`,
    );
  }
});

test('frame is carried onto each action for the platform, never dropped', () => {
  const normalized = normalizeBrowserActions([
    { click: '#ok' },
    { fill: 'input[name=cardnumber]', value: '4242', frame: '#card iframe' },
    { eval: 'document.title', frame: ' own ' },
    { expect: { selector: '#inner', visible: true }, frame: 1 },
    { wait: '#inner', frame: 'own' },
  ]);
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  assert.deepEqual(normalized.actions, [
    { click: '#ok' },
    { fill: 'input[name=cardnumber]', value: '4242', frame: '#card iframe' },
    { eval: 'document.title', frame: 'own' },
    { expect: { selector: '#inner', visible: true }, frame: '1' },
    { wait: '#inner', frame: 'own' },
  ]);
});

test('whole-page actions and malformed frames refuse "frame" instead of ignoring it', () => {
  for (const [action, reason] of [
    [{ goto: '/club', frame: 'own' }, /goto applies to the whole page/],
    [{ dialog: 'accept', frame: 'own' }, /dialog applies to the whole page/],
    [{ wait: 500, frame: 'own' }, /a fixed wait applies to the whole page/],
    [{ eval: '1', frame: '' }, /frame must be a frame name/],
    [{ eval: '1', frame: -1 }, /frame must be a frame name/],
  ]) {
    const result = normalizeBrowserActions([action]);
    assert.equal(result.ok, false, JSON.stringify(action));
    assert.match(result.error, reason);
  }
});

test('the local browser refuses a framed action rather than running it on the top page', async () => {
  const [result] = await executeLocalActions(fakeSession(), [{ eval: 'document.title', frame: 'own' }], Date.now() + 5_000);
  assert.equal(result.ok, false);
  assert.match(result.error, /require a hosted project browser/);
});

test('frames passes through the --actions intake unchanged, and malformed shapes are refused', () => {
  const ok = normalizeBrowserActions([{ click: '#open' }, { frames: { count: 6, interval_ms: 150, selector: ' #menu ' } }]);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.actions[1], { frames: { count: 6, interval_ms: 150, selector: '#menu' } });
  // Bounds belong to the platform (one source of truth): an out-of-range count is forwarded and refused there by index.
  assert.deepEqual(normalizeBrowserActions([{ frames: { count: 50, interval_ms: 100 } }]).actions, [{ frames: { count: 50, interval_ms: 100 } }]);
  for (const bad of [{ frames: 6 }, { frames: { count: 3 } }, { frames: { count: 3, interval_ms: 100, every: 2 } }, { frames: { count: 3, interval_ms: 100, selector: '' } }, { frames: { count: 3, interval_ms: 100 }, frame: 'child' }]) {
    assert.equal(normalizeBrowserActions([bad]).ok, false, JSON.stringify(bad));
  }
});

test('frames on the local loopback browser is refused with the reason, not run partially', async () => {
  const result = await executeLocalAction(fakeSession(), { frames: { count: 3, interval_ms: 100 } }, Date.now() + 1000);
  assert.equal(result.ok, false);
  assert.equal(result.action, 'frames');
  assert.match(result.error, /frames .* runs in the hosted browser/);
});
