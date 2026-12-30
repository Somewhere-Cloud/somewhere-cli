import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { createFeatureTemplate } from '../dist/lib/init-feature-template.js';
import { resolveInitSelection } from '../dist/lib/init-features.js';

// Sign-up already emails a code. The panel used to lead with "Email me a code",
// which sent a second code that replaced the first (six of eight fresh builders
// hit it, Dec 8). The code field now shows from the start, and "Send a new code"
// is the secondary action, saying the earlier code stops working; in an app whose
// sign-up sends no code, it is how the first one is requested.
const files = (ui) => createFeatureTemplate(resolveInitSelection('auth', ui), { appName: 'X' });
const read = (list, path) => { const entry = list.find((f) => f.path === path); assert(entry, path); return entry.content; };

async function loadHook(auth) {
  const state = [];
  let cursor = 0;
  globalThis.__verifyFixture = {
    useAuth: () => auth,
    useState(initial) { const slot = cursor++; if (!(slot in state)) state[slot] = initial; return [state[slot], (value) => { state[slot] = typeof value === 'function' ? value(state[slot]) : value; }]; },
    useEffect(effect) { effect(); },
    authErrorMessage: (reason) => reason.message,
  };
  const emitted = ts.transpileModule(read(files('styled'), 'src/auth/useEmailVerification.ts'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(/^import .*;$/gm, '');
  const path = join(mkdtempSync(join(tmpdir(), 'sw-verify-hook-')), 'hook.mjs');
  writeFileSync(path, 'const { useState, useEffect, useAuth, authErrorMessage } = globalThis.__verifyFixture;\n' + emitted);
  const { useEmailVerification } = await import(path);
  const settle = () => new Promise((r) => setImmediate(r));
  const render = () => { cursor = 0; return useEmailVerification(); };
  render();
  await settle();
  return { render, settle };
}

function stubAuth({ sendError } = {}) {
  const calls = [];
  return {
    calls,
    async emailVerified() { return false; },
    async requestEmailVerification() { calls.push('send'); if (sendError) throw sendError; },
    async verifyEmail(input) { calls.push(['verify', input.code]); if (input.code !== '246810') throw new Error('Incorrect or expired code.'); },
  };
}

test('the code field is there from the start: the sign-up code verifies and nothing is sent', async () => {
  const auth = stubAuth();
  try {
    const { render, settle } = await loadHook(auth);
    let v = render();
    assert.equal(v.status, 'unverified');
    assert.equal(v.sent, false);
    assert.equal('enterCode' in v, false, 'no separate step to open the form');
    v.setCode(' 246810 ');
    v = render();
    assert.equal(v.canSubmit, true);
    await v.submit();
    await settle();
    v = render();
    assert.equal(v.status, 'verified');
    assert.deepEqual(auth.calls, [['verify', '246810']], 'only the verification call, with the trimmed code');
  } finally { delete globalThis.__verifyFixture; }
});

test('an incomplete code is explained without a request, and editing it clears the message', async () => {
  const auth = stubAuth();
  try {
    const { render, settle } = await loadHook(auth);
    render().setCode('111111');
    await render().submit();
    await settle();
    assert.equal(render().error, 'Incorrect or expired code.');
    auth.calls.length = 0;
    for (const code of ['', '12345', '1234567', '12a456']) {
      render().setCode(code);
      let v = render();
      assert.equal(v.codeInvalid, false);
      assert.equal(v.canSubmit, true, 'Verify stays available so it can explain');
      await v.submit();
      await settle();
      v = render();
      assert.equal(v.codeInvalid, true, code);
      assert.equal(v.error, 'Enter the 6-digit code from the email.');
      assert.equal(v.status, 'unverified');
    }
    assert.deepEqual(auth.calls, [], 'nothing was sent');
    render().setCode('246 810');
    assert.equal(render().error, null, 'an older server error does not come back');
    await render().submit();
    await settle();
    assert.equal(render().status, 'verified');
    assert.deepEqual(auth.calls, [['verify', '246810']], 'a code pasted with a space in it is complete');
  } finally { delete globalThis.__verifyFixture; }
});

test('a wrong code fails with the error and leaves the account unverified', async () => {
  const auth = stubAuth();
  try {
    const { render, settle } = await loadHook(auth);
    let v = render();
    v.setCode('111111');
    v = render();
    await v.submit();
    await settle();
    v = render();
    assert.equal(v.status, 'unverified');
    assert.equal(v.error, 'Incorrect or expired code.');
    assert.deepEqual(auth.calls, [['verify', '111111']]);
  } finally { delete globalThis.__verifyFixture; }
});

test('a refused send (429) shows the error and does not claim a new code was sent', async () => {
  const limited = Object.assign(new Error('Too many requests. Try again later.'), { status: 429 });
  const auth = stubAuth({ sendError: limited });
  try {
    const { render, settle } = await loadHook(auth);
    let v = render();
    await v.sendCode();
    await settle();
    v = render();
    assert.equal(v.sent, false);
    assert.equal(v.error, 'Too many requests. Try again later.');
    assert.deepEqual(auth.calls, ['send']);
  } finally { delete globalThis.__verifyFixture; }
});

test('sending a new code marks it sent', async () => {
  const auth = stubAuth();
  try {
    const { render, settle } = await loadHook(auth);
    await render().sendCode();
    await settle();
    const v = render();
    assert.equal(v.sent, true);
    assert.deepEqual(auth.calls, ['send']);
  } finally { delete globalThis.__verifyFixture; }
});

test('both panels lead with the code field and offer a new code second', async (t) => {
  const modules = process.env.SOMEWHERE_TEST_STARTER_NODE_MODULES;
  if (!modules) { t.skip('Requires existing starter React dependencies; no downloads'); return; }
  const require = createRequire(join(modules, '../package.json'));
  const { createElement } = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  for (const ui of ['styled', 'headless']) {
    const js = ts.transpileModule(read(files(ui), 'src/ui/VerifyEmail.tsx'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const module = { exports: {} };
    new Function('require', 'exports', js)(require, module.exports);
    const base = { status: 'unverified', code: '', sent: false, pending: false, error: null, canSubmit: false,
      setCode() {}, sendCode: async () => {}, submit: async () => {}, retry() {} };
    const first = renderToStaticMarkup(createElement(module.exports.VerifyEmailPanel, { verification: base }));
    assert.match(first, /id="verify-code"/, `${ui}: the code field shows before any send`);
    assert.match(first, /autoComplete="one-time-code"|autocomplete="one-time-code"/, ui);
    assert.match(first, /from the email we sent when you signed up/, `${ui}: says where the code is`);
    assert.match(first, /an earlier code then stops working/, `${ui}: says what a new code does`);
    assert.ok(first.indexOf('>Verify<') < first.indexOf('Send a new code'), `${ui}: Verify comes before Send a new code`);
    assert.doesNotMatch(first, /Email me a code|I already have a code/, ui);
    assert.doesNotMatch(first, /aria-invalid/, ui);
    const invalid = renderToStaticMarkup(createElement(module.exports.VerifyEmailPanel, { verification: { ...base, canSubmit: true, codeInvalid: true, error: 'Enter the 6-digit code from the email.' } }));
    assert.match(invalid, /<input[^>]*aria-invalid="true"[^>]*aria-describedby="verify-code-hint verify-code-error"/, `${ui}: the message belongs to the field`);
    assert.match(invalid, /id="verify-code-error"[^>]*role="alert"[^>]*>Enter the 6-digit code/, ui);
    const sent = renderToStaticMarkup(createElement(module.exports.VerifyEmailPanel, { verification: { ...base, sent: true } }));
    assert.match(sent, /from the email we just sent\. Earlier codes no longer work\./, ui);
    const verified = renderToStaticMarkup(createElement(module.exports.VerifyEmailPanel, { verification: { ...base, status: 'verified' } }));
    assert.equal(verified, '', `${ui}: a verified account sees nothing`);
  }
});
