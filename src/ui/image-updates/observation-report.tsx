import Link from 'next/link';
import type { WudObservationOutcome, WudObservationReport as Report } from '@/shared/wud-snapshot';
import { TableWrap } from '@/ui/primitives/table-wrap';

const reasons: Record<WudObservationOutcome, string> = {
  available: 'Contributes to a Git tag suggestion. Replicas can share one suggestion.',
  current: 'WUD reports no usable newer tag for the linked service.',
  digest: 'The same tag points to a different digest. Review the rebuild in WUD.',
  excluded: 'The tracked service opts out of WUD image suggestions.',
  unsupported: 'The Git image needs manual review, for example a pinned digest, build or interpolated tag.',
  drift: 'The deployed image differs from Git. Check Git and the intended deployment before updating.',
  stale: 'The WUD snapshot or registry scan is out of date. Refresh the appropriate source.',
  error: 'The linked service has a failed image check or inconsistent result. Check its scan in WUD.',
  ambiguous: 'Running copies disagree about the update. Check the replicas in WUD.',
  invalid_row: 'WUD returned an unrecognised observation. Check the WUD version and API response.',
  invalid_watcher: 'WUD did not return a valid watcher name. Check the watcher in WUD.',
  missing_compose_identity:
    'WUD did not supply the Compose project or service label. This can occur for Swarm tasks or standalone containers.',
  invalid_compose_identity:
    'WUD supplied a project or service label that Stack Manager could not use. Check the labels in WUD.',
  unsupported_image:
    'Stack Manager could not identify the installed image. Check the registry and image reference in WUD.',
  invalid_update_result: 'WUD returned an incomplete or invalid update result. Check the image scan in WUD.',
  unlinked_project:
    'The WUD project has no saved Git stack match. Reconcile matches to check for a tracked stack.',
  service_outside_source:
    'The linked project reports a service absent from the tracked Compose file. Check the tracked path and deployed configuration.',
  source_unavailable: 'The linked Compose file could not be read. Check the repository and fetch its branch.',
  source_invalid: 'The linked Compose file could not be parsed. Check the source file for errors.',
  swarm_report_only: 'Swarm labels identify a deployment. Check the reconciliation report for Git matches.',
  identity_conflict:
    'Deployment labels disagree or are incomplete. Check the reconciliation report and WUD labels.',
  binding_held: 'The saved match needs review before these observations can suggest a Git tag.',
  not_newer: 'The candidate tag is equal to or older than the Git version. Stack Manager withheld it.',
};

export function WudObservationReport({
  workspaceId,
  report,
  missingServices,
  open,
}: Readonly<{
  workspaceId: string;
  report: Report;
  missingServices: number;
  open?: true;
}>) {
  const base = `/w/${workspaceId}/stacks/image-updates`;
  return (
    <details className="card" id="wud-observations" open={open}>
      <summary id="wud-observations-label">
        {report.complete
          ? `WUD reported updates for ${report.reportedUpdates} of ${report.total} observations`
          : 'WUD observation report'}
      </summary>
      {!report.complete ? (
        <p>
          Refresh from WUD to count all observations. This saved snapshot contains only rows accepted by the
          previous version.
        </p>
      ) : null}
      {report.digestReports > 0 ? (
        <p>
          {report.digestReports} of the reported updates{' '}
          {report.digestReports === 1 ? 'is a digest-only rebuild' : 'are digest-only rebuilds'}.
        </p>
      ) : null}
      {report.unknownUpdateState > 0 ? (
        <p>WUD did not supply a valid update flag for {report.unknownUpdateState} observations.</p>
      ) : null}
      {missingServices > 0 ? (
        <p>
          <Link href={`${base}?view=setup#wud-stack-attention`}>
            {missingServices} expected Git {missingServices === 1 ? 'service is' : 'services are'} missing
            from WUD
          </Link>
          .
        </p>
      ) : null}
      {report.outcomes.length ? (
        <TableWrap labelledBy="wud-observations-label">
          <table className="simple">
            <thead>
              <tr>
                <th scope="col">Outcome</th>
                <th scope="col">Observations</th>
                <th scope="col">WUD updates</th>
              </tr>
            </thead>
            <tbody>
              {report.outcomes.map(({ outcome, observations, updates, examples }) => (
                <tr key={outcome}>
                  <td>
                    {reasons[outcome]}
                    {examples.length && outcome !== 'current' && outcome !== 'available' ? (
                      <ul className="fine-print">
                        {examples.map((example) => (
                          <li key={example}>{example}</li>
                        ))}
                      </ul>
                    ) : null}
                  </td>
                  <td>{observations}</td>
                  <td>{updates}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      ) : (
        <p>There are no observations in this snapshot.</p>
      )}
      {report.additionalIssues.length ? (
        <div>
          <p>Other issues on observations already counted above</p>
          <ul>
            {report.additionalIssues.map(({ issue, observations }) => (
              <li key={issue}>
                {observations} {observations === 1 ? 'observation' : 'observations'}. {reasons[issue]}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </details>
  );
}
