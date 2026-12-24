import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { AUTH_STATE, SAMPLE_REMOTE, SAMPLE_STATE, WORKSPACE_NAME } from './support';

test.use({ storageState: AUTH_STATE });

/** The activity page names actions rather than the workspace, so its heading shows that it rendered. */
const ACTIVITY_HEADING = 'Recent activity';

/** Asks for one page segment on its own, as an in-app navigation does once the layouts are loaded. */
function pageOnly(path: string) {
  const parts = path.split('/').filter(Boolean);
  const node = (index: number): unknown => {
    const part = parts[index];
    if (part === undefined) return ['__PAGE__', {}, null, 'refetch'];
    const name = { w: 'workspaceId', stacks: 'stackId', repositories: 'repositoryId' }[
      parts[index - 1] ?? ''
    ];
    const dynamic = name && /^[0-9a-f-]{36}$/.test(part);
    return [dynamic ? [name, part, 'd', null] : part, { children: node(index + 1) }];
  };
  return encodeURIComponent(JSON.stringify(['', { children: node(0) }]));
}

test('signed-out responses carry no workspace data', async ({ page, playwright, baseURL }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/w\/[^/]+$/);
  const workspace = new URL(page.url()).pathname;
  const paths = [
    '',
    '/stacks',
    '/stacks/image-updates',
    '/repositories',
    '/repositories/new',
    '/settings',
  ].concat(['/settings/account', '/settings/activity', '/settings/credentials', '/settings/wud']);
  if (SAMPLE_REMOTE) {
    const { repositoryId, stackId } = JSON.parse(readFileSync(SAMPLE_STATE, 'utf8')) as Record<
      string,
      string
    >;
    const stackTabs = [
      '',
      '/docs',
      '/environment',
      '/history',
      '/changes',
      '/deployment',
      '/image-updates',
      '/settings',
    ];
    paths.push(...stackTabs.map((tab) => `/stacks/${stackId}${tab}`));
    paths.push(...['', '/files', '/docs', '/changes'].map((tab) => `/repositories/${repositoryId}${tab}`));
  }

  const visitor = await playwright.request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  const fetchAll = async (request: typeof visitor, path: string, headers: Record<string, string>) => {
    let url = path;
    let body = '';
    // Component requests are first redirected to a cache-keyed URL for the same page.
    for (let hop = 0; hop < 3; hop++) {
      const response = await request.get(url, { headers, maxRedirects: 0 });
      body += await response.text();
      const location = response.headers()['location'];
      const next = location ? new URL(location, baseURL) : null;
      if (!next?.pathname.startsWith('/w/')) return { status: response.status(), next: next?.pathname, body };
      url = next.pathname + next.search;
    }
    throw new Error(`Too many redirects for ${path}`);
  };

  try {
    for (const path of paths.map((suffix) => workspace + suffix)) {
      const signedOut = await fetchAll(visitor, path, {});
      expect(signedOut, path).toMatchObject({ status: 307, next: '/login' });
      const navigation = { RSC: '1', 'Next-Router-State-Tree': pageOnly(path) };
      // The same request must work when signed in, or the signed-out check would prove nothing.
      const signedIn = await fetchAll(page.request, path, navigation);
      expect(signedIn.status, path).toBe(200);
      if (path.endsWith('/settings/activity')) expect(signedIn.body).toContain(ACTIVITY_HEADING);
      const bodies = [
        signedOut.body,
        (await fetchAll(visitor, path, { RSC: '1' })).body,
        (await fetchAll(visitor, path, navigation)).body,
      ];
      for (const body of bodies) {
        expect(body, path).not.toContain(WORKSPACE_NAME);
        expect(body, path).not.toContain('Sample');
        expect(body, path).not.toContain(ACTIVITY_HEADING);
        if (SAMPLE_REMOTE) expect(body, path).not.toContain(SAMPLE_REMOTE);
      }
    }
  } finally {
    await visitor.dispose();
  }
});
