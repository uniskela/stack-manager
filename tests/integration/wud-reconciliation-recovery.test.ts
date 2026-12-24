import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as identitySetup from '@/app/api/workspaces/[workspaceId]/image-updates/reconciliation/identity/route';
import * as pilotRoute from '@/app/api/workspaces/[workspaceId]/image-updates/reconciliation/pilot/route';
import * as reportRoute from '@/app/api/workspaces/[workspaceId]/image-updates/reconciliation/route';
import * as stackUpdates from '@/app/api/workspaces/[workspaceId]/stacks/[stackId]/image-updates/route';
import { WUD_RECONCILE_JOB, WUD_REFRESH_JOB } from '@/server/application/image-update-service';
import { WUD_PILOT_JOB } from '@/server/application/wud-pilot-service';
import { AppError } from '@/server/domain/errors';
import { sessionCookieName } from '@/server/http/cookies';
import { openSqlite } from '@/server/persistence/sqlite/database';
import { createSqliteRepositories } from '@/server/persistence/sqlite/repositories';
import { normalizeWudSnapshot } from '@/server/providers/wud/client';
import { createHarness, type TestHarness } from '../support/container';
import { gitServerOverrides, startGitServer, type GitServer } from '../support/git-server';
import { call } from '../support/http';

const wikiTarget = { watcher: 'host-a', project: 'wiki' };
const cacheTarget = { watcher: 'host-b', project: 'cache' };
const token = 'fixture-read-only';
let git: GitServer | undefined;
let harness: TestHarness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  await git?.close();
  harness = undefined;
  git = undefined;
});

async function arrange(sharedCheckout = false, variant?: 'multi-host') {
  git = await startGitServer();
  git.createRepo('fixture.git', ['main']);
  git.commitFiles('fixture.git', 'main', {
    'cache/compose.yaml': 'services:\n  cache: {image: redis:7.2}\n',
    '.stack-manager/image-updates.json': JSON.stringify({
      version: 1,
      automation: { mode: 'publish', author: { name: 'Fixture', email: 'fixture@example.test' } },
    }),
  });
  const snapshot = normalizeWudSnapshot([
    {
      watcher: wikiTarget.watcher,
      labels: {
        'com.docker.compose.project': wikiTarget.project,
        'com.docker.compose.service': 'app',
        'com.docker.compose.project.config_files': '/synthetic/checkout/compose.yaml',
      },
      image: { registry: { url: 'docker.io' }, name: 'library/nginx', tag: { value: '1.27' } },
      updateAvailable: true,
      result: { tag: '1.28' },
    },
    {
      watcher: sharedCheckout ? wikiTarget.watcher : cacheTarget.watcher,
      labels: {
        'com.docker.compose.project': cacheTarget.project,
        'com.docker.compose.service': 'cache',
        'com.docker.compose.project.config_files': '/synthetic/checkout/cache/compose.yaml',
      },
      image: { registry: { url: 'docker.io' }, name: 'library/redis', tag: { value: '7.2' } },
      updateAvailable: true,
      result: { tag: '7.4' },
    },
  ]);
  if (variant === 'multi-host') {
    const image = { registry: { url: 'docker.io' }, name: 'library/nginx', tag: { value: '1.27' } };
    snapshot.rows.push(
      ...normalizeWudSnapshot([
        {
          watcher: 'other-compose-host',
          labels: {
            'com.docker.compose.project': wikiTarget.project,
            'com.docker.compose.service': 'app',
            'com.docker.compose.project.config_files': '/different/checkout/compose.yaml',
          },
          image,
        },
        ...['swarm-node-a', 'swarm-node-b'].map((watcher) => ({
          watcher,
          labels: {
            'com.docker.stack.namespace': 'shared-service',
            'com.docker.swarm.service.name': 'shared-service_app',
            'com.docker.swarm.service.id': 'fixture-shared-service',
          },
          image,
        })),
      ]).rows,
    );
  }
  const read = vi.fn().mockResolvedValue(snapshot);
  const h = (harness = await createHarness({
    overrides: { ...gitServerOverrides(git), wudClient: { read } },
  }));
  const { auth, workspaces, repositories, worker, stacks, imageUpdates } = h.container;
  const actor = await auth.setupAdmin(
    { username: 'admin', password: 'a random test password' },
    { ip: null, userAgent: null },
  );
  const { id: workspaceId } = await workspaces.create({ name: 'Fixture workspace' }, actor.user.id);
  const repository = await repositories.create(
    workspaceId,
    { gitProviderType: 'gitea', remoteUrl: 'https://git.test/fixture.git', auth: { type: 'none' } },
    actor.user.id,
  );
  expect(await worker.runOnce()).toBe(true);
  const tracked = await stacks.list(workspaceId);
  const wiki = tracked.find(({ composePath }) => composePath === 'compose.yaml')!;
  const cache = tracked.find(({ composePath }) => composePath === 'cache/compose.yaml')!;
  const connection = await imageUpdates.configure(
    workspaceId,
    { baseUrl: 'https://wud.example.test', token, expectedRevision: null },
    actor.user.id,
  );
  return { h, read, actor, workspaceId, repository, wiki, cache, connection };
}

describe('WUD reconciliation recovery', () => {
  it('reports the healthy stack when a source read fails and retries the affected stack at the same Git head', async () => {
    const { h, read, actor, workspaceId, wiki, cache } = await arrange();
    const { imageUpdates, source, worker } = h.container;
    await imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id);
    await imageUpdates.setBinding(workspaceId, cache.id, cacheTarget, actor.user.id);
    const readFile = source.readFile.bind(source);
    const failure = vi.spyOn(source, 'readFile').mockImplementation(async (...args) => {
      if (args[3] === wiki.composePath) throw new Error('Fixture source read failure');
      return readFile(...args);
    });

    expect(await worker.runOnce()).toBe(true);
    expect(await imageUpdates.reconciliation(workspaceId)).toMatchObject({
      status: 'current',
      report: {
        sourceReadFailures: 1,
        stacks: expect.arrayContaining([
          expect.objectContaining({ stackId: wiki.id, status: 'hold', reason: 'source_unavailable' }),
          expect.objectContaining({ stackId: cache.id, status: 'confirmed' }),
        ]),
      },
    });

    failure.mockRestore();
    await imageUpdates.requestReconciliation(workspaceId);
    expect(await worker.runOnce()).toBe(true);
    const view = await imageUpdates.reconciliation(workspaceId);
    expect(view.status).toBe('current');
    expect(view.report?.sourceReadFailures).toBe(0);
    expect(view.report?.stacks.map(({ status }) => status)).toEqual(['confirmed', 'confirmed']);
    expect(read).toHaveBeenCalledOnce();
  });

  it.each(['locked file', 'missing file', 'no Git head'] as const)(
    'reuses an unchanged report with a %s',
    async (scenario) => {
      const { h, workspaceId, repository, wiki } = await arrange();
      const { imageUpdates, source, worker } = h.container;
      const readFile = source.readFile.bind(source);
      const reads = vi.spyOn(source, 'readFile').mockImplementation(async (...args) => {
        if (args[3] !== wiki.composePath) return readFile(...args);
        if (scenario === 'missing file') throw new AppError(404, 'not_found', 'Fixture file not found');
        return { ...(await readFile(...args)), locked: 'too_large', content: null };
      });
      if (scenario === 'no Git head') {
        const store = openSqlite(h.config.databasePath);
        try {
          store.db.$client
            .prepare('UPDATE git_repository_connections SET head_sha = NULL WHERE id = ?')
            .run(repository.id);
        } finally {
          store.close();
        }
      }
      expect(await worker.runOnce()).toBe(true);
      const first = await imageUpdates.reconciliation(workspaceId);
      expect(first.report).toMatchObject({
        sourceReadFailures: 0,
        stacks: expect.arrayContaining([
          expect.objectContaining({ stackId: wiki.id, reason: 'source_unavailable' }),
        ]),
      });
      reads.mockClear();
      h.clock.advance(1_000);
      await imageUpdates.requestReconciliation(workspaceId);
      expect(await worker.runOnce()).toBe(true);
      expect(await imageUpdates.reconciliation(workspaceId)).toEqual(first);
      expect(reads).not.toHaveBeenCalled();
    },
  );

  it.each(['cancelled', 'mismatched Git head', 'changed binding'] as const)(
    'does not persist a report when the read is %s',
    async (scenario) => {
      const { h, actor, workspaceId, wiki } = await arrange();
      const { imageUpdates, source } = h.container;
      const store = openSqlite(h.config.databasePath);
      try {
        const { jobs, wud } = createSqliteRepositories(store.db);
        const job = await jobs.claimNext('fixture-owner', h.clock.now(), 60_000, [WUD_RECONCILE_JOB]);
        expect(job).not.toBeNull();
        const controller = new AbortController();
        const readFile = source.readFile.bind(source);
        vi.spyOn(source, 'readFile').mockImplementation(async (...args) => {
          if (args[3] !== wiki.composePath) return readFile(...args);
          if (scenario === 'cancelled') {
            controller.abort(new Error('Fixture cancellation'));
            throw new Error('Fixture source read failure during cancellation');
          }
          const file = await readFile(...args);
          if (scenario === 'mismatched Git head') return { ...file, commitSha: '0'.repeat(40) };
          await imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id);
          return file;
        });
        const messages = {
          cancelled: 'Fixture cancellation',
          'mismatched Git head': 'Tracked Git source changed during reconciliation.',
          'changed binding': 'WUD reconciliation inputs or the worker lease changed.',
        };
        await expect(imageUpdates.reconcile(job!, controller.signal)).rejects.toThrow(messages[scenario]);
        expect((await wud.reconciliationInput(workspaceId))?.report).toBeNull();
      } finally {
        store.close();
      }
    },
  );

  it('suppresses only an actual unlink and clears that suppression on explicit rebind', async () => {
    const { h, actor, workspaceId, repository, wiki, connection } = await arrange();
    const { imageUpdates, worker, audit } = h.container;
    const draft = {
      expectedRevision: connection.revision,
      expectedRulesRevision: null,
      rules: {
        destinations: [
          {
            repositoryId: repository.id,
            branch: 'main',
            composePath: wiki.composePath,
            kind: 'compose' as const,
            ...wikiTarget,
          },
        ],
        checkouts: [],
        clusters: [],
      },
    };
    const { previewId } = await imageUpdates.previewReconciliationRules(
      workspaceId,
      draft,
      actor.user.id,
      new AbortController().signal,
    );
    await imageUpdates.saveReconciliationRules(workspaceId, draft, previewId, actor.user.id);
    const unlink = () =>
      call(stackUpdates.DELETE, {
        method: 'DELETE',
        cookie: `${sessionCookieName(h.config)}=${actor.token}`,
        params: { workspaceId, stackId: wiki.id },
        body: { expectedRevision: connection.revision },
      });
    const wikiReport = async () =>
      (await imageUpdates.reconciliation(workspaceId)).report?.stacks.find(
        ({ stackId }) => stackId === wiki.id,
      );
    const record = vi.spyOn(audit, 'record');

    expect(await worker.runOnce()).toBe(true);
    expect((await unlink()).status).toBe(200);
    expect(await worker.runOnce()).toBe(false);
    expect(record).not.toHaveBeenCalled();
    expect(await wikiReport()).toMatchObject({ status: 'predicted' });

    await imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id);
    expect((await unlink()).status).toBe(200);
    expect(await worker.runOnce()).toBe(true);
    expect(await wikiReport()).toMatchObject({ status: 'suppressed' });

    record.mockClear();
    expect((await unlink()).status).toBe(200);
    expect(await worker.runOnce()).toBe(false);
    expect(record).not.toHaveBeenCalled();
    expect(await wikiReport()).toMatchObject({ status: 'suppressed' });

    await imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id);
    expect(await worker.runOnce()).toBe(true);
    expect(await wikiReport()).toMatchObject({ status: 'confirmed' });
  });

  it('preserves held and active binding metadata when both bound source reads fail', async () => {
    const { h, actor, workspaceId, wiki, cache, connection } = await arrange();
    const { imageUpdates, source } = h.container;
    await imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id);
    await imageUpdates.configure(
      workspaceId,
      { baseUrl: 'https://replacement.example.test', token, expectedRevision: connection.revision },
      actor.user.id,
    );
    await imageUpdates.setBinding(workspaceId, cache.id, cacheTarget, actor.user.id);
    const active = await imageUpdates.stack(workspaceId, cache.id);
    expect(active.bindingRevision).toEqual(expect.any(String));
    vi.spyOn(source, 'readFile').mockRejectedValue(new Error('Fixture source read failure'));

    const queue = await imageUpdates.queue(workspaceId);
    const heldWiki = {
      stackId: wiki.id,
      binding: wikiTarget,
      bindingHeld: true,
      bindingRevision: null,
      sourceStatus: 'unavailable',
      images: [],
    };
    const activeCache = {
      stackId: cache.id,
      binding: cacheTarget,
      bindingHeld: false,
      bindingRevision: active.bindingRevision,
      sourceStatus: 'unavailable',
      images: [],
    };
    expect(queue.inventory).toEqual(
      expect.arrayContaining([expect.objectContaining(heldWiki), expect.objectContaining(activeCache)]),
    );
    expect(queue.observationReport?.outcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ outcome: 'binding_held', observations: 1 }),
        expect.objectContaining({ outcome: 'source_unavailable', observations: 1 }),
      ]),
    );
    expect(queue.counts.suggestions).toBe(0);
    expect(await imageUpdates.stack(workspaceId, wiki.id)).toMatchObject(heldWiki);
    expect(await imageUpdates.stack(workspaceId, cache.id)).toMatchObject(activeCache);
  });
});

describe('Workspace identity rules', () => {
  it('previews shared coverage and saves only the exact current draft through authenticated routes', async () => {
    const { h, read, actor, workspaceId, repository, wiki, cache, connection } = await arrange(true);
    const { worker, workspaces, imageUpdates, jobs } = h.container;
    const request = { cookie: `${sessionCookieName(h.config)}=${actor.token}`, params: { workspaceId } };
    const checkout = {
      watcher: wikiTarget.watcher,
      repositoryId: repository.id,
      branch: 'main',
      root: '/synthetic/checkout',
    };
    const draft = {
      expectedRevision: connection.revision,
      expectedRulesRevision: null,
      change: { kind: 'checkout', index: null, value: checkout },
    };
    const post = (body: unknown) => call(identitySetup.POST, { ...request, method: 'POST', body });
    const put = (body: unknown) => call(reportRoute.PUT, { ...request, method: 'PUT', body });
    const store = openSqlite(h.config.databasePath);
    try {
      expect(await worker.runOnce()).toBe(true);
      const before = await imageUpdates.reconciliation(workspaceId);
      const setup = await call(identitySetup.GET, request);
      expect(setup.status).toBe(200);
      expect(setup.json).toEqual({
        revision: connection.revision,
        rulesRevision: null,
        checkoutWatchers: ['host-a'],
        swarmWatchers: [],
        gitScopes: [{ repositoryId: repository.id, name: repository.name, branch: 'main' }],
        checkouts: [],
        clusters: [],
      });
      expect(setup.text).not.toMatch(/fixture-read-only|synthetic\/checkout|https:\/\//);
      const other = await workspaces.create({ name: 'Other workspace' }, actor.user.id);
      const otherConnection = await imageUpdates.configure(
        other.id,
        { baseUrl: 'https://other.example.test', token, expectedRevision: null },
        actor.user.id,
      );
      expect((await call(identitySetup.GET, { params: request.params })).status).toBe(401);
      expect(
        (await call(identitySetup.POST, { method: 'POST', params: request.params, body: draft })).status,
      ).toBe(401);
      expect(
        (
          await call(identitySetup.POST, {
            ...request,
            method: 'POST',
            origin: 'https://elsewhere.example',
            body: draft,
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(reportRoute.PUT, {
            method: 'PUT',
            params: request.params,
            body: { ...draft, previewId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await call(reportRoute.PUT, {
            ...request,
            method: 'PUT',
            origin: 'https://elsewhere.example',
            body: { ...draft, previewId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await call(identitySetup.POST, {
            ...request,
            params: { workspaceId: other.id },
            method: 'POST',
            body: { ...draft, expectedRevision: otherConnection.revision },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await post({
            ...draft,
            change: { ...draft.change, value: { ...checkout, root: '/synthetic/../outside' } },
          })
        ).status,
      ).toBe(400);
      expect((await put(draft)).status).toBe(400);
      expect((await put({ ...draft, previewId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).status).toBe(409);

      const preview = await post(draft);
      expect(preview.status).toBe(200);
      expect(preview.text).not.toContain(checkout.root);
      expect(preview.json.decisions).toHaveLength(2);
      for (const stack of [wiki, cache]) {
        expect(preview.json.decisions).toContainEqual(
          expect.objectContaining({
            after: expect.objectContaining({ stackId: stack.id, status: 'predicted', reason: 'checkout' }),
          }),
        );
      }
      expect(await imageUpdates.reconciliation(workspaceId)).toEqual(before);
      expect((await call(identitySetup.GET, request)).json.checkouts).toEqual([]);
      expect(
        (
          await put({
            ...draft,
            change: { ...draft.change, value: { ...checkout, root: '/synthetic/different' } },
            previewId: preview.json.previewId,
          })
        ).status,
      ).toBe(409);
      expect((await put({ ...draft, previewId: preview.json.previewId })).status).toBe(200);
      expect((await put({ ...draft, previewId: preview.json.previewId })).json.error.code).toBe(
        'wud_rules_changed',
      );
      expect((await post(draft)).json.error.code).toBe('wud_rules_changed');

      const updatedSetup = await call(identitySetup.GET, request);
      expect(updatedSetup.json.checkouts).toEqual([
        { watcher: wikiTarget.watcher, repositoryId: repository.id, branch: 'main' },
      ]);
      expect(updatedSetup.text).not.toContain(checkout.root);
      expect(updatedSetup.json.rulesRevision).not.toBeNull();
      while (await worker.runOnce()) {
        /* Drain report-only jobs. */
      }
      const current = await imageUpdates.reconciliation(workspaceId);
      expect(current.status).toBe('current');
      expect(current.report?.stacks.every(({ status }) => status === 'predicted')).toBe(true);
      expect(read).toHaveBeenCalledTimes(2); // Initial connection for each workspace only.
      expect(await jobs.latestFor(`${WUD_REFRESH_JOB}:${workspaceId}:${connection.revision}`)).toBeNull();
      for (const table of ['wud_stack_bindings', 'source_drafts', 'deployment_attempts']) {
        expect(store.db.$client.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      }
    } finally {
      store.close();
    }
  });

  it('invalidates previews on binding or connection changes and preserves a confirmed choice and unlink', async () => {
    const { h, actor, workspaceId, wiki, cache, connection, repository } = await arrange();
    const { imageUpdates, worker } = h.container;
    const signal = new AbortController().signal;
    const draft = {
      expectedRevision: connection.revision,
      expectedRulesRevision: null,
      change: {
        kind: 'checkout' as const,
        index: null,
        value: {
          watcher: cacheTarget.watcher,
          repositoryId: repository.id,
          branch: 'main',
          root: '/synthetic/checkout',
        },
      },
    };
    await imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id);
    const { previewId } = await imageUpdates.previewReconciliationRules(
      workspaceId,
      draft,
      actor.user.id,
      signal,
    );
    await expect(
      imageUpdates.saveReconciliationRules(workspaceId, draft, previewId, 'different-actor'),
    ).rejects.toThrow('Preview again');
    h.clock.advance(15 * 60 * 1000);
    await expect(
      imageUpdates.saveReconciliationRules(workspaceId, draft, previewId, actor.user.id),
    ).rejects.toThrow('preview is no longer valid');
    const fresh = await imageUpdates.previewReconciliationRules(workspaceId, draft, actor.user.id, signal);
    await imageUpdates.setBinding(workspaceId, cache.id, cacheTarget, actor.user.id);
    await imageUpdates.setBinding(workspaceId, cache.id, null, actor.user.id);
    await expect(
      imageUpdates.saveReconciliationRules(workspaceId, draft, fresh.previewId, actor.user.id),
    ).rejects.toThrow('Preview again');
    const next = await imageUpdates.previewReconciliationRules(workspaceId, draft, actor.user.id, signal);
    expect(next.decisions).toEqual([]);
    await imageUpdates.saveReconciliationRules(workspaceId, draft, next.previewId, actor.user.id);
    while (await worker.runOnce()) {
      /* Drain report-only jobs. */
    }
    expect((await imageUpdates.reconciliation(workspaceId)).report?.stacks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stackId: wiki.id, status: 'confirmed' }),
        expect.objectContaining({ stackId: cache.id, status: 'suppressed' }),
      ]),
    );

    const { rulesRevision } = await imageUpdates.reconciliationIdentity(workspaceId);
    const removal = {
      ...draft,
      expectedRulesRevision: rulesRevision,
      change: { kind: 'checkout' as const, index: 0, value: null },
    };
    const last = await imageUpdates.previewReconciliationRules(workspaceId, removal, actor.user.id, signal);
    await imageUpdates.configure(
      workspaceId,
      {
        baseUrl: 'https://replacement.example.test',
        token,
        expectedRevision: connection.revision,
      },
      actor.user.id,
    );
    await expect(
      imageUpdates.saveReconciliationRules(workspaceId, removal, last.previewId, actor.user.id),
    ).rejects.toThrow('connection changed');
    expect((await imageUpdates.reconciliationIdentity(workspaceId)).checkouts).toEqual([]);
    expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toEqual(wikiTarget);
    expect((await imageUpdates.stack(workspaceId, cache.id)).binding).toBeNull();
  });

  it('groups verified Swarm watchers in reports without producing bindings or Git tag suggestions', async () => {
    const { h, actor, workspaceId, wiki, connection, repository, read } = await arrange();
    const { imageUpdates, worker } = h.container;
    const signal = new AbortController().signal;
    const watchers = ['swarm-a', 'swarm-b'];
    read.mockResolvedValue(
      normalizeWudSnapshot(
        watchers.map((watcher) => ({
          watcher,
          labels: {
            'com.docker.stack.namespace': 'swarm-wiki',
            'com.docker.swarm.service.name': 'swarm-wiki_app',
            'com.docker.swarm.service.id': 'fixture-service',
          },
          image: { registry: { url: 'docker.io' }, name: 'library/nginx', tag: { value: '1.27' } },
          updateAvailable: true,
          result: { tag: '1.28' },
        })),
      ),
    );
    const current = await imageUpdates.configure(
      workspaceId,
      {
        baseUrl: 'https://wud.example.test',
        token,
        expectedRevision: connection.revision,
      },
      actor.user.id,
    );
    const setup = await imageUpdates.reconciliationIdentity(workspaceId);
    expect(setup.swarmWatchers).toEqual(watchers);
    const draft = {
      expectedRevision: current.revision,
      expectedRulesRevision: setup.rulesRevision,
      rules: {
        destinations: [
          {
            repositoryId: repository.id,
            branch: 'main',
            composePath: wiki.composePath,
            watcher: watchers[0]!,
            project: 'swarm-wiki',
            kind: 'swarm' as const,
          },
        ],
        clusters: [{ name: 'fixture-cluster', watchers }],
        checkouts: [],
      },
    };
    const preview = await imageUpdates.previewReconciliationRules(workspaceId, draft, actor.user.id, signal);
    expect(preview.decisions).toContainEqual({
      before: expect.objectContaining({ stackId: wiki.id, status: 'review', targetCount: 2 }),
      after: expect.objectContaining({
        stackId: wiki.id,
        status: 'predicted',
        targetCount: 1,
        targets: [expect.objectContaining({ cluster: 'fixture-cluster', kind: 'swarm' })],
      }),
    });
    await imageUpdates.saveReconciliationRules(workspaceId, draft, preview.previewId, actor.user.id);
    const persisted = await imageUpdates.reconciliationIdentity(workspaceId);
    await expect(
      imageUpdates.previewReconciliationRules(
        workspaceId,
        {
          expectedRevision: current.revision,
          expectedRulesRevision: persisted.rulesRevision,
          change: { kind: 'cluster', index: null, value: { name: 'other', watchers: [watchers[0]!] } },
        },
        actor.user.id,
        signal,
      ),
    ).rejects.toThrow('only one cluster');

    while (await worker.runOnce()) {
      /* Drain report-only jobs. */
    }
    expect((await imageUpdates.reconciliation(workspaceId)).report?.stacks).toContainEqual(
      expect.objectContaining({ stackId: wiki.id, status: 'predicted', targetCount: 1 }),
    );
    expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toBeNull();
    expect((await imageUpdates.queue(workspaceId)).counts.suggestions).toBe(0);
  });
});

const pilotSignal = () => new AbortController().signal;

async function arrangePilot(variant?: 'multi-host') {
  const fixture = await arrange(true, variant);
  const { h, workspaceId, connection, repository, actor } = fixture;
  const { imageUpdates, wudPilot, worker } = h.container;
  async function saveCheckout(root = '/synthetic/checkout') {
    const setup = await imageUpdates.reconciliationIdentity(workspaceId);
    const draft = {
      expectedRevision: setup.revision,
      expectedRulesRevision: setup.rulesRevision,
      change: {
        kind: 'checkout' as const,
        index: setup.checkouts.length ? 0 : null,
        value: { repositoryId: repository.id, branch: 'main', watcher: wikiTarget.watcher, root },
      },
    };
    const { previewId } = await imageUpdates.previewReconciliationRules(
      workspaceId,
      draft,
      actor.user.id,
      pilotSignal(),
    );
    await imageUpdates.saveReconciliationRules(workspaceId, draft, previewId, actor.user.id);
  }
  async function drain() {
    while (await worker.runOnce()) {
      /* Drain jobs on the disposable workspace. */
    }
  }
  await saveCheckout();
  await drain();
  async function draft() {
    const setup = await imageUpdates.reconciliationIdentity(workspaceId);
    return { checkout: 0, expectedRevision: setup.revision, expectedRulesRevision: setup.rulesRevision! };
  }
  const previews = new Map<string, Awaited<ReturnType<typeof wudPilot.preview>>>();
  const reference = randomUUID();
  const preview = async () => {
    const result = await wudPilot.preview(workspaceId, actor.user.id, await draft(), pilotSignal());
    previews.set(result.id, result);
    return result;
  };
  const approve = (id: string, stackIds: string[]) =>
    wudPilot.approve(workspaceId, actor.user.id, id, {
      reference,
      pairIds: stackIds.map(
        (stackId) =>
          previews.get(id)?.choices.find((choice) => choice.stackId === stackId)?.pairId ?? 'f'.repeat(64),
      ),
    });
  const request = { cookie: `${sessionCookieName(h.config)}=${actor.token}`, params: { workspaceId } };
  return {
    ...fixture,
    wudPilot,
    preview,
    approve,
    draft,
    saveCheckout,
    drain,
    request,
    connection,
    reference,
  };
}

describe('Bounded Compose pilot', () => {
  it('requires an authenticated exact attestation, applies once and holds WUD updates until explicit confirmation', async () => {
    const { h, actor, wiki, cache, workspaceId, request, draft, drain, connection, wudPilot } =
      await arrangePilot();
    const { imageUpdates } = h.container;
    const body = { action: 'preview', ...(await draft()) };
    expect((await call(pilotRoute.POST, { method: 'POST', params: request.params, body })).status).toBe(401);
    expect(
      (await call(pilotRoute.POST, { ...request, method: 'POST', origin: 'https://elsewhere.example', body }))
        .status,
    ).toBe(403);
    const preview = await call(pilotRoute.POST, { ...request, method: 'POST', body });
    expect(preview.status).toBe(200);
    expect(preview.json.choices.map(({ stackId }: { stackId: string }) => stackId).sort()).toEqual(
      [wiki.id, cache.id].sort(),
    );
    expect(preview.text).not.toMatch(
      /synthetic\/checkout|fixture-read-only|inputFingerprint|blob|https:\/\//,
    );
    expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toBeNull();
    const id = preview.json.id as string;
    const pairIds = preview.json.choices.map(({ pairId }: { pairId: string }) => pairId);
    const verification = { reference: randomUUID(), pairIds };
    const selection = { action: 'approve', id, verification };
    const approve = (pairs: string[], reference = verification.reference) =>
      wudPilot.approve(workspaceId, actor.user.id, id, { reference, pairIds: pairs });
    expect(
      (await call(pilotRoute.POST, { ...request, method: 'POST', body: { ...selection, verified: false } }))
        .status,
    ).toBe(400);
    await expect(approve([pairIds[0], pairIds[0]])).rejects.toThrow('unique set');
    await expect(wudPilot.approve(workspaceId, 'another-user', id, verification)).rejects.toThrow(
      'Preview again',
    );
    const other = await h.container.workspaces.create({ name: 'Other' }, actor.user.id);
    await expect(wudPilot.approve(other.id, actor.user.id, id, verification)).rejects.toThrow(
      'Preview again',
    );
    await expect(approve(['f'.repeat(64)])).rejects.toThrow('Preview again');
    expect(
      (await call(pilotRoute.POST, { ...request, method: 'POST', body: { ...selection, verified: true } }))
        .status,
    ).toBe(202);
    expect(await approve(pairIds.toReversed())).toEqual({ id });
    await expect(approve([pairIds[0]])).rejects.toThrow('Preview again');
    await expect(approve(pairIds, randomUUID())).rejects.toThrow('Preview again');
    await drain();

    const applied = (await wudPilot.status(workspaceId))!;
    expect(applied.status).toBe('applied');
    expect(applied.choices.every(({ confirmRevision }) => !!confirmRevision)).toBe(true);
    expect((await imageUpdates.queue(workspaceId)).counts.suggestions).toBe(0);
    const pilotStack = await imageUpdates.stack(workspaceId, wiki.id);
    const initialRollback = applied.choices.flatMap(({ confirmRevision }) =>
      confirmRevision ? [confirmRevision] : [],
    );
    const previewUpdate = () =>
      h.container.imageUpdateStaging.preview(workspaceId, actor.user.id, [
        { stackId: wiki.id, service: 'app', targetTag: '1.28', source: 'wud' },
      ]);
    expect((await previewUpdate()).files[0]).toMatchObject({ status: 'blocked', token: null });
    expect(pilotStack).toMatchObject({ binding: wikiTarget, bindingRevision: null, bindingHeld: true });
    expect((await imageUpdates.reconciliation(workspaceId)).report?.stacks).toContainEqual(
      expect.objectContaining({ stackId: wiki.id, status: 'hold', reason: 'pilot_confirmation' }),
    );
    expect((await wudPilot.stop(workspaceId, id, actor.user.id)).status).toBe('applied');
    // Exercise the normal refresh job, including its already-enabled image publication policy.
    await imageUpdates.requestRefresh(workspaceId);
    await drain();
    expect((await imageUpdates.queue(workspaceId)).counts.suggestions).toBe(0);
    const confirm = (expectedPilotRevision?: string) =>
      call(stackUpdates.PUT, {
        ...request,
        params: { workspaceId, stackId: wiki.id },
        method: 'PUT',
        body: { ...wikiTarget, expectedRevision: connection.revision, expectedPilotRevision },
      });
    expect((await confirm()).status).toBe(409);
    expect((await confirm(pilotStack.pilotRevision)).status).toBe(200);
    expect((await imageUpdates.stack(workspaceId, wiki.id)).bindingRevision).not.toBe(
      pilotStack.pilotRevision,
    );
    expect((await imageUpdates.queue(workspaceId)).counts.suggestions).toBe(1);
    expect(
      (
        await call(stackUpdates.DELETE, {
          ...request,
          params: { workspaceId, stackId: wiki.id },
          method: 'DELETE',
          body: { expectedRevision: connection.revision, expectedPilotRevision: pilotStack.pilotRevision },
        })
      ).status,
    ).toBe(409);
    await expect(wudPilot.rollback(workspaceId, id, initialRollback, actor.user.id)).rejects.toThrow(
      'rollback list changed',
    );
    const remaining = (await wudPilot.status(workspaceId))!.choices.flatMap(({ confirmRevision }) =>
      confirmRevision ? [confirmRevision] : [],
    );
    const rollback = await wudPilot.rollback(workspaceId, id, remaining, actor.user.id);
    expect(rollback).toMatchObject({ status: 'rolled_back', removed: 1, preserved: 1 });
    expect(await wudPilot.rollback(workspaceId, id, remaining, actor.user.id)).toEqual(rollback);
    expect(await approve(pairIds)).toEqual({ id });
    expect((await imageUpdates.stack(workspaceId, cache.id)).binding).toBeNull();
    expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toEqual(wikiTarget);
    expect((await confirm(pilotStack.pilotRevision)).status).toBe(409);
    const store = openSqlite(h.config.databasePath);
    try {
      for (const table of ['source_drafts', 'deployment_attempts', 'wud_suppressed_stacks']) {
        expect(store.db.$client.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      }
      expect(
        store.db.$client
          .prepare("SELECT count(*) AS n FROM audit_events WHERE action='wud.pilot_applied'")
          .get(),
      ).toEqual({ n: 1 });
      expect(
        store.db.$client
          .prepare('SELECT evidence_reference AS evidence FROM wud_pilot_batches WHERE id = ?')
          .get(id),
      ).toEqual({ evidence: verification.reference });
    } finally {
      store.close();
    }
  });

  it('applies only the independently reviewed subset and does not accept a competing approval', async () => {
    const { h, wiki, cache, workspaceId, preview, approve, drain, wudPilot } = await arrangePilot();
    const first = await preview();
    const second = await preview();
    const outcomes = await Promise.allSettled([approve(first.id, [wiki.id]), approve(second.id, [cache.id])]);
    expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    const accepted = outcomes[0]?.status === 'fulfilled' ? wiki : cache;
    const excluded = accepted === wiki ? cache : wiki;
    await drain();
    expect((await wudPilot.status(workspaceId))?.choices.map(({ stackId }) => stackId)).toEqual([
      accepted.id,
    ]);
    const { imageUpdates } = h.container;
    expect((await imageUpdates.stack(workspaceId, accepted.id)).bindingHeld).toBe(true);
    expect((await imageUpdates.stack(workspaceId, excluded.id)).binding).toBeNull();
  });

  it('holds repeated cross-host and shared-image Swarm candidates while a distinct Compose pair remains eligible', async () => {
    const { h, read, wiki, cache, workspaceId, preview, approve, drain, wudPilot } =
      await arrangePilot('multi-host');
    const { imageUpdates } = h.container;
    const report = (await imageUpdates.reconciliation(workspaceId)).report;
    expect(report?.stacks).toContainEqual(
      expect.objectContaining({
        stackId: wiki.id,
        status: 'review',
        reason: 'multiple_targets',
        targets: expect.arrayContaining([expect.objectContaining({ kind: 'swarm' })]),
      }),
    );
    const first = await preview();
    expect(first.choices.map(({ stackId }) => stackId)).toEqual([cache.id]);
    const snapshot = structuredClone(await read());
    snapshot.rows.reverse();
    read.mockResolvedValue(snapshot);
    await imageUpdates.requestRefresh(workspaceId);
    await drain();
    await expect(approve(first.id, [cache.id])).rejects.toThrow('inputs changed');
    const second = await preview();
    expect(second.choices.map(({ stackId }) => stackId)).toEqual([cache.id]);
    await approve(second.id, [cache.id]);
    await drain();
    expect(await wudPilot.status(workspaceId)).toMatchObject({ status: 'applied' });
    expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toBeNull();
  });

  it('preserves intentional unlink through rollback and rejects stale unlink controls', async () => {
    const { h, actor, wiki, cache, workspaceId, preview, approve, drain, connection, request, wudPilot } =
      await arrangePilot();
    const { imageUpdates } = h.container;
    const { id } = await preview();
    await approve(id, [wiki.id, cache.id]);
    await drain();
    const unlink = (expectedPilotRevision?: string) =>
      call(stackUpdates.DELETE, {
        ...request,
        method: 'DELETE',
        params: { workspaceId, stackId: wiki.id },
        body: { expectedRevision: connection.revision, expectedPilotRevision },
      });
    const { pilotRevision } = await imageUpdates.stack(workspaceId, wiki.id);
    expect((await unlink()).status).toBe(409);
    expect((await unlink(pilotRevision)).status).toBe(200);
    expect((await unlink(pilotRevision)).status).toBe(409);
    const { pilotRevision: remaining } = await imageUpdates.stack(workspaceId, cache.id);
    expect(await wudPilot.rollback(workspaceId, id, [remaining!], actor.user.id)).toMatchObject({
      removed: 1,
      preserved: 1,
    });
    expect((await preview()).choices.map(({ stackId }) => stackId)).toEqual([cache.id]);
  });

  it('keeps provisional scope outside the previous binary’s confirmed source check', async () => {
    const { h, wiki, workspaceId, preview, approve, drain, repository } = await arrangePilot();
    const { id } = await preview();
    await approve(id, [wiki.id]);
    await drain();
    const store = openSqlite(h.config.databasePath);
    try {
      const row = store.db.$client
        .prepare('SELECT source_scope AS scope FROM wud_stack_bindings WHERE stack_id = ?')
        .get(wiki.id) as { scope: string };
      const scope = JSON.parse(row.scope);
      expect(scope).toEqual({
        provisional: { repositoryId: repository.id, branch: 'main', composePath: wiki.composePath },
      });
      // The pre-pilot binary checks all three fields at the top level before image eligibility.
      expect(
        scope.repositoryId === repository.id &&
          scope.branch === 'main' &&
          scope.composePath === wiki.composePath,
      ).toBe(false);
      expect((await h.container.imageUpdates.stack(workspaceId, wiki.id)).bindingRevision).toBeNull();
    } finally {
      store.close();
    }
  });

  it('sends a pilot match to rollback when the WUD connection was replaced after it was applied', async () => {
    const { h, actor, wiki, workspaceId, preview, approve, drain, connection, wudPilot } =
      await arrangePilot();
    const { imageUpdates } = h.container;
    const { id, choices } = await preview();
    expect(choices.every(({ commit }) => /^[a-f0-9]{12}$/.test(commit))).toBe(true);
    await approve(id, [wiki.id]);
    await drain();
    const { pilotRevision } = await imageUpdates.stack(workspaceId, wiki.id);
    const replaced = await imageUpdates.configure(
      workspaceId,
      {
        baseUrl: 'https://wud.example.test',
        token,
        expectedRevision: connection.revision,
        replaceSource: true,
      },
      actor.user.id,
    );
    await expect(
      imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id, replaced.revision, {
        revision: pilotRevision!,
        signal: pilotSignal(),
      }),
    ).rejects.toThrow('roll back the pilot');
    expect(await wudPilot.rollback(workspaceId, id, [pilotRevision!], actor.user.id)).toMatchObject({
      removed: 1,
      preserved: 0,
    });
    expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toBeNull();
  });

  it('rejects confirmation if the snapshot expires during reading', async () => {
    const { h, actor, wiki, workspaceId, preview, approve, drain, connection } = await arrangePilot();
    const { imageUpdates } = h.container;
    const { id } = await preview();
    await approve(id, [wiki.id]);
    await drain();
    const { pilotRevision } = await imageUpdates.stack(workspaceId, wiki.id);
    const choices = imageUpdates.pilotChoices.bind(imageUpdates);
    const expire = vi.spyOn(imageUpdates, 'pilotChoices').mockImplementationOnce(async (...args) => {
      const result = await choices(...args);
      h.clock.advance(30 * 60 * 1000);
      return result;
    });
    try {
      await expect(
        imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id, connection.revision, {
          revision: pilotRevision!,
          signal: pilotSignal(),
        }),
      ).rejects.toThrow('Pilot inputs changed');
      expect(await imageUpdates.stack(workspaceId, wiki.id)).toMatchObject({
        pilotRevision,
        bindingHeld: true,
      });
    } finally {
      expire.mockRestore();
    }
  });

  it('stops an in-flight batch durably and rejects an expired approval across retries', async () => {
    const { h, actor, wiki, workspaceId, preview, approve, drain, wudPilot } = await arrangePilot();
    const first = await preview();
    await approve(first.id, [wiki.id]);
    const { imageUpdates, worker } = h.container;
    const real = imageUpdates.pilotChoices.bind(imageUpdates);
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => {
      started = r;
    });
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    const spy = vi.spyOn(imageUpdates, 'pilotChoices').mockImplementationOnce(async (...args) => {
      started();
      await barrier;
      return real(...args);
    });
    const run = worker.runOnce();
    try {
      await entered;
      expect(await wudPilot.stop(workspaceId, first.id, actor.user.id)).toMatchObject({ status: 'stopped' });
    } finally {
      release();
      await run;
      spy.mockRestore();
    }
    expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toBeNull();
    expect(await approve(first.id, [wiki.id])).toEqual({ id: first.id });
    const expiredPreview = await preview();
    h.clock.advance(10 * 60 * 1000);
    await expect(approve(expiredPreview.id, [wiki.id])).rejects.toThrow('expired');
    const expiresInQueue = await preview();
    await approve(expiresInQueue.id, [wiki.id]);
    h.clock.advance(10 * 60 * 1000);
    await drain();
    expect(await wudPilot.status(workspaceId)).toMatchObject({ status: 'expired' });
    expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toBeNull();
  });

  it.each(['rules', 'connection', 'snapshot', 'source', 'unlink', 'concurrent binding'] as const)(
    'aborts the whole approved batch after a change to %s',
    async (change) => {
      const {
        h,
        actor,
        wiki,
        cache,
        workspaceId,
        preview,
        approve,
        drain,
        saveCheckout,
        wudPilot,
        connection,
        repository,
      } = await arrangePilot();
      const { imageUpdates } = h.container;
      const { id } = await preview();
      await approve(id, [wiki.id, cache.id]);
      const store = openSqlite(h.config.databasePath);
      try {
        const repo = createSqliteRepositories(store.db);
        if (change === 'rules') await saveCheckout('/synthetic/different');
        if (change === 'connection')
          await imageUpdates.configure(
            workspaceId,
            {
              baseUrl: 'https://wud.example.test',
              token,
              expectedRevision: connection.revision,
              replaceSource: true,
            },
            actor.user.id,
          );
        if (change === 'snapshot') {
          const snapshot = (await repo.wud.connection(workspaceId))!.observations;
          if (Array.isArray(snapshot)) throw new Error('Expected current fixture snapshot');
          await repo.wud.recordRefresh(workspaceId, connection.revision, h.clock.now(), {
            observations: snapshot,
            snapshotId: 'fresh-fixture-snapshot',
          });
        }
        if (change === 'source')
          store.db.$client
            .prepare('UPDATE git_repository_connections SET head_sha = ? WHERE id = ?')
            .run('a'.repeat(40), repository.id);
        if (change === 'unlink' || change === 'concurrent binding') {
          await imageUpdates.setBinding(workspaceId, wiki.id, wikiTarget, actor.user.id);
          if (change === 'unlink') await imageUpdates.setBinding(workspaceId, wiki.id, null, actor.user.id);
        }
        await drain();
        expect(await wudPilot.status(workspaceId)).toMatchObject({ status: 'changed' });
        expect((await imageUpdates.stack(workspaceId, cache.id)).binding).toBeNull();
        expect((await imageUpdates.stack(workspaceId, wiki.id)).binding).toEqual(
          change === 'concurrent binding' ? wikiTarget : null,
        );
        const suppression = store.db.$client
          .prepare('SELECT count(*) AS n FROM wud_suppressed_stacks WHERE stack_id = ?')
          .get(wiki.id);
        expect(suppression).toEqual({ n: change === 'unlink' ? 1 : 0 });
      } finally {
        store.close();
      }
    },
  );

  it('fences a reclaimed lease even when the next worker attempt reuses the same owner', async () => {
    const { h, wiki, workspaceId, preview, approve, wudPilot } = await arrangePilot();
    const { id } = await preview();
    await approve(id, [wiki.id]);
    const store = openSqlite(h.config.databasePath);
    try {
      const { jobs } = createSqliteRepositories(store.db);
      const owner = 'fixture-worker';
      const first = (await jobs.claimNext(owner, h.clock.now(), 1_000, [WUD_PILOT_JOB]))!;
      h.clock.advance(1_001);
      await jobs.reclaimExpired(h.clock.now(), () => 0);
      const second = (await jobs.claimNext(owner, h.clock.now(), 10_000, [WUD_PILOT_JOB]))!;
      expect(second.attempts).toBe(first.attempts + 1);
      await wudPilot.execute(first, pilotSignal());
      expect(await wudPilot.status(workspaceId)).toMatchObject({ status: 'pending' });
      await wudPilot.execute(second, pilotSignal());
      await wudPilot.execute(second, pilotSignal());
      expect(await wudPilot.status(workspaceId)).toMatchObject({ status: 'applied' });
      expect(store.db.$client.prepare('SELECT count(*) AS n FROM wud_stack_bindings').get()).toEqual({
        n: 1,
      });
    } finally {
      store.close();
    }
  });
});
