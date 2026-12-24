import { defineRoute } from '@/server/http/route';
import { wudRulePreviewRequest } from '@/server/http/wud-rule-request';
import type { z } from 'zod';

type Params = { workspaceId: string };

export const GET = defineRoute<Params>({ auth: 'user' }, ({ container, params }) =>
  container.imageUpdates.reconciliationIdentity(params.workspaceId),
);

export const POST = defineRoute<Params, z.infer<typeof wudRulePreviewRequest>>(
  { auth: 'user', body: wudRulePreviewRequest },
  ({ container, params, body, req, session }) =>
    container.imageUpdates.previewReconciliationRules(params.workspaceId, body, session.user.id, req.signal),
);
