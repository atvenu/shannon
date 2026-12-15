// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { PentestError } from '../../services/error-handling.js';
import { providerTurnError, type SafeProviderTurnDetails, safeProviderTurnDetails } from './turn-error.js';

/** The failure an agent run will report when it ends, built up from its session events. */
export interface RunFailure {
  readonly error: PentestError | null;
  readonly providerDetails: SafeProviderTurnDetails | null;
  readonly turnError: PentestError | null;
}

export const NO_RUN_FAILURE: RunFailure = { error: null, providerDetails: null, turnError: null };

export function trackRunFailure(state: RunFailure, event: AgentSessionEvent, contextWindow: number): RunFailure {
  switch (event.type) {
    case 'turn_end': {
      const message = event.message;
      if (message.role !== 'assistant' || message.stopReason !== 'error' || state.turnError !== null) return state;
      const turnError = providerTurnError(message, 'Agent error', contextWindow);
      return {
        error: state.error ?? turnError,
        providerDetails: state.providerDetails ?? safeProviderTurnDetails(message, contextWindow),
        turnError,
      };
    }
    case 'compaction_end': {
      if (event.aborted || event.willRetry || !event.errorMessage) return state;
      const compactionError = new PentestError(
        `Context compaction failed: ${event.errorMessage.slice(0, 200)}`,
        'unknown',
        true,
      );
      return { ...state, error: state.error ?? compactionError };
    }
    case 'auto_retry_start':
      // pi drops the failed turn and retries it in this session, so that turn no longer decides
      // the run; a turn that still fails after the last retry is recorded again.
      return {
        error: state.error === state.turnError ? null : state.error,
        providerDetails: null,
        turnError: null,
      };
    default:
      return state;
  }
}
