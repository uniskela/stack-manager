'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { WudIdentitySetup } from '@/shared/wud-reconciliation';
import type { WudPilotPreview, WudPilotStatus, WudPilotVerification, WudPilotView } from '@/shared/wud-pilot';
import { api, ApiError } from '@/ui/api';
import { FormError } from '@/ui/form';
import { Button } from '@/ui/primitives/button';

const statusText: Record<WudPilotStatus, string> = {
  pending: 'Approved batch queued.',
  applied: 'Batch applied. Confirm each new match before using it for image updates.',
  stopped: 'Pilot stopped. Reports continue.',
  expired: 'Pilot approval expired. Review a fresh batch to try again.',
  changed: 'Reconciliation inputs changed. Review a fresh batch to try again.',
  rolled_back: 'Pilot batch rolled back.',
};

/** Rendered only after the panel opens, so the viewer's time zone never mismatches server markup. */
function ExpiryTime({ iso }: Readonly<{ iso: string }>) {
  return (
    <time dateTime={iso}>
      {new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}
    </time>
  );
}

type ReceiptCheck = { verification: WudPilotVerification } | { problem: string };

const receiptFormat =
  'Use exactly this format: {"reference":"<UUID>","pairIds":["<match ID>"]}, with no repeated IDs.';

function checkReceipt(raw: string, preview: WudPilotPreview): ReceiptCheck {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).length !== 2)
      return { problem: receiptFormat };
    const { reference, pairIds } = parsed as Partial<WudPilotVerification>;
    if (typeof reference !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(reference))
      return { problem: receiptFormat };
    if (!Array.isArray(pairIds) || !pairIds.length || new Set(pairIds).size !== pairIds.length)
      return { problem: receiptFormat };
    const choices = new Set(preview.choices.map(({ pairId }) => pairId));
    return pairIds.every((id) => choices.has(id))
      ? { verification: { reference, pairIds } }
      : {
          problem:
            'Some match IDs aren’t in this preview. WUD or Git may have changed. Ask the reviewer for a receipt for this preview.',
        };
  } catch {
    return { problem: receiptFormat };
  }
}

export function WudPilotPanel({
  workspaceId,
  endpoint,
  connected,
  workerEnabled,
  initialBatch,
  onChange,
}: Readonly<{
  workspaceId: string;
  endpoint: string;
  connected: boolean;
  workerEnabled: boolean;
  /** Read on the server, so the panel never has to guess whether a batch is active. */
  initialBatch: WudPilotView | null;
  onChange?: () => void;
}>) {
  const scopeId = useId();
  const receiptId = useId();
  const manifestId = useId();
  const [open, setOpen] = useState(false);
  const [batch, setBatch] = useState<WudPilotView | null>(initialBatch);
  const [setup, setSetup] = useState<WudIdentitySetup | null>(null);
  const [scope, setScope] = useState('');
  const [preview, setPreview] = useState<WudPilotPreview | null>(null);
  const [receipt, setReceipt] = useState('');
  const [verified, setVerified] = useState(false);
  const [rollbackReview, setRollbackReview] = useState<{
    id: string;
    choices: WudPilotView['choices'];
    expectedRevisions: string[];
  } | null>(null);
  const status = useRef<HTMLOutputElement>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const checkout = useRef<HTMLSelectElement>(null);
  const previewStatus = useRef<HTMLOutputElement>(null);
  const rollbackWarning = useRef<HTMLParagraphElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const reviewRollbackButton = useRef<HTMLButtonElement>(null);
  const returnToReview = useRef(false);
  const [activity, setActivity] = useState('');
  const [error, setError] = useState('');
  const [statusUnknown, setStatusUnknown] = useState(false);
  const busy = !!activity;
  const receiptCheck = preview && receipt.trim() ? checkReceipt(receipt, preview) : null;
  const verification = receiptCheck && 'verification' in receiptCheck ? receiptCheck.verification : null;
  const reviewedCount = verification?.pairIds.length ?? 0;
  const awaitingConfirmation = batch?.choices.filter(({ confirmRevision }) => confirmRevision) ?? [];
  const canPrepare =
    connected &&
    workerEnabled &&
    !statusUnknown &&
    batch?.status !== 'pending' &&
    !awaitingConfirmation.length;
  const summaryStatus =
    batch?.status === 'pending'
      ? ' · queued'
      : awaitingConfirmation.length
        ? ` · ${awaitingConfirmation.length} to confirm`
        : '';

  useEffect(() => {
    if (details.current?.open) setOpen(true);
  }, []);

  useEffect(() => {
    const pending = batch?.status === 'pending';
    if ((!open && !pending) || busy) return;
    let stale = false;
    let timer: number | undefined;
    async function refresh() {
      let delay = pending ? 1_500 : 0;
      try {
        const next = await api<{ batch: WudPilotView | null }>(endpoint + '/pilot');
        if (stale) return;
        setStatusUnknown(false);
        // Stop is about to disappear; keep keyboard users in the panel.
        if (next.batch?.status !== 'pending' && document.activeElement === stopButton.current)
          status.current?.focus();
        setBatch(next.batch);
        if (pending && next.batch?.status === 'applied') onChange?.();
      } catch {
        if (stale) return;
        setStatusUnknown(true);
        delay = 5_000;
      }
      if (delay) timer = window.setTimeout(() => void refresh(), delay);
    }
    void refresh();
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [endpoint, open, busy, batch?.status, onChange]);

  useEffect(() => {
    if (setup) checkout.current?.focus();
  }, [setup]);

  useEffect(() => {
    if (preview) previewStatus.current?.focus();
  }, [preview]);

  useEffect(() => {
    if (rollbackReview) rollbackWarning.current?.focus();
    else if (returnToReview.current) {
      returnToReview.current = false;
      (reviewRollbackButton.current ?? status.current)?.focus();
    }
  }, [rollbackReview]);

  function clearPreview() {
    setPreview(null);
    setReceipt('');
    setVerified(false);
  }

  async function run(label: string, action: () => Promise<void>) {
    setActivity(label);
    setError('');
    try {
      await action();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        clearPreview();
        setSetup(null);
        setRollbackReview(null);
      }
      // The control that started this was disabled while it ran, which drops focus.
      status.current?.focus();
      setError(cause instanceof ApiError ? cause.message : 'Could not complete the pilot action.');
    } finally {
      setActivity('');
    }
  }

  function previewScope(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (scope === '' || !setup || !setup.rulesRevision) return;
    const { revision, rulesRevision } = setup;
    clearPreview();
    void run('preview', async () => {
      setPreview(
        await api<WudPilotPreview>(endpoint + '/pilot', {
          method: 'POST',
          body: {
            action: 'preview',
            checkout: Number(scope),
            expectedRevision: revision,
            expectedRulesRevision: rulesRevision,
          },
        }),
      );
    });
  }

  function approve() {
    if (!preview || !verified || !verification) return;
    void run('approve', async () => {
      await api(endpoint + '/pilot', {
        method: 'POST',
        body: { action: 'approve', id: preview.id, verification, verified: true },
      });
      clearPreview();
      setSetup(null);
      status.current?.focus();
      setBatch((await api<{ batch: WudPilotView | null }>(endpoint + '/pilot')).batch);
      onChange?.();
    });
  }

  function manage(action: 'stop' | 'rollback') {
    if (!batch || (action === 'rollback' && !rollbackReview)) return;
    const body =
      action === 'rollback' && rollbackReview
        ? { action, id: rollbackReview.id, expectedRevisions: rollbackReview.expectedRevisions }
        : { action, id: batch.id };
    void run(action, async () => {
      const next = await api<WudPilotView>(endpoint + '/pilot', { method: 'POST', body });
      setBatch(next);
      setRollbackReview(null);
      if (action === 'stop' && next.status === 'applied')
        setError('The batch was already applied. Use Review rollback to undo it.');
      status.current?.focus();
      onChange?.();
    });
  }

  return (
    <details
      ref={details}
      className="wud-reconciliation-details wud-pilot"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>Compose mapping pilot{summaryStatus}</summary>
      <div className="stack">
        <output ref={status} tabIndex={-1}>
          {batch?.status === 'applied' && !awaitingConfirmation.length
            ? 'No pilot matches awaiting confirmation.'
            : batch?.status === 'applied' && !connected
              ? 'WUD is disconnected, so these matches can’t be confirmed. Reconnecting creates a new connection identity. Roll them back, then start a fresh batch after reconnecting.'
              : batch
                ? statusText[batch.status]
                : 'Report-only reconciliation.'}
          {batch?.status === 'rolled_back' &&
            ` ${batch.removed} removed · ${batch.preserved} preserved or already absent.`}
        </output>
        {statusUnknown && (
          <p role="status">Could not check the pilot status. Showing the last known state and retrying…</p>
        )}
        <FormError message={error} />
        {open && batch?.status === 'pending' && (
          <>
            <ul className="list" aria-label="Pilot matches queued">
              {batch.choices.map(({ stackId, stackName, watcher, project }) => (
                <li key={stackId}>
                  {stackName} · {watcher} · {project}
                </li>
              ))}
            </ul>
            <p className="muted">
              This approval expires at <ExpiryTime iso={batch.expiresAt} />.
            </p>
            <div className="actions">
              <Button ref={stopButton} disabled={busy} onClick={() => manage('stop')}>
                Stop pilot
              </Button>
            </div>
          </>
        )}
        {batch?.status === 'applied' && (awaitingConfirmation.length > 0 || rollbackReview) && (
          <>
            <ul className="list" aria-label="Pilot matches awaiting confirmation">
              {(rollbackReview?.choices ?? awaitingConfirmation).map(
                ({ stackId, stackName, watcher, project }) => (
                  <li key={stackId}>
                    <Link href={`/w/${workspaceId}/stacks/${stackId}/image-updates/setup#wud-mapping`}>
                      {stackName}
                    </Link>
                    {' · '}
                    {watcher} · {project}
                  </li>
                ),
              )}
            </ul>
            {rollbackReview ? (
              <>
                <p ref={rollbackWarning} tabIndex={-1}>
                  Remove the unchanged pilot matches listed above. Confirmed, edited and unlinked matches are
                  preserved.
                </p>
                <div className="actions">
                  <Button variant="danger" disabled={busy} onClick={() => manage('rollback')}>
                    Confirm rollback
                  </Button>
                  <Button
                    disabled={busy}
                    onClick={() => {
                      returnToReview.current = true;
                      setRollbackReview(null);
                    }}
                  >
                    Cancel rollback
                  </Button>
                </div>
              </>
            ) : (
              <div className="actions">
                <Button
                  ref={reviewRollbackButton}
                  disabled={busy}
                  onClick={() => {
                    setRollbackReview({
                      id: batch.id,
                      choices: awaitingConfirmation,
                      expectedRevisions: awaitingConfirmation.flatMap(({ confirmRevision }) =>
                        confirmRevision ? [confirmRevision] : [],
                      ),
                    });
                  }}
                >
                  Review rollback
                </Button>
              </div>
            )}
          </>
        )}
        {canPrepare &&
          (setup ? (
            <form className="stack" onSubmit={previewScope}>
              <div className="field">
                <label htmlFor={scopeId}>Verified shared checkout</label>
                <select
                  ref={checkout}
                  id={scopeId}
                  required
                  value={scope}
                  disabled={busy}
                  onChange={(event) => {
                    setScope(event.target.value);
                    clearPreview();
                  }}
                >
                  <option value="" disabled>
                    Choose a checkout
                  </option>
                  {setup.checkouts.map(({ watcher, repositoryId, branch }, index) => (
                    <option key={setup.rulesRevision + ':' + index} value={index}>
                      Checkout {index + 1} · {watcher} ·{' '}
                      {setup.gitScopes.find((item) => item.repositoryId === repositoryId)?.name ??
                        repositoryId}{' '}
                      · {branch}
                    </option>
                  ))}
                </select>
              </div>
              <div className="actions">
                <Button type="submit" loading={activity === 'preview'} disabled={busy}>
                  Preview pilot batch
                </Button>
              </div>
            </form>
          ) : (
            <div className="actions">
              <Button
                loading={activity === 'load'}
                disabled={busy}
                onClick={() =>
                  void run('load', async () => {
                    const identity = await api<WudIdentitySetup>(endpoint + '/identity');
                    if (!identity.checkouts.length) {
                      status.current?.focus();
                      setError('Add a verified shared checkout in deployment identity setup first.');
                      return;
                    }
                    setSetup(identity);
                    setScope(identity.checkouts.length === 1 ? '0' : '');
                  })
                }
              >
                Prepare pilot batch
              </Button>
            </div>
          ))}
        {preview && (
          <div className="stack">
            <output ref={previewStatus} tabIndex={-1}>
              {preview.choices.length
                ? `${preview.choices.length} new Compose matches available for verification.`
                : 'No eligible new Compose matches for this checkout. Review the workspace report for held cases.'}
              {preview.omitted > 0 &&
                ` ${preview.omitted} additional matches are outside this bounded batch.`}
            </output>
            {!!preview.choices.length && (
              <>
                <ul className="list" aria-label="Previewed Compose matches">
                  {preview.choices.map(
                    ({
                      pairId,
                      stackName,
                      watcher,
                      project,
                      repositoryName,
                      branch,
                      composePath,
                      commit,
                    }) => (
                      <li key={pairId}>
                        <strong>{stackName}</strong> · {watcher} · {project}
                        <br />
                        {repositoryName} · {branch} · {composePath} · commit <code>{commit}</code>
                        {verification?.pairIds.includes(pairId) && <p>Included in reviewed receipt</p>}
                      </li>
                    ),
                  )}
                </ul>
                <details>
                  <summary>Copy candidates for independent review</summary>
                  <div className="field">
                    <label htmlFor={manifestId}>Candidates and match IDs</label>
                    <textarea id={manifestId} readOnly value={JSON.stringify(preview, null, 2)} />
                  </div>
                </details>
                <div className="field">
                  <label htmlFor={receiptId}>Reviewed verification receipt</label>
                  <textarea
                    id={receiptId}
                    aria-describedby={`${receiptId}-hint ${receiptId}-check`}
                    value={receipt}
                    disabled={busy}
                    maxLength={3000}
                    spellCheck={false}
                    autoComplete="off"
                    onChange={(event) => {
                      setReceipt(event.target.value);
                      setVerified(false);
                    }}
                  />
                  <p className="hint" id={receiptId + '-hint'}>
                    The reviewer returns <code>{'{"reference":"<UUID>","pairIds":["<match ID>"]}'}</code> with
                    a UUID for their own evidence record and only the match IDs they verified. Stack Manager
                    checks that the IDs belong to this preview. It can’t check who reviewed them or their
                    evidence.
                  </p>
                  <output id={receiptId + '-check'}>
                    {verification
                      ? `Receipt covers ${reviewedCount} of ${preview.choices.length} previewed matches.`
                      : receiptCheck && 'problem' in receiptCheck && receiptCheck.problem}
                  </output>
                </div>
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={verified}
                    disabled={busy || !verification}
                    onChange={(event) => setVerified(event.target.checked)}
                  />
                  <span>The receipt covers exactly the deployments independently verified against Git.</span>
                </label>
                <p>
                  Nothing is saved until you approve. Approval links only the matches in the receipt to WUD.
                  It doesn’t change Git or deployments, and each match still needs your confirmation before it
                  can suggest updates.
                </p>
                <p className="muted">
                  Approval applies to this batch once and expires at <ExpiryTime iso={preview.expiresAt} />. A
                  WUD refresh or Git change ends this preview sooner.
                </p>
                <div className="actions">
                  <Button
                    variant="primary"
                    loading={activity === 'approve'}
                    disabled={busy || !verified || !verification}
                    onClick={approve}
                  >
                    Approve {reviewedCount || ''} {reviewedCount === 1 ? 'pilot match' : 'pilot matches'}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </details>
  );
}
