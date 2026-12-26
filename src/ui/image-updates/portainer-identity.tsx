'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import type {
  PortainerAuthorityInvalidationReason,
  PortainerClusterScopeState,
  PortainerIdentityView,
  PortainerRejectionReason,
  PortainerWatcherScopeState,
} from '@/shared/portainer-identity';
import { api, ApiError } from '@/ui/api';
import { Field, FormError } from '@/ui/form';
import { LocalTime } from '@/ui/local-time';
import { Alert } from '@/ui/primitives/alert';
import { Button } from '@/ui/primitives/button';
import { ConfirmButton } from '@/ui/primitives/confirm-button';

const invalidationText: Record<PortainerAuthorityInvalidationReason, string> = {
  no_wud_connection: 'Connect WUD before deriving Portainer workspace authority.',
  wud_snapshot_stale: 'WUD observations are stale. Refresh WUD first.',
  read_error: 'The last Portainer read failed. Derived claims are withheld until a fresh read succeeds.',
  never_refreshed: 'Portainer authority has not been derived for this workspace yet.',
  connection_changed: 'The Portainer connection changed since the last refresh.',
  wud_source_changed: 'The WUD connection identity changed since the last refresh.',
  wud_snapshot_changed: 'WUD observations updated since the last Portainer refresh.',
  git_scope_changed: 'Tracked Git repositories, branches or stack paths changed since the last refresh.',
  expired: 'Derived Portainer authority expired and needs a refresh.',
};

const watcherStateLabel: Record<PortainerWatcherScopeState, string> = {
  full_container_id: 'Corroborated via full container ID',
  unresolved: 'Unresolved (no corroborated environment)',
  multiple_environments: 'Held (matched multiple Portainer environments)',
  conflicting_runtime_labels: 'Held (runtime labels disagreed with Docker)',
};

const clusterStateLabel: Record<PortainerClusterScopeState, string> = {
  manager_node_membership: 'Corroborated via Swarm manager node list',
  unresolved: 'Unresolved (manager node membership unavailable)',
  conflicting_membership: 'Held (conflicting Swarm cluster membership)',
};

const rejectionLabel: Record<PortainerRejectionReason, string> = {
  missing_git_provenance: 'No Git provenance recorded in Portainer',
  incomplete_deployed_metadata: 'Incomplete deployed Git metadata in Portainer',
  incomplete_configured_metadata: 'Incomplete configured Git metadata in Portainer',
  missing_reference: 'Missing Git branch/reference in Portainer',
  invalid_reference: 'Invalid Git reference spelling in Portainer',
  different_repository: 'Deployed from a different Git repository',
  different_reference: 'Deployed from a different Git branch or ref',
  missing_or_different_entrypoint: 'Compose entry point does not match a tracked stack',
  ambiguous_tracked_source: 'Multiple tracked stacks share the same Git scope',
  configured_deployed_scope_conflict: 'Configured and deployed Git scopes conflict',
  unresolved_scope_difference: 'Unresolved difference between configured and deployed scopes',
  missing_or_unsupported_target: 'Missing or unsupported Portainer stack target',
  changed_after_capture: 'Portainer stack changed after the current WUD snapshot was captured',
  inactive_or_overrides: 'Inactive stack or additional Compose override files present',
  captured_path_conflict: 'Observed Compose path disagreed with Portainer project path',
  watcher_uncorroborated: 'Stack environment has no single corroborated WUD watcher',
  swarm_cluster_uncorroborated: 'Swarm stack has no corroborated manager cluster membership',
};

export function PortainerIdentityForm({
  workspaceId,
  initial,
  wudConnected,
}: Readonly<{
  workspaceId: string;
  initial: PortainerIdentityView;
  wudConnected: boolean;
}>) {
  const router = useRouter();
  const endpoint = `/api/workspaces/${workspaceId}/image-updates/reconciliation/portainer`;
  const [url, setUrl] = useState(initial.connection?.baseUrl ?? '');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      router.refresh();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Could not reach Stack Manager.');
    } finally {
      setBusy(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    setSaved(false);
    void run(async () => {
      await api(endpoint, {
        method: 'PUT',
        body: {
          baseUrl: url,
          token,
          expectedRevision: initial.connection?.revision ?? null,
        },
      });
      setSaved(true);
      setToken('');
    });
  }

  return (
    <div className="stack">
      <p className="muted">
        Optional report-only deployment identity. Stack Manager sends GET requests only to list Portainer
        stacks and corroborate observed container IDs. Derived claims are stored separately from manual rules
        and do not write stack mappings automatically.
      </p>
      <Alert tone="info">
        Portainer API tokens inherit the full permissions of the account that created them — they are not
        independently read-only scoped. On Portainer Business Edition, create a dedicated Read-only user or
        Helpdesk account for this token. Portainer Community Edition has no read-only role; a Standard User
        can still modify resources in environments that account can access, so scope its environments narrowly
        or treat an Administrator token as privileged.
      </Alert>
      <form
        className="form"
        method="post"
        action={endpoint}
        onSubmit={submit}
        aria-labelledby="portainer-identity"
      >
        <Field
          label="Portainer HTTPS URL"
          name="portainerBaseUrl"
          type="url"
          value={url}
          onChange={setUrl}
          required
          inputMode="url"
          hint="Enter the HTTPS base URL for your Portainer server without credentials, a query or a fragment."
        />
        <Field
          label="Portainer API token"
          name="portainerToken"
          type="password"
          value={token}
          onChange={setToken}
          required
          autoComplete="new-password"
          hint="Encrypted at rest. Stack Manager sends it via X-API-Key on GET requests only."
        />
        <div className="actions">
          <Button type="submit" variant="primary" loading={busy}>
            Save Portainer connection
          </Button>
          {initial.connection && wudConnected ? (
            <Button
              disabled={busy}
              onClick={() => {
                setSaved(false);
                void run(() => api(`${endpoint}/refresh`, { method: 'POST' }));
              }}
            >
              Refresh Portainer identity
            </Button>
          ) : null}
          {initial.connection ? (
            <ConfirmButton
              label="Disconnect…"
              confirmLabel="Disconnect Portainer"
              description="Removes the saved Portainer token and derived workspace claims. Saved stack mappings and manual identity rules are kept."
              disabled={busy}
              onConfirm={() =>
                run(async () => {
                  await api(endpoint, {
                    method: 'DELETE',
                    body: { expectedRevision: initial.connection!.revision },
                  });
                  setSaved(false);
                  setToken('');
                })
              }
            />
          ) : null}
        </div>
        {saved ? (
          <p>
            <output>Portainer workspace identity saved.</output>
          </p>
        ) : null}
        <FormError message={error} />
      </form>
      {initial.connected ? <PortainerDiagnosticsDetails view={initial} /> : null}
    </div>
  );
}

export function PortainerIdentityPanel({
  workspaceId,
  initial,
  onRefreshed,
}: Readonly<{
  workspaceId: string;
  initial: PortainerIdentityView | undefined;
  onRefreshed: () => void;
}>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refreshEndpoint = `/api/workspaces/${workspaceId}/image-updates/reconciliation/portainer/refresh`;

  if (!initial?.connected) {
    return (
      <p className="muted">
        Portainer workspace identity is not configured.{' '}
        <Link href={`/w/${workspaceId}/settings/wud#portainer-identity`}>
          Connect Portainer in WUD settings
        </Link>{' '}
        to derive report-only Compose and Swarm stack provenance automatically.
      </p>
    );
  }

  const lastError = initial.connection?.lastError ?? null;
  let errorAlert = null;
  if (lastError === 'auth') {
    errorAlert = (
      <Alert tone="warn">
        Portainer refused the API token.{' '}
        <Link href={`/w/${workspaceId}/settings/wud#portainer-identity`}>
          Replace the token in WUD settings
        </Link>
        .
      </Alert>
    );
  } else if (lastError === 'unavailable') {
    errorAlert = (
      <Alert tone="warn">
        The last Portainer read could not reach the server. Derived claims are withheld until Portainer can be
        read again; saved stack mappings and manual rules remain intact.
      </Alert>
    );
  }

  async function refresh() {
    setBusy(true);
    setError(null);
    try {
      await api(refreshEndpoint, { method: 'POST' });
      onRefreshed();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Could not refresh Portainer identity.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className="actions">
        <Button loading={busy} onClick={() => void refresh()}>
          Refresh Portainer identity
        </Button>
        <output className="muted">
          Portainer workspace authority (report-only):{' '}
          {initial.authorityStatus === 'active' ? 'Active' : 'Stale / withheld'}
          {initial.refreshedAt ? (
            <>
              {' '}
              · Refreshed <LocalTime iso={initial.refreshedAt} />
            </>
          ) : null}
        </output>
      </div>
      {errorAlert}
      {initial.authorityStatus === 'stale' && initial.invalidationReasons.length > 0 ? (
        <p className="muted">
          {initial.invalidationReasons.map((reason) => invalidationText[reason]).join(' ')}
        </p>
      ) : null}
      <FormError message={error} />
      <PortainerDiagnosticsDetails view={initial} />
    </div>
  );
}

function PortainerDiagnosticsDetails({ view }: Readonly<{ view: PortainerIdentityView }>) {
  const diagnostics = view.diagnostics;
  if (!diagnostics) return null;
  const rejectedEntries = Object.entries(diagnostics.rejectedCounts)
    .filter(
      (entry): entry is [PortainerRejectionReason, number] => typeof entry[1] === 'number' && entry[1] > 0,
    )
    .sort(([, a], [, b]) => b - a);
  const { readCounts } = diagnostics;
  return (
    <details>
      <summary>
        Portainer identity diagnostics · {diagnostics.derivedComposeClaims} Compose claims ·{' '}
        {diagnostics.derivedSwarmClaims} Swarm claims (advisory)
      </summary>
      <div className="stack">
        <p className="muted">
          {diagnostics.totalPortainerStacks} Portainer stacks scanned · {diagnostics.admittedPortainerStacks}{' '}
          matched tracked Git scopes · {diagnostics.derivedDeployedRecordClaims} deployed record ·{' '}
          {diagnostics.derivedConfiguredRecordClaims} configured record · {diagnostics.derivedSwarmClusters}{' '}
          Swarm clusters · {diagnostics.candidateEndpoints} candidate environments
        </p>
        <p className="muted">
          Bounded Docker GET reads: {readCounts.readsCompleted} completed · {readCounts.accessUnavailable}{' '}
          access unavailable · {readCounts.httpError} HTTP errors · {readCounts.readFailed} read failures ·{' '}
          {readCounts.unsupportedResponse} unsupported responses · {readCounts.managerMembershipUnavailable}{' '}
          Swarm manager checks unavailable · {readCounts.runtimeReadLimitOrMissingIds} skipped (missing
          container IDs or over bound)
        </p>
        {diagnostics.watcherStates.length > 0 ? (
          <div>
            <strong>Watcher corroboration</strong>
            <ul className="list">
              {diagnostics.watcherStates.map(({ watcher, state, endpointId }) => (
                <li key={watcher}>
                  <code>{watcher}</code>: {watcherStateLabel[state]}
                  {endpointId !== undefined ? ` (environment #${endpointId})` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {diagnostics.clusterStates.length > 0 ? (
          <div>
            <strong>Swarm cluster corroboration (advisory only)</strong>
            <ul className="list">
              {diagnostics.clusterStates.map(({ watcher, state, cluster }) => (
                <li key={watcher}>
                  <code>{watcher}</code>: {clusterStateLabel[state]}
                  {cluster ? ` (${cluster})` : ''}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {rejectedEntries.length > 0 ? (
          <div>
            <strong>Rejected Portainer stack records</strong>
            <ul className="list">
              {rejectedEntries.map(([reason, count]) => (
                <li key={reason}>
                  {rejectionLabel[reason]}: {count}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </details>
  );
}
