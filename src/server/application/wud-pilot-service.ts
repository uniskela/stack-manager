import { createHash } from 'node:crypto';
import { ConflictError, NotFoundError, ValidationError } from '@/server/domain/errors';
import type { Clock } from '@/server/domain/clock';
import type { Job } from '@/server/domain/job';
import {
  WUD_PILOT_MAX_PAIRS,
  type WudPilotChoice,
  type WudPilotPreview,
  type WudPilotVerification,
} from '@/shared/wud-pilot';
import type { ImageUpdateService } from './image-update-service';
import type { JobQueue } from './job-queue';
import type { WorkspaceRepository } from './ports';
import { isStaleWudSnapshot, type WudPilotApproval, type WudPilotPair } from './wud-pilot-ports';
import { wudPilotInputFingerprint, type WudConnection, type WudRepository } from './wud-ports';

export const WUD_PILOT_JOB = 'wud_pilot_apply';
const PREVIEW_TTL_MS = 10 * 60 * 1000;
const MAX_PREVIEWS = 128;

const previewChanged = () =>
  new ConflictError('The pilot preview changed or expired. Preview again.', 'wud_pilot_changed');

type Preview = Omit<WudPilotApproval, 'evidenceReference'> & { previousId: string | null };

function pairId(inputFingerprint: string, checkout: number, pair: WudPilotPair) {
  return createHash('sha256')
    .update(JSON.stringify([inputFingerprint, checkout, pair]))
    .digest('hex');
}

function choice({
  stackId,
  stackName,
  watcher,
  project,
  repositoryName,
  branch,
  composePath,
}: WudPilotPair): WudPilotChoice {
  return { stackId, stackName, watcher, project, repositoryName, branch, composePath };
}

export class WudPilotService {
  readonly #previews = new Map<string, Preview>();
  readonly #previewing = new Set<string>();
  readonly #running = new Map<string, AbortController>();

  constructor(
    private readonly repo: WudRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly imageUpdates: Pick<ImageUpdateService, 'pilotChoices' | 'reportJob'>,
    private readonly jobs: JobQueue,
    private readonly clock: Clock,
    private readonly newId: () => string,
    private readonly workerEnabled: boolean,
  ) {}

  async #requireWorkspace(workspaceId: string) {
    if (!(await this.workspaces.findById(workspaceId))) throw new NotFoundError('Workspace not found.');
  }

  async status(workspaceId: string) {
    await this.#requireWorkspace(workspaceId);
    return this.repo.latestPilot(workspaceId, this.clock.now());
  }

  async preview(
    workspaceId: string,
    actorUserId: string,
    draft: { checkout: number; expectedRevision: string; expectedRulesRevision: string },
    signal: AbortSignal,
  ): Promise<WudPilotPreview> {
    await this.#requireWorkspace(workspaceId);
    if (!this.workerEnabled) throw new ConflictError('The background worker is disabled.');
    if (this.#previewing.has(workspaceId)) throw new ConflictError('A pilot preview is already running.');
    this.#previewing.add(workspaceId);
    try {
      const latest = await this.repo.latestPilot(workspaceId, this.clock.now());
      if (
        latest?.status === 'pending' ||
        (latest?.status === 'applied' && latest.choices.some(({ confirmRevision }) => confirmRevision))
      )
        throw new ConflictError('Finish, stop or roll back the current pilot before starting another.');
      const input = await this.repo.reconciliationInput(workspaceId);
      if (
        input?.connection.revision !== draft.expectedRevision ||
        input.rulesRevision !== draft.expectedRulesRevision
      )
        throw previewChanged();
      const fingerprint = wudPilotInputFingerprint(input);
      const choices = await this.imageUpdates.pilotChoices(input, draft.checkout, signal);
      const current = await this.repo.reconciliationInput(workspaceId);
      signal.throwIfAborted();
      const now = this.clock.now();
      if (
        !current ||
        isStaleWudSnapshot(current.connection, now) ||
        wudPilotInputFingerprint(current) !== fingerprint
      )
        throw previewChanged();

      for (const [id, receipt] of this.#previews) if (receipt.expiresAt <= now) this.#previews.delete(id);
      if (this.#previews.size >= MAX_PREVIEWS) {
        const own = [...this.#previews].find(([, receipt]) => receipt.workspaceId === workspaceId)?.[0];
        this.#previews.delete(own ?? this.#previews.keys().next().value!);
      }
      const id = this.newId();
      const expiresAt = new Date(now.getTime() + PREVIEW_TTL_MS);
      const pairs = choices.slice(0, WUD_PILOT_MAX_PAIRS);
      if (pairs.length)
        this.#previews.set(id, {
          id,
          workspaceId,
          actorUserId,
          checkout: draft.checkout,
          inputFingerprint: fingerprint,
          sourceId: input.connection.sourceId,
          pairs,
          expiresAt,
          previousId: latest?.id ?? null,
        });
      return {
        id,
        expiresAt: expiresAt.toISOString(),
        choices: pairs.map((pair) => ({
          ...choice(pair),
          pairId: pairId(fingerprint, draft.checkout, pair),
          commit: pair.head.slice(0, 12),
        })),
        omitted: choices.length - pairs.length,
      };
    } finally {
      this.#previewing.delete(workspaceId);
    }
  }

  async approve(
    workspaceId: string,
    actorUserId: string,
    id: string,
    { reference, pairIds }: WudPilotVerification,
  ) {
    await this.#requireWorkspace(workspaceId);
    if (!this.workerEnabled) throw new ConflictError('The background worker is disabled.');
    const ids = new Set(pairIds);
    if (ids.size !== pairIds.length || !ids.size || ids.size > WUD_PILOT_MAX_PAIRS)
      throw new ValidationError('Choose a unique set of verified associations.');
    const existing = await this.repo.pilot(workspaceId, id);
    if (existing) {
      if (
        existing.actorUserId !== actorUserId ||
        existing.evidenceReference !== reference ||
        existing.pairs.length !== ids.size ||
        !existing.pairs.every((pair) => ids.has(pairId(existing.inputFingerprint, existing.checkout, pair)))
      )
        throw previewChanged();
      return { id };
    }
    const receipt = this.#previews.get(id);
    if (
      !receipt ||
      receipt.actorUserId !== actorUserId ||
      receipt.workspaceId !== workspaceId ||
      receipt.expiresAt <= this.clock.now()
    )
      throw previewChanged();
    const { previousId, ...approval } = receipt;
    const pairs = approval.pairs.filter((pair) =>
      ids.has(pairId(approval.inputFingerprint, approval.checkout, pair)),
    );
    if (pairs.length !== ids.size) throw previewChanged();
    const job = this.jobs.prepare(WUD_PILOT_JOB, { workspaceId }, { maxAttempts: 3 });
    await this.repo.approvePilot(
      { ...approval, evidenceReference: reference, pairs },
      previousId,
      { ...job, id },
      () => this.clock.now(),
    );
    this.#previews.delete(id);
    return { id };
  }

  async execute(job: Job, signal: AbortSignal) {
    const { workspaceId } = job.payload;
    if (typeof workspaceId !== 'string') throw new Error('Invalid pilot job.');
    const batch = await this.repo.pilot(workspaceId, job.id);
    if (batch?.status !== 'pending') return;
    const controller = new AbortController();
    this.#running.set(job.id, controller);
    const cancelled = AbortSignal.any([signal, controller.signal]);
    try {
      const input = await this.repo.reconciliationInput(workspaceId);
      if (
        !input ||
        batch.expiresAt <= this.clock.now() ||
        wudPilotInputFingerprint(input) !== batch.inputFingerprint
      ) {
        cancelled.throwIfAborted();
        await this.repo.finishPilot(batch, job, () => this.clock.now(), { status: 'changed' });
        return;
      }
      const options = await this.imageUpdates
        .pilotChoices(input, batch.checkout, cancelled)
        .catch((error: unknown) => {
          if (!(error instanceof ConflictError)) throw error;
          return [];
        });
      cancelled.throwIfAborted();
      const choices = new Map(options.map((pair) => [pair.stackId, pair]));
      const samePairs = batch.pairs.every(
        (pair) => JSON.stringify(choices.get(pair.stackId)) === JSON.stringify(pair),
      );
      await this.repo.finishPilot(
        batch,
        job,
        () => this.clock.now(),
        samePairs
          ? { status: 'apply', revisions: batch.pairs.map(() => this.newId()) }
          : { status: 'changed' },
        this.imageUpdates.reportJob(input.connection),
      );
    } catch (error) {
      signal.throwIfAborted();
      if (!controller.signal.aborted) throw error;
    } finally {
      if (this.#running.get(job.id) === controller) this.#running.delete(job.id);
    }
  }

  async stop(workspaceId: string, id: string, actorUserId: string) {
    await this.#requireWorkspace(workspaceId);
    const view = await this.repo.stopPilot(workspaceId, id, actorUserId, this.clock.now());
    this.#running.get(id)?.abort();
    return view;
  }

  async rollback(workspaceId: string, id: string, expectedRevisions: string[], actorUserId: string) {
    await this.#requireWorkspace(workspaceId);
    const connection: WudConnection | null = await this.repo.connection(workspaceId);
    return this.repo.rollbackPilot(
      workspaceId,
      id,
      expectedRevisions,
      actorUserId,
      this.clock.now(),
      connection ? this.imageUpdates.reportJob(connection) : undefined,
    );
  }
}
