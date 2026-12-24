import type { Metadata } from 'next';
import { ChangesView } from '@/ui/source/changes-view';
import { requireWorkspace } from '@/app/_lib/session';

export const metadata: Metadata = { title: 'Changes' };

export default async function StackChangesPage({
  params,
}: {
  params: Promise<{ workspaceId: string; stackId: string }>;
}) {
  const { workspaceId, stackId, session, container } = await requireWorkspace(params);
  const { stacks, source, auth } = container;
  const stack = await stacks.get(workspaceId, stackId);
  const [changes, identity] = await Promise.all([
    source.changes(workspaceId, stack.repository.id, stack.rootPath),
    auth.getGitIdentity(session.user.id),
  ]);
  return (
    <ChangesView
      key={stack.repository.id}
      workspaceId={workspaceId}
      repositoryId={stack.repository.id}
      apiBase={`/api/workspaces/${workspaceId}/stacks/${stackId}`}
      rootPath={stack.rootPath}
      changes={changes}
      editorHref={`/w/${workspaceId}/stacks/${stackId}`}
      branch={stack.repository.defaultBranch}
      gitIdentity={identity}
      composePath={stack.composePath}
    />
  );
}
