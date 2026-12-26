import { isSecretPath } from './source/paths';
import type { WudOrchestrator, WudSourceScope } from './wud-reconciliation';

export type PortainerGitEvidence = 'deployed_scope_record' | 'configured_scope_record';
export type PortainerAuthoritySource = 'portainer_workspace';

export type PortainerRejectionReason =
  | 'missing_git_provenance'
  | 'incomplete_deployed_metadata'
  | 'incomplete_configured_metadata'
  | 'missing_reference'
  | 'invalid_reference'
  | 'different_repository'
  | 'different_reference'
  | 'missing_or_different_entrypoint'
  | 'ambiguous_tracked_source'
  | 'configured_deployed_scope_conflict'
  | 'unresolved_scope_difference'
  | 'missing_or_unsupported_target'
  | 'changed_after_capture'
  | 'inactive_or_overrides'
  | 'captured_path_conflict'
  | 'watcher_uncorroborated'
  | 'swarm_cluster_uncorroborated';

export type PortainerWatcherScopeState =
  'full_container_id' | 'unresolved' | 'multiple_environments' | 'conflicting_runtime_labels';

export type PortainerClusterScopeState = 'manager_node_membership' | 'unresolved' | 'conflicting_membership';

export type PortainerAuthorityInvalidationReason =
  | 'no_wud_connection'
  | 'wud_snapshot_stale'
  | 'read_error'
  | 'never_refreshed'
  | 'connection_changed'
  | 'wud_source_changed'
  | 'wud_snapshot_changed'
  | 'git_scope_changed'
  | 'expired';

export interface PortainerDerivedDestination extends WudSourceScope {
  watcher: string;
  kind: WudOrchestrator;
  project: string;
  authority: PortainerAuthoritySource;
  gitEvidence: PortainerGitEvidence;
  endpointId: number;
  portainerStackId?: number;
}

export interface PortainerReadCounts {
  readsCompleted: number;
  accessUnavailable: number;
  httpError: number;
  readFailed: number;
  unsupportedResponse: number;
  managerMembershipUnavailable: number;
  runtimeReadLimitOrMissingIds: number;
}

export interface PortainerIdentityDiagnostics {
  totalPortainerStacks: number;
  admittedPortainerStacks: number;
  derivedComposeClaims: number;
  derivedDeployedRecordClaims: number;
  derivedConfiguredRecordClaims: number;
  derivedSwarmClaims: number;
  derivedSwarmClusters: number;
  candidateEndpoints: number;
  watcherStates: Array<{
    watcher: string;
    state: PortainerWatcherScopeState;
    endpointId?: number;
  }>;
  clusterStates: Array<{
    watcher: string;
    state: PortainerClusterScopeState;
    cluster?: string;
  }>;
  readCounts: PortainerReadCounts;
  rejectedCounts: Partial<Record<PortainerRejectionReason, number>>;
}

export interface PortainerDerivedAuthority {
  version: 1;
  connectionRevision: string;
  wudSourceId: string;
  wudSnapshotId: string;
  gitScopeFingerprint: string;
  refreshedAt: string;
  expiresAt: string;
  destinations: PortainerDerivedDestination[];
  clusters: Array<{ name: string; watchers: string[] }>;
  diagnostics: PortainerIdentityDiagnostics;
}

export interface PortainerConnectionView {
  revision: string;
  baseUrl: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: 'auth' | 'unavailable' | null;
}

export interface PortainerIdentityView {
  connected: boolean;
  connection: PortainerConnectionView | null;
  authorityStatus: 'disconnected' | 'active' | 'stale';
  invalidationReasons: PortainerAuthorityInvalidationReason[];
  refreshedAt: string | null;
  expiresAt: string | null;
  diagnostics: PortainerIdentityDiagnostics | null;
}

export interface GitRemoteKey {
  scheme: 'https' | 'http' | 'ssh';
  host: string;
  port: string;
  sshUser: string;
  path: string;
}

const SCP_REMOTE = /^([^@/:]+@)?([^:/]+):(.+)$/;
const DEFAULT_PORTS: Record<GitRemoteKey['scheme'], string> = {
  https: '443',
  http: '80',
  ssh: '22',
};

function normalizeRemotePath(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw[start] === '/') start += 1;
  while (end > start && raw[end - 1] === '/') end -= 1;
  const trimmed = raw.slice(start, end);
  return trimmed.endsWith('.git') ? trimmed.slice(0, -4) : trimmed;
}

/**
 * Canonical Git remote key matching the reviewed WUD identity exporter.
 * Preserves transport, host, port, SSH user, and repository path so transport/port
 * mismatches do not silently alias different remotes.
 */
export function parseGitRemoteKey(value: unknown): GitRemoteKey | null {
  if (typeof value !== 'string' || !value.length || value.length > 2048) return null;
  if (!value.includes('://')) {
    const match = SCP_REMOTE.exec(value);
    if (!match) return null;
    const [, userRaw, hostRaw, pathRaw] = match;
    if (!hostRaw || !pathRaw) return null;
    const path = normalizeRemotePath(pathRaw);
    if (!path) return null;
    return {
      scheme: 'ssh',
      host: hostRaw.toLowerCase(),
      port: '22',
      sshUser: (userRaw ?? '').replace(/@$/, ''),
      path,
    };
  }
  try {
    const parsed = new URL(value);
    const scheme = parsed.protocol.slice(0, -1);
    if (scheme !== 'https' && scheme !== 'http' && scheme !== 'ssh') return null;
    if (!parsed.hostname || parsed.search || parsed.hash) return null;
    const path = normalizeRemotePath(parsed.pathname);
    if (!path) return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return {
      scheme,
      host,
      port: parsed.port || DEFAULT_PORTS[scheme],
      sshUser: scheme === 'ssh' ? parsed.username : '',
      path,
    };
  } catch {
    return null;
  }
}

export function serializeGitRemoteKey(key: GitRemoteKey): string {
  return JSON.stringify([key.scheme, key.host, key.port, key.sshUser, key.path]);
}

export function isPortainerRepoPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return false;
  if (/[\x00-\x1f\x7f\\]/.test(value)) return false;
  const parts = value.split('/');
  if (
    parts.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        part.startsWith('.') ||
        part.toLowerCase() === 'secrets' ||
        part.toLowerCase() === 'certs' ||
        part.toLowerCase() === 'credentials',
    )
  )
    return false;
  const lower = value.toLowerCase();
  if (!lower.endsWith('.yaml') && !lower.endsWith('.yml')) return false;
  return !isSecretPath(value);
}
