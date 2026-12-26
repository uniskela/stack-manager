import { and, asc, desc, eq, gt, isNull, lte, ne, or } from 'drizzle-orm';
import type { WudBinding } from '@/shared/image-updates';
import type { WudPilotChoice, WudPilotView } from '@/shared/wud-pilot';
import type { WudSnapshot } from '@/shared/wud-snapshot';
import {
  wudPilotInputFingerprint,
  wudReconciliationKey,
  type NewWudConnection,
  type NewWudPortainerConnection,
  type WudConnection,
  type WudMappingSource,
  type WudPortainerConnection,
  type WudReconciliationInput,
  type WudRepository,
  type WudStackBinding,
} from '@/server/application/wud-ports';
import { isStaleWudSnapshot } from '@/server/application/wud-pilot-ports';
import type { AuditAction } from '@/server/domain/audit';
import type { EnqueueJobInput } from '@/server/application/ports';
import { emptyWudRules } from '@/shared/wud-reconciliation';
import type { CredentialRecord } from '@/server/domain/credential';
import { ConflictError, NotFoundError } from '@/server/domain/errors';
import {
  auditEvents,
  gitRepositoryConnections,
  jobs,
  providerCredentials,
  stacks,
  wudConnections,
  wudPilotBatches,
  wudPortainerConnections,
  wudReconciliationState,
  wudStackBindings,
  wudSuppressedStacks,
} from '../schema';
import type { SqliteDb } from './database';

type PilotRow = typeof wudPilotBatches.$inferSelect;

const pilotChanged = () =>
  new ConflictError('Pilot inputs changed. Review a fresh preview.', 'wud_pilot_changed');

const changed = () => new ConflictError('The WUD connection changed. Reload and try again.');

const portainerChanged = () => new ConflictError('The Portainer connection changed. Reload and try again.');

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
    pilot?: { revision: string; promotion?: { inputFingerprint: string; now: () => Date } },
  ) {
    return this.db.transaction(
      (tx) => {
        const connection = this.#connection(tx, workspaceId);
        if ((connection?.revision ?? null) !== expectedConnectionRevision) throw changed();
        const current = tx
          .select()
          .from(wudStackBindings)
          .where(and(eq(wudStackBindings.workspaceId, workspaceId), eq(wudStackBindings.stackId, stackId)))
          .get();
        if (
          (pilot || current?.provenance === 'pilot') &&
          (!pilot || current?.provenance !== 'pilot' || current.revision !== pilot.revision)
        )
          throw pilotChanged();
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
        if (pilot) {
          const input = this.#reconciliationInput(tx, workspaceId);
          const { promotion } = pilot;
          if (
            !promotion ||
            !input ||
            isStaleWudSnapshot(input.connection, promotion.now()) ||
            current?.watcher !== binding.watcher ||
            current.project !== binding.project ||
            wudPilotInputFingerprint(input) !== promotion.inputFingerprint
          )
            throw pilotChanged();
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
      },
      { behavior: 'immediate' },
    );
  }

  #pilot(db: Pick<SqliteDb, 'select'>, workspaceId: string, id?: string) {
    return db
      .select()
      .from(wudPilotBatches)
      .where(and(eq(wudPilotBatches.workspaceId, workspaceId), id ? eq(wudPilotBatches.id, id) : undefined))
      .orderBy(desc(wudPilotBatches.sequence))
      .get();
  }

  #pilotBinding(db: Pick<SqliteDb, 'select'>, batch: PilotRow, index: number) {
    const pair = batch.pairs[index]!;
    const revision = batch.appliedRevisions?.[index];
    if (!revision) return;
    return db
      .select({ revision: wudStackBindings.revision })
      .from(wudStackBindings)
      .where(
        and(
          eq(wudStackBindings.stackId, pair.stackId),
          eq(wudStackBindings.workspaceId, batch.workspaceId),
          eq(wudStackBindings.sourceId, batch.sourceId),
          eq(wudStackBindings.watcher, pair.watcher),
          eq(wudStackBindings.project, pair.project),
          eq(wudStackBindings.revision, revision),
          eq(wudStackBindings.provenance, 'pilot'),
        ),
      )
      .get()?.revision;
  }

  #pilotView(db: Pick<SqliteDb, 'select'>, batch: PilotRow, now: Date): WudPilotView {
    const { id, status, expiresAt, pairs, removed, preserved } = batch;
    const choices = pairs.map(
      ({ stackId, stackName, watcher, project, repositoryName, branch, composePath }, index) => {
        const choice: WudPilotChoice = {
          stackId,
          stackName,
          watcher,
          project,
          repositoryName,
          branch,
          composePath,
        };
        return { ...choice, confirmRevision: this.#pilotBinding(db, batch, index) ?? null };
      },
    );
    return {
      id,
      choices,
      removed,
      preserved,
      expiresAt: expiresAt.toISOString(),
      status: status === 'pending' && expiresAt <= now ? 'expired' : status,
    };
  }

  #auditPilot(
    tx: Pick<SqliteDb, 'insert'>,
    batch: Pick<PilotRow, 'id' | 'workspaceId'>,
    action: AuditAction,
    actorUserId: string,
    now: Date,
    counts: Record<string, number> = {},
  ) {
    tx.insert(auditEvents)
      .values({
        id: batch.id + ':' + action,
        action,
        actorUserId,
        workspaceId: batch.workspaceId,
        createdAt: now,
        outcome: 'success',
        entityType: 'wud_pilot',
        entityId: batch.id,
        meta: counts,
      })
      .run();
  }

  async latestPilot(workspaceId: string, now: Date) {
    return this.db.transaction((tx) => {
      const batch = this.#pilot(tx, workspaceId);
      return batch ? this.#pilotView(tx, batch, now) : null;
    });
  }

  async pilot(workspaceId: string, id: string) {
    return this.#pilot(this.db, workspaceId, id) ?? null;
  }

  async approvePilot(...[approval, previousId, job, clockNow]: Parameters<WudRepository['approvePilot']>) {
    this.db.transaction(
      (tx) => {
        const now = clockNow();
        const existing = this.#pilot(tx, approval.workspaceId, approval.id);
        if (existing) {
          if (
            existing.actorUserId !== approval.actorUserId ||
            existing.evidenceReference !== approval.evidenceReference ||
            JSON.stringify(existing.pairs) !== JSON.stringify(approval.pairs)
          )
            throw pilotChanged();
          return;
        }
        const latest = this.#pilot(tx, approval.workspaceId);
        if (
          (latest?.id ?? null) !== previousId ||
          (latest?.status === 'pending' && latest.expiresAt > now) ||
          (latest?.status === 'applied' &&
            latest.pairs.some((_, index) => this.#pilotBinding(tx, latest, index)))
        )
          throw new ConflictError('Finish, stop or roll back the current pilot before approving another.');
        const input = this.#reconciliationInput(tx, approval.workspaceId);
        if (
          !input ||
          approval.expiresAt <= now ||
          isStaleWudSnapshot(input.connection, now) ||
          wudPilotInputFingerprint(input) !== approval.inputFingerprint
        )
          throw pilotChanged();
        tx.insert(wudPilotBatches)
          .values({ ...approval, status: 'pending' })
          .run();
        this.enqueue(tx, job);
        this.#auditPilot(tx, approval, 'wud.pilot_approved', approval.actorUserId, now, {
          pairs: approval.pairs.length,
        });
      },
      { behavior: 'immediate' },
    );
  }

  async finishPilot(...[batch, job, clockNow, result, reconcile]: Parameters<WudRepository['finishPilot']>) {
    this.db.transaction(
      (tx) => {
        const now = clockNow();
        const current = this.#pilot(tx, batch.workspaceId, batch.id);
        if (current?.status !== 'pending' || !job.leaseOwner) return;
        const lease = tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(
            and(
              eq(jobs.id, current.id),
              eq(jobs.id, job.id),
              eq(jobs.status, 'running'),
              eq(jobs.leaseOwner, job.leaseOwner),
              eq(jobs.attempts, job.attempts),
              gt(jobs.leaseExpiresAt, now),
            ),
          )
          .get();
        if (!lease) return;
        const setStatus = (status: PilotRow['status'], appliedRevisions?: string[]) =>
          tx
            .update(wudPilotBatches)
            .set({ status, appliedRevisions })
            .where(eq(wudPilotBatches.id, current.id))
            .run();
        if (current.expiresAt <= now) {
          setStatus('expired');
          return;
        }
        const input = this.#reconciliationInput(tx, current.workspaceId);
        if (
          !input ||
          isStaleWudSnapshot(input.connection, now) ||
          wudPilotInputFingerprint(input) !== current.inputFingerprint ||
          result.status === 'changed'
        ) {
          setStatus('changed');
          return;
        }
        const byId = new Map(input.stacks.map((stack) => [stack.id, stack]));
        const claimed = new Set(
          input.stacks.flatMap(({ binding }) =>
            binding?.sourceId === current.sourceId
              ? [JSON.stringify([binding.watcher, binding.project])]
              : [],
          ),
        );
        for (const pair of current.pairs) {
          const stack = byId.get(pair.stackId);
          const target = JSON.stringify([pair.watcher, pair.project]);
          if (!stack || stack.binding || stack.suppressed || claimed.has(target)) {
            setStatus('changed');
            return;
          }
          claimed.add(target);
        }
        if (result.revisions.length !== current.pairs.length) throw new Error('Invalid WUD pilot revisions.');
        tx.insert(wudStackBindings)
          .values(
            current.pairs.map((pair, index) => ({
              workspaceId: current.workspaceId,
              stackId: pair.stackId,
              watcher: pair.watcher,
              project: pair.project,
              sourceId: current.sourceId,
              revision: result.revisions[index]!,
              provenance: 'pilot' as const,
              // Earlier binaries require a top-level source scope for update eligibility.
              sourceScope: {
                provisional: {
                  repositoryId: pair.repositoryId,
                  branch: pair.branch,
                  composePath: pair.composePath,
                },
              },
            })),
          )
          .run();
        setStatus('applied', result.revisions);
        if (reconcile) this.enqueue(tx, reconcile);
        this.#auditPilot(tx, current, 'wud.pilot_applied', current.actorUserId, now, {
          inserted: current.pairs.length,
        });
      },
      { behavior: 'immediate' },
    );
  }

  async stopPilot(workspaceId: string, id: string, actorUserId: string, now: Date) {
    return this.db.transaction(
      (tx) => {
        const batch = this.#pilot(tx, workspaceId, id);
        if (!batch) throw new NotFoundError('Pilot batch not found.');
        if (batch.status === 'pending') {
          batch.status = batch.expiresAt <= now ? 'expired' : 'stopped';
          tx.update(wudPilotBatches).set({ status: batch.status }).where(eq(wudPilotBatches.id, id)).run();
          this.#auditPilot(tx, batch, 'wud.pilot_stopped', actorUserId, now);
        }
        return this.#pilotView(tx, batch, now);
      },
      { behavior: 'immediate' },
    );
  }

  async rollbackPilot(
    ...[workspaceId, id, expectedRevisions, actorUserId, now, reconcile]: Parameters<
      WudRepository['rollbackPilot']
    >
  ) {
    return this.db.transaction(
      (tx) => {
        const batch = this.#pilot(tx, workspaceId, id);
        if (!batch) throw new NotFoundError('Pilot batch not found.');
        if (batch.status === 'rolled_back') return this.#pilotView(tx, batch, now);
        if (batch.status !== 'applied') throw new ConflictError('Only an applied pilot can be rolled back.');
        const removable = batch.pairs.flatMap((pair, index) => {
          const revision = this.#pilotBinding(tx, batch, index);
          return revision ? [{ stackId: pair.stackId, revision }] : [];
        });
        const expected = new Set(expectedRevisions);
        if (
          expected.size !== expectedRevisions.length ||
          expected.size !== removable.length ||
          !removable.every(({ revision }) => expected.has(revision))
        ) {
          throw new ConflictError(
            'The rollback list changed. Review the current matches again.',
            'wud_pilot_changed',
          );
        }
        let removed = 0;
        for (const { stackId, revision } of removable) {
          removed += tx
            .delete(wudStackBindings)
            .where(
              and(
                eq(wudStackBindings.workspaceId, workspaceId),
                eq(wudStackBindings.stackId, stackId),
                eq(wudStackBindings.revision, revision),
                eq(wudStackBindings.provenance, 'pilot'),
              ),
            )
            .run().changes;
        }
        const result = { status: 'rolled_back' as const, removed, preserved: batch.pairs.length - removed };
        tx.update(wudPilotBatches).set(result).where(eq(wudPilotBatches.id, id)).run();
        if (reconcile && removed > 0) this.enqueue(tx, reconcile);
        this.#auditPilot(tx, batch, 'wud.pilot_rolled_back', actorUserId, now, {
          removed,
          preserved: result.preserved,
        });
        return this.#pilotView(tx, { ...batch, ...result }, now);
      },
      { behavior: 'immediate' },
    );
  }

  #portainerConnection(db: Pick<SqliteDb, 'select'>, workspaceId: string): WudPortainerConnection | null {
    return (
      db
        .select()
        .from(wudPortainerConnections)
        .where(eq(wudPortainerConnections.workspaceId, workspaceId))
        .get() ?? null
    );
  }

  async portainerConnection(workspaceId: string): Promise<WudPortainerConnection | null> {
    return this.#portainerConnection(this.db, workspaceId);
  }

  async savePortainerConnection(
    connection: NewWudPortainerConnection,
    credential: CredentialRecord,
    expectedRevision: string | null,
    reconcile?: EnqueueJobInput,
  ): Promise<void> {
    this.db.transaction(
      (tx) => {
        const current = this.#portainerConnection(tx, connection.workspaceId);
        if ((current?.revision ?? null) !== expectedRevision) throw portainerChanged();
        tx.insert(providerCredentials).values(credential).run();
        const record = { ...connection, derivedAuthority: null };
        if (!current) {
          tx.insert(wudPortainerConnections).values(record).run();
        } else {
          tx.update(wudPortainerConnections)
            .set(record)
            .where(eq(wudPortainerConnections.workspaceId, current.workspaceId))
            .run();
          tx.delete(providerCredentials).where(eq(providerCredentials.id, current.credentialId)).run();
        }
        if (reconcile) this.enqueue(tx, reconcile);
      },
      { behavior: 'immediate' },
    );
  }

  async removePortainerConnection(
    workspaceId: string,
    expectedRevision: string,
    reconcile?: EnqueueJobInput,
  ): Promise<void> {
    this.db.transaction(
      (tx) => {
        const current = this.#portainerConnection(tx, workspaceId);
        if (current?.revision !== expectedRevision) throw portainerChanged();
        tx.delete(wudPortainerConnections).where(eq(wudPortainerConnections.workspaceId, workspaceId)).run();
        tx.delete(providerCredentials).where(eq(providerCredentials.id, current.credentialId)).run();
        if (reconcile) this.enqueue(tx, reconcile);
      },
      { behavior: 'immediate' },
    );
  }

  async recordPortainerRefresh(
    workspaceId: string,
    revision: string,
    at: Date,
    result: Parameters<WudRepository['recordPortainerRefresh']>[3],
  ): Promise<boolean> {
    return this.db.transaction(
      (tx) => {
        const updated = tx
          .update(wudPortainerConnections)
          .set(
            'derivedAuthority' in result
              ? {
                  derivedAuthority: result.derivedAuthority,
                  lastSuccessAt: at,
                  lastAttemptAt: at,
                  lastError: null,
                }
              : {
                  lastAttemptAt: at,
                  lastError: result.error,
                },
          )
          .where(
            and(
              eq(wudPortainerConnections.workspaceId, workspaceId),
              eq(wudPortainerConnections.revision, revision),
              or(
                isNull(wudPortainerConnections.lastAttemptAt),
                lte(wudPortainerConnections.lastAttemptAt, at),
              ),
            ),
          )
          .run();
        if (updated.changes && result.reconcile) this.enqueue(tx, result.reconcile);
        return updated.changes === 1;
      },
      { behavior: 'immediate' },
    );
  }

  #scopedStacks(db: Pick<SqliteDb, 'select'>, workspaceId: string): WudReconciliationInput['stacks'] {
    return db
      .select({
        stack: stacks,
        branch: gitRepositoryConnections.defaultBranch,
        repositoryName: gitRepositoryConnections.name,
        remoteUrl: gitRepositoryConnections.remoteUrl,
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
      .map(({ stack, branch, repositoryName, remoteUrl, head, binding, suppressed }) => {
        let current: WudStackBinding | null = null;
        if (binding) {
          const { sourceScope, ...values } = binding;
          const scope =
            sourceScope && 'provisional' in sourceScope
              ? binding.provenance === 'pilot'
                ? sourceScope.provisional
                : null
              : sourceScope;
          current = {
            ...values,
            sourceCurrent:
              scope?.repositoryId === stack.repositoryId &&
              scope.branch === branch &&
              scope.composePath === stack.composePath,
          };
        }
        return {
          ...stack,
          branch,
          repositoryName,
          remoteUrl,
          head,
          binding: current,
          suppressed: suppressed !== null,
        };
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
      portainer: this.#portainerConnection(db, workspaceId),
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
    ...[workspaceId, inputKey, rulesRevision, rules, reconcile]: Parameters<
      WudRepository['saveReconciliationRules']
    >
  ) {
    return this.db.transaction((tx) => {
      const input = this.#reconciliationInput(tx, workspaceId);
      if (!input || wudReconciliationKey(input) !== inputKey) return false;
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
