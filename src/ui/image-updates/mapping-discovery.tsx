'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import {
  MAX_WUD_MAPPINGS_PER_SAVE,
  type WudMappingCandidate,
  type WudMappingDiscovery as Discovery,
  type WudMappingIssue,
  type WudMappingSaveResult,
  type WudMappingSelection,
} from '@/shared/image-updates';
import { api, ApiError } from '@/ui/api';
import { FormError } from '@/ui/form';
import { Alert } from '@/ui/primitives/alert';
import { Button } from '@/ui/primitives/button';
import { TableWrap } from '@/ui/primitives/table-wrap';

type DiscoveryResult = Discovery & {
  linked: { checked: number; attention: number } | null;
  connectionRevision: string;
};
type MappingActivity = 'find' | 'save' | null;

export function WudMappingDiscovery({
  workspaceId,
  stackId,
  labelledBy,
}: Readonly<{ workspaceId: string; stackId?: string; labelledBy: string }>) {
  const router = useRouter();
  const endpoint = `/api/workspaces/${workspaceId}/image-updates/mappings`;
  const [discovery, setDiscovery] = useState<DiscoveryResult | null>(null);
  const [busy, setBusy] = useState<MappingActivity>(null);
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState<{ code?: string; message: string } | null>(null);
  const found = discovery?.suggestions.filter((item) => !stackId || item.stackId === stackId) ?? [];

  async function find() {
    setBusy('find');
    setProblem(null);
    setMessage('');
    setDiscovery(null);
    try {
      const query = stackId ? `?stackId=${encodeURIComponent(stackId)}` : '';
      setDiscovery(await api<NonNullable<typeof discovery>>(endpoint + query));
    } catch (error) {
      setProblem(error instanceof ApiError ? error : { message: 'Could not find WUD matches.' });
    } finally {
      setBusy(null);
    }
  }

  async function save(mappings: WudMappingSelection[], confirmChoice?: true) {
    if (!discovery) return;
    setBusy('save');
    setProblem(null);
    setMessage('');
    try {
      const { results } = await api<WudMappingSaveResult>(endpoint, {
        method: 'POST',
        body: { mappings, confirmChoice, expectedRevision: discovery.connectionRevision },
      });
      const saved = results.filter((row) => row.status === 'saved').length;
      const processed = new Set(results.map((row) => row.stackId));
      setDiscovery(null);
      const remaining = found.filter((item) => !processed.has(item.stackId)).length;
      const skipped = results.length - saved;
      const summary = [`Saved ${saved} ${saved === 1 ? 'match' : 'matches'}.`];
      if (skipped) summary.push(`${skipped} could not be saved. Check matches again to retry.`);
      else if (remaining) summary.push('Check matches again to continue with the remaining stacks.');
      setMessage(summary.join(' '));
      if (saved) router.refresh();
    } catch (error) {
      setProblem(error instanceof ApiError ? error : { message: 'Could not save WUD matches.' });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack">
      <div className="actions">
        <Button onClick={() => void find()} loading={busy === 'find'} disabled={busy === 'save'}>
          {stackId ? 'Find WUD matches' : 'Find Compose matches to confirm'}
        </Button>
      </div>
      {discovery ? (
        <WudDiscoveryResults
          workspaceId={workspaceId}
          stackId={stackId}
          labelledBy={labelledBy}
          discovery={discovery}
          found={found}
          busy={busy}
          save={save}
        />
      ) : null}
      <output>{message}</output>
      {problem ? <WudMappingProblem workspaceId={workspaceId} problem={problem} /> : null}
    </div>
  );
}

function WudDiscoveryResults({
  workspaceId,
  stackId,
  labelledBy,
  discovery,
  found,
  busy,
  save,
}: Readonly<{
  workspaceId: string;
  stackId?: string;
  labelledBy: string;
  discovery: DiscoveryResult;
  found: Discovery['suggestions'];
  busy: MappingActivity;
  save: (mappings: WudMappingSelection[], confirmChoice?: true) => Promise<void>;
}>) {
  const displayed = found.slice(0, MAX_WUD_MAPPINGS_PER_SAVE);
  const choices = discovery.choices;
  const ambiguousStacks = stackId ? [] : discovery.ambiguousStacks;
  const noMatches = !displayed.length && !choices.length && !ambiguousStacks.length;
  return (
    <>
      <WudDiscoveryStatus
        workspaceId={workspaceId}
        stackId={stackId}
        discovery={discovery}
        noMatches={noMatches}
      />
      {discovery.withheld.length ? (
        <ul className="list">
          {discovery.withheld.map(({ watcher, project, issue }) => (
            <li key={watcher + ':' + project}>
              <strong>
                {watcher} · {project}
              </strong>
              <p className="muted">{mappingIssues[issue]}</p>
            </li>
          ))}
        </ul>
      ) : null}
      {stackId && choices.length > 0 ? (
        <WudMatchChoice
          choices={choices}
          disabled={busy !== null}
          saving={busy === 'save'}
          onSave={({ watcher, project }) => void save([{ stackId, watcher, project }], true)}
        />
      ) : null}
      {displayed.length > 0 ? (
        <>
          <TableWrap labelledBy={labelledBy}>
            <table className="simple">
              <thead>
                <tr>
                  <th scope="col">Stack in Git</th>
                  <th scope="col">Docker host in WUD</th>
                  <th scope="col">Deployed Compose project</th>
                  <th scope="col">Matching services</th>
                </tr>
              </thead>
              <tbody>
                {displayed.map(({ stackId, stackName, watcher, project, matchedServices }) => (
                  <tr key={stackId}>
                    <th scope="row">{stackName}</th>
                    <td>
                      <code>{watcher}</code>
                    </td>
                    <td>
                      <code>{project}</code>
                    </td>
                    <td>{matchedServices.join(', ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
          <div className="actions">
            <Button
              variant="primary"
              onClick={() =>
                void save(displayed.map(({ stackId, watcher, project }) => ({ stackId, watcher, project })))
              }
              loading={busy === 'save'}
              disabled={busy === 'find'}
            >
              {displayed.length === 1 ? 'Save this match' : `Save ${displayed.length} matches`}
            </Button>
          </div>
        </>
      ) : null}
      {ambiguousStacks.length > 0 ? (
        <div>
          <p>Open a stack to choose which WUD project it uses.</p>
          <ul>
            {ambiguousStacks.map(({ stackId, stackName }) => (
              <li key={stackId}>
                <Link href={`/w/${workspaceId}/stacks/${stackId}/image-updates#wud-mapping`}>
                  {stackName}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {!stackId && discovery.unmatchedStacks.length > 0 ? (
        <details>
          <summary>
            No match for {discovery.unmatchedCount} {discovery.unmatchedCount === 1 ? 'stack' : 'stacks'}
          </summary>
          <ul className="list">
            {discovery.unmatchedStacks.map(({ stackId: id, stackName, issue }) => (
              <li key={id}>
                <Link href={`/w/${workspaceId}/stacks/${id}/image-updates/setup`}>{stackName}</Link>
                <p className="muted">{mappingIssues[issue]}</p>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </>
  );
}

function WudDiscoveryStatus({
  workspaceId,
  stackId,
  discovery,
  noMatches,
}: Readonly<{ workspaceId: string; stackId?: string; discovery: DiscoveryResult; noMatches: boolean }>) {
  const { linked, choiceIssue } = discovery;
  let message = '';
  if (choiceIssue) message = mappingIssues[choiceIssue];
  else if (noMatches) message = stackId ? 'No matching project found.' : 'No new matches to save.';

  return (
    <>
      {linked ? (
        <p>
          <output>
            Checked {linked.checked} {linked.checked === 1 ? 'saved match' : 'saved matches'}.
          </output>
          {linked.attention > 0 ? (
            <>
              {' '}
              <Link href="?view=setup#wud-stack-attention">
                {linked.attention} {linked.attention === 1 ? 'linked stack needs' : 'linked stacks need'}{' '}
                attention
              </Link>
              .
            </>
          ) : null}
        </p>
      ) : null}
      {message ? (
        <p className="muted">
          <output>{message}</output>
        </p>
      ) : null}
      {stackId && choiceIssue ? (
        <Link href={`/w/${workspaceId}/stacks/image-updates?view=observations#wud-observations`}>
          View workspace WUD observations
        </Link>
      ) : null}
    </>
  );
}

const mappingIssues: Record<WudMappingIssue, string> = {
  source_unavailable:
    'The tracked Compose file could not be read. Check the repository and fetch its branch.',
  source_invalid: 'The tracked Compose file could not be parsed. Check the source file for errors.',
  already_linked:
    'The matching WUD project is already linked to another Git stack. Check both stacks in the workspace.',
  observation_identity_missing:
    'WUD reports an image used in this stack without usable Compose labels. Check the watcher or Swarm service in the observation report.',
  no_supported_services: 'The tracked Compose file has no supported image services to compare.',
  no_matching_service:
    'No WUD project reported a matching service and image repository. Check the WUD observation report.',
  deployed_image_differs:
    'A possible WUD project has a deployed image that differs from Git. Check the intended deployment.',
  observation_unusable:
    'A possible WUD project has an expired or failed image check. Check its registry scan in WUD.',
  competing_project:
    'Another host or project has a matching service with different or unavailable image data. Verify the intended host before saving.',
};

function WudMatchChoice({
  choices,
  disabled,
  saving,
  onSave,
}: Readonly<{
  choices: WudMappingCandidate[];
  disabled: boolean;
  saving: boolean;
  onSave: (candidate: WudMappingCandidate) => void;
}>) {
  const id = useId();
  const [key, setKey] = useState('');
  const choice = choices.find((candidate) => candidateKey(candidate) === key);
  return (
    <div className="stack">
      <div className="field">
        <label htmlFor={id}>Choose the Docker host and Compose project</label>
        <select id={id} value={key} onChange={(event) => setKey(event.target.value)} disabled={disabled}>
          <option value="">Select a project</option>
          {choices.map((candidate) => (
            <option key={candidateKey(candidate)} value={candidateKey(candidate)}>
              {candidate.watcher} · {candidate.project}
            </option>
          ))}
        </select>
        {choice ? <p className="hint">Matching services · {choice.matchedServices.join(', ')}</p> : null}
      </div>
      <div className="actions">
        <Button
          variant="primary"
          disabled={!choice || disabled}
          loading={saving}
          onClick={() => choice && onSave(choice)}
        >
          Save chosen match
        </Button>
      </div>
    </div>
  );
}

const candidateKey = ({ watcher, project }: WudMappingCandidate) => watcher + ':' + project;

const recovery: Record<string, { section: string; label: string; instructions?: string } | undefined> = {
  wud_not_connected: { section: 'wud-connection', label: 'Connect WUD in Settings' },
  wud_auth_failed: { section: 'wud-connection', label: 'Replace the WUD read token' },
  wud_snapshot_stale: {
    section: 'wud-refresh',
    label: 'Open WUD refresh settings',
    instructions: 'Choose Refresh from WUD, then find matches again.',
  },
  wud_unavailable: {
    section: 'wud-refresh',
    label: 'Check the WUD connection',
    instructions: 'Check that Stack Manager can reach the WUD HTTPS URL, then choose Refresh from WUD.',
  },
};

function WudMappingProblem({
  workspaceId,
  problem,
}: Readonly<{ workspaceId: string; problem: { code?: string; message: string } }>) {
  const action = problem.code ? recovery[problem.code] : undefined;
  if (!action) return <FormError message={problem.message} />;
  return (
    <Alert tone="error" role="alert">
      <p>{problem.message}</p>
      {action.instructions ? <p>{action.instructions}</p> : null}
      <Link href={`/w/${workspaceId}/settings/wud#${action.section}`}>{action.label}</Link>
    </Alert>
  );
}
