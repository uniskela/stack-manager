import type { Job } from '@/server/domain/job';
import type { WudPilotChoice, WudPilotStatus, WudPilotView } from '@/shared/wud-pilot';
import type { WudSourceScope } from '@/shared/wud-reconciliation';
import type { EnqueueJobInput } from './ports';
import type { WudConnection } from './wud-ports';

const SNAPSHOT_TTL_MS = 30 * 60 * 1000;

export function isStaleWudSnapshot(connection: WudConnection | null, now: Date) {
  return (
    !connection ||
    connection.lastError !== null ||
    now.getTime() - connection.lastSuccessAt.getTime() >= SNAPSHOT_TTL_MS
  );
}

export interface WudPilotPair extends WudPilotChoice, WudSourceScope {
  head: string;
  blob: string;
}

export interface WudPilotApproval {
  id: string;
  workspaceId: string;
  actorUserId: string;
  checkout: number;
  inputFingerprint: string;
  evidenceReference: string;
  sourceId: string;
  pairs: WudPilotPair[];
  expiresAt: Date;
}

export interface WudPilotBatch extends WudPilotApproval {
  status: WudPilotStatus;
}

export interface WudPilotRepository {
  latestPilot(workspaceId: string, now: Date): Promise<WudPilotView | null>;
  pilot(workspaceId: string, id: string): Promise<WudPilotBatch | null>;
  approvePilot(
    approval: WudPilotApproval,
    previousId: string | null,
    job: EnqueueJobInput,
    now: () => Date,
  ): Promise<void>;
  finishPilot(
    batch: WudPilotBatch,
    job: Pick<Job, 'id' | 'leaseOwner' | 'attempts'>,
    now: () => Date,
    result: { status: 'changed' } | { status: 'apply'; revisions: string[] },
    reconcile?: EnqueueJobInput,
  ): Promise<void>;
  stopPilot(workspaceId: string, id: string, actorUserId: string, now: Date): Promise<WudPilotView>;
  rollbackPilot(
    workspaceId: string,
    id: string,
    expectedRevisions: string[],
    actorUserId: string,
    now: Date,
    reconcile?: EnqueueJobInput,
  ): Promise<WudPilotView>;
}
