import { and, asc, count, desc, eq, gt, inArray, isNull, lt, lte, ne, notInArray, or } from 'drizzle-orm';
import type {
  DeploymentRepository,
  AuditRepository,
  CredentialRepository,
  EnqueueJobInput,
  GitRepositoryConnectionRepository,
  GitWebhookDeliveryRepository,
  JobRepository,
  Repositories,
  SessionRepository,
  SourceDraftRepository,
  StackRepository,
  UserRepository,
  WorkspaceRepository,
} from '@/server/application/ports';
import type { AuditAction, AuditEvent } from '@/server/domain/audit';
import type { CredentialRecord } from '@/server/domain/credential';
import type { SourceDraft } from '@/server/domain/draft';
import type { GitRepositoryConnection } from '@/server/domain/git-repository';
import type { Job } from '@/server/domain/job';
import type { Stack } from '@/server/domain/stack';
import type { User } from '@/server/domain/user';
import {
  deploymentBindings,
  deploymentAttempts,
  auditEvents,
  gitRepositoryConnections,
  gitWebhookDeliveries,
  jobs,
  providerCredentials,
  sessions,
  sourceDrafts,
  stacks,
  users,
  workspaces,
  wudConnections,
} from '../schema';
import { ConflictError, AuthenticationError } from '@/server/domain/errors';
import type { SqliteDb } from './database';
import { SqliteDeploymentRoutingRepository, automaticSourceValid } from './routing';
import { SqliteWudRepository } from './wud';

type UserRow = typeof users.$inferSelect;
type JobRow = typeof jobs.$inferSelect;

const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  role: r.role,
  gitAuthorName: r.gitAuthorName,
  gitAuthorEmail: r.gitAuthorEmail,
  createdAt: r.createdAt,
  lastLoginAt: r.lastLoginAt,
  disabledAt: r.disabledAt,
});

const toJob = (r: JobRow): Job => ({ ...r });

class SqliteUserRepository implements UserRepository {
  constructor(private readonly db: SqliteDb) {}

  async count() {
    return this.db.select({ n: count() }).from(users).get()?.n ?? 0;
  }

  async findById(id: string) {
    const row = this.db.select().from(users).where(eq(users.id, id)).get();
    return row ? toUser(row) : null;
  }

  async findByUsername(username: string) {
    const row = this.db.select().from(users).where(eq(users.username, username)).get();
    return row ? { ...toUser(row), passwordHash: row.passwordHash } : null;
  }

  async createFirstAdmin(user: Parameters<UserRepository['createFirstAdmin']>[0]) {
    // better-sqlite3 transactions are synchronous and serialised, so count+insert is atomic.
    return this.db.transaction((tx) => {
      const existing = tx.select({ n: count() }).from(users).get()?.n ?? 0;
      if (existing > 0) return null;
      tx.insert(users)
        .values({ ...user, updatedAt: user.createdAt })
        .run();
      return toUser({ ...user, updatedAt: user.createdAt });
    });
  }

  async recordLogin(id: string, at: Date) {
    this.db.update(users).set({ lastLoginAt: at, updatedAt: at }).where(eq(users.id, id)).run();
  }

  async updatePasswordHash(id: string, passwordHash: string, updatedAt: Date) {
    this.db.update(users).set({ passwordHash, updatedAt }).where(eq(users.id, id)).run();
  }

  async updateGitIdentity(id: string, identity: { name: string; email: string } | null, updatedAt: Date) {
    this.db
      .update(users)
      .set({
        gitAuthorName: identity?.name ?? null,
        gitAuthorEmail: identity?.email ?? null,
        updatedAt,
      })
      .where(eq(users.id, id))
      .run();
  }
}

class SqliteSessionRepository implements SessionRepository {
  constructor(private readonly db: SqliteDb) {}

  async insert(session: Parameters<SessionRepository['insert']>[0]) {
    this.db.insert(sessions).values(session).run();
  }

  async findActive(id: string, now: Date) {
    const row = this.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(eq(sessions.id, id))
      .get();
    if (!row || row.session.expiresAt.getTime() <= now.getTime() || row.user.disabledAt) return null;
    return { session: row.session, user: toUser(row.user) };
  }

  async touch(id: string, lastSeenAt: Date, expiresAt: Date) {
    this.db.update(sessions).set({ lastSeenAt, expiresAt }).where(eq(sessions.id, id)).run();
  }

  async delete(id: string) {
    this.db.delete(sessions).where(eq(sessions.id, id)).run();
  }

  async deleteExpired(now: Date) {
    return this.db.delete(sessions).where(lte(sessions.expiresAt, now)).run().changes;
  }

  async listByUser(userId: string, now: Date) {
    return this.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, now)))
      .orderBy(desc(sessions.lastSeenAt))
      .all();
  }

  async deleteForUser(userId: string, sessionId: string) {
    return (
      this.db
        .delete(sessions)
        .where(and(eq(sessions.userId, userId), eq(sessions.id, sessionId)))
        .run().changes > 0
    );
  }

  async deleteOtherSessions(userId: string, keepSessionId: string) {
    return this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), ne(sessions.id, keepSessionId)))
      .run().changes;
  }
}

class SqliteWorkspaceRepository implements WorkspaceRepository {
  constructor(private readonly db: SqliteDb) {}

  async insert(workspace: Parameters<WorkspaceRepository['insert']>[0]) {
    this.db.insert(workspaces).values(workspace).run();
  }

  async findById(id: string) {
    return this.db.select().from(workspaces).where(eq(workspaces.id, id)).get() ?? null;
  }

  async slugExists(slug: string) {
    return (
      this.db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.slug, slug)).get() !==
      undefined
    );
  }

  async list() {
    return this.db.select().from(workspaces).orderBy(asc(workspaces.createdAt)).all();
  }

  async update(id: string, patch: { name: string; updatedAt: Date }) {
    this.db.update(workspaces).set(patch).where(eq(workspaces.id, id)).run();
  }
}

class SqliteCredentialRepository implements CredentialRepository {
  constructor(private readonly db: SqliteDb) {}

  async insert(record: CredentialRecord) {
    this.db.insert(providerCredentials).values(record).run();
  }

  async findById(workspaceId: string, id: string) {
    return (
      this.db
        .select()
        .from(providerCredentials)
        .where(and(eq(providerCredentials.id, id), eq(providerCredentials.workspaceId, workspaceId)))
        .get() ?? null
    );
  }

  async list(workspaceId: string) {
    return this.db
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.workspaceId, workspaceId))
      .orderBy(asc(providerCredentials.createdAt))
      .all();
  }

  async updateSecret(id: string, patch: Parameters<CredentialRepository['updateSecret']>[1]) {
    this.db
      .update(providerCredentials)
      // A new secret invalidates the previous connection-test result.
      .set({ ...patch, lastTestedAt: null, lastTestStatus: null, lastTestMessage: null })
      .where(eq(providerCredentials.id, id))
      .run();
  }

  async updateDetails(id: string, patch: Parameters<CredentialRepository['updateDetails']>[1]) {
    this.db.update(providerCredentials).set(patch).where(eq(providerCredentials.id, id)).run();
  }

  async recordTest(id: string, result: Parameters<CredentialRepository['recordTest']>[1]) {
    this.db
      .update(providerCredentials)
      .set({ lastTestedAt: result.at, lastTestStatus: result.status, lastTestMessage: result.message })
      .where(eq(providerCredentials.id, id))
      .run();
  }

  async countReferences(id: string) {
    const deploymentCount =
      this.db
        .select({ n: count() })
        .from(deploymentBindings)
        .where(eq(deploymentBindings.credentialId, id))
        .get()?.n ?? 0;
    return (
      deploymentCount +
      (this.db.select({ n: count() }).from(wudConnections).where(eq(wudConnections.credentialId, id)).get()
        ?.n ?? 0) +
      (this.db
        .select({ n: count() })
        .from(gitRepositoryConnections)
        .where(
          or(
            eq(gitRepositoryConnections.credentialId, id),
            eq(gitRepositoryConnections.webhookCredentialId, id),
          ),
        )
        .get()?.n ?? 0)
    );
  }

  async delete(id: string) {
    this.db.delete(providerCredentials).where(eq(providerCredentials.id, id)).run();
  }
}

class SqliteGitRepositoryConnectionRepository implements GitRepositoryConnectionRepository {
  constructor(private readonly db: SqliteDb) {}

  async insert(conn: GitRepositoryConnection) {
    this.db.insert(gitRepositoryConnections).values(conn).run();
  }

  async findById(workspaceId: string, id: string) {
    return (
      this.db
        .select()
        .from(gitRepositoryConnections)
        .where(
          and(eq(gitRepositoryConnections.id, id), eq(gitRepositoryConnections.workspaceId, workspaceId)),
        )
        .get() ?? null
    );
  }

  async findByIdUnscoped(id: string) {
    return (
      this.db.select().from(gitRepositoryConnections).where(eq(gitRepositoryConnections.id, id)).get() ?? null
    );
  }

  async findByRemote(workspaceId: string, remoteUrl: string) {
    return (
      this.db
        .select()
        .from(gitRepositoryConnections)
        .where(
          and(
            eq(gitRepositoryConnections.workspaceId, workspaceId),
            eq(gitRepositoryConnections.remoteUrl, remoteUrl),
          ),
        )
        .get() ?? null
    );
  }

  async list(workspaceId: string) {
    return this.db
      .select()
      .from(gitRepositoryConnections)
      .where(eq(gitRepositoryConnections.workspaceId, workspaceId))
      .orderBy(asc(gitRepositoryConnections.createdAt))
      .all();
  }

  async update(id: string, patch: Parameters<GitRepositoryConnectionRepository['update']>[1]) {
    this.db.update(gitRepositoryConnections).set(patch).where(eq(gitRepositoryConnections.id, id)).run();
  }

  async completeSync(
    id: string,
    expectedBranch: string,
    patch: Parameters<GitRepositoryConnectionRepository['completeSync']>[2],
    appliedDrafts: Parameters<GitRepositoryConnectionRepository['completeSync']>[3],
  ) {
    return this.db.transaction((tx) => {
      const updated = tx
        .update(gitRepositoryConnections)
        .set({ ...patch, syncStatus: 'ready', lastSyncError: null })
        .where(
          and(
            eq(gitRepositoryConnections.id, id),
            eq(gitRepositoryConnections.defaultBranch, expectedBranch),
          ),
        )
        .run();
      if (updated.changes !== 1) return false;
      for (const draft of appliedDrafts) {
        const condition = and(eq(sourceDrafts.repositoryId, id), eq(sourceDrafts.id, draft.id));
        const current = tx
          .select({ content: sourceDrafts.content })
          .from(sourceDrafts)
          .where(condition)
          .get();
        // A save since the tree comparison may have replaced the draft with newer work.
        if (current?.content === draft.content) tx.delete(sourceDrafts).where(condition).run();
      }
      return true;
    });
  }
  async setWebhookCredential(id: string, expectedId: string | null, nextId: string | null, updatedAt: Date) {
    return (
      this.db
        .update(gitRepositoryConnections)
        .set({ webhookCredentialId: nextId, updatedAt })
        .where(
          and(
            eq(gitRepositoryConnections.id, id),
            expectedId === null
              ? isNull(gitRepositoryConnections.webhookCredentialId)
              : eq(gitRepositoryConnections.webhookCredentialId, expectedId),
          ),
        )
        .run().changes === 1
    );
  }

  async delete(id: string) {
    this.db.delete(gitRepositoryConnections).where(eq(gitRepositoryConnections.id, id)).run();
  }
}

class SqliteJobRepository implements JobRepository {
  constructor(private readonly db: Pick<SqliteDb, 'select' | 'update' | 'insert' | 'transaction'>) {}

  async enqueue(input: EnqueueJobInput) {
    return this.enqueueSync(input);
  }

  enqueueSync(input: EnqueueJobInput) {
    return this.db.transaction((tx) => {
      if (input.dedupeKey) {
        const active = tx
          .select()
          .from(jobs)
          .where(and(eq(jobs.dedupeKey, input.dedupeKey), inArray(jobs.status, ['pending', 'running'])))
          .get();
        if (active) {
          if (input.followUpIfRunning && active.status === 'running') {
            tx.update(jobs).set({ followUpRequested: true }).where(eq(jobs.id, active.id)).run();
          }
          return { job: toJob(active), created: false };
        }
      }
      const row: JobRow = {
        id: input.id,
        type: input.type,
        payload: input.payload,
        status: 'pending',
        runAfter: input.runAfter,
        attempts: 0,
        maxAttempts: input.maxAttempts,
        lastError: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        acceptanceRecordedAt: null,
        dedupeKey: input.dedupeKey,
        followUpRequested: false,
        createdAt: input.now,
        updatedAt: input.now,
        finishedAt: null,
      };
      tx.insert(jobs).values(row).run();
      return { job: toJob(row), created: true };
    });
  }

  async findById(id: string) {
    const row = this.db.select().from(jobs).where(eq(jobs.id, id)).get();
    return row ? toJob(row) : null;
  }

  async findLatestByDedupeKey(dedupeKey: string) {
    const row = this.db
      .select()
      .from(jobs)
      .where(eq(jobs.dedupeKey, dedupeKey))
      .orderBy(desc(jobs.createdAt))
      .get();
    return row ? toJob(row) : null;
  }

  async claimNext(owner: string, now: Date, leaseTtlMs: number, types: readonly string[]) {
    if (types.length === 0) return null;
    // Compare-and-set claim: portable to PostgreSQL (where SKIP LOCKED could replace the retry loop).
    for (let i = 0; i < 5; i++) {
      const candidate = this.db
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.status, 'pending'), lte(jobs.runAfter, now), inArray(jobs.type, [...types])))
        .orderBy(asc(jobs.runAfter), asc(jobs.createdAt))
        .get();
      if (!candidate) return null;
      const claimed = this.db
        .update(jobs)
        .set({
          status: 'running',
          leaseOwner: owner,
          leaseExpiresAt: new Date(now.getTime() + leaseTtlMs),
          heartbeatAt: now,
          followUpRequested: false,
          updatedAt: now,
        })
        .where(and(eq(jobs.id, candidate.id), eq(jobs.status, 'pending')))
        .returning()
        .get();
      if (claimed) return toJob(claimed);
    }
    return null;
  }

  async heartbeat(id: string, owner: string, now: Date, leaseTtlMs: number) {
    return (
      this.db
        .update(jobs)
        .set({ heartbeatAt: now, leaseExpiresAt: new Date(now.getTime() + leaseTtlMs), updatedAt: now })
        .where(and(eq(jobs.id, id), eq(jobs.status, 'running'), eq(jobs.leaseOwner, owner)))
        .run().changes === 1
    );
  }

  private fenced(id: string, owner: string) {
    return and(eq(jobs.id, id), eq(jobs.status, 'running'), eq(jobs.leaseOwner, owner));
  }

  private static readonly clearLease = { leaseOwner: null, leaseExpiresAt: null, heartbeatAt: null } as const;

  async markSucceeded(id: string, owner: string, now: Date, continuation?: EnqueueJobInput) {
    return this.db.transaction((tx) => {
      const row = tx.select().from(jobs).where(this.fenced(id, owner)).get();
      if (!row) return false;
      // A request made after claim needs another fetch; keep the same durable, unique job.
      const completed =
        tx
          .update(jobs)
          .set({
            status: row.followUpRequested ? 'pending' : 'succeeded',
            ...SqliteJobRepository.clearLease,
            followUpRequested: false,
            runAfter: row.followUpRequested ? now : row.runAfter,
            attempts: row.followUpRequested ? 0 : row.attempts,
            updatedAt: now,
            finishedAt: row.followUpRequested ? null : now,
            lastError: null,
          })
          .where(this.fenced(id, owner))
          .run().changes === 1;
      if (completed && !row.followUpRequested && continuation)
        new SqliteJobRepository(tx).enqueueSync(continuation);
      return completed;
    });
  }

  async markRetry(id: string, owner: string, now: Date, error: string, runAfter: Date) {
    const row = this.db.select({ attempts: jobs.attempts }).from(jobs).where(this.fenced(id, owner)).get();
    if (!row) return false;
    return (
      this.db
        .update(jobs)
        .set({
          status: 'pending',
          ...SqliteJobRepository.clearLease,
          attempts: row.attempts + 1,
          lastError: error,
          runAfter,
          updatedAt: now,
        })
        .where(this.fenced(id, owner))
        .run().changes === 1
    );
  }

  async markFailed(id: string, owner: string, now: Date, error: string, status: 'failed' | 'dead') {
    const row = this.db.select({ attempts: jobs.attempts }).from(jobs).where(this.fenced(id, owner)).get();
    if (!row) return false;
    return (
      this.db
        .update(jobs)
        .set({
          status,
          ...SqliteJobRepository.clearLease,
          attempts: row.attempts + 1,
          lastError: error,
          updatedAt: now,
          finishedAt: now,
        })
        .where(this.fenced(id, owner))
        .run().changes === 1
    );
  }

  async recordAcceptance(id: string, owner: string, now: Date) {
    return (
      this.db
        .update(jobs)
        .set({ acceptanceRecordedAt: now, updatedAt: now })
        .where(this.fenced(id, owner))
        .run().changes === 1
    );
  }

  async reclaimExpired(now: Date, backoffMs: (attempts: number) => number) {
    const stale = this.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.status, 'running'), lt(jobs.leaseExpiresAt, now)))
      .all();
    let requeued = 0;
    let dead = 0;
    for (const job of stale) {
      const attempts = job.attempts + 1;
      const exhausted = attempts >= job.maxAttempts;
      const changed = this.db
        .update(jobs)
        .set({
          status: exhausted ? 'dead' : 'pending',
          ...SqliteJobRepository.clearLease,
          attempts,
          runAfter: exhausted ? job.runAfter : new Date(now.getTime() + backoffMs(attempts)),
          lastError: 'Lease expired before the job completed (worker crash or restart); reclaimed.',
          updatedAt: now,
          finishedAt: exhausted ? now : null,
        })
        // CAS on the observed lease so a concurrent heartbeat wins.
        .where(
          and(
            eq(jobs.id, job.id),
            eq(jobs.status, 'running'),
            lt(jobs.leaseExpiresAt, now),
            job.leaseOwner === null ? undefined : eq(jobs.leaseOwner, job.leaseOwner),
          ),
        )
        .run().changes;
      if (changed === 1) {
        if (exhausted) dead++;
        else requeued++;
      }
    }
    return { requeued, dead };
  }
}

class SqliteAuditRepository implements AuditRepository {
  constructor(private readonly db: SqliteDb) {}

  async insert(event: AuditEvent) {
    this.db.insert(auditEvents).values(event).run();
  }

  async list(filter: {
    workspaceId?: string;
    limit: number;
    excludeSuccessfulActions?: readonly AuditAction[];
  }) {
    // Retain failures of excluded actions: they are meaningful attention events.
    const relevant = filter.excludeSuccessfulActions?.length
      ? or(
          eq(auditEvents.outcome, 'failure'),
          notInArray(auditEvents.action, [...filter.excludeSuccessfulActions]),
        )
      : undefined;
    const where = filter.workspaceId
      ? and(eq(auditEvents.workspaceId, filter.workspaceId), relevant)
      : relevant;
    const rows = this.db
      .select()
      .from(auditEvents)
      .where(where)
      .orderBy(desc(auditEvents.createdAt))
      .limit(filter.limit)
      .all();
    return rows.map((r) => ({ ...r, action: r.action as AuditEvent['action'] }));
  }
}

class SqliteStackRepository implements StackRepository {
  constructor(private readonly db: SqliteDb) {}

  async insert(stack: Stack) {
    this.db.insert(stacks).values(stack).run();
  }

  async findById(workspaceId: string, id: string) {
    return (
      this.db
        .select()
        .from(stacks)
        .where(and(eq(stacks.id, id), eq(stacks.workspaceId, workspaceId)))
        .get() ?? null
    );
  }

  async list(workspaceId: string) {
    return this.db
      .select()
      .from(stacks)
      .where(eq(stacks.workspaceId, workspaceId))
      .orderBy(asc(stacks.name))
      .all();
  }

  async listByRepository(workspaceId: string, repositoryId: string) {
    return this.db
      .select()
      .from(stacks)
      .where(and(eq(stacks.workspaceId, workspaceId), eq(stacks.repositoryId, repositoryId)))
      .orderBy(asc(stacks.rootPath))
      .all();
  }

  async update(id: string, patch: Parameters<StackRepository['update']>[1]) {
    this.db.update(stacks).set(patch).where(eq(stacks.id, id)).run();
  }

  async delete(id: string) {
    this.db.delete(stacks).where(eq(stacks.id, id)).run();
  }
}

class SqliteSourceDraftRepository implements SourceDraftRepository {
  constructor(private readonly db: SqliteDb) {}

  async listPaths(repositoryIds: readonly string[]) {
    if (repositoryIds.length === 0) return [];
    return this.db
      .select({ repositoryId: sourceDrafts.repositoryId, path: sourceDrafts.path })
      .from(sourceDrafts)
      .where(inArray(sourceDrafts.repositoryId, [...repositoryIds]))
      .all();
  }

  async find(repositoryId: string, path: string) {
    return (
      this.db
        .select()
        .from(sourceDrafts)
        .where(and(eq(sourceDrafts.repositoryId, repositoryId), eq(sourceDrafts.path, path)))
        .get() ?? null
    );
  }

  async list(repositoryId: string, rootPath?: string) {
    const rows = this.db
      .select()
      .from(sourceDrafts)
      .where(eq(sourceDrafts.repositoryId, repositoryId))
      .orderBy(asc(sourceDrafts.path))
      .all();
    // Prefix filtering in application code keeps the query portable (no LIKE escaping differences).
    return rootPath ? rows.filter((r) => r.path === rootPath || r.path.startsWith(`${rootPath}/`)) : rows;
  }

  async saveAtHead(
    draft: SourceDraft,
    matchesCommitted: boolean,
  ): ReturnType<SourceDraftRepository['saveAtHead']> {
    return this.db.transaction(
      (tx) => {
        if (!this.#hasHead(tx, draft)) return { status: 'source_changed' };
        const condition = and(
          eq(sourceDrafts.repositoryId, draft.repositoryId),
          eq(sourceDrafts.path, draft.path),
        );
        if (matchesCommitted) {
          const result = tx.delete(sourceDrafts).where(condition).run();
          return { status: 'unchanged', discarded: result.changes > 0 };
        }
        const existing = tx.select().from(sourceDrafts).where(condition).get();
        if (!existing) {
          tx.insert(sourceDrafts).values(draft).run();
          return { status: 'saved', draft };
        }
        const patch = {
          content: draft.content,
          updatedByUserId: draft.updatedByUserId,
          updatedAt: draft.updatedAt,
        };
        tx.update(sourceDrafts).set(patch).where(condition).run();
        return { status: 'saved', draft: { ...existing, ...patch } };
      },
      { behavior: 'immediate' },
    );
  }

  async insertAtHead(draft: SourceDraft, stackId: string) {
    return this.db.transaction((tx) => {
      if (!this.#hasHead(tx, draft)) return 'source_changed';
      const stack = tx
        .select({ id: stacks.id })
        .from(stacks)
        .where(
          and(
            eq(stacks.id, stackId),
            eq(stacks.workspaceId, draft.workspaceId),
            eq(stacks.repositoryId, draft.repositoryId),
            eq(stacks.composePath, draft.path),
          ),
        )
        .get();
      if (!stack) return 'source_changed';
      const result = tx
        .insert(sourceDrafts)
        .values(draft)
        .onConflictDoNothing({ target: [sourceDrafts.repositoryId, sourceDrafts.path] })
        .run();
      return result.changes ? 'staged' : 'draft_exists';
    });
  }

  #hasHead(db: Pick<SqliteDb, 'select'>, draft: SourceDraft) {
    const repo = db
      .select({ headSha: gitRepositoryConnections.headSha })
      .from(gitRepositoryConnections)
      .where(
        and(
          eq(gitRepositoryConnections.id, draft.repositoryId),
          eq(gitRepositoryConnections.workspaceId, draft.workspaceId),
        ),
      )
      .get();
    return repo?.headSha === draft.baseCommitSha;
  }

  async delete(repositoryId: string, path: string) {
    const result = this.db
      .delete(sourceDrafts)
      .where(and(eq(sourceDrafts.repositoryId, repositoryId), eq(sourceDrafts.path, path)))
      .run();
    return result.changes > 0;
  }
}

export function createSqliteRepositories(db: SqliteDb): Repositories {
  return {
    wud: new SqliteWudRepository(db, (tx, job) => {
      new SqliteJobRepository(tx).enqueueSync(job);
    }),
    deployments: new SqliteDeploymentRepository(db),
    routing: new SqliteDeploymentRoutingRepository(db),
    users: new SqliteUserRepository(db),
    sessions: new SqliteSessionRepository(db),
    workspaces: new SqliteWorkspaceRepository(db),
    credentials: new SqliteCredentialRepository(db),
    gitRepositories: new SqliteGitRepositoryConnectionRepository(db),
    jobs: new SqliteJobRepository(db),
    gitWebhookDeliveries: new SqliteGitWebhookDeliveryRepository(db),
    audit: new SqliteAuditRepository(db),
    stacks: new SqliteStackRepository(db),
    drafts: new SqliteSourceDraftRepository(db),
  };
}

class SqliteGitWebhookDeliveryRepository implements GitWebhookDeliveryRepository {
  constructor(private readonly db: SqliteDb) {}

  async accept(
    delivery: Parameters<GitWebhookDeliveryRepository['accept']>[0],
    job: EnqueueJobInput | null,
    expected: Parameters<GitWebhookDeliveryRepository['accept']>[2],
  ) {
    return this.db.transaction(
      (tx) => {
        // Fence verification against concurrent rotation, disable, branch or connection changes.
        const conn = tx
          .select()
          .from(gitRepositoryConnections)
          .where(eq(gitRepositoryConnections.id, delivery.repositoryId))
          .get();
        const credential = tx
          .select()
          .from(providerCredentials)
          .where(eq(providerCredentials.id, expected.credentialId))
          .get();
        if (
          conn?.webhookCredentialId !== expected.credentialId ||
          conn.gitProviderType !== delivery.provider ||
          conn.defaultBranch !== expected.branch ||
          conn.remoteUrl !== expected.remoteUrl ||
          credential?.workspaceId !== conn.workspaceId ||
          credential.kind !== 'git_webhook' ||
          credential.providerType !== delivery.provider ||
          credential.secretNonce !== expected.nonce
        ) {
          throw new AuthenticationError('Webhook authentication failed.');
        }
        const inserted = tx
          .insert(gitWebhookDeliveries)
          .values({
            ...delivery,
            signingCredentialId: expected.credentialId,
            signingNonce: expected.nonce,
            activeStackIds: tx
              .select({ id: stacks.id })
              .from(stacks)
              .innerJoin(deploymentAttempts, eq(deploymentAttempts.stackId, stacks.id))
              .where(
                and(
                  eq(stacks.repositoryId, delivery.repositoryId),
                  inArray(deploymentAttempts.status, ['queued', 'running']),
                ),
              )
              .all()
              .map((s) => s.id),
          })
          .onConflictDoNothing()
          .run();
        if (!inserted.changes) return { duplicate: true };
        if (job) {
          const queued = new SqliteJobRepository(tx).enqueueSync(job);
          tx.update(gitWebhookDeliveries)
            .set({ jobId: queued.job.id })
            .where(eq(gitWebhookDeliveries.id, delivery.id))
            .run();
        }
        return { duplicate: false };
      },
      { behavior: 'immediate' },
    );
  }

  async latestAccepted(repositoryId: string) {
    return (
      this.db
        .select()
        .from(gitWebhookDeliveries)
        .where(
          and(
            eq(gitWebhookDeliveries.repositoryId, repositoryId),
            eq(gitWebhookDeliveries.status, 'accepted'),
          ),
        )
        .orderBy(desc(gitWebhookDeliveries.receivedAt))
        .get() ?? null
    );
  }
}

export class SqliteDeploymentRepository implements DeploymentRepository {
  private unresolvedUnknown(stackId: string): boolean {
    return Boolean(
      this.db
        .select({ id: deploymentAttempts.id })
        .from(deploymentAttempts)
        .where(
          and(
            eq(deploymentAttempts.stackId, stackId),
            eq(deploymentAttempts.status, 'unknown'),
            isNull(deploymentAttempts.acknowledgedAt),
          ),
        )
        .get(),
    );
  }
  constructor(private readonly db: Omit<SqliteDb, '$client'>) {}
  async binding(workspaceId: string, stackId: string) {
    return (
      this.db
        .select()
        .from(deploymentBindings)
        .where(and(eq(deploymentBindings.workspaceId, workspaceId), eq(deploymentBindings.stackId, stackId)))
        .get() ?? null
    );
  }
  async save(
    binding: Parameters<DeploymentRepository['save']>[0],
    expectedRevision: string | null,
    credential?: CredentialRecord,
  ) {
    this.db.transaction(
      (tx) => {
        const current = tx
          .select()
          .from(deploymentBindings)
          .where(eq(deploymentBindings.stackId, binding.stackId))
          .get();
        if ((current?.revision ?? null) !== expectedRevision)
          throw new ConflictError('Deployment settings changed. Reload and try again.');
        if (credential) tx.insert(providerCredentials).values(credential).run();
        const secret = tx
          .select()
          .from(providerCredentials)
          .where(eq(providerCredentials.id, binding.credentialId))
          .get();
        const stack = tx.select().from(stacks).where(eq(stacks.id, binding.stackId)).get();
        if (
          stack?.workspaceId !== binding.workspaceId ||
          secret?.workspaceId !== binding.workspaceId ||
          secret.kind !== 'deployment' ||
          secret.providerType !== binding.providerType
        )
          throw new ConflictError('Deployment credential is unavailable or incompatible.');
        if (binding.deployOnPush) {
          const conn = tx
            .select()
            .from(gitRepositoryConnections)
            .where(eq(gitRepositoryConnections.id, stack.repositoryId))
            .get();
          if (
            !binding.enabled ||
            !binding.routingPolicy ||
            !conn?.webhookCredentialId ||
            conn.syncStatus !== 'ready' ||
            conn.headSha !== binding.routingHeadSha ||
            conn.defaultBranch !== binding.routingBranch
          )
            throw new ConflictError(
              'Repository baseline changed while saving. Fetch and reload before enabling automation.',
            );
        }
        const managedOwner = tx
          .select({ id: deploymentBindings.id })
          .from(deploymentBindings)
          .where(
            and(
              eq(deploymentBindings.credentialId, binding.credentialId),
              eq(deploymentBindings.managedCredential, true),
            ),
          )
          .get();
        const next = {
          ...binding,
          automationHold: Boolean(current?.automationHold || this.unresolvedUnknown(binding.stackId)),
          managedCredential: binding.managedCredential || Boolean(managedOwner),
        };
        if (current)
          tx.update(deploymentBindings)
            .set({
              ...next,
              lastAttemptAt: current.lastAttemptAt,
              lastAcceptedAt: current.lastAcceptedAt,
              lastFailedAt: current.lastFailedAt,
            })
            .where(eq(deploymentBindings.id, current.id))
            .run();
        else tx.insert(deploymentBindings).values(next).run();
      },
      { behavior: 'immediate' },
    );
  }
  async remove(workspaceId: string, stackId: string, expectedRevision: string) {
    const result = this.db
      .delete(deploymentBindings)
      .where(
        and(
          eq(deploymentBindings.workspaceId, workspaceId),
          eq(deploymentBindings.stackId, stackId),
          eq(deploymentBindings.revision, expectedRevision),
        ),
      )
      .run();
    if (!result.changes) throw new ConflictError('Deployment settings changed. Reload and try again.');
  }
  async enqueue(attempt: Parameters<DeploymentRepository['enqueue']>[0], job: EnqueueJobInput) {
    this.enqueueSync(attempt, job);
  }
  enqueueSync(attempt: Parameters<DeploymentRepository['enqueue']>[0], job: EnqueueJobInput) {
    this.db.transaction(
      (tx) => {
        const b = tx
          .select()
          .from(deploymentBindings)
          .where(eq(deploymentBindings.id, attempt.bindingId))
          .get();
        const c =
          b && tx.select().from(providerCredentials).where(eq(providerCredentials.id, b.credentialId)).get();
        if (
          !b?.enabled ||
          b.revision !== attempt.bindingRevision ||
          c?.secretNonce !== attempt.credentialNonce
        )
          throw new ConflictError('Deployment settings changed.');
        const active = tx
          .select()
          .from(deploymentAttempts)
          .where(
            and(
              eq(deploymentAttempts.stackId, attempt.stackId),
              inArray(deploymentAttempts.status, ['queued', 'running']),
            ),
          )
          .get();
        const activeJob = tx
          .select()
          .from(jobs)
          .where(and(eq(jobs.dedupeKey, job.dedupeKey!), inArray(jobs.status, ['pending', 'running'])))
          .get();
        if (active || activeJob) throw new ConflictError('A deployment request is already active.');
        new SqliteJobRepository(tx).enqueueSync(job);
        tx.insert(deploymentAttempts).values(attempt).run();
        if (attempt.triggerType === 'manual') {
          tx.update(deploymentAttempts)
            .set({ acknowledgedAt: attempt.requestedAt })
            .where(
              and(
                eq(deploymentAttempts.stackId, attempt.stackId),
                eq(deploymentAttempts.status, 'unknown'),
                isNull(deploymentAttempts.acknowledgedAt),
              ),
            )
            .run();
          tx.update(deploymentBindings)
            .set({ automationHold: false })
            .where(eq(deploymentBindings.id, b.id))
            .run();
        }
        tx.update(deploymentBindings)
          .set({ lastAttemptAt: attempt.requestedAt })
          .where(eq(deploymentBindings.id, b.id))
          .run();
      },
      { behavior: 'immediate' },
    );
  }
  async findAttempt(id: string) {
    return this.db.select().from(deploymentAttempts).where(eq(deploymentAttempts.id, id)).get() ?? null;
  }
  async history(workspaceId: string, stackId: string) {
    return this.db
      .select()
      .from(deploymentAttempts)
      .where(and(eq(deploymentAttempts.workspaceId, workspaceId), eq(deploymentAttempts.stackId, stackId)))
      .orderBy(desc(deploymentAttempts.requestedAt))
      .limit(20)
      .all();
  }
  async begin(id: string, owner: string, now: Date) {
    return this.db.transaction(
      (tx) => {
        const a = tx.select().from(deploymentAttempts).where(eq(deploymentAttempts.id, id)).get();
        if (a?.status !== 'queued') return false;
        const j = tx.select().from(jobs).where(eq(jobs.id, a.jobId)).get();
        const b = tx.select().from(deploymentBindings).where(eq(deploymentBindings.id, a.bindingId)).get();
        const c =
          b && tx.select().from(providerCredentials).where(eq(providerCredentials.id, b.credentialId)).get();
        const actor = a.actorUserId && tx.select().from(users).where(eq(users.id, a.actorUserId)).get();
        if (j?.leaseOwner !== owner || j.status !== 'running' || !j.leaseExpiresAt || j.leaseExpiresAt <= now)
          return false;
        if (
          !b?.enabled ||
          b.revision !== a.bindingRevision ||
          c?.secretNonce !== a.credentialNonce ||
          (a.triggerType === 'manual' && (!actor || actor.disabledAt)) ||
          (a.triggerType === 'automatic' &&
            (!b.deployOnPush || b.automationHold || !automaticSourceValid(tx, a.id)))
        ) {
          tx.update(deploymentAttempts)
            .set({
              status: 'rejected',
              reason: 'Binding, credential or operator changed before execution.',
              completedAt: now,
            })
            .where(eq(deploymentAttempts.id, id))
            .run();
          tx.update(deploymentBindings)
            .set({ lastFailedAt: now })
            .where(eq(deploymentBindings.id, a.bindingId))
            .run();
          return false;
        }
        tx.update(deploymentAttempts).set({ status: 'running' }).where(eq(deploymentAttempts.id, id)).run();
        return true;
      },
      { behavior: 'immediate' },
    );
  }
  async finish(id: string, owner: string, result: Parameters<DeploymentRepository['finish']>[2], now: Date) {
    return this.db.transaction(
      (tx) => {
        const a = tx.select().from(deploymentAttempts).where(eq(deploymentAttempts.id, id)).get();
        if (!a || !['queued', 'running'].includes(a.status)) return false;
        const j = tx.select().from(jobs).where(eq(jobs.id, a.jobId)).get();
        if (j?.leaseOwner !== owner || j.status !== 'running' || !j.leaseExpiresAt || j.leaseExpiresAt <= now)
          return false;
        tx.update(deploymentAttempts)
          .set({ ...result, completedAt: now })
          .where(eq(deploymentAttempts.id, id))
          .run();
        tx.update(deploymentBindings)
          .set(
            result.status === 'accepted'
              ? { lastAcceptedAt: now }
              : { lastFailedAt: now, ...(result.status === 'unknown' ? { automationHold: true } : {}) },
          )
          .where(eq(deploymentBindings.id, a.bindingId))
          .run();
        if (result.status === 'unknown')
          tx.update(deploymentBindings)
            .set({ automationHold: true })
            .where(eq(deploymentBindings.stackId, a.stackId))
            .run();
        return true;
      },
      { behavior: 'immediate' },
    );
  }

  async recordValidation(
    workspaceId: string,
    stackId: string,
    expected: Parameters<DeploymentRepository['recordValidation']>[2],
    result: Parameters<DeploymentRepository['recordValidation']>[3],
  ) {
    this.db.transaction(
      (tx) => {
        const binding = tx
          .select()
          .from(deploymentBindings)
          .where(
            and(eq(deploymentBindings.workspaceId, workspaceId), eq(deploymentBindings.stackId, stackId)),
          )
          .get();
        const credential = tx
          .select()
          .from(providerCredentials)
          .where(eq(providerCredentials.id, expected.credentialId))
          .get();
        if (
          binding?.revision !== expected.revision ||
          binding.credentialId !== expected.credentialId ||
          credential?.workspaceId !== workspaceId ||
          credential.kind !== 'deployment' ||
          credential.providerType !== binding.providerType ||
          credential.secretNonce !== expected.nonce
        )
          throw new ConflictError(
            'Deployment settings changed during destination validation. Reload and try again.',
          );
        tx.update(providerCredentials)
          .set({ lastTestedAt: result.at, lastTestStatus: result.status, lastTestMessage: result.message })
          .where(eq(providerCredentials.id, expected.credentialId))
          .run();
      },
      { behavior: 'immediate' },
    );
  }
  async recover(stackId: string, now: Date) {
    return this.db.transaction((tx) => {
      const attempts = tx
        .select()
        .from(deploymentAttempts)
        .where(
          and(
            eq(deploymentAttempts.stackId, stackId),
            inArray(deploymentAttempts.status, ['queued', 'running']),
          ),
        )
        .all();
      const recovered: typeof attempts = [];
      for (const a of attempts) {
        const j = tx.select().from(jobs).where(eq(jobs.id, a.jobId)).get();
        if (!j || ['dead', 'failed', 'succeeded'].includes(j.status)) {
          tx.update(deploymentAttempts)
            .set({
              status: 'unknown',
              reason:
                'Worker interrupted; the request may have been sent. Confirm the destination before retrying.',
              completedAt: now,
            })
            .where(eq(deploymentAttempts.id, a.id))
            .run();
          tx.update(deploymentBindings)
            .set({ lastFailedAt: now })
            .where(eq(deploymentBindings.id, a.bindingId))
            .run();
          tx.update(deploymentBindings)
            .set({ automationHold: true })
            .where(eq(deploymentBindings.stackId, a.stackId))
            .run();
          recovered.push({ ...a, status: 'unknown', completedAt: now });
        }
      }
      return recovered;
    });
  }
}
