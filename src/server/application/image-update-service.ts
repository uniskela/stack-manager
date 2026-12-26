import type { PortainerIdentityView } from '@/shared/portainer-identity';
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
import type {
  WudIdentitySetup,
  WudReconciliationRules,
  WudReconciliationView,
  WudRuleDraft,
  WudRulePreview,
} from '@/shared/wud-reconciliation';
import type { Clock } from '@/server/domain/clock';
import { ConflictError, isAppError, NotFoundError, ValidationError } from '@/server/domain/errors';
import type { Job } from '@/server/domain/job';
import type { Stack } from '@/server/domain/stack';
import type { Logger } from '@/server/observability/logger';
import {
  PORTAINER_TOKEN,
  portainerBaseUrl,
  type PortainerIdentityReader,
} from '@/server/providers/portainer/identity-client';
import { wudBaseUrl, WUD_IDENTIFIER, WUD_TOKEN, type WudClient } from '@/server/providers/wud/client';
import {
  derivePortainerWorkspaceIdentity,
  evaluatePortainerAuthorityFreshness,
  mergePortainerDerivedRules,
  portainerGitScopeFingerprint,
} from './portainer-identity-derivation';
import type { AuditService } from './audit-service';
import type { CredentialService } from './credential-service';
import type { JobQueue } from './job-queue';
import type { StackRepository, WorkspaceRepository } from './ports';
import { readConcurrently } from './read-concurrently';
import type { SourceService } from './source-service';
import {
  evaluateWudIdentity,
  observedWudIdentityWatchers,
  savedComposeConflicts,
  type WudIdentitySource,
} from './wud-identity';
import {
  wudPilotInputFingerprint,
  wudReconciliationKey,
  type WudConnection,
  type WudPortainerConnection,
  type WudReconciliationInput,
  type WudRepository,
  type WudStackBinding,
} from './wud-ports';
import { summarizeWudInventory, summarizeWudSnapshot, type WudStackInventory } from './wud-reconciliation';
import { isStaleWudSnapshot as isStaleSnapshot, type WudPilotPair } from './wud-pilot-ports';
import { wudDraftRules, wudRulePreviewFingerprint } from './wud-rule-draft';

export const WUD_REFRESH_JOB = 'wud_refresh';
export const WUD_RECONCILE_JOB = 'wud_reconcile';
const REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const PORTAINER_DERIVATION_DEADLINE_MS = 60 * 1000;
const RULE_PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_RULE_PREVIEW_RECEIPTS = 256;
const CREDENTIAL = { kind: 'image_update', providerType: 'wud' } as const;
const PORTAINER_CREDENTIAL = { kind: 'image_update', providerType: 'portainer-identity' } as const;

const connectionView = (connection: WudConnection) => ({
  revision: connection.revision,
  baseUrl: connection.baseUrl,
  lastSuccessAt: connection.lastSuccessAt.toISOString(),
  lastError: connection.lastError,
});

const portainerConnectionView = (connection: WudPortainerConnection) => ({
  revision: connection.revision,
  baseUrl: connection.baseUrl,
  lastSuccessAt: connection.lastSuccessAt?.toISOString() ?? null,
  lastAttemptAt: connection.lastAttemptAt?.toISOString() ?? null,
  lastError: connection.lastError,
});

const bindingView = (binding: WudBinding | null) =>
  binding && { watcher: binding.watcher, project: binding.project };

export class ImageUpdateService {
  #timer: ReturnType<typeof setInterval> | null = null;
  #scan: Promise<void> | null = null;
  readonly #rulePreviews = new Set<string>();
  readonly #previewReceipts = new Map<
    string,
    { workspaceId: string; actorUserId: string; fingerprint: string; expiresAt: number }
  >();

  constructor(
    private readonly repo: WudRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly stacks: StackRepository,
    private readonly source: Pick<SourceService, 'readFile'>,
    private readonly credentials: CredentialService,
    private readonly client: Pick<WudClient, 'read'>,
    private readonly portainerClient: PortainerIdentityReader,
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
      this.reportJob(connection),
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
      reconcile: scheduleReport ? this.reportJob(connection) : undefined,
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
    if (!input) {
      const portainer = await this.#portainerView(workspaceId, null);
      return { status: 'disconnected', report: null, readError: null, portainer };
    }
    const portainer = await this.#portainerView(workspaceId, input);
    const job = await this.jobs.latestFor(this.#reconcileKey(input.connection));
    const report = input.report;
    const readError = input.connection.lastError;
    if (job?.status === 'pending' || job?.status === 'running')
      return { status: 'pending', report, readError, portainer };
    if (
      report &&
      input.reportKey === wudReconciliationKey(input) &&
      !isStaleSnapshot(input.connection, this.clock.now()) &&
      (portainer.authorityStatus !== 'stale' || input.portainer?.lastError !== null)
    )
      return { status: 'current', report, readError, portainer };
    if (job?.status === 'failed' || job?.status === 'dead')
      return { status: 'failed', report, readError, portainer };
    return { status: report ? 'stale' : 'waiting', report, readError, portainer };
  }

  #portainerBudgetSignal(signal?: AbortSignal): AbortSignal {
    const deadline = AbortSignal.timeout(PORTAINER_DERIVATION_DEADLINE_MS);
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  }

  async portainerStatus(workspaceId: string): Promise<PortainerIdentityView> {
    await this.#requireWorkspace(workspaceId);
    const input = await this.repo.reconciliationInput(workspaceId);
    return this.#portainerView(workspaceId, input);
  }

  async configurePortainer(
    workspaceId: string,
    input: { baseUrl: string; token: string; expectedRevision: string | null },
    actorUserId: string,
    signal?: AbortSignal,
  ): Promise<PortainerIdentityView> {
    await this.#requireWorkspace(workspaceId);
    if (!PORTAINER_TOKEN.test(input.token)) throw new ValidationError('Enter a valid Portainer API token.');
    const baseUrl = portainerBaseUrl(input.baseUrl);
    const portainerStacks = await this.portainerClient.readStacks(baseUrl, input.token, signal);
    const credential = await this.credentials.prepare(
      {
        workspaceId,
        ...PORTAINER_CREDENTIAL,
        label: 'Portainer workspace identity token',
        secret: input.token,
      },
      actorUserId,
    );
    const now = this.clock.now();
    const wudConnection = await this.repo.connection(workspaceId);
    const connection = {
      workspaceId,
      baseUrl,
      credentialId: credential.id,
      revision: this.newId(),
      lastSuccessAt: now,
      lastAttemptAt: now,
      lastError: null,
    };
    await this.repo.savePortainerConnection(
      connection,
      credential,
      input.expectedRevision,
      wudConnection ? this.reportJob(wudConnection) : undefined,
    );
    await this.audit.record({
      action: 'wud.portainer_connection_saved',
      actorUserId,
      workspaceId,
      entityType: 'workspace',
      entityId: workspaceId,
    });
    // Derive immediately using the verified stack list when a fresh WUD snapshot is already present.
    const reconciliation = await this.repo.reconciliationInput(workspaceId);
    if (
      reconciliation?.portainer?.revision === connection.revision &&
      !isStaleSnapshot(reconciliation.connection, now)
    ) {
      const budgetSignal = this.#portainerBudgetSignal(signal);
      try {
        const derivedAuthority = await derivePortainerWorkspaceIdentity({
          connectionRevision: connection.revision,
          wudSourceId: reconciliation.connection.sourceId,
          wudSnapshotId: reconciliation.connection.snapshotId,
          wudCapturedAt: reconciliation.connection.lastSuccessAt,
          wudSnapshot: reconciliation.connection.observations,
          stacks: reconciliation.stacks,
          portainerStacks,
          dockerReader: this.portainerClient.dockerReader(baseUrl, input.token),
          now,
          signal: budgetSignal,
        });
        await this.repo.recordPortainerRefresh(workspaceId, connection.revision, now, {
          derivedAuthority,
          reconcile: this.reportJob(reconciliation.connection),
        });
      } catch {
        if (signal?.aborted) throw signal.reason;
      }
    }
    return this.portainerStatus(workspaceId);
  }

  async removePortainer(workspaceId: string, expectedRevision: string, actorUserId: string) {
    await this.#requireWorkspace(workspaceId);
    const wudConnection = await this.repo.connection(workspaceId);
    await this.repo.removePortainerConnection(
      workspaceId,
      expectedRevision,
      wudConnection ? this.reportJob(wudConnection) : undefined,
    );
    await this.audit.record({
      action: 'wud.portainer_connection_removed',
      actorUserId,
      workspaceId,
      entityType: 'workspace',
      entityId: workspaceId,
    });
  }

  async refreshPortainerAuthority(
    workspaceId: string,
    actorUserId: string,
    signal?: AbortSignal,
  ): Promise<PortainerIdentityView> {
    await this.#requireWorkspace(workspaceId);
    const portainer = await this.repo.portainerConnection(workspaceId);
    if (!portainer) throw new NotFoundError('Portainer workspace identity is not configured.');
    const input = await this.repo.reconciliationInput(workspaceId);
    requireFreshMappingSnapshot(input?.connection ?? null, this.clock.now());
    if (!input) throw new ConflictError('Connect WUD before refreshing Portainer identity.');
    const result = await this.#refreshPortainer(input, portainer, signal, true);
    if (result.ok && result.recorded) {
      await this.audit.record({
        action: 'wud.portainer_identity_refreshed',
        actorUserId,
        workspaceId,
        entityType: 'workspace',
        entityId: workspaceId,
        meta: {
          derivedComposeClaims: result.derivedAuthority.diagnostics.derivedComposeClaims,
          derivedSwarmClaims: result.derivedAuthority.diagnostics.derivedSwarmClaims,
          derivedSwarmClusters: result.derivedAuthority.diagnostics.derivedSwarmClusters,
        },
      });
    }
    return this.portainerStatus(workspaceId);
  }

  async #refreshPortainer(
    input: WudReconciliationInput,
    portainer: WudPortainerConnection,
    signal: AbortSignal | undefined,
    scheduleReport: boolean,
  ): Promise<
    | {
        ok: true;
        recorded: boolean;
        derivedAuthority: NonNullable<WudPortainerConnection['derivedAuthority']>;
      }
    | { ok: false; error: 'auth' | 'unavailable' }
  > {
    const attemptedAt = this.clock.now();
    const budgetSignal = this.#portainerBudgetSignal(signal);
    try {
      const derivedAuthority = await this.credentials.withPlaintext(
        input.connection.workspaceId,
        portainer.credentialId,
        async (token) => {
          const portainerStacks = await this.portainerClient.readStacks(
            portainer.baseUrl,
            token,
            budgetSignal,
          );
          return derivePortainerWorkspaceIdentity({
            connectionRevision: portainer.revision,
            wudSourceId: input.connection.sourceId,
            wudSnapshotId: input.connection.snapshotId,
            wudCapturedAt: input.connection.lastSuccessAt,
            wudSnapshot: input.connection.observations,
            stacks: input.stacks,
            portainerStacks,
            dockerReader: this.portainerClient.dockerReader(portainer.baseUrl, token),
            now: attemptedAt,
            signal: budgetSignal,
          });
        },
        PORTAINER_CREDENTIAL,
      );
      signal?.throwIfAborted();
      const recorded = await this.repo.recordPortainerRefresh(
        input.connection.workspaceId,
        portainer.revision,
        attemptedAt,
        {
          derivedAuthority,
          reconcile: scheduleReport ? this.reportJob(input.connection) : undefined,
        },
      );
      return { ok: true, recorded, derivedAuthority };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const reason = isAppError(error) && error.code === 'portainer_auth_failed' ? 'auth' : 'unavailable';
      await this.repo.recordPortainerRefresh(input.connection.workspaceId, portainer.revision, attemptedAt, {
        error: reason,
        reconcile: scheduleReport ? this.reportJob(input.connection) : undefined,
      });
      return { ok: false, error: reason };
    }
  }

  #activePortainerAuthority(input: WudReconciliationInput) {
    const portainer = input.portainer;
    if (!portainer) return { active: false as const, authority: null, reasons: [] };
    const now = this.clock.now();
    const freshness = evaluatePortainerAuthorityFreshness({
      connectionRevision: portainer.revision,
      lastError: portainer.lastError,
      derivedAuthority: portainer.derivedAuthority,
      wud: {
        sourceId: input.connection.sourceId,
        snapshotId: input.connection.snapshotId,
        stale: isStaleSnapshot(input.connection, now),
      },
      gitScopeFingerprint: portainerGitScopeFingerprint(input.stacks),
      now,
    });
    return {
      active: freshness.active,
      authority: freshness.active ? portainer.derivedAuthority : null,
      reasons: freshness.reasons,
    };
  }

  async #portainerView(
    workspaceId: string,
    input: WudReconciliationInput | null,
  ): Promise<PortainerIdentityView> {
    const portainer = input ? input.portainer : await this.repo.portainerConnection(workspaceId);
    if (!portainer) {
      return {
        connected: false,
        connection: null,
        authorityStatus: 'disconnected',
        invalidationReasons: [],
        refreshedAt: null,
        expiresAt: null,
        diagnostics: null,
      };
    }
    const now = this.clock.now();
    const gitScopeFingerprint = input ? portainerGitScopeFingerprint(input.stacks) : '';
    const freshness = evaluatePortainerAuthorityFreshness({
      connectionRevision: portainer.revision,
      lastError: portainer.lastError,
      derivedAuthority: portainer.derivedAuthority,
      wud: input
        ? {
            sourceId: input.connection.sourceId,
            snapshotId: input.connection.snapshotId,
            stale: isStaleSnapshot(input.connection, now),
          }
        : null,
      gitScopeFingerprint,
      now,
    });
    return {
      connected: true,
      connection: portainerConnectionView(portainer),
      authorityStatus: freshness.active ? 'active' : 'stale',
      invalidationReasons: freshness.reasons,
      refreshedAt: portainer.derivedAuthority?.refreshedAt ?? null,
      expiresAt: portainer.derivedAuthority?.expiresAt ?? null,
      diagnostics: portainer.derivedAuthority?.diagnostics ?? null,
    };
  }

  #effectiveReconciliationRules(
    input: WudReconciliationInput,
    manualRules: WudReconciliationRules,
  ): WudReconciliationRules {
    const { authority } = this.#activePortainerAuthority(input);
    return mergePortainerDerivedRules(manualRules, authority);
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
    if (input.portainer && !this.#activePortainerAuthority(input).active) {
      await this.#refreshPortainer(input, input.portainer, signal, false);
      input = await this.repo.reconciliationInput(workspaceId);
      if (input?.connection.revision !== revision) return;
    }
    const key = wudReconciliationKey(input);
    // Retry read failures at the same Git head, while caching known unavailable source.
    if (input.reportKey === key && !input.report?.sourceReadFailures) return;
    const reads = await this.#readReconciliationSources(input, signal);
    const report = this.#evaluateReconciliation(input, reads, input.rules);
    if (!(await this.repo.saveReconciliation(workspaceId, key, report, job, this.clock.now())))
      throw new Error('WUD reconciliation inputs or the worker lease changed.');
  }

  async #readReconciliationSources(
    input: WudReconciliationInput,
    signal: AbortSignal,
    onSourceChanged = () => {
      throw new Error('Tracked Git source changed during reconciliation.');
    },
  ): Promise<{ readFailed: boolean; source: WudIdentitySource; blob: string | null }[]> {
    const reads = await readConcurrently(input.stacks, 8, async (stack) => {
      signal.throwIfAborted();
      let readFailed = false;
      const file = stack.head
        ? await this.#readImages(stack).catch(() => {
            readFailed = true;
            return null;
          })
        : null;
      signal.throwIfAborted();
      if (file && file.commitSha !== stack.head) onSourceChanged();
      const services = file?.images?.flatMap(({ name, image }) => {
        const repository = image ? imageReference(image)?.repository : null;
        return repository ? [{ name, repository }] : [];
      });
      return {
        readFailed,
        blob: file?.blobSha ?? null,
        source: { ...stack, stackId: stack.id, stackName: stack.name, services: services ?? null },
      };
    });
    signal.throwIfAborted();
    return reads;
  }

  #evaluateReconciliation(
    input: WudReconciliationInput,
    reads: { readFailed: boolean; source: WudIdentitySource }[],
    manualRules: WudReconciliationRules,
  ) {
    const report = evaluateWudIdentity(
      input.connection.sourceId,
      input.connection.observations,
      reads.map(({ source }) => source),
      this.#effectiveReconciliationRules(input, manualRules),
      this.clock.now(),
    );
    report.sourceReadFailures = reads.filter(({ readFailed }) => readFailed).length;
    return report;
  }

  async pilotChoices(
    input: WudReconciliationInput,
    checkout: number | null,
    signal: AbortSignal,
    promotionStackId?: string,
  ): Promise<WudPilotPair[]> {
    requireFreshMappingSnapshot(input.connection, this.clock.now());
    if (Array.isArray(input.connection.observations) || !input.rulesRevision)
      throw new ConflictError('Run reconciliation with a fresh WUD snapshot and verified checkout.');
    if (checkout !== null && !input.rules.checkouts[checkout])
      throw new ConflictError('This checkout changed. Select a current checkout.');
    const reads = await this.#readReconciliationSources(input, signal, () => {
      throw new ConflictError('Tracked Git source changed. Preview the batch again.');
    });
    // An unreadable stack may hide a competing claim anywhere in the workspace.
    if (reads.some(({ source, blob }) => source.services === null || !blob))
      throw new ConflictError(
        'A tracked Compose source is unavailable. Sync Git before previewing the pilot.',
      );
    const sources = reads.map(({ source }) =>
      source.stackId === promotionStackId ? { ...source, binding: null } : source,
    );
    const byId = new Map(input.stacks.map((stack, index) => [stack.id, { stack, blob: reads[index]?.blob }]));
    const pairs: WudPilotPair[] = [];
    evaluateWudIdentity(
      input.connection.sourceId,
      input.connection.observations,
      sources,
      input.rules,
      this.clock.now(),
      (stackId, watcher, project, checkouts) => {
        const entry = byId.get(stackId);
        if (
          !entry?.stack.head ||
          !entry.blob ||
          !checkouts.length ||
          (checkout !== null && !checkouts.includes(checkout))
        )
          return;
        const { name, repositoryId, repositoryName, branch, composePath, head } = entry.stack;
        pairs.push({
          stackId,
          stackName: name,
          watcher,
          project,
          repositoryId,
          repositoryName,
          branch,
          composePath,
          head,
          blob: entry.blob,
        });
      },
    );
    return pairs;
  }

  async #pilotPromotion(
    workspaceId: string,
    stackId: string,
    binding: WudBinding,
    revision: string,
    signal: AbortSignal,
  ) {
    const input = await this.repo.reconciliationInput(workspaceId);
    const saved = input?.stacks.find(({ id }) => id === stackId)?.binding;
    if (input && saved?.provenance === 'pilot' && saved.sourceId !== input.connection.sourceId)
      throw new ConflictError(
        'The WUD connection changed since this pilot ran. Unlink this match or roll back the pilot.',
      );
    if (
      !input ||
      !saved ||
      saved.provenance !== 'pilot' ||
      saved.revision !== revision ||
      !saved.sourceCurrent ||
      saved.watcher !== binding.watcher ||
      saved.project !== binding.project
    )
      throw new ConflictError('The pilot binding changed. Reload before confirming.');
    const options = await this.pilotChoices(input, null, signal, stackId);
    if (
      !options.some(
        (option) =>
          option.stackId === stackId &&
          option.watcher === binding.watcher &&
          option.project === binding.project,
      )
    )
      throw new ConflictError('The pilot match could not be revalidated. Review deployment identity.');
    return { inputFingerprint: wudPilotInputFingerprint(input), now: () => this.clock.now() };
  }

  async reconciliationIdentity(workspaceId: string): Promise<WudIdentitySetup> {
    await this.#requireWorkspace(workspaceId);
    const input = await this.repo.reconciliationInput(workspaceId);
    if (!input) throw new NotFoundError('WUD connection not found.');
    const gitScopes = new Map<string, WudIdentitySetup['gitScopes'][number]>();
    for (const { repositoryId, branch, repositoryName } of input.stacks) {
      gitScopes.set(JSON.stringify([repositoryId, branch]), { repositoryId, name: repositoryName, branch });
    }
    return {
      ...observedWudIdentityWatchers(input.connection.observations),
      revision: input.connection.revision,
      rulesRevision: input.rulesRevision,
      gitScopes: [...gitScopes.values()].sort((left, right) => left.name.localeCompare(right.name)),
      checkouts: input.rules.checkouts.map(({ watcher, repositoryId, branch }) => ({
        watcher,
        repositoryId,
        branch,
      })),
      clusters: input.rules.clusters,
    };
  }

  async #ruleInput(workspaceId: string, draft: WudRuleDraft) {
    await this.#requireWorkspace(workspaceId);
    const input = await this.repo.reconciliationInput(workspaceId);
    if (input?.connection.revision !== draft.expectedRevision)
      throw new ConflictError('The WUD connection changed. Reopen identity setup.', 'wud_rules_changed');
    if (input.rulesRevision !== draft.expectedRulesRevision)
      throw new ConflictError('The identity rules changed. Reopen identity setup.', 'wud_rules_changed');
    if (isStaleSnapshot(input.connection, this.clock.now()))
      throw new ConflictError(
        'Run the reconciliation report for fresh WUD observations, then preview again.',
      );
    return input;
  }

  async previewReconciliationRules(
    workspaceId: string,
    draft: WudRuleDraft,
    actorUserId: string,
    signal: AbortSignal,
  ): Promise<WudRulePreview> {
    const input = await this.#ruleInput(workspaceId, draft);
    const rules = wudDraftRules(input, draft);
    const key = wudReconciliationKey(input);
    if (this.#rulePreviews.has(workspaceId)) throw new ConflictError('A preview is already running.');
    this.#rulePreviews.add(workspaceId);
    try {
      const reads = await this.#readReconciliationSources(input, signal, () => {
        throw new ConflictError('Tracked Git source changed. Preview again.');
      });
      if (reads.some(({ readFailed }) => readFailed))
        throw new ConflictError('A Git stack could not be read. Try the preview again.');
      const latest = await this.#ruleInput(workspaceId, draft);
      signal.throwIfAborted();
      if (wudReconciliationKey(latest) !== key)
        throw new ConflictError('Reconciliation inputs changed. Preview again.');

      const before = this.#evaluateReconciliation(input, reads, input.rules);
      const after = this.#evaluateReconciliation(input, reads, rules);
      const previous = new Map(before.stacks.map((stack) => [stack.stackId, stack]));
      const decisions = after.stacks.flatMap((stack) => {
        const from = previous.get(stack.stackId);
        if (!from) return [];
        const change =
          from.status !== stack.status ||
          from.reason !== stack.reason ||
          (stack.status !== 'confirmed' &&
            stack.status !== 'suppressed' &&
            (from.targetCount !== stack.targetCount ||
              JSON.stringify(from.targets) !== JSON.stringify(stack.targets)));
        return change ? [{ before: from, after: stack }] : [];
      });
      const now = this.clock.now().getTime();
      for (const [id, receipt] of this.#previewReceipts) {
        if (receipt.expiresAt <= now) this.#previewReceipts.delete(id);
      }
      const oldestId = this.#previewReceipts.keys().next().value;
      if (oldestId !== undefined && this.#previewReceipts.size >= MAX_RULE_PREVIEW_RECEIPTS)
        this.#previewReceipts.delete(oldestId);
      const previewId = this.newId();
      this.#previewReceipts.set(previewId, {
        workspaceId,
        actorUserId,
        fingerprint: wudRulePreviewFingerprint(key, rules),
        expiresAt: now + RULE_PREVIEW_TTL_MS,
      });
      return { previewId, decisions };
    } finally {
      this.#rulePreviews.delete(workspaceId);
    }
  }

  async saveReconciliationRules(
    workspaceId: string,
    draft: WudRuleDraft,
    previewId: string,
    actorUserId: string,
  ) {
    const input = await this.#ruleInput(workspaceId, draft);
    const rules = wudDraftRules(input, draft);
    const key = wudReconciliationKey(input);
    const receipt = this.#previewReceipts.get(previewId);
    if (
      receipt?.workspaceId !== workspaceId ||
      receipt.actorUserId !== actorUserId ||
      receipt.expiresAt <= this.clock.now().getTime() ||
      receipt.fingerprint !== wudRulePreviewFingerprint(key, rules)
    )
      throw new ConflictError('The preview is no longer valid for these rules. Preview again.');
    if (
      !(await this.repo.saveReconciliationRules(
        workspaceId,
        key,
        this.newId(),
        rules,
        this.reportJob(input.connection),
      ))
    )
      throw new ConflictError('Reconciliation inputs changed. Preview again.');
    this.#previewReceipts.delete(previewId);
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
    pilot?: { revision: string; signal: AbortSignal },
  ) {
    await this.#requireStack(workspaceId, stackId);
    if (binding && (!WUD_IDENTIFIER.test(binding.watcher) || !WUD_IDENTIFIER.test(binding.project)))
      throw new ValidationError('Enter a WUD watcher and Docker Compose project name.');
    const connection = await this.repo.connection(workspaceId);
    if (expectedRevision !== undefined && (connection?.revision ?? null) !== expectedRevision)
      throw new ConflictError('The WUD connection changed. Reload the mapping before saving.');
    const promotion =
      pilot && binding
        ? await this.#pilotPromotion(workspaceId, stackId, binding, pilot.revision, pilot.signal)
        : undefined;
    pilot?.signal.throwIfAborted();
    const changed = await this.repo.setBinding(
      workspaceId,
      stackId,
      binding,
      this.newId(),
      connection?.revision ?? null,
      this.clock.now(),
      connection ? this.reportJob(connection) : undefined,
      pilot ? { revision: pilot.revision, promotion } : undefined,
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
            this.reportJob(connection),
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
      identityConsistent &&
      connection &&
      binding?.sourceCurrent &&
      binding.provenance !== 'pilot' &&
      binding.sourceId === connection.sourceId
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
      ...(binding?.provenance === 'pilot' && binding.revision ? { pilotRevision: binding.revision } : {}),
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
      return { images: inspectStackImages(file.content), commitSha: file.commitSha, blobSha: file.blobSha };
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

  reportJob(connection: Pick<WudConnection, 'workspaceId' | 'revision'>) {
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
