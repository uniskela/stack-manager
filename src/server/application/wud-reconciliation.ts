import type { StackImageUpdate, WudBinding, WudObservation } from '@/shared/image-updates';
import { hasConflictingComposeIdentity } from '@/shared/wud-snapshot';
import type {
  StoredWudSnapshot,
  WudIntakeIssue,
  WudObservationOutcome,
  WudObservationReport,
  WudPartialObservation,
} from '@/shared/wud-snapshot';

export interface WudStackInventory {
  stackId: string;
  stackName: string;
  binding: WudBinding | null;
  bindingHeld: boolean;
  bindingRevision: string | null;
  pilotRevision?: string;
  sourceStatus: 'ready' | 'unavailable' | 'invalid';
  images: StackImageUpdate[];
}

function targetKey({ watcher, project }: WudBinding): string {
  return watcher + ':' + project;
}

function partialOutcome(row: WudPartialObservation): WudObservationOutcome {
  const swarm = row.identity?.swarm ?? row.swarm;
  if (row.identity?.swarmIncomplete) return 'identity_conflict';
  if (
    row.watcher &&
    row.compose &&
    hasConflictingComposeIdentity({ ...row.compose, watcher: row.watcher }, { ...row.identity, swarm })
  )
    return 'identity_conflict';
  if (row.watcher && swarm && !row.compose) {
    const prefix = swarm.namespace + '_';
    if (!swarm.serviceName.startsWith(prefix) || swarm.serviceName.length === prefix.length)
      return 'identity_conflict';
    return 'swarm_report_only';
  }
  return row.issues[0] ?? 'invalid_row';
}

export function summarizeWudSnapshot(
  snapshot: StoredWudSnapshot,
  inventory: readonly WudStackInventory[],
): WudObservationReport {
  const stacks = new Map(
    inventory.flatMap((stack) =>
      stack.binding && !stack.bindingHeld
        ? [
            [
              targetKey(stack.binding),
              { ...stack, byService: new Map(stack.images.map((image) => [image.name, image])) },
            ],
          ]
        : [],
    ),
  );
  const held = new Set(
    inventory.flatMap((stack) => (stack.binding && stack.bindingHeld ? [targetKey(stack.binding)] : [])),
  );
  const outcomes = new Map<
    WudObservationOutcome,
    Omit<WudObservationReport['outcomes'][number], 'outcome'>
  >();
  let reportedUpdates = 0;
  let digestReports = 0;
  let unknownUpdateState = 0;
  const additionalIssues = new Map<WudIntakeIssue, number>();

  function classify(row: WudObservation): WudObservationOutcome {
    if (hasConflictingComposeIdentity(row, row.identity)) return 'identity_conflict';
    const stack = stacks.get(targetKey(row));
    if (!stack) return held.has(targetKey(row)) ? 'binding_held' : 'unlinked_project';
    if (stack.sourceStatus === 'unavailable') return 'source_unavailable';
    if (stack.sourceStatus === 'invalid') return 'source_invalid';
    const image = stack.byService.get(row.service);
    if (!image || image.status === 'unmatched' || image.status === 'unbound') return 'service_outside_source';
    if (image.notNewer && row.available) return 'not_newer';
    return image.status;
  }

  function count(
    outcome: WudObservationOutcome,
    available: boolean | null,
    digestOnly: boolean,
    example?: string,
  ) {
    const bucket = outcomes.get(outcome) ?? { observations: 0, updates: 0, examples: [] };
    bucket.observations++;
    if (available) {
      bucket.updates++;
      reportedUpdates++;
      if (digestOnly) digestReports++;
    }
    if (available === null) unknownUpdateState++;
    if (example && bucket.examples.length < 3 && !bucket.examples.includes(example)) {
      bucket.examples.push(example);
    }
    outcomes.set(outcome, bucket);
  }

  const legacy = Array.isArray(snapshot);
  const rows = legacy ? snapshot.map((observation) => ({ observation })) : snapshot.rows;
  for (const row of rows) {
    if ('observation' in row) {
      const observation = row.observation;
      count(
        classify(observation),
        observation.available,
        observation.digestOnly,
        [observation.watcher, observation.project, observation.service].join(' · '),
      );
      continue;
    }
    const identity = row.compose
      ? [row.compose.project, row.compose.service]
      : [row.swarm?.serviceName, row.image?.repository];
    const example = [row.watcher, ...identity].filter(Boolean).join(' · ');
    const primary = partialOutcome(row);
    count(primary, row.available, row.digestOnly, example);
    for (const issue of row.issues.filter((issue) => issue !== primary)) {
      additionalIssues.set(issue, (additionalIssues.get(issue) ?? 0) + 1);
    }
  }
  return {
    complete: !legacy,
    total: rows.length,
    reportedUpdates,
    digestReports,
    unknownUpdateState,
    outcomes: Array.from(outcomes, ([outcome, counts]) => ({ outcome, ...counts })),
    additionalIssues: Array.from(additionalIssues, ([issue, observations]) => ({ issue, observations })),
  };
}

export function summarizeWudInventory(inventory: readonly WudStackInventory[]) {
  let suggestions = 0;
  let linkedServices = 0;
  let missingServices = 0;
  for (const stack of inventory) {
    if (stack.bindingHeld) continue;
    for (const { status } of stack.images) {
      linkedServices++;
      if (status === 'available') suggestions++;
      if (status === 'unmatched') missingServices++;
    }
  }
  return { suggestions, linkedServices, missingServices };
}
