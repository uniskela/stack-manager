import { z } from 'zod';
import {
  canonicalImageRepository,
  isImageDigest,
  isImageTag,
  type WudObservation,
} from '@/shared/image-updates';
import {
  isDockerContainerId,
  type WudIdentityLabels,
  type WudIntakeIssue,
  type WudSnapshot,
  type WudSnapshotRow,
} from '@/shared/wud-snapshot';
import { isWudCheckoutPath } from '@/shared/wud-reconciliation';
import { AppError, ValidationError } from '@/server/domain/errors';
import { safeChangelogUrl } from '@/server/providers/changelog/reader';
import { readHttps } from '@/server/security/https-read';
import type { Resolver } from '@/server/security/network-policy';

export const WUD_IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
export const WUD_TOKEN = /^[\x21-\x7e]{1,4096}$/;

const identifier = z.string().regex(WUD_IDENTIFIER);
const rowSchema = z.object({
  id: z.unknown().optional(),
  watcher: z.unknown().optional(),
  labels: z.unknown().optional(),
  image: z.unknown().optional(),
  updateAvailable: z.unknown().optional(),
  updateKind: z.object({ kind: z.unknown() }).optional().catch(undefined),
});
const labelFields = z.object({
  'com.docker.compose.project': z.unknown().optional(),
  'com.docker.compose.service': z.unknown().optional(),
  'com.docker.stack.namespace': z.unknown().optional(),
  'com.docker.swarm.service.name': z.unknown().optional(),
  'com.docker.swarm.service.id': z.unknown().optional(),
  'com.docker.swarm.node.id': z.unknown().optional(),
  'com.docker.compose.project.config_files': z.unknown().optional(),
});
const imageSchema = z.object({
  registry: z.object({ url: z.string().max(512) }),
  name: z.string().max(255),
  tag: z.unknown().optional(),
  digest: z.unknown().optional(),
});
const installedTag = z.object({ value: z.string().refine(isImageTag) });
const installedDigest = z.object({ repo: z.string().nullable().optional() }).nullish();
const updateSchema = z.object({
  checkedAt: z.string().max(64).nullish(),
  updateAvailable: z.boolean(),
  updateKind: z.object({ kind: z.string().max(16) }).nullish(),
  result: z
    .object({ tag: z.string().refine(isImageTag).nullish(), changelogUrl: z.string().max(2048).nullish() })
    .nullish(),
  error: z.unknown().optional(),
});

function registryHost(raw: string): string | null {
  try {
    const url = new URL(raw.includes('://') ? raw : 'https://' + raw);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      return null;
    return url.host;
  } catch {
    return null;
  }
}

function normalizeImage(raw: unknown) {
  const parsed = imageSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const image = parsed.data;
  const host = registryHost(image.registry.url);
  const repository = host && canonicalImageRepository(host, image.name);
  if (!repository) return undefined;
  const tag = installedTag.safeParse(image.tag).data?.value ?? null;
  const digestResult = installedDigest.safeParse(image.digest);
  const digest = digestResult.data?.repo;
  return {
    evidence: {
      repository,
      installedTag: tag,
      installedDigest: digest && isImageDigest(digest) ? digest : null,
    },
    tag: digestResult.success ? tag : null,
  };
}

function swarmLabels(labels?: z.infer<typeof labelFields>): WudIdentityLabels {
  const raw = [
    labels?.['com.docker.stack.namespace'],
    labels?.['com.docker.swarm.service.name'],
    labels?.['com.docker.swarm.service.id'],
  ];
  const [namespace, serviceName, serviceId] = raw.map((value) => identifier.safeParse(value).data);
  if (namespace && serviceName && (raw[2] == null || serviceId))
    return { swarm: { namespace, serviceName, ...(serviceId ? { serviceId } : {}) } };
  if (raw.every((value) => value == null)) return {};
  return { swarmIncomplete: true as const, ...(namespace ? { swarmNamespace: namespace } : {}) };
}

function buildIdentityLabels(fields: {
  containerId?: string;
  composePath?: string;
  composePathInvalid: boolean;
  swarm: WudIdentityLabels;
  swarmNodeId?: string;
}): WudIdentityLabels | undefined {
  const identity: WudIdentityLabels = { ...fields.swarm };
  if (fields.containerId) identity.containerId = fields.containerId;
  if (fields.composePath) identity.composePath = fields.composePath;
  if (fields.swarmNodeId) identity.swarmNodeId = fields.swarmNodeId;
  if (fields.composePathInvalid) identity.composePathInvalid = true;
  return Object.keys(identity).length > 0 ? identity : undefined;
}

function observationLabels(raw: unknown, rawId: unknown) {
  const labels = labelFields.safeParse(raw).data;
  const containerId = typeof rawId === 'string' && isDockerContainerId(rawId) ? rawId : undefined;
  const rawProject = labels?.['com.docker.compose.project'];
  const rawService = labels?.['com.docker.compose.service'];
  const project = identifier.safeParse(rawProject).data;
  const service = identifier.safeParse(rawService).data;
  const rawPath = labels?.['com.docker.compose.project.config_files'];
  const composePath = typeof rawPath === 'string' && isWudCheckoutPath(rawPath) ? rawPath : undefined;
  const composePathInvalid = rawPath != null && !composePath;
  const swarm = swarmLabels(labels);
  const swarmNodeId = identifier.safeParse(labels?.['com.docker.swarm.node.id']).data;
  const missingCompose = rawProject == null || rawService == null;
  return {
    compose: project && service ? { project, service } : undefined,
    swarm: swarm.swarm,
    identity: buildIdentityLabels({ containerId, composePath, composePathInvalid, swarm, swarmNodeId }),
    composeIssue: missingCompose
      ? ('missing_compose_identity' as const)
      : ('invalid_compose_identity' as const),
  };
}

function normalizeObservation(entry: unknown): WudSnapshotRow {
  const raw = rowSchema.safeParse(entry);
  if (!raw.success) return { issues: ['invalid_row'], available: null, digestOnly: false };
  const { compose, swarm, identity, composeIssue } = observationLabels(raw.data.labels, raw.data.id);
  const watcher = identifier.safeParse(raw.data.watcher).data;
  const image = normalizeImage(raw.data.image);
  const update = updateSchema.safeParse(entry).data;
  const updateAvailable = z.boolean().safeParse(raw.data.updateAvailable).data;
  const digestOnly = raw.data.updateKind?.kind === 'digest';
  if (!watcher || !compose || !image?.tag || !update) {
    const issues: WudIntakeIssue[] = [];
    if (!watcher) issues.push('invalid_watcher');
    if (!compose) issues.push(composeIssue);
    if (!image?.tag) issues.push('unsupported_image');
    if (!update) issues.push('invalid_update_result');
    return {
      issues,
      available: updateAvailable ?? null,
      digestOnly,
      watcher,
      compose,
      swarm,
      identity,
      image: image?.evidence,
    };
  }
  const checkedAt = Date.parse(update.checkedAt ?? '');
  const changelogUrl = update.result?.changelogUrl && safeChangelogUrl(update.result.changelogUrl);
  const observation: WudObservation = {
    watcher,
    ...compose,
    ...image.evidence,
    installedTag: image.tag,
    checkedAt: Number.isFinite(checkedAt) ? new Date(checkedAt).toISOString() : null,
    available: update.updateAvailable,
    candidateTag: update.result?.tag ?? null,
    ...(changelogUrl ? { changelogUrl } : {}),
    digestOnly: update.updateKind?.kind === 'digest',
    failed: update.error !== undefined && update.error !== null,
    ...(identity ? { identity } : {}),
  };
  return { observation };
}

export function normalizeWudSnapshot(raw: unknown): WudSnapshot {
  if (!Array.isArray(raw) || raw.length > 10_000) throw new Error('WUD returned an invalid snapshot');
  return { rows: raw.map(normalizeObservation) };
}

export function wudBaseUrl(raw: string): string {
  const message = 'Use an HTTPS WUD URL without credentials, a query string, or a fragment.';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError(message);
  }
  if (url.protocol !== 'https:' || url.username || url.password || /[\x00-\x20\x7f?#]/.test(raw))
    throw new ValidationError(message);
  const href = url.href;
  let end = href.length;
  while (href[end - 1] === '/') end -= 1;
  return href.slice(0, end);
}

export class WudClient {
  constructor(private readonly options: { allowPrivateNetworks: boolean; resolver?: Resolver }) {}

  async read(baseUrl: string, token: string, signal?: AbortSignal): Promise<WudSnapshot> {
    const url = new URL(wudBaseUrl(baseUrl) + '/api/containers');
    if (!WUD_TOKEN.test(token)) throw new ValidationError('Invalid WUD token.');
    const timeout = AbortSignal.timeout(10_000);
    try {
      const { status, body } = await readHttps(url, {
        ...this.options,
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        maxBytes: 8 * 1024 * 1024,
      });
      if (status === 401 || status === 403)
        throw new AppError(502, 'wud_auth_failed', 'WUD refused the read token.');
      if (status !== 200) throw new Error('Unexpected response');
      return normalizeWudSnapshot(JSON.parse(body.toString('utf8')));
    } catch (error) {
      if (error instanceof AppError && error.code === 'wud_auth_failed') throw error;
      throw new AppError(
        502,
        'wud_unavailable',
        'Unable to read the WUD snapshot. Check its URL, network policy and availability.',
      );
    }
  }
}
