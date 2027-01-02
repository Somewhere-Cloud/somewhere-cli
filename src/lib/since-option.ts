import { error } from './output.js';

/** --since as an ISO time: a duration back from now (15m, 1h, 7d) or a timestamp. Anything else is refused. */
export function parseSinceOption(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const duration = /^(\d+)(m|h|d)$/.exec(trimmed);
  if (duration) {
    const amount = Number(duration[1]);
    const unit = duration[2];
    const unitMs =
      unit === 'm' ? 60_000 :
        unit === 'h' ? 3_600_000 :
          86_400_000;
    return new Date(Date.now() - amount * unitMs).toISOString();
  }

  const parsed = new Date(trimmed).getTime();
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();

  error('--since must be a duration like 15m, 1h, or 24h, or an ISO timestamp.');
  process.exit(1);
}
