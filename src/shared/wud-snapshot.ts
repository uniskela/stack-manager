import type { ImageUpdateStatus, WudBinding, WudObservation, WudServiceEvidence } from './image-updates';

export type WudIntakeIssue =
  | 'invalid_row'
  | 'invalid_watcher'
  | 'missing_compose_identity'
  | 'invalid_compose_identity'
  | 'unsupported_image'
  | 'invalid_update_result';

export type WudPartialObservation = {
  issues: WudIntakeIssue[];
  available: boolean | null;
  digestOnly: boolean;
  watcher?: string;
  compose?: Pick<WudBinding, 'project'> & { service: string };
  swarm?: { namespace: string; serviceName: string };
  image?: Pick<WudObservation, 'repository' | 'installedDigest'> & { installedTag: string | null };
};

export type WudSnapshotRow = { observation: WudObservation } | WudPartialObservation;

export interface WudSnapshot {
  rows: WudSnapshotRow[];
}

/** Older releases persisted only observations that passed intake. */
export type StoredWudSnapshot = WudSnapshot | WudObservation[];

export type WudObservationOutcome =
  | WudIntakeIssue
  | Exclude<ImageUpdateStatus, 'unmatched' | 'unbound'>
  | 'unlinked_project'
  | 'service_outside_source'
  | 'source_unavailable'
  | 'source_invalid'
  | 'not_newer';

export interface WudObservationReport {
  complete: boolean;
  total: number;
  reportedUpdates: number;
  digestReports: number;
  unknownUpdateState: number;
  outcomes: Array<{
    outcome: WudObservationOutcome;
    observations: number;
    updates: number;
    examples: string[];
  }>;
  additionalIssues: Array<{ issue: WudIntakeIssue; observations: number }>;
}

export function wudServiceEvidence(snapshot: StoredWudSnapshot): WudServiceEvidence[] {
  if (Array.isArray(snapshot)) return snapshot;
  return snapshot.rows.flatMap((row): WudServiceEvidence[] => {
    if ('observation' in row) return [row.observation];
    if (!row.watcher || !row.compose) return [];
    return [{ watcher: row.watcher, ...row.compose, repository: row.image?.repository, unusable: true }];
  });
}
