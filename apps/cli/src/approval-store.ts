/**
 * Host-side copy of each accepted exploitation decision, kept under ~/.shannon/approvals. That
 * folder is never mounted into the worker container, so agents cannot plant or alter a decision.
 * A resume passes the record to the worker at launch, and the worker reuses the decision only for
 * findings whose content digests still match.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ApprovalAck {
  readonly approved: boolean;
  readonly excludedIds: readonly string[];
  readonly reviewer?: string;
  readonly workspace?: string;
  readonly findingCount?: number;
  readonly findingDigests?: Readonly<Record<string, string>>;
}

// One path segment: no separators, and no leading dot, so `..` cannot leave the folder.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export function approvalsDir(): string {
  return path.join(os.homedir(), '.shannon', 'approvals');
}

function recordPath(dir: string, workspace: string): string | undefined {
  return SAFE_NAME.test(workspace) ? path.join(dir, `${workspace}.json`) : undefined;
}

/**
 * Save the decision the worker acknowledged. Returns false, saving nothing, when the worker named
 * another workspace or sent no finding digests; a later resume then asks the reviewer again.
 */
export function saveApprovalRecord(dir: string, workspace: string, ack: ApprovalAck): boolean {
  const file = recordPath(dir, workspace);
  if (file === undefined || ack.workspace !== workspace) return false;
  if (ack.findingDigests === undefined || typeof ack.findingCount !== 'number') return false;
  const record = {
    schema_version: 2,
    workspace,
    decision: ack.approved ? 'approved' : 'rejected',
    excluded_ids: [...ack.excludedIds],
    reviewer: ack.reviewer ?? null,
    finding_count: ack.findingCount,
    finding_digests: { ...ack.findingDigests },
  };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  return true;
}

/** The saved record's raw JSON for `workspace`, or undefined when there is none. */
export function readApprovalRecord(dir: string, workspace: string): string | undefined {
  const file = recordPath(dir, workspace);
  if (file === undefined) return undefined;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}
