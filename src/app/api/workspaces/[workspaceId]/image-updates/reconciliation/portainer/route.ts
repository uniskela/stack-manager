import { z } from 'zod';
import { defineRoute } from '@/server/http/route';

type Params = { workspaceId: string };
const revision = z.string().uuid();
const connection = z
  .object({
    baseUrl: z.string().trim().min(1).max(2048),
    token: z.string().min(1).max(4096),
    expectedRevision: revision.nullable(),
  })
  .strict();
const removal = z.object({ expectedRevision: revision }).strict();

export const GET = defineRoute<Params>({ auth: 'user' }, ({ container, params }) =>
  container.imageUpdates.portainerStatus(params.workspaceId),
);

export const PUT = defineRoute<Params, z.infer<typeof connection>>(
  { auth: 'user', body: connection },
  async ({ container, params, body, session, req }) => {
    const view = await container.imageUpdates.configurePortainer(
      params.workspaceId,
      body,
      session.user.id,
      req.signal,
    );
    container.worker.nudge();
    return view;
  },
);

export const DELETE = defineRoute<Params, z.infer<typeof removal>>(
  { auth: 'user', body: removal },
  async ({ container, params, body, session }) => {
    await container.imageUpdates.removePortainer(params.workspaceId, body.expectedRevision, session.user.id);
    container.worker.nudge();
    return { connected: false };
  },
);
