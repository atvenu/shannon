/**
 * `approve` / `reject`: answer a scan's pre-exploitation review gate.
 *
 * The workspace resolves to its workflow the same way `status` does. The worker validates the
 * decision (is the scan waiting? is every excluded ID in the packet?) and refuses it otherwise.
 */

import { describeDecision } from '../approval.js';
import { approvalsDir, saveApprovalRecord } from '../approval-store.js';
import { failWith } from '../errors.js';
import { commandPrefix } from '../mode.js';
import { sendExploitDecision } from '../temporal-client.js';
import { resolveScanIdentity } from '../workspaces.js';

export interface DecisionArgs {
  readonly approved: boolean;
  readonly excludedIds: readonly string[];
  readonly reviewer?: string;
}

export async function decideExploitation(target: string, args: DecisionArgs): Promise<void> {
  const identity = resolveScanIdentity(target);
  if (identity.kind === 'ambiguous') {
    failWith(
      'CLI_SCAN_IDENTITY_AMBIGUOUS',
      `Multiple workspaces claim workflow ID "${target}": ${identity.claims.join(', ')}.`,
      `Run '${commandPrefix()} scans' and pass the workspace directory name instead.`,
    );
  }
  if (identity.kind === 'not-found') {
    failWith(
      'CLI_SCAN_IDENTITY_NOT_FOUND',
      `No scan matches "${target}" in the local workspace records.`,
      `List workspaces with: ls ${commandPrefix() === './shannon' ? 'workspaces' : '~/.shannon/workspaces'}`,
    );
  }

  const result = await sendExploitDecision(identity.workflowId, {
    approved: args.approved,
    excludedIds: args.excludedIds,
    ...(args.reviewer !== undefined && { reviewer: args.reviewer }),
  });

  if (result.kind === 'not-found') {
    failWith('CLI_SCAN_NOT_FOUND', `No running scan found for "${identity.workspace}".`);
  }
  if (result.kind === 'refused') {
    failWith('CLI_PRECONDITION_FAILED', `The scan did not accept this decision: ${result.message}`);
  }
  console.log(describeDecision(result.ack));
  if (!saveApprovalRecord(approvalsDir(), identity.workspace, result.ack)) {
    console.log('This decision was not saved for resumes, so a resumed scan will ask again.');
  }
}
