import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTypecheck } from '../dist/lib/typecheck.js';

// The generated `sw` type is the platform's own runtime declaration, vendored by
// scripts/vendor-declared-data.mjs. A handler written from the
// docs must typecheck clean against it, and an undeclared binding must still fail:
// the context is a real type, never `any`.
const schema = `export default schema({
  rounds: table({ id: id({ uuid: false }), title: text(), votes: integer({ default: 0 }) }, { scope: serverOnly() }),
});`;
const compilerOptions = { strict: true, skipLibCheck: false, target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', lib: ['ES2022', 'DOM'] };

function project(t, handler, schemaSource = schema) {
  const root = mkdtempSync(join(tmpdir(), 'sw-runtime-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    'tsconfig.json': JSON.stringify({ compilerOptions, include: ['src', 'api'] }),
    'db/schema.ts': schemaSource,
    'src/main.ts': 'export {};',
    'api/handler.ts': handler,
  };
  for (const [file, value] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), value);
  }
  return runTypecheck(root, { installTypePackages: false });
}

const docsHandler = `export default async function (req: Request, sw: SomewhereRuntimeContext) {
  const made = await sw.db.insert('rounds', { title: 'First round' });
  const round = made.data[0];
  if (!round) throw new Error('Insert returned no row');
  const id = String(round.id);
  await sw.db.update('rounds', { increment: { votes: 1 }, where: { id } });
  const open = await sw.db.server.from('rounds', { where: { votes: { gte: 1 } }, order: ['id', 'desc'], limit: 20 });
  const total: number = (await sw.db.server.count('rounds')).data;
  const raw = await sw.db.server.query('SELECT id, title FROM rounds WHERE id = ?', [id]);
  const own = await sw.db.query('SELECT id FROM rounds WHERE id = ?', [id]);
  const batch = await sw.db.server.batch([{ sql: 'SELECT COUNT(*) AS n FROM rounds' }]);
  const login = await sw.auth.loginWithCookie(req, { email: 'reader@example.test', password: 'password' });
  const signedIn = login.mfa_required ? null : login.user.email;
  const tally = await sw.db.aggregate('rounds', { count: true, sum: 'votes', groupBy: ['title'] });
  const sent = await sw.email.send({ to: 'reader@example.test', subject: 'Round closed', text: 'The winner is in.' });
  await sw.db.remove('rounds', { where: { id } });
  return Response.json({ open: open.data, total, raw: raw.data, own: own.count, n: batch[0].data, signedIn, tally: tally.data, sent: sent.id });
}
`;

test('a docs-following handler typechecks clean against the generated sw type', async t => {
  const result = await project(t, docsHandler);
  assert.equal(result.ok, true, result.raw);
});

// Every documented sw.groups method, called as the docs show it, with no casts
// (: four builds hit TS2339 on sw.groups.add from a stale vendored copy).
test('every documented sw.groups method typechecks with no casts', async t => {
  const result = await project(t, `export default async function (req: Request, sw: SomewhereRuntimeContext) {
  const made = await sw.groups.create(req, { name: 'Crew' });
  if (made.error) return Response.json(made.error, { status: made.error.status });
  const groupId: string = made.data.id;
  const added = await sw.groups.add(req, groupId, 'user_2', 'member');
  const who: string | undefined = added.error ? undefined : added.data.user_id;
  const role = await sw.groups.setRole(req, groupId, 'user_2', 'admin');
  const listed = await sw.groups.list(req, { limit: 10 });
  const roster = await sw.groups.members(req, groupId, { limit: 10 });
  const invited = await sw.groups.invite(req, groupId, { email: 'x@example.test', role: 'member', redirect_uri: '/join' });
  const removed = await sw.groups.remove(req, groupId, 'user_2');
  const deleted = await sw.groups.delete(req, groupId);
  const gone: boolean = deleted.error === null && deleted.data.deleted === true;
  return Response.json({ who, role: role.error, listed: listed.error, roster: roster.error, invited: invited.error, removed: removed.error, gone });
}
`);
  assert.equal(result.ok, true, result.raw);
});

test('undeclared sw bindings still fail: the generated context is not any', async t => {
  const result = await project(t, `export default async function (req: Request, sw: SomewhereRuntimeContext) {
  sw.nonexistent;
  await sw.db.server.nonexistent('rounds');
  return new Response(null);
}
`);
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(error => [error.file, error.code]), [['api/handler.ts', 'TS2339'], ['api/handler.ts', 'TS2339']], result.raw);
  assert.match(result.raw, /Property 'nonexistent' does not exist on type 'SomewhereRuntimeContext'/);
  assert.match(result.raw, /Property 'nonexistent' does not exist on type 'SomewhereServerDb'/);
});

// Server reads of declared tables: rows carry db/schema.ts's
// declared types, as the browser client's do. The race-7 builder cast 7 of 8
// results; these are its handlers with the casts removed.
const bookclubSchema = `import { id, integer, schema, serverOnly, table, text, timestamp } from 'somewhere/db';
export default schema({
  rounds: table({
    id: id({ uuid: false }), organiser_id: text(), organiser_email: text(), status: text({ default: 'open' }),
    open_slot: text({ nullable: true, unique: true }), winner_proposal_id: integer({ nullable: true }),
    meeting_date: text({ nullable: true }), emails_sent: integer({ default: 0 }),
    created_at: timestamp({ default: 'now' }), closed_at: text({ nullable: true }),
  }, { scope: serverOnly() }),
  proposals: table({
    id: id({ uuid: false }), round_id: integer({ references: 'rounds' }), title: text(), author: text(), pitch: text(),
    proposer_id: text(), proposer_email: text(), created_at: timestamp({ default: 'now' }),
  }, { scope: serverOnly(), indexes: [['round_id']] }),
  votes: table({
    id: id({ uuid: false }), round_id: integer({ references: 'rounds' }), user_id: text(),
    proposal_id: integer({ references: 'proposals' }), created_at: timestamp({ default: 'now' }),
  }, { scope: serverOnly(), unique: [['round_id', 'user_id']] }),
});`;
const bookclubHandler = `async function openRound(sw: SomewhereRuntimeContext) {
  const { data } = await sw.db.from('rounds', { where: { status: 'open' }, order: [['id', 'desc']], limit: 1 });
  return data[0] ?? null;
}
const escapeHtml = (value: string) => value.replace(/[&<>]/g, '');
export const close = sw.endpoint({
  auth: 'required',
  body: { proposal_id: 'number' },
  handler: async ({ body, user }, sw) => {
    const round = await openRound(sw);
    if (!round) throw new Error('No open round');
    const organiser: boolean = round.organiser_id === user.id;
    const props = await sw.db.from('proposals', { where: { round_id: round.id }, order: [['id', 'asc']], limit: 200 });
    const tally = await sw.db.aggregate('votes', { count: true, groupBy: ['proposal_id'], where: { round_id: round.id }, limit: 100 });
    const counts = new Map(tally.data.map(row => [Number(row.proposal_id), Number(row.count)]));
    const winner = props.data[0];
    if (!winner) throw new Error('No proposals');
    await sw.db.update('rounds', { where: { id: round.id }, set: { status: 'closed', open_slot: null, winner_proposal_id: winner.id } });
    await sw.db.insert('rounds', { organiser_id: user.id, organiser_email: user.email ?? '', open_slot: 'open' }, { onConflict: 'ignore' });
    const html = escapeHtml(winner.title) + escapeHtml(winner.author) + escapeHtml(winner.pitch);
    const { data: [proposal] } = await sw.db.from('proposals', { where: { id: body.proposal_id, round_id: round.id }, limit: 1 });
    if (proposal) await sw.db.insert('votes', { round_id: round.id, user_id: user.id, proposal_id: proposal.id }, { onConflict: 'update' });
    const closedRounds = await sw.db.from('rounds', { where: { status: 'closed' }, order: [['id', 'desc']], limit: 10 });
    const winnerIds = closedRounds.data.map(r => r.winner_proposal_id).filter(v => v != null);
    const winners = winnerIds.length ? (await sw.db.from('proposals', { where: { id: { in: winnerIds } }, limit: 10 })).data : [];
    return { organiser, html, counts: counts.size, winners: winners.map(w => ({ title: w.title, author: w.author })) };
  },
});
`;

test('declared tables: server rows, writes and aggregates typecheck with no casts', async t => {
  const result = await project(t, bookclubHandler, bookclubSchema);
  assert.equal(result.ok, true, result.raw);
});

test('declared tables: an undeclared table and a mistyped column are type errors', async t => {
  const expectations = `export default async function (req: Request, sw: SomewhereRuntimeContext) {
  // @ts-expect-error db/schema.ts does not declare this table.
  await sw.db.from('nope');
  const { data: [round] } = await sw.db.server.from('rounds', { limit: 1 });
  // @ts-expect-error title is a declared text column.
  const votes: number | undefined = round?.title;
  return Response.json({ votes });
}
`;
  const clean = await project(t, expectations);
  assert.equal(clean.ok, true, clean.raw);
  const result = await project(t, expectations.replace(/^.*@ts-expect-error.*\n/gm, ''));
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors.map(error => [error.file, error.code]), [['api/handler.ts', 'TS2345'], ['api/handler.ts', 'TS2322']], result.raw);
  assert.match(result.raw, /Argument of type '"nope"' is not assignable to parameter of type '"rounds"'/);
});

// Drift check: the vendored bytes must equal a fresh bundle of the platform's
// runtime-types source. Set SOMEWHERE_PLATFORM_SOURCE to a platform checkout
// (with the compiler's pinned esbuild installed) before cutting a CLI release.
test('changed vendored checker bytes fail the build verification', async (t) => {
  const { verifyDeclaredDataVendor } = await import('../scripts/platform-source.mjs');
  const fixture = mkdtempSync(join(tmpdir(), 'sw-checker-vendor-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const runtime = join(fixture, 'runtime');
  mkdirSync(runtime);
  for (const file of ['declared-data.cjs', 'DECLARED-DATA-VENDOR.json']) {
    cpSync(new URL('../runtime/' + file, import.meta.url), join(runtime, file));
  }
  verifyDeclaredDataVendor(fixture);
  appendFileSync(join(runtime, 'declared-data.cjs'), '// altered checker\n');
  assert.throws(() => verifyDeclaredDataVendor(fixture), /differs from its source manifest/);
});

const platformSource = process.env.SOMEWHERE_PLATFORM_SOURCE;
test('vendored runtime declaration matches the platform source', { skip: platformSource ? false : 'SOMEWHERE_PLATFORM_SOURCE is not set' }, () => {
  // fileURLToPath, not .pathname: a checkout path with a space must still resolve.
  const script = fileURLToPath(new URL('../scripts/vendor-declared-data.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [script, platformSource, '--check'], { encoding: 'utf8' });
  assert.match(output, /parity verified/);
});

// An auth-required endpoint's user always has an email, as requireUser and the
// docs promise; the 0.38.5 vendored bundle (pre-1055) still typed it
// string | null | undefined. Optional auth keeps a nullable user, and a wrong
// use of the email is still refused.
test('auth-required endpoint user.email is a string; optional auth and wrong uses are refused', async t => {
  const ok = await project(t, `export const me = sw.endpoint({
  auth: 'required',
  handler: async ({ user }) => {
    const email: string = user.email;
    return { email: email.toLowerCase() };
  },
});
`);
  assert.equal(ok.ok, true, ok.raw);
  const refused = await project(t, `export const optional = sw.endpoint({
  auth: 'optional',
  handler: async ({ user }) => {
    const email: string = user.email;
    return { email };
  },
});
export const wrong = sw.endpoint({
  auth: 'required',
  handler: async ({ user }) => {
    const count: number = user.email;
    return { count };
  },
});
`);
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.errors.map(error => [error.line, error.code]), [[4, 'TS2322'], [4, 'TS18047'], [11, 'TS2322']], refused.raw);
  assert.match(refused.raw, /\(11,\d+\): error TS2322: Type 'string' is not assignable to type 'number'/);
});

// Typed transaction intents (platform 77995b96): intents name declared tables
// and columns, as sw.db.insert/update do; an undeclared table or column is
// refused at typecheck instead of at run time.
test('sw.db.server.tx intents typecheck against declared tables; undeclared tables and columns are refused', async t => {
  const ok = await project(t, `export default async function (req: Request, sw: SomewhereRuntimeContext) {
  const id = '1';
  const results = await sw.db.server.tx([
    { op: 'insert', table: 'rounds', values: { title: 'First round' } },
    { op: 'update', table: 'rounds', increment: { votes: 1 }, where: { id } },
    { op: 'remove', table: 'rounds', where: { id } },
  ]);
  return Response.json({ n: results.length });
}
`);
  assert.equal(ok.ok, true, ok.raw);
  const refused = await project(t, `export default async function (req: Request, sw: SomewhereRuntimeContext) {
  await sw.db.server.tx([{ op: 'insert', table: 'nonexistent', values: { title: 'x' } }]);
  await sw.db.server.tx([{ op: 'insert', table: 'rounds', values: { title: 'x', nope: 1 } }]);
  return new Response(null);
}
`);
  assert.equal(refused.ok, false);
  assert.deepEqual([...new Set(refused.errors.map(error => error.line))], [2, 3], refused.raw);
});

// Pending group invitations (platform 77995b96): a repeat invite to a pending
// address reports not_sent with what is known about the one email, and pending
// invitations can be listed. A narrower assumption about that state is refused.
test('pending group invitations: not_sent email_state and invitations() typecheck; a narrower assumption is refused', async t => {
  const ok = await project(t, `export default async function (req: Request, sw: SomewhereRuntimeContext) {
  const invited = await sw.groups.invite(req, 'grp_1', { email: 'x@example.test', role: 'member', redirect_uri: '/join' });
  if (invited.error) return Response.json(invited.error, { status: invited.error.status });
  const state: 'sent' | 'queued' | 'unknown' | 'starting' | 'not_sent' | undefined = invited.data.email_state;
  const pending = await sw.groups.invitations(req, 'grp_1', { limit: 10 });
  if (pending.error) return Response.json(pending.error, { status: pending.error.status });
  const rows = pending.data.items.map(row => ({ id: row.invite_id, email: row.email, expires: row.expires_at, state: row.email_state }));
  return Response.json({ delivery: invited.data.delivery, state, rows, next: pending.data.next_cursor });
}
`);
  assert.equal(ok.ok, true, ok.raw);
  const refused = await project(t, `export default async function (req: Request, sw: SomewhereRuntimeContext) {
  const pending = await sw.groups.invitations(req, 'grp_1');
  if (pending.error) return new Response(null);
  const state: 'sent' = pending.data.items[0].email_state;
  return Response.json({ state });
}
`);
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.errors.map(error => [error.line, error.code]), [[4, 'TS2322']], refused.raw);
});

test('local handlers can distinguish incomplete payment and push results', async t => {
  const result = await project(t, `type Page = Awaited<ReturnType<SomewhereRuntimeContext['payments']['transactions']>>;
type Report = Awaited<ReturnType<SomewhereRuntimeContext['push']['send']>>;
export function review(notice: SomewherePaymentNotice, page: Page, report: Report) {
  const omitted: number = page.partial;
  const stop: 'AUTHORITY_UNAVAILABLE' | undefined = report.stopped_because;
  if (notice.type === 'payment.reservation_not_confirmed') {
    const checkout: string = notice.payment.checkout_session_id;
    const intent: string | null = notice.payment.payment_intent_id;
    // @ts-expect-error A paid checkout may have no payment intent identifier.
    const required: string = notice.payment.payment_intent_id;
    return { checkout, intent, omitted, stop };
  }
  // @ts-expect-error The count of omitted entries is numeric.
  const allOmitted: boolean = page.partial;
  // @ts-expect-error A normal send has no stop reason.
  const alwaysStopped: string = report.stopped_because;
  return { omitted, stop };
}
`);
  assert.equal(result.ok, true, result.raw);
});
