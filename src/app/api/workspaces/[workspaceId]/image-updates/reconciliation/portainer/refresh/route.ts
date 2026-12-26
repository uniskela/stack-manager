import { defineRoute } from '@/server/http/route';

type Params = { workspaceId: string };

export const POST = defineRoute<Params>({ auth: 'user' }, async ({ container, params, session, req }) => {
  const view = await container.imageUpdates.refreshPortainerAuthority(
    params.workspaceId,
    session.user.id,
    req.signal,
  );
  container.worker.nudge();
  return view;
});
