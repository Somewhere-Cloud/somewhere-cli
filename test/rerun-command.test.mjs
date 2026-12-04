import test from 'node:test';
import assert from 'node:assert/strict';
const { rerunCommand, shellQuote } = await import('../dist/lib/rerun-command.js');

test('rerunCommand: the person\'s own command, quoted only where the shell needs it, with a placeholder appended', () => {
  assert.equal(shellQuote('inbox'), 'inbox');
  assert.equal(shellQuote('/v1/render/screenshot'), '/v1/render/screenshot');
  assert.equal(shellQuote('{"html":"<h1>x</h1>"}'), "'{\"html\":\"<h1>x</h1>\"}'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  assert.equal(rerunCommand(['fs', 'ls', '/'], '--project <slug-or-id>'), 'somewhere fs ls / --project <slug-or-id>');
});
