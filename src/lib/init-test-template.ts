import type { InitScaffoldFile } from './init-scaffold.js';

// The starter's first test file: tests/starter.mjs. `npm test` runs every file in tests/ against the deployed app.
export const STARTER_AUTH_TEST: InitScaffoldFile = {
  path: 'tests/starter.mjs',
  content: `// Your app, tested live as each kind of user. Run \`npm test\` after \`somewhere deploy\`.
// Add your routes below; each user calls them as themselves. More: somewhere docs test
import { openTestApp } from '@somewhere-cloud/cli/testing';

const app = await openTestApp();
try {
  // Signed-in test users made by the platform, no sign-up form. With a role: app.users({ agent: { roles: ['staff'] } })
  const { owner, outsider } = await app.users('owner', 'outsider');
  const me = app.expect(await owner.get('/api/auth/me'), 200, 'the app recognizes a test user');
  app.check('the session belongs to that user', me?.user?.id === owner.id);
  app.check('another user is someone else', (await outsider.get('/api/auth/me')).body?.user?.id === outsider.id);
  app.check('a signed-out visitor is nobody', !(await app.signedOut.get('/api/auth/me')).text.includes(owner.email));

  // Your routes, for example:
  // const title = \`Draft \${crypto.randomUUID()}\`; // test files run side by side: never name things by the clock
  // const note = app.expect(await owner.post('/api/notes', { title }), 200, 'owner adds a note');
  // await app.refuse([outsider, app.signedOut], [['GET', \`/api/notes/\${note.id}\`], ['DELETE', \`/api/notes/\${note.id}\`]], { label: 'only the owner' });
  // Data endpoint: await app.refuse(outsider, [['DATA', 'notes', { operation: 'get', id: note.id }]], { control: owner });
  // Screen checks: const page = await app.page(owner, '/'); install Playwright first with
  // npm install -D playwright && npx playwright install chromium, or pass
  // openTestApp({ playwright: '/path/to/node_modules/playwright' }) when it is installed elsewhere.
} catch (error) {
  app.check('test ran to the end', false, error);
} finally {
  await app.done(); // deletes the test users, prints "N passed, M failed", exit code 1 on a failure
}
`,
};
