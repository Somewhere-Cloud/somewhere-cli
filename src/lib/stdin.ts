/**
 * Read all of stdin as UTF-8. Asynchronous on purpose: when the process writing into the pipe is another
 * Node program (`somewhere call … | somewhere env set KEY --stdin`), the pipe can be non-blocking, and a
 * synchronous readFileSync(0) then throws EAGAIN before the value arrives, so a value shown only once was lost.
 */
export async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}
