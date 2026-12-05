import test from 'node:test';
import assert from 'node:assert/strict';

const { newestCode } = await import('../dist/lib/test-inbox-code.js');
const at = (ms) => new Date(ms).toISOString();
const message = (id, ms, code = null) => ({ id, to: 'a@x.test.somewhere.site', subject: id, verification_code: code, magic_link: null, created_at: at(ms), text: null, html: null });

test('a welcome email that arrives first does not end the wait for the code', async () => {
  const mail = [message('welcome', 1_000)];
  const reads = [];
  const read = async (since) => {
    reads.push(since);
    if (reads.length === 2) mail.push(message('verify', 2_000, '123456'));
    return mail.filter((m) => Date.parse(m.created_at) > since);
  };
  const code = await newestCode(read, () => true, 0, () => 'none', 5_000);
  assert.equal(code, '123456');
  assert.deepEqual(reads, [0, 1_000], 'the second read waits for mail newer than the welcome email');
});

test('the newest code wins, and nothing in time names the failure', async () => {
  const mail = [message('old', 1_000, '111111'), message('new', 3_000, '222222')];
  assert.equal(await newestCode(async (since) => mail.filter((m) => Date.parse(m.created_at) > since), () => true, 0, () => 'none', 5_000), '222222');
  await assert.rejects(newestCode(async () => { await new Promise((r) => setTimeout(r, 20)); return []; }, () => true, 0, () => 'no code came', 50), /no code came/);
});
