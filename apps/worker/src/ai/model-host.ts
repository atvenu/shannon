// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import { classifyProviderFailure } from '../services/error-handling.js';
import type { ProviderFailure } from '../types/errors.js';
import { type ModelSelection, resolveModelSelection } from './models.js';

/** Intended cost/capability role for a model call. Roles do not pick models; override keys do. */
export type ModelRole = 'small' | 'medium' | 'large';

/** Credential-preserving model selection and provider-failure classification boundary. */
export interface ModelHost {
  /** `key` names the caller for SHANNON_AI_MODEL_OVERRIDES (e.g. `sast:review`); omit it for the scan model. */
  resolve(role: ModelRole, key?: string): Promise<ModelSelection>;
  classify(error: unknown, contextWindow?: number): ProviderFailure;
}

export type ModelSelectionResolver = (key?: string) => Promise<ModelSelection>;

class ShannonModelHost implements ModelHost {
  private readonly selections = new Map<string | undefined, Promise<ModelSelection>>();

  constructor(private readonly resolver: ModelSelectionResolver) {}

  // Cache only a selection that resolves, one per key. The catch clears the slot on rejection so
  // a later attempt (a retried activity) can resolve again instead of replaying the first failure
  // forever. The identity guard leaves a newer in-flight selection in place if one replaced this one.
  resolve(_role: ModelRole, key?: string): Promise<ModelSelection> {
    const cached = this.selections.get(key);
    if (cached) return cached;

    const selection = Promise.resolve()
      .then(() => this.resolver(key))
      .catch((error: unknown) => {
        if (this.selections.get(key) === selection) this.selections.delete(key);
        throw error;
      });
    this.selections.set(key, selection);
    return selection;
  }

  classify(error: unknown, contextWindow?: number): ProviderFailure {
    return classifyProviderFailure(error, contextWindow);
  }
}

/** Create an isolated host, primarily for callers with an explicit lifecycle or focused verification. */
export function createModelHost(resolver: ModelSelectionResolver = resolveModelSelection): ModelHost {
  return new ShannonModelHost(resolver);
}

/** Process-local model host shared by production model callers. */
export const modelHost: ModelHost = createModelHost();
