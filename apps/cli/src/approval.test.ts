import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalLines, describeDecision, parseExcludeList, toApprovalJson } from './approval.js';
import type { PipelineState } from './scan/pipeline.js';
import { renderScan } from './scan/render.js';

// === parseExcludeList ===

test('a comma list of IDs is split and trimmed', () => {
  assert.deepEqual(parseExcludeList(' INJ-01, XSS-02 ,AUTHZ-03'), ['INJ-01', 'XSS-02', 'AUTHZ-03']);
});

test('whitespace also separates IDs, and empty entries are dropped', () => {
  assert.deepEqual(parseExcludeList('INJ-01  XSS-02,,'), ['INJ-01', 'XSS-02']);
});

test('no --exclude means no exclusions', () => {
  assert.deepEqual(parseExcludeList(undefined), []);
});

// === approvalLines ===

const CONTEXT = { workspace: 'ws-1', prefix: './shannon', packetPath: '/w/ws-1/.shannon/exploit-review.md' };

test('a scan awaiting approval says so and shows how to decide', () => {
  const lines = approvalLines(
    { status: 'awaiting', findingCount: 4, packetFile: 'exploit-review.md', excludedIds: [] },
    CONTEXT,
  ).join('\n');
  assert.match(lines, /Awaiting exploitation approval/);
  assert.match(lines, /4 findings/);
  assert.match(lines, /\/w\/ws-1\/\.shannon\/exploit-review\.md/);
  assert.match(lines, /\.\/shannon approve ws-1/);
  assert.match(lines, /\.\/shannon reject ws-1/);
});

test('an approved scan names the reviewer and the exclusions', () => {
  const lines = approvalLines(
    {
      status: 'approved',
      findingCount: 4,
      packetFile: 'exploit-review.md',
      excludedIds: ['INJ-02'],
      reviewer: 'appsec',
    },
    CONTEXT,
  ).join('\n');
  assert.match(lines, /approved by appsec/i);
  assert.match(lines, /INJ-02/);
  assert.doesNotMatch(lines, /shannon approve/);
});

test('a rejected scan says exploitation was skipped', () => {
  const lines = approvalLines(
    { status: 'rejected', findingCount: 4, packetFile: 'exploit-review.md', excludedIds: [] },
    CONTEXT,
  ).join('\n');
  assert.match(lines, /rejected/i);
  assert.match(lines, /skipped/i);
});

test('no gate means no lines', () => {
  assert.deepEqual(approvalLines(undefined, CONTEXT), []);
});

// === toApprovalJson ===

test('a well-formed gate state is projected for status --json', () => {
  assert.deepEqual(
    toApprovalJson({
      status: 'approved',
      findingCount: 5,
      packetFile: 'exploit-review.md',
      excludedIds: ['INJ-01'],
      reviewer: 'appsec',
      decidedAt: 0,
    }),
    { status: 'approved', findingCount: 5, excludedIds: ['INJ-01'], reviewer: 'appsec' },
  );
});

test('malformed gate state is dropped rather than echoed', () => {
  assert.equal(toApprovalJson(undefined), undefined);
  assert.equal(toApprovalJson({ status: 'maybe', findingCount: 1, excludedIds: [] }), undefined);
  assert.equal(toApprovalJson({ status: 'awaiting', findingCount: -1, excludedIds: [] }), undefined);
});

test('control characters and odd IDs never reach the JSON', () => {
  const json = toApprovalJson({
    status: 'approved',
    findingCount: 2,
    excludedIds: ['INJ-01', 'bad\u001b[31m'],
    reviewer: 'a\u001b[2Jb',
  });
  assert.deepEqual(json?.excludedIds, ['INJ-01']);
  assert.equal(json?.reviewer, undefined);
});

// === describeDecision ===

test('the acknowledgement of an approval lists what was excluded', () => {
  assert.match(
    describeDecision({ approved: true, excludedIds: ['INJ-02', 'XSS-01'] }),
    /approved[\s\S]*INJ-02, XSS-01/i,
  );
  assert.match(describeDecision({ approved: true, excludedIds: [] }), /approved[\s\S]*no exclusions/i);
  assert.match(describeDecision({ approved: false, excludedIds: [] }), /rejected/i);
});

// === status rendering ===

test('the status view drops gate values that carry control characters instead of printing them', () => {
  const state = {
    status: 'running',
    currentPhase: 'vulnerability-exploitation',
    currentAgent: null,
    completedAgents: [],
    failedPipelines: [],
    failedAgent: null,
    error: null,
    startTime: 0,
    agentMetrics: {},
    exploitApproval: {
      status: 'approved',
      findingCount: 2,
      excludedIds: ['INJ-01\u001b[31m'],
      reviewer: 'appsec\u001b]0;pwned\u0007\u001b[2J',
    },
  } as unknown as PipelineState;
  const output = renderScan(
    { workspace: 'acme-admin', temporalStatus: 'RUNNING', state, running: [] },
    { now: 1_000, color: false, unicode: false, live: false, frame: 0 },
  );
  assert.match(output, /Exploitation approved/);
  assert.equal(output.includes('\u001b'), false);
  assert.equal(output.includes('\u0007'), false);
});
