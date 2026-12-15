import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findingDigest } from './finding-digest.js';

const ENTRY = { ID: 'INJ-01', vulnerability_type: 'SQLi', source_endpoint: 'GET /api/items?q=' };

test('the digest ignores key order, so re-serializing a queue keeps an approval', () => {
  const reordered = { source_endpoint: 'GET /api/items?q=', ID: 'INJ-01', vulnerability_type: 'SQLi' };
  assert.equal(findingDigest(ENTRY), findingDigest(reordered));
});

test('the digest changes when any field of the finding changes', () => {
  assert.notEqual(findingDigest(ENTRY), findingDigest({ ...ENTRY, source_endpoint: 'POST /api/items' }));
  assert.notEqual(findingDigest(ENTRY), findingDigest({ ...ENTRY, extra: { nested: [1, 2] } }));
  assert.notEqual(
    findingDigest({ ...ENTRY, extra: { a: 1, b: 2 } }),
    findingDigest({ ...ENTRY, extra: { a: 2, b: 1 } }),
  );
});

test('the digest is a sha256 hex string', () => {
  assert.match(findingDigest(ENTRY), /^[0-9a-f]{64}$/);
});
