import type { StackImageUpdate, WudBinding, WudObservation } from '@/shared/image-updates';
import type {
  StoredWudSnapshot,
  WudIntakeIssue,
  WudObservationOutcome,
  WudObservationReport,
} from '@/shared/wud-snapshot';

export interface WudStackInventory {
  stackId: string;
  stackName: string;
  binding: WudBinding | null;
  sourceStatus: 'ready' | 'unavailable' | 'invalid';
  images: StackImageUpdate[];
}

function targetKey({ watcher, project }: WudBinding): string {
  return watcher + ':' + project;
}

export function summarizeWudSnapshot(
  snapshot: StoredWudSnapshot,
  inventory: readonly WudStackInventory[],
): WudObservationReport {
  const stacks = new Map(
    inventory.flatMap((stack) =>
      stack.binding
        ? [
            [
              targetKey(stack.binding),
              { ...stack, byService: new Map(stack.images.map((image) => [image.name, image])) },
            ],
          ]
        : [],
    ),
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
    const stack = stacks.get(targetKey(row));
    if (!stack) return 'unlinked_project';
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

  function countObservation(row: WudObservation) {
    count(classify(row), row.available, row.digestOnly, [row.watcher, row.project, row.service].join(' · '));
  }

  const legacy = Array.isArray(snapshot);
  if (legacy) {
    for (const row of snapshot) countObservation(row);
  } else {
    for (const row of snapshot.rows) {
      if ('observation' in row) {
        countObservation(row.observation);
      } else {
        const identity = row.compose
          ? [row.compose.project, row.compose.service]
          : [row.swarm?.serviceName, row.image?.repository];
        const example = [row.watcher, ...identity].filter(Boolean).join(' · ');
        count(row.issues[0] ?? 'invalid_row', row.available, row.digestOnly, example);
        for (const issue of row.issues.slice(1)) {
          additionalIssues.set(issue, (additionalIssues.get(issue) ?? 0) + 1);
        }
      }
    }
  }
  return {
    complete: !legacy,
    total: legacy ? snapshot.length : snapshot.rows.length,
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
    for (const { status } of stack.images) {
      linkedServices++;
      if (status === 'available') suggestions++;
      if (status === 'unmatched') missingServices++;
    }
  }
  return { suggestions, linkedServices, missingServices };
}
