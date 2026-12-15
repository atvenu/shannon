/**
 * Content digest of one exploitation-queue entry, so a reviewer's decision binds to the findings
 * they were shown rather than to IDs that a rerun of analysis can reuse for different findings.
 * Activity-side only: node:crypto is not available in the workflow sandbox.
 */

import { createHash } from 'node:crypto';

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function findingDigest(entry: unknown): string {
  return createHash('sha256').update(canonicalJson(entry)).digest('hex');
}
