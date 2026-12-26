import type { WudMatchReason, WudStackDecision } from '@/shared/wud-reconciliation';

const reasonText: Record<WudMatchReason, string> = {
  destination: 'Configured deployment destination and source images agree.',
  checkout: 'Configured checkout and source images agree.',
  service_images: 'Verify a shared checkout or the deployment destination.',
  claimed: 'Another stack already has this match.',
  conflicting_evidence: 'Compare the watcher, deployment labels and saved identity rules.',
  multiple_targets: 'Compare the destinations and their Git sources.',
  multiple_stacks: 'Compare the tracked Git sources claiming this deployment.',
  connection_changed: 'Review this saved match for the new WUD connection.',
  source_changed: 'Review the saved match after this Git source change.',
  target_missing: 'Check the watcher and WUD visibility.',
  source_unavailable: 'Sync Git and check that the committed Compose file can be read.',
  no_match: 'Check WUD for a deployment with a matching service and image repository.',
  suppressed: 'You previously removed this match.',
  pilot_confirmation: 'Confirm this pilot match before using it for image updates.',
};

export const wudDecisionStatus = {
  confirmed: 'Confirmed',
  hold: 'Check saved match',
  predicted: 'Likely match',
  review: 'Review needed',
  unmatched: 'No match',
  suppressed: 'Unlinked',
};

function targetProvenance(target: WudStackDecision['targets'][number]) {
  if (target.authority === 'portainer_workspace') {
    return target.gitEvidence === 'deployed_scope_record'
      ? ' · Portainer workspace authority (deployed record, report-only)'
      : ' · Portainer workspace authority (configured record, report-only)';
  }
  if (target.evidence === 'checkout') return ' · Manual checkout rule';
  if (target.evidence === 'destination') return ' · Manual destination rule';
  return '';
}

export function WudDecision({ decision }: Readonly<{ decision: WudStackDecision }>) {
  const { reason, status, targets, targetCount } = decision;
  return (
    <>
      {reason && <p>{reasonText[reason]}</p>}
      {targets.length > 0 && status !== 'confirmed' && status !== 'suppressed' && (
        <ul>
          {targets.map((target) => (
            <li key={JSON.stringify([target.kind, target.cluster, target.watcher, target.project])}>
              {target.kind === 'swarm' ? 'Swarm (report only)' : 'Compose'} · {target.project} ·{' '}
              {target.cluster ?? target.watcher} · {target.matchedServices} matched services
              {targetProvenance(target)}
            </li>
          ))}
          {targetCount > targets.length && <li>{targetCount - targets.length} more candidates</li>}
        </ul>
      )}
    </>
  );
}
