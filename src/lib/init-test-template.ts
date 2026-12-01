import type { InitScaffoldFile } from './init-scaffold.js';

// The starter's one test: tests/starter.mjs, run by `npm test` against the deployed app. Agents extend it.
export const STARTER_AUTH_TEST: InitScaffoldFile = {
  path: 'tests/starter.mjs',
  content: `// Your app, tested live as each kind of user: its routes AND its screens, in this one file.
// Run \`npm test\` after \`somewhere deploy\`. Add checks here rather than writing a separate browser test.
// More: somewhere docs test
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
  // const note = app.expect(await owner.post('/api/notes', { title: 'Draft' }), 200, 'owner adds a note');
  // await app.refuse([outsider, app.signedOut], [['GET', \`/api/notes/\${note.id}\`], ['DELETE', \`/api/notes/\${note.id}\`]], { label: 'only the owner' });
  // Data endpoint: await app.refuse(outsider, [['DATA', 'notes', { operation: 'get', id: note.id }]], { control: owner });

  // Screens, by data-testid, with the waiting built in (no sleeps, no waitFor). Needs Playwright: in this
  // folder (npm install -D playwright), or openTestApp({ playwright: '/path/to/node_modules/playwright' }).
  // const s = await app.screen(owner, '/');            // already signed in; app.screen(null, '/') is signed out
  // await s.fill('note-title', 'Draft'); await s.click('note-save');
  // await s.see('note-item', 'Draft');                  // waits until it shows
  // await (await app.screen(outsider, '/')).notSee('note-item', 'Draft');   // waits until the page settles
  // The sign-up form itself, once: const account = await (await app.screen(null, '/')).signUp();
} catch (error) {
  app.check('test ran to the end', false, error);
} finally {
  await app.done(); // deletes the test users, prints "N passed, M failed", exit code 1 on a failure
}
`,
};
