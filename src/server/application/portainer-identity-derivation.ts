import { createHash } from 'node:crypto';
import {
  isPortainerRepoPath,
  parseGitRemoteKey,
  serializeGitRemoteKey,
  type GitRemoteKey,
  type PortainerAuthorityInvalidationReason,
  type PortainerClusterScopeState,
  type PortainerDerivedAuthority,
  type PortainerDerivedDestination,
  type PortainerGitEvidence,
  type PortainerIdentityDiagnostics,
  type PortainerReadCounts,
  type PortainerRejectionReason,
  type PortainerWatcherScopeState,
} from '@/shared/portainer-identity';
import {
  isWudCheckoutPath,
  type WudReconciliationRules,
  type WudSourceScope,
} from '@/shared/wud-reconciliation';
import { isDockerContainerId, type StoredWudSnapshot } from '@/shared/wud-snapshot';
import {
  PORTAINER_CONTAINER_BATCH,
  PORTAINER_MAX_CONTAINER_IDS,
  PORTAINER_MAX_ENDPOINTS,
  PORTAINER_MAX_STACKS,
  type PortainerDockerReadError,
  type PortainerDockerReader,
} from '@/server/providers/portainer/identity-client';
import { WUD_IDENTIFIER } from '@/server/providers/wud/client';
import { readConcurrently } from './read-concurrently';

export const PORTAINER_AUTHORITY_TTL_MS = 60 * 60 * 1000;

const COMPOSE_PROJECT = 'com.docker.compose.project';
const COMPOSE_SERVICE = 'com.docker.compose.service';
const COMPOSE_CONFIG = 'com.docker.compose.project.config_files';
const SWARM_NAMESPACE = 'com.docker.stack.namespace';
const SWARM_SERVICE_NAME = 'com.docker.swarm.service.name';
const SWARM_SERVICE_ID = 'com.docker.swarm.service.id';
const SWARM_NODE_ID = 'com.docker.swarm.node.id';
const MAX_ENDPOINT_ID = 2 ** 31 - 1;
const ENDPOINT_CONCURRENCY = 4;

export interface PortainerTrackedStack extends WudSourceScope {
  id: string;
  remoteUrl: string;
}

interface RawGitScope {
  remote: GitRemoteKey | null;
  remoteKey: string | null;
  ref: unknown;
  configFilePath: unknown;
}

interface WudRuntimeRow {
  watcher: string;
  containerId?: string;
  project?: string;
  service?: string;
  composePath?: string;
  composePathInvalid: boolean;
  swarmNamespace?: string;
  swarmServiceName?: string;
  swarmServiceId?: string;
  swarmNodeId?: string;
  swarmIncomplete: boolean;
}

interface TrackedStackIndex {
  remoteKeys: Set<string>;
  refsByRemote: Map<string, Set<string>>;
  stacksByScope: Map<string, PortainerTrackedStack[]>;
}

interface AdmittedPortainerStack {
  stack: PortainerTrackedStack;
  kind: 'compose' | 'swarm';
  endpointId: number;
  project: string;
  portainerStackId?: number;
  gitEvidence: PortainerGitEvidence;
  projectPath?: string;
  swarmId?: string;
}

interface RuntimeCorroborationResult {
  watcherEndpoints: Map<string, Set<number>>;
  endpointSwarmTasks: Map<number, Set<string>>;
  labelConflicts: Set<string>;
}

interface SwarmCorroborationResult {
  wantedNodesByWatcher: Map<string, Set<string>>;
  provenNodesByWatcher: Map<string, Set<string>>;
  membershipsByWatcher: Map<string, Set<string>>;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function isValidIdentifier(value: unknown): value is string {
  return typeof value === 'string' && WUD_IDENTIFIER.test(value);
}

function isPositiveInt32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_ENDPOINT_ID;
}

function validQualifiedRef(value: string): boolean {
  if (value.endsWith('.') || value.includes('..') || value.includes('@{')) return false;
  if (/[~^:?*[\\]/.test(value)) return false;
  return value
    .split('/')
    .every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

function referenceState(
  value: unknown,
  expectedRefs: ReadonlySet<string>,
): 'missing' | 'invalid' | 'matching' | 'different' {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return 'missing';
  if (typeof value !== 'string' || value.length > 1024 || /[\x00-\x20\x7f]/.test(value)) return 'invalid';
  if (value.startsWith('refs/') && !validQualifiedRef(value)) return 'invalid';
  return expectedRefs.has(value) ? 'matching' : 'different';
}

function extractGitScope(row: Record<string, unknown>): {
  configured: RawGitScope;
  deployed: RawGitScope;
} {
  const config = asObject(row.GitConfig);
  const deployed = asObject(row.CurrentDeploymentInfo);
  const cfgRemote = parseGitRemoteKey(config.URL);
  const depRemote = parseGitRemoteKey(deployed.RepositoryURL);
  return {
    configured: {
      remote: cfgRemote,
      remoteKey: cfgRemote ? serializeGitRemoteKey(cfgRemote) : null,
      ref: config.ReferenceName,
      configFilePath: config.ConfigFilePath,
    },
    deployed: {
      remote: depRemote,
      remoteKey: depRemote ? serializeGitRemoteKey(depRemote) : null,
      ref: deployed.ReferenceName,
      configFilePath: deployed.ConfigFilePath,
    },
  };
}

function scopesEqual(a: RawGitScope, b: RawGitScope): boolean {
  return a.remoteKey === b.remoteKey && a.ref === b.ref && a.configFilePath === b.configFilePath;
}

function hasExplicitRefDifference(
  configured: RawGitScope,
  deployed: RawGitScope,
  configuredRef: ReturnType<typeof referenceState>,
  deployedRef: ReturnType<typeof referenceState>,
): boolean {
  const validStates =
    (configuredRef === 'matching' || configuredRef === 'different') &&
    (deployedRef === 'matching' || deployedRef === 'different');
  return (
    validStates &&
    typeof configured.ref === 'string' &&
    typeof deployed.ref === 'string' &&
    configured.ref.startsWith('refs/') &&
    deployed.ref.startsWith('refs/') &&
    configured.ref !== deployed.ref
  );
}

function differingScopeReason(
  configured: RawGitScope,
  deployed: RawGitScope,
  configuredRef: ReturnType<typeof referenceState>,
  deployedRef: ReturnType<typeof referenceState>,
): PortainerRejectionReason {
  const differentRepo =
    configured.remote?.host !== deployed.remote?.host || configured.remote?.path !== deployed.remote?.path;
  const validPathDifference =
    isPortainerRepoPath(configured.configFilePath) &&
    isPortainerRepoPath(deployed.configFilePath) &&
    configured.configFilePath !== deployed.configFilePath;
  if (
    differentRepo ||
    hasExplicitRefDifference(configured, deployed, configuredRef, deployedRef) ||
    validPathDifference
  )
    return 'configured_deployed_scope_conflict';
  if (deployedRef === 'missing' || deployedRef === 'invalid' || !isPortainerRepoPath(deployed.configFilePath))
    return 'incomplete_deployed_metadata';
  if (
    configuredRef === 'missing' ||
    configuredRef === 'invalid' ||
    !isPortainerRepoPath(configured.configFilePath)
  )
    return 'incomplete_configured_metadata';
  return 'unresolved_scope_difference';
}

function hasDeployedMetadataHint(fields: Record<string, unknown>): boolean {
  const sourceId = fields.SourceID;
  if (typeof sourceId === 'number' && Number.isInteger(sourceId) && sourceId > 0) return true;
  return (['RepositoryURL', 'ReferenceName', 'ConfigFilePath', 'ConfigHash'] as const).some(
    (key) => typeof fields[key] === 'string' && fields[key].trim().length > 0,
  );
}

function refineRejectionReason(
  row: Record<string, unknown>,
  reason: PortainerRejectionReason,
  deployed: RawGitScope,
): PortainerRejectionReason {
  if (reason === 'missing_git_provenance' && hasDeployedMetadataHint(asObject(row.CurrentDeploymentInfo)))
    return 'incomplete_deployed_metadata';
  const pathMissing = Boolean(deployed.remoteKey) && !isPortainerRepoPath(deployed.configFilePath);
  if (
    pathMissing &&
    (reason === 'missing_reference' ||
      reason === 'invalid_reference' ||
      reason === 'missing_or_different_entrypoint')
  ) {
    return 'incomplete_deployed_metadata';
  }
  return reason;
}

function hasAdditionalFiles(row: Record<string, unknown>): boolean {
  const deployed = asObject(row.CurrentDeploymentInfo);
  for (const field of [row.AdditionalFiles, deployed.AdditionalFiles]) {
    if (field === null || field === undefined) continue;
    if (Array.isArray(field) && field.length === 0) continue;
    return true;
  }
  return false;
}

function changedAfterCapture(row: Record<string, unknown>, wudCapturedAtSeconds: number): boolean {
  for (const value of [row.CreationDate, row.UpdateDate]) {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value > wudCapturedAtSeconds) {
      return true;
    }
  }
  return false;
}

function snapshotRuntimeRows(snapshot: StoredWudSnapshot): WudRuntimeRow[] {
  const rows = Array.isArray(snapshot) ? snapshot.map((observation) => ({ observation })) : snapshot.rows;
  const result: WudRuntimeRow[] = [];
  for (const row of rows) {
    if ('observation' in row) {
      const obs = row.observation;
      const id = obs.identity;
      result.push({
        watcher: obs.watcher,
        containerId: id?.containerId,
        project: obs.project,
        service: obs.service,
        composePath: id?.composePath,
        composePathInvalid: id?.composePathInvalid === true,
        swarmNamespace: id?.swarm?.namespace ?? id?.swarmNamespace,
        swarmServiceName: id?.swarm?.serviceName,
        swarmServiceId: id?.swarm?.serviceId,
        swarmNodeId: id?.swarmNodeId,
        swarmIncomplete: id?.swarmIncomplete === true,
      });
      continue;
    }
    if (!row.watcher) continue;
    const id = row.identity;
    const swarm = id?.swarm ?? row.swarm;
    result.push({
      watcher: row.watcher,
      containerId: id?.containerId,
      project: row.compose?.project,
      service: row.compose?.service,
      composePath: id?.composePath,
      composePathInvalid: id?.composePathInvalid === true,
      swarmNamespace: swarm?.namespace ?? id?.swarmNamespace,
      swarmServiceName: swarm?.serviceName,
      swarmServiceId: swarm?.serviceId,
      swarmNodeId: id?.swarmNodeId,
      swarmIncomplete: id?.swarmIncomplete === true,
    });
  }
  return result;
}

function hasSwarmEvidenceInRow(row: WudRuntimeRow): boolean {
  return Boolean(
    row.swarmNamespace ||
    row.swarmServiceName ||
    row.swarmServiceId ||
    row.swarmNodeId ||
    row.swarmIncomplete,
  );
}

function hasSwarmEvidenceInDockerLabels(labels: Record<string, unknown>): boolean {
  return (
    labels[SWARM_NAMESPACE] != null ||
    labels[SWARM_SERVICE_NAME] != null ||
    labels[SWARM_SERVICE_ID] != null ||
    labels[SWARM_NODE_ID] != null
  );
}

function hasCompleteValidDockerSwarmLabels(labels: Record<string, unknown>): boolean {
  const ns = labels[SWARM_NAMESPACE];
  const svc = labels[SWARM_SERVICE_NAME];
  const sid = labels[SWARM_SERVICE_ID];
  return isValidIdentifier(ns) && isValidIdentifier(svc) && (sid == null || isValidIdentifier(sid));
}

/**
 * Compares WUD normalized labels with live Docker labels from Portainer.
 * When WUD discarded an invalid value at intake (`composePathInvalid` or `swarmIncomplete`),
 * we only flag a conflict if Docker reports a valid/complete value that WUD would have kept.
 * This avoids poisoning an entire watcher when one unrelated stack uses multi-file Compose overrides.
 */
function sameRuntimeLabels(wud: WudRuntimeRow, dockerLabels: Record<string, unknown>): boolean {
  const dockerPath = dockerLabels[COMPOSE_CONFIG];
  if (wud.composePathInvalid && typeof dockerPath === 'string' && isWudCheckoutPath(dockerPath)) return false;
  if (wud.swarmIncomplete && hasCompleteValidDockerSwarmLabels(dockerLabels)) return false;
  const checks: Array<[string | undefined, string]> = [
    [wud.project, COMPOSE_PROJECT],
    [wud.service, COMPOSE_SERVICE],
    [wud.composePath, COMPOSE_CONFIG],
    [wud.swarmNamespace, SWARM_NAMESPACE],
    [wud.swarmServiceName, SWARM_SERVICE_NAME],
    [wud.swarmServiceId, SWARM_SERVICE_ID],
    [wud.swarmNodeId, SWARM_NODE_ID],
  ];
  return checks.every(([wudValue, key]) => {
    if (wudValue === undefined) return true;
    const dockerValue = dockerLabels[key];
    return dockerValue == null || dockerValue === wudValue;
  });
}

function observedTargets(rows: readonly WudRuntimeRow[]) {
  const compose = new Map<string, Set<string | null>>();
  const swarm = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!isValidIdentifier(row.watcher)) continue;
    if (row.project && row.service) {
      const key = JSON.stringify([row.watcher, row.project]);
      const paths = compose.get(key) ?? new Set<string | null>();
      paths.add(row.composePath && !row.composePathInvalid ? row.composePath : null);
      compose.set(key, paths);
    }
    if (row.swarmNamespace && row.swarmServiceName) {
      const prefix = row.swarmNamespace + '_';
      if (row.swarmServiceName.startsWith(prefix) && row.swarmServiceName.length > prefix.length) {
        const watchers = swarm.get(row.swarmNamespace) ?? new Set<string>();
        watchers.add(row.watcher);
        swarm.set(row.swarmNamespace, watchers);
      }
    }
  }
  return { compose, swarm };
}

export function portainerGitScopeFingerprint(stacks: readonly PortainerTrackedStack[]): string {
  const normalized = [...stacks]
    .sort((left, right) => left.id.localeCompare(right.id, 'en'))
    .map(({ id, repositoryId, remoteUrl, branch, composePath }) => {
      const parsed = parseGitRemoteKey(remoteUrl);
      return [id, repositoryId, parsed ? serializeGitRemoteKey(parsed) : remoteUrl, branch, composePath];
    });
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function authorityMismatchReasons(
  authority: PortainerDerivedAuthority,
  input: {
    connectionRevision: string;
    wud: { sourceId: string; snapshotId: string } | null;
    gitScopeFingerprint: string;
    now: Date;
  },
): PortainerAuthorityInvalidationReason[] {
  const reasons: PortainerAuthorityInvalidationReason[] = [];
  if (authority.connectionRevision !== input.connectionRevision) reasons.push('connection_changed');
  if (input.wud && authority.wudSourceId !== input.wud.sourceId) reasons.push('wud_source_changed');
  if (input.wud && authority.wudSnapshotId !== input.wud.snapshotId) reasons.push('wud_snapshot_changed');
  if (authority.gitScopeFingerprint !== input.gitScopeFingerprint) reasons.push('git_scope_changed');
  const expiresAt = Date.parse(authority.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= input.now.getTime()) reasons.push('expired');
  return reasons;
}

export function evaluatePortainerAuthorityFreshness(input: {
  connectionRevision: string;
  lastError: 'auth' | 'unavailable' | null;
  derivedAuthority: PortainerDerivedAuthority | null;
  wud: { sourceId: string; snapshotId: string; stale: boolean } | null;
  gitScopeFingerprint: string;
  now: Date;
}): { active: boolean; reasons: PortainerAuthorityInvalidationReason[] } {
  const reasons: PortainerAuthorityInvalidationReason[] = [];
  if (!input.wud) reasons.push('no_wud_connection');
  else if (input.wud.stale) reasons.push('wud_snapshot_stale');
  if (input.lastError !== null) reasons.push('read_error');
  if (!input.derivedAuthority) {
    reasons.push('never_refreshed');
  } else {
    reasons.push(...authorityMismatchReasons(input.derivedAuthority, input));
  }
  return { active: reasons.length === 0, reasons };
}

/**
 * Combines manual reconciliation rules with active, fresh Portainer-derived claims
 * strictly in memory for report-only evaluation. Never mutates or overwrites manual rules.
 */
export function mergePortainerDerivedRules(
  manualRules: WudReconciliationRules,
  derivedAuthority: PortainerDerivedAuthority | null,
): WudReconciliationRules {
  if (!derivedAuthority || (!derivedAuthority.destinations.length && !derivedAuthority.clusters.length)) {
    return manualRules;
  }
  const manualClusterWatchers = new Set(manualRules.clusters.flatMap(({ watchers }) => watchers));
  const manualClusterNames = new Set(manualRules.clusters.map(({ name }) => name));
  const derivedClusters = derivedAuthority.clusters.filter(
    (cluster) =>
      !manualClusterNames.has(cluster.name) &&
      cluster.watchers.length > 0 &&
      cluster.watchers.every((watcher) => !manualClusterWatchers.has(watcher)),
  );
  return {
    checkouts: manualRules.checkouts,
    destinations: [
      ...manualRules.destinations,
      ...derivedAuthority.destinations.map((dest) => ({
        repositoryId: dest.repositoryId,
        branch: dest.branch,
        composePath: dest.composePath,
        watcher: dest.watcher,
        kind: dest.kind,
        project: dest.project,
        authority: dest.authority,
        gitEvidence: dest.gitEvidence,
      })),
    ],
    clusters: [...manualRules.clusters, ...derivedClusters],
  };
}

function buildTrackedStackIndex(stacks: readonly PortainerTrackedStack[]): TrackedStackIndex {
  const remoteKeys = new Set<string>();
  const refsByRemote = new Map<string, Set<string>>();
  const stacksByScope = new Map<string, PortainerTrackedStack[]>();
  for (const stack of stacks) {
    const parsed = parseGitRemoteKey(stack.remoteUrl);
    if (!parsed) continue;
    const remoteKey = serializeGitRemoteKey(parsed);
    remoteKeys.add(remoteKey);
    const refs = refsByRemote.get(remoteKey) ?? new Set<string>();
    refs.add(`refs/heads/${stack.branch}`);
    refsByRemote.set(remoteKey, refs);
    const scopeKey = JSON.stringify([remoteKey, `refs/heads/${stack.branch}`, stack.composePath]);
    const list = stacksByScope.get(scopeKey) ?? [];
    list.push(stack);
    stacksByScope.set(scopeKey, list);
  }
  return { remoteKeys, refsByRemote, stacksByScope };
}

function matchTrackedStack(
  row: Record<string, unknown>,
  primary: RawGitScope,
  expectedRefs: ReadonlySet<string>,
  index: TrackedStackIndex,
): { stack: PortainerTrackedStack } | { reason: PortainerRejectionReason } {
  const refStatus = referenceState(primary.ref, expectedRefs);
  if (refStatus === 'missing') return { reason: 'missing_reference' };
  if (refStatus === 'invalid') return { reason: 'invalid_reference' };
  if (refStatus === 'different') return { reason: 'different_reference' };
  if (!isPortainerRepoPath(primary.configFilePath) || row.EntryPoint !== primary.configFilePath)
    return { reason: 'missing_or_different_entrypoint' };
  const candidates =
    index.stacksByScope.get(JSON.stringify([primary.remoteKey, primary.ref, primary.configFilePath])) ?? [];
  if (candidates.length === 0) return { reason: 'missing_or_different_entrypoint' };
  if (candidates.length > 1) return { reason: 'ambiguous_tracked_source' };
  return { stack: candidates[0]! };
}

function admitPortainerStack(
  rawRow: unknown,
  index: TrackedStackIndex,
  wudCapturedAtSeconds: number,
): { admitted: AdmittedPortainerStack } | { rejected: PortainerRejectionReason } {
  const row = asObject(rawRow);
  const { configured, deployed } = extractGitScope(row);
  const primary = deployed.remoteKey ? deployed : configured;
  const expectedRefs = (primary.remoteKey && index.refsByRemote.get(primary.remoteKey)) || new Set<string>();
  const configuredRef = referenceState(configured.ref, expectedRefs);
  const deployedRef = referenceState(deployed.ref, expectedRefs);

  if (configured.remoteKey && deployed.remoteKey && !scopesEqual(configured, deployed)) {
    const reason = differingScopeReason(configured, deployed, configuredRef, deployedRef);
    return { rejected: refineRejectionReason(row, reason, deployed) };
  }
  if (!primary.remoteKey) {
    return { rejected: refineRejectionReason(row, 'missing_git_provenance', deployed) };
  }
  if (!index.remoteKeys.has(primary.remoteKey)) {
    return { rejected: 'different_repository' };
  }
  const matched = matchTrackedStack(row, primary, expectedRefs, index);
  if ('reason' in matched) {
    return { rejected: refineRejectionReason(row, matched.reason, deployed) };
  }
  const endpointId = row.EndpointId;
  const project = row.Name;
  const stackType = row.Type;
  if (!isPositiveInt32(endpointId) || !isValidIdentifier(project) || (stackType !== 1 && stackType !== 2)) {
    return { rejected: 'missing_or_unsupported_target' };
  }
  if (changedAfterCapture(row, wudCapturedAtSeconds)) {
    return { rejected: 'changed_after_capture' };
  }
  if (row.Status !== 1 || hasAdditionalFiles(row)) {
    return { rejected: 'inactive_or_overrides' };
  }
  const kind = stackType === 2 ? 'compose' : 'swarm';
  return {
    admitted: {
      stack: matched.stack,
      kind,
      endpointId,
      project,
      portainerStackId: isPositiveInt32(row.Id) ? row.Id : undefined,
      gitEvidence: deployed.remoteKey ? 'deployed_scope_record' : 'configured_scope_record',
      projectPath:
        kind === 'compose' && typeof row.ProjectPath === 'string' && isWudCheckoutPath(row.ProjectPath)
          ? row.ProjectPath
          : undefined,
      swarmId: kind === 'swarm' && isValidIdentifier(row.SwarmId) ? row.SwarmId : undefined,
    },
  };
}

function recordDockerError(readCounts: PortainerReadCounts, error: PortainerDockerReadError): void {
  if (error === 'access_unavailable') readCounts.accessUnavailable++;
  else if (error === 'http_error') readCounts.httpError++;
  else if (error === 'read_failed') readCounts.readFailed++;
  else readCounts.unsupportedResponse++;
}

async function readEndpointContainers(
  endpointId: number,
  containerIds: readonly string[],
  dockerReader: PortainerDockerReader,
  readCounts: PortainerReadCounts,
  signal?: AbortSignal,
): Promise<Map<string, Record<string, unknown>[]>> {
  const matched = new Map<string, Record<string, unknown>[]>();
  for (let start = 0; start < containerIds.length; start += PORTAINER_CONTAINER_BATCH) {
    signal?.throwIfAborted();
    const batch = containerIds.slice(start, start + PORTAINER_CONTAINER_BATCH);
    const result = await dockerReader.readDockerContainers(endpointId, batch, signal);
    if (!result.ok) {
      recordDockerError(readCounts, result.error);
      // Fail-closed: discard all matches for this endpoint if any batch fails.
      return new Map();
    }
    readCounts.readsCompleted++;
    const requested = new Set(batch);
    for (const rawContainer of result.data) {
      const container = asObject(rawContainer);
      const id = container.Id;
      if (typeof id === 'string' && isDockerContainerId(id) && requested.has(id)) {
        const list = matched.get(id) ?? [];
        list.push(asObject(container.Labels));
        matched.set(id, list);
      }
    }
  }
  return matched;
}

function recordMatchedContainerLabels(
  endpointId: number,
  matched: Map<string, Record<string, unknown>[]>,
  byContainerId: Map<string, WudRuntimeRow[]>,
  out: RuntimeCorroborationResult,
): void {
  for (const [id, dockerLabelSets] of matched) {
    for (const wudRow of byContainerId.get(id) ?? []) {
      if (dockerLabelSets.some((labels) => !sameRuntimeLabels(wudRow, labels))) {
        out.labelConflicts.add(wudRow.watcher);
        continue;
      }
      const endpointsForWatcher = out.watcherEndpoints.get(wudRow.watcher) ?? new Set<number>();
      endpointsForWatcher.add(endpointId);
      out.watcherEndpoints.set(wudRow.watcher, endpointsForWatcher);
      for (const labels of dockerLabelSets) {
        if (!hasSwarmEvidenceInDockerLabels(labels) && !hasSwarmEvidenceInRow(wudRow)) continue;
        const node = labels[SWARM_NODE_ID];
        if (isValidIdentifier(node)) {
          const tasks = out.endpointSwarmTasks.get(endpointId) ?? new Set<string>();
          tasks.add(JSON.stringify([wudRow.watcher, node]));
          out.endpointSwarmTasks.set(endpointId, tasks);
        }
      }
    }
  }
}

async function corroborateRuntimeWatchers(
  candidateEndpoints: readonly number[],
  byContainerId: Map<string, WudRuntimeRow[]>,
  dockerReader: PortainerDockerReader,
  readCounts: PortainerReadCounts,
  signal?: AbortSignal,
): Promise<RuntimeCorroborationResult> {
  const out: RuntimeCorroborationResult = {
    watcherEndpoints: new Map(),
    endpointSwarmTasks: new Map(),
    labelConflicts: new Set(),
  };
  if (candidateEndpoints.length === 0) return out;
  if (
    byContainerId.size === 0 ||
    byContainerId.size > PORTAINER_MAX_CONTAINER_IDS ||
    candidateEndpoints.length > PORTAINER_MAX_ENDPOINTS
  ) {
    readCounts.runtimeReadLimitOrMissingIds++;
    return out;
  }
  const containerIds = [...byContainerId.keys()].sort((a, b) => a.localeCompare(b, 'en'));
  const results = await readConcurrently(candidateEndpoints, ENDPOINT_CONCURRENCY, async (endpointId) => ({
    endpointId,
    matched: await readEndpointContainers(endpointId, containerIds, dockerReader, readCounts, signal),
  }));
  for (const { endpointId, matched } of results) {
    recordMatchedContainerLabels(endpointId, matched, byContainerId, out);
  }
  return out;
}

async function corroborateEndpointSwarm(
  endpointId: number,
  observedTasks: readonly [string, string][],
  dockerReader: PortainerDockerReader,
  readCounts: PortainerReadCounts,
  out: SwarmCorroborationResult,
  signal?: AbortSignal,
): Promise<void> {
  const infoResult = await dockerReader.readDockerInfo(endpointId, signal);
  if (!infoResult.ok) {
    recordDockerError(readCounts, infoResult.error);
    readCounts.managerMembershipUnavailable++;
    return;
  }
  readCounts.readsCompleted++;
  const swarmInfo = asObject(infoResult.data.Swarm);
  const clusterId = asObject(swarmInfo.Cluster).ID;
  if (
    swarmInfo.LocalNodeState !== 'active' ||
    swarmInfo.ControlAvailable !== true ||
    !isValidIdentifier(clusterId)
  ) {
    readCounts.managerMembershipUnavailable++;
    return;
  }
  const nodes = new Set<string>();
  if (isValidIdentifier(swarmInfo.NodeID)) nodes.add(swarmInfo.NodeID);
  if (observedTasks.some(([, node]) => !nodes.has(node))) {
    const nodesResult = await dockerReader.readDockerNodes(endpointId, signal);
    if (nodesResult.ok) {
      readCounts.readsCompleted++;
      for (const rawNode of nodesResult.data) {
        const nodeId = asObject(rawNode).ID;
        if (isValidIdentifier(nodeId)) nodes.add(nodeId);
      }
    } else {
      recordDockerError(readCounts, nodesResult.error);
    }
  }
  for (const [watcher, node] of observedTasks) {
    if (!nodes.has(node)) continue;
    const clusters = out.membershipsByWatcher.get(watcher) ?? new Set<string>();
    clusters.add(clusterId);
    out.membershipsByWatcher.set(watcher, clusters);
    const proven = out.provenNodesByWatcher.get(watcher) ?? new Set<string>();
    proven.add(node);
    out.provenNodesByWatcher.set(watcher, proven);
  }
}

async function corroborateSwarmClusters(
  wudRows: readonly WudRuntimeRow[],
  endpointSwarmTasks: Map<number, Set<string>>,
  dockerReader: PortainerDockerReader,
  readCounts: PortainerReadCounts,
  signal?: AbortSignal,
): Promise<SwarmCorroborationResult> {
  const out: SwarmCorroborationResult = {
    wantedNodesByWatcher: new Map(),
    provenNodesByWatcher: new Map(),
    membershipsByWatcher: new Map(),
  };
  for (const row of wudRows) {
    if (isValidIdentifier(row.watcher) && isValidIdentifier(row.swarmNodeId)) {
      const set = out.wantedNodesByWatcher.get(row.watcher) ?? new Set<string>();
      set.add(row.swarmNodeId);
      out.wantedNodesByWatcher.set(row.watcher, set);
    }
  }
  const entries = [...endpointSwarmTasks.entries()];
  for (const [, taskKeys] of entries) {
    for (const key of taskKeys) {
      const [watcher, node] = JSON.parse(key) as [string, string];
      const wanted = out.wantedNodesByWatcher.get(watcher) ?? new Set<string>();
      wanted.add(node);
      out.wantedNodesByWatcher.set(watcher, wanted);
    }
  }
  await readConcurrently(entries, ENDPOINT_CONCURRENCY, async ([endpointId, taskKeys]) => {
    signal?.throwIfAborted();
    const observedTasks = [...taskKeys].map((key) => JSON.parse(key) as [string, string]);
    await corroborateEndpointSwarm(endpointId, observedTasks, dockerReader, readCounts, out, signal);
  });
  return out;
}

function finalizeWatcherAssignments(
  allWatchers: ReadonlySet<string>,
  swarmWatchers: ReadonlySet<string>,
  runtime: RuntimeCorroborationResult,
  swarm: SwarmCorroborationResult,
) {
  const watchersByEndpoint = new Map<number, string[]>();
  const watchersByCluster = new Map<string, string[]>();
  const watcherStates: PortainerIdentityDiagnostics['watcherStates'] = [];
  const clusterStates: PortainerIdentityDiagnostics['clusterStates'] = [];

  for (const watcher of [...allWatchers].sort((a, b) => a.localeCompare(b, 'en'))) {
    const choices = [...(runtime.watcherEndpoints.get(watcher) ?? [])].sort((a, b) => a - b);
    let state: PortainerWatcherScopeState = 'unresolved';
    let endpointId: number | undefined;
    if (runtime.labelConflicts.has(watcher)) {
      state = 'conflicting_runtime_labels';
    } else if (choices.length > 1) {
      state = 'multiple_environments';
    } else if (choices.length === 1) {
      state = 'full_container_id';
      endpointId = choices[0]!;
      const list = watchersByEndpoint.get(endpointId) ?? [];
      list.push(watcher);
      watchersByEndpoint.set(endpointId, list);
    }
    watcherStates.push({ watcher, state, ...(endpointId !== undefined ? { endpointId } : {}) });

    if (!swarmWatchers.has(watcher)) continue;
    const claimed = [...(swarm.membershipsByWatcher.get(watcher) ?? [])].sort((a, b) =>
      a.localeCompare(b, 'en'),
    );
    const wanted = swarm.wantedNodesByWatcher.get(watcher) ?? new Set<string>();
    const proven = swarm.provenNodesByWatcher.get(watcher) ?? new Set<string>();
    const allNodesProven = wanted.size > 0 && [...wanted].every((node) => proven.has(node));
    let clusterState: PortainerClusterScopeState = 'unresolved';
    let cluster: string | undefined;
    if (runtime.labelConflicts.has(watcher) || claimed.length > 1) {
      clusterState = 'conflicting_membership';
    } else if (claimed.length === 1 && allNodesProven) {
      clusterState = 'manager_node_membership';
      cluster = claimed[0]!;
      const list = watchersByCluster.get(cluster) ?? [];
      list.push(watcher);
      watchersByCluster.set(cluster, list);
    }
    clusterStates.push({ watcher, state: clusterState, ...(cluster ? { cluster } : {}) });
  }
  return { watchersByEndpoint, watchersByCluster, watcherStates, clusterStates };
}

function buildDerivedDestinations(
  admitted: readonly AdmittedPortainerStack[],
  watchersByEndpoint: Map<number, string[]>,
  watchersByCluster: Map<string, string[]>,
  observed: ReturnType<typeof observedTargets>,
  reject: (reason: PortainerRejectionReason) => void,
): PortainerDerivedDestination[] {
  const destinationMap = new Map<string, PortainerDerivedDestination>();
  const add = (dest: PortainerDerivedDestination) => {
    const key = JSON.stringify([
      dest.repositoryId,
      dest.branch,
      dest.composePath,
      dest.watcher,
      dest.kind,
      dest.project,
    ]);
    if (!destinationMap.has(key)) destinationMap.set(key, dest);
  };

  for (const item of admitted) {
    if (item.kind === 'compose') {
      const watchers = watchersByEndpoint.get(item.endpointId) ?? [];
      if (watchers.length !== 1 || !item.projectPath) {
        reject('watcher_uncorroborated');
        continue;
      }
      const watcher = watchers[0]!;
      const observedPaths = observed.compose.get(JSON.stringify([watcher, item.project]));
      const expectedPath = `${item.projectPath}/${item.stack.composePath}`;
      if (observedPaths?.size === 1 && observedPaths.has(expectedPath)) {
        add({
          repositoryId: item.stack.repositoryId,
          branch: item.stack.branch,
          composePath: item.stack.composePath,
          watcher,
          kind: 'compose',
          project: item.project,
          authority: 'portainer_workspace',
          gitEvidence: item.gitEvidence,
          endpointId: item.endpointId,
          ...(item.portainerStackId !== undefined ? { portainerStackId: item.portainerStackId } : {}),
        });
      } else {
        reject(observedPaths ? 'captured_path_conflict' : 'watcher_uncorroborated');
      }
      continue;
    }
    const clusterWatchers = item.swarmId ? watchersByCluster.get(item.swarmId) : undefined;
    const observedWatchers = observed.swarm.get(item.project);
    const members = clusterWatchers?.filter((watcher) => observedWatchers?.has(watcher)) ?? [];
    if (!members.length) {
      reject('swarm_cluster_uncorroborated');
      continue;
    }
    for (const watcher of members) {
      add({
        repositoryId: item.stack.repositoryId,
        branch: item.stack.branch,
        composePath: item.stack.composePath,
        watcher,
        kind: 'swarm',
        project: item.project,
        authority: 'portainer_workspace',
        gitEvidence: item.gitEvidence,
        endpointId: item.endpointId,
        ...(item.portainerStackId !== undefined ? { portainerStackId: item.portainerStackId } : {}),
      });
    }
  }
  return [...destinationMap.values()];
}

export async function derivePortainerWorkspaceIdentity(input: {
  connectionRevision: string;
  wudSourceId: string;
  wudSnapshotId: string;
  wudCapturedAt: Date;
  wudSnapshot: StoredWudSnapshot;
  stacks: readonly PortainerTrackedStack[];
  portainerStacks: readonly unknown[];
  dockerReader: PortainerDockerReader;
  now: Date;
  signal?: AbortSignal;
}): Promise<PortainerDerivedAuthority> {
  const { stacks, portainerStacks, dockerReader, now, wudCapturedAt, signal } = input;
  if (portainerStacks.length > PORTAINER_MAX_STACKS) {
    throw new Error('Portainer returned more stacks than the supported bound.');
  }

  const gitScopeFingerprint = portainerGitScopeFingerprint(stacks);
  const stackIndex = buildTrackedStackIndex(stacks);
  const rejectedCounts: Partial<Record<PortainerRejectionReason, number>> = {};
  const reject = (reason: PortainerRejectionReason) => {
    rejectedCounts[reason] = (rejectedCounts[reason] ?? 0) + 1;
  };

  const wudCapturedAtSeconds = Math.floor(wudCapturedAt.getTime() / 1000);
  const admitted: AdmittedPortainerStack[] = [];
  for (const rawRow of portainerStacks) {
    const decision = admitPortainerStack(rawRow, stackIndex, wudCapturedAtSeconds);
    if ('admitted' in decision) admitted.push(decision.admitted);
    else reject(decision.rejected);
  }

  const candidateEndpoints = [...new Set(admitted.map((item) => item.endpointId))].sort((a, b) => a - b);
  const wudRows = snapshotRuntimeRows(input.wudSnapshot);
  const readCounts: PortainerReadCounts = {
    readsCompleted: 0,
    accessUnavailable: 0,
    httpError: 0,
    readFailed: 0,
    unsupportedResponse: 0,
    managerMembershipUnavailable: 0,
    runtimeReadLimitOrMissingIds: 0,
  };

  const byContainerId = new Map<string, WudRuntimeRow[]>();
  const allWatchers = new Set<string>();
  const swarmWatchers = new Set<string>();
  for (const row of wudRows) {
    if (!isValidIdentifier(row.watcher)) continue;
    allWatchers.add(row.watcher);
    if (hasSwarmEvidenceInRow(row)) swarmWatchers.add(row.watcher);
    if (row.containerId && isDockerContainerId(row.containerId)) {
      const group = byContainerId.get(row.containerId) ?? [];
      group.push(row);
      byContainerId.set(row.containerId, group);
    }
  }

  const runtime = await corroborateRuntimeWatchers(
    candidateEndpoints,
    byContainerId,
    dockerReader,
    readCounts,
    signal,
  );
  const swarm = await corroborateSwarmClusters(
    wudRows,
    runtime.endpointSwarmTasks,
    dockerReader,
    readCounts,
    signal,
  );
  const { watchersByEndpoint, watchersByCluster, watcherStates, clusterStates } = finalizeWatcherAssignments(
    allWatchers,
    swarmWatchers,
    runtime,
    swarm,
  );
  const destinations = buildDerivedDestinations(
    admitted,
    watchersByEndpoint,
    watchersByCluster,
    observedTargets(wudRows),
    reject,
  );
  const clusters = [...watchersByCluster.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([name, watchers]) => ({ name, watchers }));

  const composeDestinations = destinations.filter((d) => d.kind === 'compose');
  const swarmDestinations = destinations.filter((d) => d.kind === 'swarm');

  return {
    version: 1,
    connectionRevision: input.connectionRevision,
    wudSourceId: input.wudSourceId,
    wudSnapshotId: input.wudSnapshotId,
    gitScopeFingerprint,
    refreshedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PORTAINER_AUTHORITY_TTL_MS).toISOString(),
    destinations,
    clusters,
    diagnostics: {
      totalPortainerStacks: portainerStacks.length,
      admittedPortainerStacks: admitted.length,
      derivedComposeClaims: composeDestinations.length,
      derivedDeployedRecordClaims: composeDestinations.filter(
        (d) => d.gitEvidence === 'deployed_scope_record',
      ).length,
      derivedConfiguredRecordClaims: composeDestinations.filter(
        (d) => d.gitEvidence === 'configured_scope_record',
      ).length,
      derivedSwarmClaims: swarmDestinations.length,
      derivedSwarmClusters: clusters.length,
      candidateEndpoints: candidateEndpoints.length,
      watcherStates,
      clusterStates,
      readCounts,
      rejectedCounts,
    },
  };
}
