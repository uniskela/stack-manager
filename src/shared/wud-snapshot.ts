import type { ImageUpdateStatus, WudBinding, WudObservation, WudServiceEvidence } from './image-updates';

const DOCKER_CONTAINER_ID = /^[a-f0-9]{64}$/;

export function isDockerContainerId(value: string): boolean {
  return DOCKER_CONTAINER_ID.test(value);
}

export interface WudIdentityLabels {
  containerId?: string;
  composePath?: string;
  composePathInvalid?: true;
  swarm?: { namespace: string; serviceName: string; serviceId?: string };
  swarmNamespace?: string;
  swarmNodeId?: string;
  swarmIncomplete?: true;
}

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
  swarm?: NonNullable<WudIdentityLabels['swarm']>;
  identity?: WudIdentityLabels;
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
  | 'swarm_report_only'
  | 'identity_conflict'
  | 'binding_held'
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

export function hasConflictingComposeIdentity(
  binding: WudBinding & { service: string },
  labels?: WudIdentityLabels,
) {
  const swarm = labels?.swarm;
  return (
    labels?.swarmIncomplete === true ||
    (swarm !== undefined &&
      (swarm.namespace !== binding.project || swarm.serviceName !== `${binding.project}_${binding.service}`))
  );
}

export function wudServiceEvidence(snapshot: StoredWudSnapshot): WudServiceEvidence[] {
  const rows = Array.isArray(snapshot) ? snapshot.map((observation) => ({ observation })) : snapshot.rows;
  return rows.flatMap((row): WudServiceEvidence[] => {
    if ('observation' in row) {
      const { observation } = row;
      if (!hasConflictingComposeIdentity(observation, observation.identity)) return [observation];
      const { watcher, project, service, repository } = observation;
      return [{ watcher, project, service, repository, unusable: true }];
    }
    if (!row.watcher || !row.compose) return [];
    return [{ watcher: row.watcher, ...row.compose, repository: row.image?.repository, unusable: true }];
  });
}
