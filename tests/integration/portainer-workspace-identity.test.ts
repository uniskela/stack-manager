import { afterEach, describe, expect, it, vi } from 'vitest';
import * as credentialSecretRoute from '@/app/api/workspaces/[workspaceId]/credentials/[credentialId]/secret/route';
import * as portainerRoute from '@/app/api/workspaces/[workspaceId]/image-updates/reconciliation/portainer/route';
import * as portainerRefreshRoute from '@/app/api/workspaces/[workspaceId]/image-updates/reconciliation/portainer/refresh/route';
import * as reconciliationRoute from '@/app/api/workspaces/[workspaceId]/image-updates/reconciliation/route';
import * as reposRoute from '@/app/api/workspaces/[workspaceId]/repositories/route';
import { PORTAINER_AUTHORITY_TTL_MS } from '@/server/application/portainer-identity-derivation';
import { AppError } from '@/server/domain/errors';
import { sessionCookieName } from '@/server/http/cookies';
import { openSqlite } from '@/server/persistence/sqlite/database';
import type { PortainerIdentityReader } from '@/server/providers/portainer/identity-client';
import { normalizeWudSnapshot, type WudClient } from '@/server/providers/wud/client';
import { createHarness, type TestHarness } from '../support/container';
import { gitServerOverrides, startGitServer } from '../support/git-server';
import { call } from '../support/http';

const WUD_TOKEN = 'fixture-wud-read-token';
const PORTAINER_TOKEN = 'ptr_secret_fixture_token_never_leak_999';
const REPO_URL = 'https://git.test/stacks.git';
const CID_ALPHA = 'a'.repeat(64);
const CID_BETA = 'b'.repeat(64);
const CID_SWARM = 'c'.repeat(64);
const CID_UNMANAGED = 'd'.repeat(64);

let harness: TestHarness | undefined;
let gitServer: Awaited<ReturnType<typeof startGitServer>> | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
  await gitServer?.close();
  gitServer = undefined;
});

function buildFixtureSnapshot(now: Date) {
  return normalizeWudSnapshot([
    {
      id: CID_ALPHA,
      watcher: 'host-compose',
      labels: {
        'com.docker.compose.project': 'alpha',
        'com.docker.compose.service': 'web',
        'com.docker.compose.project.config_files': '/data/compose/101/apps/alpha/compose.yaml',
      },
      image: {
        registry: { url: 'https://registry-1.docker.io' },
        name: 'library/nginx',
        tag: { value: '1.26' },
      },
      checkedAt: now.toISOString(),
      updateAvailable: true,
      result: { tag: '1.27' },
    },
    {
      id: CID_BETA,
      watcher: 'host-compose',
      labels: {
        'com.docker.compose.project': 'beta',
        'com.docker.compose.service': 'cache',
        'com.docker.compose.project.config_files': '/data/compose/102/apps/beta/compose.yaml',
      },
      image: {
        registry: { url: 'https://registry-1.docker.io' },
        name: 'library/redis',
        tag: { value: '7.2' },
      },
      checkedAt: now.toISOString(),
      updateAvailable: true,
      result: { tag: '7.4' },
    },
    {
      id: CID_SWARM,
      watcher: 'host-swarm',
      labels: {
        'com.docker.stack.namespace': 'authentik',
        'com.docker.swarm.service.name': 'authentik_server',
        'com.docker.swarm.service.id': 'svc-authentik',
        'com.docker.swarm.node.id': 'node-swarm-1',
      },
      image: {
        registry: { url: 'https://registry-1.docker.io' },
        name: 'library/postgres',
        tag: { value: '16.1' },
      },
      checkedAt: now.toISOString(),
      updateAvailable: true,
      result: { tag: '16.4' },
    },
    {
      id: CID_UNMANAGED,
      watcher: 'host-security',
      labels: {
        'com.docker.compose.project': 'beszel_agent',
        'com.docker.compose.service': 'agent',
        'com.docker.compose.project.config_files': '/opt/manual/beszel/compose.yaml',
      },
      image: {
        registry: { url: 'https://registry-1.docker.io' },
        name: 'library/busybox',
        tag: { value: '1.36' },
      },
      checkedAt: now.toISOString(),
      updateAvailable: false,
    },
  ]);
}

describe('Portainer workspace deployment identity integration', () => {
  it('stores credentials encrypted, derives report-only claims separately from manual rules, excludes pilot eligibility, and invalidates fail-closed', async () => {
    gitServer = await startGitServer();
    gitServer.createRepo('stacks.git', ['main']);
    gitServer.commitFiles('stacks.git', 'main', {
      'apps/alpha/compose.yaml': 'services:\n  web:\n    image: nginx:1.26\n',
      'apps/beta/compose.yaml': 'services:\n  cache:\n    image: redis:7.2\n',
      'apps/gamma/compose.yaml': 'services:\n  agent:\n    image: busybox:1.36\n',
      'swarm/authentik/compose.yaml': 'services:\n  server:\n    image: postgres:16.1\n',
    });

    let failPortainerWith: 'auth' | 'unavailable' | null = null;
    const readStacks = vi.fn(async () => {
      if (failPortainerWith === 'auth')
        throw new AppError(502, 'portainer_auth_failed', 'Portainer refused the API token.');
      if (failPortainerWith === 'unavailable')
        throw new AppError(502, 'portainer_unavailable', 'Unable to read Portainer.');
      return [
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
        },
        {
          Id: 201,
          Name: 'authentik',
          Type: 1,
          EndpointId: 2,
          Status: 1,
          SwarmId: 'cluster-flowvps',
          EntryPoint: 'swarm/authentik/compose.yaml',
          GitConfig: {
            URL: REPO_URL,
            ReferenceName: 'refs/heads/main',
            ConfigFilePath: 'swarm/authentik/compose.yaml',
          },
          CurrentDeploymentInfo: {
            RepositoryURL: REPO_URL,
            ReferenceName: 'refs/heads/main',
            ConfigFilePath: 'swarm/authentik/compose.yaml',
          },
        },
        // Negative control: missing Git reference -> rejected cleanly
        {
          Id: 301,
          Name: 'beszel_agent',
          Type: 2,
          EndpointId: 3,
          Status: 1,
          EntryPoint: 'apps/gamma/compose.yaml',
          ProjectPath: '/data/compose/301',
          GitConfig: {
            URL: REPO_URL,
            ReferenceName: '',
            ConfigFilePath: 'apps/gamma/compose.yaml',
          },
        },
      ];
    });

    const portainerIdentityClient: PortainerIdentityReader = {
      readStacks,
      dockerReader: () => ({
        readDockerContainers: async (endpointId) => {
          if (endpointId === 1) {
            return {
              ok: true,
              data: [
                {
                  Id: CID_ALPHA,
                  Labels: {
                    'com.docker.compose.project': 'alpha',
                    'com.docker.compose.service': 'web',
                    'com.docker.compose.project.config_files': '/data/compose/101/apps/alpha/compose.yaml',
                  },
                },
                {
                  Id: CID_BETA,
                  Labels: {
                    'com.docker.compose.project': 'beta',
                    'com.docker.compose.service': 'cache',
                    'com.docker.compose.project.config_files': '/data/compose/102/apps/beta/compose.yaml',
                  },
                },
              ],
            };
          }
          if (endpointId === 2) {
            return {
              ok: true,
              data: [
                {
                  Id: CID_SWARM,
                  Labels: {
                    'com.docker.stack.namespace': 'authentik',
                    'com.docker.swarm.service.name': 'authentik_server',
                    'com.docker.swarm.service.id': 'svc-authentik',
                    'com.docker.swarm.node.id': 'node-swarm-1',
                  },
                },
              ],
            };
          }
          return { ok: true, data: [] };
        },
        readDockerInfo: async () => ({
          ok: true,
          data: {
            Swarm: {
              LocalNodeState: 'active',
              ControlAvailable: true,
              NodeID: 'node-swarm-1',
              Cluster: { ID: 'cluster-flowvps' },
            },
          },
        }),
        readDockerNodes: async () => ({ ok: true, data: [{ ID: 'node-swarm-1' }] }),
      }),
    };

    const wudRead = vi
      .fn<WudClient['read']>()
      .mockImplementation(async () => buildFixtureSnapshot(harness!.clock.now()));

    harness = await createHarness({
      overrides: {
        ...gitServerOverrides(gitServer),
        wudClient: { read: wudRead },
        portainerIdentityClient,
      },
    });
    const { auth, workspaces, stacks, imageUpdates, wudPilot, worker, credentials, audit } =
      harness.container;
    const actor = await auth.setupAdmin(
      { username: 'admin', password: 'a random test password' },
      { ip: '127.0.0.1', userAgent: null },
    );
    const cookie = `${sessionCookieName(harness.config)}=${actor.token}`;
    const workspace = await workspaces.create({ name: 'Homelab' }, actor.user.id);
    const otherWorkspace = await workspaces.create({ name: 'Other' }, actor.user.id);

    const repoRes = await call(reposRoute.POST, {
      cookie,
      params: { workspaceId: workspace.id },
      method: 'POST',
      body: {
        gitProviderType: 'gitea',
        remoteUrl: REPO_URL,
        auth: { type: 'none' },
      },
    });
    expect(repoRes.status).toBe(201);
    while (await worker.runOnce()) {
      // Drain initial repo sync + autoAddStacks
    }
    const trackedStacks = await stacks.list(workspace.id);
    const alpha = trackedStacks.find((s) => s.composePath === 'apps/alpha/compose.yaml')!;
    const beta = trackedStacks.find((s) => s.composePath === 'apps/beta/compose.yaml')!;
    const gamma = trackedStacks.find((s) => s.composePath === 'apps/gamma/compose.yaml')!;
    const authentik = trackedStacks.find((s) => s.composePath === 'swarm/authentik/compose.yaml')!;

    // Connect WUD first.
    await imageUpdates.configure(
      workspace.id,
      { baseUrl: 'https://wud.example.test', token: WUD_TOKEN, expectedRevision: null },
      actor.user.id,
    );
    while (await worker.runOnce()) {
      // Drain initial WUD reconciliation
    }

    // 1. Auth & workspace isolation check on Portainer route
    expect(
      (await call(portainerRoute.GET, { method: 'GET', params: { workspaceId: workspace.id } })).status,
    ).toBe(401);

    // 2. Configure Portainer workspace identity via API
    const saveRes = await call(portainerRoute.PUT, {
      method: 'PUT',
      cookie,
      params: { workspaceId: workspace.id },
      body: {
        baseUrl: 'https://portainer.example.test/',
        token: PORTAINER_TOKEN,
        expectedRevision: null,
      },
    });
    expect(saveRes.status).toBe(200);
    expect(JSON.stringify(saveRes.json)).not.toContain(PORTAINER_TOKEN);
    expect(saveRes.json).toMatchObject({
      connected: true,
      authorityStatus: 'active',
      connection: { baseUrl: 'https://portainer.example.test', lastError: null },
      diagnostics: {
        derivedComposeClaims: 2,
        derivedDeployedRecordClaims: 1,
        derivedConfiguredRecordClaims: 1,
        derivedSwarmClaims: 1,
        derivedSwarmClusters: 1,
        rejectedCounts: { missing_reference: 1 },
      },
    });

    // Other workspace remains completely isolated.
    const otherStatus = await call(portainerRoute.GET, {
      method: 'GET',
      cookie,
      params: { workspaceId: otherWorkspace.id },
    });
    expect(otherStatus.status).toBe(200);
    expect(otherStatus.json).toMatchObject({ connected: false, authorityStatus: 'disconnected' });

    // Credential is encrypted at rest, masked, and blocked from direct credential mutation.
    const storedCreds = await credentials.list(workspace.id);
    const portainerCred = storedCreds.find((c) => c.providerType === 'portainer-identity')!;
    expect(portainerCred.hint).toBe('••••');
    const directRotate = await call(credentialSecretRoute.PUT, {
      method: 'PUT',
      cookie,
      params: { workspaceId: workspace.id, credentialId: portainerCred.id },
      body: { secret: 'ptr_attempted_override' },
    });
    expect(directRotate.status).toBe(409);

    const db = openSqlite(harness.config.databasePath);
    try {
      const credRow = db.db.$client
        .prepare('SELECT secret_ciphertext FROM provider_credentials WHERE id = ?')
        .get(portainerCred.id) as { secret_ciphertext: string };
      expect(credRow.secret_ciphertext).not.toContain(PORTAINER_TOKEN);
      // Manual rules table was NOT modified by Portainer derived authority!
      const manualState = db.db.$client
        .prepare('SELECT rules, rules_revision FROM wud_reconciliation_state WHERE workspace_id = ?')
        .get(workspace.id) as { rules: string | null; rules_revision: string | null };
      expect(manualState.rules).toBeNull();
      expect(manualState.rules_revision).toBeNull();
    } finally {
      db.close();
    }

    // Audit records never expose the secret token.
    const events = await audit.list({ workspaceId: workspace.id });
    expect(JSON.stringify(events)).not.toContain(PORTAINER_TOKEN);

    // 3. Run reconciliation report -> Portainer derived claims power report-only predictions
    while (await worker.runOnce()) {
      // Drain reconciliation job
    }
    const reportRes = await call(reconciliationRoute.GET, {
      method: 'GET',
      cookie,
      params: { workspaceId: workspace.id },
    });
    expect(reportRes.status).toBe(200);
    const report = (
      reportRes.json as {
        report: {
          stacks: Array<{ stackId: string; status: string; reason?: string; targets: unknown[] }>;
        };
      }
    ).report;
    const byId = new Map(report.stacks.map((s) => [s.stackId, s]));
    expect(byId.get(alpha.id)).toMatchObject({
      status: 'predicted',
      reason: 'destination',
      targets: [
        {
          kind: 'compose',
          project: 'alpha',
          watcher: 'host-compose',
          authority: 'portainer_workspace',
          gitEvidence: 'deployed_scope_record',
        },
      ],
    });
    expect(byId.get(beta.id)).toMatchObject({
      status: 'predicted',
      reason: 'destination',
      targets: [
        {
          kind: 'compose',
          project: 'beta',
          watcher: 'host-compose',
          authority: 'portainer_workspace',
          gitEvidence: 'configured_scope_record',
        },
      ],
    });
    expect(byId.get(authentik.id)).toMatchObject({
      status: 'predicted',
      reason: 'destination',
      targets: [
        {
          kind: 'swarm',
          project: 'authentik',
          cluster: 'cluster-flowvps',
          authority: 'portainer_workspace',
          gitEvidence: 'deployed_scope_record',
        },
      ],
    });
    // Beszel negative control stays in review (service_images only), NEVER predicted
    expect(byId.get(gamma.id)).toMatchObject({
      status: 'review',
      reason: 'service_images',
    });

    // 4. Phase 1 invariant: Portainer-derived claims MUST NOT enter Compose pilot write eligibility,
    // even when manual rules exist in the same workspace!
    const reconInput = (await harness.container.repos.wud.reconciliationInput(workspace.id))!;
    await expect(imageUpdates.pilotChoices(reconInput, null, new AbortController().signal)).rejects.toThrow(
      'verified checkout',
    );
    await expect(
      wudPilot.preview(
        workspace.id,
        actor.user.id,
        {
          checkout: 0,
          expectedRevision: reconInput.connection.revision,
          expectedRulesRevision: '00000000-0000-4000-8000-000000000000',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow();

    // Even with a manual checkout rule for alpha only, beta (Portainer-derived only) MUST NOT appear in pilotChoices!
    const manualCheckoutDraft = {
      expectedRevision: reconInput.connection.revision,
      expectedRulesRevision: null,
      change: {
        kind: 'checkout' as const,
        index: null,
        value: {
          watcher: 'host-compose',
          repositoryId: alpha.repository.id,
          branch: 'main',
          root: '/data/compose/101',
        },
      },
    };
    const rulePreview = await imageUpdates.previewReconciliationRules(
      workspace.id,
      manualCheckoutDraft,
      actor.user.id,
      new AbortController().signal,
    );
    await imageUpdates.saveReconciliationRules(
      workspace.id,
      manualCheckoutDraft,
      rulePreview.previewId,
      actor.user.id,
    );
    const withManualRule = (await harness.container.repos.wud.reconciliationInput(workspace.id))!;
    const eligiblePairs = await imageUpdates.pilotChoices(withManualRule, 0, new AbortController().signal);
    expect(eligiblePairs.map((pair) => pair.stackId)).toEqual([alpha.id]);
    expect(eligiblePairs.some((pair) => pair.stackId === beta.id)).toBe(false);
    expect(eligiblePairs.some((pair) => pair.stackId === authentik.id)).toBe(false);

    // 5. Preserve intentional unlinks (suppressions) and confirmed manual bindings!
    await imageUpdates.setBinding(
      workspace.id,
      alpha.id,
      { watcher: 'host-compose', project: 'alpha' },
      actor.user.id,
    );
    await imageUpdates.setBinding(
      workspace.id,
      beta.id,
      { watcher: 'host-compose', project: 'beta' },
      actor.user.id,
    );
    // Intentionally unlink beta -> suppressed
    await imageUpdates.setBinding(workspace.id, beta.id, null, actor.user.id);
    while (await worker.runOnce()) {
      // Reconcile after binding + unlink
    }
    const afterBindings = await imageUpdates.reconciliation(workspace.id);
    const byIdAfter = new Map(afterBindings.report!.stacks.map((s) => [s.stackId, s]));
    expect(byIdAfter.get(alpha.id)?.status).toBe('confirmed');
    expect(byIdAfter.get(beta.id)?.status).toBe('suppressed');

    // 6. Fail-closed staleness & error handling: Portainer 401 withholds derived claims while preserving confirmed bindings!
    failPortainerWith = 'auth';
    const failedRefresh = await call(portainerRefreshRoute.POST, {
      method: 'POST',
      cookie,
      params: { workspaceId: workspace.id },
    });
    expect(failedRefresh.status).toBe(200);
    expect(failedRefresh.json).toMatchObject({
      connected: true,
      authorityStatus: 'stale',
      connection: { lastError: 'auth' },
    });
    expect((failedRefresh.json as { invalidationReasons: string[] }).invalidationReasons).toContain(
      'read_error',
    );
    while (await worker.runOnce()) {
      // Reconcile under auth error -> fail-closed
    }
    const underError = await imageUpdates.reconciliation(workspace.id);
    const byIdError = new Map(underError.report!.stacks.map((s) => [s.stackId, s]));
    // Confirmed binding on alpha stays confirmed; Swarm authentik drops out of predicted when Portainer is unavailable!
    expect(byIdError.get(alpha.id)?.status).toBe('confirmed');
    expect(byIdError.get(authentik.id)?.status).toBe('review');
    // Live inventory for confirmed binding alpha still works!
    const queue = await imageUpdates.queue(workspace.id);
    expect(queue.inventory.find((i) => i.stackId === alpha.id)?.bindingHeld).toBe(false);

    // Recover Portainer, verify TTL invalidation
    failPortainerWith = null;
    await call(portainerRefreshRoute.POST, {
      method: 'POST',
      cookie,
      params: { workspaceId: workspace.id },
    });
    expect((await imageUpdates.portainerStatus(workspace.id)).authorityStatus).toBe('active');
    harness.clock.advance(PORTAINER_AUTHORITY_TTL_MS + 1_000);
    const expiredStatus = await imageUpdates.portainerStatus(workspace.id);
    expect(expiredStatus.authorityStatus).toBe('stale');
    expect(expiredStatus.invalidationReasons).toContain('expired');

    // 7. Optimistic concurrency + clean disconnect deletes credential without losing confirmed binding
    const currentRevision = expiredStatus.connection!.revision;
    const staleDelete = await call(portainerRoute.DELETE, {
      method: 'DELETE',
      cookie,
      params: { workspaceId: workspace.id },
      body: { expectedRevision: '00000000-0000-4000-8000-000000000000' },
    });
    expect(staleDelete.status).toBe(409);

    const delRes = await call(portainerRoute.DELETE, {
      method: 'DELETE',
      cookie,
      params: { workspaceId: workspace.id },
      body: { expectedRevision: currentRevision },
    });
    expect(delRes.status).toBe(200);
    expect(await imageUpdates.portainerStatus(workspace.id)).toMatchObject({
      connected: false,
      authorityStatus: 'disconnected',
    });
    expect((await credentials.list(workspace.id)).some((c) => c.providerType === 'portainer-identity')).toBe(
      false,
    );
    expect(
      (await imageUpdates.queue(workspace.id)).inventory.find((i) => i.stackId === alpha.id),
    ).toBeDefined();
  });
});
