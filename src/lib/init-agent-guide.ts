import { SKILLS_DIR } from './skills-pack.js';

// Generated from the project variant of the platform's docs/agent-workflow.md by
// scripts/vendor-agent-workflow.mjs. The platform's generate-docs compares it
// when SOMEWHERE_CLI_REPO points here. Edit the platform source, not this copy.
export const AGENT_WORKFLOW = `## Build, deploy, test

| Does your app verify emails? | Choose the declared access rule |
| --- | --- |
| Either, teams people join | Use \`group()\` and \`sw.groups\` for invitations, membership and owner/admin permissions, whether or not sign-up verifies emails: an invitee joins by opening the emailed link, which proves the address. See \`somewhere docs sw.groups --section team-example\`. |
| Either, rows a person owns and shares with chosen people | Keep \`owner()\` and add a read-only \`grant()\` for each known app-user ID, such as an event's co-hosts; the owner needs no roster. Adding the grant widens existing caller-scoped reads. See \`somewhere docs declared-data --section read-only-sharing-without-email-verification\`. |
| Either, rows that belong to a group the app keeps itself | Every row names its group, and only people your server code has put on that group's roster can create or read it. Use \`member()\` over your own roster table. Scope the roster and the team table with \`member()\` as well, so members read both without server code. For "author or team owner edits", add a second \`member()\` branch with \`where: { role: 'owner' }\`. Creating a team and changing its roster still need a function with \`sw.db.server\`. See \`somewhere docs declared-data --section teams-without-email-verification\`. |
| Yes, staff by domain | Use \`appRole()\` and \`appRoles: { staff: { emailDomain: 'staff.example' } }\`. The address must be verified. |
| No, staff by domain | Anyone can sign up with an address they do not own, so tell whoever set the rule. If it stays, declare \`appRoles: { staff: { assignedBy: 'server' } }\`, grant the role once in the sign-up route with \`sw.auth.server.setRoles\`, and keep every staff table on \`appRole()\`. Never compare the address in each handler. See \`somewhere docs sw.auth --section server-assigned-app-roles-setroles\`. |
| No, staff by invitation | Use \`appRole()\` and declare who may give the role, \`appRoles: { manager: {}, staff: { grantableBy: ['manager'] } }\`. A manager's function sends \`sw.auth.invite\`; once the person has signed up, it calls \`sw.groups.appRoles.grant(request, userId, 'staff')\` as the manager and checks the returned \`error\`. The grant does not need a verified email. Name the first manager with \`somewhere auth roles grant <email> manager\` on a claimed app. See \`somewhere docs sw.groups --section staff-example\`. |
| Either, personal rows | Use \`owner()\`. The platform stamps the owner from the signed-in user. |
| No, share by email address | Without verification, whoever signs up first with an address owns it. Match the existing account, tell the sharer plainly when none exists, and show the sharer that the recipient's address is unverified so they can revoke. For private data, grant the share only after the recipient opens an \`sw.auth.invite\` link sent to that address. See \`somewhere docs declared-data --section sharing-by-email-without-verification\`. |
| Either, public pages from private drafts | Use conditional \`client.publicRead: { where: { published: true } }\`. Publish from a function with caller-scoped \`sw.db.update\`, so the table's update rule decides who may publish. |

### Schema and data

Declare tables in \`db/schema.ts\` with imports, literal values, constants and spreads.
New \`id()\` keys are text. Reference them with \`text({ references: 'table_name' })\`.
Existing integer IDs stay integers. Declare composite uniqueness with \`unique: [['a', 'b']]\`.

- Browser reads and writes use generated \`somewhere:data\`. \`client\` sets allowed operations and fields. Include the key in explicit read lists. Browser calls throw errors, and list pages use the returned \`next\` as \`after\` (at most 100 rows per page).
- \`anyOf()\` grants access through either branch. \`allOf()\` requires both the membership gate and the action rule. \`parent()\` inherits the parent row's access: a table takes \`parent({ via })\`, the column that references the parent row; a file collection takes \`parent({ table, via })\`, the parent table and the upload key. Declare \`parent({ author, update, delete })\` on the child table's first deploy. If you display the author's email, use a signed-in creation endpoint that takes the address from the session and leave browser create disabled. For staff replies through \`parent()\`, grant staff create permission on the ticket's rule. See \`somewhere docs declared-data --section comments-that-their-author-may-edit\`.
- \`sw.db.from/insert/update/remove\` apply the caller's scope and return \`{ data, count, changes }\`. An insert puts the new row in \`data[0]\`. An update or remove that matches no row the caller may change does not throw: it returns \`changes: 0\`, the same for a missing row and a refused one, so an endpoint answers 404 when \`changes\` is 0 instead of reporting success. Use \`where\`, \`columns\`, \`order\`, \`limit\` and \`offset\` for server reads. \`sw.db.tx\` takes an array of write intents; an insert's \`onConflict\` goes under \`options\`: \`{ op: 'insert', table: 'tags', values: { name }, options: { onConflict: 'ignore' } }\`. Supply related IDs up front.
- Authorize before \`sw.db.server\` calls, which bypass the caller's scope. Keep declared scopes on records users work with, even when an exceptional write needs server authority. Use \`serverOnly()\` for protected ledgers and job state, not to protect a field: a column left out of \`client.create\` and \`client.update\` stays out of the browser's reach, and your functions still write it as the caller. Raw SQL uses a separate raw database.
- To find the declared rule for a need (a row two people share, a team's rows, something public that can be withdrawn, an action only one role may take, work with no signed-in user, a count or limit, an invite), see \`somewhere docs architecture-patterns --section access-rules-by-what-the-app-needs\`. Two parties on one row: \`somewhere docs sw.db --section provider-or-booker-and-owner-or-staff-recipes\`. For browser paging, server paging and transactions, see \`somewhere docs sw.db\`.

Use \`client.intake\` for public submissions to a private parent row. See
\`somewhere docs declared-data\` for intake, scoped writes and related rows.

### Routes and auth

- Add React pages where your app handles navigation. To serve a dynamic endpoint such as \`/api/notes/:id\`, create \`api/notes/[id].ts\`. A root \`[...path].ts\` handles document routes, including \`/\`. Underscore-prefixed files are import-only helpers.
- A page search engines and link previews must read (an article, a public profile) is server-rendered: return its HTML from the root \`[...path].ts\`. The generated sitemap lists only deployed HTML files, so supply a sitemap with those URLs. See \`somewhere docs recipe-seo --section 5-server-rendered-pages-and-redirects\` and \`--section 3-sitemap-and-robots\`.
- JSON routes use \`sw.endpoint({ auth, body, rateLimit, handler })\`. Set \`auth\` to \`'required'\`, \`'optional'\` or \`'none'\`. Use a limit like \`'30/minute'\`. Read route parameters from the handler's \`params\`. Use a default handler or named HTTP method exports. For streaming, webhooks or custom responses, use a bare \`(req, sw)\` handler and \`sw.params\`. See \`somewhere docs functions\`.
- Keep the SDK auth handler at \`api/auth/[...path].ts\` when your app uses sign-in. Gate private UI on auth state. Password sign-up starts unverified, and signed-in unverified users pass \`auth: 'required'\`. See \`somewhere docs auth-client\`.
- Mail from the app's built-in address reaches only the owner and app users who verified their email and signed in. Password sign-up starts unverified: if the app emails its users (confirmations, reminders), show the sign-in starter's "Verify your email" step (its README says how), or verify your own sender domain. See \`somewhere docs sw.email\`.
- When users must see each other's changes without reloading (a queue, chat or status board), do not poll. Return the list through \`sw.rooms.live\` and follow it in the page with \`watchLive\`. See \`somewhere docs live --section realtime-live-updates-two-users-see-the-same-change\`. Live updates need a claimed app: on a temporary app, poll a function every few seconds until it is claimed.
- Render a view when the reads it depends on finish. Keep inputs disabled until their initial data and identity are ready, and preserve edits when a late response arrives.
- Browser requests use same-origin cookies. For scripted writes with a cookie session, send the app's origin in the \`Origin\` header. Use the CLI test helper to send data endpoint calls with the deployed contract digest. For an update, use \`data(table, { operation: 'update', id, values: { title } })\`.

### Run and verify

Prove the brief in \`tests/starter.mjs\` (\`npm test\`, from the app folder, after deploy), and add new checks to that file rather than writing a new test file. It needs no sign-up form, session code or browser launch:

- \`app.users('owner', 'member', 'outsider')\` makes signed-in test users. \`app.users({ agent: { roles: ['staff'] } })\` gives a role your schema declares with \`assignedBy: 'server'\`.
- Each user, and \`app.signedOut\`, has \`get\`, \`post\`, \`put\`, \`patch\`, \`delete\` and \`data(table, request)\`, each answering \`{ status, body, text, requestId }\`. \`data()\` is the app data endpoint (\`somewhere:data\` in the browser); there is no \`/api/data\` route.
- \`app.expect(reply, 403, label)\` and \`app.check(label, ok)\` print PASS or FAIL without stopping the run.
- \`await app.refuse([outsider, app.signedOut], [['GET', path], ['DELETE', path]], { lacks: secretText })\` proves each of them is refused each request, all at once. For the data endpoint, a request is \`['DATA', 'notes', { operation: 'get', id }]\`, and \`{ control: owner }\` also proves the owner may read it.
- \`app.page(user, path)\` opens a Playwright page already signed in as that user (\`null\` for signed out), for the few checks that need the screen. The starter does not install Playwright: run \`npm install -D playwright && npx playwright install chromium\` first.
- \`app.done()\` deletes the test users and sets the exit code.
- Test sign-up and email verification once, on the app's own screens: on \`app.page(null, '/')\`, create an account as \`const address = app.inboxAddress('newcomer')\`, then type \`(await app.testInbox(address))[0].verification_code\` into the app's verify screen. A wrong code leaves the real one valid.

If the folder already has Playwright tests, keep running them; put new checks in \`tests/starter.mjs\`. For an app with real customers, open a preview with \`somewhere preview\` and test it with \`somewhere test --preview\`: it runs \`tests/starter.mjs\` and any Playwright specs against the preview, and the run's first line names the app it tests. After every deploy the platform runs its own smoke check, plus any check lists saved in \`checks/\`; \`somewhere test\` shows the result.

Deploy with \`somewhere deploy\`; there is no build step, and a routine edit needs no separate check first. A deploy type-checks locally when dependencies are installed and runs the platform's compile, schema and secret checks; a refusal from those checks changes nothing, so fix what it names and deploy again. If a later step fails, the answer says which version is live and whether the database changed; act on that. Run \`somewhere deploy --dry-run\` first when a change removes a table, column, file or handler, or widens who can read existing rows: it lists those effects before they happen. When an app has real users or data, run \`somewhere preview\`, test it with \`somewhere test --preview\`, then promote it with the command the preview prints. See \`somewhere docs dev-environments\`. Inspect failures with \`somewhere errors\` and \`somewhere logs\`. Keep test IDs when restyling. See \`somewhere docs test\`.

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
### CSV imports

Use one background job for a large import. Normalize and deduplicate keys
before writing. Pair schema uniqueness with an \`onConflict\` action that makes
each batch safe to retry. Send up to 100 writes per transaction with \`sw.db.tx\` or \`sw.db.server.tx\`.
Await dependent batches in order. Run up to four independent batches together,
then write one progress update for the group. Set the job deadline from a timed
import on your deployed app. See \`somewhere docs recipe-csv-import --full\`
for the upload, job and ownership checks.

${SKILLS_POINTER}
Search the live docs with \`somewhere docs --search "<words>"\`.
Download Markdown to \`.somewhere/docs/\` with \`somewhere docs pull\`.
Without a global CLI, use \`npx @somewhere-cloud/cli deploy\` and \`npx @somewhere-cloud/cli test\`.

For Node or Playwright tests, see [Testing your app](https://somewhere.cloud/docs/test).
In a generated starter, \`npm test\` runs \`tests/starter.mjs\` against the deployed app.

${PORTABILITY_POINTER}
${MCP_POINTER}
${PREVIEW_POINTER}
`;
export const INIT_CLAUDE_MD = 'Read AGENTS.md for project instructions.\n';
