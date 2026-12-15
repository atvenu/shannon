import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { PI_AGENT_RETRY_SETTINGS, PI_RETRY_SETTINGS } from './retry-settings.js';
import { NO_RUN_FAILURE, type RunFailure, trackRunFailure } from './run-failure.js';

const CONTEXT_WINDOW = 1_000_000;

function failedTurn(errorMessage: string): AgentSessionEvent {
  const message = {
    role: 'assistant',
    content: [],
    provider: 'amazon-bedrock',
    model: 'us.zai.glm-5.4',
    stopReason: 'error',
    errorMessage,
    timestamp: 0,
  } as unknown as AssistantMessage;
  return { type: 'turn_end', message, toolResults: [] } as unknown as AgentSessionEvent;
}

const retryStart = {
  type: 'auto_retry_start',
  attempt: 1,
  maxAttempts: 4,
  delayMs: 2000,
  errorMessage: 'Internal server error',
} as AgentSessionEvent;

const compactionFailure = {
  type: 'compaction_end',
  aborted: false,
  willRetry: false,
  errorMessage: 'summary request failed',
} as unknown as AgentSessionEvent;

function replay(events: readonly AgentSessionEvent[]): RunFailure {
  return events.reduce((state, event) => trackRunFailure(state, event, CONTEXT_WINDOW), NO_RUN_FAILURE);
}

test('a failed turn with no retry fails the run and keeps its provider details', () => {
  const state = replay([failedTurn('Bedrock stream ended without a stop reason')]);
  assert.ok(state.error);
  assert.equal(state.providerDetails?.model, 'us.zai.glm-5.4');
});

test('a failed turn that pi retries in the session does not fail the run', () => {
  const state = replay([failedTurn('Internal server error: Try your request again.'), retryStart]);
  assert.equal(state.error, null);
  assert.equal(state.providerDetails, null);
});

test('a turn that still fails after the last retry fails the run', () => {
  const state = replay([
    failedTurn('Internal server error: Try your request again.'),
    retryStart,
    failedTurn('Internal server error: Try your request again.'),
  ]);
  assert.ok(state.error);
  assert.equal(state.providerDetails?.model, 'us.zai.glm-5.4');
});

test('an earlier compaction failure still fails the run after a turn is retried', () => {
  const state = replay([compactionFailure, failedTurn('Internal server error'), retryStart]);
  assert.match(state.error?.message ?? '', /Context compaction failed/);
});

test('pentest agent sessions retry a failed turn in the session a bounded number of times', () => {
  assert.equal(PI_AGENT_RETRY_SETTINGS.enabled, true);
  assert.ok(PI_AGENT_RETRY_SETTINGS.maxRetries > 0 && PI_AGENT_RETRY_SETTINGS.maxRetries <= 5);
  assert.deepEqual(PI_AGENT_RETRY_SETTINGS.provider, PI_RETRY_SETTINGS.provider);
});

test('sessions that share the default settings keep in-session turn retry off', () => {
  assert.equal(PI_RETRY_SETTINGS.enabled, false);
});
