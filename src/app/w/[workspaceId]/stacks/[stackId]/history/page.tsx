import type { Metadata } from 'next';
import { HistoryView } from '@/ui/source/history-view';
import { orNotFound, requireWorkspace } from '@/app/_lib/session';

export const metadata: Metadata = { title: 'History' };

export default async function StackHistoryPage({
  params,
}: {
  params: Promise<{ workspaceId: string; stackId: string }>;
}) {
  const { workspaceId, stackId, container } = await requireWorkspace(params);
  const { stacks } = container;
  const stack = await orNotFound(stacks.get(workspaceId, stackId));
  return (
    <HistoryView apiBase={`/api/workspaces/${workspaceId}/stacks/${stackId}`} rootPath={stack.rootPath} />
  );
}
