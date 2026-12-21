import { describe, expect, it } from 'vitest';
import { summarizeWudInventory, summarizeWudSnapshot } from '@/server/application/wud-reconciliation';
import { normalizeWudSnapshot } from '@/server/providers/wud/client';
import {
  discoverWudMappings,
  inspectStackImages,
  matchImageUpdates,
  type WudObservation,
} from '@/shared/image-updates';
import { wudServiceEvidence } from '@/shared/wud-snapshot';

const now = new Date('2026-12-18T00:00:00.000Z');
const binding = { watcher: 'host-a', project: 'wiki' };
const details = {
  watcher: binding.watcher,
  labels: { 'com.docker.compose.project': binding.project, 'com.docker.compose.service': 'web' },
  image: { registry: { url: 'docker.io' }, name: 'library/nginx', tag: { value: '1.26' } },
  updateAvailable: true,
  result: { tag: '1.27' },
  checkedAt: now.toISOString(),
};

function serviceRow(service: string, overrides: Partial<typeof details> = {}) {
  return { ...details, ...overrides, labels: { ...details.labels, 'com.docker.compose.service': service } };
}

describe('WUD snapshot accounting', () => {
  it('accounts for every observation and keeps source services and replicas in distinct totals', () => {
    const snapshot = normalizeWudSnapshot([
      details,
      details,
      { ...serviceRow('digest', { result: { tag: '1.26' } }), updateKind: { kind: 'digest' } },
      serviceRow('drift'),
      serviceRow('unsupported'),
      serviceRow('removed'),
      serviceRow('older', { result: { tag: '1.25' } }),
      { ...details, watcher: 'host-b' },
      {
        ...details,
        watcher: 'host-c',
        labels: {},
        updateKind: { kind: 'digest' },
        result: { tag: 'invalid tag' },
      },
      { ...serviceRow('bad-result'), updateAvailable: undefined },
      null,
    ]);
    const source = inspectStackImages(
      'services:\n' +
        '  web: {image: nginx:1.26}\n' +
        '  digest: {image: nginx:1.26}\n' +
        '  drift: {image: nginx:1.25}\n' +
        '  unsupported: {image: "nginx:${VERSION}"}\n' +
        '  older: {image: nginx:1.26}\n' +
        '  missing: {image: nginx:1.26}\n',
    )!;
    const images = matchImageUpdates(source, binding, wudServiceEvidence(snapshot), now, false);
    const inventory = [
      {
        stackId: 'wiki',
        stackName: 'Wiki',
        binding,
        bindingHeld: false,
        bindingRevision: 'wiki-revision',
        sourceStatus: 'ready' as const,
        images,
      },
    ];
    const report = summarizeWudSnapshot(snapshot, inventory);
    expect(report).toMatchObject({
      complete: true,
      total: 11,
      reportedUpdates: 9,
      digestReports: 2,
      unknownUpdateState: 2,
      additionalIssues: [{ issue: 'invalid_update_result', observations: 1 }],
    });
    expect(report.outcomes).toMatchObject([
      { outcome: 'available', observations: 2, updates: 2 },
      { outcome: 'digest', observations: 1, updates: 1 },
      { outcome: 'drift', observations: 1, updates: 1 },
      { outcome: 'unsupported', observations: 1, updates: 1 },
      { outcome: 'service_outside_source', observations: 1, updates: 1 },
      { outcome: 'not_newer', observations: 1, updates: 1 },
      { outcome: 'unlinked_project', observations: 1, updates: 1 },
      {
        outcome: 'missing_compose_identity',
        observations: 1,
        updates: 1,
        examples: ['host-c · index.docker.io/library/nginx'],
      },
      { outcome: 'invalid_update_result', observations: 1, updates: 0 },
      { outcome: 'invalid_row', observations: 1, updates: 0 },
    ]);
    expect(summarizeWudInventory(inventory)).toEqual({
      suggestions: 1,
      linkedServices: 6,
      missingServices: 1,
    });
  });

  it.each([
    ['result', { result: { tag: 'malformed tag' } }],
    ['installed tag', { image: { ...details.image, tag: { value: 'malformed tag' } } }],
  ])(
    'uses known identity when the %s is unusable and withholds a misleading alternate host',
    (_, invalid) => {
      const evidence = wudServiceEvidence(
        normalizeWudSnapshot([
          { ...details, ...invalid },
          { ...details, watcher: 'host-b' },
        ]),
      );
      const images = inspectStackImages('services:\n  web: {image: nginx:1.26}\n')!;
      expect(matchImageUpdates(images, binding, evidence, now, false)).toEqual([
        { name: 'web', image: 'nginx:1.26', status: 'error', candidateTag: null },
      ]);
      expect(
        discoverWudMappings([{ stackId: 'source', stackName: 'Wiki', images }], [], evidence, now, 'source'),
      ).toMatchObject({
        suggestions: [],
        choiceIssue: 'competing_project',
        withheld: [{ ...binding, issue: 'observation_unusable' }],
        choices: [{ watcher: 'host-b', project: 'wiki', matchedServices: ['web'] }],
      });
    },
  );

  it('limits examples while accounting for the entire multi-host snapshot', () => {
    const snapshot = normalizeWudSnapshot(
      Array.from({ length: 106 }, (_, index) => ({
        ...details,
        watcher: `host-${index}`,
        labels: {},
        updateAvailable: index < 39,
      })),
    );
    const report = summarizeWudSnapshot(snapshot, []);
    expect(report).toMatchObject({ complete: true, total: 106, reportedUpdates: 39 });
    expect(report.outcomes).toMatchObject([
      { outcome: 'missing_compose_identity', observations: 106, updates: 39 },
    ]);
    expect(report.outcomes[0]?.examples).toHaveLength(3);
  });

  it('keeps legacy observations usable and identifies incomplete accounting until refresh', () => {
    const legacy = wudServiceEvidence(normalizeWudSnapshot([details])).filter(
      (row): row is WudObservation => !('unusable' in row),
    );
    expect(wudServiceEvidence(legacy)).toEqual(legacy);
    expect(summarizeWudSnapshot(legacy, [])).toMatchObject({ complete: false, total: 1, reportedUpdates: 1 });
  });
});
