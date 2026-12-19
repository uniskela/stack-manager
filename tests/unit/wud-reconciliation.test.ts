import { describe, expect, it } from 'vitest';
import { summarizeWudInventory, summarizeWudSnapshot } from '@/server/application/wud-reconciliation';
import { normalizeWudSnapshot } from '@/server/providers/wud/client';
import { inspectStackImages, matchImageUpdates } from '@/shared/image-updates';
import { matchableWudObservations } from '@/shared/wud-snapshot';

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
      { ...details, watcher: 'host-c', labels: {}, updateKind: { kind: 'digest' } },
      { ...details, updateAvailable: undefined },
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
    const images = matchImageUpdates(source, binding, matchableWudObservations(snapshot), now, false);
    const inventory = [
      { stackId: 'wiki', stackName: 'Wiki', binding, sourceStatus: 'ready' as const, images },
    ];
    const report = summarizeWudSnapshot(snapshot, inventory);
    expect(report).toMatchObject({
      complete: true,
      total: 11,
      reportedUpdates: 9,
      digestReports: 2,
      unknownUpdateState: 2,
    });
    expect(report.outcomes).toEqual([
      { outcome: 'available', observations: 2, updates: 2 },
      { outcome: 'digest', observations: 1, updates: 1 },
      { outcome: 'drift', observations: 1, updates: 1 },
      { outcome: 'unsupported', observations: 1, updates: 1 },
      { outcome: 'service_outside_source', observations: 1, updates: 1 },
      { outcome: 'not_newer', observations: 1, updates: 1 },
      { outcome: 'unlinked_project', observations: 1, updates: 1 },
      { outcome: 'missing_compose_identity', observations: 1, updates: 1 },
      { outcome: 'invalid_update_result', observations: 1, updates: 0 },
      { outcome: 'invalid_row', observations: 1, updates: 0 },
    ]);
    expect(summarizeWudInventory(inventory)).toEqual({
      suggestions: 1,
      linkedServices: 6,
      missingServices: 1,
    });
  });

  it('keeps legacy observations usable and identifies incomplete accounting until refresh', () => {
    const legacy = matchableWudObservations(normalizeWudSnapshot([details]));
    expect(matchableWudObservations(legacy)).toEqual(legacy);
    expect(summarizeWudSnapshot(legacy, [])).toMatchObject({ complete: false, total: 1, reportedUpdates: 1 });
  });
});
