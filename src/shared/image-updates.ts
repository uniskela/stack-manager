import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import type { WudIdentityLabels } from './wud-snapshot';

export type WudBinding = { watcher: string; project: string };

export const MAX_WUD_MAPPINGS_PER_SAVE = 150;

export type WudMappingSelection = WudBinding & { stackId: string };
export type WudMappingCandidate = WudBinding & { matchedServices: string[] };

type WudMappingStack = { stackId: string; stackName: string };

export type WudMappingIssue =
  | 'source_unavailable'
  | 'source_invalid'
  | 'already_linked'
  | 'observation_identity_missing'
  | 'no_supported_services'
  | 'no_matching_service'
  | 'deployed_image_differs'
  | 'observation_unusable'
  | 'competing_project';

export interface WudMappingDiscovery {
  suggestions: Array<WudMappingStack & WudMappingCandidate>;
  ambiguousCount: number;
  ambiguousStacks: WudMappingStack[];
  choices: WudMappingCandidate[];
  withheld: Array<WudBinding & { issue: WudMappingIssue }>;
  unmatchedCount: number;
  unmatchedStacks: Array<WudMappingStack & { issue: WudMappingIssue }>;
  choiceIssue: WudMappingIssue | null;
}

export interface WudMappingSaveResult {
  results: { stackId: string; status: 'saved' | 'changed' | 'failed' }[];
}

export interface WudObservation extends WudBinding {
  service: string;
  repository: string;
  installedTag: string;
  installedDigest: string | null;
  checkedAt: string | null;
  available: boolean;
  failed: boolean;
  candidateTag: string | null;
  changelogUrl?: string;
  digestOnly: boolean;
  identity?: WudIdentityLabels;
}

export type WudServiceEvidence =
  WudObservation | (WudBinding & { service: string; repository?: string; unusable: true });

interface StackImage {
  name: string;
  image: string | null;
  excluded: boolean;
  editable: boolean;
}

type ImageReference = NonNullable<ReturnType<typeof imageReference>>;

export type ImageUpdateStatus =
  | 'available'
  | 'current'
  | 'digest'
  | 'excluded'
  | 'unsupported'
  | 'unbound'
  | 'unmatched'
  | 'drift'
  | 'stale'
  | 'error'
  | 'ambiguous';

export interface StackImageUpdate {
  name: string;
  image: string | null;
  status: ImageUpdateStatus;
  candidateTag: string | null;
  changelogUrl?: string;
  scanTimeUnavailable?: true;
  notNewer?: true;
}

const WATCH_LABELS = ['wud.watch', 'getwud.app/watch', 'wud/watch', 'wud.getwud.io/watch'];
const DOCKER_HUB_HOSTS = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io', 'hub.docker.com']);
const TAG = /^\w[\w.-]{0,127}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const IMAGE_PATH_COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const REGISTRY = /^[a-z0-9]+(?:[.-][a-z0-9]+)*(?::\d{1,5})?$/;
export const WUD_OBSERVATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function canonicalImageRepository(registry: string, path: string): string | null {
  const host = registry.toLowerCase();
  if (
    !REGISTRY.test(host) ||
    path.length > 255 ||
    !path.split('/').every((part) => IMAGE_PATH_COMPONENT.test(part))
  )
    return null;
  if (DOCKER_HUB_HOSTS.has(host)) {
    return 'index.docker.io/' + (path.includes('/') ? path : 'library/' + path);
  }
  return host + '/' + path;
}

export function isImageTag(tag: string): boolean {
  return TAG.test(tag);
}

export function isImageDigest(digest: string): boolean {
  return DIGEST.test(digest);
}

/** Numeric dotted tags, optionally with a LinuxServer `-lsN` build suffix. */
function numericTagParts(tag: string): { parts: number[]; ls: number | null } | null {
  const match = /^v?(\d+(?:\.\d+)*)(?:-ls(\d+))?$/i.exec(tag);
  if (!match?.[1]) return null;
  const parts = match[1].split('.').map(Number);
  if (parts.length === 0 || !parts.every(Number.isSafeInteger)) return null;
  const ls = match[2] === undefined ? null : Number(match[2]);
  if (ls !== null && !Number.isSafeInteger(ls)) return null;
  return { parts, ls };
}

/**
 * Compare parseable image tags. Returns null when either side is not a dotted
 * numeric tag (with an optional LinuxServer `-lsN` suffix). Longer equal-prefix
 * versions sort higher so `3.1.0.5799-ls170` stays above a truncated `3.1.0`.
 * Equal numerics then compare `-lsN` build numbers (missing `-ls` sorts lowest).
 */
export function compareImageTags(left: string, right: string): number | null {
  const a = numericTagParts(left);
  const b = numericTagParts(right);
  if (!a || !b) return null;
  const length = Math.max(a.parts.length, b.parts.length);
  for (let index = 0; index < length; index++) {
    const diff = (a.parts[index] ?? 0) - (b.parts[index] ?? 0);
    if (diff) return diff;
  }
  return (a.ls ?? -1) - (b.ls ?? -1);
}

/** True when candidate is newer, false when not, null when tags cannot be compared. */
export function isNewerImageTag(candidate: string, installed: string): boolean | null {
  const order = compareImageTags(candidate, installed);
  return order === null ? null : order > 0;
}

export function imageReference(value: string) {
  const [raw, digest, extra] = value.split('@');
  if (!raw || extra !== undefined || (digest !== undefined && !isImageDigest(digest))) return null;
  const separator = raw.lastIndexOf(':');
  const hasTag = separator > raw.lastIndexOf('/');
  const name = hasTag ? raw.slice(0, separator) : raw;
  const implicitTag = digest ? null : 'latest';
  const tag = hasTag ? raw.slice(separator + 1) : implicitTag;
  if (tag !== null && !isImageTag(tag)) return null;
  const slash = name.indexOf('/');
  const first = slash < 0 ? '' : name.slice(0, slash);
  const hasHost = first === 'localhost' || first.includes('.') || first.includes(':');
  const repository = canonicalImageRepository(
    hasHost ? first : 'docker.io',
    hasHost ? name.slice(slash + 1) : name,
  );
  return repository ? { repository, name, tag, digest, explicitTag: hasTag } : null;
}

export function inspectStackImages(text: string): StackImage[] | null {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length > 0 || !isMap(doc.contents)) return null;
  const root = doc.contents;
  const services = root.get('services', true);
  if (!isMap(services)) return root.has('include') ? [] : null;
  return services.items.flatMap(({ key, value }) => {
    if (!isScalar(key) || typeof key.value !== 'string' || !isMap(value)) return [];
    const imageNode = value.get('image', true);
    const image = isScalar(imageNode) && typeof imageNode.value === 'string' ? imageNode.value : null;
    const resolveLabel = (node: unknown) => (isAlias(node) ? node.resolve(doc) : node);
    const labelsNode = value.get('labels', true);
    const labels = resolveLabel(labelsNode);
    const excluded = WATCH_LABELS.some((label) => {
      if (isMap(labels)) {
        const flag = resolveLabel(labels.get(label, true));
        return isScalar(flag) && String(flag.value).toLowerCase() === 'false';
      }
      return (
        isSeq(labels) &&
        labels.items
          .map(resolveLabel)
          .some(
            (item) =>
              isScalar(item) &&
              typeof item.value === 'string' &&
              item.value.toLowerCase() === label + '=false',
          )
      );
    });
    return [
      {
        name: key.value,
        image,
        excluded,
        editable:
          image !== null &&
          isScalar(imageNode) &&
          !imageNode.anchor &&
          !root.has('include') &&
          (!isAlias(labelsNode) || isMap(labels) || isSeq(labels)) &&
          (!isMap(labels) || !labels.has('<<')) &&
          !value.has('extends') &&
          !value.has('<<') &&
          !value.has('build') &&
          imageReference(image) !== null,
      },
    ];
  });
}

type ImageUpdateResult = Pick<
  StackImageUpdate,
  'status' | 'candidateTag' | 'changelogUrl' | 'scanTimeUnavailable' | 'notNewer'
>;

function result(status: ImageUpdateStatus, candidateTag: string | null = null) {
  return { status, candidateTag };
}

function statusFor(
  image: StackImage,
  bound: boolean,
  matches: WudServiceEvidence[],
  now: Date,
  staleSnapshot: boolean,
): ImageUpdateResult {
  if (image.excluded) return result('excluded');
  const ref = image.editable && image.image ? imageReference(image.image) : null;
  if (!ref) return result('unsupported');
  if (!bound) return result('unbound');
  if (staleSnapshot) return result('stale');
  return statusForMatches(ref, matches, now);
}

function statusForMatches(ref: ImageReference, evidence: WudServiceEvidence[], now: Date): ImageUpdateResult {
  const matches = evidence.filter((row): row is WudObservation => !('unusable' in row));
  if (matches.length !== evidence.length) return result('error');
  if (!matches.length) return result('unmatched');
  if (matches.some((row) => row.failed)) return result('error');
  if (matches.some((row) => isStale(row, now))) return result('stale');
  if (matches.some((row) => !matchesInstalled(row, ref))) return result('drift');
  const first = matches[0]!;
  if (
    matches.some(
      (row) =>
        row.available !== first.available ||
        (row.available && (row.candidateTag !== first.candidateTag || row.digestOnly !== first.digestOnly)),
    )
  ) {
    return result('ambiguous');
  }
  const scanTime = matches.some((row) => row.checkedAt === null)
    ? { scanTimeUnavailable: true as const }
    : {};
  if (!first.available) return { ...result('current'), ...scanTime };
  if (first.digestOnly) return result('digest');
  if (!first.candidateTag || first.candidateTag === ref.tag) return result('error');
  // WUD may treat LinuxServer `-lsN` pins as prereleases and suggest a truncated
  // tag such as `3.1.0` over `3.1.0.5799-ls170`. Drop those false positives.
  if (ref.tag && isNewerImageTag(first.candidateTag, ref.tag) === false) {
    return { ...result('current'), ...scanTime, notNewer: true };
  }
  if (ref.digest || !ref.explicitTag) return result('unsupported', first.candidateTag);
  const changelogUrl = first.changelogUrl;
  return {
    ...result('available', first.candidateTag),
    ...scanTime,
    ...(changelogUrl && matches.every((row) => row.changelogUrl === changelogUrl) ? { changelogUrl } : {}),
  };
}

function isStale(row: WudObservation, now: Date): boolean {
  if (row.checkedAt === null) return false;
  const age = now.getTime() - Date.parse(row.checkedAt);
  return !Number.isFinite(age) || age < -60_000 || age > WUD_OBSERVATION_MAX_AGE_MS;
}

function matchesInstalled(row: WudObservation, ref: ImageReference): boolean {
  return (
    row.repository === ref.repository &&
    (ref.tag === null || row.installedTag === ref.tag) &&
    (ref.digest === undefined || row.installedDigest === ref.digest)
  );
}

const bindingKey = ({ watcher, project }: WudBinding) => watcher + ':' + project;

export function discoverWudMappings(
  stacks: ReadonlyArray<WudMappingStack & { images: readonly StackImage[] }>,
  claimed: readonly WudBinding[],
  observations: readonly WudServiceEvidence[],
  now: Date,
  choiceStackId?: string,
): WudMappingDiscovery {
  const matchesByProject = new Map<string, number>();
  const matchesByStack = Array.from(wudMappingCandidates(stacks, claimed, observations, now));
  for (const match of matchesByStack) {
    for (const candidate of match.plausible) {
      const key = bindingKey(candidate);
      matchesByProject.set(key, (matchesByProject.get(key) ?? 0) + 1);
    }
  }

  const suggestions: WudMappingDiscovery['suggestions'] = [];
  const ambiguousStacks: WudMappingStack[] = [];
  const unmatchedStacks: WudMappingDiscovery['unmatchedStacks'] = [];
  for (const { stackId, stackName, candidates, plausible, issue } of matchesByStack) {
    const first = candidates[0];
    if (!first) {
      unmatchedStacks.push({ stackId, stackName, issue });
    } else if (
      candidates.length === 1 &&
      plausible.length === 1 &&
      matchesByProject.get(bindingKey(first)) === 1
    ) {
      suggestions.push({ stackId, stackName, ...first });
    } else {
      ambiguousStacks.push({ stackId, stackName });
    }
  }
  const selected = matchesByStack.find(({ stackId }) => stackId === choiceStackId);
  const ambiguousChoice = ambiguousStacks.some(({ stackId }) => stackId === choiceStackId);
  let choiceIssue = unmatchedStacks.find(({ stackId }) => stackId === choiceStackId)?.issue ?? null;
  if (ambiguousChoice && selected && selected.plausible.length > selected.candidates.length) {
    choiceIssue = 'competing_project';
  }
  return {
    suggestions,
    ambiguousStacks,
    ambiguousCount: ambiguousStacks.length,
    choices: ambiguousChoice ? (selected?.candidates ?? []) : [],
    withheld: selected?.withheld ?? [],
    unmatchedCount: unmatchedStacks.length,
    unmatchedStacks,
    choiceIssue,
  };
}

function indexWudProjects(observations: readonly WudServiceEvidence[]) {
  const projects = new Map<string, { binding: WudBinding; services: Map<string, WudServiceEvidence[]> }>();
  for (const row of observations) {
    const key = bindingKey(row);
    const project = projects.get(key) ?? {
      binding: { watcher: row.watcher, project: row.project },
      services: new Map<string, WudServiceEvidence[]>(),
    };
    const replicas = project.services.get(row.service) ?? [];
    replicas.push(row);
    project.services.set(row.service, replicas);
    projects.set(key, project);
  }
  return projects;
}

function* wudMappingCandidates(
  stacks: ReadonlyArray<WudMappingStack & { images: readonly StackImage[] }>,
  claimed: readonly WudBinding[],
  observations: readonly WudServiceEvidence[],
  now: Date,
) {
  const reserved = new Set(claimed.map(bindingKey));
  const projects = indexWudProjects(observations);
  for (const { stackId, stackName, images } of stacks) {
    const services = images.flatMap((image) => {
      const ref = image.editable && !image.excluded && image.image ? imageReference(image.image) : null;
      return ref ? [{ name: image.name, ref }] : [];
    });
    const candidates: WudMappingCandidate[] = [];
    const plausible: WudBinding[] = [];
    const withheld: WudMappingDiscovery['withheld'] = [];
    for (const { binding, services: deployed } of projects.values()) {
      const evidence = matchingServices(services, deployed, now);
      if (!evidence.hasIdentity) continue;
      if (reserved.has(bindingKey(binding))) {
        withheld.push({ ...binding, issue: 'already_linked' });
        continue;
      }
      plausible.push(binding);
      if (evidence.issue) withheld.push({ ...binding, issue: evidence.issue });
      else if (evidence.matched.length) candidates.push({ ...binding, matchedServices: evidence.matched });
    }
    const issue: WudMappingIssue =
      (['observation_unusable', 'deployed_image_differs', 'already_linked'] as const).find((reason) =>
        withheld.some((target) => target.issue === reason),
      ) ?? (services.length ? 'no_matching_service' : 'no_supported_services');
    yield { stackId, stackName, candidates, plausible, withheld, issue };
  }
}

function matchingServices(
  services: readonly { name: string; ref: ImageReference }[],
  deployed: Map<string, WudServiceEvidence[]>,
  now: Date,
) {
  const matched: string[] = [];
  let hasIdentity = false;
  let unusable = false;
  let drifted = false;
  for (const { name, ref } of services) {
    const replicas = deployed.get(name);
    if (!replicas) continue;
    hasIdentity ||= replicas.some((row) => row.repository === ref.repository);
    const usable = replicas.filter((row): row is WudObservation => !('unusable' in row));
    if (usable.length !== replicas.length || usable.some((row) => row.failed || isStale(row, now))) {
      unusable = true;
    } else if (usable.some((row) => !matchesInstalled(row, ref))) drifted = true;
    else matched.push(name);
  }
  let issue: WudMappingIssue | null = null;
  if (unusable) issue = 'observation_unusable';
  else if (drifted) issue = 'deployed_image_differs';
  return { hasIdentity, matched, issue };
}

export function matchImageUpdates(
  images: StackImage[],
  binding: WudBinding | null,
  observations: WudServiceEvidence[],
  now: Date,
  staleSnapshot: boolean,
): StackImageUpdate[] {
  const byService = new Map<string, WudServiceEvidence[]>();
  for (const row of observations) {
    if (row.watcher !== binding?.watcher || row.project !== binding.project) continue;
    const rows = byService.get(row.service) ?? [];
    rows.push(row);
    byService.set(row.service, rows);
  }
  return images.map((image) => ({
    name: image.name,
    image: image.image,
    ...statusFor(image, binding !== null, byService.get(image.name) ?? [], now, staleSnapshot),
  }));
}
