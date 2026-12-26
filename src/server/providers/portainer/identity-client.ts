import { AppError, ValidationError } from '@/server/domain/errors';
import { readHttps } from '@/server/security/https-read';
import type { Resolver } from '@/server/security/network-policy';
import { isDockerContainerId } from '@/shared/wud-snapshot';

export const PORTAINER_TOKEN = /^[\x21-\x7e]{1,4096}$/;
export const PORTAINER_MAX_STACKS = 5_000;
export const PORTAINER_MAX_ENDPOINTS = 24;
export const PORTAINER_MAX_CONTAINER_IDS = 360;
export const PORTAINER_CONTAINER_BATCH = 45;
const MAX_ENDPOINT_ID = 2 ** 31 - 1;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export type PortainerDockerReadError =
  'access_unavailable' | 'http_error' | 'read_failed' | 'unsupported_response';

export type PortainerDockerReadResult<T> =
  { ok: true; data: T } | { ok: false; error: PortainerDockerReadError };

export interface PortainerDockerReader {
  readDockerContainers(
    endpointId: number,
    containerIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<PortainerDockerReadResult<unknown[]>>;
  readDockerInfo(
    endpointId: number,
    signal?: AbortSignal,
  ): Promise<PortainerDockerReadResult<Record<string, unknown>>>;
  readDockerNodes(endpointId: number, signal?: AbortSignal): Promise<PortainerDockerReadResult<unknown[]>>;
}

export interface PortainerIdentityReader {
  readStacks(baseUrl: string, token: string, signal?: AbortSignal): Promise<unknown[]>;
  dockerReader(baseUrl: string, token: string): PortainerDockerReader;
}

export function portainerBaseUrl(raw: string): string {
  const message = 'Use an HTTPS Portainer URL without credentials, a query string, or a fragment.';
  if (/[\x00-\x20\x7f?#\\]/.test(raw)) throw new ValidationError(message);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError(message);
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password)
    throw new ValidationError(message);
  const href = url.href;
  let end = href.length;
  while (href[end - 1] === '/') end -= 1;
  return href.slice(0, end);
}

function isValidEndpointId(endpointId: number): boolean {
  return Number.isInteger(endpointId) && endpointId > 0 && endpointId <= MAX_ENDPOINT_ID;
}

function buildDockerResourcePath(
  endpointId: number,
  resource: 'containers/json' | 'info' | 'nodes',
  containerIds: readonly string[],
): string | null {
  if (!isValidEndpointId(endpointId)) return null;
  if (resource === 'containers/json') {
    if (
      containerIds.length === 0 ||
      containerIds.length > PORTAINER_CONTAINER_BATCH ||
      !containerIds.every((id) => isDockerContainerId(id))
    )
      return null;
    const params = new URLSearchParams({ all: '1', filters: JSON.stringify({ id: containerIds }) });
    return `/api/endpoints/${endpointId}/docker/${resource}?${params.toString()}`;
  }
  return containerIds.length === 0 ? `/api/endpoints/${endpointId}/docker/${resource}` : null;
}

function classifyDockerStatus(
  status: number,
  resource: 'containers/json' | 'info' | 'nodes',
): PortainerDockerReadResult<unknown> | null {
  if (status === 401 || status === 403 || status === 404 || status === 405)
    return { ok: false, error: 'access_unavailable' };
  if (status === 204) return { ok: true, data: resource === 'info' ? {} : [] };
  if (status === 200) return null;
  return { ok: false, error: status >= 300 && status < 400 ? 'read_failed' : 'http_error' };
}

/**
 * Bounded, GET-only Portainer workspace identity reader.
 *
 * Security invariants:
 * - Uses `readHttps` (GET-only, DNS-pinned SSRF protection, private-network opt-in, redirect refusal).
 * - Never logs tokens, headers, or raw response bodies.
 * - Note: Portainer API tokens inherit the permissions of the generating Portainer user account
 *   (CE has no read-only RBAC role; BE supports Read-only user / Helpdesk roles).
 */
export class PortainerIdentityClient implements PortainerIdentityReader {
  constructor(private readonly options: { allowPrivateNetworks: boolean; resolver?: Resolver }) {}

  async readStacks(baseUrl: string, token: string, signal?: AbortSignal): Promise<unknown[]> {
    const normalized = portainerBaseUrl(baseUrl);
    if (!PORTAINER_TOKEN.test(token)) throw new ValidationError('Invalid Portainer API token.');
    const url = new URL(normalized + '/api/stacks');
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const { status, body } = await readHttps(url, {
        ...this.options,
        headers: { Accept: 'application/json', 'X-API-Key': token },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        maxBytes: MAX_RESPONSE_BYTES,
      });
      if (status === 401 || status === 403)
        throw new AppError(502, 'portainer_auth_failed', 'Portainer refused the API token.');
      if (status === 204) return [];
      if (status !== 200) throw new Error('Unexpected response');
      const parsed: unknown = JSON.parse(body.toString('utf8'));
      if (!Array.isArray(parsed) || parsed.length > PORTAINER_MAX_STACKS)
        throw new Error('Invalid stack list');
      return parsed;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof AppError && error.code === 'portainer_auth_failed') throw error;
      throw new AppError(
        502,
        'portainer_unavailable',
        'Unable to read the Portainer stack list. Check the HTTPS URL, network policy and availability.',
      );
    }
  }

  dockerReader(baseUrl: string, token: string): PortainerDockerReader {
    const normalized = portainerBaseUrl(baseUrl);
    if (!PORTAINER_TOKEN.test(token)) throw new ValidationError('Invalid Portainer API token.');
    return {
      readDockerContainers: (endpointId, containerIds, signal) =>
        this.#readDockerArray(normalized, token, endpointId, 'containers/json', containerIds, signal),
      readDockerInfo: (endpointId, signal) => this.#readDockerObject(normalized, token, endpointId, signal),
      readDockerNodes: (endpointId, signal) =>
        this.#readDockerArray(normalized, token, endpointId, 'nodes', [], signal),
    };
  }

  async #readDockerJson(
    normalizedBaseUrl: string,
    token: string,
    endpointId: number,
    resource: 'containers/json' | 'info' | 'nodes',
    containerIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<PortainerDockerReadResult<unknown>> {
    const path = buildDockerResourcePath(endpointId, resource, containerIds);
    if (!path) return { ok: false, error: 'read_failed' };
    const url = new URL(normalizedBaseUrl + path);
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const { status, body } = await readHttps(url, {
        ...this.options,
        headers: { Accept: 'application/json', 'X-API-Key': token },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        maxBytes: MAX_RESPONSE_BYTES,
      });
      const nonOkOrEmpty = classifyDockerStatus(status, resource);
      if (nonOkOrEmpty) return nonOkOrEmpty;
      return { ok: true, data: JSON.parse(body.toString('utf8')) as unknown };
    } catch {
      if (signal?.aborted) throw signal.reason;
      return { ok: false, error: 'read_failed' };
    }
  }

  async #readDockerArray(
    normalizedBaseUrl: string,
    token: string,
    endpointId: number,
    resource: 'containers/json' | 'nodes',
    containerIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<PortainerDockerReadResult<unknown[]>> {
    const result = await this.#readDockerJson(
      normalizedBaseUrl,
      token,
      endpointId,
      resource,
      containerIds,
      signal,
    );
    if (!result.ok) return result;
    if (!Array.isArray(result.data)) return { ok: false, error: 'unsupported_response' };
    return { ok: true, data: result.data };
  }

  async #readDockerObject(
    normalizedBaseUrl: string,
    token: string,
    endpointId: number,
    signal?: AbortSignal,
  ): Promise<PortainerDockerReadResult<Record<string, unknown>>> {
    const result = await this.#readDockerJson(normalizedBaseUrl, token, endpointId, 'info', [], signal);
    if (!result.ok) return result;
    if (!result.data || typeof result.data !== 'object' || Array.isArray(result.data))
      return { ok: false, error: 'unsupported_response' };
    return { ok: true, data: result.data as Record<string, unknown> };
  }
}
