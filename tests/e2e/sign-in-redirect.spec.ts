import { expect, test } from '@playwright/test';
import { ADMIN, AUTH_STATE } from './support';

const ELSEWHERE = [
  '/%09/other.invalid/x',
  '/%0a/other.invalid/x',
  '/.//other.invalid/x',
  '//other.invalid/x',
];

test.describe('signed in', () => {
  test.use({ storageState: AUTH_STATE });

  test('the sign-in page only redirects inside the app', async ({ page, baseURL }) => {
    const target = async (next: string) => {
      const response = await page.request.get(`/login?next=${next}`, { maxRedirects: 0 });
      expect(response.status()).toBe(307);
      return new URL(response.headers()['location']!, baseURL).href;
    };
    expect(await target('/onboarding')).toBe(`${baseURL}/onboarding`);
    for (const next of ELSEWHERE) expect(await target(next), next).toBe(`${baseURL}/`);
  });
});

test('signing in from a crafted link stays inside the app', async ({ page, baseURL }) => {
  const left: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'other.invalid') left.push(request.url());
  });
  await page.goto(`/login?next=${ELSEWHERE[0]}`);
  await page.getByLabel('Username').fill(ADMIN.username);
  await page.getByLabel('Password').fill(ADMIN.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/w\/[^/]+$/);
  expect(new URL(page.url()).origin).toBe(baseURL);
  expect(left).toEqual([]);
});
