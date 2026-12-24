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
  const credential = randomUUID();
  const revision = randomUUID();
  const now = Date.now();
  const database = new DatabaseSync(path.join(fixtureDir, 'stack-manager.sqlite'));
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
  await page.getByText('Verify deployment identity (1)', { exact: true }).click();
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

test('previews and saves shared identity, then recovers from an edit in another tab', async ({ page }) => {
  const marker = process.env.E2E_WUD_FIXTURE_DIR;
  if (!marker) throw new Error('Missing the disposable WUD browser test database marker.');
  await page.goto('/');
  const headers = { Origin: new URL(page.url()).origin };
  const created = await page.request.post('/api/workspaces', {
    headers,
    data: { name: `WUD identity ${randomUUID()}` },
  });
  expect(created.status()).toBe(201);
  const {
    workspace: { id },
  } = await created.json();
  const directory = readFileSync(path.join(marker, 'database-directory'), 'utf8').trim();
  const credential = randomUUID();
  const revision = randomUUID();
  const repo = randomUUID();
  const now = Date.now();
  const longWatcher = 'swarm-node-'.padEnd(128, 'w');
  const database = new DatabaseSync(path.join(directory, 'stack-manager.sqlite'));
  try {
    database.exec('PRAGMA busy_timeout = 5000');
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
      INSERT INTO git_repository_connections (
        id, workspace_id, name, git_provider_type, remote_url, default_branch, local_clone_path,
        sync_status, auto_fetch_enabled, created_at, updated_at
      ) VALUES (?, ?, 'Example stacks', 'gitea', 'https://git.example.test/stacks', 'main', ?, 'pending', 0, ?, ?)
    `,
      )
      .run(repo, id, 'repos/' + repo, now, now);
    database
      .prepare(
        `
      INSERT INTO stacks (id, workspace_id, repository_id, name, slug, root_path, compose_path, created_at, updated_at)
      VALUES (?, ?, ?, 'Example app', 'example-app', '', 'compose.yaml', ?, ?)
    `,
      )
      .run(randomUUID(), id, repo, now, now);
    const partial = [
      {
        available: false,
        issues: ['unsupported_image'],
        digestOnly: false,
        watcher: 'compose-host',
        compose: { project: 'example-app', service: 'app' },
        identity: { composePath: '/synthetic/checkout/compose.yaml' },
      },
      ...['swarm-node-a', longWatcher].map((watcher) => ({
        available: true,
        issues: ['missing_compose_identity'],
        digestOnly: false,
        watcher,
        swarm: { namespace: 'example-swarm', serviceName: 'example-swarm_app', serviceId: 'service-id' },
      })),
    ];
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
        JSON.stringify({ revision, readAt: now, partial }),
        now,
        now,
      );
  } finally {
    database.close();
  }

  const endpoint = `/api/workspaces/${id}/image-updates/reconciliation`;
  await page.goto(`/w/${id}/stacks/image-updates`);
  const openSetup = page.getByRole('button', { name: 'Set up deployment identity' });
  const setupHeading = page.getByRole('heading', { name: 'Deployment identity' });
  const addCheckout = page.getByRole('button', { name: 'Add shared checkout' });
  await openSetup.press('Enter');
  await expect(setupHeading).toBeFocused();
  await page.getByRole('button', { name: 'Close identity setup' }).press('Enter');
  await expect(openSetup).toBeFocused();
  await openSetup.press('Enter');
  await addCheckout.press('Enter');
  const form = page.getByRole('group', { name: 'Shared Compose checkout' });
  await expect(form.locator('legend')).toBeFocused();
  await form.getByRole('button', { name: 'Cancel' }).press('Enter');
  await expect(addCheckout).toBeFocused();
  await addCheckout.press('Enter');
  await expect(form.getByLabel('WUD watcher')).toHaveValue('compose-host');
  await expect(form.getByLabel('Tracked repository and branch')).toHaveValue('0');
  await form.getByLabel('Verified checkout path').fill('/synthetic/checkout');

  // Exercise presentation of a target-only change. The following round uses the live evaluation and save.
  const stackDecision = (project: string) => ({
    stackId: 'fixture-stack',
    stackName: 'Example app',
    status: 'predicted',
    reason: 'checkout',
    targetCount: 1,
    targets: [{ kind: 'compose', project, watcher: 'compose-host', matchedServices: 1 }],
  });
  await page.route('**/image-updates/reconciliation/identity', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({
      json: {
        previewId: randomUUID(),
        decisions: [{ before: stackDecision('previous-app'), after: stackDecision('replacement-app') }],
      },
    });
  });
  await form.getByRole('button', { name: 'Preview changes' }).press('Enter');
  await expect(page.getByRole('region', { name: 'Current report decision' })).toContainText('previous-app');
  await expect(page.getByRole('region', { name: 'With this rule change' })).toContainText('replacement-app');
  await page.unroute('**/image-updates/reconciliation/identity');

  await form.getByRole('button', { name: 'Preview changes' }).press('Enter');
  await expect(page.getByText('No current match decisions would change.')).toBeVisible();
  await expectAccessible(page);
  await form.getByLabel('Verified checkout path').fill('/synthetic/changed');
  await expect(page.getByRole('button', { name: 'Save identity rule' })).toHaveCount(0);
  await form.getByLabel('Verified checkout path').fill('/synthetic/checkout');
  await form.getByRole('button', { name: 'Preview changes' }).click();
  await page.getByRole('button', { name: 'Save identity rule' }).click();
  await expect(page.getByText('Identity rule saved.')).toBeFocused();

  // The tracked branch can disappear after a rule was saved, even when only one replacement remains.
  const savedSetup = await (await page.request.get(endpoint + '/identity')).json();
  await page.route('**/image-updates/reconciliation/identity', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      json: {
        ...savedSetup,
        gitScopes: [{ ...savedSetup.gitScopes[0], branch: 'different-branch' }],
      },
    });
  });
  await openSetup.click();
  await page.getByRole('button', { name: 'Edit checkout 1' }).click();
  const scope = form.getByLabel('Tracked repository and branch');
  await expect(scope).toHaveValue('');
  await expect(scope).toHaveAccessibleDescription(
    'The saved Git source is no longer tracked. Choose a replacement to edit this checkout.',
  );
  await form.getByLabel('Verified checkout path').fill('/synthetic/checkout');
  expect(await scope.evaluate((node: HTMLSelectElement) => node.validity.valueMissing)).toBe(true);
  await scope.selectOption('0');
  await expect(scope).toHaveValue('0');
  await page.getByRole('button', { name: 'Close identity setup' }).click();
  await page.unroute('**/image-updates/reconciliation/identity');

  await openSetup.click();
  await page.getByRole('button', { name: 'Add Swarm cluster' }).click();
  const swarm = page.getByRole('group', { name: 'Verified Swarm cluster' });
  const membership = swarm.getByRole('group', { name: 'Watchers in this cluster' });
  await swarm.getByLabel('Cluster name').fill('fixture-cluster');
  await membership.getByRole('checkbox', { name: 'swarm-node-a' }).check();
  await membership.getByRole('checkbox', { name: longWatcher }).check();
  await expectAccessible(page);
  expect(await swarm.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(
    await swarm.evaluate((node) => node.clientWidth),
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
  const verified = swarm.getByRole('checkbox', {
    name: 'I verified these watchers are in the same Swarm cluster.',
  });
  await verified.check();
  await swarm.getByRole('checkbox', { name: longWatcher }).uncheck();
  await expect(verified).not.toBeChecked();
  await swarm.getByRole('button', { name: 'Preview changes' }).click();
  await expect(page.getByRole('button', { name: 'Save identity rule' })).toHaveCount(0);
  await swarm.getByRole('checkbox', { name: longWatcher }).check();
  await verified.check();
  await swarm.getByRole('button', { name: 'Preview changes' }).click();
  await expect(page.getByRole('button', { name: 'Save identity rule' })).toBeVisible();

  const setup = await (await page.request.get(endpoint + '/identity')).json();
  const draft = {
    expectedRevision: setup.revision,
    expectedRulesRevision: setup.rulesRevision,
    change: { kind: 'checkout', index: 0, value: null },
  };
  const otherPreview = await page.request.post(endpoint + '/identity', { headers, data: draft });
  expect(otherPreview.ok()).toBe(true);
  expect(
    (
      await page.request.put(endpoint, {
        headers,
        data: { ...draft, previewId: (await otherPreview.json()).previewId },
      })
    ).ok(),
  ).toBe(true);
  await page.getByRole('button', { name: 'Save identity rule' }).click();
  const matches = page.getByRole('region', { name: 'WUD matches', exact: true });
  await expect(matches.getByRole('alert')).toContainText('The identity rules changed.');
  await expect(page.getByText('Reloading discards this draft.')).toBeVisible();
  await page.getByRole('button', { name: 'Reload identity setup' }).click();
  await expect(setupHeading).toBeFocused();
  await page.getByRole('button', { name: 'Add Swarm cluster' }).click();
  await swarm.getByLabel('Cluster name').fill('fixture-cluster');
  await swarm.getByRole('checkbox', { name: 'swarm-node-a' }).check();
  await swarm.getByRole('checkbox', { name: longWatcher }).check();
  await swarm
    .getByRole('checkbox', { name: 'I verified these watchers are in the same Swarm cluster.' })
    .check();
  await swarm.getByRole('button', { name: 'Preview changes' }).click();
  await page.getByRole('button', { name: 'Save identity rule' }).click();
  await expect(page.getByText('Identity rule saved.')).toBeVisible();
  const saved = await (await page.request.get(endpoint + '/identity')).json();
  expect(saved.checkouts).toEqual([]);
  expect(saved.clusters).toEqual([{ name: 'fixture-cluster', watchers: ['swarm-node-a', longWatcher] }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()!.width,
  );
});
