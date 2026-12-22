import { z } from 'zod';
import { WUD_IDENTIFIER } from '@/server/providers/wud/client';
import { isWudCheckoutPath } from '@/shared/wud-reconciliation';

const identity = z.string().regex(WUD_IDENTIFIER);
const repository = { repositoryId: z.uuid(), branch: z.string().min(1).max(255) };
const checkout = z.strictObject({
  ...repository,
  watcher: identity,
  root: z.string().refine(isWudCheckoutPath),
});
const cluster = z.strictObject({
  name: identity,
  watchers: z.array(identity).min(1).max(100),
});
const rules = z.strictObject({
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
  checkouts: z.array(checkout).max(100),
  clusters: z.array(cluster).max(50),
});
const change = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('checkout'),
    index: z.number().int().min(0).max(99).nullable(),
    value: checkout.nullable(),
  }),
  z.strictObject({
    kind: z.literal('cluster'),
    index: z.number().int().min(0).max(49).nullable(),
    value: cluster.nullable(),
  }),
]);
const revisions = { expectedRevision: z.uuid(), expectedRulesRevision: z.uuid().nullable() };
export const wudRulePreviewRequest = z.union([
  z.strictObject({ ...revisions, rules }),
  z.strictObject({ ...revisions, change }),
]);
const previewId = z.string().regex(/^[a-f0-9]{64}$/);
export const wudRuleSaveRequest = z.union([
  z.strictObject({ ...revisions, rules, previewId }),
  z.strictObject({ ...revisions, change, previewId }),
]);
