import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  derivePortainerWorkspaceIdentity,
  evaluatePortainerAuthorityFreshness,
  mergePortainerDerivedRules,
  PORTAINER_AUTHORITY_TTL_MS,
  portainerGitScopeFingerprint,
  type PortainerTrackedStack,
} from '@/server/application/portainer-identity-derivation';
import { evaluateWudIdentity } from '@/server/application/wud-identity';
import {
  PORTAINER_MAX_CONTAINER_IDS,
  PORTAINER_MAX_ENDPOINTS,
  PORTAINER_MAX_STACKS,
  PortainerIdentityClient,
  portainerBaseUrl,
  type PortainerDockerReader,
} from '@/server/providers/portainer/identity-client';
import { normalizeWudSnapshot } from '@/server/providers/wud/client';
import * as httpsRead from '@/server/security/https-read';
import { isPortainerRepoPath, parseGitRemoteKey, serializeGitRemoteKey } from '@/shared/portainer-identity';
import { emptyWudRules } from '@/shared/wud-reconciliation';

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date('2026-12-26T12:00:00.000Z');
const REPO_URL = 'https://git.example.test/ops/stacks.git';
const CID_1 = '1'.repeat(64);
const CID_2 = '2'.repeat(64);
const CID_SWARM = '3'.repeat(64);

function makeStack(
  id: string,
  composePath: string,
  overrides: Partial<PortainerTrackedStack> = {},
): PortainerTrackedStack {
  return {
    id,
    repositoryId: 'repo-1',
    remoteUrl: REPO_URL,
    branch: 'main',
    composePath,
    ...overrides,
  };
}

function wudRow(input: { id: string; watcher: string; labels: Record<string, string>; imageName?: string }) {
  return {
    id: input.id,
    watcher: input.watcher,
    labels: input.labels,
    image: {
      registry: { url: 'https://registry-1.docker.io' },
      name: input.imageName ?? 'library/nginx',
      tag: { value: '1.26' },
    },
    checkedAt: NOW.toISOString(),
    updateAvailable: true,
    result: { tag: '1.27' },
  };
}

describe('Portainer URL, remote key, and SSRF policy', () => {
  it('normalizes valid HTTPS Portainer URLs and rejects unsafe inputs before DNS', async () => {
    expect(portainerBaseUrl('https://portainer.example.test///')).toBe('https://portainer.example.test');
    expect(portainerBaseUrl('https://portainer.example.test/sub/')).toBe(
      'https://portainer.example.test/sub',
    );

    const client = new PortainerIdentityClient({
      allowPrivateNetworks: true,
      resolver: async () => {
        throw new Error('DNS must not be called');
      },
    });
    for (const invalid of [
      'http://portainer.example.test',
      'https://user:pass@portainer.example.test',
      'https://portainer.example.test?token=leak',
      'https://portainer.example.test#frag',
      'https://portainer.example.test\\path',
    ]) {
      await expect(client.readStacks(invalid, 'ptr_valid_token')).rejects.toThrow('HTTPS');
    }
    await expect(client.readStacks('https://portainer.example.test', 'bad token with space')).rejects.toThrow(
      'Invalid Portainer API token',
    );
  });

  it('enforces private-network and loopback SSRF policy on stack and docker reads', async () => {
    const privateClient = new PortainerIdentityClient({
      allowPrivateNetworks: false,
      resolver: async () => ['192.168.10.20'],
    });
    await expect(
      privateClient.readStacks('https://portainer.example.test', 'ptr_valid_token'),
    ).rejects.toThrow('Portainer');

    const loopbackClient = new PortainerIdentityClient({
      allowPrivateNetworks: true,
      resolver: async () => ['127.0.0.1'],
    });
    await expect(
      loopbackClient.readStacks('https://portainer.example.test', 'ptr_valid_token'),
    ).rejects.toThrow('Portainer');

    const reader = loopbackClient.dockerReader('https://portainer.example.test', 'ptr_valid_token');
    expect(await reader.readDockerContainers(1, [CID_1])).toEqual({ ok: false, error: 'read_failed' });
    // Invalid container IDs or oversized batches fail closed before any network call.
    expect(await reader.readDockerContainers(1, ['not-64-hex'])).toEqual({ ok: false, error: 'read_failed' });
    expect(await reader.readDockerContainers(0, [CID_1])).toEqual({ ok: false, error: 'read_failed' });
    expect(
      await reader.readDockerContainers(
        1,
        Array.from({ length: 46 }, () => CID_1),
      ),
    ).toEqual({
      ok: false,
      error: 'read_failed',
    });
  });

  it('canonicalizes Git remote keys and validates Portainer repo paths', () => {
    const a = parseGitRemoteKey('https://Git.Example.Test:443/ops/stacks.git');
    const b = parseGitRemoteKey('https://git.example.test/ops/stacks/');
    expect(a).not.toBeNull();
    expect(serializeGitRemoteKey(a!)).toBe(serializeGitRemoteKey(b!));

    const sshScp = parseGitRemoteKey('git@git.example.test:ops/stacks.git');
    const sshUrl = parseGitRemoteKey('ssh://git@git.example.test:22/ops/stacks');
    expect(serializeGitRemoteKey(sshScp!)).toBe(serializeGitRemoteKey(sshUrl!));

    expect(parseGitRemoteKey('https://git.example.test/ops/stacks?foo=bar')).toBeNull();
    expect(parseGitRemoteKey('file:///etc/passwd')).toBeNull();

    expect(isPortainerRepoPath('apps/alpha/compose.yaml')).toBe(true);
    expect(isPortainerRepoPath('../escape/compose.yaml')).toBe(false);
    expect(isPortainerRepoPath('secrets/compose.yaml')).toBe(false);
    expect(isPortainerRepoPath('apps/.hidden/compose.yaml')).toBe(false);
    expect(isPortainerRepoPath('apps/alpha/.env')).toBe(false);
  });

  it('sends GET-only X-API-Key requests, maps 401/403/204, refuses redirects, and rejects invalid shapes', async () => {
    const spy = vi.spyOn(httpsRead, 'readHttps');
    const client = new PortainerIdentityClient({ allowPrivateNetworks: false });

    spy.mockResolvedValueOnce({ status: 200, body: Buffer.from('[{"Id":1}]') });
    expect(await client.readStacks('https://portainer.example.test/', 'ptr_secret')).toEqual([{ Id: 1 }]);
    expect(spy).toHaveBeenLastCalledWith(
      new URL('https://portainer.example.test/api/stacks'),
      expect.objectContaining({
        headers: { Accept: 'application/json', 'X-API-Key': 'ptr_secret' },
      }),
    );

    spy.mockResolvedValueOnce({ status: 401, body: Buffer.alloc(0) });
    await expect(client.readStacks('https://portainer.example.test', 'ptr_secret')).rejects.toMatchObject({
      code: 'portainer_auth_failed',
    });

    spy.mockResolvedValueOnce({ status: 302, body: Buffer.alloc(0) });
    await expect(client.readStacks('https://portainer.example.test', 'ptr_secret')).rejects.toMatchObject({
      code: 'portainer_unavailable',
    });

    spy.mockResolvedValueOnce({ status: 204, body: Buffer.alloc(0) });
    expect(await client.readStacks('https://portainer.example.test', 'ptr_secret')).toEqual([]);
    spy.mockResolvedValueOnce({ status: 200, body: Buffer.from('{"not":"array"}') });
    await expect(client.readStacks('https://portainer.example.test', 'ptr_secret')).rejects.toMatchObject({
      code: 'portainer_unavailable',
    });

    const reader = client.dockerReader('https://portainer.example.test', 'ptr_secret');
    spy.mockResolvedValueOnce({ status: 200, body: Buffer.from('[]') });
    expect(await reader.readDockerContainers(7, [CID_1])).toEqual({ ok: true, data: [] });
    const expectedQuery = new URLSearchParams({ all: '1', filters: JSON.stringify({ id: [CID_1] }) });
    expect(spy).toHaveBeenLastCalledWith(
      new URL(
        `https://portainer.example.test/api/endpoints/7/docker/containers/json?${expectedQuery.toString()}`,
      ),
      expect.objectContaining({ headers: { Accept: 'application/json', 'X-API-Key': 'ptr_secret' } }),
    );

    spy.mockResolvedValueOnce({ status: 301, body: Buffer.alloc(0) });
    expect(await reader.readDockerInfo(7)).toEqual({ ok: false, error: 'read_failed' });
    spy.mockResolvedValueOnce({ status: 403, body: Buffer.alloc(0) });
    expect(await reader.readDockerNodes(7)).toEqual({ ok: false, error: 'access_unavailable' });
    spy.mockResolvedValueOnce({ status: 500, body: Buffer.alloc(0) });
    expect(await reader.readDockerInfo(7)).toEqual({ ok: false, error: 'http_error' });
  });
});

describe('Portainer workspace identity derivation', () => {
  it('derives 1:1 Portainer Compose claims and advisory Swarm clusters without manual checkout rules', async () => {
    const stacks = [
      makeStack('s-alpha', 'apps/alpha/compose.yaml'),
      makeStack('s-beta', 'apps/beta/compose.yaml'),
      makeStack('s-swarm', 'swarm/auth/compose.yaml'),
    ];
    const snapshot = normalizeWudSnapshot([
      wudRow({
        id: CID_1,
        watcher: 'host-a',
        labels: {
          'com.docker.compose.project': 'alpha',
          'com.docker.compose.service': 'web',
          'com.docker.compose.project.config_files': '/data/compose/101/apps/alpha/compose.yaml',
        },
        imageName: 'library/nginx',
      }),
      wudRow({
        id: CID_2,
        watcher: 'host-a',
        labels: {
          'com.docker.compose.project': 'beta',
          'com.docker.compose.service': 'app',
          'com.docker.compose.project.config_files': '/data/compose/102/apps/beta/compose.yaml',
        },
        imageName: 'library/redis',
      }),
      wudRow({
        id: CID_SWARM,
        watcher: 'swarm-node-1',
        labels: {
          'com.docker.stack.namespace': 'auth',
          'com.docker.swarm.service.name': 'auth_server',
          'com.docker.swarm.service.id': 'svc-auth',
          'com.docker.swarm.node.id': 'node-worker-2',
        },
        imageName: 'library/postgres',
      }),
    ]);

    const portainerStacks = [
      {
        Id: 101,
        Name: 'alpha',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        EntryPoint: 'apps/alpha/compose.yaml',
        ProjectPath: '/data/compose/101',
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/alpha/compose.yaml',
        },
        CurrentDeploymentInfo: {
          RepositoryURL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/alpha/compose.yaml',
        },
      },
      {
        Id: 102,
        Name: 'beta',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        EntryPoint: 'apps/beta/compose.yaml',
        ProjectPath: '/data/compose/102',
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/beta/compose.yaml',
        },
        // No CurrentDeploymentInfo -> configured_scope_record provenance
      },
      {
        Id: 201,
        Name: 'auth',
        Type: 1,
        EndpointId: 2,
        Status: 1,
        SwarmId: 'cluster-prod-1',
        EntryPoint: 'swarm/auth/compose.yaml',
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'swarm/auth/compose.yaml',
        },
        CurrentDeploymentInfo: {
          RepositoryURL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'swarm/auth/compose.yaml',
        },
      },
    ];

    const dockerReader: PortainerDockerReader = {
      readDockerContainers: vi.fn<PortainerDockerReader['readDockerContainers']>(async (endpointId) => {
        if (endpointId === 1) {
          return {
            ok: true as const,
            data: [
              {
                Id: CID_1,
                Labels: {
                  'com.docker.compose.project': 'alpha',
                  'com.docker.compose.service': 'web',
                  'com.docker.compose.project.config_files': '/data/compose/101/apps/alpha/compose.yaml',
                },
              },
              {
                Id: CID_2,
                Labels: {
                  'com.docker.compose.project': 'beta',
                  'com.docker.compose.service': 'app',
                  'com.docker.compose.project.config_files': '/data/compose/102/apps/beta/compose.yaml',
                },
              },
            ],
          };
        }
        return {
          ok: true as const,
          data: [
            {
              Id: CID_SWARM,
              Labels: {
                'com.docker.stack.namespace': 'auth',
                'com.docker.swarm.service.name': 'auth_server',
                'com.docker.swarm.service.id': 'svc-auth',
                'com.docker.swarm.node.id': 'node-worker-2',
              },
            },
          ],
        };
      }),
      readDockerInfo: vi.fn<PortainerDockerReader['readDockerInfo']>(async () => ({
        ok: true as const,
        data: {
          Swarm: {
            LocalNodeState: 'active',
            ControlAvailable: true,
            NodeID: 'node-mgr-1',
            Cluster: { ID: 'cluster-prod-1' },
          },
        },
      })),
      readDockerNodes: vi.fn<PortainerDockerReader['readDockerNodes']>(async () => ({
        ok: true as const,
        data: [{ ID: 'node-mgr-1' }, { ID: 'node-worker-2' }],
      })),
    };

    const derived = await derivePortainerWorkspaceIdentity({
      connectionRevision: 'rev-1',
      wudSourceId: 'wud-src-1',
      wudSnapshotId: 'snap-1',
      wudCapturedAt: NOW,
      wudSnapshot: snapshot,
      stacks,
      portainerStacks,
      dockerReader,
      now: NOW,
    });

    expect(derived.diagnostics.derivedComposeClaims).toBe(2);
    expect(derived.diagnostics.derivedDeployedRecordClaims).toBe(1);
    expect(derived.diagnostics.derivedConfiguredRecordClaims).toBe(1);
    expect(derived.diagnostics.derivedSwarmClaims).toBe(1);
    expect(derived.diagnostics.derivedSwarmClusters).toBe(1);
    expect(derived.clusters).toEqual([{ name: 'cluster-prod-1', watchers: ['swarm-node-1'] }]);

    const merged = mergePortainerDerivedRules(emptyWudRules, derived);
    expect(merged.checkouts).toEqual([]);
    const report = evaluateWudIdentity(
      'wud-src-1',
      snapshot,
      [
        {
          stackId: 's-alpha',
          stackName: 'Alpha',
          repositoryId: 'repo-1',
          branch: 'main',
          composePath: 'apps/alpha/compose.yaml',
          services: [{ name: 'web', repository: 'index.docker.io/library/nginx' }],
          binding: null,
          suppressed: false,
        },
        {
          stackId: 's-beta',
          stackName: 'Beta',
          repositoryId: 'repo-1',
          branch: 'main',
          composePath: 'apps/beta/compose.yaml',
          services: [{ name: 'app', repository: 'index.docker.io/library/redis' }],
          binding: null,
          suppressed: false,
        },
        {
          stackId: 's-swarm',
          stackName: 'Auth',
          repositoryId: 'repo-1',
          branch: 'main',
          composePath: 'swarm/auth/compose.yaml',
          services: [{ name: 'server', repository: 'index.docker.io/library/postgres' }],
          binding: null,
          suppressed: false,
        },
      ],
      merged,
      NOW,
    );

    expect(report.stacks).toMatchObject([
      {
        stackId: 's-alpha',
        status: 'predicted',
        reason: 'destination',
        targets: [
          {
            kind: 'compose',
            project: 'alpha',
            watcher: 'host-a',
            authority: 'portainer_workspace',
            gitEvidence: 'deployed_scope_record',
          },
        ],
      },
      {
        stackId: 's-beta',
        status: 'predicted',
        reason: 'destination',
        targets: [
          {
            kind: 'compose',
            project: 'beta',
            watcher: 'host-a',
            authority: 'portainer_workspace',
            gitEvidence: 'configured_scope_record',
          },
        ],
      },
      {
        stackId: 's-swarm',
        status: 'predicted',
        reason: 'destination',
        targets: [
          {
            kind: 'swarm',
            project: 'auth',
            cluster: 'cluster-prod-1',
            authority: 'portainer_workspace',
            gitEvidence: 'deployed_scope_record',
          },
        ],
      },
    ]);
  });

  it('fails closed on partial batch failure, label conflicts, multiple environments, and classifies all rejections', async () => {
    const stacks = [
      makeStack('s-ok', 'apps/ok/compose.yaml'),
      makeStack('s-dup-1', 'apps/dup/compose.yaml'),
      makeStack('s-dup-2', 'apps/dup/compose.yaml', { repositoryId: 'repo-2' }),
    ];
    // 50 unique container IDs -> forces 2 batches (45 + 5)
    const ids = Array.from({ length: 50 }, (_, i) => i.toString(16).padStart(64, '0'));
    const snapshot = normalizeWudSnapshot([
      ...ids.map((id, i) =>
        wudRow({
          id,
          watcher: i === 0 ? 'host-conflict' : i === 1 ? 'host-multi' : 'host-batch-fail',
          labels: {
            'com.docker.compose.project': 'ok',
            'com.docker.compose.service': `svc-${i}`,
            'com.docker.compose.project.config_files': '/data/compose/1/apps/ok/compose.yaml',
          },
        }),
      ),
    ]);

    const portainerStacks = [
      // Valid record on endpoint 1 (will fail on batch 2)
      {
        Id: 1,
        Name: 'ok',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        EntryPoint: 'apps/ok/compose.yaml',
        ProjectPath: '/data/compose/1',
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      },
      // Valid record on endpoint 2 (shares host-multi with endpoint 3 and triggers conflict on host-conflict)
      {
        Id: 2,
        Name: 'ok',
        Type: 2,
        EndpointId: 2,
        Status: 1,
        EntryPoint: 'apps/ok/compose.yaml',
        ProjectPath: '/data/compose/2',
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      },
      {
        Id: 3,
        Name: 'ok',
        Type: 2,
        EndpointId: 3,
        Status: 1,
        EntryPoint: 'apps/ok/compose.yaml',
        ProjectPath: '/data/compose/3',
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      },
      // Rejections:
      { Id: 10, Name: 'no-git', Type: 2, EndpointId: 1, Status: 1 }, // missing_git_provenance
      {
        Id: 11,
        Name: 'partial-deployed',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        CurrentDeploymentInfo: { SourceID: 7 },
      }, // incomplete_deployed_metadata
      {
        Id: 12,
        Name: 'other-repo',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        GitConfig: {
          URL: 'https://git.example.test/other/repo.git',
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      }, // different_repository
      {
        Id: 13,
        Name: 'missing-ref',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        GitConfig: { URL: REPO_URL, ReferenceName: '', ConfigFilePath: 'apps/ok/compose.yaml' },
      }, // missing_reference
      {
        Id: 14,
        Name: 'invalid-ref',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/..bad',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      }, // invalid_reference
      {
        Id: 15,
        Name: 'diff-ref',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/develop',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      }, // different_reference
      {
        Id: 16,
        Name: 'diff-entry',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        EntryPoint: 'apps/other/compose.yaml',
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      }, // missing_or_different_entrypoint
      {
        Id: 17,
        Name: 'dup-source',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        EntryPoint: 'apps/dup/compose.yaml',
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/dup/compose.yaml',
        },
      }, // ambiguous_tracked_source
      {
        Id: 18,
        Name: 'scope-conflict',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
        CurrentDeploymentInfo: {
          RepositoryURL: REPO_URL,
          ReferenceName: 'refs/heads/release',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      }, // configured_deployed_scope_conflict
      {
        Id: 19,
        Name: 'inactive-override',
        Type: 2,
        EndpointId: 1,
        Status: 1,
        EntryPoint: 'apps/ok/compose.yaml',
        AdditionalFiles: ['override.yaml'],
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/ok/compose.yaml',
        },
      }, // inactive_or_overrides
    ];

    let ep1Calls = 0;
    const dockerReader: PortainerDockerReader = {
      readDockerContainers: vi.fn<PortainerDockerReader['readDockerContainers']>(
        async (endpointId, batch) => {
          if (endpointId === 1) {
            ep1Calls++;
            if (ep1Calls === 1) {
              return {
                ok: true as const,
                data: [
                  {
                    Id: ids[2]!,
                    Labels: {
                      'com.docker.compose.project': 'ok',
                      'com.docker.compose.service': 'svc-2',
                      'com.docker.compose.project.config_files': '/data/compose/1/apps/ok/compose.yaml',
                    },
                  },
                ],
              };
            }
            // Second batch fails -> endpoint 1 MUST discard batch 1 matches too!
            return { ok: false as const, error: 'read_failed' as const };
          }
          if (endpointId === 2) {
            return {
              ok: true as const,
              data: [
                ...(batch.includes(ids[0]!)
                  ? [{ Id: ids[0]!, Labels: { 'com.docker.compose.project': 'different-project' } }]
                  : []),
                ...(batch.includes(ids[1]!)
                  ? [
                      {
                        Id: ids[1]!,
                        Labels: {
                          'com.docker.compose.project': 'ok',
                          'com.docker.compose.service': 'svc-1',
                          'com.docker.compose.project.config_files': '/data/compose/1/apps/ok/compose.yaml',
                        },
                      },
                    ]
                  : []),
              ],
            };
          }
          return {
            ok: true as const,
            data: batch.includes(ids[1]!)
              ? [
                  {
                    Id: ids[1]!,
                    Labels: {
                      'com.docker.compose.project': 'ok',
                      'com.docker.compose.service': 'svc-1',
                      'com.docker.compose.project.config_files': '/data/compose/1/apps/ok/compose.yaml',
                    },
                  },
                ]
              : [],
          };
        },
      ),
      readDockerInfo: vi.fn<PortainerDockerReader['readDockerInfo']>(async () => ({
        ok: false as const,
        error: 'access_unavailable' as const,
      })),
      readDockerNodes: vi.fn<PortainerDockerReader['readDockerNodes']>(async () => ({
        ok: false as const,
        error: 'access_unavailable' as const,
      })),
    };

    const derived = await derivePortainerWorkspaceIdentity({
      connectionRevision: 'rev-1',
      wudSourceId: 'wud-src-1',
      wudSnapshotId: 'snap-1',
      wudCapturedAt: NOW,
      wudSnapshot: snapshot,
      stacks,
      portainerStacks,
      dockerReader,
      now: NOW,
    });

    expect(derived.destinations).toEqual([]);
    expect(derived.diagnostics.readCounts.readFailed).toBe(1);
    expect(derived.diagnostics.watcherStates).toEqual([
      { watcher: 'host-batch-fail', state: 'unresolved' },
      { watcher: 'host-conflict', state: 'conflicting_runtime_labels' },
      { watcher: 'host-multi', state: 'multiple_environments' },
    ]);
    expect(derived.diagnostics.rejectedCounts).toMatchObject({
      missing_git_provenance: 1,
      incomplete_deployed_metadata: 1,
      different_repository: 1,
      missing_reference: 1,
      invalid_reference: 1,
      different_reference: 1,
      missing_or_different_entrypoint: 1,
      ambiguous_tracked_source: 1,
      configured_deployed_scope_conflict: 1,
      inactive_or_overrides: 1,
    });
  });

  it('rejects oversized Portainer stack lists and skips docker reads when container IDs are missing', async () => {
    const noopDocker: PortainerDockerReader = {
      readDockerContainers: vi.fn<PortainerDockerReader['readDockerContainers']>(async () => ({
        ok: true as const,
        data: [],
      })),
      readDockerInfo: vi.fn<PortainerDockerReader['readDockerInfo']>(async () => ({
        ok: true as const,
        data: {},
      })),
      readDockerNodes: vi.fn<PortainerDockerReader['readDockerNodes']>(async () => ({
        ok: true as const,
        data: [],
      })),
    };

    await expect(
      derivePortainerWorkspaceIdentity({
        connectionRevision: 'rev-1',
        wudSourceId: 'src-1',
        wudSnapshotId: 'snap-1',
        wudCapturedAt: NOW,
        wudSnapshot: { rows: [] },
        stacks: [],
        portainerStacks: Array.from({ length: PORTAINER_MAX_STACKS + 1 }, () => ({})),
        dockerReader: noopDocker,
        now: NOW,
      }),
    ).rejects.toThrow('bound');

    const stacks = [makeStack('s-alpha', 'apps/alpha/compose.yaml')];
    const derived = await derivePortainerWorkspaceIdentity({
      connectionRevision: 'rev-1',
      wudSourceId: 'src-1',
      wudSnapshotId: 'snap-1',
      wudCapturedAt: NOW,
      // Legacy snapshot without containerId
      wudSnapshot: normalizeWudSnapshot([
        wudRow({
          id: 'legacy-short-id',
          watcher: 'host-a',
          labels: {
            'com.docker.compose.project': 'alpha',
            'com.docker.compose.service': 'web',
            'com.docker.compose.project.config_files': '/data/compose/101/apps/alpha/compose.yaml',
          },
        }),
      ]),
      stacks,
      portainerStacks: [
        {
          Id: 101,
          Name: 'alpha',
          Type: 2,
          EndpointId: 1,
          Status: 1,
          EntryPoint: 'apps/alpha/compose.yaml',
          ProjectPath: '/data/compose/101',
          GitConfig: {
            URL: REPO_URL,
            ReferenceName: 'refs/heads/main',
            ConfigFilePath: 'apps/alpha/compose.yaml',
          },
        },
      ],
      dockerReader: noopDocker,
      now: NOW,
    });

    expect(derived.destinations).toEqual([]);
    expect(derived.diagnostics.readCounts.runtimeReadLimitOrMissingIds).toBe(1);
    expect(noopDocker.readDockerContainers).not.toHaveBeenCalled();

    const manyEndpoints = await derivePortainerWorkspaceIdentity({
      connectionRevision: 'rev-1',
      wudSourceId: 'src-1',
      wudSnapshotId: 'snap-1',
      wudCapturedAt: NOW,
      wudSnapshot: normalizeWudSnapshot([
        wudRow({
          id: CID_1,
          watcher: 'host-a',
          labels: {
            'com.docker.compose.project': 'alpha',
            'com.docker.compose.service': 'web',
            'com.docker.compose.project.config_files': '/data/compose/1/apps/alpha/compose.yaml',
          },
        }),
      ]),
      stacks,
      portainerStacks: Array.from({ length: PORTAINER_MAX_ENDPOINTS + 1 }, (_, i) => ({
        Id: i + 1,
        Name: 'alpha',
        Type: 2,
        EndpointId: i + 1,
        Status: 1,
        EntryPoint: 'apps/alpha/compose.yaml',
        ProjectPath: `/data/compose/${i + 1}`,
        GitConfig: {
          URL: REPO_URL,
          ReferenceName: 'refs/heads/main',
          ConfigFilePath: 'apps/alpha/compose.yaml',
        },
      })),
      dockerReader: noopDocker,
      now: NOW,
    });
    expect(manyEndpoints.diagnostics.readCounts.runtimeReadLimitOrMissingIds).toBe(1);
    expect(manyEndpoints.destinations).toEqual([]);

    const tooManyIds = await derivePortainerWorkspaceIdentity({
      connectionRevision: 'rev-1',
      wudSourceId: 'src-1',
      wudSnapshotId: 'snap-1',
      wudCapturedAt: NOW,
      wudSnapshot: normalizeWudSnapshot(
        Array.from({ length: PORTAINER_MAX_CONTAINER_IDS + 1 }, (_, i) =>
          wudRow({
            id: i.toString(16).padStart(64, '0'),
            watcher: 'host-a',
            labels: {
              'com.docker.compose.project': 'alpha',
              'com.docker.compose.service': `svc-${i}`,
              'com.docker.compose.project.config_files': '/data/compose/101/apps/alpha/compose.yaml',
            },
          }),
        ),
      ),
      stacks,
      portainerStacks: [
        {
          Id: 101,
          Name: 'alpha',
          Type: 2,
          EndpointId: 1,
          Status: 1,
          EntryPoint: 'apps/alpha/compose.yaml',
          ProjectPath: '/data/compose/101',
          GitConfig: {
            URL: REPO_URL,
            ReferenceName: 'refs/heads/main',
            ConfigFilePath: 'apps/alpha/compose.yaml',
          },
        },
      ],
      dockerReader: noopDocker,
      now: NOW,
    });
    expect(tooManyIds.diagnostics.readCounts.runtimeReadLimitOrMissingIds).toBe(1);
    expect(tooManyIds.destinations).toEqual([]);
  });

  it('rejects stacks changed after WUD capture and does not poison a watcher over an unrelated multi-file Compose container', async () => {
    const stacks = [
      makeStack('s-alpha', 'apps/alpha/compose.yaml'),
      makeStack('s-changed', 'apps/changed/compose.yaml'),
    ];
    const capturedAt = new Date('2026-12-26T11:50:00.000Z');
    const capturedEpoch = Math.floor(capturedAt.getTime() / 1000);
    const snapshot = normalizeWudSnapshot([
      wudRow({
        id: CID_1,
        watcher: 'host-a',
        labels: {
          'com.docker.compose.project': 'alpha',
          'com.docker.compose.service': 'web',
          'com.docker.compose.project.config_files': '/data/compose/101/apps/alpha/compose.yaml',
        },
      }),
      wudRow({
        id: CID_2,
        watcher: 'host-a',
        labels: {
          'com.docker.compose.project': 'override-app',
          'com.docker.compose.service': 'api',
          'com.docker.compose.project.config_files': '/opt/app/compose.yaml,/opt/app/compose.override.yaml',
        },
      }),
    ]);

    const dockerReader: PortainerDockerReader = {
      readDockerContainers: vi.fn<PortainerDockerReader['readDockerContainers']>(async () => ({
        ok: true as const,
        data: [
          {
            Id: CID_1,
            Labels: {
              'com.docker.compose.project': 'alpha',
              'com.docker.compose.service': 'web',
              'com.docker.compose.project.config_files': '/data/compose/101/apps/alpha/compose.yaml',
            },
          },
          {
            Id: CID_2,
            Labels: {
              'com.docker.compose.project': 'override-app',
              'com.docker.compose.service': 'api',
              'com.docker.compose.project.config_files':
                '/opt/app/compose.yaml,/opt/app/compose.override.yaml',
            },
          },
        ],
      })),
      readDockerInfo: vi.fn<PortainerDockerReader['readDockerInfo']>(async () => ({
        ok: true as const,
        data: {},
      })),
      readDockerNodes: vi.fn<PortainerDockerReader['readDockerNodes']>(async () => ({
        ok: true as const,
        data: [],
      })),
    };

    const derived = await derivePortainerWorkspaceIdentity({
      connectionRevision: 'rev-1',
      wudSourceId: 'src-1',
      wudSnapshotId: 'snap-1',
      wudCapturedAt: capturedAt,
      wudSnapshot: snapshot,
      stacks,
      portainerStacks: [
        {
          Id: 101,
          Name: 'alpha',
          Type: 2,
          EndpointId: 1,
          Status: 1,
          UpdateDate: capturedEpoch - 60,
          EntryPoint: 'apps/alpha/compose.yaml',
          ProjectPath: '/data/compose/101',
          GitConfig: {
            URL: REPO_URL,
            ReferenceName: 'refs/heads/main',
            ConfigFilePath: 'apps/alpha/compose.yaml',
          },
        },
        {
          Id: 102,
          Name: 'changed',
          Type: 2,
          EndpointId: 1,
          Status: 1,
          UpdateDate: capturedEpoch + 600,
          EntryPoint: 'apps/changed/compose.yaml',
          ProjectPath: '/data/compose/102',
          GitConfig: {
            URL: REPO_URL,
            ReferenceName: 'refs/heads/main',
            ConfigFilePath: 'apps/changed/compose.yaml',
          },
        },
      ],
      dockerReader,
      now: NOW,
    });

    expect(derived.diagnostics.rejectedCounts.changed_after_capture).toBe(1);
    expect(derived.diagnostics.watcherStates).toEqual([
      { watcher: 'host-a', state: 'full_container_id', endpointId: 1 },
    ]);
    expect(derived.destinations).toHaveLength(1);
    expect(derived.destinations[0]).toMatchObject({
      composePath: 'apps/alpha/compose.yaml',
      watcher: 'host-a',
      project: 'alpha',
    });
  });

  it('invalidates derived authority when connection, WUD source/snapshot, Git scope, TTL or errors change', () => {
    const stacks = [makeStack('s-alpha', 'apps/alpha/compose.yaml')];
    const fp = portainerGitScopeFingerprint(stacks);
    const authority = {
      version: 1 as const,
      connectionRevision: 'rev-1',
      wudSourceId: 'src-1',
      wudSnapshotId: 'snap-1',
      gitScopeFingerprint: fp,
      refreshedAt: NOW.toISOString(),
      expiresAt: new Date(NOW.getTime() + PORTAINER_AUTHORITY_TTL_MS).toISOString(),
      destinations: [],
      clusters: [],
      diagnostics: {
        totalPortainerStacks: 0,
        admittedPortainerStacks: 0,
        derivedComposeClaims: 0,
        derivedDeployedRecordClaims: 0,
        derivedConfiguredRecordClaims: 0,
        derivedSwarmClaims: 0,
        derivedSwarmClusters: 0,
        candidateEndpoints: 0,
        watcherStates: [],
        clusterStates: [],
        readCounts: {
          readsCompleted: 0,
          accessUnavailable: 0,
          httpError: 0,
          readFailed: 0,
          unsupportedResponse: 0,
          managerMembershipUnavailable: 0,
          runtimeReadLimitOrMissingIds: 0,
        },
        rejectedCounts: {},
      },
    };

    const base = {
      connectionRevision: 'rev-1',
      lastError: null as 'auth' | 'unavailable' | null,
      derivedAuthority: authority,
      wud: { sourceId: 'src-1', snapshotId: 'snap-1', stale: false },
      gitScopeFingerprint: fp,
      now: NOW,
    };

    expect(evaluatePortainerAuthorityFreshness(base)).toEqual({ active: true, reasons: [] });
    expect(evaluatePortainerAuthorityFreshness({ ...base, connectionRevision: 'rev-2' }).reasons).toContain(
      'connection_changed',
    );
    expect(
      evaluatePortainerAuthorityFreshness({
        ...base,
        wud: { sourceId: 'src-2', snapshotId: 'snap-1', stale: false },
      }).reasons,
    ).toContain('wud_source_changed');
    expect(
      evaluatePortainerAuthorityFreshness({
        ...base,
        wud: { sourceId: 'src-1', snapshotId: 'snap-2', stale: false },
      }).reasons,
    ).toContain('wud_snapshot_changed');
    expect(
      evaluatePortainerAuthorityFreshness({
        ...base,
        gitScopeFingerprint: portainerGitScopeFingerprint([
          makeStack('s-alpha', 'apps/renamed/compose.yaml'),
        ]),
      }).reasons,
    ).toContain('git_scope_changed');
    expect(
      evaluatePortainerAuthorityFreshness({
        ...base,
        now: new Date(NOW.getTime() + PORTAINER_AUTHORITY_TTL_MS),
      }).reasons,
    ).toContain('expired');
    expect(evaluatePortainerAuthorityFreshness({ ...base, lastError: 'auth' }).reasons).toContain(
      'read_error',
    );
    expect(evaluatePortainerAuthorityFreshness({ ...base, wud: null }).reasons).toContain(
      'no_wud_connection',
    );
  });
});
