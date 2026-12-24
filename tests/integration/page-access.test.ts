import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setContainer, type Container } from '@/server/container';
import { sessionCookieName } from '@/server/http/cookies';
import { createHarness, type TestHarness } from '../support/container';

const cookieJar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name) } : undefined),
  }),
}));

const APP_ROOT = path.join(process.cwd(), 'src/app');
/** Pages a signed-out visitor may open. Every other page must check the session itself. */
const PUBLIC_PAGES = ['login/page.tsx', 'setup/page.tsx'];
/** Files outside the API that may use the service container. Workspace code goes through requireWorkspace. */
const CONTAINER_USERS = [
  '_lib/session.ts',
  'login/page.tsx',
  'onboarding/page.tsx',
  'page.tsx',
  'setup/page.tsx',
];

function segments(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'api' ? [] : segments(file);
    return /^(page|layout|template|default)\.[jt]sx?$/.test(entry.name) ? [file] : [];
  });
}

const appFiles = fs
  .readdirSync(APP_ROOT, { recursive: true, encoding: 'utf8' })
  .map((file) => file.split(path.sep).join('/'))
  .filter((file) => /\.[jt]sx?$/.test(file) && !file.startsWith('api/'));

const relative = (file: string) => path.relative(APP_ROOT, file).split(path.sep).join('/');
const protectedSegments = segments(APP_ROOT)
  .map(relative)
  .filter((file) => file !== 'layout.tsx' && !PUBLIC_PAGES.includes(file));

let harness: TestHarness;
let touched: string[];

/** Records which services a segment reaches for, so a check that runs too late still fails. */
function watch(container: Container): Container {
  return new Proxy(container, {
    get(target, key: keyof Container) {
      if (key !== 'auth' && key !== 'config') touched.push(String(key));
      return target[key];
    },
  });
}

async function render(file: string, params: Record<string, string>) {
  const segment = (await import(path.join(APP_ROOT, file))) as Record<string, (props: object) => unknown>;
  const props = { params: Promise.resolve(params), searchParams: Promise.resolve({}), children: null };
  // Next.js also runs generateMetadata on its own, so it needs the same check as the component.
  const run = async (name: string) => segment[name]!(props);
  const results = await Promise.allSettled(
    ['default', 'generateMetadata'].filter((name) => name in segment).map(run),
  );
  return results.map((result) =>
    result.status === 'fulfilled' ? 'rendered' : (result.reason.digest ?? String(result.reason)),
  );
}

/** The marker Next.js puts on redirect() and notFound() errors, for every entry point of the file. */
async function outcome(file: string, params: Record<string, string>): Promise<string> {
  const outcomes = [...new Set(await render(file, params))];
  return outcomes.join(' and ');
}

beforeEach(async () => {
  harness = await createHarness();
  touched = [];
  setContainer(watch(harness.container));
});

afterEach(async () => {
  cookieJar.clear();
  await harness.cleanup();
});

async function signIn() {
  const { token, user } = await harness.container.auth.setupAdmin(
    { username: 'admin', password: 'a random test password' },
    { ip: null, userAgent: null },
  );
  cookieJar.set(sessionCookieName(harness.config), token);
  return user;
}

describe('server-rendered page access', () => {
  it('finds the workspace pages and layouts', () => {
    expect(protectedSegments.filter((file) => file.startsWith('w/')).length).toBeGreaterThan(20);
  });

  // Next.js renders a page alongside its layouts, so a check in a parent layout protects nothing below it.
  it.each(protectedSegments)('%s sends signed-out visitors to login before reading data', async (file) => {
    const user = await signIn();
    const workspace = await harness.container.workspaces.create({ name: 'Private' }, user.id);
    const params = { workspaceId: workspace.id, stackId: randomUUID(), repositoryId: randomUUID() };
    for (const token of [undefined, 'not-a-session']) {
      cookieJar.clear();
      if (token) cookieJar.set(sessionCookieName(harness.config), token);
      touched = [];
      expect(await outcome(file, params)).toMatch(/^NEXT_REDIRECT;[^;]+;\/login;\d+;$/);
      expect(touched).toEqual([]);
    }
  });

  it.each(protectedSegments.filter((file) => file.startsWith('w/')))(
    '%s checks that the workspace exists before reading its data',
    async (file) => {
      await signIn();
      const params = { workspaceId: randomUUID(), stackId: randomUUID(), repositoryId: randomUUID() };
      expect(await outcome(file, params)).toBe('NEXT_HTTP_ERROR_FALLBACK;404');
      // React shares the lookup between a page and its metadata in production, but not in this test.
      expect([...new Set(touched)]).toEqual(['workspaces']);
    },
  );

  it('lets only listed files outside the API reach the service container', () => {
    const users = appFiles.filter((file) =>
      /\bgetContainer\b/.test(fs.readFileSync(path.join(APP_ROOT, file), 'utf8')),
    );
    expect(users.sort()).toEqual(CONTAINER_USERS);
  });

  // route-coverage.test.ts proves sign-in is required, but only for handlers under src/app/api.
  it('has no route handlers outside the API folder', () => {
    expect(appFiles.filter((file) => /(^|\/)route\.[jt]sx?$/.test(file))).toEqual([]);
  });
});
