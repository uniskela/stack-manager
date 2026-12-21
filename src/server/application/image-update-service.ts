import {
  discoverWudMappings,
  imageReference,
  inspectStackImages,
  matchImageUpdates,
  type WudBinding,
  type WudMappingSelection,
  type WudMappingSaveResult,
} from '@/shared/image-updates';
import { wudServiceEvidence } from '@/shared/wud-snapshot';
import type { WudReconciliationRules, WudReconciliationView } from '@/shared/wud-reconciliation';
import type { Clock } from '@/server/domain/clock';
import { ConflictError, isAppError, NotFoundError, ValidationError } from '@/server/domain/errors';
import type { Job } from '@/server/domain/job';
import type { Stack } from '@/server/domain/stack';
import type { Logger } from '@/server/observability/logger';
import { wudBaseUrl, WUD_IDENTIFIER, WUD_TOKEN, type WudClient } from '@/server/providers/wud/client';
import type { AuditService } from './audit-service';
import type { CredentialService } from './credential-service';
import type { JobQueue } from './job-queue';
import type { StackRepository, WorkspaceRepository } from './ports';
import { readConcurrently } from './read-concurrently';
import type { SourceService } from './source-service';
import { evaluateWudIdentity, savedComposeConflicts } from './wud-identity';
import {
  wudReconciliationKey,
  type WudConnection,
  type WudReconciliationInput,
  type WudRepository,
  type WudStackBinding,
} from './wud-ports';
import { summarizeWudInventory, summarizeWudSnapshot, type WudStackInventory } from './wud-reconciliation';

export const WUD_REFRESH_JOB = 'wud_refresh';
export const WUD_RECONCILE_JOB = 'wud_reconcile';
const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const CREDENTIAL = { kind: 'image_update', providerType: 'wud' } as const;

const connectionView = (connection: WudConnection) => ({
  revision: connection.revision,
  baseUrl: connection.baseUrl,
  lastSuccessAt: connection.lastSuccessAt.toISOString(),
  lastError: connection.lastError,
});

const bindingView = (binding: WudBinding | null) =>
  binding && { watcher: binding.watcher, project: binding.project };

export class ImageUpdateService {
  #timer: ReturnType<typeof setInterval> | null = null;
  #scan: Promise<void> | null = null;

  constructor(
    private readonly repo: WudRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly stacks: StackRepository,
    private readonly source: Pick<SourceService, 'readFile'>,
    private readonly credentials: CredentialService,
    private readonly client: Pick<WudClient, 'read'>,
    private readonly jobs: JobQueue,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    private readonly newId: () => string,
    private readonly workerEnabled: boolean,
  ) {}

  async settings(workspaceId: string) {
    await this.#requireWorkspace(workspaceId);
    const connection = await this.repo.connection(workspaceId);
    if (!connection) return { connection: null, refreshing: false };
    const job = await this.jobs.latestFor(this.#dedupeKey(connection));
    return {
      connection: connectionView(connection),
      refreshing: job?.status === 'pending' || job?.status === 'running',
    };
  }

  async configure(
    workspaceId: string,
    input: { baseUrl: string; token: string; expectedRevision: string | null; replaceSource?: boolean },
    actorUserId: string,
  ) {
    await this.#requireWorkspace(workspaceId);
    if (!WUD_TOKEN.test(input.token)) throw new ValidationError('Enter a valid WUD read token.');
    const baseUrl = wudBaseUrl(input.baseUrl);
    const observations = await this.client.read(baseUrl, input.token);
    const credential = await this.credentials.prepare(
      { workspaceId, ...CREDENTIAL, label: 'WUD read token', secret: input.token },
      actorUserId,
    );
    const now = this.clock.now();
    const connection = {
      workspaceId,
      baseUrl,
      credentialId: credential.id,
      revision: this.newId(),
      sourceId: this.newId(),
      snapshotId: this.newId(),
      observations,
      lastSuccessAt: now,
      lastAttemptAt: now,
      lastError: null,
    };
    await this.repo.saveConnection(
      connection,
      credential,
      input.expectedRevision,
      this.#reconcileRequest(connection),
      input.replaceSource,
    );
    await this.audit.record({
      action: 'wud.connection_saved',
      actorUserId,
      workspaceId,
      entityType: 'workspace',
      entityId: workspaceId,
    });
    return connectionView(connection);
  }

  async remove(workspaceId: string, expectedRevision: string, actorUserId: string) {
    await this.#requireWorkspace(workspaceId);
    await this.repo.removeConnection(workspaceId, expectedRevision);
    await this.audit.record({
      action: 'wud.connection_removed',
      actorUserId,
      workspaceId,
      entityType: 'workspace',
      entityId: workspaceId,
    });
  }

  async requestRefresh(workspaceId: string) {
    if (!this.workerEnabled) throw new ConflictError('The background worker is disabled.');
    const connection = await this.repo.connection(workspaceId);
    if (!connection) throw new NotFoundError('WUD connection not found.');
    return { jobId: (await this.#enqueue(connection)).job.id };
  }

  async refresh(job: Job, signal: AbortSignal): Promise<boolean> {
    const { workspaceId, revision } = job.payload;
    if (typeof workspaceId !== 'string' || typeof revision !== 'string')
      throw new Error('Invalid WUD refresh job');
    const connection = await this.repo.connection(workspaceId);
    if (connection?.revision !== revision) return false;
    return this.#readObservations(connection, signal, true);
  }

  async #readObservations(connection: WudConnection, signal: AbortSignal, scheduleReport: boolean) {
    const { workspaceId, revision } = connection;
    const attemptedAt = this.clock.now();
    let observations;
    try {
      observations = await this.credentials.withPlaintext(
        workspaceId,
        connection.credentialId,
        (token) => this.client.read(connection.baseUrl, token, signal),
        CREDENTIAL,
      );
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      await this.repo.recordRefresh(workspaceId, revision, attemptedAt, {
        error: isAppError(error) && error.code === 'wud_auth_failed' ? 'auth' : 'unavailable',
      });
      throw new Error('WUD refresh failed.');
    }
    return this.repo.recordRefresh(workspaceId, revision, attemptedAt, {
      observations,
      snapshotId: this.newId(),
      reconcile: scheduleReport ? this.#reconcileRequest(connection) : undefined,
    });
  }

  async requestReconciliation(workspaceId: string) {
    if (!this.workerEnabled) throw new ConflictError('The background worker is disabled.');
    const connection = await this.repo.connection(workspaceId);
    if (!connection) throw new NotFoundError('WUD connection not found.');
    const { job } = await this.jobs.enqueue(
      WUD_RECONCILE_JOB,
      { workspaceId, revision: connection.revision },
      {
        dedupeKey: this.#reconcileKey(connection),
        followUpIfRunning: true,
        maxAttempts: 3,
      },
    );
    return { jobId: job.id };
  }

  async sourceChanged(workspaceId: string) {
    const input = this.workerEnabled ? await this.repo.reconciliationInput(workspaceId) : null;
    if (input && input.reportKey !== wudReconciliationKey(input))
      await this.requestReconciliation(workspaceId);
  }

  async reconciliation(workspaceId: string): Promise<WudReconciliationView> {
    await this.#requireWorkspace(workspaceId);
    const input = await this.repo.reconciliationInput(workspaceId);
    if (!input) return { status: 'disconnected', report: null, readError: null };
    const job = await this.jobs.latestFor(this.#reconcileKey(input.connection));
    const report = input.report;
    const readError = input.connection.lastError;
    if (job?.status === 'pending' || job?.status === 'running')
      return { status: 'pending', report, readError };
    if (
      report &&
      input.reportKey === wudReconciliationKey(input) &&
      !isStaleSnapshot(input.connection, this.clock.now())
    )
      return { status: 'current', report, readError };
    if (job?.status === 'failed' || job?.status === 'dead') return { status: 'failed', report, readError };
    return { status: report ? 'stale' : 'waiting', report, readError };
  }

  async reconcile(job: Job, signal: AbortSignal) {
    const { workspaceId, revision } = job.payload;
    if (typeof workspaceId !== 'string' || typeof revision !== 'string')
      throw new Error('Invalid WUD reconciliation job');
    let input = await this.repo.reconciliationInput(workspaceId);
    if (input?.connection.revision !== revision) return;
    signal.throwIfAborted();
    if (isStaleSnapshot(input.connection, this.clock.now())) {
      if (!(await this.#readObservations(input.connection, signal, false))) return;
      input = await this.repo.reconciliationInput(workspaceId);
      if (input?.connection.revision !== revision) return;
    }
    const { connection, rules, stacks } = input;
    const key = wudReconciliationKey(input);
    // Retry read failures at the same Git head, while caching known unavailable source.
    if (input.reportKey === key && !input.report?.sourceReadFailures) return;
    const reads = await readConcurrently(stacks, 8, async (stack) => {
      signal.throwIfAborted();
      let readFailed = false;
      const file = stack.head
        ? await this.#readImages(stack).catch(() => {
            readFailed = true;
            return null;
          })
        : null;
      signal.throwIfAborted();
      if (file && file.commitSha !== stack.head)
        throw new Error('Tracked Git source changed during reconciliation.');
      const services = file?.images?.flatMap(({ name, image }) => {
        const repository = image ? imageReference(image)?.repository : null;
        return repository ? [{ name, repository }] : [];
      });
      return {
        readFailed,
        source: { ...stack, stackId: stack.id, stackName: stack.name, services: services ?? null },
      };
    });
    signal.throwIfAborted();
    const report = evaluateWudIdentity(
      connection.sourceId,
      connection.observations,
      reads.map(({ source }) => source),
      rules,
      this.clock.now(),
    );
    report.sourceReadFailures = reads.filter(({ readFailed }) => readFailed).length;
    if (!(await this.repo.saveReconciliation(workspaceId, key, report, job, this.clock.now())))
      throw new Error('WUD reconciliation inputs or the worker lease changed.');
  }

  async saveReconciliationRules(
    workspaceId: string,
    expectedRevision: string,
    rules: WudReconciliationRules,
    actorUserId: string,
  ) {
    const input = await this.repo.reconciliationInput(workspaceId);
    if (input?.connection.revision !== expectedRevision)
      throw new ConflictError('The WUD connection changed.');
    const hasScope = (rule: { repositoryId: string; branch: string; composePath?: string }) =>
      input.stacks.some(
        (stack) =>
          stack.repositoryId === rule.repositoryId &&
          stack.branch === rule.branch &&
          (rule.composePath === undefined || stack.composePath === rule.composePath),
      );
    if (![...rules.destinations, ...rules.checkouts].every(hasScope))
      throw new ValidationError('Select a repository, branch and Compose path tracked in this workspace.');
    const watchers = rules.clusters.flatMap((cluster) => cluster.watchers);
    if (
      new Set(watchers).size !== watchers.length ||
      new Set(rules.clusters.map((cluster) => cluster.name)).size !== rules.clusters.length
    )
      throw new ValidationError('Each Swarm cluster and watcher must be listed once.');
    if (
      !(await this.repo.saveReconciliationRules(
        workspaceId,
        expectedRevision,
        input.rulesRevision,
        this.newId(),
        rules,
        this.#reconcileRequest(input.connection),
      ))
    )
      throw new ConflictError('The WUD connection changed.');
    await this.audit.record({
      action: 'wud.reconciliation_rules_saved',
      actorUserId,
      workspaceId,
      entityType: 'workspace',
      entityId: workspaceId,
    });
    return { saved: true };
  }

  start(logger: Pick<Logger, 'warn'>): void {
    if (this.#timer || !this.workerEnabled) return;
    const scan = () => {
      if (this.#scan) return;
      this.#scan = this.#scheduleDue()
        .then((results) => {
          for (const { workspaceId, status } of results) {
            if (status === 'failed') logger.warn('Could not schedule WUD refresh.', { workspaceId });
          }
        })
        .catch(() => logger.warn('Could not schedule WUD refreshes.'))
        .finally(() => {
          this.#scan = null;
        });
    };
    scan();
    this.#timer = setInterval(scan, 60_000);
    this.#timer.unref();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    await this.#scan;
  }

  async stack(workspaceId: string, stackId: string) {
    const stack = await this.#requireStack(workspaceId, stackId);
    const input = await this.repo.reconciliationInput(workspaceId);
    const connection = input?.connection ?? null;
    const scopedStack = input?.stacks.find(({ id }) => id === stackId);
    const binding = scopedStack?.binding ?? (input ? null : await this.stackBinding(workspaceId, stackId));
    const inventory = await this.#inventory(
      scopedStack ?? stack,
      binding,
      connection,
      undefined,
      !!(
        scopedStack &&
        input &&
        binding &&
        !savedComposeConflicts(input.connection.observations, input.rules)(binding, scopedStack)
      ),
    );
    return { connected: connection !== null, connectionRevision: connection?.revision ?? null, ...inventory };
  }

  private async stackBinding(workspaceId: string, stackId: string): Promise<WudStackBinding | null> {
    const bindings = await this.repo.bindings(workspaceId);
    return bindings.find((row) => row.stackId === stackId) ?? null;
  }

  async setBinding(
    workspaceId: string,
    stackId: string,
    binding: WudBinding | null,
    actorUserId: string,
    expectedRevision?: string | null,
  ) {
    await this.#requireStack(workspaceId, stackId);
    if (binding && (!WUD_IDENTIFIER.test(binding.watcher) || !WUD_IDENTIFIER.test(binding.project)))
      throw new ValidationError('Enter a WUD watcher and Docker Compose project name.');
    const connection = await this.repo.connection(workspaceId);
    if (expectedRevision !== undefined && (connection?.revision ?? null) !== expectedRevision)
      throw new ConflictError('The WUD connection changed. Reload the mapping before saving.');
    const changed = await this.repo.setBinding(
      workspaceId,
      stackId,
      binding,
      this.newId(),
      connection?.revision ?? null,
      this.clock.now(),
      connection ? this.#reconcileRequest(connection) : undefined,
    );
    if (changed) await this.#auditBinding(workspaceId, stackId, actorUserId, binding !== null);
  }

  async #auditBinding(workspaceId: string, stackId: string, actorUserId: string, configured: boolean) {
    await this.audit.record({
      action: 'wud.stack_binding_updated',
      actorUserId,
      workspaceId,
      entityType: 'stack',
      entityId: stackId,
      meta: { configured },
    });
  }

  async discoverMappings(workspaceId: string, choiceStackId?: string) {
    const { inputs, sources, bindings, stacks, connection, now, reconciliation } =
      await this.#mappingSources(workspaceId);
    const snapshot = connection.observations;
    const connectionRevision = connection.revision;
    const observations = wudServiceEvidence(snapshot);
    const discovery = discoverWudMappings(inputs, bindings, observations, now, choiceStackId);
    const sourcesByStack = new Map(sources.map(({ stack, file }) => [stack.id, file]));
    const missingIdentity = new Set(
      Array.isArray(snapshot)
        ? []
        : snapshot.rows.flatMap((row) =>
            'observation' in row || row.compose || !row.image ? [] : [row.image.repository],
          ),
    );
    for (const row of discovery.unmatchedStacks) {
      const file = sourcesByStack.get(row.stackId);
      if (!file) row.issue = 'source_unavailable';
      else if (!file.images) row.issue = 'source_invalid';
      else if (
        row.issue === 'no_matching_service' &&
        file.images.some(({ image }) => {
          const repository = image ? imageReference(image)?.repository : undefined;
          return repository !== undefined && missingIdentity.has(repository);
        })
      )
        row.issue = 'observation_identity_missing';
      if (row.stackId === choiceStackId) discovery.choiceIssue = row.issue;
    }
    if (choiceStackId) {
      if (!stacks.some(({ id }) => id === choiceStackId)) throw new NotFoundError('Stack not found.');
      return { ...discovery, linked: null, connectionRevision };
    }
    const inventory = await this.#boundInventory(reconciliation);
    const attention = inventory.filter((stack) => this.#mappingNeedsAttention(stack)).length;
    return { ...discovery, linked: { checked: inventory.length, attention }, connectionRevision };
  }

  async saveDiscoveredMappings(
    workspaceId: string,
    selected: readonly WudMappingSelection[],
    actorUserId: string,
    confirmChoice = false,
    expectedRevision?: string,
  ): Promise<WudMappingSaveResult> {
    const { sources, inputs, bindings, connection, now } = await this.#mappingSources(workspaceId);
    if (expectedRevision && connection.revision !== expectedRevision)
      throw new ConflictError('The WUD connection changed. Find matches again before saving.');
    const choiceStackId = confirmChoice && selected.length === 1 ? selected[0]?.stackId : undefined;
    const { suggestions, choices } = discoverWudMappings(
      inputs,
      bindings,
      wudServiceEvidence(connection.observations),
      now,
      choiceStackId,
    );
    const suggested = new Map(suggestions.map((match) => [match.stackId, match]));
    const byStack = new Map(sources.map(({ stack, file }) => [stack.id, { stack, file }]));
    const results = await Promise.all(
      selected.map(async (selection): Promise<WudMappingSaveResult['results'][number]> => {
        const { stackId, watcher, project } = selection;
        const match = suggested.get(stackId);
        const source = byStack.get(stackId);
        const eligible = stackId === choiceStackId && choices.length ? choices : [match];
        if (!source?.file || !eligible.some((item) => item?.watcher === watcher && item.project === project))
          return { stackId, status: 'changed' };
        try {
          const saved = await this.repo.saveDiscoveredBinding(
            workspaceId,
            connection,
            { ...source.stack, commitSha: source.file.commitSha },
            { watcher, project },
            this.newId(),
            this.clock.now(),
            this.#reconcileRequest(connection),
          );
          return { stackId, status: saved ? 'saved' : 'changed' };
        } catch {
          return { stackId, status: 'failed' };
        }
      }),
    );
    // Audit write failures are logged by AuditService. An audit rejection cannot undo a saved mapping.
    await Promise.allSettled(
      results
        .filter(({ status }) => status === 'saved')
        .map(({ stackId }) => this.#auditBinding(workspaceId, stackId, actorUserId, true)),
    );
    return { results };
  }

  async #mappingSources(workspaceId: string) {
    await this.#requireWorkspace(workspaceId);
    const reconciliation = await this.repo.reconciliationInput(workspaceId);
    const connection = reconciliation?.connection ?? null;
    const now = this.clock.now();
    requireFreshMappingSnapshot(connection, now);
    if (!reconciliation) throw new ConflictError('Connect WUD before finding stack matches.');
    const { stacks } = reconciliation;
    const bindings = stacks.flatMap(({ binding }) => (binding ? [binding] : []));
    const linked = new Set(bindings.map(({ stackId }) => stackId));
    const unbound = stacks.filter(({ id }) => !linked.has(id));
    const sources = await readConcurrently(unbound, 8, async (stack) => ({
      stack,
      file: await this.#readImages(stack).catch(() => null),
    }));
    const inputs = sources.map(({ stack, file }) => ({
      stackId: stack.id,
      stackName: stack.name,
      images: file?.images ?? [],
    }));
    return {
      inputs,
      sources,
      bindings: bindings.filter((binding) => binding.sourceId === connection.sourceId),
      stacks,
      connection,
      now,
      reconciliation,
    };
  }

  async queue(workspaceId: string) {
    await this.#requireWorkspace(workspaceId);
    const input = await this.repo.reconciliationInput(workspaceId);
    const connection = input?.connection ?? null;
    const stacks = input?.stacks ?? (await this.stacks.list(workspaceId));
    const inventory = input ? await this.#boundInventory(input) : [];
    const inventoryByStack = new Map(inventory.map((entry) => [entry.stackId, entry]));
    const allStacks = stacks.map(({ id, name }) => ({ id, name }));
    const needsSetup = allStacks.flatMap((stack) => {
      const entry = inventoryByStack.get(stack.id);
      const unmatched =
        entry?.images.filter((image) => image.status === 'unmatched').map((image) => image.name) ?? [];
      if (entry && !this.#mappingNeedsAttention(entry)) return [];
      const sourceIssue = entry && entry.sourceStatus !== 'ready' ? entry.sourceStatus : null;
      return [{ ...stack, unmatched, sourceIssue, bindingHeld: entry?.bindingHeld ?? false }];
    });
    return {
      connected: Boolean(connection),
      inventory,
      allStacks,
      needsSetup,
      unboundCount: stacks.length - inventory.length,
      counts: summarizeWudInventory(inventory),
      observationReport: connection ? summarizeWudSnapshot(connection.observations, inventory) : null,
    };
  }

  #mappingNeedsAttention(stack: WudStackInventory) {
    return (
      stack.bindingHeld ||
      stack.sourceStatus !== 'ready' ||
      stack.images.some(({ status }) => status === 'unmatched')
    );
  }

  #boundInventory({ stacks, connection, rules }: WudReconciliationInput) {
    const observations = wudServiceEvidence(connection.observations);
    const conflicts = savedComposeConflicts(connection.observations, rules);
    return readConcurrently(
      stacks.filter(({ binding }) => binding !== null),
      8,
      (stack) => {
        const { binding } = stack;
        return this.#inventory(
          stack,
          binding,
          connection,
          observations,
          !!binding && !conflicts(binding, stack),
        );
      },
    );
  }

  async #inventory(
    stack: Stack,
    binding: WudStackBinding | null,
    connection: WudConnection | null,
    observations = connection ? wudServiceEvidence(connection.observations) : [],
    identityConsistent = false,
  ): Promise<WudStackInventory> {
    const file = await this.#readImages(stack).catch(() => null);
    const parsedStatus = file?.images ? 'ready' : 'invalid';
    const sourceStatus = file ? parsedStatus : 'unavailable';
    const now = this.clock.now();
    const activeBinding =
      identityConsistent && connection && binding?.sourceCurrent && binding.sourceId === connection.sourceId
        ? binding
        : null;
    const images = file?.images
      ? matchImageUpdates(file.images, activeBinding, observations, now, isStaleSnapshot(connection, now))
      : [];
    return {
      stackId: stack.id,
      stackName: stack.name,
      binding: bindingView(binding),
      sourceStatus,
      images,
      bindingHeld: !!binding && !activeBinding,
      bindingRevision: activeBinding?.revision ?? null,
    };
  }

  async #readImages(stack: Stack) {
    try {
      const file = await this.source.readFile(
        stack.workspaceId,
        stack.repositoryId,
        stack.rootPath,
        stack.composePath,
      );
      if (file.locked || file.content === null) return null;
      return { images: inspectStackImages(file.content), commitSha: file.commitSha };
    } catch (error) {
      if (!isAppError(error) || (error.status !== 404 && error.status !== 409)) throw error;
      return null;
    }
  }

  async #requireWorkspace(workspaceId: string): Promise<void> {
    if (!(await this.workspaces.findById(workspaceId))) throw new NotFoundError('Workspace not found.');
  }

  async #requireStack(workspaceId: string, stackId: string): Promise<Stack> {
    const stack = await this.stacks.findById(workspaceId, stackId);
    if (!stack) throw new NotFoundError('Stack not found.');
    return stack;
  }

  async #scheduleDue() {
    const cutoff = new Date(this.clock.now().getTime() - REFRESH_INTERVAL_MS);
    const due = await this.repo.dueConnections(cutoff);
    return Promise.all(
      due.map(async (connection) => {
        const { workspaceId } = connection;
        try {
          const { created } = await this.#enqueue(connection);
          return { workspaceId, status: created ? 'scheduled' : 'already_scheduled' };
        } catch {
          return { workspaceId, status: 'failed' };
        }
      }),
    );
  }

  #enqueue(connection: Pick<WudConnection, 'workspaceId' | 'revision'>) {
    const { workspaceId, revision } = connection;
    return this.jobs.enqueue(
      WUD_REFRESH_JOB,
      { workspaceId, revision },
      {
        dedupeKey: this.#dedupeKey(connection),
        maxAttempts: 3,
      },
    );
  }

  #reconcileRequest(connection: Pick<WudConnection, 'workspaceId' | 'revision'>) {
    const { workspaceId, revision } = connection;
    return this.workerEnabled
      ? this.jobs.prepare(
          WUD_RECONCILE_JOB,
          { workspaceId, revision },
          {
            dedupeKey: this.#reconcileKey(connection),
            followUpIfRunning: true,
            maxAttempts: 3,
          },
        )
      : undefined;
  }

  #reconcileKey({ workspaceId, revision }: Pick<WudConnection, 'workspaceId' | 'revision'>) {
    return `${WUD_RECONCILE_JOB}:${workspaceId}:${revision}`;
  }

  #dedupeKey({ workspaceId, revision }: Pick<WudConnection, 'workspaceId' | 'revision'>): string {
    return `${WUD_REFRESH_JOB}:${workspaceId}:${revision}`;
  }
}

function isStaleSnapshot(connection: WudConnection | null, now: Date) {
  return (
    connection?.lastError !== null ||
    now.getTime() - connection.lastSuccessAt.getTime() >= 2 * REFRESH_INTERVAL_MS
  );
}

function requireFreshMappingSnapshot(
  connection: WudConnection | null,
  now: Date,
): asserts connection is WudConnection {
  if (!connection) throw new ConflictError('Connect WUD before finding stack matches.', 'wud_not_connected');
  if (connection.lastError === 'auth')
    throw new ConflictError('WUD refused the read token.', 'wud_auth_failed');
  if (connection.lastError === 'unavailable')
    throw new ConflictError('The last refresh could not read WUD.', 'wud_unavailable');
  if (isStaleSnapshot(connection, now))
    throw new ConflictError('The saved WUD data is out of date.', 'wud_snapshot_stale');
}
