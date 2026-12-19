import type { StackImageUpdate, WudBinding, WudObservation } from '@/shared/image-updates';
import type { StoredWudSnapshot, WudObservationOutcome, WudObservationReport } from '@/shared/wud-snapshot';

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
  const outcomes = new Map<WudObservationOutcome, { observations: number; updates: number }>();
  let reportedUpdates = 0;
  let digestReports = 0;
  let unknownUpdateState = 0;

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

  function count(outcome: WudObservationOutcome, available: boolean | null, digestOnly: boolean) {
    const bucket = outcomes.get(outcome) ?? { observations: 0, updates: 0 };
    bucket.observations++;
    if (available) {
      bucket.updates++;
      reportedUpdates++;
      if (digestOnly) digestReports++;
    }
    if (available === null) unknownUpdateState++;
    outcomes.set(outcome, bucket);
  }

  const legacy = Array.isArray(snapshot);
  if (legacy) {
    for (const row of snapshot) count(classify(row), row.available, row.digestOnly);
  } else {
    for (const row of snapshot.rows) {
      if ('observation' in row) {
        const observation = row.observation;
        count(classify(observation), observation.available, observation.digestOnly);
      } else {
        count(row.issues[0] ?? 'invalid_row', row.available, row.digestOnly);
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
