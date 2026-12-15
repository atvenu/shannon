/**
 * Pre-exploitation approval gate: the CLI's pure helpers. The worker owns validation (it alone
 * knows which IDs the review packet showed); the CLI only parses input and renders state.
 */

/** Temporal update name; mirrors EXPLOIT_APPROVAL_UPDATE in apps/worker/src/services/exploit-approval.ts. */
export const EXPLOIT_APPROVAL_UPDATE = 'exploitApproval';

/** Review packet file name inside a run's `.shannon` directory; mirrors the worker's constant. */
export const REVIEW_PACKET_FILE = 'exploit-review.md';

/** Mirrors the worker's ExploitApprovalState (apps/worker/src/temporal/shared.ts). */
export interface ExploitApprovalView {
  readonly status: 'awaiting' | 'approved' | 'rejected';
  readonly findingCount: number;
  readonly packetFile: string;
  readonly excludedIds: readonly string[];
  readonly reviewer?: string;
  readonly decidedAt?: number;
}

export interface ApprovalContext {
  readonly workspace: string;
  readonly prefix: string;
  readonly packetPath: string;
}

/** `--exclude INJ-01,XSS-02` (commas or whitespace). The worker normalizes case and checks each ID. */
export function parseExcludeList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(/[\s,]+/)
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

/** Status lines for the gate; empty when the scan never reached it. */
export function approvalLines(approval: ExploitApprovalView | undefined, context: ApprovalContext): string[] {
  if (approval === undefined) return [];
  const { workspace, prefix, packetPath } = context;
  const noun = approval.findingCount === 1 ? 'finding' : 'findings';

  if (approval.status === 'awaiting') {
    return [
      `Awaiting exploitation approval: ${approval.findingCount} ${noun} queued, nothing exploited yet.`,
      `Review packet: ${packetPath}`,
      `Approve:       ${prefix} approve ${workspace} [--exclude ID,ID] [--reviewer <name>]`,
      `Reject:        ${prefix} reject ${workspace}`,
    ];
  }

  // Worker-supplied text reaches the terminal, so only values of the expected shape are printed.
  const reviewer = approval.reviewer !== undefined && REVIEWER.test(approval.reviewer) ? approval.reviewer : undefined;
  const excludedIds = approval.excludedIds.filter((id) => FINDING_ID.test(id));
  const by = reviewer === undefined ? '' : ` by ${reviewer}`;
  if (approval.status === 'rejected') {
    return [`Exploitation rejected${by}: all ${approval.findingCount} ${noun} skipped. Analysis report only.`];
  }
  const excluded = excludedIds.length === 0 ? 'no exclusions' : `excluded ${excludedIds.join(', ')}`;
  return [`Exploitation approved${by}: ${approval.findingCount} ${noun}, ${excluded}.`];
}

export interface ApprovalJson {
  readonly status: 'awaiting' | 'approved' | 'rejected';
  readonly findingCount: number;
  readonly excludedIds: readonly string[];
  readonly reviewer?: string;
}

const GATE_STATUSES: ReadonlySet<string> = new Set(['awaiting', 'approved', 'rejected']);
const FINDING_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
// Printable text only: no control characters, so a reviewer name cannot inject terminal escapes.
const REVIEWER = /^[^\p{Cc}]{1,100}$/u;

/**
 * Project worker-supplied gate state for `status --json`, keeping only values of the expected
 * shape. Anything malformed is dropped rather than echoed.
 */
export function toApprovalJson(value: unknown): ApprovalJson | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { status, findingCount, excludedIds, reviewer } = value as Record<string, unknown>;
  if (typeof status !== 'string' || !GATE_STATUSES.has(status)) return undefined;
  if (typeof findingCount !== 'number' || !Number.isSafeInteger(findingCount) || findingCount < 0) return undefined;
  if (!Array.isArray(excludedIds)) return undefined;
  return {
    status: status as ApprovalJson['status'],
    findingCount,
    excludedIds: excludedIds.filter((id): id is string => typeof id === 'string' && FINDING_ID.test(id)),
    ...(typeof reviewer === 'string' && REVIEWER.test(reviewer) && { reviewer }),
  };
}

/** One-line confirmation after the worker accepted a decision. */
export function describeDecision(ack: { approved: boolean; excludedIds: readonly string[] }): string {
  if (!ack.approved) return 'Exploitation rejected. Every finding is skipped; the scan will write its analysis report.';
  const excluded = ack.excludedIds.length === 0 ? 'no exclusions' : `excluded: ${ack.excludedIds.join(', ')}`;
  return `Exploitation approved (${excluded}). The scan is resuming.`;
}
