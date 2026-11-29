import type { InitScaffoldFile } from './init-scaffold.js';

// The starter's saved check: checks/<plain-name>.json ships with the source, and the platform runs it in its own
// browser after every deploy (`somewhere test` runs it now). The format is the `somewhere verify --flow` actions
// list, plus "signed_in" and "viewports". Only the private-data starter has a notes form to check.

const ADD_A_NOTE = {
  actions: [
    { fill: '[data-testid=note-title]', value: 'Lunch with Ana 42' },
    { click: '[data-testid=note-save]' },
    { expect: { selector: '[data-testid=note-item]', text: 'Lunch with Ana 42' } },
  ],
  viewports: ['desktop', 'mobile'],
  signed_in: true,
};

export function starterChecks(options: { privateData?: boolean } = {}): InitScaffoldFile[] {
  return options.privateData ? [{ path: 'checks/add-a-note.json', content: JSON.stringify(ADD_A_NOTE, null, 2) + '\n' }] : [];
}

// The starter's check list: checks/<plain-name>.json with "users" and "steps". `somewhere test` runs it on the live app
// as test users the platform makes for the run, and it reruns after every deploy. Agents extend it with their own steps.
export const STARTER_CHECK_LIST: InitScaffoldFile = {
  path: 'checks/signed-in.json',
  content: `{
  "users": ["ana"],
  "steps": [
    { "as": "ana", "get": "/api/auth/me", "has": "{ana.email}" },
    { "as": "signed_out", "get": "/api/auth/me", "lacks": "{ana.email}" }
  ]
}
`,
};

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
  // const note = app.expect(await owner.post('/api/notes', { title: 'Draft' }), 200, 'owner adds a note');
  // app.expect(await outsider.get(\`/api/notes/\${note.id}\`), [403, 404], 'an outsider cannot read it');
  // Screen checks (npm install -D playwright): const page = await app.page(owner, '/');
} catch (error) {
  app.check('test ran to the end', false, error);
} finally {
  await app.done(); // deletes the test users, prints "N passed, M failed", exit code 1 on a failure
}
`,
};
