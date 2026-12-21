import { and, asc, eq, gt, isNull, lte, ne } from 'drizzle-orm';
import type { WudBinding } from '@/shared/image-updates';
import type { WudSnapshot } from '@/shared/wud-snapshot';
import {
  wudReconciliationKey,
  type NewWudConnection,
  type WudConnection,
  type WudMappingSource,
  type WudReconciliationInput,
  type WudRepository,
  type WudStackBinding,
} from '@/server/application/wud-ports';
import type { EnqueueJobInput } from '@/server/application/ports';
import { emptyWudRules } from '@/shared/wud-reconciliation';
import type { CredentialRecord } from '@/server/domain/credential';
import { ConflictError } from '@/server/domain/errors';
import {
  gitRepositoryConnections,
  jobs,
  providerCredentials,
  stacks,
  wudConnections,
  wudReconciliationState,
  wudStackBindings,
  wudSuppressedStacks,
} from '../schema';
import type { SqliteDb } from './database';

const changed = () => new ConflictError('The WUD connection changed. Reload and try again.');

function snapshotColumns(snapshot: WudSnapshot, revision: string, at: Date) {
  const observations = [];
  const partial = [];
  for (const row of snapshot.rows) {
    if ('observation' in row) observations.push(row.observation);
    else partial.push(row);
  }
  // Older binaries keep using the accepted observations array during rollback.
  return { observations, observationIntake: { revision, readAt: at.getTime(), partial } };
}

function currentSource(record: typeof wudConnections.$inferSelect) {
  return record.sourceUrl === record.baseUrl && record.sourceId ? record.sourceId : record.revision;
}

function asConnection(record: typeof wudConnections.$inferSelect): WudConnection {
  const { observationIntake, observations, sourceUrl: _sourceUrl, ...connection } = record;
  // Earlier binaries write the original columns only. Their snapshot has no matching intake or new ID.
  const complete =
    observationIntake?.revision === connection.revision &&
    observationIntake.readAt === connection.lastSuccessAt.getTime();
  return {
    ...connection,
    sourceId: currentSource(record),
    snapshotId:
      (complete ? connection.snapshotId : null) ??
      [connection.revision, connection.lastSuccessAt.getTime()].join(':'),
    observations: complete
      ? { rows: [...observations.map((observation) => ({ observation })), ...observationIntake.partial] }
      : observations,
  };
}

type WudStore = Pick<SqliteDb, 'select' | 'insert' | 'update' | 'transaction'>;

export class SqliteWudRepository implements WudRepository {
  constructor(
    private readonly db: SqliteDb,
    private readonly enqueue: (tx: WudStore, input: EnqueueJobInput) => void,
  ) {}

  async connection(workspaceId: string): Promise<WudConnection | null> {
    return this.#connection(this.db, workspaceId);
  }

  #connection(db: Pick<SqliteDb, 'select'>, workspaceId: string) {
    const record = db.select().from(wudConnections).where(eq(wudConnections.workspaceId, workspaceId)).get();
    return record ? asConnection(record) : null;
  }

  async dueConnections(before: Date) {
    return this.db
      .select({ workspaceId: wudConnections.workspaceId, revision: wudConnections.revision })
      .from(wudConnections)
      .where(lte(wudConnections.lastAttemptAt, before))
      .all();
  }

  async saveConnection(
    connection: NewWudConnection,
    credential: CredentialRecord,
    expectedRevision: string | null,
    reconcile?: EnqueueJobInput,
    replaceSource = false,
  ) {
    this.db.transaction((tx) => {
      const current = tx
        .select()
        .from(wudConnections)
        .where(eq(wudConnections.workspaceId, connection.workspaceId))
        .get();
      if ((current?.revision ?? null) !== expectedRevision) throw changed();
      tx.insert(providerCredentials).values(credential).run();
      const record = {
        ...connection,
        sourceId:
          !replaceSource && current?.baseUrl === connection.baseUrl
            ? currentSource(current)
            : connection.sourceId,
        sourceUrl: connection.baseUrl,
        ...snapshotColumns(connection.observations, connection.revision, connection.lastSuccessAt),
      };
      if (!current) {
        tx.insert(wudConnections).values(record).run();
      } else {
        tx.update(wudConnections)
          .set(record)
          .where(eq(wudConnections.workspaceId, current.workspaceId))
          .run();
        tx.delete(providerCredentials).where(eq(providerCredentials.id, current.credentialId)).run();
      }
      if (reconcile) this.enqueue(tx, reconcile);
    });
  }

  async removeConnection(workspaceId: string, expectedRevision: string): Promise<void> {
    this.db.transaction((tx) => {
      const current = tx
        .select()
        .from(wudConnections)
        .where(eq(wudConnections.workspaceId, workspaceId))
        .get();
      if (current?.revision !== expectedRevision) throw changed();
      tx.delete(wudConnections).where(eq(wudConnections.workspaceId, workspaceId)).run();
      tx.delete(providerCredentials).where(eq(providerCredentials.id, current.credentialId)).run();
    });
  }

  async recordRefresh(
    workspaceId: string,
    revision: string,
    at: Date,
    result: Parameters<WudRepository['recordRefresh']>[3],
  ) {
    return this.db.transaction((tx) => {
      const updated = tx
        .update(wudConnections)
        .set(
          'observations' in result
            ? {
                ...snapshotColumns(result.observations, revision, at),
                snapshotId: result.snapshotId,
                lastSuccessAt: at,
                lastAttemptAt: at,
                lastError: null,
              }
            : { lastAttemptAt: at, lastError: result.error },
        )
        .where(
          and(
            eq(wudConnections.workspaceId, workspaceId),
            eq(wudConnections.revision, revision),
            lte(wudConnections.lastAttemptAt, at),
          ),
        )
        .run();
      if (updated.changes && 'observations' in result && result.reconcile) this.enqueue(tx, result.reconcile);
      return updated.changes === 1;
    });
  }

  async bindings(workspaceId: string) {
    return this.#scopedStacks(this.db, workspaceId).flatMap(({ binding }) => (binding ? [binding] : []));
  }

  async saveDiscoveredBinding(
    workspaceId: string,
    snapshot: Pick<WudConnection, 'revision' | 'lastSuccessAt' | 'snapshotId'>,
    source: WudMappingSource,
    binding: WudBinding,
    revision: string,
    confirmedAt: Date,
    reconcile?: EnqueueJobInput,
  ): Promise<boolean> {
    return this.db.transaction((tx) => {
      const connection = tx
        .select()
        .from(wudConnections)
        .where(
          and(
            eq(wudConnections.workspaceId, workspaceId),
            eq(wudConnections.revision, snapshot.revision),
            eq(wudConnections.lastSuccessAt, snapshot.lastSuccessAt),
            isNull(wudConnections.lastError),
          ),
        )
        .get();
      if (!connection || asConnection(connection).snapshotId !== snapshot.snapshotId) return false;
      const stack = tx
        .select({
          id: stacks.id,
          repositoryId: stacks.repositoryId,
          composePath: stacks.composePath,
          branch: gitRepositoryConnections.defaultBranch,
        })
        .from(stacks)
        .innerJoin(gitRepositoryConnections, eq(gitRepositoryConnections.id, stacks.repositoryId))
        .where(
          and(
            eq(stacks.id, source.id),
            eq(stacks.workspaceId, workspaceId),
            eq(stacks.repositoryId, source.repositoryId),
            eq(stacks.rootPath, source.rootPath),
            eq(stacks.composePath, source.composePath),
            eq(gitRepositoryConnections.workspaceId, workspaceId),
            eq(gitRepositoryConnections.headSha, source.commitSha),
          ),
        )
        .get();
      if (!stack) return false;
      const { id, ...sourceScope } = stack;
      const inserted = tx
        .insert(wudStackBindings)
        .values({
          workspaceId,
          stackId: id,
          ...binding,
          sourceId: currentSource(connection),
          sourceScope,
          revision,
          confirmedAt,
          provenance: 'confirmed',
        })
        .onConflictDoNothing()
        .run();
      if (!inserted.changes) return false;
      tx.delete(wudSuppressedStacks).where(eq(wudSuppressedStacks.stackId, id)).run();
      if (reconcile) this.enqueue(tx, reconcile);
      return true;
    });
  }

  async setBinding(
    workspaceId: string,
    stackId: string,
    binding: WudBinding | null,
    revision: string,
    expectedConnectionRevision: string | null,
    confirmedAt: Date,
    reconcile?: EnqueueJobInput,
  ) {
    return this.db.transaction((tx) => {
      const connection = this.#connection(tx, workspaceId);
      if ((connection?.revision ?? null) !== expectedConnectionRevision) throw changed();
      if (!binding) {
        const deleted = tx
          .delete(wudStackBindings)
          .where(and(eq(wudStackBindings.workspaceId, workspaceId), eq(wudStackBindings.stackId, stackId)))
          .run();
        if (deleted.changes === 0) return false;
        tx.insert(wudSuppressedStacks).values({ workspaceId, stackId }).onConflictDoNothing().run();
        if (reconcile) this.enqueue(tx, reconcile);
        return true;
      }
      const duplicate =
        connection &&
        tx
          .select({ id: wudStackBindings.stackId })
          .from(wudStackBindings)
          .where(
            and(
              eq(wudStackBindings.workspaceId, workspaceId),
              eq(wudStackBindings.sourceId, connection.sourceId),
              eq(wudStackBindings.watcher, binding.watcher),
              eq(wudStackBindings.project, binding.project),
              ne(wudStackBindings.stackId, stackId),
            ),
          )
          .get();
      if (duplicate)
        throw new ConflictError('This watcher and Compose project are already matched to another stack.');
      const sourceScope = tx
        .select({
          repositoryId: stacks.repositoryId,
          composePath: stacks.composePath,
          branch: gitRepositoryConnections.defaultBranch,
        })
        .from(stacks)
        .innerJoin(gitRepositoryConnections, eq(gitRepositoryConnections.id, stacks.repositoryId))
        .where(and(eq(stacks.id, stackId), eq(stacks.workspaceId, workspaceId)))
        .get();
      if (!sourceScope) throw new ConflictError('The tracked stack changed. Reload and try again.');
      const scoped = {
        ...binding,
        sourceId: connection?.sourceId ?? null,
        sourceScope,
        revision,
        confirmedAt,
        provenance: 'confirmed' as const,
      };
      tx.insert(wudStackBindings)
        .values({ workspaceId, stackId, ...scoped })
        .onConflictDoUpdate({ target: wudStackBindings.stackId, set: scoped })
        .run();
      tx.delete(wudSuppressedStacks).where(eq(wudSuppressedStacks.stackId, stackId)).run();
      if (reconcile) this.enqueue(tx, reconcile);
      return true;
    });
  }

  #scopedStacks(db: Pick<SqliteDb, 'select'>, workspaceId: string): WudReconciliationInput['stacks'] {
    return db
      .select({
        stack: stacks,
        branch: gitRepositoryConnections.defaultBranch,
        head: gitRepositoryConnections.headSha,
        binding: wudStackBindings,
        suppressed: wudSuppressedStacks.stackId,
      })
      .from(stacks)
      .innerJoin(gitRepositoryConnections, eq(gitRepositoryConnections.id, stacks.repositoryId))
      .leftJoin(wudStackBindings, eq(wudStackBindings.stackId, stacks.id))
      .leftJoin(wudSuppressedStacks, eq(wudSuppressedStacks.stackId, stacks.id))
      .where(eq(stacks.workspaceId, workspaceId))
      .orderBy(asc(stacks.id))
      .all()
      .map(({ stack, branch, head, binding, suppressed }) => {
        let current: WudStackBinding | null = null;
        if (binding) {
          const { sourceScope, ...values } = binding;
          current = {
            ...values,
            sourceCurrent:
              sourceScope?.repositoryId === stack.repositoryId &&
              sourceScope.branch === branch &&
              sourceScope.composePath === stack.composePath,
          };
        }
        return { ...stack, branch, head, binding: current, suppressed: suppressed !== null };
      });
  }

  #reconciliationInput(db: Pick<SqliteDb, 'select'>, workspaceId: string): WudReconciliationInput | null {
    const connection = this.#connection(db, workspaceId);
    if (!connection) return null;
    const state = db
      .select()
      .from(wudReconciliationState)
      .where(eq(wudReconciliationState.workspaceId, workspaceId))
      .get();
    const current = state?.sourceId === connection.sourceId ? state : null;
    return {
      connection,
      rules: current?.rules ?? emptyWudRules,
      rulesRevision: current?.rulesRevision ?? null,
      report: current?.report ?? null,
      reportKey: current?.reportKey ?? null,
      stacks: this.#scopedStacks(db, workspaceId),
    };
  }

  async reconciliationInput(workspaceId: string) {
    return this.db.transaction((tx) => this.#reconciliationInput(tx, workspaceId));
  }

  async saveReconciliation(
    ...[workspaceId, key, report, job, now]: Parameters<WudRepository['saveReconciliation']>
  ) {
    if (!job.leaseOwner) return false;
    return this.db.transaction((tx) => {
      const lease = tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.id, job.id),
            eq(jobs.status, 'running'),
            eq(jobs.leaseOwner, job.leaseOwner!),
            gt(jobs.leaseExpiresAt, now),
          ),
        )
        .get();
      const input = this.#reconciliationInput(tx, workspaceId);
      if (!lease || !input || wudReconciliationKey(input) !== key) return false;
      const sameSource = {
        sourceId: input.connection.sourceId,
        rulesRevision: input.rulesRevision,
        rules: input.rulesRevision ? input.rules : null,
        report,
        reportKey: key,
      };
      tx.insert(wudReconciliationState)
        .values({ workspaceId, ...sameSource })
        .onConflictDoUpdate({ target: wudReconciliationState.workspaceId, set: sameSource })
        .run();
      return true;
    });
  }

  async saveReconciliationRules(
    ...[workspaceId, connectionRevision, previousRulesRevision, rulesRevision, rules, reconcile]: Parameters<
      WudRepository['saveReconciliationRules']
    >
  ) {
    return this.db.transaction((tx) => {
      const input = this.#reconciliationInput(tx, workspaceId);
      if (input?.connection.revision !== connectionRevision || input.rulesRevision !== previousRulesRevision)
        return false;
      const saved = {
        sourceId: input.connection.sourceId,
        rulesRevision,
        rules,
        report: input.report,
        reportKey: null,
      };
      tx.insert(wudReconciliationState)
        .values({ workspaceId, ...saved })
        .onConflictDoUpdate({ target: wudReconciliationState.workspaceId, set: saved })
        .run();
      if (reconcile) this.enqueue(tx, reconcile);
      return true;
    });
  }
}
