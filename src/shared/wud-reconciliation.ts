import type {
  PortainerAuthoritySource,
  PortainerGitEvidence,
  PortainerIdentityView,
} from './portainer-identity';

export type WudOrchestrator = 'compose' | 'swarm';

export interface WudSourceScope {
  repositoryId: string;
  branch: string;
  composePath: string;
}

export interface WudReconciliationRules {
  destinations: (WudSourceScope & {
    watcher: string;
    kind: WudOrchestrator;
    project: string;
    authority?: PortainerAuthoritySource;
    gitEvidence?: PortainerGitEvidence;
  })[];
  checkouts: { repositoryId: string; branch: string; watcher: string; root: string }[];
  clusters: { name: string; watchers: string[] }[];
}

export type WudRuleChange =
  | { kind: 'checkout'; index: number | null; value: WudReconciliationRules['checkouts'][number] | null }
  | { kind: 'cluster'; index: number | null; value: WudReconciliationRules['clusters'][number] | null };

export type WudRuleDraft = {
  expectedRevision: string;
  expectedRulesRevision: string | null;
} & ({ change: WudRuleChange } | { rules: WudReconciliationRules });

export interface WudIdentitySetup {
  revision: string;
  rulesRevision: string | null;
  checkoutWatchers: string[];
  swarmWatchers: string[];
  gitScopes: { repositoryId: string; name: string; branch: string }[];
  checkouts: Omit<WudReconciliationRules['checkouts'][number], 'root'>[];
  clusters: WudReconciliationRules['clusters'];
}

export type WudStackDecision = WudReconciliationReport['stacks'][number];

export interface WudRulePreview {
  previewId: string;
  decisions: Array<{ before: WudStackDecision; after: WudStackDecision }>;
}

export const emptyWudRules: WudReconciliationRules = { destinations: [], checkouts: [], clusters: [] };

export function isWudCheckoutPath(path: string): boolean {
  return (
    path.length <= 512 &&
    path.startsWith('/') &&
    !/[\x00-\x1f\x7f,\\]/.test(path) &&
    path
      .slice(1)
      .split('/')
      .every((part) => part.length > 0 && part !== '.' && part !== '..')
  );
}

export type WudMatchReason =
  | 'destination'
  | 'checkout'
  | 'service_images'
  | 'claimed'
  | 'conflicting_evidence'
  | 'multiple_targets'
  | 'multiple_stacks'
  | 'connection_changed'
  | 'source_changed'
  | 'target_missing'
  | 'source_unavailable'
  | 'no_match'
  | 'suppressed'
  | 'pilot_confirmation';

export interface WudTargetSummary {
  kind: WudOrchestrator;
  project: string;
  watcher?: string;
  cluster?: string;
  matchedServices: number;
  reportedUpdates: number;
  evidence: 'destination' | 'checkout' | 'service_images';
  authority?: PortainerAuthoritySource;
  gitEvidence?: PortainerGitEvidence;
}

export interface WudReconciliationReport {
  /** Unexpected source read rejections, recorded by the reconciliation job. */
  sourceReadFailures?: number;
  evaluatedAt: string;
  observations: number;
  unresolvedObservations: number;
  stacks: Array<{
    stackId: string;
    stackName: string;
    status: 'confirmed' | 'hold' | 'predicted' | 'review' | 'unmatched' | 'suppressed';
    reason?: WudMatchReason;
    targets: WudTargetSummary[];
    targetCount: number;
  }>;
}

export interface WudReconciliationView {
  status: 'disconnected' | 'waiting' | 'pending' | 'current' | 'stale' | 'failed';
  report: WudReconciliationReport | null;
  readError: 'auth' | 'unavailable' | null;
  portainer?: PortainerIdentityView;
}
