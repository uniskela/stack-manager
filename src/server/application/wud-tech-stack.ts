import { fromMarkdown } from 'mdast-util-from-markdown';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { ValidationError } from '@/server/domain/errors';
import { imageReference, isImageTag } from '@/shared/image-updates';
import { normalizeRepoPath } from '@/shared/source/paths';

type Files = { markdown: string; json: string };
type Update = { path: string; service: string; before: string; after: string };
type Edit = { start: number; end: number; value: string };
type TrackedEdit = Edit & { service: string };
type Pin = { repository: string; tag: string };

function taggedImage(image: string): Pin | null {
  const ref = imageReference(image);
  return ref?.explicitTag && !ref.digest && ref.tag ? { repository: ref.repository, tag: ref.tag } : null;
}

function only<T>(matches: readonly T[]): T | undefined {
  return matches.length === 1 ? matches[0] : undefined;
}

/** Compose service labels as they appear in TechStack docs, including replica bases. */
function inventoryServiceNames(service: string, composeDir: string | undefined): string[] {
  const names = [service];
  const replica = /^(.*)-\d+$/.exec(service)?.[1];
  if (replica) names.push(replica);
  if (composeDir) names.push(...names.map((name) => `${composeDir} ${name}`));
  return names;
}

function inventoryNameMatches(
  label: string | undefined,
  service: string,
  composeDir: string | undefined,
): boolean {
  return label !== undefined && inventoryServiceNames(service, composeDir).includes(label);
}

function resolveTrackedEdits(edits: readonly TrackedEdit[]): { edits: Edit[]; conflicts: string[] } {
  const byRange = new Map<string, TrackedEdit[]>();
  for (const edit of edits) {
    const key = `${edit.start}:${edit.end}`;
    const group = byRange.get(key) ?? [];
    group.push(edit);
    byRange.set(key, group);
  }
  const resolved: Edit[] = [];
  const conflicts: string[] = [];
  for (const group of byRange.values()) {
    const values = new Set(group.map((edit) => edit.value));
    if (values.size > 1) {
      conflicts.push(...group.map((edit) => edit.service));
      continue;
    }
    const edit = group[0]!;
    resolved.push({ start: edit.start, end: edit.end, value: edit.value });
  }
  // Keep deterministic notes when several replicas collide on one inventory pin.
  const services = [...new Set(conflicts)].sort((left, right) => left.localeCompare(right));
  return { edits: resolved, conflicts: services };
}

function applyEdits(source: string, edits: Edit[], file: string): string {
  let end = source.length;
  let result = '';
  let previous: Edit | undefined;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    if (previous?.start === edit.start && previous.end === edit.end && previous.value === edit.value)
      continue;
    previous = edit;
    if (edit.end > end) throw new ValidationError(`${file} has overlapping image updates.`);
    result = edit.value + source.slice(edit.end, end) + result;
    end = edit.start;
  }
  return source.slice(0, end) + result;
}

function markdownEdit(
  source: string,
  body: ReturnType<typeof fromMarkdown>['children'],
  stack: string,
  service: string,
  composeDir: string | undefined,
  oldPin: Pin,
  newTag: string,
): Edit | string {
  const sectionIndices: number[] = [];
  for (const [index, node] of body.entries()) {
    if (node.type !== 'paragraph' || !node.position) continue;
    const title = source
      .slice(node.position.start.offset, node.position.end.offset)
      .split(/\r\n?|\n/)
      .at(-1)
      ?.trimEnd();
    if (title === stack || (title?.startsWith(`${stack} (`) && title.endsWith(')'))) {
      sectionIndices.push(index);
    }
  }

  if (sectionIndices.length !== 1) return 'Expected one matching stack section.';
  const list = body[sectionIndices[0]! + 1];
  if (list?.type !== 'list' || list.ordered) {
    return 'The stack section needs a service list.';
  }
  const entries: Array<{ start: number; text: string; named: boolean }> = [];
  for (const item of list.children) {
    const offset = item.position?.start.offset;
    if (offset === undefined) continue;
    const itemText = source.slice(offset, item.position?.end.offset);
    const row = /^[-*+][ \t]+([^: \t\r\n][^:\r\n]*):[ \t]*([^\r\n]*)/d.exec(itemText);
    const text = row?.[2];
    const start = row?.indices?.[2]?.[0];
    if (text === undefined || start === undefined) continue;
    const label = row?.[1]?.trimEnd();
    if (inventoryNameMatches(label, service, composeDir)) {
      entries.push({ text, start: offset + start, named: true });
    } else if (composeDir && label === composeDir) {
      // Older versions also list several service/version pairs in one bullet.
      for (const member of text.matchAll(/(?:^|,)[ \t]*([^,]+)/dg)) {
        const value = member[1];
        const memberStart = member.indices?.[1]?.[0];
        const memberService = value?.split(/[ \t]/, 1)[0];
        if (
          memberService &&
          inventoryNameMatches(memberService, service, undefined) &&
          memberStart !== undefined
        ) {
          entries.push({ text: value!, start: offset + start + memberStart, named: true });
        }
      }
    } else if (/-\d+$/.test(service)) {
      entries.push({ text, start: offset + start, named: false });
    }
  }

  const repositoryEdit = (text: string, start: number): Edit | null => {
    const ref = /^(?:`([^`]+)`|([^\s`,;)]+))(?=$|[ \t,;)])/.exec(text);
    const image = ref?.[1] ?? ref?.[2];
    const documented = image ? taggedImage(image) : null;
    if (!image || documented?.repository !== oldPin.repository) return null;
    const end = start + (ref?.[1] ? 1 : 0) + image.length;
    return { start: end - documented.tag.length, end, value: newTag };
  };
  const named = entries.filter((entry) => entry.named);
  if (named.length > 1) return 'Expected one matching service entry.';
  if (named.length === 1) {
    const { text, start } = named[0]!;
    const matched = repositoryEdit(text, start);
    if (matched) return matched;
    const ref = /^(?:`([^`]+)`|([^\s`,;)]+))(?=$|[ \t,;)])/.exec(text);
    const image = ref?.[1] ?? ref?.[2];
    // The JSON service entry independently identifies the image behind a shorthand version.
    if (
      image &&
      (ref?.[1] || text.trimEnd() === image) &&
      /^v?\d+(?:\.\d+)+[\w.-]*$/.test(image) &&
      isImageTag(image)
    ) {
      const offset = start + (ref?.[1] ? 1 : 0);
      return { start: offset, end: offset + image.length, value: newTag };
    }
    const abbreviated = /^(\S+)[ \t]+`([^`]+)`(?=$|[ \t,;)])/d.exec(text);
    const range = abbreviated?.indices?.[2];
    if (range && inventoryNameMatches(abbreviated?.[1], service, undefined) && isImageTag(abbreviated[2]!)) {
      return { start: start + range[0], end: start + range[1], value: newTag };
    }
  }

  // Replica/dependent Compose services may document a different inventory alias.
  if (/-\d+$/.test(service)) {
    const byImage = entries.flatMap(({ text, start }) => {
      const edit = repositoryEdit(text, start);
      return edit ? [edit] : [];
    });
    if (byImage.length === 1) return byImage[0]!;
    if (byImage.length > 1) return 'Expected one matching service entry.';
  }
  return named.length === 1
    ? 'Its version could not be updated automatically.'
    : 'Expected one matching service entry.';
}

function parseInventory(source: string) {
  try {
    // JSON.parse enforces strict JSON syntax. The YAML tree also checks key uniqueness and gives
    // source ranges, so image changes need not reformat the document.
    JSON.parse(source);
    const document = parseDocument(source, { schema: 'json', uniqueKeys: true, prettyErrors: false });
    const stacks = isMap(document.contents) ? document.contents.get('stacks', true) : null;
    if (document.errors.length === 0 && isSeq(stacks)) return stacks.items;
  } catch {
    // Keep parser excerpts out of the operator-facing error.
  }
  throw new ValidationError('docs/TechStack.json must be a JSON inventory with unique keys.');
}

/** Locates the inventory tag for one update, or explains why it needs manual review. */
function jsonEdit(
  source: string,
  stacks: ReturnType<typeof parseInventory>,
  stack: string,
  service: string,
  composeDir: string | undefined,
  oldPin: Pin,
  newTag: string,
): Edit | string {
  const stackNode = only(stacks.filter(isMap).filter((node) => node.get('stack') === stack));
  if (!stackNode) return 'Expected one matching stack entry.';
  const services = stackNode.get('services', true);
  if (!isSeq(services)) return 'The stack entry needs a service list.';
  const serviceNodes = services.items.filter(isMap);
  const named = serviceNodes.filter((node) => {
    const name = node.get('name');
    return typeof name === 'string' && inventoryNameMatches(name, service, composeDir);
  });
  const withMatchingImage = (nodes: typeof serviceNodes) =>
    nodes.filter((node) => {
      const image = node.get('image', true);
      return (
        isScalar(image) &&
        typeof image.value === 'string' &&
        taggedImage(image.value)?.repository === oldPin.repository
      );
    });
  // Prefer a name match with the Compose image. Only replica services may fall
  // back to a unique same-repository inventory row (dependent / alias pins).
  const namedWithImage = withMatchingImage(named);
  let serviceNode;
  if (namedWithImage.length) {
    serviceNode = only(namedWithImage);
  } else if (/-\d+$/.test(service)) {
    serviceNode = only(withMatchingImage(serviceNodes));
  } else {
    serviceNode = only(named);
  }
  if (!serviceNode) return 'Expected one matching service entry.';
  const image = serviceNode.get('image', true);
  if (
    !isScalar(image) ||
    typeof image.value !== 'string' ||
    !image.range ||
    taggedImage(image.value)?.repository !== oldPin.repository
  ) {
    return 'It must identify the same tagged image as Compose.';
  }
  const [start, end] = image.range;
  // Locate the tag in the original scalar, including any JSON escapes in the separator or tag.
  const rawTag = /(?::|\\u003a)((?:[\w.-]|\\u00[\da-f]{2})+)"$/i.exec(source.slice(start, end))?.[1];
  if (!rawTag) return 'Its image must contain a literal tag.';
  const tagEnd = end - 1;
  return { start: tagEnd - rawTag.length, end: tagEnd, value: newTag };
}

/** Rejects malformed requests outright; these are caller errors, not inventory drift. */
function validatedUpdate({ path, service, before, after }: Update) {
  let normalizedPath: string;
  try {
    normalizedPath = normalizeRepoPath(path);
  } catch {
    throw new ValidationError('TechStack update requires a repository-relative Compose path.');
  }
  const [stack, ...parts] = normalizedPath.split('/');
  if (path !== normalizedPath || !stack || parts.length === 0 || !service) {
    throw new ValidationError('TechStack update requires a repository-relative Compose path and service.');
  }
  const oldPin = taggedImage(before);
  const newPin = taggedImage(after);
  if (!oldPin || !newPin || oldPin.repository !== newPin.repository) {
    throw new ValidationError('TechStack update requires two explicit tags for the same image repository.');
  }
  return { service, stack, composeDir: parts.at(-2), oldPin, newPin };
}

export function editWudTechStack(
  files: Files,
  updates: readonly Update[],
): Files & { reviewNotes?: string[] } {
  if (updates.length === 0) return files;
  const { markdown, json } = files;
  const body = fromMarkdown(markdown).children;
  const stacks = parseInventory(json);
  const reviewNotes: string[] = [];
  const markdownEdits: TrackedEdit[] = [];
  const jsonEdits: TrackedEdit[] = [];

  for (const update of updates) {
    const { service, stack, composeDir, oldPin, newPin } = validatedUpdate(update);
    // An unmatched inventory entry is flagged for review without aborting the rest of the batch.
    // Its Markdown row stays untouched too, so the two documents never disagree about the pin.
    const inventoryEdit = jsonEdit(json, stacks, stack, service, composeDir, oldPin, newPin.tag);
    if (typeof inventoryEdit === 'string') {
      reviewNotes.push(`Check the ${service} entry in docs/TechStack.json before merging. ${inventoryEdit}`);
      continue;
    }
    jsonEdits.push({ ...inventoryEdit, service });
    const edit = markdownEdit(markdown, body, stack, service, composeDir, oldPin, newPin.tag);
    if (typeof edit === 'string') {
      reviewNotes.push(`Check the ${service} entry in docs/TechStack.md before merging. ${edit}`);
    } else {
      markdownEdits.push({ ...edit, service });
    }
  }

  const markdownPlan = resolveTrackedEdits(markdownEdits);
  const jsonPlan = resolveTrackedEdits(jsonEdits);
  for (const service of markdownPlan.conflicts) {
    reviewNotes.push(
      `Check the ${service} entry in docs/TechStack.md before merging. Conflicting image updates target the same inventory entry.`,
    );
  }
  for (const service of jsonPlan.conflicts) {
    reviewNotes.push(
      `Check the ${service} entry in docs/TechStack.json before merging. Conflicting image updates target the same inventory entry.`,
    );
  }

  return {
    ...(reviewNotes.length ? { reviewNotes } : {}),
    markdown: applyEdits(markdown, markdownPlan.edits, 'docs/TechStack.md'),
    json: applyEdits(json, jsonPlan.edits, 'docs/TechStack.json'),
  };
}
