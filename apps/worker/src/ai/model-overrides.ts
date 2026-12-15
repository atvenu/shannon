// Copyright (C) 2026 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

/**
 * Per-agent model overrides.
 *
 *   SHANNON_AI_MODEL_OVERRIDES=validate-authentication=<model-id>,*-exploit=<model-id>,sast:review=<model-id>
 *
 * Each entry maps a key to a model id under the scan's own provider (the provider half of
 * SHANNON_AI_MODEL), so the one-provider, one-credential rule still holds. Keys are pentest
 * agent names, `validate-authentication`, or `sast:<stage>` for an Agentic SAST stage; `*`
 * matches any run of characters. The first matching entry wins; a call no entry matches runs
 * on SHANNON_AI_MODEL.
 *
 * A model id carries no provider prefix. The value is everything after the first `=`, so a
 * Bedrock id's own colons survive.
 */

import { ALL_AGENTS } from '../types/agents.js';
import { CAPELLA_STAGES, type CapellaStage } from './sast/types.js';

export const MODEL_OVERRIDES_ENV = 'SHANNON_AI_MODEL_OVERRIDES';

export interface ModelOverride {
  readonly pattern: string;
  readonly modelId: string;
}

const PATTERN_SHAPE = /^[a-z0-9*][a-z0-9:*-]*$/;
const PROVIDER_PREFIXES = ['anthropic:', 'openai:', 'openai-codex:', 'xai:', 'amazon-bedrock:'];

export function sastModelKey(stage: CapellaStage): string {
  return `sast:${stage}`;
}

/** Every key an override can name: pentest agents, the login check, and Agentic SAST stages. */
export function modelOverrideKeys(): string[] {
  return [...ALL_AGENTS, 'validate-authentication', ...CAPELLA_STAGES.map(sastModelKey)];
}

function malformed(detail: string): Error {
  return new Error(
    `${MODEL_OVERRIDES_ENV} ${detail}. Expected comma-separated <agent-or-sast:stage>=<model-id> entries, e.g. validate-authentication=us.anthropic.claude-sonnet-5-5`,
  );
}

/** Parse the overrides setting. Throws on a malformed entry so preflight can stop the scan. */
export function parseModelOverrides(raw: string | undefined): ModelOverride[] {
  if (!raw?.trim()) return [];

  const overrides: ModelOverride[] = [];
  const seen = new Set<string>();
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;

    const separator = trimmed.indexOf('=');
    const pattern = separator === -1 ? trimmed : trimmed.slice(0, separator).trim();
    const modelId = separator === -1 ? '' : trimmed.slice(separator + 1).trim();
    if (!pattern || !modelId) throw malformed(`has an incomplete entry "${trimmed}"`);
    if (!PATTERN_SHAPE.test(pattern)) throw malformed(`has an invalid key "${pattern}"`);
    if (PROVIDER_PREFIXES.some((prefix) => modelId.startsWith(prefix))) {
      throw new Error(
        `${MODEL_OVERRIDES_ENV} entry "${pattern}" names a provider ("${modelId}"). Give the model id alone; overrides use the provider from SHANNON_AI_MODEL.`,
      );
    }
    if (seen.has(pattern)) throw new Error(`${MODEL_OVERRIDES_ENV} lists "${pattern}" more than once.`);

    seen.add(pattern);
    overrides.push({ pattern, modelId });
  }
  return overrides;
}

function patternMatches(pattern: string, key: string): boolean {
  if (!pattern.includes('*')) return pattern === key;
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegex).join('.*')}$`);
  return regex.test(key);
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The override model for a key, or undefined when no entry matches (or there is no key). */
export function overrideModelId(key: string | undefined, overrides: readonly ModelOverride[]): string | undefined {
  if (key === undefined) return undefined;
  return overrides.find((override) => patternMatches(override.pattern, key))?.modelId;
}

/** Patterns that match none of the known keys — almost always a typo. */
export function unmatchedOverridePatterns(overrides: readonly ModelOverride[], knownKeys: readonly string[]): string[] {
  return overrides
    .filter((override) => !knownKeys.some((key) => patternMatches(override.pattern, key)))
    .map((override) => override.pattern);
}

/** Overrides from the environment. */
export function envModelOverrides(): ModelOverride[] {
  return parseModelOverrides(process.env[MODEL_OVERRIDES_ENV]);
}
