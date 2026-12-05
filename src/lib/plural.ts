/** A count with its noun, singular or plural: `1 row`, `2 rows`, never `1 rows`. A count read from a header
 *  arrives as text ('1', or '?' when it is missing). */
export function plural(count: number | string, one: string, many = `${one}s`): string {
  return `${count} ${String(count) === '1' ? one : many}`;
}
