import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The --json answers test scripts read keep the fields test/json-fields.json lists (tsk_b5716c3b): a renamed,
// added or removed field fails here until the list changes, and a list change writes its own release-notes line.
const { outputs } = JSON.parse(readFileSync(new URL('./json-fields.json', import.meta.url), 'utf8'));

/** `platform`: the fake platform answer this output passes through; its keys are the platform's, not listed. */
export function assertJsonFields(command, output, platform = {}) {
  const listed = outputs[command];
  assert.ok(listed, `test/json-fields.json lists no "${command}"`);
  const names = listed.map((key) => key.replace(/\?$/, ''));
  const always = listed.filter((key) => !key.endsWith('?'));
  const missing = always.filter((key) => !(key in output));
  const unlisted = Object.keys(output).filter((key) => !names.includes(key) && !(key in platform));
  assert.deepEqual({ missing, unlisted }, { missing: [], unlisted: [] },
    `${command}: its fields differ from test/json-fields.json. Rename or remove a field only with the list changed in the same PR; the release notes say so.`);
}
