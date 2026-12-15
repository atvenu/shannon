import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readApprovalRecord, saveApprovalRecord } from './approval-store.js';

const DIGEST = 'a'.repeat(64);
const ACK = {
  approved: true,
  excludedIds: ['INJ-02'],
  reviewer: 'appsec',
  workspace: 'acme-admin',
  findingCount: 2,
  findingDigests: { 'INJ-01': DIGEST, 'INJ-02': DIGEST },
};

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'approval-store-'));
}

test('an accepted decision is saved privately and read back as the record a resume passes on', () => {
  const dir = tempDir();
  assert.equal(saveApprovalRecord(dir, 'acme-admin', ACK), true);
  const file = path.join(dir, 'acme-admin.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readApprovalRecord(dir, 'acme-admin') ?? 'null'), {
    schema_version: 2,
    workspace: 'acme-admin',
    decision: 'approved',
    excluded_ids: ['INJ-02'],
    reviewer: 'appsec',
    finding_count: 2,
    finding_digests: { 'INJ-01': DIGEST, 'INJ-02': DIGEST },
  });
});

test('a decision for another workspace than the one the worker named is not saved', () => {
  const dir = tempDir();
  assert.equal(saveApprovalRecord(dir, 'other', ACK), false);
  assert.equal(readApprovalRecord(dir, 'other'), undefined);
});

test('an acknowledgement without finding digests is not saved, so a resume asks again', () => {
  const dir = tempDir();
  const { findingDigests: _omitted, ...withoutDigests } = ACK;
  assert.equal(saveApprovalRecord(dir, 'acme-admin', withoutDigests), false);
  assert.equal(readApprovalRecord(dir, 'acme-admin'), undefined);
});

test('a workspace name that could leave the approvals folder is refused', () => {
  const dir = tempDir();
  assert.equal(saveApprovalRecord(dir, '../escape', { ...ACK, workspace: '../escape' }), false);
  assert.equal(readApprovalRecord(dir, '../escape'), undefined);
});
