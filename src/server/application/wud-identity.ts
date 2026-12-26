import type { PortainerAuthoritySource, PortainerGitEvidence } from '@/shared/portainer-identity';
import type {
  WudOrchestrator,
  WudReconciliationReport,
  WudReconciliationRules,
  WudSourceScope,
  WudTargetSummary,
} from '@/shared/wud-reconciliation';
import { hasConflictingComposeIdentity, type StoredWudSnapshot } from '@/shared/wud-snapshot';

export interface WudIdentitySource extends WudSourceScope {
  stackId: string;
  stackName: string;
  services: { name: string; repository: string }[] | null;
  binding: {
    watcher: string;
    project: string;
    sourceId: string | null;
    sourceCurrent: boolean;
    provenance?: 'legacy' | 'confirmed' | 'pilot' | null;
  } | null;
  suppressed: boolean;
}

interface EvidenceRow {
  kind: WudOrchestrator;
  watcher: string;
  project: string;
  service: string;
  repository?: string;
  composePath?: string;
  available: boolean;
  conflict?: boolean;
  badPath?: boolean;
  serviceId?: string;
}

interface Target {
  kind: WudOrchestrator;
  project: string;
  watchers: Set<string>;
  cluster?: string;
  paths: Set<string>;
  services: Map<string, Set<string>>;
  swarmServices: Map<string, string>;
  reportedUpdates: number;
  conflict: boolean;
  badPath: boolean;
}

type StackReport = WudReconciliationReport['stacks'][number];
type Edge = { target: Target; summary: WudTargetSummary; strong: boolean; ruledOut: boolean };

function observations(snapshot: StoredWudSnapshot) {
  return Array.isArray(snapshot) ? snapshot.map((observation) => ({ observation })) : snapshot.rows;
}

function evidence(row: ReturnType<typeof observations>[number]): EvidenceRow | null {
  if ('observation' in row) {
    const value = row.observation;
    return {
      kind: 'compose',
      watcher: value.watcher,
      project: value.project,
      service: value.service,
      repository: value.repository,
      composePath: value.identity?.composePath,
      available: value.available,
      conflict: hasConflictingComposeIdentity(value, value.identity),
      badPath: value.identity?.composePathInvalid,
    };
  }
  if (!row.watcher) return null;
  const swarm = row.identity?.swarm ?? row.swarm;
  if (row.compose) {
    return {
      kind: 'compose',
      watcher: row.watcher,
      project: row.compose.project,
      service: row.compose.service,
      repository: row.image?.repository,
      composePath: row.identity?.composePath,
      available: row.available === true,
      conflict: hasConflictingComposeIdentity(
        { ...row.compose, watcher: row.watcher },
        { ...row.identity, swarm },
      ),
      badPath: row.identity?.composePathInvalid,
    };
  }
  if (!swarm) {
    const namespace = row.identity?.swarmNamespace;
    return namespace
      ? {
          kind: 'swarm',
          watcher: row.watcher,
          project: namespace,
          service: '',
          available: row.available === true,
          conflict: true,
        }
      : null;
  }
  const prefix = swarm.namespace + '_';
  if (!swarm.serviceName.startsWith(prefix) || swarm.serviceName.length === prefix.length)
    return {
      kind: 'swarm',
      watcher: row.watcher,
      project: swarm.namespace,
      service: '',
      available: row.available === true,
      conflict: true,
    };
  return {
    kind: 'swarm',
    watcher: row.watcher,
    project: swarm.namespace,
    service: swarm.serviceName.slice(prefix.length),
    repository: row.image?.repository,
    available: row.available === true,
    serviceId: swarm.serviceId,
  };
}

export function observedWudIdentityWatchers(snapshot: StoredWudSnapshot) {
  const checkouts = new Set<string>();
  const swarm = new Set<string>();
  for (const row of observations(snapshot)) {
    const entry = evidence(row);
    if (!entry || entry.conflict) continue;
    if (entry.kind === 'swarm') swarm.add(entry.watcher);
    else if (entry.composePath && !entry.badPath) checkouts.add(entry.watcher);
  }
  const compareWatchers = (left: string, right: string) => left.localeCompare(right, 'en');
  return {
    checkoutWatchers: [...checkouts].sort(compareWatchers),
    swarmWatchers: [...swarm].sort(compareWatchers),
  };
}

function scopeKey(kind: WudOrchestrator, watcher: string, project: string, cluster?: string) {
  return JSON.stringify([kind, cluster ? ['cluster', cluster] : ['watcher', watcher], project]);
}

function addObservation(target: Target, entry: EvidenceRow) {
  target.watchers.add(entry.watcher);
  if (entry.serviceId) {
    const observedId = target.swarmServices.get(entry.service);
    if (observedId && observedId !== entry.serviceId) target.conflict = true;
    else target.swarmServices.set(entry.service, entry.serviceId);
  }
  target.conflict ||= entry.conflict === true;
  target.badPath ||= entry.badPath === true;
  if (entry.composePath) target.paths.add(entry.composePath);
  const repositories = target.services.get(entry.service) ?? new Set<string>();
  if (entry.repository) repositories.add(entry.repository);
  target.services.set(entry.service, repositories);
  if (entry.available) target.reportedUpdates++;
}

function targetsFromSnapshot(snapshot: StoredWudSnapshot, rules: WudReconciliationRules) {
  const clusterByWatcher = new Map(
    rules.clusters.flatMap(({ name, watchers }) => watchers.map((watcher) => [watcher, name] as const)),
  );
  const targets = new Map<string, Target>();
  const rows = observations(snapshot);
  let unresolved = 0;
  for (const row of rows) {
    const entry = evidence(row);
    if (!entry) {
      unresolved++;
      continue;
    }
    if (entry.conflict) unresolved++;
    const cluster = entry.kind === 'swarm' ? clusterByWatcher.get(entry.watcher) : undefined;
    const key = scopeKey(entry.kind, entry.watcher, entry.project, cluster);
    let target = targets.get(key);
    if (!target) {
      target = {
        kind: entry.kind,
        project: entry.project,
        watchers: new Set(),
        cluster,
        paths: new Set(),
        services: new Map(),
        swarmServices: new Map(),
        reportedUpdates: 0,
        conflict: false,
        badPath: false,
      };
      targets.set(key, target);
    }
    addObservation(target, entry);
  }
  return { targets, unresolved, total: rows.length };
}

function serviceKey(name: string, repository: string) {
  return name + ':' + repository;
}

function indexServices(targets: Iterable<Target>) {
  const index = new Map<string, Target[]>();
  for (const target of targets) {
    for (const [name, repositories] of target.services) {
      for (const repository of repositories) {
        const key = serviceKey(name, repository);
        const group = index.get(key) ?? [];
        group.push(target);
        index.set(key, group);
      }
    }
  }
  return index;
}

function isSameSource(a: WudSourceScope, b: WudSourceScope): boolean {
  return a.repositoryId === b.repositoryId && a.branch === b.branch && a.composePath === b.composePath;
}

function targetClaims(
  target: Target,
  rules: WudReconciliationRules,
): {
  scope: WudSourceScope;
  kind: 'destination' | 'checkout';
  checkout?: number;
  authority?: PortainerAuthoritySource;
  gitEvidence?: PortainerGitEvidence;
}[] {
  const destinations = rules.destinations
    .filter(
      (rule) =>
        rule.kind === target.kind && rule.project === target.project && target.watchers.has(rule.watcher),
    )
    .map(({ authority, gitEvidence, ...scope }) => ({
      scope,
      kind: 'destination' as const,
      ...(authority ? { authority } : {}),
      ...(gitEvidence ? { gitEvidence } : {}),
    }));
  const [path] = target.paths;
  if (target.paths.size !== 1 || !path || target.badPath) return destinations;
  const checkouts = rules.checkouts.flatMap((rule, checkout) => {
    if (!target.watchers.has(rule.watcher) || !path.startsWith(rule.root + '/')) return [];
    const scope = {
      repositoryId: rule.repositoryId,
      branch: rule.branch,
      composePath: path.slice(rule.root.length + 1),
    };
    return [{ scope, kind: 'checkout' as const, checkout }];
  });
  return [...destinations, ...checkouts];
}

function candidates(source: WudIdentitySource, index: Map<string, Target[]>, rules: WudReconciliationRules) {
  const counts = new Map<Target, number>();
  for (const image of source.services ?? []) {
    for (const target of index.get(serviceKey(image.name, image.repository)) ?? [])
      counts.set(target, (counts.get(target) ?? 0) + 1);
  }
  return Array.from(counts, ([target, matchedServices]): Edge => {
    const claims = targetClaims(target, rules);
    // Prefer manual rules over derived authority when both agree on the exact same Git source.
    const matching =
      claims.find(({ scope, authority }) => !authority && isSameSource(scope, source)) ??
      claims.find(({ scope }) => isSameSource(scope, source));
    const firstClaim = claims[0];
    const consistent =
      firstClaim &&
      !target.conflict &&
      !target.badPath &&
      target.paths.size <= 1 &&
      claims.every(({ scope }) => isSameSource(scope, firstClaim.scope));
    const strong =
      !!matching &&
      !target.conflict &&
      !target.badPath &&
      claims.every(({ scope }) => isSameSource(scope, source)) &&
      target.paths.size <= 1 &&
      Array.from(target.services.values()).every((repositories) => repositories.size <= 1);
    const [watcher] = target.watchers;
    return {
      target,
      strong,
      ruledOut: !!consistent && !matching,
      summary: {
        kind: target.kind,
        project: target.project,
        ...(target.cluster ? { cluster: target.cluster } : { watcher }),
        matchedServices,
        reportedUpdates: target.reportedUpdates,
        evidence: matching?.kind ?? 'service_images',
        ...(matching?.authority ? { authority: matching.authority } : {}),
        ...(matching?.gitEvidence ? { gitEvidence: matching.gitEvidence } : {}),
      },
    };
  }).sort(
    (a, b) =>
      Number(b.strong) - Number(a.strong) ||
      b.summary.matchedServices - a.summary.matchedServices ||
      JSON.stringify(a.summary).localeCompare(JSON.stringify(b.summary)),
  );
}

function savedTarget(source: WudIdentitySource, targets: Map<string, Target>) {
  const binding = source.binding;
  return binding && targets.get(scopeKey('compose', binding.watcher, binding.project));
}

type MatchDecision = Pick<StackReport, 'status' | 'reason'>;

function confirmedDecision(
  source: WudIdentitySource,
  binding: NonNullable<WudIdentitySource['binding']>,
  sourceId: string,
  targets: Map<string, Target>,
  rules: WudReconciliationRules,
): MatchDecision {
  if (binding.sourceId !== sourceId) return { status: 'hold', reason: 'connection_changed' };
  if (!binding.sourceCurrent) return { status: 'hold', reason: 'source_changed' };
  if (!source.services) return { status: 'hold', reason: 'source_unavailable' };
  const saved = savedTarget(source, targets);
  if (!saved) return { status: 'hold', reason: 'target_missing' };
  if (conflictsWithSavedScope(saved, source, rules))
    return { status: 'hold', reason: 'conflicting_evidence' };
  return binding.provenance === 'pilot'
    ? { status: 'hold', reason: 'pilot_confirmation' }
    : { status: 'confirmed' };
}

function decide(
  source: WudIdentitySource,
  edges: Edge[],
  context: {
    sourceId: string;
    targets: Map<string, Target>;
    rules: WudReconciliationRules;
    claimed: Set<Target>;
    viableClaims: Map<Target, number>;
  },
): MatchDecision {
  if (source.binding)
    return confirmedDecision(source, source.binding, context.sourceId, context.targets, context.rules);
  if (source.suppressed) return { status: 'suppressed', reason: 'suppressed' };
  if (!source.services) return { status: 'unmatched', reason: 'source_unavailable' };
  if (!edges.length) return { status: 'unmatched', reason: 'no_match' };
  const strong = edges.filter((edge) => edge.strong);
  if (strong.length > 1) return { status: 'review', reason: 'multiple_targets' };
  const leading = strong[0];
  if (leading) {
    if (edges.some((edge) => edge !== leading && !edge.ruledOut))
      return { status: 'review', reason: 'multiple_targets' };
    if (context.claimed.has(leading.target)) return { status: 'review', reason: 'claimed' };
    if (context.viableClaims.get(leading.target) !== 1)
      return { status: 'review', reason: 'multiple_stacks' };
    return { status: 'predicted', reason: leading.summary.evidence };
  }
  if (
    edges.some(
      ({ summary, target }) => summary.evidence !== 'service_images' || target.conflict || target.badPath,
    )
  ) {
    return { status: 'review', reason: 'conflicting_evidence' };
  }
  return { status: 'review', reason: edges.length > 1 ? 'multiple_targets' : 'service_images' };
}

export function evaluateWudIdentity(
  sourceId: string,
  snapshot: StoredWudSnapshot,
  sourceStacks: WudIdentitySource[],
  rules: WudReconciliationRules,
  now: Date,
  onComposePrediction?: (stackId: string, watcher: string, project: string, checkouts: number[]) => void,
): WudReconciliationReport {
  const { targets, unresolved, total } = targetsFromSnapshot(snapshot, rules);
  const index = indexServices(targets.values());
  const claimed = new Set(
    sourceStacks.flatMap((source) => {
      const target = savedTarget(source, targets);
      return target && source.binding?.sourceId === sourceId ? [target] : [];
    }),
  );
  const allEdges = sourceStacks.map((source) => ({ source, edges: candidates(source, index, rules) }));
  const viableClaims = new Map<Target, number>();
  for (const { edges } of allEdges) {
    for (const edge of edges) {
      if (!edge.ruledOut) viableClaims.set(edge.target, (viableClaims.get(edge.target) ?? 0) + 1);
    }
  }

  return {
    evaluatedAt: now.toISOString(),
    observations: total,
    unresolvedObservations: unresolved,
    stacks: allEdges.map(({ source, edges }) => {
      const decision = decide(source, edges, { sourceId, targets, rules, claimed, viableClaims });
      const leading = edges[0];
      if (
        onComposePrediction &&
        decision.status === 'predicted' &&
        leading?.strong &&
        leading.summary.kind === 'compose' &&
        leading.summary.watcher
      ) {
        const checkouts = targetClaims(leading.target, rules).flatMap((claim) =>
          claim.checkout !== undefined && isSameSource(claim.scope, source) ? [claim.checkout] : [],
        );
        onComposePrediction(source.stackId, leading.summary.watcher, leading.summary.project, checkouts);
      }
      return {
        stackId: source.stackId,
        stackName: source.stackName,
        ...decision,
        targets: edges.slice(0, 12).map((edge) => edge.summary),
        targetCount: edges.length,
      };
    }),
  };
}

function conflictsWithSavedScope(target: Target, source: WudSourceScope, rules: WudReconciliationRules) {
  return (
    target.conflict ||
    target.paths.size > 1 ||
    (target.badPath && rules.checkouts.some(({ watcher }) => target.watchers.has(watcher))) ||
    targetClaims(target, rules).some(({ scope }) => !isSameSource(scope, source))
  );
}

export function savedComposeConflicts(snapshot: StoredWudSnapshot, rules: WudReconciliationRules) {
  const { targets } = targetsFromSnapshot(snapshot, rules);
  return (binding: { watcher: string; project: string }, source: WudSourceScope) => {
    const target = targets.get(scopeKey('compose', binding.watcher, binding.project));
    return !!target && conflictsWithSavedScope(target, source, rules);
  };
}
