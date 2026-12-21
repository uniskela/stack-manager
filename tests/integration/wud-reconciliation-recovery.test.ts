import { afterEach, describe, expect, it, vi } from 'vitest';
import * as stackUpdates from '@/app/api/workspaces/[workspaceId]/stacks/[stackId]/image-updates/route';
import { WUD_RECONCILE_JOB } from '@/server/application/image-update-service';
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

async function arrange() {
  git = await startGitServer();
  git.createRepo('fixture.git', ['main']);
  git.commitFiles('fixture.git', 'main', {
    'cache/compose.yaml': 'services:\n  cache: {image: redis:7.2}\n',
  });
  const snapshot = normalizeWudSnapshot([
    {
      watcher: wikiTarget.watcher,
      labels: { 'com.docker.compose.project': wikiTarget.project, 'com.docker.compose.service': 'app' },
      image: { registry: { url: 'docker.io' }, name: 'library/nginx', tag: { value: '1.27' } },
      updateAvailable: true,
      result: { tag: '1.28' },
    },
    {
      watcher: cacheTarget.watcher,
      labels: { 'com.docker.compose.project': cacheTarget.project, 'com.docker.compose.service': 'cache' },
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
    await imageUpdates.saveReconciliationRules(
      workspaceId,
      connection.revision,
      {
        destinations: [
          {
            repositoryId: repository.id,
            branch: 'main',
            composePath: wiki.composePath,
            kind: 'compose',
            ...wikiTarget,
          },
        ],
        checkouts: [],
        clusters: [],
      },
      actor.user.id,
    );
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
