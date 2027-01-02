import { cliInvocation } from '../lib/cli-invocation.js';
import { fetchWithProxy as fetch } from '../lib/http.js';
import { localDocsVersion, saveLocalDocs } from '../lib/local-docs.js';
import { once } from 'node:events';
import { Command } from 'commander';
import { hasUsableCredential } from '../lib/config.js';
import { dim, error, printJson, printJsonError } from '../lib/output.js';
import { cachedLatestVersion, isMinorBehind, NPM_UPDATE_COMMAND } from '../lib/notify/providers/update.js';
import { appCliNotice, versionNoticesOff } from '../lib/app-cli-notice.js';
import { readProjectPin } from '../lib/project-pin.js';
import { CLI_VERSION } from '../lib/version.js';
import { callPlatformHelpTool } from './advisor.js';

// Platform docs from the CLI — works with ZERO credentials ( /
//  funnel work). The docs are public text URLs on the apex, so an
// anonymous agent that just discovered `--temporary` can learn everything it
// can run without logging in: `somewhere docs start`. Deliberately a plain
// fetch-and-print (no auth, no spinner, raw text to stdout) — the consumer is
// usually a coding agent piping this into context.
const DOCS_BASE = process.env.SOMEWHERE_DOCS_BASE?.replace(/\/$/, '') || 'https://somewhere.cloud';

const TOPICS: Record<string, { path: string; blurb: string }> = {
  start: {
    path: '/start.txt',
    blurb: 'Anonymous quickstart — one-command deploy with no account, app shape, what works, how to keep it',
  },
  docs: {
    path: '/docs.txt',
    blurb: 'Platform overview, plans and topic links',
  },
  guides: {
    path: '/guides.txt',
    blurb: 'Recipes and walkthroughs',
  },
  security: {
    path: '/security.txt',
    blurb: 'Security practices and posture',
  },
  migration: {
    path: '/migration.txt',
    blurb: 'How to leave — export everything, portability',
  },
  llms: {
    path: '/llms.txt',
    blurb: 'Platform overview and links to the full reference',
  },
};

// Aliases so the discovery-hint wording and natural agent guesses all land.
const ALIASES: Record<string, string> = {
  anon: 'start',
  anonymous: 'start',
  temporary: 'start',
  quickstart: 'start',
  help: 'docs',
  all: 'llms',
  schema: 'declared-data',
};

/** Generated from PLATFORM_HELP_TOPICS and served without credentials. Each
 * page carries its actual canonical body; do not reconstruct topics from
 * references in the long-form corpus. */
const PUBLIC_MANIFEST_PATH = '/docs-manifest.json';
const DOCS_SEARCH_PATH = '/docs-search.json';

function docsVersion(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-f0-9]{16}$/.test(value) ? value : undefined;
}

async function warnIfLocalDocsOlder(platformVersion?: string): Promise<void> {
  try {
    const local = localDocsVersion();
    if (!local) return;
    if (!platformVersion) {
      const response = await fetch(DOCS_BASE + PUBLIC_MANIFEST_PATH, { method: 'HEAD' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      platformVersion = docsVersion(response.headers.get('etag')?.replace(/^(?:W\/)?"|"$/g, ''));
    }
    if (!platformVersion) throw new Error('the platform did not return a docs version');
    if (local !== platformVersion) {
      console.error(`The Markdown copy in .somewhere/docs/ is from an older version (${local}). Current platform docs: ${platformVersion}. Refresh with ${cliInvocation()} docs pull.`);
    }
  } catch (cause) {
    console.error(`Could not check the local Markdown version (${cause instanceof Error ? cause.message : String(cause)}). Refresh with ${cliInvocation()} docs pull.`);
  }
}

export interface PublicDocsSection {
  id: string;
  alias_of?: string;
  heading: string;
  start: number;
  end: number;
}

export interface PublicDocsPage {
  id: string;
  title: string;
  section: string | null;
  body: string;
  /** Compact default view, when the platform publishes one. */
  summary?: string;
  summary_complete?: boolean;
  /** Offsets into `body`; each section includes its nested subsections. */
  sections?: PublicDocsSection[];
}

export type DocsView = { kind: 'default' } | { kind: 'full' } | { kind: 'section'; id: string };
type DocsExampleView = { kind: 'example'; slug?: string };

interface RenderedDocs {
  content: string;
  view?: string;
  complete?: boolean;
  failure?: DocsFailure;
}

interface DocsFailure {
  error: 'DOCS_SECTION_INDEX_UNAVAILABLE' | 'DOCS_SECTION_NOT_FOUND' | 'DOCS_TOPIC_NOT_FOUND';
  message: string;
  hint: string;
  matches?: string[];
}

const DOCS_SECTION_MAX_CHARS = 12000;

/** Edit distance with a lexical tie-break keeps recovery suggestions stable. */
function closestMatches(wanted: string, candidates: string[]): string[] {
  const query = wanted.trim().toLowerCase();
  const distance = (candidate: string): number => {
    let row = Array.from({ length: query.length + 1 }, (_, index) => index);
    for (const char of candidate.toLowerCase()) {
      const next = [row[0] + 1];
      for (let index = 1; index <= query.length; index++) {
        next[index] = Math.min(next[index - 1] + 1, row[index] + 1,
          row[index - 1] + (char === query[index - 1] ? 0 : 1));
      }
      row = next;
    }
    return row[query.length];
  };
  return [...new Set(candidates)].map((id) => ({ id, score: distance(id) }))
    .sort((a, b) => a.score - b.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, 3).map(({ id }) => id);
}

function commandArg(value: string): string {
  return /^[a-zA-Z0-9._-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

function reportDocsFailure(failure: DocsFailure, json: boolean, topic: string): void {
  if (json) {
    printJsonError(failure.error, failure.message, {
      topic, hint: failure.hint, ...(failure.matches ? { matches: failure.matches } : {}),
    });
  } else {
    error(failure.message);
    console.error(failure.hint);
  }
  process.exitCode = 1;
}

function parseSections(value: unknown, bodyLength: number): PublicDocsSection[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const sections = value.filter((entry): entry is PublicDocsSection => {
    if (!entry || typeof entry !== 'object') return false;
    const candidate = entry as Record<string, unknown>;
    return typeof candidate.id === 'string' && candidate.id.trim().length > 0
      && typeof candidate.heading === 'string' && candidate.heading.trim().length > 0
      && Number.isInteger(candidate.start) && Number.isInteger(candidate.end)
      && (candidate.start as number) >= 0 && (candidate.start as number) < (candidate.end as number)
      && (candidate.end as number) <= bodyLength;
  });
  return sections.map(({ id, heading, start, end, alias_of }) => ({ id, heading, start, end, ...(typeof alias_of === 'string' ? { alias_of } : {}) }));
}

/** Render indexed public views without expanding a failed section request. */
export function renderPublicDocsView(page: PublicDocsPage, view: DocsView): RenderedDocs {
  if (view.kind === 'full') return { content: renderPublicPage(page), view: 'full', complete: true };
  if (view.kind === 'default') {
    return page.summary
      ? { content: page.summary_complete === true ? withNewline(page.summary) : topicSummary(page.summary, page.id, page.body.length), view: 'summary', complete: page.summary_complete === true }
      : { content: renderPublicPage(page), view: 'full', complete: true };
  }
  const sections = parseSections(page.sections, page.body.length);
  const fail = (failure: DocsFailure): RenderedDocs => ({
    content: '', view: 'section', complete: false, failure,
  });
  if (!sections?.length) {
    return fail({
      error: 'DOCS_SECTION_INDEX_UNAVAILABLE',
      message: `No usable section index for "${page.id}".`,
      hint: `Run: ${cliInvocation()} docs ${commandArg(page.id)} --full`,
    });
  }
  const wanted = view.id.trim().toLowerCase();
  const canonical = sections.filter((section) => !section.alias_of);
  const exact = canonical.find((section) => section.id.toLowerCase() === wanted)
    ?? sections.find((section) => section.id.toLowerCase() === wanted);
  const normalized = normalizeSectionHeading(view.id);
  const headings = normalized ? canonical.filter((section) => normalizeSectionHeading(section.heading) === normalized) : [];
  const match = exact ?? (headings.length === 1 ? headings[0] : undefined);
  if (!match) {
    const matches = canonical.map(({ id }) => id);
    return fail({
      error: 'DOCS_SECTION_NOT_FOUND',
      message: `No section "${view.id}" in ${page.id}. Valid sections: ${matches.join(', ')}. Use an exact ID; normalized headings must identify one section.`,
      matches,
      hint: `Run: ${cliInvocation()} docs ${commandArg(page.id)} --section <id>. Search this topic: ${cliInvocation()} docs ${commandArg(page.id)} ${commandArg(view.id)}`,
    });
  }
  const text = page.body.slice(match.start, match.end);
  const children = sections.filter((section) => section.start > match.start && section.end <= match.end)
    .sort((a, b) => a.start - b.start);
  if (text.trimEnd().length > DOCS_SECTION_MAX_CHARS && children.length > 0) {
    const kilo = (chars: number): string => chars < 1000 ? `${chars}` : `${(chars / 1000).toFixed(1)}k`;
    const lead = page.body.slice(match.start, children[0].start).trimEnd();
    const index = children.map((section) => `- ${section.id} · ${kilo(section.end - section.start)}`).join('\n');
    return {
      content: `${lead}\n\nThis section is ${kilo(text.trimEnd().length)} chars; its subsections (id · size):\n`
        + `${index}\n\nOne subsection: ${cliInvocation()} docs ${commandArg(page.id)} --section <id>\n`,
      view: 'section', complete: false,
    };
  }
  return { content: withNewline(text), view: 'section', complete: false };
}

/** The platform prefixes docs tool responses with
 *  `[docs] topic=<t> view=<v> complete=<bool> ...`; older platforms do not. */
export function parseDocsStatusLine(content: string): { view?: string; complete?: boolean } {
  const first = /^\[docs\][^\n]*/.exec(content)?.[0];
  if (!first) return {};
  const view = /\bview=([a-z]+)/.exec(first)?.[1];
  const complete = /\bcomplete=(true|false)\b/.exec(first)?.[1];
  return {
    ...(view ? { view } : {}),
    ...(complete ? { complete: complete === 'true' } : {}),
  };
}

function normalizeSectionHeading(value: string): string {
  return value.trim().replace(/^#+\s*/, '')
    .replace(/`([^`]*)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').slice(0, 80);
}

function withNewline(value: string): string {
  return value.endsWith('\n') ? value : `${value}\n`;
}

export function parsePublicDocsManifest(value: unknown): PublicDocsPage[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { pages?: unknown }).pages)) {
    throw new Error('Public docs manifest is missing its pages array.');
  }
  return (value as { pages: unknown[] }).pages.map((page, index) => {
    if (!page || typeof page !== 'object') {
      throw new Error(`Public docs manifest page ${index} is not an object.`);
    }
    const candidate = page as Record<string, unknown>;
    if (typeof candidate.id !== 'string' || !candidate.id
        || typeof candidate.title !== 'string' || !candidate.title
        || (candidate.section !== null && (typeof candidate.section !== 'string' || !candidate.section))
        || typeof candidate.body !== 'string' || !candidate.body) {
      throw new Error(`Public docs manifest page ${index} is missing id, title, section, or body.`);
    }
    const sections = parseSections(candidate.sections, candidate.body.length);
    return {
      id: candidate.id,
      title: candidate.title,
      section: candidate.section,
      body: candidate.body,
      ...(typeof candidate.summary === 'string' && candidate.summary ? { summary: candidate.summary } : {}),
      ...(typeof candidate.summary_complete === 'boolean' ? { summary_complete: candidate.summary_complete } : {}),
      ...(sections ? { sections } : {}),
    };
  });
}

/** A docs read must never exit through `getToken()`: the corpus is public. */
export { hasUsableCredential };

export interface PublicDocsGroup {
  id: string;
  title: string;
  pages: string[];
}

/** The manifest's reading-order groups. Older manifests have none; the index
 *  then groups by each page's own `section`. */
export function parsePublicDocsGroups(value: unknown): PublicDocsGroup[] {
  const groups = value && typeof value === 'object' ? (value as { sections?: unknown }).sections : undefined;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group): PublicDocsGroup[] => {
    if (!group || typeof group !== 'object') return [];
    const { id, title, pages } = group as Record<string, unknown>;
    if (typeof id !== 'string' || typeof title !== 'string' || !Array.isArray(pages)) return [];
    return [{ id, title, pages: pages.filter((page): page is string => typeof page === 'string') }];
  });
}

/** The manifest's topic aliases (`{ alias: canonicalId }`), the same names the
 *  signed-in docs tool resolves. Absent on older manifests. */
export function parsePublicDocsAliases(value: unknown): Record<string, string> {
  const aliases = value && typeof value === 'object' ? (value as Record<string, unknown>).aliases : undefined;
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)) return {};
  // No prototype: a requested topic such as `constructor` or `__proto__` must
  // never resolve to an inherited member.
  const out: Record<string, string> = Object.create(null);
  for (const [alias, target] of Object.entries(aliases as Record<string, unknown>)) {
    if (typeof target === 'string' && target) out[alias.toLowerCase()] = target;
  }
  return out;
}

/** The page a requested topic names: its own id, else a manifest alias matched
 *  the way the docs tool matches (lowercase, then non-alphanumeric runs as `-`). */
export function findPublicDocsPage(
  pages: PublicDocsPage[],
  aliases: Record<string, string>,
  requested: string,
): PublicDocsPage | undefined {
  const byId = (id: string) => pages.find((page) => page.id.toLowerCase() === id.toLowerCase());
  const lower = requested.trim().toLowerCase();
  const normalized = lower.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const own = (key: string): string | undefined =>
    Object.prototype.hasOwnProperty.call(aliases, key) && typeof aliases[key] === 'string' ? aliases[key] : undefined;
  const target = own(lower) ?? own(normalized);
  return byId(requested) ?? (target ? byId(target) : undefined);
}

function docsConnectionError(cause: unknown): Error {
  const inner = (cause as { cause?: { code?: string; message?: string } })?.cause;
  const reason = inner?.code ?? inner?.message ?? (cause instanceof Error ? cause.message : String(cause));
  return new Error(`Could not reach ${DOCS_BASE} (${reason}) — check your connection. The docs are public and need no login.`, { cause });
}

async function fetchPublicManifestWithGroups(): Promise<{ pages: PublicDocsPage[]; groups: PublicDocsGroup[]; aliases: Record<string, string>; version?: string }> {
  let res: Awaited<ReturnType<typeof fetch>>;
  try {
    res = await fetch(DOCS_BASE + PUBLIC_MANIFEST_PATH, {
      headers: { 'User-Agent': 'somewhere-cli' },
    });
  } catch (cause) {
    throw docsConnectionError(cause);
  }
  if (!res.ok) {
    throw new Error(`Could not fetch ${DOCS_BASE}${PUBLIC_MANIFEST_PATH} (HTTP ${res.status}).`);
  }
  try {
    const body = await res.json() as unknown;
    const version = body && typeof body === 'object' && 'sourceHash' in body ? docsVersion(body.sourceHash) : undefined;
    return { pages: parsePublicDocsManifest(body), groups: parsePublicDocsGroups(body), aliases: parsePublicDocsAliases(body), version };
  } catch (cause) {
    throw new Error(`Could not read ${DOCS_BASE}${PUBLIC_MANIFEST_PATH}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

/** The topic index: every public topic with its one-line title, in the
 *  manifest's reading order, plus how to open a topic, a section, or search.
 *  This is what bare `somewhere docs` prints — the full manual is ~18k lines
 *  and only appears behind an explicit `--full`. */
export function renderDocsIndex(pages: PublicDocsPage[], groups: PublicDocsGroup[]): string {
  const byId = new Map(pages.map((page) => [page.id, page]));
  const listed = new Set<string>();
  const blocks: Array<{ title: string; pages: PublicDocsPage[] }> = [];
  for (const group of groups) {
    const members = group.pages.map((id) => byId.get(id)).filter((page): page is PublicDocsPage => Boolean(page));
    members.forEach((page) => listed.add(page.id));
    if (members.length) blocks.push({ title: group.title, pages: members });
  }
  const rest = pages.filter((page) => !listed.has(page.id));
  if (rest.length) blocks.push({ title: groups.length ? 'Other topics' : 'Topics', pages: rest });
  const width = Math.max(0, ...pages.map(({ id }) => id.length));
  const lines = ['Platform docs — no login needed.',
    `Run ${cliInvocation()} init --name my-app, then read generated AGENTS.md: call shapes and access patterns for a typical app; docs are for exceptions.`,
    '',
    `Access rules by what the app needs: ${cliInvocation()} docs architecture-patterns --section access-rules-by-what-the-app-needs`,
    '', 'Public topics:'];
  for (const block of blocks) {
    lines.push('', `${block.title}`);
    for (const page of block.pages) lines.push(`  ${page.id.padEnd(width)}  ${page.title}`);
  }
  lines.push('', 'Quick links:');
  for (const [name, entry] of Object.entries(TOPICS)) lines.push(`  ${name.padEnd(10)} ${entry.blurb}`);
  lines.push(
    '',
    `Open a topic:     ${cliInvocation()} docs <topic>                `,
    `Open a section:   ${cliInvocation()} docs <topic> --section <id>`,
    `Whole topic:      ${cliInvocation()} docs <topic> --full`,
    `Search all docs:  ${cliInvocation()} docs --search "<words>" [--include-api]`,
    `Examples:         ${cliInvocation()} docs example [slug]`,
    `Download Markdown: ${cliInvocation()} docs pull`,
    `Full manual:      ${cliInvocation()} docs --full                  (very large)`,
  );
  return lines.join('\n') + '\n';
}

interface DocsSearchMatch {
  example?: string;
  topic: string;
  title: string;
  section: string | null;
  heading: string | null;
  content: string;
  complete: boolean;
}

async function fetchDocsSearch(query: string, topic?: string, includeApi?: boolean) {
  const params = new URLSearchParams({ q: query });
  if (topic) params.set('topic', topic);
  if (includeApi) params.set('include_api', 'true');
  const res = await fetch(`${DOCS_BASE}${DOCS_SEARCH_PATH}?${params}`, {
    headers: { 'User-Agent': 'somewhere-cli' },
  });
  if (!res.ok) {
    if (topic && res.status === 404) throw new Error(`Unknown docs topic "${topic}". Run ${cliInvocation()} docs --list for the topic index.`);
    throw new Error(`Could not search docs at ${DOCS_BASE} (HTTP ${res.status}).`);
  }
  const { results, total, version } = await res.json() as { results: DocsSearchMatch[]; total: number; version?: string };
  return {
    results: results.map(({ content, ...match }) => ({
      ...match,
      snippet: content,
      open: match.example
        ? `${cliInvocation()} docs example ${commandArg(match.example)}`
        : match.section
        ? `${cliInvocation()} docs ${commandArg(match.topic)} --section ${commandArg(match.section)}`
        : `${cliInvocation()} docs ${commandArg(match.topic)} --full`,
    })),
    total,
    version: docsVersion(version),
  };
}

/** Published docs describe the latest CLI. When the app records an older one, or
 *  outside an app this CLI is a minor release or more behind, say so before the
 *  agent concludes the docs are wrong. Reads the cached latest version only, so
 *  docs never wait on the network; honors CI and the notifications opt-out;
 *  never fails the read. */
function warnIfDocsNewerThanCli(): void {
  if (versionNoticesOff()) return;
  try {
    const latest = cachedLatestVersion();
    if (readProjectPin(process.cwd())) {
      const line = appCliNotice(process.cwd(), CLI_VERSION, latest);
      if (line) console.error(line);
      return;
    }
    if (latest && isMinorBehind(CLI_VERSION, latest)) {
      console.error(
        `! These docs describe somewhere CLI ${latest}; this CLI is ${CLI_VERSION}, so some commands or flags `
        + `shown here may not exist in it yet. Update with: ${cliInvocation()} update (or ${NPM_UPDATE_COMMAND})`,
      );
    }
  } catch {
    // the version check is advisory
  }
}

function renderPublicPage(page: PublicDocsPage): string {
  return `# ${page.title}\n\n${page.body.trimEnd()}\n`;
}

export async function writeResponseBodyToStdout(res: Pick<Response, 'body'>): Promise<void> {
  if (!res.body) return;

  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && !process.stdout.write(value)) {
        await once(process.stdout, 'drain');
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function topicSummary(content: string, topic: string, full: number): string {
  if (hasViewNotice(content)) return withNewline(content);
  const command = `${cliInvocation()} docs ${commandArg(topic)}`;
  return `${content.trimEnd()}\n\nFull topic (${full} characters): ${command} --full\n`;
}

/** The published topic renderer also supplies the CLI text used by the MCP tool.
 * Older platforms serve plain Markdown at this path, so keep the manifest fallback. */
async function fetchPublishedDocsView(topic: string, view: DocsView | DocsExampleView): Promise<{
  topic: string; content: string; view: string; complete: boolean; version?: string;
} | null> {
  if (!/^[a-z0-9_.-]+$/i.test(topic)) return null;
  const params = new URLSearchParams({ view: view.kind === 'default' ? 'summary' : view.kind });
  if (view.kind === 'section') params.set('section', view.id);
  if (view.kind === 'example' && view.slug) params.set('slug', view.slug);
  // Topic addresses answer in plain text for readers; the CLI asks for the JSON envelope.
  params.set('format', 'json');
  const response = await fetch(`${DOCS_BASE}/docs/${encodeURIComponent(topic.toLowerCase())}.txt?${params}`);
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) return null;
  const value: unknown = await response.json();
  if (!value || typeof value !== 'object') return null;
  const result = value as Record<string, unknown>;
  if (typeof result.topic !== 'string' || typeof result.text !== 'string'
    || typeof result.view !== 'string' || typeof result.complete !== 'boolean'
    || /(?:^|\n)No section "/.test(result.text)) return null;
  return { topic: result.topic, content: result.text, view: result.view, complete: result.complete, version: docsVersion(result.version) };
}

function hasViewNotice(content: string): boolean {
  return /^Showing (?:the whole topic \(|[^\n]+ of this topic \()/m.test(content);
}

function displayDocs(content: string): string {
  return withNewline(hasViewNotice(content) ? content.replace(/^\[docs\][^\n]*\n/, '') : content);
}

interface TopicRead { envelope: Record<string, unknown>; content: string; version?: string }
interface TopicMiss { failure: DocsFailure; topic: string; section: string; version?: string }

/** One view of a manual topic: the signed-in read, then the published view, then the manifest. Undefined: no such topic. */
async function readTopicView(
  topic: string, requestedTopic: string, view: DocsView,
  manifest: () => ReturnType<typeof fetchPublicManifestWithGroups>, failures: { value?: string },
): Promise<TopicRead | TopicMiss | undefined> {
  if (hasUsableCredential()) {
    try {
      let content = await callPlatformHelpTool('docs', {
        topic,
        ...(view.kind === 'full' ? { detail: 'full' } : {}),
        ...(view.kind === 'section' ? { section: view.id } : {}),
      });
      const status = parseDocsStatusLine(content);
      const first = content.split('\n', 1)[0];
      const full = /\bfull=(\d+)/.exec(first)?.[1];
      if (/^Topic "[^\n]*" not found\./.test(content)
          || (view.kind === 'full' && status.complete === false)
          || (status.view === 'summary' && status.complete === false && !full)
          || (view.kind === 'section' && (status.view !== 'section' || /(?:^|\n)No section "/.test(content)))) {
        throw new Error('Authenticated docs did not return the requested view; trying the public index.');
      }
      if (status.view === 'summary' && status.complete === false) {
        content = topicSummary(content, topic, Number(full));
      }
      return { envelope: { topic: requestedTopic, ...status }, content };
    } catch (e) {
      failures.value = e instanceof Error ? e.message : String(e);
    }
  }
  const publicEnvelope = { url: DOCS_BASE + PUBLIC_MANIFEST_PATH, source: 'public' };
  const published = await fetchPublishedDocsView(topic, view).catch(() => null);
  if (published) {
    const { content, version, ...rest } = published;
    return { envelope: { ...publicEnvelope, ...rest }, content, version };
  }
  const { pages, aliases, version } = await manifest();
  const page = findPublicDocsPage(pages, aliases, topic);
  if (!page) return undefined;
  const { failure, content, view: shown, complete } = renderPublicDocsView(page, view);
  return failure
    ? { failure, topic: page.id, section: view.kind === 'section' ? view.id : '', version }
    : { envelope: { ...publicEnvelope, topic: page.id, view: shown, complete }, content, version };
}

/** Several sections of one topic in the order asked, under one topic title. Each status line counts one section, so none is kept. */
function joinSections(reads: readonly TopicRead[]): string {
  let title: string | undefined;
  return reads.map(({ content }) => {
    const text = content.replace(/^\[docs\][^\n]*\n+/, '');
    const heading = /^# [^\n]*\n+/.exec(text)?.[0];
    if (heading !== undefined && heading === title) return withNewline(text.slice(heading.length).trimEnd());
    title ??= heading;
    return withNewline(text.trimEnd());
  }).join('\n');
}

export function registerDocs(program: Command) {
  program
    .command('docs [topic] [terms...]')
    .description(
      'Read platform docs. No login needed — every topic is public. With no topic, opens the platform overview. '
        + `Search with \`${cliInvocation()} docs --search "<words>"\`. Quick topics: `
        + Object.keys(TOPICS).join(', ')
        + `. Example manual topic: \`${cliInvocation()} docs sw.db\`.`,
    )
    .option('--list', 'List available topics')
    .option('--full', 'Print the complete topic; with no topic, print the full manual')
    .option('--search <words>', 'Find matching builder docs, optionally within the given topic')
    .option('--include-api', 'Include the HTTP API catalog and developer tool reference in search')
    .option('--section <id>', 'Print one section of a topic (ids are listed in the summary); repeat it for several', (id: string, ids: string[] = []) => [...ids, id])
    .option('--json', 'Print the selected document in a JSON envelope')
    .addHelpText('after', '\nExamples:\n'
      + `  ${cliInvocation()} docs                         # platform overview\n`
      + `  ${cliInvocation()} docs --search "magic link"   # matching builder docs\n`
      + `  ${cliInvocation()} docs pull                    # download Markdown into .somewhere/docs/\n`
      + `  ${cliInvocation()} docs sw.auth                 # topic summary when the whole topic is long\n`
      + `  ${cliInvocation()} docs sw.auth --full          # complete topic for a terminal, pipe or file\n`
      + `  ${cliInvocation()} docs sw.auth setRoles        # search within this topic\n`
      + `  ${cliInvocation()} docs sw.auth --section <id>  # one section; repeat --section for several\n`
      + `  ${cliInvocation()} docs example team-board      # one complete example\n`
      + `  ${cliInvocation()} docs example                 # list available examples\n`
      + `  ${cliInvocation()} docs --full                  # the whole manual (very large)\n`
      + `\n\`${cliInvocation()} docs search\` with no term opens the search primitive topic.\n`)
    .action(async (
      topic: string | undefined,
      terms: string[],
      opts: { list?: boolean; full?: boolean; section?: string[]; search?: string; includeApi?: boolean; json?: boolean },
    ) => {
      if (opts.full && opts.section !== undefined) {
        error('Pass --full or --section <id>, not both.');
        process.exitCode = 1;
        return;
      }
      warnIfDocsNewerThanCli();
      if (topic === 'example' && opts.search === undefined) {
        if (terms.length > 1 || opts.list || opts.section !== undefined || opts.includeApi || opts.full) {
          error(`Use docs ${topic} [slug] with optional --json.`);
          process.exitCode = 1;
          return;
        }
        try {
          const result = await fetchPublishedDocsView(topic, { kind: topic, slug: terms[0] });
          if (!result || result.view !== topic) {
            throw new Error(`Could not read docs ${topic} at ${DOCS_BASE}.`);
          }
          await warnIfLocalDocsOlder(result.version);
          const content = withNewline(result.content);
          if (opts.json) printJson({ topic: result.topic, view: result.view, complete: result.complete, content });
          else process.stdout.write(content);
          if (!result.complete) process.exitCode = 1;
        } catch (cause) {
          error(cause instanceof Error ? cause.message : String(cause), cause);
          process.exitCode = 1;
        }
        return;
      }
      if (topic === 'pull') {
        if (terms.length || opts.list || opts.full || opts.section !== undefined || opts.search !== undefined || opts.includeApi) {
          error('docs pull accepts only --json.');
          process.exitCode = 1;
          return;
        }
        try {
          const { pages, version } = await fetchPublicManifestWithGroups();
          if (!version || !pages.length) throw new Error('The platform did not return a versioned docs collection.');
          const files = new Map<string, string>();
          const names = new Set(['readme']);
          for (const page of pages) {
            const name = page.id.toLowerCase();
            if (!/^[a-z0-9][a-z0-9.-]*$/.test(name) || names.has(name)) {
              throw new Error(`Invalid docs topic ID ${JSON.stringify(page.id)}.`);
            }
            names.add(name);
            files.set(page.id + '.md', renderPublicPage(page));
          }
          const path = saveLocalDocs(version, files);
          if (opts.json) printJson({ path, version, count: files.size });
          else console.log(path);
        } catch (e) {
          error(e instanceof Error ? e.message : String(e), e);
          process.exitCode = 1;
        }
        return;
      }
      // A method name is a section lookup. Keep explicit topic views and search flags intact.
      const method = topic && /^sw(?:\.[a-z0-9_]+){2,}$/i.test(topic) && !opts.full && !opts.list
        && opts.section === undefined && opts.search === undefined && !terms.length ? topic : undefined;
      const searching = opts.search !== undefined || terms.length > 0 || method !== undefined;
      const within = !method && topic && topic !== 'search' ? (ALIASES[topic] ?? topic) : undefined;
      if (opts.includeApi && !searching) {
        error('--include-api requires a docs search.');
        process.exitCode = 1;
        return;
      }
      if (searching) {
        if (opts.full || opts.section !== undefined || opts.list) {
          error('Use docs [topic] --search "<words>" with optional --include-api and --json.');
          process.exitCode = 1;
          return;
        }
        const query = (opts.search ?? method ?? terms.join(' ')).trim();
        if (!/[a-z0-9]/i.test(query) || query.length > 200) {
          error('Enter search words of up to 200 characters.');
          process.exitCode = 1;
          return;
        }
        try {
          const { results, total, version } = await fetchDocsSearch(query, within, opts.includeApi);
          await warnIfLocalDocsOlder(version);
          if (opts.json) {
            printJson({ query, ...(within ? { topic: within } : {}), count: results.length, total, results });
            return;
          }
          if (!results.length) {
            console.log(`No docs sections${within ? ` in ${within}` : ''} match ${JSON.stringify(query)}.`);
            return;
          }
          for (const result of results) {
            console.log(`${result.topic}${result.section ? ` › ${result.section}` : ''}  ${dim(result.heading ?? result.title)}`);
            console.log(dim(result.example ? `Full example: ${result.open}` : result.open));
          }
          if (results[0].snippet) console.log(`\n${results[0].snippet}`);
          if (results.length < total) {
            console.log(dim(`Showing ${results.length} of ${total} matches. Add a word to narrow the search.`));
          }
        } catch (e) {
          error(e instanceof Error ? e.message : String(e), e);
          process.exitCode = 1;
        }
        return;
      }
      const sectionIds = [...new Set(opts.section ?? [])];
      const view: DocsView = sectionIds.length
        ? { kind: 'section', id: sectionIds[0] }
        : opts.full ? { kind: 'full' } : { kind: 'default' };
      if (opts.list) {
        try {
          const { pages, groups, version } = await fetchPublicManifestWithGroups();
          await warnIfLocalDocsOlder(version);
          const quickLinks = Object.entries(TOPICS).map(([name, entry]) => ({
            name,
            path: entry.path,
            description: entry.blurb,
          }));
          if (opts.json) {
            printJson({
              topics: pages.map(({ id, title, section }) => ({
                name: id,
                title,
                section,
                source: PUBLIC_MANIFEST_PATH,
              })),
              quick_links: quickLinks,
            });
            return;
          }
          process.stdout.write(renderDocsIndex(pages, groups));
          console.log(`\n${dim(`No account yet? Start with: ${cliInvocation()} docs start`)}`);
        } catch (e) {
          error(e instanceof Error ? e.message : String(e), e);
          process.exitCode = 1;
        }
        return;
      }
      const requestedTopic = topic ?? 'docs';
      // Own keys only: `constructor`, `__proto__` or `toString` must not resolve
      // to an Object.prototype member and report a false network error.
      const ownKey = (map: object, name: string) => Object.prototype.hasOwnProperty.call(map, name);
      const lowerTopic = requestedTopic.toLowerCase();
      const key = ownKey(TOPICS, requestedTopic)
        ? requestedTopic
        : ownKey(ALIASES, lowerTopic) ? ALIASES[lowerTopic as keyof typeof ALIASES] : undefined;
      const resolvedTopic = key ?? requestedTopic;
      const entry = key === 'docs' && view.kind === 'full'
        ? { path: '/manual.txt' }
        : key ? TOPICS[key] : undefined;
      if (entry && view.kind === 'section') {
        reportDocsFailure({
          error: 'DOCS_SECTION_INDEX_UNAVAILABLE',
          message: `"${requestedTopic}" is a whole-file quick link without sections.`,
          hint: `Run: ${cliInvocation()} docs ${commandArg(key ?? requestedTopic)} --full`,
        }, opts.json === true, requestedTopic);
        return;
      }
      if (!entry) {
        // Manual topics. The platform tool gives the signed-in
        // read; the generated public manifest carries each canonical page body
        // for anonymous reads. Never reconstruct a topic from cross-references
        // in another document.
        const failures: { value?: string } = {};
        try {
          // Read once, however many sections fall back to it.
          let manifestRead: ReturnType<typeof fetchPublicManifestWithGroups> | undefined;
          const manifest = () => manifestRead ??= fetchPublicManifestWithGroups();
          const views = sectionIds.length > 1 ? sectionIds.map((id): DocsView => ({ kind: 'section', id })) : [view];
          const reads = await Promise.all(views.map((each) => readTopicView(resolvedTopic, requestedTopic, each, manifest, failures)));
          const found = reads.filter((read): read is TopicRead => read !== undefined && !('failure' in read));
          const missing = reads.filter((read): read is TopicMiss => read !== undefined && 'failure' in read);
          await warnIfLocalDocsOlder(reads.includes(undefined) ? (await manifest()).version : reads.find((read) => read?.version)?.version);
          if (missing.length) {
            const { failure, topic } = missing[0];
            const named = missing.map(({ section }) => `"${section}"`).join(', ');
            reportDocsFailure(missing.length === 1 ? failure : {
              ...failure, message: failure.message.replace(`No section "${missing[0].section}" in`, () => `No sections ${named} in`),
            }, opts.json === true, topic);
            // The report comes first, so cut output cannot hide it. JSON stays one document.
            if (!opts.json && found.length) process.stdout.write(joinSections(found));
            return;
          }
          if (found.length) {
            if (opts.json) printJson({ ...found[0].envelope, content: found.length > 1 ? joinSections(found) : found[0].content });
            else process.stdout.write(found.length > 1 ? joinSections(found) : displayDocs(found[0].content));
            return;
          }
          const { pages } = await manifest();
          const matches = closestMatches(requestedTopic, pages.map(({ id }) => id));
          const question = /\s|\?/.test(requestedTopic);
          const advisorQuestion = requestedTopic.replace(/[\\"$`]/g, '\\$&');
          reportDocsFailure({
            error: 'DOCS_TOPIC_NOT_FOUND',
            message: `No documentation topic named "${requestedTopic}".`
              + (matches.length ? ` Closest topics: ${matches.join(', ')}.` : ''),
            matches,
            hint: question
              ? `For a construction question, run: ${cliInvocation()} advisor "${advisorQuestion}"`
              : matches.length ? `Run: ${cliInvocation()} docs ${commandArg(matches[0])}` : `Run: ${cliInvocation()} docs --list`,
          }, opts.json === true, requestedTopic);
        } catch (e) {
          const publicFailure = e instanceof Error ? e.message : String(e);
          error(
            failures.value
              ? `${publicFailure} Authenticated docs also failed: ${failures.value}`
              : publicFailure,
            e,
          );
          process.exitCode = 1;
        }
        return;
      }
      try {
        const res = await fetch(DOCS_BASE + entry.path);
        if (!res.ok) {
          error(`Could not fetch ${DOCS_BASE}${entry.path} (HTTP ${res.status}). Try again shortly, or open it in a browser.`);
          process.exit(1);
        }
        await warnIfLocalDocsOlder();
        if (opts.json) {
          printJson({
            topic: key,
            url: DOCS_BASE + entry.path,
            content: await res.text(),
          });
          return;
        }
        await writeResponseBodyToStdout(res);
      } catch (e) {
        error(docsConnectionError(e).message, e);
        process.exit(1);
      }
    });
}
