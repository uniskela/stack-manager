import { describe, expect, it } from 'vitest';
import { normalizeWudSnapshot, WudClient, wudBaseUrl } from '@/server/providers/wud/client';
import { wudServiceEvidence } from '@/shared/wud-snapshot';

const sample = {
  id: 'fixture-id',
  watcher: 'local',
  labels: {
    'com.docker.compose.project': 'wiki',
    'com.docker.compose.service': 'web',
    'arbitrary.label': 'discard-this-value',
  },
  image: { registry: { url: 'https://registry-1.docker.io' }, name: 'library/nginx', tag: { value: '1.26' } },
  checkedAt: '2026-11-23T07:00:00Z',
  updateAvailable: true,
  result: { tag: '1.27' },
};

describe('WUD response handling', () => {
  it('retains only normalized fields needed to compare a Compose service', () => {
    expect(wudServiceEvidence(normalizeWudSnapshot([sample]))).toEqual([
      {
        watcher: 'local',
        project: 'wiki',
        service: 'web',
        repository: 'index.docker.io/library/nginx',
        installedTag: '1.26',
        installedDigest: null,
        checkedAt: '2026-11-23T07:00:00.000Z',
        available: true,
        candidateTag: '1.27',
        digestOnly: false,
        failed: false,
      },
    ]);
  });

  it('accounts for rejected rows without trusting their metadata or losing a known WUD update', () => {
    const swarm = {
      ...sample,
      labels: {
        'com.docker.stack.namespace': 'example',
        'com.docker.swarm.service.name': 'example_web',
        'arbitrary.label': 'discard-this-value',
      },
      updateKind: { kind: 'digest' },
    };
    const snapshot = normalizeWudSnapshot([
      swarm,
      { ...sample, result: { tag: 'invalid tag' } },
      { ...sample, image: { ...sample.image, registry: { url: 'not a registry' } } },
      { ...sample, updateAvailable: 'unknown' },
      { ...sample, watcher: 'invalid watcher' },
      { ...sample, labels: { ...sample.labels, 'com.docker.compose.project': 'bad project' } },
      null,
    ]);
    const evidence = wudServiceEvidence(snapshot);
    expect(evidence).toHaveLength(3);
    expect(evidence.every((row) => 'unusable' in row)).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('discard-this-value');
    expect(snapshot.rows).toMatchObject([
      {
        issues: ['missing_compose_identity'],
        available: true,
        digestOnly: true,
        swarm: { namespace: 'example', serviceName: 'example_web' },
        image: { repository: 'index.docker.io/library/nginx', installedTag: '1.26' },
      },
      { issues: ['invalid_update_result'], available: true },
      { issues: ['unsupported_image'], available: true },
      { issues: ['invalid_update_result'], available: null },
      { issues: ['invalid_watcher'], available: true },
      { issues: ['invalid_compose_identity'], available: true },
      { issues: ['invalid_row'], available: null },
    ]);
  });

  it('retains validated 64-hex containerId and swarmNodeId while discarding malformed values', () => {
    const validId = 'a'.repeat(64);
    const swarmId = 'b'.repeat(64);
    const snapshot = normalizeWudSnapshot([
      {
        ...sample,
        id: validId,
        labels: {
          ...sample.labels,
          'com.docker.compose.project.config_files': '/data/compose/10/compose.yaml',
        },
      },
      {
        ...sample,
        id: swarmId,
        labels: {
          'com.docker.stack.namespace': 'auth',
          'com.docker.swarm.service.name': 'auth_server',
          'com.docker.swarm.service.id': 'svc123',
          'com.docker.swarm.node.id': 'node-manager-1',
        },
      },
      {
        ...sample,
        id: 'NOT-A-VALID-64-CHAR-HEX-ID',
        labels: {
          ...sample.labels,
          'com.docker.swarm.node.id': 'bad node id with spaces',
        },
      },
    ]);
    expect(snapshot.rows[0]).toMatchObject({
      observation: {
        identity: {
          containerId: validId,
          composePath: '/data/compose/10/compose.yaml',
        },
      },
    });
    expect(snapshot.rows[1]).toMatchObject({
      issues: ['missing_compose_identity'],
      identity: {
        containerId: swarmId,
        swarmNodeId: 'node-manager-1',
        swarm: { namespace: 'auth', serviceName: 'auth_server', serviceId: 'svc123' },
      },
    });
    expect(snapshot.rows[2]).toMatchObject({
      observation: { project: 'wiki' },
    });
    expect('observation' in snapshot.rows[2]! && snapshot.rows[2].observation.identity).toBeUndefined();
  });

  it('rejects a single object in place of a snapshot', () => {
    expect(() => normalizeWudSnapshot(sample)).toThrow('invalid');
  });

  it('removes trailing slashes from a WUD URL while preserving its prefix', () => {
    expect(wudBaseUrl('https://wud.example')).toBe('https://wud.example');
    expect(wudBaseUrl('https://wud.example/proxy//wud%2F///')).toBe('https://wud.example/proxy//wud%2F');
  });

  it('permits a private HTTPS endpoint only under explicit network policy', async () => {
    const resolver = async () => ['192.168.11.22'];
    await expect(
      new WudClient({ allowPrivateNetworks: false, resolver }).read('https://wud.example', 'fixture-token'),
    ).rejects.toThrow('WUD');
  });

  it.each([
    'https://wud.example?token=no',
    'https://username@wud.example',
    'http://wud.example',
    'https://wud.example#fragment',
  ])('rejects an invalid WUD URL before resolving it', async (url) => {
    const client = new WudClient({
      allowPrivateNetworks: true,
      resolver: async () => {
        throw new Error('DNS should not be reached');
      },
    });
    await expect(client.read(url, 'fixture-token')).rejects.toThrow('HTTPS');
  });
});
