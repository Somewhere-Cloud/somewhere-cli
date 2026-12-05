import { promises as fs } from 'node:fs';
import { basename } from 'node:path';

const endpoint = process.env.SW_FIXTURE_ERROR_CONTEXT_URL;
const writeFile = fs.writeFile;
fs.writeFile = async (file, data, ...options) => {
  if (typeof file === 'string' && basename(file) === 'error-context.md') {
    const response = await fetch(endpoint, { method: 'POST', body: data });
    if (!response.ok) throw new Error('Fixture could not record the Playwright error context');
  }
  const result = await writeFile(file, data, ...options);
  if (typeof file === 'string' && basename(file) === 'error-context.md' && process.env.SW_FIXTURE_INTERRUPT_AT_CONTEXT) {
    await fetch(endpoint, { method: 'POST', headers: { 'X-Fixture-Context-Phase': 'written' } });
  }
  return result;
};
