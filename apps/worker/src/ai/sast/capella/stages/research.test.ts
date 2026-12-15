import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CapellaAgentError } from '../../../pi/capella-agent-executor.js';
import type { CapellaAgentResponse } from '../../../pi/capella-agent-types.js';
import type { CapellaUsage } from '../../types.js';
import type { TriageResult } from '../schemas.js';
import { CAPELLA_TRIAGE_CONCURRENCY } from '../types.js';
import { batchFiles, classifyTriageBatch, TRIAGE_BATCH_MAX_FILES, type TriagePass } from './research.js';

function usage(turns: number): CapellaUsage {
  return { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1, turns };
}

function turnLimit(turns: number): CapellaAgentError {
  return new CapellaAgentError(
    'AgentExecutionError',
    'TURN_LIMIT',
    'An agentic SAST step ran out of turns before finishing.',
    true,
    usage(turns),
  );
}

function classified(files: readonly string[]): CapellaAgentResponse<TriageResult> {
  return {
    output: { classifications: files.map((file) => ({ file, potentially_flawed: true, reason: 'r' })) },
    usage: usage(10),
  };
}

const FILES = ['a.rb', 'b.rb', 'c.rb'];

// === classifyTriageBatch ===

test('a primary session that runs out of turns hands every file to the repair pass', async () => {
  const calls: Array<{ pass: TriagePass; files: readonly string[] }> = [];
  const outcome = await classifyTriageBatch(FILES, async (pass, files) => {
    calls.push({ pass, files });
    if (pass === 'primary') throw turnLimit(100);
    return classified(files);
  });

  assert.deepEqual(calls, [
    { pass: 'primary', files: FILES },
    { pass: 'repair', files: FILES },
  ]);
  assert.deepEqual(
    outcome.classifications.map((classification) => classification.file),
    FILES,
  );
  assert.equal(outcome.usage.turns, 110);
});

test('a batch whose repair also runs out of turns yields no classifications instead of failing', async () => {
  const outcome = await classifyTriageBatch(FILES, async () => {
    throw turnLimit(100);
  });

  assert.deepEqual(outcome.classifications, []);
  assert.equal(outcome.usage.turns, 200);
});

test('a repair that runs out of turns keeps what the primary classified', async () => {
  const outcome = await classifyTriageBatch(FILES, async (pass, files) => {
    if (pass === 'repair') throw turnLimit(100);
    return classified(files.slice(0, 2));
  });

  assert.deepEqual(
    outcome.classifications.map((classification) => classification.file),
    ['a.rb', 'b.rb'],
  );
});

test('a session failure other than the turn limit still fails the batch', async () => {
  const failure = new CapellaAgentError('AgentExecutionError', 'SESSION_FAILURE', 'boom', true, usage(3));
  await assert.rejects(
    classifyTriageBatch(FILES, async () => {
      throw failure;
    }),
    (error) => error === failure,
  );
});

// === batchFiles ===

function fileList(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `f${String(index).padStart(5, '0')}.rb`);
}

test('a large file set is split into batches no bigger than the cap', () => {
  const files = fileList(1100);
  const batches = batchFiles(files);

  assert.ok(batches.every((batch) => batch.length <= TRIAGE_BATCH_MAX_FILES));
  assert.deepEqual(batches.flat(), files);
});

test('a small file set still spreads across the triage workers', () => {
  const batches = batchFiles(fileList(40));

  assert.equal(batches.length, CAPELLA_TRIAGE_CONCURRENCY);
});
