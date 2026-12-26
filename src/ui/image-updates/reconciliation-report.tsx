'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import type { WudMatchReason, WudReconciliationView, WudStackDecision } from '@/shared/wud-reconciliation';
import type { WudPilotView } from '@/shared/wud-pilot';
import { api, ApiError } from '@/ui/api';
import { FormError } from '@/ui/form';
import { Button } from '@/ui/primitives/button';

import { PortainerIdentityPanel } from './portainer-identity';
import { WudPilotPanel } from './wud-pilot';
import { WudIdentityEditor } from './identity-setup';
import { WudDecision, wudDecisionStatus } from './reconciliation-decision';

const exceptionActions: Partial<Record<WudMatchReason, string>> = {
  service_images: 'Verify deployment identity',
  claimed: 'Resolve competing deployments',
  conflicting_evidence: 'Resolve competing deployments',
  multiple_targets: 'Resolve competing deployments',
  multiple_stacks: 'Resolve competing deployments',
  connection_changed: 'Review saved matches',
  source_changed: 'Review saved matches',
  pilot_confirmation: 'Confirm pilot matches',
  target_missing: 'Check WUD visibility',
  source_unavailable: 'Check Git sources',
  no_match: 'Check WUD visibility',
};

function exceptionAction(stack: WudStackDecision) {
  if (!['hold', 'review', 'unmatched'].includes(stack.status)) return 'Likely, saved and unlinked matches';
  return (stack.reason && exceptionActions[stack.reason]) || 'Review deployment evidence';
}

const statusText: Record<WudReconciliationView['status'], string> = {
  disconnected: 'Connect WUD to run a report.',
  waiting: 'Waiting for the first report.',
  pending: 'Checking WUD matches…',
  current: 'Report updated.',
  stale: 'The last report used older data.',
  failed: 'The report could not finish. Run it again to retry.',
};

export function WudReconciliationReport({
  workspaceId,
  initial,
  initialPilot,
  workerEnabled,
}: Readonly<{
  workspaceId: string;
  initial: WudReconciliationView;
  initialPilot: WudPilotView | null;
  workerEnabled: boolean;
}>) {
  const endpoint = `/api/workspaces/${workspaceId}/image-updates/reconciliation`;
  const [polled, setPolled] = useState<{
    initial: WudReconciliationView;
    view: WudReconciliationView;
  } | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [error, setError] = useState('');
  const view = polled?.initial === initial ? polled.view : initial;
  const refreshReport = useCallback(() => {
    void api<WudReconciliationView>(endpoint)
      .then((next) => setPolled({ initial, view: next }))
      .catch(() => setError('Could not check report status.'));
  }, [endpoint, initial]);

  useEffect(() => {
    if (!workerEnabled || view.status === 'disconnected' || requesting) return;
    let cancelled = false;
    let timer: number;
    const pending = view.status === 'pending';
    const delay = pending ? 2_000 : 15_000;
    async function poll() {
      if (document.visibilityState === 'visible') {
        try {
          const next = await api<WudReconciliationView>(endpoint);
          if (!cancelled) {
            setPolled({ initial, view: next });
            if (pending) setError('');
          }
        } catch {
          if (!cancelled && pending) setError('Could not check report status. Retrying…');
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void poll(), delay);
    }
    timer = window.setTimeout(() => void poll(), delay);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [endpoint, initial, requesting, view.status, workerEnabled]);

  async function run() {
    setRequesting(true);
    setError('');
    try {
      await api(endpoint, { method: 'POST' });
      setPolled({ initial, view: await api<WudReconciliationView>(endpoint) });
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : 'Could not request the report.');
    } finally {
      setRequesting(false);
    }
  }

  const report = view.report;
  const likely = report?.stacks.filter(({ status }) => status === 'predicted').length;
  const attention = report?.stacks.filter(
    ({ status }) => status === 'hold' || status === 'review' || status === 'unmatched',
  ).length;
  const groups = new Map<string, WudStackDecision[]>();
  for (const stack of report?.stacks ?? []) {
    const action = exceptionAction(stack);
    const group = groups.get(action) ?? [];
    group.push(stack);
    groups.set(action, group);
  }

  return (
    <div className="stack">
      <div className="actions">
        <Button
          onClick={() => void run()}
          loading={requesting}
          disabled={!workerEnabled || view.status === 'pending'}
        >
          Run reconciliation report
        </Button>
      </div>
      <p className="muted">
        Reports run automatically after WUD refreshes and Git sync. They keep your saved mappings and Git
        files intact.
      </p>
      <output>
        {!workerEnabled ? 'The background worker is disabled.' : statusText[view.status]}
        {view.readError === 'auth' ? ' Check the WUD read token.' : null}
        {view.readError === 'unavailable' ? ' Check the WUD connection.' : null}
      </output>
      <FormError message={error} />
      {view.status !== 'disconnected' && (
        <PortainerIdentityPanel
          workspaceId={workspaceId}
          initial={view.portainer}
          onRefreshed={refreshReport}
        />
      )}
      {view.status !== 'disconnected' && <WudIdentityEditor endpoint={endpoint} onSaved={refreshReport} />}
      <WudPilotPanel
        workspaceId={workspaceId}
        endpoint={endpoint}
        initialBatch={initialPilot}
        connected={view.status !== 'disconnected'}
        workerEnabled={workerEnabled}
        onChange={refreshReport}
      />
      {report ? (
        <details className="wud-reconciliation-details">
          <summary>
            {likely} likely matches · {attention} stacks to check
          </summary>
          <div className="stack">
            <p className="muted">
              {report.observations} WUD observations · {report.unresolvedObservations} without usable
              deployment identity
            </p>
            {groups.size ? (
              [...groups]
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([action, stacks]) => (
                  <details key={action}>
                    <summary>
                      {action} ({stacks.length})
                    </summary>
                    <ul className="list">
                      {stacks.map((stack) => (
                        <li key={stack.stackId} className="stack">
                          <strong>
                            <Link href={`/w/${workspaceId}/stacks/${stack.stackId}/image-updates/setup`}>
                              {stack.stackName}
                            </Link>
                          </strong>
                          <p>{wudDecisionStatus[stack.status]}</p>
                          <WudDecision decision={stack} />
                        </li>
                      ))}
                    </ul>
                  </details>
                ))
            ) : (
              <p>Add a tracked stack to compare its Git source with WUD.</p>
            )}
          </div>
        </details>
      ) : null}
    </div>
  );
}
