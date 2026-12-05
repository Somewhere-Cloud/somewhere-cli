// session.files upload answers the address the platform's upload answer gives in public_url (tsk_11045525):
// a public collection's /storage address, the signed-in door for a private one (public_url null), and a
// failure before any bytes are sent when the answer has no public_url at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { uploadedFileAddress } from '../dist/lib/test-files.js';

const link = (extra) => ({ id: 'f1', name: 'blue mug.png', url: 'https://api.test/v1/upload/t', multipart_url: 'https://api.test/v1/upload/t/multipart', ...extra });
const door = '/__sw/files/item_images/f1';

test('a public file is answered at the public_url the platform gives', () => {
  assert.equal(uploadedFileAddress(link({ public_url: '/storage/item-images/f1/blue%20mug.png' }), 'item_images', door),
    '/storage/item-images/f1/blue%20mug.png');
});

test('a private file (public_url null) is answered at the signed-in door', () => {
  assert.equal(uploadedFileAddress(link({ public_url: null }), 'item_images', door), door);
});

test('an answer without public_url fails and says so, with no fallback', () => {
  assert.throws(() => uploadedFileAddress(link({}), 'item_images', door), /no public_url.*item_images.*not uploaded/);
});
