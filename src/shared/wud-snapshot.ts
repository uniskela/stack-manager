import type { ImageUpdateStatus, WudBinding, WudObservation } from './image-updates';

export type WudIntakeIssue =
  | 'invalid_row'
  | 'invalid_watcher'
  | 'missing_compose_identity'
  | 'invalid_compose_identity'
  | 'unsupported_image'
  | 'invalid_update_result';

type WudPartialObservation = {
  issues: WudIntakeIssue[];
  available: boolean | null;
  digestOnly: boolean;
  watcher?: string;
  compose?: Pick<WudBinding, 'project'> & { service: string };
  swarm?: { namespace: string; serviceName: string };
  image?: Pick<WudObservation, 'repository' | 'installedTag' | 'installedDigest'>;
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
  outcomes: Array<{ outcome: WudObservationOutcome; observations: number; updates: number }>;
}

export function matchableWudObservations(snapshot: StoredWudSnapshot): WudObservation[] {
  return Array.isArray(snapshot)
    ? snapshot
    : snapshot.rows.flatMap((row) => ('observation' in row ? [row.observation] : []));
}
