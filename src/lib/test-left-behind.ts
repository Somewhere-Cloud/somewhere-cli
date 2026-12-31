import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { scrub } from './test-diagnostics.js';
import type { Leftover, ReportCheck } from './test-report.js';

// What a test run made and did not see removed. It is always said, with its reason, and never decides whether the run
// passed: only the tests do. A kit running under `somewhere test` hands it to the runner through the report file
// (SW_TEST_REPORT), and the runner repeats it in its summary and in --json.

export function goesWithPreview(left: Leftover[]): string {
  if (!left.length || !left.every((item) => item.goesWithPreview)) return '';
  if (left.some((item) => item.unconfirmed)) return ' Anything left goes with the preview.';
  return left.length === 1 ? ' It goes with the preview.' : ' They go with the preview.';
}

/** The summary's lines: what is known to remain, then what could not be confirmed. `script`: named when the summary
 *  covers several. */
export function leftBehindLines(left: Leftover[], script?: string | null): string[] {
  return [['LEFT BEHIND', left.filter((item) => !item.unconfirmed)] as const, ['CLEAN-UP UNCONFIRMED', left.filter((item) => item.unconfirmed)] as const]
    .filter(([, items]) => items.length)
    .map(([title, items]) => `${title}${script ? ` (${script})` : ''}: `
      + `${items.map((item) => item.what.replace(/\s+/g, ' ').trim().replace(/\.$/, '')).join('; ')}.${goesWithPreview(items)}`);
}

/** Where one script's time went, in ms, as the testing kit measured it. `rowDeletes` is part of `cleanUp`. */
export interface StepTimes { users?: number; browser?: number; email?: number; cleanUp?: number; rowDeletes?: number; rowDeleteCalls?: number }

/** One line per call. `from` names the app or test: its newest line replaces its earlier ones, so a clean-up that
 *  succeeds when it is called again leaves nothing behind. Appending keeps parallel Playwright workers apart. */
interface Line { from: string; leftBehind: Leftover[]; checks?: ReportCheck[]; resultFile?: string; /** What was tested: a preview, or the live app. */ preview?: boolean; /** The line naming it was printed. */ told?: 'preview' | 'live';
  times?: StepTimes; /** The app's live test user limit refused this script's users. */ noRoom?: true }

/** Returns false when no runner is listening. */
export function handOver(line: Line): boolean {
  const path = process.env.SW_TEST_REPORT;
  if (!path) return false;
  appendFileSync(path, JSON.stringify({ ...line, leftBehind: line.leftBehind.map((item) => ({ ...item, what: scrub(item.what) })) }) + '\n');
  return true;
}

export function readHandOver(path: string): { checks?: ReportCheck[]; resultFile?: string; preview?: boolean; told: string[]; leftBehind: Leftover[]; times?: StepTimes; noRoom: boolean } {
  const lines = !existsSync(path) ? [] : readFileSync(path, 'utf8').split('\n').filter(Boolean).map((text, i): Partial<Line> => {
    try { return JSON.parse(text) as Partial<Line>; }
    catch { return { from: `unreadable ${i}`, leftBehind: [{ what: 'a clean-up whose report could not be read', unconfirmed: true, goesWithPreview: false }] }; }
  });
  const report = lines.filter((line) => line.checks).at(-1);
  const left = new Map(lines.map((line) => [line.from, line.leftBehind ?? []]));
  const tested = lines.flatMap((line) => line.preview ?? []);
  // done() called again hands over its whole time so far; two apps in one script add up.
  const perApp = [...new Map(lines.flatMap((line) => (line.times ? [[line.from, line.times] as const] : []))).values()];
  const times: StepTimes = {};
  for (const app of perApp) for (const [step, ms] of Object.entries(app) as [keyof StepTimes, number][]) times[step] = (times[step] ?? 0) + ms;
  return { checks: report?.checks, resultFile: report?.resultFile, ...(tested.length ? { preview: tested.every(Boolean) } : {}), told: lines.flatMap((line) => line.told ?? []), leftBehind: [...left.values()].flat(),
    ...(perApp.length ? { times } : {}), noRoom: lines.some((line) => line.noRoom) };
}
