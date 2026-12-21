'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import type { WudMatchReason, WudReconciliationView } from '@/shared/wud-reconciliation';
import { api, ApiError } from '@/ui/api';
import { FormError } from '@/ui/form';
import { Button } from '@/ui/primitives/button';

const reasonText: Record<WudMatchReason, string> = {
  destination: 'Configured deployment destination and source images agree.',
  checkout: 'Configured checkout and source images agree.',
  service_images: 'Matching services and images need host or checkout evidence.',
  claimed: 'Another stack already has this match.',
  conflicting_evidence: 'Deployment evidence disagrees. Check the watcher, labels and matching rules.',
  multiple_targets: 'More than one deployment is plausible. Check the destination or checkout.',
  multiple_stacks: 'This deployment matches more than one Git stack. Check the tracked sources.',
  connection_changed: 'WUD was replaced or disconnected. Review and save the mapping for this connection.',
  source_changed: 'The tracked repository, branch or Compose path changed. Review the saved mapping.',
  target_missing: 'The saved deployment was absent from this scan. Check the watcher and WUD visibility.',
  source_unavailable: 'Check that Git sync can read a valid committed Compose file.',
  no_match: 'No observed deployment shares a named service and image repository.',
  suppressed: 'You previously removed this match.',
};

const stackStatus = {
  confirmed: 'Confirmed',
  hold: 'Check saved match',
  predicted: 'Likely match',
  review: 'Review needed',
  unmatched: 'No match',
  suppressed: 'Unlinked',
};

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
  workerEnabled,
}: Readonly<{
  workspaceId: string;
  initial: WudReconciliationView;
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
            {report.stacks.length ? (
              <ul className="list">
                {report.stacks.map((stack) => (
                  <li key={stack.stackId} className="stack">
                    <strong>
                      <Link href={`/w/${workspaceId}/stacks/${stack.stackId}/image-updates/setup`}>
                        {stack.stackName}
                      </Link>
                    </strong>
                    <p>
                      {stackStatus[stack.status]}. {stack.reason ? reasonText[stack.reason] : null}
                    </p>
                    {stack.targets.length && stack.status !== 'confirmed' && stack.status !== 'suppressed' ? (
                      <ul>
                        {stack.targets.map((target) => (
                          <li
                            key={JSON.stringify([
                              target.kind,
                              target.cluster,
                              target.watcher,
                              target.project,
                            ])}
                          >
                            {target.kind === 'swarm' ? 'Swarm' : 'Compose'} · {target.project} ·{' '}
                            {target.cluster ?? target.watcher}
                            {' · '}
                            {target.matchedServices} matched services
                          </li>
                        ))}
                        {stack.targetCount > stack.targets.length ? (
                          <li>{stack.targetCount - stack.targets.length} more candidates</li>
                        ) : null}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p>Add a tracked stack to compare its Git source with WUD.</p>
            )}
          </div>
        </details>
      ) : null}
    </div>
  );
}
