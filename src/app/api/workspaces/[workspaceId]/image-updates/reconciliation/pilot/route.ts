import { z } from 'zod';
import { defineRoute, json } from '@/server/http/route';
import { WUD_PILOT_MAX_PAIRS } from '@/shared/wud-pilot';

type Params = { workspaceId: string };

const command = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('preview'),
    checkout: z.number().int().min(0).max(99),
    expectedRevision: z.uuid(),
    expectedRulesRevision: z.uuid(),
  }),
  z.strictObject({
    action: z.literal('approve'),
    id: z.uuid(),
    verification: z.strictObject({
      reference: z.uuid(),
      pairIds: z
        .array(z.string().regex(/^[a-f0-9]{64}$/))
        .min(1)
        .max(WUD_PILOT_MAX_PAIRS),
    }),
    verified: z.literal(true),
  }),
  z.strictObject({ action: z.literal('stop'), id: z.uuid() }),
  z.strictObject({
    action: z.literal('rollback'),
    id: z.uuid(),
    expectedRevisions: z.array(z.uuid()).max(WUD_PILOT_MAX_PAIRS),
  }),
]);

export const GET = defineRoute<Params>({ auth: 'user' }, async ({ container, params }) => ({
  batch: await container.wudPilot.status(params.workspaceId),
}));

export const POST = defineRoute<Params, z.infer<typeof command>>(
  { auth: 'user', body: command },
  async ({ container, params: { workspaceId }, session, body, req }) => {
    const actor = session.user.id;
    switch (body.action) {
      case 'preview':
        return container.wudPilot.preview(workspaceId, actor, body, req.signal);
      case 'approve': {
        const result = await container.wudPilot.approve(workspaceId, actor, body.id, body.verification);
        container.worker.nudge();
        return json(result, { status: 202 });
      }
      case 'stop':
        return container.wudPilot.stop(workspaceId, body.id, actor);
      case 'rollback': {
        const result = await container.wudPilot.rollback(workspaceId, body.id, body.expectedRevisions, actor);
        container.worker.nudge();
        return result;
      }
    }
  },
);
