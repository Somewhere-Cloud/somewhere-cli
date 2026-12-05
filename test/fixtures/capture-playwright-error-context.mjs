import { promises as fs } from 'node:fs';
import { basename } from 'node:path';

const endpoint = process.env.SW_FIXTURE_ERROR_CONTEXT_URL;
const writeFile = fs.writeFile;
fs.writeFile = async (file, data, ...options) => {
  if (typeof file === 'string' && basename(file) === 'error-context.md') {
    const response = await fetch(endpoint, { method: 'POST', body: data });
    if (!response.ok) throw new Error('Fixture could not record the Playwright error context');
  }
  return writeFile(file, data, ...options);
};
