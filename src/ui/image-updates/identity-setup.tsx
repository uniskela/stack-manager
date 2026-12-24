'use client';

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type {
  WudIdentitySetup,
  WudRuleChange,
  WudRuleDraft,
  WudRulePreview,
} from '@/shared/wud-reconciliation';
import { api, ApiError } from '@/ui/api';
import { FormError } from '@/ui/form';
import { Button } from '@/ui/primitives/button';
import { WudDecision, wudDecisionStatus } from './reconciliation-decision';

type RuleSelection = Pick<WudRuleChange, 'kind' | 'index'>;

export function WudIdentityEditor({
  endpoint,
  onSaved,
}: Readonly<{ endpoint: string; onSaved: () => void }>) {
  const [setup, setSetup] = useState<WudIdentitySetup | null>(null);
  const [selection, setSelection] = useState<RuleSelection | null>(null);
  const [preview, setPreview] = useState<{ draft: WudRuleDraft; result: WudRulePreview } | null>(null);
  const [activity, setActivity] = useState<'load' | 'preview' | 'save' | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [needsReload, setNeedsReload] = useState(false);
  const savedStatus = useRef<HTMLOutputElement>(null);
  const setupHeading = useRef<HTMLHeadingElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement | null>(null);
  const restoreOnClose = useRef(false);
  useEffect(() => {
    if (setup) setupHeading.current?.focus();
    else if (restoreOnClose.current) {
      restoreOnClose.current = false;
      openButton.current?.focus();
    }
  }, [setup]);
  useEffect(() => {
    if (message) savedStatus.current?.focus();
  }, [message]);

  function handleError(cause: unknown, fallback: string) {
    if (cause instanceof ApiError && cause.code === 'wud_rules_changed') setNeedsReload(true);
    setError(cause instanceof ApiError ? cause.message : fallback);
  }

  async function open() {
    setActivity('load');
    setError('');
    setMessage('');
    try {
      setSetup(await api<WudIdentitySetup>(endpoint + '/identity'));
      setNeedsReload(false);
      setSelection(null);
      setPreview(null);
    } catch (cause) {
      handleError(cause, 'Could not load identity setup.');
    } finally {
      setActivity(null);
    }
  }

  function edit(next: RuleSelection | null, trigger?: HTMLButtonElement) {
    if (trigger) editButton.current = trigger;
    setSelection(next);
    setError('');
    setMessage('');
    setPreview(null);
  }

  async function check(change: WudRuleChange) {
    if (!setup) return;
    const draft = { expectedRevision: setup.revision, expectedRulesRevision: setup.rulesRevision, change };
    setActivity('preview');
    setError('');
    setMessage('');
    setPreview(null);
    try {
      const result = await api<WudRulePreview>(endpoint + '/identity', { method: 'POST', body: draft });
      setPreview({ draft, result });
    } catch (cause) {
      handleError(cause, 'Could not preview the rule.');
    } finally {
      setActivity(null);
    }
  }

  async function save() {
    if (!preview) return;
    setActivity('save');
    setError('');
    try {
      await api(endpoint, {
        method: 'PUT',
        body: { ...preview.draft, previewId: preview.result.previewId },
      });
      setSetup(null);
      edit(null);
      setMessage('Identity rule saved.');
      onSaved();
    } catch (cause) {
      setPreview(null);
      handleError(cause, 'Could not save the rule.');
    } finally {
      setActivity(null);
    }
  }

  const blocked = activity !== null || needsReload;
  const hasCheckout = Boolean(setup?.checkoutWatchers.length && setup.gitScopes.length);
  return (
    <div className="stack wud-reconciliation-details">
      {setup && (
        <div className="stack">
          <h3 ref={setupHeading} tabIndex={-1}>
            Deployment identity
          </h3>
          <p className="muted">
            Set up shared identity once for stacks on the same checkout or Swarm cluster. Rules inform
            reports.
          </p>
          <div className="actions">
            {hasCheckout && (
              <Button
                onClick={(event) => edit({ kind: 'checkout', index: null }, event.currentTarget)}
                disabled={blocked}
              >
                Add shared checkout
              </Button>
            )}
            {!!setup.swarmWatchers.length && (
              <Button
                onClick={(event) => edit({ kind: 'cluster', index: null }, event.currentTarget)}
                disabled={blocked}
              >
                Add Swarm cluster
              </Button>
            )}
          </div>
          {!hasCheckout && !setup.swarmWatchers.length && (
            <p className="muted">
              Add tracked Git stacks and run a report with Compose checkout or Swarm observations to set up
              shared identity.
            </p>
          )}
          {(setup.checkouts.length > 0 || setup.clusters.length > 0) && (
            <ul className="list" aria-label="Saved identity rules">
              {setup.checkouts.map(({ watcher, repositoryId, branch }, index) => {
                const repository = setup.gitScopes.find((scope) => scope.repositoryId === repositoryId);
                return (
                  <li className="stack" key={setup.rulesRevision + ':checkout:' + index}>
                    <span>
                      Checkout {index + 1} · {watcher} · {repository?.name ?? 'Former repository'} · {branch}
                    </span>
                    <Button
                      size="sm"
                      disabled={blocked}
                      onClick={(event) => edit({ kind: 'checkout', index }, event.currentTarget)}
                    >
                      Edit checkout {index + 1}
                    </Button>
                  </li>
                );
              })}
              {setup.clusters.map(({ name, watchers }, index) => (
                <li className="stack" key={name}>
                  <span>
                    {name} · {watchers.join(', ')}
                  </span>
                  <Button
                    size="sm"
                    disabled={blocked}
                    onClick={(event) => edit({ kind: 'cluster', index }, event.currentTarget)}
                  >
                    Edit {name}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {selection && (
            <RuleForm
              key={selection.kind + ':' + selection.index}
              selection={selection}
              setup={setup}
              disabled={blocked}
              onChange={() => setPreview(null)}
              onPreview={(change) => void check(change)}
              onCancel={() => {
                edit(null);
                editButton.current?.focus();
              }}
            />
          )}
          {preview && (
            <div className="stack">
              <output>
                {preview.result.decisions.length === 0
                  ? 'No current match decisions would change.'
                  : `${preview.result.decisions.length} match decisions would change.`}
              </output>
              {!!preview.result.decisions.length && (
                <ul className="list">
                  {preview.result.decisions.map(({ before, after }) => (
                    <li className="stack" key={after.stackId}>
                      <strong>{after.stackName}</strong>
                      <section aria-label="Current report decision">
                        <strong>Current · {wudDecisionStatus[before.status]}</strong>
                        <WudDecision decision={before} />
                      </section>
                      <section aria-label="With this rule change">
                        <strong>With this change · {wudDecisionStatus[after.status]}</strong>
                        <WudDecision decision={after} />
                      </section>
                    </li>
                  ))}
                </ul>
              )}
              <Button
                variant="primary"
                loading={activity === 'save'}
                disabled={blocked}
                onClick={() => void save()}
              >
                {'change' in preview.draft && preview.draft.change.value === null
                  ? 'Save rule removal'
                  : 'Save identity rule'}
              </Button>
            </div>
          )}
        </div>
      )}
      {needsReload && setup && <p className="muted">Reloading discards this draft.</p>}
      {(!setup || needsReload) && (
        <Button
          ref={openButton}
          loading={activity === 'load'}
          disabled={activity !== null}
          onClick={() => void open()}
        >
          {needsReload ? 'Reload identity setup' : 'Set up deployment identity'}
        </Button>
      )}
      {setup && (
        <Button
          disabled={activity !== null}
          onClick={() => {
            restoreOnClose.current = true;
            setSetup(null);
            edit(null);
          }}
        >
          Close identity setup
        </Button>
      )}
      <output ref={savedStatus} tabIndex={-1}>
        {activity === 'preview' ? 'Checking match decisions…' : message}
      </output>
      <FormError message={error} />
    </div>
  );
}

type RuleFormProps = Readonly<{
  selection: RuleSelection;
  setup: WudIdentitySetup;
  disabled: boolean;
  onChange: () => void;
  onPreview: (change: WudRuleChange) => void;
  onCancel: () => void;
}>;

function RuleForm(props: RuleFormProps) {
  return props.selection.kind === 'checkout' ? <CheckoutForm {...props} /> : <ClusterForm {...props} />;
}

function CheckoutForm(props: RuleFormProps) {
  const {
    selection: { index },
    setup,
    onPreview,
  } = props;
  const id = useId();
  const checkout = index === null ? undefined : setup.checkouts[index];
  const watchers = [...new Set([...(checkout ? [checkout.watcher] : []), ...setup.checkoutWatchers])];
  const scopeIndex = setup.gitScopes.findIndex(
    ({ repositoryId, branch }) => checkout?.repositoryId === repositoryId && checkout.branch === branch,
  );
  const soleScope = !checkout && setup.gitScopes.length === 1 ? '0' : '';
  const missingScope = !!checkout && scopeIndex < 0;
  const defaultScope = scopeIndex >= 0 ? String(scopeIndex) : soleScope;

  function submit(data: FormData) {
    const scopeValue = data.get('gitScope');
    const watcher = data.get('watcher');
    const root = data.get('root');
    if (
      typeof scopeValue !== 'string' ||
      scopeValue === '' ||
      typeof watcher !== 'string' ||
      typeof root !== 'string'
    )
      return;
    const scope = setup.gitScopes[Number(scopeValue)];
    if (!scope) return;
    onPreview({
      kind: 'checkout',
      index,
      value: { repositoryId: scope.repositoryId, branch: scope.branch, watcher, root: root.trim() },
    });
  }

  return (
    <IdentityRuleForm
      {...props}
      title="Shared Compose checkout"
      canPreview={setup.gitScopes.length > 0}
      onSubmit={submit}
    >
      <div className="field">
        <label htmlFor={id + '-watcher'}>WUD watcher</label>
        <select
          id={id + '-watcher'}
          name="watcher"
          defaultValue={checkout?.watcher ?? (watchers.length === 1 ? watchers[0] : '')}
          required
        >
          <option value="" disabled>
            Choose a watcher
          </option>
          {watchers.map((watcher) => (
            <option key={watcher}>{watcher}</option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor={id + '-git'}>Tracked repository and branch</label>
        <select
          id={id + '-git'}
          name="gitScope"
          defaultValue={defaultScope}
          aria-describedby={missingScope ? id + '-git-hint' : undefined}
          required
        >
          <option value="" disabled>
            Choose a repository and branch
          </option>
          {setup.gitScopes.map((scope, i) => (
            <option key={JSON.stringify([scope.repositoryId, scope.branch])} value={i}>
              {scope.name} · {scope.branch}
            </option>
          ))}
        </select>
        {missingScope && (
          <span className="hint" id={id + '-git-hint'}>
            The saved Git source is no longer tracked. Choose a replacement to edit this checkout.
          </span>
        )}
      </div>
      <div className="field">
        <label htmlFor={id + '-root'}>Verified checkout path</label>
        <input
          type="text"
          id={id + '-root'}
          name="root"
          aria-describedby={id + '-root-hint'}
          required
          maxLength={512}
          spellCheck={false}
          autoComplete="off"
        />
        <span className="hint" id={id + '-root-hint'}>
          {checkout ? 'Enter the full path to replace this saved checkout. ' : ''}
          Use the absolute folder your deployment record confirms contains this Git checkout.
        </span>
      </div>
    </IdentityRuleForm>
  );
}

function ClusterForm(props: RuleFormProps) {
  const {
    selection: { index },
    setup,
    onPreview,
  } = props;
  const id = useId();
  const cluster = index === null ? undefined : setup.clusters[index];
  const usedSwarmWatchers = new Set(setup.clusters.flatMap((rule, i) => (i === index ? [] : rule.watchers)));
  const swarmWatchers = [...new Set([...(cluster?.watchers ?? []), ...setup.swarmWatchers])].filter(
    (watcher) => !usedSwarmWatchers.has(watcher),
  );
  const [selectedWatchers, setSelectedWatchers] = useState(
    cluster?.watchers ?? (swarmWatchers.length === 1 ? swarmWatchers : []),
  );
  const [verifiedMembership, setVerifiedMembership] = useState(false);

  function submit(data: FormData) {
    const name = data.get('name');
    if (typeof name !== 'string' || !verifiedMembership || !selectedWatchers.length) return;
    onPreview({ kind: 'cluster', index, value: { name: name.trim(), watchers: selectedWatchers } });
  }

  return (
    <IdentityRuleForm
      {...props}
      title="Verified Swarm cluster"
      canPreview={selectedWatchers.length > 0}
      onSubmit={submit}
    >
      <div className="field">
        <label htmlFor={id + '-name'}>Cluster name</label>
        <input
          type="text"
          id={id + '-name'}
          name="name"
          aria-describedby={id + '-name-hint'}
          pattern="[A-Za-z0-9][A-Za-z0-9_.\-]{0,127}"
          defaultValue={cluster?.name}
          placeholder="e.g. swarm-west"
          required
          maxLength={128}
          spellCheck={false}
        />
        <span className="hint" id={id + '-name-hint'}>
          Use letters, numbers, dashes, underscores or dots.
        </span>
      </div>
      <fieldset className="stack">
        <legend>Watchers in this cluster</legend>
        {swarmWatchers.length ? (
          swarmWatchers.map((watcher) => (
            <label className="check-row" key={watcher}>
              <input
                type="checkbox"
                name="swarmWatcher"
                value={watcher}
                checked={selectedWatchers.includes(watcher)}
                onChange={({ target }) => {
                  const checked = target.checked;
                  setVerifiedMembership(false);
                  setSelectedWatchers((current) =>
                    checked ? [...current, watcher] : current.filter((item) => item !== watcher),
                  );
                }}
              />
              <span>{watcher}</span>
            </label>
          ))
        ) : (
          <p>All observed Swarm watchers already belong to a saved cluster.</p>
        )}
      </fieldset>
      <label className="check-row">
        <input
          type="checkbox"
          required
          checked={verifiedMembership}
          onChange={(event) => setVerifiedMembership(event.target.checked)}
        />
        <span>I verified these watchers are in the same Swarm cluster.</span>
      </label>
    </IdentityRuleForm>
  );
}

function IdentityRuleForm({
  selection: { kind, index },
  title,
  canPreview,
  disabled,
  onChange,
  onPreview,
  onSubmit,
  onCancel,
  children,
}: Omit<RuleFormProps, 'setup'> &
  Readonly<{
    title: string;
    canPreview: boolean;
    onSubmit: (data: FormData) => void;
    children: ReactNode;
  }>) {
  const formHeading = useRef<HTMLLegendElement>(null);
  useEffect(() => formHeading.current?.focus(), []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSubmit(new FormData(event.currentTarget));
  }

  return (
    <form className="stack" onSubmit={submit} onChange={onChange}>
      <fieldset className="stack" disabled={disabled}>
        <legend ref={formHeading} tabIndex={-1}>
          {title}
        </legend>
        {children}
        <div className="actions">
          <Button type="submit" disabled={!canPreview}>
            Preview changes
          </Button>
          {index !== null && (
            <Button onClick={() => onPreview({ kind, index, value: null })}>Preview removal</Button>
          )}
          <Button onClick={onCancel} variant="ghost">
            Cancel
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
