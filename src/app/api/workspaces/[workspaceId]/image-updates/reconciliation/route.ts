import { z } from 'zod';
import { defineRoute, json } from '@/server/http/route';
import { WUD_IDENTIFIER } from '@/server/providers/wud/client';
import { isWudCheckoutPath } from '@/shared/wud-reconciliation';

type Params = { workspaceId: string };

const identity = z.string().regex(WUD_IDENTIFIER);
const repository = { repositoryId: z.uuid(), branch: z.string().min(1).max(255) };
const request = z.strictObject({
  expectedRevision: z.uuid(),
  rules: z.strictObject({
    destinations: z
      .array(
        z.strictObject({
          ...repository,
          composePath: z.string().min(1).max(512),
          watcher: identity,
          project: identity,
          kind: z.enum(['compose', 'swarm']),
        }),
      )
      .max(250),
    checkouts: z
      .array(
        z.strictObject({
          ...repository,
          watcher: identity,
          root: z.string().refine(isWudCheckoutPath),
        }),
      )
      .max(100),
    clusters: z
      .array(
        z.strictObject({
          name: identity,
          watchers: z.array(identity).min(1).max(100),
        }),
      )
      .max(50),
  }),
});

export const GET = defineRoute<Params>({ auth: 'user' }, ({ container, params }) =>
  container.imageUpdates.reconciliation(params.workspaceId),
);

export const POST = defineRoute<Params>({ auth: 'user' }, async ({ container, params }) => {
  const result = await container.imageUpdates.requestReconciliation(params.workspaceId);
  container.worker.nudge();
  return json(result, { status: 202 });
});

export const PUT = defineRoute<Params, z.infer<typeof request>>(
  { auth: 'user', body: request },
  ({ container, params, body, session }) =>
    container.imageUpdates.saveReconciliationRules(
      params.workspaceId,
      body.expectedRevision,
      body.rules,
      session.user.id,
    ),
);
