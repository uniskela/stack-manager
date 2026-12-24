import { AppShell } from '@/ui/shell/app-shell';
import { requireWorkspace } from '@/app/_lib/session';

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspace, session, container } = await requireWorkspace(params);
  const all = await container.workspaces.list();
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <AppShell
        workspace={{ id: workspace.id, name: workspace.name }}
        workspaces={all.map(({ id, name }) => ({ id, name }))}
        username={session.user.username}
      >
        <main id="main" className="main">
          {children}
        </main>
      </AppShell>
    </>
  );
}
