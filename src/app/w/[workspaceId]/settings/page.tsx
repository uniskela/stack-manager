import { requireWorkspace } from '@/app/_lib/session';
import { Section } from '@/ui/primitives/section';
import { RenameWorkspaceForm } from '@/ui/workspace-form';

export default async function SettingsGeneralPage({ params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspace } = await requireWorkspace(params);

  return (
    <Section id="ws-general" title="Workspace">
      <RenameWorkspaceForm workspaceId={workspace.id} initialName={workspace.name} />
    </Section>
  );
}
