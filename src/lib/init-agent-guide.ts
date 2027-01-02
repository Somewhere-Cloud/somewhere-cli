import { SKILLS_DIR } from './skills-pack.js';

// Generated from the project variant of the platform's docs/agent-workflow.md by
// scripts/vendor-agent-workflow.mjs. The platform's generate-docs compares it
// when SOMEWHERE_CLI_REPO points here. Edit the platform source, not this copy.
export const AGENT_WORKFLOW = `## Build, deploy, test

Declare the data in \`db/schema.ts\`, add functions under \`api/\`, deploy with \`somewhere deploy\`, and prove the app with \`tests/starter.mjs\`.

### Schema and data

Declare tables in \`db/schema.ts\` with imports, literal values, constants and spreads.
New \`id()\` keys are text. Reference them with \`text({ references: 'table_name' })\`.
Existing integer IDs stay integers. Declare composite uniqueness with \`unique: [['a', 'b']]\`.

- Browser reads and writes use generated \`somewhere:data\`. \`client\` sets allowed operations and fields. Include the key in explicit read lists. Browser calls throw errors, and list pages use the returned \`next\` as \`after\` (at most 100 rows per page).
- \`sw.db.from/insert/update/remove\` apply the caller's scope and return \`{ data, count, changes }\`. An insert puts the new row in \`data[0]\`. An update or remove that matches no row the caller may change does not throw: it returns \`changes: 0\`, the same for a missing row and a refused one, so an endpoint answers 404 when \`changes\` is 0 instead of reporting success. Use \`where\`, \`columns\`, \`order\`, \`limit\` and \`offset\` for server reads. \`sw.db.tx\` takes an array of write intents; an insert's \`onConflict\` goes under \`options\`: \`{ op: 'insert', table: 'tags', values: { name }, options: { onConflict: 'ignore' } }\`. Supply related IDs up front.
- Authorize before \`sw.db.server\` calls, which bypass the caller's scope. Keep declared scopes on records users work with, even when an exceptional write needs server authority. Use \`serverOnly()\` for protected ledgers and job state, not to protect a field: a column left out of \`client.create\` and \`client.update\` stays out of the browser's reach, and your functions still write it as the caller. Raw SQL uses a separate raw database.
- Personal rows are \`owner()\`. For any other need (a row two people share, a team's rows, something public that can be withdrawn, an action only one role may take, work with no signed-in user, a count or limit, an invite), find the declared rule in \`somewhere docs architecture-patterns --section access-rules-by-what-the-app-needs\`. For browser paging, server paging and transactions, see \`somewhere docs sw.db\`.
- Other needs by topic: email \`somewhere docs sw.email\`, files \`somewhere docs declared-files\`, live updates \`somewhere docs live\`, payments \`somewhere docs payments\`, search \`somewhere docs search\`, pages search engines read \`somewhere docs recipe-seo\`. \`somewhere docs\` lists every topic; \`somewhere docs --search "<words>"\` searches them.

### Routes and auth

- Add React pages where your app handles navigation. To serve a dynamic endpoint such as \`/api/notes/:id\`, create \`api/notes/[id].ts\`. A root \`[...path].ts\` handles document routes, including \`/\`. Underscore-prefixed files are import-only helpers.
- JSON routes use \`sw.endpoint({ auth, body, rateLimit, handler })\`. Set \`auth\` to \`'required'\`, \`'optional'\` or \`'none'\`. Use a limit like \`'30/minute'\`. Read route parameters from the handler's \`params\`. Use a default handler or named HTTP method exports. For streaming, webhooks or custom responses, use a bare \`(req, sw)\` handler and \`sw.params\`. See \`somewhere docs functions\`.
- Keep the SDK auth handler at \`api/auth/[...path].ts\` when your app uses sign-in. Gate private UI on auth state. Password sign-up normally starts an unverified session. With required sign-in codes, complete \`MFA_REQUIRED\` before a session starts. Check \`user.email_verified\` separately from \`auth: 'required'\`. A password sign-in needs sign-up, sign-in, sign-out, email verification and a password reset (\`somewhere docs sw.auth --section password-reset\`). See \`somewhere docs auth-client\`.
- Render a view when the reads it depends on finish. Keep inputs disabled until their initial data and identity are ready, and preserve edits when a late response arrives.
- Browser requests use same-origin cookies. For scripted writes with a cookie session, send the app's origin in the \`Origin\` header. Use the CLI test helper to send data endpoint calls with the deployed contract digest. For an update, use \`data(table, { operation: 'update', id, values: { title } })\`.

### Refreshing data

Use a schedule for recurring work that runs without visitors, such as a morning digest.
For fresh data on a page, use a webhook if the source sends updates, or refresh on demand
and share cached results only among readers with the same access. See \`somewhere docs cron\`.

### Run and verify

Prove the brief with the testing kit in \`tests/starter.mjs\`. Put each new feature's checks in their own \`tests/<feature>.mjs\`, written the same way, and run just that file with \`somewhere test tests/<feature>.mjs\` while you work. At the end, \`npm test\` (from the app folder, after deploy) runs every \`.mjs\` file in \`tests/\` once. Files can run side by side, so a test that creates named things takes the unique part of each name from \`crypto.randomUUID()\`, never the clock. The kit needs no sign-up form, session code or browser launch:

- \`app.users('owner', 'member', 'outsider')\` makes signed-in test users. \`app.users({ agent: { roles: ['moderator'] } })\` gives a role your schema declares; before a temporary app is claimed, only one declared \`assignedBy: 'server'\`.
- Each user, and \`app.signedOut\`, has \`get\`, \`post\`, \`put\`, \`patch\`, \`delete\` and \`data(table, request)\`, each answering \`{ status, body, text, requestId }\`. \`data()\` is the app data endpoint (\`somewhere:data\` in the browser); there is no \`/api/data\` route.
- \`app.expect(reply, 403, label)\` and \`app.check(label, ok)\` print PASS or FAIL without stopping the run.
- \`await app.refuse([outsider, app.signedOut], [['GET', path], ['DELETE', path]], { lacks: secretText })\` proves each of them is refused each request, all at once. For the data endpoint, a request is \`['DATA', 'notes', { operation: 'get', id }]\`, and \`{ control: owner }\` also proves the owner may read it.
- \`app.page(user, path)\` opens a Playwright page already signed in as that user (\`null\` for signed out), for the few checks that need the screen. The starter does not install Playwright: run \`npm install -D playwright && npx playwright install chromium\` first.
- Save row IDs before \`app.done()\` closes pages and runs cleanup. For rows your test created through live routes, register \`app.onCleanup(() => app.deleteRows(table, ids))\` with up to 50 unique IDs per group, or use \`app.deleteRow(table, id)\`. Cascades apply. To test what happens after a deadline without waiting, \`await app.updateRow(table, id, { due_at: past })\` changes a row your test created on the live app. Test users are removed last. Preview rows go with the preview.
- Test sign-up on \`app.page(null, '/')\` with \`const address = app.inboxAddress('newcomer')\`. A required sign-in code verifies the address. Otherwise, use the verification email sent at sign-up or request one in the app if verification is on request. Enter the latest code from \`await app.verificationCode(address)\`.

Use \`somewhere preview\` and \`somewhere test --preview\` to test writes on a copy of managed data.
The first line names the target. Specify a script to run it when Playwright specs are also present.
To inspect the last deploy without running checks, read \`access_check\` in \`project_deploy_log\`.

Deploy with \`somewhere deploy\`; there is no build step, and a routine edit needs no separate check first. A deploy type-checks locally when dependencies are installed and runs the platform's compile, schema and secret checks. If one of those checks refuses the deploy, no new release goes live. Fix the reported issue and deploy to the same project. If a later step fails, the answer says which version is live and whether the database changed; act on that. Run \`somewhere deploy --dry-run\` first when a change removes a table, column, file or handler, or widens who can read existing rows: it lists those effects before they happen. When an app has real users or data, run \`somewhere preview\`, test it with \`somewhere test --preview\`, then promote it with the command the preview prints. See \`somewhere docs dev-environments\`. Inspect failures with \`somewhere errors\` and \`somewhere logs\`. Keep test IDs when restyling. See \`somewhere docs test\`.

Use \`somewhere docs <topic> --section <id>\` for one section or \`--full\` for all examples. Ask before destructive or paid actions unless the user already authorized them.
`;

export const SKILLS_POINTER = `Task-specific skills: \`${SKILLS_DIR}/\`. Inspect/update with somewhere skills status/update.`;

export const DECLARED_ACCESS_POINTER = '';

/** One line telling agents the app's data and code can leave:
 *  an evaluating agent concluded the platform had no exits. Kept outside
 *  AGENT_WORKFLOW, which is a byte mirror of the platform's agent workflow. */
export const PORTABILITY_POINTER = 'Data/code export limits: `somewhere docs portability`.';

/** One line: using the app from Claude as its signed-in user (MCP tools). */
export const MCP_POINTER = 'App MCP tools: `somewhere docs app-mcp`.';

/** One line on what a preview cannot do today, so no agent learns it by failing.
 *  Rewrite it when previews gain these (the full list: docs dev-environments). */
export const PREVIEW_POINTER = 'Preview users are separate from live users. Sign up in the preview or use `somewhere preview user-add`. Check captured mail with `somewhere preview mail`.';

export const INIT_AGENTS_MD = `# somewhere.cloud project contract
${AGENT_WORKFLOW}
${SKILLS_POINTER}
Download Markdown to \`.somewhere/docs/\` with \`somewhere docs pull\`.
Without a global CLI, use \`npx @somewhere-cloud/cli deploy\` and \`npx @somewhere-cloud/cli test\`.

For Node or Playwright tests, see [Testing your app](https://somewhere.cloud/docs/test).
In a generated starter, \`npm test\` runs \`tests/starter.mjs\` against the deployed app.

${PORTABILITY_POINTER}
${MCP_POINTER}
${PREVIEW_POINTER}
`;
export const INIT_CLAUDE_MD = 'Read AGENTS.md for project instructions.\n';
