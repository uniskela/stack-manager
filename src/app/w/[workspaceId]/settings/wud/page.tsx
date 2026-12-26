import { requireWorkspace } from '@/app/_lib/session';
import type { Metadata } from 'next';
import { WudConnectionForm, WudRefresh } from '@/ui/image-updates/forms';
import { PortainerIdentityForm } from '@/ui/image-updates/portainer-identity';
import { Section } from '@/ui/primitives/section';

export const metadata: Metadata = { title: 'WUD settings' };

export default async function WudSettingsPage({
  params,
}: Readonly<{ params: Promise<{ workspaceId: string }> }>) {
  const { workspaceId, container } = await requireWorkspace(params);
  const { imageUpdates, config } = container;
  const [{ connection, refreshing }, portainer] = await Promise.all([
    imageUpdates.settings(workspaceId),
    imageUpdates.portainerStatus(workspaceId),
  ]);
  return (
    <div className="narrow stack">
      <Section
        id="wud-connection"
        title="WUD connection"
        description="Read image update findings from What’s Up Docker."
      >
        <WudConnectionForm workspaceId={workspaceId} connection={connection} />
      </Section>
      {connection ? (
        <Section id="wud-refresh" title="Refresh status">
          <WudRefresh
            workspaceId={workspaceId}
            connection={connection}
            refreshing={refreshing}
            workerEnabled={config.workerEnabled}
          />
        </Section>
      ) : null}
      <Section
        id="portainer-identity"
        title="Portainer workspace identity (report-only)"
        description="Corroborate Git stack provenance from Portainer for WUD reconciliation reports."
      >
        <PortainerIdentityForm
          workspaceId={workspaceId}
          initial={portainer}
          wudConnected={connection !== null}
        />
      </Section>
    </div>
  );
}
