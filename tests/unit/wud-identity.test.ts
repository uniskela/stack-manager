import { describe, expect, it } from 'vitest';
import { evaluateWudIdentity, type WudIdentitySource } from '@/server/application/wud-identity';
import { summarizeWudSnapshot } from '@/server/application/wud-reconciliation';
import { emptyWudRules, type WudReconciliationRules } from '@/shared/wud-reconciliation';
import { multiHostWudSnapshot } from '../support/wud-multi-host';

const now = new Date('2026-11-01T10:00:00Z');
const scope = { repositoryId: 'repository-a', branch: 'main', composePath: 'web/compose.yaml' };
const otherScope = { ...scope, composePath: 'second/compose.yaml' };
const swarmScope = { ...scope, composePath: 'metrics/compose.yaml' };
const service = { name: 'web_app', repository: 'index.docker.io/library/nginx' };
const source = (stackId: string, given: Partial<WudIdentitySource> = {}): WudIdentitySource => ({
  ...scope,
  stackId,
  stackName: stackId,
  services: [service],
  binding: null,
  suppressed: false,
  ...given,
});
const snapshot = multiHostWudSnapshot();

describe('WUD deployment identity', () => {
  it('accounts for every observation and gives each reported update one outcome', () => {
    const report = summarizeWudSnapshot(snapshot, []);
    expect(report).toMatchObject({ total: 106, reportedUpdates: 39, digestReports: 5 });
    expect(report.outcomes.reduce((count, outcome) => count + outcome.observations, 0)).toBe(106);
    expect(report.outcomes.reduce((count, outcome) => count + outcome.updates, 0)).toBe(39);
    expect(report.outcomes).toContainEqual(
      expect.objectContaining({ outcome: 'swarm_report_only', observations: 2 }),
    );
  });

  it('groups Swarm replicas only with a configured cluster and preserves exact names', () => {
    const swarmOnly = { rows: snapshot.rows.slice(2, 4) };
    const stack = source('metrics', swarmScope);
    const rules: WudReconciliationRules = {
      ...emptyWudRules,
      destinations: [{ ...swarmScope, watcher: 'host-a', kind: 'swarm', project: 'metrics_stack' }],
      clusters: [{ name: 'cluster-a', watchers: ['host-a', 'host-c'] }],
    };
    const separate = evaluateWudIdentity('source-a', swarmOnly, [stack], { ...rules, clusters: [] }, now);
    expect(separate.stacks[0]).toMatchObject({
      status: 'review',
      reason: 'multiple_targets',
      targetCount: 2,
    });
    const grouped = evaluateWudIdentity('source-a', swarmOnly, [stack], rules, now);
    expect(grouped.stacks[0]).toMatchObject({
      status: 'predicted',
      reason: 'destination',
      targetCount: 1,
      targets: [
        {
          kind: 'swarm',
          project: 'metrics_stack',
          cluster: 'cluster-a',
          matchedServices: 1,
          reportedUpdates: 2,
        },
      ],
    });
  });

  it('keeps a same-name watcher ambiguous until trusted evidence resolves it', () => {
    const compose = { rows: snapshot.rows.slice(0, 2) };
    const rules: WudReconciliationRules = {
      ...emptyWudRules,
      checkouts: [
        { repositoryId: scope.repositoryId, branch: 'main', watcher: 'host-a', root: '/synthetic/checkout' },
      ],
    };
    const stack = source('web');
    expect(evaluateWudIdentity('source-a', compose, [stack], rules, now).stacks[0]).toMatchObject({
      status: 'review',
      reason: 'multiple_targets',
    });
    rules.destinations = [{ ...otherScope, watcher: 'host-b', kind: 'compose', project: 'web' }];
    const report = evaluateWudIdentity('source-a', compose, [stack, source('web-b', otherScope)], rules, now);
    expect(report.stacks.map(({ status, reason }) => [status, reason])).toEqual([
      ['predicted', 'checkout'],
      ['predicted', 'destination'],
    ]);
    expect(JSON.stringify(report)).not.toContain('/synthetic');
  });

  it('retains saved choices and holds conflicting or obsolete identity', () => {
    const rows = snapshot.rows.slice(0, 1);
    const good = rows[0];
    if (!good || !('observation' in good)) throw new Error('Fixture is missing a Compose row.');
    rows.push({ observation: { ...good.observation, identity: { swarmIncomplete: true } } });
    const binding = { watcher: 'host-a', project: 'web', sourceId: 'source-a', sourceCurrent: true };
    const statuses = (id: string, stack: WudIdentitySource) =>
      evaluateWudIdentity(id, { rows }, [stack], emptyWudRules, now).stacks[0];
    expect(statuses('source-a', source('web', { binding }))).toMatchObject({
      status: 'hold',
      reason: 'conflicting_evidence',
    });
    expect(statuses('source-b', source('web', { binding }))).toMatchObject({
      status: 'hold',
      reason: 'connection_changed',
    });
    expect(
      statuses('source-a', source('web', { binding: { ...binding, sourceCurrent: false } })),
    ).toMatchObject({ status: 'hold', reason: 'source_changed' });
    expect(statuses('source-a', source('web', { suppressed: true }))).toMatchObject({ status: 'suppressed' });
  });
});
