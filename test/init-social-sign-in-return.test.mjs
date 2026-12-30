import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { createFeatureTemplate } from '../dist/lib/init-feature-template.js';
import { resolveInitSelection } from '../dist/lib/init-features.js';

// Coming back from Google, GitHub or Discord without signing in. Two live faults, Dec 29:
// Back could restore the page with its buttons still disabled, and declining showed
// "Missing ?code in the callback URL."
const STYLES = ['styled', 'headless'];

/** Loads one generated file with its imports replaced by `scope`. */
async function load(t, ui, path, scope) {
  const file = createFeatureTemplate(resolveInitSelection('auth', ui), { appName: 'X' }).find((entry) => entry.path === path);
  assert(file, path);
  const dir = mkdtempSync(join(tmpdir(), 'sw-social-return-'));
  const key = `__socialReturn${Math.random().toString(36).slice(2)}`;
  globalThis[key] = scope;
  t.after(() => { delete globalThis[key]; rmSync(dir, { recursive: true, force: true }); });
  const emitted = ts.transpileModule(file.content, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: 'h', jsxFragmentFactory: 'Fragment' },
  }).outputText.replace(/^import .*;$/gm, '');
  const out = join(dir, 'module.mjs');
  writeFileSync(out, `const { ${Object.keys(scope).join(', ')} } = globalThis.${key};\n${emitted}`);
  return import(pathToFileURL(out).href);
}

function hooks() {
  const slots = [];
  const cleanups = [];
  let cursor = 0;
  return {
    cleanups,
    rewind() { cursor = 0; },
    useState(initial) {
      const slot = cursor++;
      if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial;
      return [slots[slot], (value) => { slots[slot] = value; }];
    },
    useEffect(effect, deps) {
      const slot = cursor++;
      assert.deepEqual(deps, [], 'subscribed once');
      if (!(slot in slots)) { slots[slot] = true; cleanups.push(effect()); }
    },
  };
}

for (const ui of STYLES) {
  test(`${ui}: Back to a page the browser kept in memory makes the provider buttons usable again`, async (t) => {
    const host = hooks();
    const window = Object.assign(new EventTarget(), { location: { origin: 'https://x.test', assigned: [], assign(url) { this.assigned.push(url); } } });
    const { useProviderSignIn } = await load(t, ui, 'src/auth/useProviderSignIn.ts', {
      useState: host.useState, useEffect: host.useEffect, window,
      getAuth: () => ({ googleSignInUrl: async () => 'https://provider.test/' }), authErrorMessage: (reason) => reason.message,
    });
    const render = () => { host.rewind(); return useProviderSignIn(); };
    const show = (persisted) => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));

    await render().start('google');
    assert.deepEqual(window.location.assigned, ['https://provider.test/'], 'one direct navigation');
    assert.equal(render().pending, 'google', 'still pending while the browser leaves');
    show(false);
    assert.equal(render().pending, 'google', 'an ordinary page load changes nothing');
    show(true);
    assert.equal(render().pending, null);
    assert.equal(render().error, null);

    await render().start('google');
    for (const cleanup of host.cleanups) cleanup();
    show(true);
    assert.equal(render().pending, 'google', 'the listener goes with the page');
  });

  test(`${ui}: the callback page says what the provider answered`, async (t) => {
    const text = (node) => {
      if (Array.isArray(node)) return node.map(text).join('|');
      if (node === null || node === undefined || typeof node === 'boolean') return '';
      if (typeof node !== 'object') return String(node);
      return typeof node.type === 'function' ? text(node.type(node.props)) : text(node.props.children);
    };
    async function open(search) {
      const host = hooks();
      const calls = [];
      const { AuthCallbackPage } = await load(t, ui, 'src/pages/AuthCallbackPage.tsx', {
        useState: host.useState, window: { location: { search, replace() {} } }, ROUTES: { home: '/' }, linkTo: (href) => ({ href }),
        h: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: ({ children }) => children,
        LinkButton: ({ link, children }) => ['link:' + link.href, children],
        // The SDK's part: exchange ?code=, or report that there is none.
        AuthCallback({ provider, onError, children }) {
          calls.push(provider);
          if (!new URLSearchParams(search).get('code')) onError('Missing ?code in the callback URL.');
          return children;
        },
      });
      const render = () => { host.rewind(); return text(AuthCallbackPage()); };
      render();
      return { shown: render(), exchanged: calls.length > 0 };
    }

    const declined = await open('?provider=google&error=access_denied');
    assert.match(declined.shown, /Sign-in was cancelled\|Nothing was changed\..*link:\/\|Back to sign in/);
    assert.doesNotMatch(declined.shown, /Missing|code/);
    assert.equal(declined.exchanged, false);

    const failed = await open('?provider=github&error=oauth_failed');
    assert.match(failed.shown, /Sign-in didn't complete\|.*report this error code: oauth_failed.*Back to sign in/);
    assert.doesNotMatch(failed.shown, /cancelled|Missing/, 'a real failure is not called a cancel');
    assert.equal(failed.exchanged, false);

    const odd = await open('?provider=google&error=' + encodeURIComponent('Call 555 now <b>'));
    assert.match(odd.shown, /report this error code: unknown_error/);
    assert.doesNotMatch(odd.shown, /555/, 'text from the address is not repeated');

    const neither = await open('?provider=google');
    assert.match(neither.shown, /Sign-in didn't complete\|Missing \?code in the callback URL\..*Back to sign in/);

    const signedIn = await open('?provider=google&code=abc');
    assert.equal(signedIn.exchanged, true);
    assert.match(signedIn.shown, /Signing you in/);
  });
}
