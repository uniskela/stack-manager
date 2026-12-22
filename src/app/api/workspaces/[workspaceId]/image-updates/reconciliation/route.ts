import { defineRoute, json } from '@/server/http/route';
import { wudRuleSaveRequest } from '@/server/http/wud-rule-request';
import type { z } from 'zod';

type Params = { workspaceId: string };

export const GET = defineRoute<Params>({ auth: 'user' }, ({ container, params }) =>
  container.imageUpdates.reconciliation(params.workspaceId),
);

export const POST = defineRoute<Params>({ auth: 'user' }, async ({ container, params }) => {
  const result = await container.imageUpdates.requestReconciliation(params.workspaceId);
  container.worker.nudge();
  return json(result, { status: 202 });
});

export const PUT = defineRoute<Params, z.infer<typeof wudRuleSaveRequest>>(
  { auth: 'user', body: wudRuleSaveRequest },
  async ({ container, params, body, session }) => {
    const { previewId, ...draft } = body;
    const result = await container.imageUpdates.saveReconciliationRules(
      params.workspaceId,
      draft,
      previewId,
      session.user.id,
    );
    container.worker.nudge();
    return result;
  },
);
