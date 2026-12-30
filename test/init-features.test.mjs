import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { installStarterDependencies } from './starter-init-fixture.mjs';
const CLI_PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const source = Boolean(process.env.SOMEWHERE_TEST_SOURCE);
const moduleRoot = source ? '../src' : '../dist';
const ext = source ? 'ts' : 'js';
const { initCatalog, resolveInitSelection, InitSelectionError, describeSelection } =
  await import(`${moduleRoot}/lib/init-features.${ext}`);
const { createFeatureTemplate } = await import(`${moduleRoot}/lib/init-feature-template.${ext}`);
const { writeInitScaffold } = await import(`${moduleRoot}/lib/init-scaffold.${ext}`);
const { runTypecheck } = await import(`${moduleRoot}/lib/typecheck.${ext}`);
const { collectFiles } = await import(`${moduleRoot}/lib/files.${ext}`);

const here = dirname(fileURLToPath(import.meta.url));
const cliBin = join(here, '../bin/somewhere.js');
const declaredData = createRequire(import.meta.url)('../runtime/declared-data.cjs');

const COMBINATIONS = [
  ['auth', 'styled'],
  ['auth', 'headless'],
  ['auth,private-data', 'styled'],
  ['auth,private-data', 'headless'],
  ['agent', 'styled'],
  ['agent', 'headless'],
  ['auth,private-data,agent', 'styled'],
  ['magic-link', 'styled'],
  ['magic-link', 'headless'],
  ['magic-link,private-data', 'styled'],
];

function tempDir(t, prefix = 'somewhere-init-features-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function generate(t, features, ui, appName = 'Fieldbook') {
  const dir = tempDir(t);
  const selection = resolveInitSelection(features, ui);
  const result = writeInitScaffold(dir, createFeatureTemplate(selection, { appName }));
  return { dir, selection, result, read: (path) => readFileSync(join(dir, path), 'utf8') };
}

// ------------------------------------------------------------------ selection

test('private-data resolves auth explicitly and reports it as added', () => {
  const selection = resolveInitSelection('private-data');
  assert.deepEqual(selection, {
    requested: ['private-data'],
    added: ['auth'],
    modules: ['auth', 'private-data'],
    ui: 'styled',
  });
  assert.equal(describeSelection(selection), 'auth, private-data (auth added: required by private-data) · ui styled');
  assert.deepEqual(resolveInitSelection(' private-data , auth,auth ', 'headless'), {
    requested: ['auth', 'private-data'],
    added: [],
    modules: ['auth', 'private-data'],
    ui: 'headless',
  });
});

test('unknown modules, unoffered modules and unknown UI modes are usage errors', () => {
  assert.throws(() => resolveInitSelection('auth,teams'), (err) =>
    err instanceof InitSelectionError && /Unknown --features teams/.test(err.message) && /member\(\)/.test(err.message));
  assert.throws(() => resolveInitSelection(''), InitSelectionError);
  assert.throws(() => resolveInitSelection(' , '), InitSelectionError);
  assert.throws(() => resolveInitSelection('auth', 'bootstrap'), /Unknown --ui bootstrap/);
});

test('catalog is machine-readable and lists module files from the generator', () => {
  const catalog = initCatalog((selection) => createFeatureTemplate(selection, { appName: 'x' }));
  assert.equal(catalog.version, 1);
  assert.deepEqual(catalog.modules.map((m) => [m.id, m.requires]), [['auth', []], ['magic-link', ['auth']], ['private-data', ['auth']], ['agent', ['auth']]]);
  assert.ok(catalog.modules[0].files.includes('api/auth/[...path].ts'));
  // : the /auth/magic landing is part of auth; magic-link adds
  // only the link form, inside files auth already writes.
  for (const path of ['src/auth/magic-link.ts', 'src/pages/MagicLinkPage.tsx', 'src/ui/MagicLink.tsx', 'types/magic-link.ts']) {
    assert.ok(catalog.modules[0].files.includes(path), path);
  }
  assert.deepEqual(catalog.modules[1].files, []);
  assert.match(catalog.modules[0].summary, /\/auth\/magic/);
  assert.match(catalog.modules[1].summary, /auth already routes/);
  assert.ok(catalog.modules[0].files.includes('src/auth/useEmailVerification.ts') && catalog.modules[0].files.includes('src/ui/VerifyEmail.tsx'),
    'email verification is part of the auth module');
  assert.deepEqual(catalog.modules[2].files, [
    'db/schema.ts',
    'src/data/useNotes.ts',
    'src/services/notes.ts',
    'src/ui/NotesBoard.tsx',
    'types/notes.ts',
  ]);
  assert.deepEqual(catalog.modules[3].files, [
    'api/chat.ts',
    'api/proposals.ts',
    'db/schema.ts',
    'flows/assistant-fixtures.json',
    'src/data/useAssistant.ts',
    'src/fixtures/assistant.ts',
    'src/pages/AssistantFixturesPage.tsx',
    'src/services/assistant.ts',
    'src/ui/AssistantPanel.tsx',
    'types/assistant.ts',
  ]);
  assert.deepEqual(catalog.ui.map((u) => u.id), ['styled', 'headless']);
  assert.ok(catalog.ui[0].files.includes('src/styles/tokens.css'));
  assert.deepEqual(catalog.ui[1].files, [
    'src/ui/AppShell.tsx', 'src/ui/AssistantPanel.tsx', 'src/ui/AuthCard.tsx', 'src/ui/Badge.tsx', 'src/ui/Button.tsx', 'src/ui/Card.tsx',
    'src/ui/Dialog.tsx', 'src/ui/Field.tsx', 'src/ui/MagicLink.tsx', 'src/ui/NotesBoard.tsx', 'src/ui/Notice.tsx', 'src/ui/ProviderButtons.tsx',
    'src/ui/Skeleton.tsx', 'src/ui/Stat.tsx', 'src/ui/Table.tsx', 'src/ui/Tabs.tsx', 'src/ui/VerifyEmail.tsx', 'src/ui/feedback.tsx', 'src/ui/layout.tsx',
  ]);
  assert.ok(!catalog.ui[0].files.some((path) => path.startsWith('src/pages/')), 'pages are shared by both modes');
  assert.equal(catalog.defaults.ui, 'styled');
  for (const id of ['private-files', 'payments', 'teams', 'public-sharing', 'oauth', 'mfa', 'agent-durable']) {
    assert.ok(catalog.not_offered.some((entry) => entry.id === id), id);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(catalog)), catalog);
});

// ------------------------------------------------------------ generated files

test('every combination separates types, services, hooks, pages and presentational UI', (t) => {
  for (const [features, ui] of COMBINATIONS) {
    const { dir, result, read } = generate(t, features, ui);
    const files = result.created;
    const label = `${features}/${ui}`;
    for (const path of [
      'api/auth/[...path].ts',
      'types/auth.ts',
      'src/services/auth.ts',
      'src/auth/hooks.ts',
      'src/routes.ts',
      'src/App.tsx',
      'src/pages/SignInPage.tsx',
      'src/pages/HomePage.tsx',
      'src/ui/AuthCard.tsx',
    ]) assert.ok(files.includes(path), `${label}: ${path}`);
    assert.equal(files.includes('db/schema.ts'), features.includes('private-data') || features.includes('agent'), label);
    assert.equal(files.some((path) => path.startsWith('src/styles/')), ui === 'styled', label);

    // The packaged SDK route, byte-identical to the default starter's.
    assert.equal(read('api/auth/[...path].ts'), "export { somewhereAuth as default } from '@somewhere-cloud/sdk/server';\n");
    // App.tsx routes; it neither fetches nor renders forms.
    const app = read('src/App.tsx');
    assert.doesNotMatch(app, /fetch\(|<form|<input|somewhere:data/);
    // No whole-page loading screen: before the server answers, the app's frame
    // renders at once, without account controls.
    assert.match(app, /session\.status === 'loading' \|\| session\.status === 'signing-out'\) \{\n {4}return \(\n {6}<AppShell appName=\{APP_NAME\} homeLink=\{linkTo\(ROUTES\.home\)\} busy>/);
    assert.match(app, /session\.status === 'signed-out'\) return <SignInPage \/>/);
    assert.match(app, /<PrivateRoutes key=\{session\.user\.id\}/, 'private subtree is keyed by the verified user');

    const all = Object.values(collectFiles(dir).files).join('\n');
    assert.doesNotMatch(all, /LoadingScreen|Checking your session/, `${label}: no whole-page loading screen`);
    assert.doesNotMatch(all, /\bany\b/);
    assert.doesNotMatch(all, /localStorage|sessionStorage|Authorization|Bearer|accessToken|refreshToken|getSession|useSession/);
    assert.doesNotMatch(all, /user_id|owner_id|\.owner\b|where: \{ *user/, `${label}: no client-side owner filters`);
    assert.doesNotMatch(all, /fonts\.googleapis|@import url|https?:\/\/[^\s'"`]*\.(woff2?|ttf)/, `${label}: no remote fonts`);
    const pkg = JSON.parse(read('package.json'));
    assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@somewhere-cloud/sdk', 'react', 'react-dom']);
    assert.equal(pkg.dependencies.react, '19.2.7');
    assert.equal(pkg.dependencies['react-dom'], '19.2.7');
    assert.equal(pkg.optionalDependencies, undefined);
    assert.equal(pkg.dependencies['@somewhere-cloud/sdk'], '0.14.6');
    assert.equal(pkg.scripts.build, undefined);
  }
});

test('views take props only, and both UI modes share pages, hooks and view signatures', (t) => {
  const styled = generate(t, 'auth,magic-link,private-data,agent', 'styled');
  const plain = generate(t, 'auth,magic-link,private-data,agent', 'headless');
  for (const path of styled.result.created.filter((p) => /^(src\/(pages|auth|data|services)\/|types\/|src\/App|src\/routes)/.test(p))) {
    assert.equal(plain.read(path), styled.read(path), `${path} is shared`);
  }
  const signatures = (text) => [...text.matchAll(/^export (?:function \w+\([^)]*\)|interface \w+)/gm)].map((m) => m[0]);
  for (const path of styled.result.created.filter((p) => p.startsWith('src/ui/'))) {
    assert.deepEqual(signatures(plain.read(path)), signatures(styled.read(path)), `${path}: same exports and props`);
  }
  const { dir, result } = styled;
  const uiFiles = [...result.created.filter((path) => path.startsWith('src/ui/'))];
  // 8 views plus the 13-file UI kit (12 components and its index.ts barrel).
  assert.equal(uiFiles.length, 21);
  assert.ok(uiFiles.includes('src/ui/MfaStep.tsx'));
  assert.ok(uiFiles.includes('src/ui/index.ts'));
  for (const [root, path] of [...uiFiles.map((p) => [dir, p]), ...uiFiles.map((p) => [plain.dir, p])]) {
    const content = readFileSync(join(root, path), 'utf8');
    const imports = [...content.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    for (const specifier of imports) {
      assert.match(specifier, /^(react|\.\/[A-Za-z]+|\.\.\/routes|\.\.\/\.\.\/types\/(auth|magic-link|notes|assistant))$/, `${path} imports ${specifier}`);
    }
    assert.doesNotMatch(content, /import (?!type)[^;]*\.\.\/\.\.\/types/, `${path}: types are type-only imports`);
    assert.doesNotMatch(content, /\buse(Auth|User|Notes|Assistant|SignOut|CredentialsForm)\b|fetch\(/, path);
  }
  // Deleting the look leaves behaviour intact: services/hooks never import ui or styles.
  for (const path of ['src/services/auth.ts', 'src/services/notes.ts', 'src/services/assistant.ts', 'src/auth/hooks.ts', 'src/data/useNotes.ts', 'src/data/useAssistant.ts']) {
    assert.doesNotMatch(readFileSync(join(dir, path), 'utf8'), /\/ui\/|\.css'/, path);
  }
});

test('a submit always reaches the app: starter forms and kit controls never let the browser block it', (t) => {
  for (const [features, ui] of COMBINATIONS) {
    const { result, read } = generate(t, features, ui);
    for (const path of result.created.filter((p) => p.endsWith('.tsx'))) {
      for (const [form] of read(path).matchAll(/<form\b(?:=>|[^>])*>/g)) assert.match(form, /\bnoValidate\b/, `${features}/${ui} ${path}: ${form}`);
    }
    const field = read('src/ui/Field.tsx');
    assert.match(field, /control\.form\.noValidate = true/, `${features}/${ui}: kit controls turn off browser checks on their form`);
    assert.match(field, /hasAttribute\('data-browser-checks'\)/, `${features}/${ui}: data-browser-checks keeps them`);
    for (const [control] of field.matchAll(/<(input|select|textarea) id=\{id\}[^>]*>/g)) assert.fail(`${features}/${ui}: ${control} has no appValidated ref`);
    assert.equal(field.match(/<(input|select|textarea) ref=\{appValidated\}/g)?.length, 4, `${features}/${ui}: TextField, SelectField, TextareaField and CheckboxField`);
  }
});

test('every auth starter routes /auth/magic before the gate; magic-link adds only the link form', (t) => {
  for (const ui of ['styled', 'headless']) {
    const plain = generate(t, 'auth', ui);
    const magic = generate(t, 'magic-link', ui);
    assert.deepEqual(magic.selection.modules, ['auth', 'magic-link']);
    for (const starter of [plain, magic]) {
      const app = starter.read('src/App.tsx');
      const route = app.indexOf("if (pathname === '/auth/magic') return <SomewhereAuthProvider client={getAuth()}><MagicLinkPage /></SomewhereAuthProvider>;");
      assert.ok(route > 0, 'the landing page is routed');
      assert.ok(route < app.indexOf("session.status === 'loading'"), 'it is decided before the session gate');
      assert.ok(app.indexOf('const session = useAuthState();') > route, 'public routes precede the session boundary');
      const hooks = starter.read('src/auth/magic-link.ts');
      assert.equal(hooks.match(/auth\.verifyMagicLink\(/g)?.length, 1, 'one verify call site');
      assert.match(hooks, /sent\.current/, 'the one-time token is sent once, even on a double press');
      assert.doesNotMatch(hooks, /useEffect/, 'opening the page sends nothing: no effect redeems the token');
      assert.match(hooks, /async function confirm\(shown: string\)[^]*auth\.verifyMagicLink\(/, 'only the Continue press verifies');
      assert.match(hooks, /history\.replaceState/, 'the token is removed from the address bar');
      assert.match(starter.read('src/ui/MagicLink.tsx'), /landing\.confirm\(\)/, 'the landing view has the Continue button');
      assert.match(starter.read('src/ui/MagicLink.tsx'), /export function MagicLinkStatus/);
    }
    // The landing is the same code with or without the module.
    for (const path of ['src/App.tsx', 'src/pages/MagicLinkPage.tsx']) assert.equal(plain.read(path), magic.read(path), path);
    const landing = (source) => source.slice(source.indexOf('/**\n * Where to go after signing in'));
    assert.equal(landing(plain.read('src/auth/magic-link.ts')), landing(magic.read('src/auth/magic-link.ts')));

    // Only magic-link sends links.
    assert.match(magic.read('src/pages/SignInPage.tsx'), /<MagicLinkForm request=\{magicLink\} \/>/);
    // AuthCard's slots are permanent, so the module adds a child instead of patching markup.
    assert.equal(plain.read('src/ui/AuthCard.tsx'), magic.read('src/ui/AuthCard.tsx'), `${ui}: one AuthCard`);
    assert.match(magic.read('src/ui/AuthCard.tsx'), /children\?: ReactNode/);
    assert.match(magic.read('src/ui/AuthCard.tsx'), /\{children\}/);
    assert.match(magic.read('src/auth/magic-link.ts'), /auth\.sendMagicLink\(\{ email: address \}\)/);
    assert.doesNotMatch(plain.read('src/pages/SignInPage.tsx'), /MagicLink/, `${ui} src/pages/SignInPage.tsx`);
    assert.doesNotMatch(plain.read('src/ui/AuthCard.tsx'), /MagicLink/, `${ui} src/ui/AuthCard.tsx`);
    for (const path of ['src/auth/magic-link.ts', 'src/ui/MagicLink.tsx', 'types/magic-link.ts']) {
      assert.doesNotMatch(plain.read(path), /sendMagicLink|MagicLinkForm|MagicLinkRequest|FormEvent/, `${ui} ${path}`);
    }
    assert.match(plain.read('README.md'), /## Sign-in and invitation links/);
    assert.match(plain.read('README.md'), /sw\.auth\.invite/);
  }
});

test('social sign-in carries the provider to /auth/callback, so a Discord code is exchanged with its own provider (reviewer B1)', (t) => {
  for (const ui of ['styled', 'headless']) {
    const starter = generate(t, 'auth', ui);
    const hook = starter.read('src/auth/useProviderSignIn.ts');
    assert.match(hook, /window\.location\.origin \+ '\/auth\/callback\?provider=' \+ provider/, `${ui}: the redirect URI names the provider`);
    const callback = starter.read('src/pages/AuthCallbackPage.tsx');
    assert.match(callback, /<AuthCallback provider=\{provider\}/, `${ui}: the SDK exchanges with the named provider`);
    assert.match(callback, /\['google', 'discord'\]/, `${ui}: only a platform provider is accepted`);
    assert.match(callback, /new URLSearchParams\(search\)\.get\('provider'\)/, `${ui}: read from the callback query`);
    // No generated app file names README.md: the deploy collector publishes a root file that
    // app code references by name, and the README is a developer file, never served.
    for (const file of createFeatureTemplate(starter.selection, { appName: 'Fieldbook' })) {
      if (file.path.endsWith('.md')) continue;
      assert.doesNotMatch(file.content, /README\.md/, `${ui} ${file.path} names README.md`);
    }
    // The platform refuses GitHub sign-in, so no generated file offers it: only the config note says it is not available.
    for (const file of createFeatureTemplate(starter.selection, { appName: 'Fieldbook' })) {
      assert.doesNotMatch(file.content.replace('GitHub sign-in is not available.', ''), /github(?!\.com)/i, `${ui} ${file.path} offers GitHub sign-in`);
    }
    // Google is on by default (founder task ); the platform owns the OAuth client.
    assert.match(starter.read('src/config.ts'), /export const SIGN_IN_PROVIDERS: SignInProvider\[\] = \[\];/, `${ui}: email-only by default`);
    // With no provider configured the card has no providers slot, so no "or use email" divider.
    const signIn = starter.read('src/pages/SignInPage.tsx');
    assert.match(signIn, /providers=\{SIGN_IN_PROVIDERS\.length > 0 \? <ProviderButtons providers=\{SIGN_IN_PROVIDERS\} signIn=\{providers\} \/> : undefined\}/, `${ui}: providers slot only when configured`);
    // The provider's page says "continue to Somewhere", so the buttons say it first. Email-only renders none of this.
    const buttons = starter.read('src/ui/ProviderButtons.tsx');
    assert.equal(buttons.split('Login powered by Somewhere').length - 1, 1, `${ui}: one attribution line`);
    assert.match(buttons, /if \(providers\.length === 0\) return null;/, `${ui}: nothing without a provider`);
    assert.match(buttons, /onClick=\{\(\) => void signIn\.start\(provider\)\}/, `${ui}: a tap goes straight to the provider`);
  }
});

test('index.html escapes the app name for text and for the description attribute', (t) => {
  for (const ui of ['styled', 'headless']) {
    const starter = generate(t, 'auth', ui, 'Tom & Jerry <b>"quoted"</b>');
    const html = starter.read('index.html');
    assert.match(html, /<title>Tom &amp; Jerry &lt;b&gt;&quot;quoted&quot;&lt;\/b&gt;<\/title>/);
    assert.match(html, /<meta name="description" content="Tom &amp; Jerry &lt;b&gt;&quot;quoted&quot;&lt;\/b&gt;" \/>/);
    assert.doesNotMatch(html, /<b>|\\"/, `${ui}: no raw markup or JSON escapes in index.html`);
    assert.match(starter.read('src/config.ts'), /export const APP_NAME = "Tom & Jerry <b>\\"quoted\\"<\/b>";/);
  }
});

test('every auth starter ships password reset: the sign-in link, both pages and both functions', (t) => {
  for (const ui of ['styled', 'headless']) {
    const starter = generate(t, 'auth', ui);
    assert.match(starter.read('src/ui/AuthCard.tsx'), /href="\/forgot-password">Forgot password\?</);
    assert.match(starter.read('api/forgot-password.ts'), /sw\.auth\.forgot\(\{ email: body\.email \}\)/);
    assert.match(starter.read('api/reset-password.ts'), /sw\.auth\.reset\(\{ token: body\.token, new_password: body\.new_password \}\)/);
    const app = starter.read('src/App.tsx');
    assert.match(app, /pathname === '\/forgot-password'\) return <ForgotPasswordPage \/>/);
    assert.match(app, /pathname === '\/reset-password'\) return <ResetPasswordPage \/>/);
    assert.ok(app.indexOf("'/reset-password'") < app.indexOf("session.status === 'signed-out'"), 'reset opens before the sign-in gate');
    const page = starter.read('src/pages/PasswordResetPage.tsx');
    assert.match(page, /fetch\(path/);
    assert.match(page, /'\/api\/reset-password', \{ token, new_password: password \}/);
  }
});

test('every auth starter verifies email through the packaged route, with no token in page code', (t) => {
  for (const ui of ['styled', 'headless']) {
    const starter = generate(t, 'auth', ui);
    const hook = starter.read('src/auth/useEmailVerification.ts');
    assert.match(hook, /auth\.emailVerified\(\)/);
    assert.match(hook, /auth\.requestEmailVerification\(\)/);
    assert.match(hook, /auth\.verifyEmail\(\{ code: digits \}\)/);
    assert.match(starter.read('src/pages/SignedInLayout.tsx'), /<VerifyEmailPanel verification=\{verification\} \/>/);
    assert.match(starter.read('types/auth.ts'), /export interface EmailVerification/);
    const functions = new Set(['api/auth/[...path].ts', 'api/forgot-password.ts', 'api/reset-password.ts']);
    assert.ok(!starter.result.created.some((path) => path.startsWith('api/') && !functions.has(path)),
      'the packaged route serves verification; no extra function');
    assert.doesNotMatch(hook + starter.read('src/ui/VerifyEmail.tsx'), /fetch\(|Authorization|Bearer|access_token|refresh_token|__Host-|localStorage/);
  }
  assert.throws(() => resolveInitSelection('verify-email'), /Unknown --features verify-email/, 'verification is not a separate module');
});

test('the magic-link landing follows only a same-origin redirect_uri', async (t) => {
  const { read } = generate(t, 'magic-link', 'styled');
  const ts = createRequire(import.meta.url)('typescript');
  const source = read('src/auth/magic-link.ts');
  const fn = source.slice(source.indexOf('export function landingTarget'), source.indexOf('export function useMagicLinkLanding'));
  const js = ts.transpileModule(fn, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const { landingTarget } = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`);
  const origin = 'https://crew.somewhere.site';
  const target = (redirect) => landingTarget(redirect === undefined ? '?token=t' : `?token=t&redirect_uri=${encodeURIComponent(redirect)}`, origin);
  assert.equal(target(undefined), '/');
  assert.equal(target('https://crew.somewhere.site/join?invite_id=inv_1'), 'https://crew.somewhere.site/join?invite_id=inv_1', 'an invitation lands on its page with its id');
  assert.equal(target('/teams/7#tasks'), 'https://crew.somewhere.site/teams/7#tasks');
  for (const hostile of ['https://evil.example/x', '//evil.example/x', '/\\evil.example', 'javascript:alert(1)', 'https://crew.somewhere.site.evil.example/', 'http://crew.somewhere.site/']) {
    assert.equal(target(hostile), '/', hostile);
  }
});

test('private-data schema compiles through the platform parser to an owner() table', (t) => {
  const { read } = generate(t, 'private-data', 'styled');
  const schema = read('db/schema.ts');
  const client = declaredData.generateFromFiles({ 'db/schema.ts': schema });
  assert.ok(client, 'the schema declares client permissions');
  assert.match(client.declaration, /declare module "somewhere:data"/);
  assert.match(client.declaration, /"notes": \{ list<const L extends number = number>\(/);
  // Browser writes are limited to title/body; the platform owns the owner column.
  assert.match(client.declaration, /create\(values: \{ "body"\?: string; "title": string \}\)/);
  // An id() key is an integer, so the candidate generator types it as number (not number | string).
  assert.match(client.declaration, /update\(id: number, values: \{ "body"\?: string; "title"\?: string \}\)/);
  assert.match(schema, /scope: owner\(\)/);
  // owner() already means signed-in callers; a written identity only draws a deploy notice.
  assert.doesNotMatch(schema, /identity:|publicRead: true|shared\(\)|serverOnly\(\)/);
});

test('notes service validates, reports zero-change updates and maps a vanished row', async (t) => {
  const { dir } = generate(t, 'private-data', 'headless');
  const ts = (await import('typescript')).default;
  const calls = [];
  const rows = new Map([[1, { id: 1, title: 'Supplies', body: 'Rope' }]]);
  class DataError extends Error {
    constructor(status, code) { super(code); this.status = status; this.code = code; }
  }
  globalThis.__notesFixture = {
    DataError,
    data: {
      notes: {
        async list(options) { calls.push(['list', options]); return { data: [...rows.values()], next: null, has_more: false }; },
        async create(values) { calls.push(['create', values]); return { data: { id: 2, ...values }, count: 1, changes: 1 }; },
        async update(id, values) {
          calls.push(['update', id, values]);
          if (!rows.has(id)) throw new DataError(404, 'DATA_NOT_FOUND');
          const next = { ...rows.get(id), ...values };
          const changes = JSON.stringify(next) === JSON.stringify(rows.get(id)) ? 0 : 1;
          rows.set(id, next);
          return { data: next, count: 1, changes };
        },
        async delete(id) {
          calls.push(['delete', id]);
          if (!rows.delete(id)) throw new DataError(404, 'DATA_NOT_FOUND');
          return { data: null, count: 1, changes: 1 };
        },
      },
    },
  };
  const emitted = ts.transpileModule(readFileSync(join(dir, 'src/services/notes.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(
    "import { data, DataError } from 'somewhere:data';",
    'const { data, DataError } = globalThis.__notesFixture;',
  );
  const modulePath = join(dir, 'notes-fixture.mjs');
  writeFileSync(modulePath, emitted);
  const notes = await import(`${modulePath}?t=${Date.now()}`);

  assert.deepEqual(notes.validateDraft({ title: '  ', body: '' }), { title: 'Add a title.' });
  assert.deepEqual(notes.validateDraft({ title: 'x'.repeat(121), body: 'y'.repeat(4001) }), {
    title: 'Keep the title to 120 characters.',
    body: 'Keep the note to 4000 characters.',
  });
  assert.deepEqual(notes.validateDraft({ title: ' ok ', body: '' }), {});

  assert.deepEqual(await notes.listNotes(), { notes: [{ id: 1, title: 'Supplies', body: 'Rope' }], truncated: false });
  assert.deepEqual(calls.at(-1), ['list', { limit: 100 }], 'no user filter is sent');

  const note = { id: 1, title: 'Supplies', body: 'Rope' };
  const before = calls.length;
  assert.deepEqual(await notes.updateNote(note, { title: ' Supplies ', body: 'Rope ' }), { kind: 'unchanged' });
  assert.equal(calls.length, before, 'an identical draft sends no write');
  assert.deepEqual(await notes.updateNote(note, { title: 'Supplies', body: 'Rope, lanterns' }), {
    kind: 'saved',
    note: { id: 1, title: 'Supplies', body: 'Rope, lanterns' },
  });
  // The server reporting zero changes is not shown as "Saved".
  assert.deepEqual(await notes.updateNote({ ...note, body: 'stale' }, { title: 'Supplies', body: 'Rope, lanterns' }), { kind: 'unchanged' });
  assert.deepEqual(await notes.updateNote({ id: 9, title: 'a', body: '' }, { title: 'b', body: '' }), { kind: 'missing' });
  assert.deepEqual(await notes.removeNote(1), { kind: 'removed' });
  assert.deepEqual(await notes.removeNote(1), { kind: 'missing' });
  assert.deepEqual(calls.find((c) => c[0] === 'create'), undefined);
  assert.equal(await notes.createNote({ title: ' New ', body: ' b ' }).then((n) => n.title), 'New');

  assert.equal(notes.notesErrorMessage(new DataError(401, 'AUTH_REQUIRED')), 'Your session ended. Sign in again.');
  assert.equal(notes.notesErrorMessage(new DataError(409, 'DATA_CONTRACT_MISMATCH')), 'This app was just updated. Reload the page to continue.');
  assert.equal(notes.isSessionEnded(new DataError(401, 'AUTH_REQUIRED')), true);
  assert.equal(notes.notesErrorMessage(new TypeError('fetch failed')), 'Could not reach the server. Check your connection and try again.');
  delete globalThis.__notesFixture;
});

// The install brings the starter's pinned dependencies too, so this checks against the real,
// published SDK the starter pins. SOMEWHERE_TEST_SDK_TARBALL points it at a
// local `npm pack` instead (an SDK change that is not published yet).
const sdkTarball = process.env.SOMEWHERE_TEST_SDK_TARBALL;
test('every combination typechecks against the SDK and the generated somewhere:data declaration', async (t) => {
  const installs = new Map();
  for (const [features, ui] of COMBINATIONS) {
    const { dir } = generate(t, features, ui);
    const pkgPath = join(dir, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (sdkTarball) {
      pkg.dependencies['@somewhere-cloud/sdk'] = `file:${sdkTarball}`;
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    }
    // Keep each scaffold isolated, but reuse the real install for identical dependency manifests.
    const manifest = JSON.stringify([pkg.dependencies, pkg.devDependencies]);
    const nodeModules = join(dir, 'node_modules');
    const installed = installs.get(manifest);
    if (installed) symlinkSync(installed, nodeModules, 'junction');
    const result = await runTypecheck(dir, { installTypePackages: installStarterDependencies });
    assert.equal(result.ok, true, `${features}/${ui}\n${result.raw}`);
    if (!installed && existsSync(nodeModules)) installs.set(manifest, nodeModules);
    // Runtime types are always generated; somewhere:data only with a schema.
    assert.equal(/declare module "somewhere:data"/.test(readFileSync(join(dir, 'src/__somewhere_data.d.ts'), 'utf8')), features.includes('private-data'));

    if (features === 'agent') {
      // Control: the declared tables type the handlers (an undeclared table fails).
      const handler = join(dir, 'api/proposals.ts');
      writeFileSync(handler, readFileSync(handler, 'utf8').replace("await sw.db.insert('tasks',", "await sw.db.insert('task',"));
      const broken = await runTypecheck(dir);
      assert.equal(broken.ok, false, 'undeclared table must fail');
      assert.deepEqual([...new Set(broken.errors.map((e) => e.file))], ['api/proposals.ts']);
    }

    if (features.includes('private-data')) {
      // Control: the generated declaration is what types the service.
      const service = join(dir, 'src/services/notes.ts');
      writeFileSync(service, readFileSync(service, 'utf8').replace('truncated: page.has_more', 'truncated: page.next'));
      const broken = await runTypecheck(dir);
      assert.equal(broken.ok, false);
      assert.deepEqual(broken.errors.map((e) => `${e.file}:${e.code}`), ['src/services/notes.ts:TS2322']);
    }
  }
});

// ------------------------------------------------------------------- command

let requests = [];
let bodies = [];
const api = createServer((req, res) => {
  requests.push(`${req.method} ${req.url}`);
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => { if (body) bodies.push(JSON.parse(body)); });
  res.writeHead(500, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'FIXTURE', message: 'fixture refuses' }));
});
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
const apiUrl = `http://127.0.0.1:${api.address().port}`;
test.after(() => api.close());

function cli(t, args, cwd, { signedIn = true } = {}) {
  const configDir = tempDir(t, 'somewhere-init-features-config-');
  if (signedIn) writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: 'smt_fixture_not_real' }));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliBin, 'init', ...args], {
      cwd,
      env: { ...process.env, SOMEWHERE_CONFIG_DIR: configDir, SOMEWHERE_API_URL: apiUrl, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('--catalog --json needs no login, makes no request and writes nothing', async (t) => {
  requests = [];
  const dir = tempDir(t);
  const run = await cli(t, ['--catalog', '--json'], dir, { signedIn: false });
  assert.equal(run.status, 0, run.stderr);
  const catalog = JSON.parse(run.stdout);
  assert.deepEqual(catalog.modules.map((m) => m.id), ['auth', 'magic-link', 'private-data', 'agent']);
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(requests, []);
});

test('--dry-run resolves requirements and prints the plan without login, requests or writes', async (t) => {
  requests = [];
  const dir = tempDir(t);
  const run = await cli(t, ['--features', 'private-data', '--ui', 'headless', '--dry-run', '--json'], dir, { signedIn: false });
  assert.equal(run.status, 0, run.stderr);
  const plan = JSON.parse(run.stdout);
  assert.equal(plan.dry_run, true);
  assert.deepEqual(plan.selection, { requested: ['private-data'], added: ['auth'], modules: ['auth', 'private-data'], ui: 'headless' });
  assert.ok(plan.files.includes('db/schema.ts'));
  assert.ok(plan.files.includes('src/ui/AuthCard.tsx'));
  assert.ok(!plan.files.some((path) => path.startsWith('src/styles/')));
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(requests, []);
});

test('invalid and conflicting selections exit 2 before any request, even when signed in', async (t) => {
  const cases = [
    [['--name', 'x', '--features', 'auth,payments'], /Unknown --features payments/],
    [['--name', 'x', '--features', 'auth', '--ui', 'fancy'], /Unknown --ui fancy/],
    [['--name', 'x', '--ui', 'headless'], /--ui requires --features/],
    [['--name', 'x', '--dry-run'], /--dry-run requires --features/],
    [['--name', 'x', '--features', 'auth', '--template', 'minimal'], /cannot be combined with --template/],
    [['--name', 'x', '--features', 'auth', '--template', 'auth'], /cannot be combined with --template/],
    [['--name', 'x', '--features', 'auth', '--bare'], /cannot be combined with --bare/],
    [['--features', 'auth', '--link', '--project', 'x'], /cannot be combined with --link, --project/],
    [['--catalog', '--features', 'auth'], /--catalog only prints the catalog; drop --features/],
    [['--catalog', '--subdomain', 'crew-app'], /--catalog only prints the catalog; drop --subdomain/],
  ];
  for (const [args, message] of cases) {
    requests = [];
    const dir = tempDir(t);
    const run = await cli(t, [...args, '--json'], dir);
    assert.equal(run.status, 2, `${args.join(' ')}: ${run.stdout}${run.stderr}`);
    assert.match(run.stderr + run.stdout, message, args.join(' '));
    assert.deepEqual(readdirSync(dir), [], args.join(' '));
    assert.deepEqual(requests, [], args.join(' '));
  }
});

test('an occupied directory is refused before the project is created and left untouched', async (t) => {
  requests = [];
  const dir = tempDir(t);
  writeFileSync(join(dir, 'notes.md'), 'mine\n');
  const run = await cli(t, ['--name', 'fixture-app', '--features', 'auth', '--json'], dir);
  assert.equal(run.status, 2);
  assert.match(run.stderr + run.stdout, /already has files[\s\S]*nothing was created/);
  assert.deepEqual(readdirSync(dir), ['notes.md']);
  assert.equal(readFileSync(join(dir, 'notes.md'), 'utf8'), 'mine\n');
  assert.deepEqual(requests, []);

  // Control: a valid selection in an empty directory does reach project creation.
  const empty = tempDir(t);
  const valid = await cli(t, ['--name', 'fixture-app', '--features', 'auth', '--json'], empty);
  assert.equal(valid.status, 1);
  assert.deepEqual(requests, ['POST /projects']);
  assert.deepEqual(readdirSync(empty), [], 'a failed create writes no starter');
});

test('--name is the display name and --subdomain the address of the new project', async (t) => {
  requests = [];
  bodies = [];
  const run = await cli(t, ['--name', 'Crew', '--subdomain', 'Crew-App', '--features', 'magic-link', '--json'], tempDir(t));
  assert.equal(run.status, 1, 'the fixture API refuses the create');
  assert.deepEqual(requests, ['POST /projects']);
  assert.deepEqual(bodies, [{ name: 'Crew', subdomain: 'crew-app', cli_version: CLI_PACKAGE_VERSION }]);

  requests = [];
  bodies = [];
  await cli(t, ['--name', 'crew-race', '--features', 'auth', '--json'], tempDir(t));
  assert.deepEqual(bodies, [{ name: 'crew-race', subdomain: 'crew-race', cli_version: CLI_PACKAGE_VERSION }], 'without --subdomain it is derived from --name as before');

  requests = [];
  const linked = await cli(t, ['--link', '--project', 'x', '--subdomain', 'y', '--json'], tempDir(t));
  assert.equal(linked.status, 1);
  assert.match(linked.stderr + linked.stdout, /--subdomain names a new project/);
  assert.deepEqual(requests, []);
});

test('MFA continuation is shared by password, magic-link and invitation landings without ticket state', async (t) => {
  const ts = (await import('typescript')).default;
  for (const [features, ui] of [['auth','styled'],['magic-link','headless']]) {
    const starter = generate(t, features, ui);
    assert.match(starter.read('src/pages/SignInPage.tsx'), /form\.mfa\.required/);
    assert.match(starter.read('src/pages/MagicLinkPage.tsx'), /landing\.status === 'mfa'/);
    assert.match(starter.read('src/auth/magic-link.ts'), /if \(!mfa\.capture\(reason\)\)/);
    assert.match(starter.read('src/auth/magic-link.ts'), /window\.location\.replace\(target\.current\)/);
    assert.doesNotMatch(starter.read('src/auth/useMfaContinuation.ts') + starter.read('src/ui/MfaStep.tsx'), /mfa_token|localStorage|sessionStorage|fetch\(|console\./);
    assert.match(starter.read('src/ui/MfaStep.tsx'), /autoComplete="one-time-code"/);
    assert.equal(JSON.parse(starter.read('package.json')).dependencies['@somewhere-cloud/sdk'], '0.14.6');
  }
  // : the step asks for the emailed 6-digit code and can ask for a new one.
  for (const [features, ui] of [['auth','styled'],['magic-link','headless']]) {
    const view = generate(t, features, ui).read('src/ui/MfaStep.tsx');
    assert.match(view, /6-digit code from the email/);
    assert.match(view, /We emailed you a 6-digit sign-in code/);
    assert.match(view, /continuation\.resend\(\)/);
    assert.match(view, /Send a new code/);
    assert.match(view, /role="status"/);
    assert.doesNotMatch(view, /Authenticator|backup code/i);
  }
  const starter = generate(t, 'auth','headless');
  let state = [], refs = [], cursor = 0, refCursor = 0, calls = [], resends = 0, done = 0, resendReply = null;
  const timers = [];
  class AuthError extends Error { constructor(code, message = code) { super(message); this.code = code; } }
  const auth = {
    async completeMfa(input) { calls.push(input); if (input.code === '000000') throw new Error('That code is not correct.'); },
    async resendMfaCode() { resends++; if (resendReply instanceof Error) throw resendReply; return resendReply; },
  };
  globalThis.__mfaFixture = {
    AuthError, useAuth: () => auth,
    useState(initial) { const slot = cursor++; if (!(slot in state)) state[slot] = initial; return [state[slot], value => { state[slot] = value; }]; },
    useRef(initial) { const slot = refCursor++; if (!(slot in refs)) refs[slot] = { current: initial }; return refs[slot]; },
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout: () => {},
    authErrorMessage: reason => reason.message,
  };
  try {
    const emitted = ts.transpileModule(starter.read('src/auth/useMfaContinuation.ts'), { compilerOptions: { module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022 } }).outputText
      .replace(/^import .*;$/gm, '') + '\n';
    const fixturePath = join(starter.dir,'mfa-fixture.mjs');
    writeFileSync(fixturePath, 'const { useState, useRef, AuthError, useAuth, authErrorMessage, setTimeout, clearTimeout } = globalThis.__mfaFixture;\n' + emitted);
    const { useMfaContinuation } = await import(fixturePath);
    const render = () => { cursor=0; refCursor=0; return useMfaContinuation(() => {done++;}); };
    let form = render();
    assert.equal(form.capture(new Error('ordinary failure')), false);
    assert.equal(form.capture(new AuthError('MFA_REQUIRED')), true);
    form = render(); assert.equal(form.required,true);
    assert.equal(form.resendReady, false, 'the code just sent: a new one waits a minute');
    await form.resend(); assert.equal(resends, 0, 'nothing is sent before the wait ends');
    // Not 6 digits: refused locally, no request.
    form.setCode('backup-code'); form=render(); await form.submit();
    form=render(); assert.equal(form.error,'Enter the 6-digit code from the email.'); assert.deepEqual(calls, []);
    // A wrong code: the platform's message, still on the step.
    form.setCode('000000'); form=render(); await form.submit();
    form=render(); assert.equal(form.error,'That code is not correct.'); assert.equal(form.required,true); assert.equal(form.code,''); assert.equal(done,0);
    // The wait ends; ask for a new code (one request), then the rate limit.
    timers.shift()(); form=render(); assert.equal(form.resendReady, true);
    resendReply = { sent: true, delivery: 'sent', expires_in: 240 };
    await form.resend(); form=render();
    assert.equal(resends, 1);
    assert.match(form.notice, /We emailed you a new code\. Use the newest one/);
    assert.equal(form.error, null); assert.equal(form.resendReady, false, 'waits again after a send');
    timers.shift()(); form=render();
    resendReply = new AuthError('AUTH_MFA_SEND_LIMITED', 'A code was sent recently. Wait before asking for another one.');
    await form.resend(); form=render();
    assert.equal(resends, 2);
    assert.equal(form.error, 'A code was sent recently. Wait before asking for another one.');
    assert.equal(form.notice, null); assert.equal(form.resendReady, false);
    timers.shift()(); form=render();
    resendReply = { sent: true, delivery: 'unknown', expires_in: 120 };
    await form.resend(); form=render();
    assert.equal(resends, 3);
    assert.match(form.notice, /could not confirm delivery/);
    assert.doesNotMatch(form.notice, /on its way|We emailed you/);
    assert.equal(form.error, null);
    // Spaces are ignored; the right code finishes sign-in.
    form.setCode(' 123 456 '); form=render(); await form.submit();
    form=render(); assert.equal(form.required,false); assert.equal(form.code,''); assert.equal(done,1);
    assert.deepEqual(calls,[{code:'000000'},{code:'123456'}]);
    // Sign in again leaves the step without a request.
    assert.equal(form.capture(new AuthError('MFA_REQUIRED')), true); form=render(); form.restart(); form=render();
    assert.equal(form.required, false); assert.equal(resends, 3);
  } finally { delete globalThis.__mfaFixture; }
});
