import { createHash } from 'node:crypto';
import type { WudBinding } from '@/shared/image-updates';
import type { PortainerDerivedAuthority } from '@/shared/portainer-identity';
import type { StoredWudSnapshot, WudSnapshot } from '@/shared/wud-snapshot';
import type { CredentialRecord } from '@/server/domain/credential';
import type { Stack } from '@/server/domain/stack';
import type { Job } from '@/server/domain/job';
import type {
  WudReconciliationReport,
  WudReconciliationRules,
  WudSourceScope,
} from '@/shared/wud-reconciliation';
import type { EnqueueJobInput } from './ports';
import type { WudPilotRepository } from './wud-pilot-ports';

export interface WudConnection {
  workspaceId: string;
  revision: string;
  sourceId: string;
  snapshotId: string;
  baseUrl: string;
  credentialId: string;
  observations: StoredWudSnapshot;
  lastSuccessAt: Date;
  lastAttemptAt: Date;
  lastError: 'auth' | 'unavailable' | null;
}

export type NewWudConnection = Omit<WudConnection, 'observations'> & { observations: WudSnapshot };

export interface WudPortainerConnection {
  workspaceId: string;
  revision: string;
  baseUrl: string;
  credentialId: string;
  lastSuccessAt: Date | null;
  lastAttemptAt: Date | null;
  lastError: 'auth' | 'unavailable' | null;
  derivedAuthority: PortainerDerivedAuthority | null;
}

export type NewWudPortainerConnection = Omit<WudPortainerConnection, 'derivedAuthority'>;

export type WudStackBinding = WudBinding & {
  stackId: string;
  workspaceId: string;
  sourceId: string | null;
  revision: string | null;
  sourceCurrent: boolean;
  provenance: 'legacy' | 'confirmed' | 'pilot' | null;
  confirmedAt: Date | null;
};

export interface WudReconciliationInput {
  connection: WudConnection;
  portainer: WudPortainerConnection | null;
  rulesRevision: string | null;
  rules: WudReconciliationRules;
  report: WudReconciliationReport | null;
  reportKey: string | null;
  stacks: (Stack &
    WudSourceScope & {
      repositoryName: string;
      remoteUrl: string;
      head: string | null;
      binding: WudStackBinding | null;
      suppressed: boolean;
    })[];
}

function wudBaseReconciliationKey(input: WudReconciliationInput): string {
  const { connection, rulesRevision, stacks } = input;
  return JSON.stringify([
    connection.sourceId,
    connection.revision,
    connection.snapshotId,
    connection.lastError,
    rulesRevision,
    stacks.map(({ id, name, repositoryId, branch, rootPath, composePath, head, binding, suppressed }) => [
      id,
      name,
      repositoryId,
      branch,
      rootPath,
      composePath,
      head,
      binding,
      suppressed,
    ]),
  ]);
}

export function wudReconciliationKey(input: WudReconciliationInput): string {
  const portainer = input.portainer;
  const authority = portainer?.derivedAuthority ?? null;
  return JSON.stringify([
    wudBaseReconciliationKey(input),
    portainer
      ? [
          portainer.revision,
          portainer.lastError,
          authority
            ? [
                authority.connectionRevision,
                authority.wudSourceId,
                authority.wudSnapshotId,
                authority.gitScopeFingerprint,
                authority.refreshedAt,
                authority.expiresAt,
              ]
            : null,
        ]
      : null,
  ]);
}

export type WudMappingSource = Pick<Stack, 'id' | 'repositoryId' | 'composePath' | 'rootPath'> & {
  commitSha: string;
};

export function wudPilotInputFingerprint(input: WudReconciliationInput): string {
  // Pilot choices are strictly manual-checkout-only and insulated from Portainer derived authority.
  return createHash('sha256').update(wudBaseReconciliationKey(input)).digest('hex');
}

export interface WudRepository extends WudPilotRepository {
  connection(workspaceId: string): Promise<WudConnection | null>;
  dueConnections(before: Date): Promise<Array<Pick<WudConnection, 'workspaceId' | 'revision'>>>;
  saveConnection(
    connection: NewWudConnection,
    credential: CredentialRecord,
    expectedRevision: string | null,
    reconcile?: EnqueueJobInput,
    replaceSource?: boolean,
  ): Promise<void>;
  removeConnection(workspaceId: string, expectedRevision: string): Promise<void>;
  recordRefresh(
    workspaceId: string,
    revision: string,
    at: Date,
    result:
      | { observations: WudSnapshot; snapshotId: string; reconcile?: EnqueueJobInput }
      | { error: NonNullable<WudConnection['lastError']> },
  ): Promise<boolean>;
  bindings(workspaceId: string): Promise<WudStackBinding[]>;
  setBinding(
    workspaceId: string,
    stackId: string,
    binding: WudBinding | null,
    revision: string,
    expectedConnectionRevision: string | null,
    confirmedAt: Date,
    reconcile?: EnqueueJobInput,
    pilot?: { revision: string; promotion?: { inputFingerprint: string; now: () => Date } },
  ): Promise<boolean>;
  saveDiscoveredBinding(
    workspaceId: string,
    snapshot: Pick<WudConnection, 'revision' | 'lastSuccessAt' | 'snapshotId'>,
    source: WudMappingSource,
    binding: WudBinding,
    revision: string,
    confirmedAt: Date,
    reconcile?: EnqueueJobInput,
  ): Promise<boolean>;
  reconciliationInput(workspaceId: string): Promise<WudReconciliationInput | null>;
  saveReconciliation(
    workspaceId: string,
    key: string,
    report: WudReconciliationReport,
    job: Pick<Job, 'id' | 'leaseOwner'>,
    now: Date,
  ): Promise<boolean>;
  saveReconciliationRules(
    workspaceId: string,
    inputKey: string,
    revision: string,
    rules: WudReconciliationRules,
    reconcile?: EnqueueJobInput,
  ): Promise<boolean>;
  portainerConnection(workspaceId: string): Promise<WudPortainerConnection | null>;
  savePortainerConnection(
    connection: NewWudPortainerConnection,
    credential: CredentialRecord,
    expectedRevision: string | null,
    reconcile?: EnqueueJobInput,
  ): Promise<void>;
  removePortainerConnection(
    workspaceId: string,
    expectedRevision: string,
    reconcile?: EnqueueJobInput,
  ): Promise<void>;
  recordPortainerRefresh(
    workspaceId: string,
    revision: string,
    at: Date,
    result:
      | { derivedAuthority: PortainerDerivedAuthority; reconcile?: EnqueueJobInput }
      | { error: NonNullable<WudPortainerConnection['lastError']>; reconcile?: EnqueueJobInput },
  ): Promise<boolean>;
}
