import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { AUTH_STATE, expectAccessible } from './support';

test.use({ storageState: AUTH_STATE });

test('runs and reads a workspace WUD report with no unbound stacks', async ({ page }) => {
  const marker = process.env.E2E_WUD_FIXTURE_DIR;
  if (!marker) throw new Error('Missing the disposable WUD browser test database marker.');
  await page.goto('/');
  const headers = { Origin: new URL(page.url()).origin };
  const created = await page.request.post('/api/workspaces', {
    headers,
    data: { name: `WUD report ${randomUUID()}` },
  });
  expect(created.status()).toBe(201);
  const {
    workspace: { id },
  } = await created.json();
  const fixtureDir = readFileSync(path.join(marker, 'database-directory'), 'utf8').trim();
  const database = new DatabaseSync(path.join(fixtureDir, 'stack-manager.sqlite'));
  const credential = randomUUID();
  const revision = randomUUID();
  const now = Date.now();
  try {
    database.exec('PRAGMA busy_timeout = 5000');
    // A fresh stored snapshot runs the report without opening a connection or reading a token.
    database
      .prepare(
        `
      INSERT INTO provider_credentials (
        id, workspace_id, kind, provider_type, label, secret_ciphertext, secret_nonce, secret_key_version,
        secret_hint, secret_meta, created_at, updated_at
      ) VALUES (?, ?, 'image_update', 'wud', 'Browser fixture', 'fixture', 'fixture', 1, 'fixture', '{}', ?, ?)
    `,
      )
      .run(credential, id, now, now);
    database
      .prepare(
        `
      INSERT INTO wud_connections (
        workspace_id, revision, source_id, source_url, snapshot_id, base_url, credential_id, observations,
        observation_intake, last_success_at, last_attempt_at
      ) VALUES (?, ?, ?, 'https://wud.example.test', ?, 'https://wud.example.test', ?, '[]', ?, ?, ?)
    `,
      )
      .run(
        id,
        revision,
        randomUUID(),
        randomUUID(),
        credential,
        JSON.stringify({
          revision,
          readAt: now,
          partial: [{ available: true, issues: ['missing_compose_identity'], digestOnly: false }],
        }),
        now,
        now,
      );
  } finally {
    database.close();
  }

  await page.goto(`/w/${id}/stacks/image-updates?view=setup`);
  await expect(page.getByRole('link', { name: 'Stacks needing attention (0)' })).toBeVisible();
  await page.getByRole('button', { name: 'Run reconciliation report' }).click();
  await expect(page.getByText('Report updated.')).toBeVisible();
  await page.getByText('0 likely matches · 0 stacks to check').click();
  await expect(page.getByText('1 WUD observations · 1 without usable deployment identity')).toBeVisible();
  const project = 'synthetic-project-'.padEnd(128, 'x');
  const watcher = 'synthetic-watcher-'.padEnd(128, 'y');
  await page.route('**/image-updates/reconciliation', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      json: {
        status: 'current',
        readError: null,
        report: {
          evaluatedAt: new Date().toISOString(),
          observations: 1,
          unresolvedObservations: 0,
          stacks: [
            {
              stackId: randomUUID(),
              stackName: 'Synthetic stack',
              status: 'review',
              reason: 'service_images',
              targets: [
                {
                  kind: 'compose',
                  project,
                  watcher,
                  matchedServices: 1,
                  reportedUpdates: 1,
                  evidence: 'service_images',
                },
              ],
              targetCount: 1,
            },
          ],
        },
      },
    });
  });
  await page.getByRole('button', { name: 'Run reconciliation report' }).click();
  const target = page.getByText(project, { exact: false });
  await expect(target).toContainText(watcher);
  expect(await target.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(
    await target.evaluate((node) => node.clientWidth),
  );
  await expectAccessible(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
});
