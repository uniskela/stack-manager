import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN, AUTH_STATE, expectAccessible, SAMPLE_REMOTE, SAMPLE_STATE, WORKSPACE_NAME } from './support';

const isMobile = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 860;

/** On narrow screens navigation lives in a drawer; open it first. */
async function openNav(page: Page) {
  if (!isMobile(page)) return page.getByRole('complementary', { name: 'Sidebar' });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await expect(drawer).toBeVisible();
  return drawer;
}

test.describe('signed in', () => {
  test.use({ storageState: AUTH_STATE });

  test('workspace home: empty state, navigation and accessibility', async ({ page }) => {
    await page.goto('/');
    // Empty workspace, or Dashboard titled with the workspace name once a sample repo is connected.
    await expect(
      page.getByRole('heading', {
        level: 1,
        name: new RegExp(`^(Connect your Compose repository|${WORKSPACE_NAME})$`),
      }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'stack-manager home' }).first()).toBeVisible();
    await expectAccessible(page);

    const nav = await openNav(page);
    await expect(nav.getByText(WORKSPACE_NAME)).toBeVisible();
    await expect(nav.getByText(ADMIN.username)).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page');
    await expect(nav.getByRole('link', { name: 'Stacks' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Repositories' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Settings' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Repositories' })).not.toHaveAttribute('aria-current', 'page');
    if (isMobile(page)) await expectAccessible(page);

    await nav.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    const settingsNav = page.getByRole('navigation', { name: 'Settings' });
    await expect(settingsNav.getByRole('link', { name: 'General' })).toHaveAttribute('aria-current', 'page');
    await settingsNav.getByRole('link', { name: 'Credentials' }).click();
    await expect(page).toHaveURL(/\/settings\/credentials$/);
    await expect(settingsNav.getByRole('link', { name: 'Credentials' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await settingsNav.getByRole('link', { name: 'Activity' }).click();
    await expect(page).toHaveURL(/\/settings\/activity$/);
    await expect(settingsNav.getByRole('link', { name: 'Activity' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('dialog', { name: 'Navigation' })).toBeHidden();
    await expectAccessible(page);
  });

  test('connect repository: breadcrumbs and server-side validation', async ({ page }) => {
    await page.goto('/');
    // Connect CTA lives on the repositories inventory (Dashboard only shows it when empty).
    const home = new URL(page.url()).pathname;
    await page.goto(`${home}/repositories`);
    await page.getByRole('link', { name: 'Connect repository' }).click();
    await expect(page.getByRole('navigation', { name: 'Breadcrumb' })).toContainText('Repositories');
    await expectAccessible(page);

    await page.getByLabel('HTTPS clone URL').fill('http://git.example.com/me/stacks.git');
    await page.getByRole('textbox', { name: 'Access token' }).fill('not-a-real-token');
    await page.getByRole('button', { name: 'Connect repository' }).click();
    await expect(page.getByText('Only https:// remotes are supported', { exact: false })).toBeVisible();
    await expect(page.getByLabel('HTTPS clone URL')).toHaveAttribute('aria-invalid', 'true');
    await expectAccessible(page);
  });

  test('opens image updates and finds the WUD connection setup', async ({ page }) => {
    await page.goto('/');
    const nav = await openNav(page);
    await nav.getByRole('link', { name: 'Image updates' }).click();
    await expect(page.getByRole('link', { name: /Git tag suggestions/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await page.getByRole('link', { name: /Stacks needing attention/ }).click();
    await expect(page.getByRole('heading', { name: 'Match stacks to WUD' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Image updates' })).toBeVisible();
    await expectAccessible(page);

    await page.getByRole('link', { name: 'Connect WUD' }).click();
    await expect(page.getByRole('heading', { name: 'WUD connection' })).toBeVisible();
    await expect(page.getByLabel('WUD URL')).toBeVisible();
    await expect(page.getByLabel('WUD read token')).toHaveAttribute('type', 'password');
    await expect(page.getByRole('button', { name: 'Test and save' })).toBeVisible();
    await expectAccessible(page);
  });

  test('opens workspace matching from an individual WUD setup page', async ({ page }) => {
    test.skip(!SAMPLE_REMOTE, 'Set E2E_GIT_REMOTE to exercise stack navigation.');
    const { workspaceId, stackId } = JSON.parse(readFileSync(SAMPLE_STATE, 'utf8'));
    await page.goto(`/w/${workspaceId}/stacks/${stackId}/image-updates/setup`);
    await page.getByRole('link', { name: 'Match all stacks' }).click();
    await expect(page).toHaveURL(/\/stacks\/image-updates\?view=setup#wud-matches$/);
    await expect(page.locator('#wud-matches')).toBeVisible();
    await expect(page.getByRole('link', { name: /Stacks needing attention/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expectAccessible(page);
  });

  test('unknown pages stay inside the workspace shell', async ({ page }) => {
    await page.goto('/');
    const home = new URL(page.url()).pathname;
    await page.goto(`${home}/repositories/does-not-exist`);
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    if (!isMobile(page)) await expect(page.getByRole('complementary', { name: 'Sidebar' })).toBeVisible();
    else await expect(page.getByRole('button', { name: 'Open navigation' })).toBeVisible();
    await expectAccessible(page);

    await page.getByRole('link', { name: 'Back to dashboard' }).click();
    await expect(page).toHaveURL(new RegExp(`${home}$`));
  });
});

test('sign in and sign out', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
  await expectAccessible(page);
  await page.getByLabel('Username').fill(ADMIN.username);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/w\//);

  const nav = await openNav(page);
  await page.route('**/api/auth/logout', (route) => route.fulfill({ status: 503 }), { times: 1 });
  await nav.getByRole('button', { name: 'Sign out' }).click();
  await expect(nav.getByRole('alert')).toContainText('Sign-out could not be confirmed');
  await expect(page).toHaveURL(/\/w\//);
  await nav.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
});
