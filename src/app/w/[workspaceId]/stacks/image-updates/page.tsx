import { requireWorkspace } from '@/app/_lib/session';
import type { Container } from '@/server/container';
import type { Metadata } from 'next';
import Link from 'next/link';
import { Suspense } from 'react';
import type { ImageUpdateService } from '@/server/application/image-update-service';
import { WudRefresh } from '@/ui/image-updates/forms';
import { ImageUpdateTable } from '@/ui/image-updates/image-table';
import { WudMappingDiscovery } from '@/ui/image-updates/mapping-discovery';
import { WudObservationReport } from '@/ui/image-updates/observation-report';
import { WudPilotPanel } from '@/ui/image-updates/wud-pilot';
import { WudReconciliationReport } from '@/ui/image-updates/reconciliation-report';
import { ImageUpdatePlanner } from '@/ui/image-updates/planner';
import { ImageUpdatePullRequests } from '@/ui/image-updates/pull-requests';
import { ButtonLink } from '@/ui/primitives/button';
import { PageHeader } from '@/ui/primitives/page-header';
import { Section, SectionTitle } from '@/ui/primitives/section';

export const metadata: Metadata = { title: 'Image updates' };

export default async function WorkspaceImageUpdatesPage({
  params,
  searchParams,
}: Readonly<{
  searchParams: Promise<{ view?: string }>;
  params: Promise<{ workspaceId: string }>;
}>) {
  const { workspaceId, container } = await requireWorkspace(params);
  const { imageUpdates, config, wudPilot } = container;
  const [
    { connection, refreshing },
    { inventory, allStacks, needsSetup, counts, observationReport },
    reconciliation,
    pilot,
  ] = await Promise.all([
    imageUpdates.settings(workspaceId),
    imageUpdates.queue(workspaceId),
    imageUpdates.reconciliation(workspaceId),
    wudPilot.status(workspaceId),
  ]);
  const recoverablePilot =
    !connection &&
    (pilot?.status === 'pending' || pilot?.choices.some(({ confirmRevision }) => confirmRevision));
  const base = `/w/${workspaceId}`;
  const selected = (await searchParams).view;
  const view = selected === 'all' || selected === 'setup' ? selected : 'available';
  const queuePath = `${base}/stacks/image-updates`;
  const available = inventory
    .map((stack) => ({ ...stack, images: stack.images.filter((image) => image.status === 'available') }))
    .filter((stack) => stack.images.length);
  const tabs = [
    {
      value: 'available',
      label: 'Git tag suggestions',
      count: counts.suggestions,
    },
    { value: 'setup', label: 'Stacks needing attention', count: needsSetup.length },
    {
      value: 'all',
      label: 'Services in linked stacks',
      count: counts.linkedServices,
    },
  ];
  return (
    <div className="stack">
      <PageHeader
        title="Image updates"
        actions={
          <ButtonLink href={`${base}/settings/wud`}>{connection ? 'WUD settings' : 'Connect WUD'}</ButtonLink>
        }
      />
      {connection ? (
        <WudRefresh
          workspaceId={workspaceId}
          connection={connection}
          refreshing={refreshing}
          workerEnabled={config.workerEnabled}
        />
      ) : (
        <p className="muted">Connect What’s Up Docker to see suggested image tags for this workspace.</p>
      )}
      {connection ? (
        <Section id="wud-matches" title="WUD matches">
          <div className="stack">
            <WudReconciliationReport
              workspaceId={workspaceId}
              initial={reconciliation}
              initialPilot={pilot}
              workerEnabled={config.workerEnabled}
            />
            <WudMappingDiscovery workspaceId={workspaceId} labelledBy="wud-matches" />
          </div>
        </Section>
      ) : null}
      {recoverablePilot && (
        <Section id="wud-pilot" title="WUD mapping recovery">
          <WudPilotPanel
            workspaceId={workspaceId}
            endpoint={`/api/workspaces/${workspaceId}/image-updates/reconciliation`}
            initialBatch={pilot}
            connected={false}
            workerEnabled={config.workerEnabled}
          />
        </Section>
      )}
      {observationReport ? (
        <WudObservationReport
          workspaceId={workspaceId}
          report={observationReport}
          missingServices={counts.missingServices}
          open={selected === 'observations' || undefined}
        />
      ) : null}
      <nav className="actions" aria-label="Image update filters">
        {tabs.map((tab) => (
          <ButtonLink
            key={tab.value}
            href={tab.value === 'available' ? queuePath : `${queuePath}?view=${tab.value}`}
            aria-current={tab.value === view ? 'page' : undefined}
            variant={tab.value === view ? 'primary' : 'secondary'}
          >
            {tab.label} ({tab.count})
          </ButtonLink>
        ))}
      </nav>
      <Suspense fallback={null}>
        <OpenImageUpdatePullRequests workspaceId={workspaceId} review={container.wudImageUpdateReview} />
      </Suspense>
      {view === 'setup' ? (
        <WudSetupList
          workspaceId={workspaceId}
          stacks={needsSetup}
          hasStacks={allStacks.length > 0}
          connected={Boolean(connection)}
        />
      ) : (
        <>
          {view === 'available' && connection && !available.length ? (
            <p>No Git tag suggestions to review.</p>
          ) : null}
          {allStacks.length > 0 ? (
            <Section id="plan-image-updates" title="Plan image updates">
              <ImageUpdatePlanner workspaceId={workspaceId} stacks={allStacks} known={inventory} />
            </Section>
          ) : (
            <p className="muted">
              <Link href={`${base}/stacks`}>Add a stack</Link> to plan image updates.
            </p>
          )}
          {(view === 'all' ? inventory : available).map((stack) => (
            <section key={stack.stackId} className="stack" aria-labelledby={`images-${stack.stackId}`}>
              <SectionTitle
                id={`images-${stack.stackId}`}
                title={<Link href={`${base}/stacks/${stack.stackId}/image-updates`}>{stack.stackName}</Link>}
              />
              {stack.images.length ? (
                <ImageUpdateTable labelledBy={`images-${stack.stackId}`} images={stack.images} />
              ) : (
                <p className="muted">Open the stack to check its Compose source and mapping.</p>
              )}
            </section>
          ))}
        </>
      )}
    </div>
  );
}

function WudSetupList({
  workspaceId,
  stacks,
  hasStacks,
  connected,
}: Readonly<{
  workspaceId: string;
  stacks: Awaited<ReturnType<ImageUpdateService['queue']>>['needsSetup'];
  hasStacks: boolean;
  connected: boolean;
}>) {
  const sourceHints = {
    invalid: 'Check invalid Compose source',
    unavailable: 'Check unavailable Compose source',
  };
  const setupLabel = connected ? 'Match WUD project' : 'Set up WUD';
  const emptyMessage = hasStacks ? 'All stacks are linked to WUD.' : 'Add a stack to match it to WUD.';
  return (
    <Section id={connected ? 'wud-stack-attention' : 'wud-matches'} title="Match stacks to WUD">
      {stacks.length > 0 ? (
        <ul className="list">
          {stacks.map((stack) => {
            const href = `/w/${workspaceId}/stacks/${stack.id}`;
            let mapping = setupLabel;
            if (stack.bindingHeld) mapping = 'Review saved match';
            else if (stack.unmatched.length) mapping = `Missing from WUD: ${stack.unmatched.join(', ')}`;
            return (
              <li key={stack.id}>
                <Link className="list-row" href={stack.sourceIssue ? href : `${href}/image-updates/setup`}>
                  <strong className="grow">{stack.name}</strong>
                  <span>{stack.sourceIssue ? sourceHints[stack.sourceIssue] : mapping}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : (
        <p>{emptyMessage}</p>
      )}
    </Section>
  );
}

async function OpenImageUpdatePullRequests({
  workspaceId,
  review,
}: Readonly<{ workspaceId: string; review: Container['wudImageUpdateReview'] }>) {
  const queue = await review.list(workspaceId);
  if (!queue.pulls.length && !queue.unreadableRepositories) return null;
  return <ImageUpdatePullRequests workspaceId={workspaceId} queue={queue} />;
}
