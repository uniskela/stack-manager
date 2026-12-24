import { createHash } from 'node:crypto';
import type { WudReconciliationRules, WudRuleChange, WudRuleDraft } from '@/shared/wud-reconciliation';
import { ValidationError } from '@/server/domain/errors';
import type { WudReconciliationInput } from './wud-ports';

export function wudRulePreviewFingerprint(key: string, rules: WudReconciliationRules) {
  return createHash('sha256')
    .update(JSON.stringify([key, rules]))
    .digest('hex');
}

function applyChange(rules: WudReconciliationRules, change: WudRuleChange): WudReconciliationRules {
  const edit = <T>(items: T[], value: T | null, limit: number): T[] => {
    const index = change.index;
    if (index === null) {
      if (value === null || items.length >= limit) throw new ValidationError('Cannot add this rule.');
      return [...items, value];
    }
    if (index >= items.length) throw new ValidationError('This rule no longer exists.');
    return value === null
      ? items.filter((_, i) => i !== index)
      : items.map((item, i) => (i === index ? value : item));
  };
  return change.kind === 'checkout'
    ? { ...rules, checkouts: edit(rules.checkouts, change.value, 100) }
    : { ...rules, clusters: edit(rules.clusters, change.value, 50) };
}

export function wudDraftRules(input: WudReconciliationInput, draft: WudRuleDraft): WudReconciliationRules {
  const rules = 'rules' in draft ? draft.rules : applyChange(input.rules, draft.change);
  const hasScope = (rule: { repositoryId: string; branch: string; composePath?: string }) =>
    input.stacks.some(
      (stack) =>
        stack.repositoryId === rule.repositoryId &&
        stack.branch === rule.branch &&
        (rule.composePath === undefined || stack.composePath === rule.composePath),
    );
  // An old tracked scope may have been removed. Leave that rule in place when editing an unrelated one.
  const prior = new Set(
    [...input.rules.destinations, ...input.rules.checkouts].map((rule) => JSON.stringify(rule)),
  );
  if (
    ![...rules.destinations, ...rules.checkouts].every(
      (rule) => prior.has(JSON.stringify(rule)) || hasScope(rule),
    )
  )
    throw new ValidationError('Select a repository, branch and Compose path tracked in this workspace.');
  const watchers = rules.clusters.flatMap((cluster) => cluster.watchers);
  if (
    new Set(watchers).size !== watchers.length ||
    new Set(rules.clusters.map((cluster) => cluster.name)).size !== rules.clusters.length
  )
    throw new ValidationError('Use a different cluster name and list each watcher in only one cluster.');
  return rules;
}
