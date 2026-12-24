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
const WORKSPACE_ROOT = path.join(APP_ROOT, 'w');
/** Pages a signed-out visitor may open. Every other page must check the session itself. */
const PUBLIC_PAGES = ['login/page.tsx', 'setup/page.tsx'];

function segments(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'api' ? [] : segments(file);
    return /^(page|layout|template|default)\.tsx$/.test(entry.name) ? [file] : [];
  });
}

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
  const { default: Segment } = (await import(path.join(APP_ROOT, file))) as {
    default: (props: object) => unknown;
  };
  return Segment({ params: Promise.resolve(params), searchParams: Promise.resolve({}), children: null });
}

/** The marker Next.js puts on redirect() and notFound() errors. */
const outcome = (file: string, params: Record<string, string>) =>
  render(file, params).then(
    () => 'rendered',
    (error: { digest?: string; message: string }) => error.digest ?? error.message,
  );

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
      expect(await outcome(file, params)).toMatch(/^NEXT_REDIRECT;[^;]+;\/login;/);
      expect(touched).toEqual([]);
    }
  });

  it.each(protectedSegments.filter((file) => file.startsWith('w/')))(
    '%s checks that the workspace exists before reading its data',
    async (file) => {
      await signIn();
      const params = { workspaceId: randomUUID(), stackId: randomUUID(), repositoryId: randomUUID() };
      expect(await outcome(file, params)).toBe('NEXT_HTTP_ERROR_FALLBACK;404');
      expect(touched).toEqual(['workspaces']);
    },
  );

  it('keeps the service container out of workspace pages except through the guard', () => {
    const files = fs
      .readdirSync(WORKSPACE_ROOT, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file));
    for (const file of files) {
      expect(fs.readFileSync(path.join(WORKSPACE_ROOT, file), 'utf8'), file).not.toContain('getContainer');
    }
  });
});
