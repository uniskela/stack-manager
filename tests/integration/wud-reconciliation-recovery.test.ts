import { afterEach, describe, expect, it, vi } from 'vitest';
import * as identitySetup from '@/app/api/workspaces/[workspaceId]/image-updates/reconciliation/identity/route';
import * as reportRoute from '@/app/api/workspaces/[workspaceId]/image-updates/reconciliation/route';
import * as stackUpdates from '@/app/api/workspaces/[workspaceId]/stacks/[stackId]/image-updates/route';
import { WUD_RECONCILE_JOB, WUD_REFRESH_JOB } from '@/server/application/image-update-service';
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

async function arrange(sharedCheckout = false) {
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
