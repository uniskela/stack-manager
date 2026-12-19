import type { WudBinding } from '@/shared/image-updates';
import type { StoredWudSnapshot, WudSnapshot } from '@/shared/wud-snapshot';
import type { CredentialRecord } from '@/server/domain/credential';
import type { Stack } from '@/server/domain/stack';

export interface WudConnection {
  workspaceId: string;
  revision: string;
  baseUrl: string;
  credentialId: string;
  observations: StoredWudSnapshot;
  lastSuccessAt: Date;
  lastAttemptAt: Date;
  lastError: 'auth' | 'unavailable' | null;
}

export type NewWudConnection = Omit<WudConnection, 'observations'> & { observations: WudSnapshot };

export type WudStackBinding = WudBinding & { stackId: string; workspaceId: string };

export type WudMappingSource = Pick<Stack, 'id' | 'repositoryId' | 'composePath' | 'rootPath'> & {
  commitSha: string;
};

export interface WudRepository {
  connection(workspaceId: string): Promise<WudConnection | null>;
  dueConnections(before: Date): Promise<Array<Pick<WudConnection, 'workspaceId' | 'revision'>>>;
  saveConnection(
    connection: NewWudConnection,
    credential: CredentialRecord,
    expectedRevision: string | null,
  ): Promise<void>;
  removeConnection(workspaceId: string, expectedRevision: string): Promise<void>;
  recordRefresh(
    workspaceId: string,
    revision: string,
    at: Date,
    result: { observations: WudSnapshot } | { error: NonNullable<WudConnection['lastError']> },
  ): Promise<boolean>;
  bindings(workspaceId: string): Promise<WudStackBinding[]>;
  setBinding(workspaceId: string, stackId: string, binding: WudBinding | null): Promise<void>;
  saveDiscoveredBinding(
    workspaceId: string,
    snapshot: Pick<WudConnection, 'revision' | 'lastSuccessAt'>,
    source: WudMappingSource,
    binding: WudBinding,
  ): Promise<boolean>;
}
