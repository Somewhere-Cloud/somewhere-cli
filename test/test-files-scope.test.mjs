// session.files(collection, { operation: 'list' | 'upload', ... }) names the parent row the way
// the browser's files.<name>.list({ team_id }) does: the via key beside the options. Before, only
// scope: { team_id } reached the platform and a top-level team_id answered 400 "team_id is required".
import test from 'node:test';
import assert from 'node:assert/strict';
import { filesScope } from '../dist/lib/test-files.js';

test('a top-level via key reaches the file door, beside the list options', () => {
  assert.deepEqual(filesScope({ operation: 'list', team_id: 't1', limit: 10, cursor: 'c' }), { team_id: 't1' });
});

test('an upload keeps its file, name and type out of the scope', () => {
  const file = new Blob(['x']);
  assert.deepEqual(filesScope({ operation: 'upload', file, name: 'a.txt', contentType: 'text/plain', team_id: 't1' }), { team_id: 't1' });
});

test('scope still works, and wins when both name the same key', () => {
  assert.deepEqual(filesScope({ operation: 'list', scope: { team_id: 't2' } }), { team_id: 't2' });
  assert.deepEqual(filesScope({ operation: 'list', team_id: 't1', scope: { team_id: 't2' } }), { team_id: 't2' });
});

test('an owner() collection sends no scope keys', () => {
  assert.deepEqual(filesScope({ operation: 'list', limit: undefined, cursor: undefined }), {});
});
