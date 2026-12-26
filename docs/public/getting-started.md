# Getting started

This guide assumes stack-manager is running (see [Installation](installation.md)).

## 1. Create the admin account

Open the app. The first visit starts setup:

1. Choose an admin username and a password of at least 12 characters. If you set `STACK_MANAGER_SETUP_TOKEN`, enter it
   here as well.
2. Create a **workspace**. A workspace usually matches one Compose estate, such as "Homelab" or "Production".
3. Connect your first repository (next step).

Setup can only happen once. After that, `/setup` redirects to sign-in.

After sign-in, the sidebar lists **Dashboard**, **Stacks**, **Repositories** and **Settings** (in that order). The
**Dashboard** is your workspace home. It opens with one suggested next step, such as fixing a failed fetch,
comparing drafts that changed upstream or reviewing open drafts, with a button that goes straight there. Below it
are repository and stack counts, open drafts, sync errors and the most recent Git sync attempt. **Needs attention** groups outdated drafts by stack and highlights
failed repository fetches; ordinary drafts appear separately under **Work in progress**. Recent activity shows up
to five meaningful events with a link to the full audit log in **Settings → Activity**. Successful routine
routing evaluations and skips are hidden from this feed; failures remain visible. A single-repository
workspace can request **Fetch now** from its dashboard without triggering deployments. These statuses describe
Git source state, **not** container health. **Settings** has **General**, **Credentials**, **WUD**, **Activity** and
**Account** tabs for workspace options,
saved tokens, the audit log, your Git author identity, password and sessions.

## 2. Connect a repository

stack-manager works with GitHub, Gitea and Forgejo over HTTPS.

1. Create an access token on your Git server for the repository. Read access is enough to browse and draft; write
   access is needed to push commits from the **Changes** tab.
2. In stack-manager, choose **Connect repository** and fill in:
   - **Git provider** and the **HTTPS clone URL**. Never put the token in the URL.
   - **Access token** (or a saved credential), plus a **username** only if your server requires one with the token.
3. Choose **Test connection**, then pick the **default branch** from the branches it found.
4. Choose **Connect repository**. The token is encrypted before it is stored, and the first **fetch** starts in the
   background.

A self-hosted Gitea or Forgejo on your LAN needs `STACK_MANAGER_ALLOW_PRIVATE_NETWORKS=true`. Loopback and cloud
metadata addresses are always blocked.

The repository overview shows **Last sync attempt**, **Last fetched** (successful fetch), **Last revision change
observed**, and **Last sync failure** separately. A failed sync shows its error and whether the worker is retrying.
Changing repository settings preserves synchronization history and does not cancel queued retries.

## 3. Add stacks

Every folder that contains a Compose file (`compose.yaml`, `compose.yml`, `docker-compose.yaml` or
`docker-compose.yml`) becomes a stack. By default this happens automatically after each fetch, so new stacks you
commit show up without any clicks. Folders named `node_modules`, `vendor`, `dist`, `build` or CI folders such as
`.github` are skipped. Adding a stack never changes your repository, and a folder that disappears keeps its stack
until you remove it.

To choose stacks yourself, turn off **Add new stacks automatically** on the repository page. The page then lists the
folders (25 per page, with a filter for large repositories), and you can **Add all** at once, tick individual folders
and rename them, or add a folder by path.

Each stack is a folder plus its Compose file, so one repository can hold many stacks. See
[Stack discovery](STACK_DISCOVERY.md) for the rules.

## 4. Work on a stack

### Find a stack

The **Stacks** page lists every stack by repository, then by the folder that contains it (`apps/media`,
`services/auth`). Numbers sort the way you'd read them, so `3-network` comes before `10-core`. Each repository shows
its stack and draft counts, plus a status if its last fetch failed or it hasn't been fetched yet.

- **Search** matches stack names, repository names and paths. Every word must match (`media plex`). Press `/` to jump
  to the search box, Esc to clear it, and ↓ to move into the list; ↑ and ↓ then move between groups and stacks.
- **Filters** narrow the list to stacks **with drafts**, stacks whose repository **needs attention**, or one
  repository.
- **Sort** by name, path or most drafts. **Group** by folder (the default), by repository only, or not at all.
- **Expand all** and **Collapse all** open or fold every repository. Collapsed groups stay that way while you browse
  and open again whenever a search or filter is active, so nothing is hidden.

The search, filters, sort and grouping are kept in the page address, so Back, reload and a shared link show the same
list. On a phone they sit behind **Filters**.

Inside a stack, the breadcrumb (**Stacks › repository › stack**) takes you back to the list as you left it, and
**Switch stack** jumps to another stack in the same repository without leaving the tab you're on.

### Stack tabs

Each stack has these tabs:

| Tab | What it's for |
| --- | --- |
| **Editor** | Browse files in the explorer, open them in tabs and edit with syntax highlighting. Compose files are validated as you type and issues appear in the problems panel. **Save draft** (Ctrl+S / ⌘S) keeps your edit on the server. |
| **Docs** | Read the stack's Markdown files rendered (README first), follow links between them and edit them as drafts. |
| **Environment** | Variables the Compose file references, whether `.env.example` documents them, env files it expects, and values that look like hard-coded secrets. Values are never shown. |
| **Image updates** | List images in the fetched Compose file and see available updates reported by WUD. |
| **Changes** | Every draft as a line-by-line diff against the fetched commit. Select files, commit with your Account Git identity, and push when ready. Discard drafts you don't want. |
| **History** | Commits that touched this stack, as of the last fetch. Open a commit to see what changed in this stack's files. |
| **Deployment** | Configure the deployment webhook, preview and opt into routing rules, deploy manually and inspect attempts or routing decisions. |
| **Settings** | Rename the stack, change its Compose file or remove it (files and drafts are kept). |

Files that look like secrets (`.env`, private keys, certificates, anything in a `secrets/` folder) are listed but
can't be opened or edited.

### Plan image updates

On a stack’s **Image updates** tab, open **Image update setup guide** to connect WUD, match the running Compose project, and see where to review the update. You can use manual tags without connecting WUD.

1. Choose **Review image updates** on the dashboard or **Image updates** in the workspace navigation. **Git tag suggestions** counts Git services with a WUD tag to review. Expand the WUD observation report to see what WUD reported per container, including digest-only rebuilds, unusable rows and containers outside the linked Git stacks. Multiple replicas can contribute to one Git suggestion. **Services in linked stacks** includes services without WUD observations, and **Stacks needing attention** lists unlinked stacks, missing services and source files that need checking.
2. Open **Choose WUD suggestions** to select one, several, or all available tags. Choose **Review … WUD suggestions** to preview the selection (up to 24 updates at a time). Eligible changes in the same repository share one PR, including changes to different stacks. Each repository gets its own diff. To enter your own tag, open **Enter an image tag manually**, pick a service, and choose **Add tag to review**. You can combine manual and suggested tags in one batch.
3. To change a suggestion, open **Edit selected tags**. Expand **Release notes (optional)** to supply a public HTTPS link for an image. Choose a page that covers the tag saved in Git and the suggested or entered tag. Stack Manager shows relevant excerpts and flags incomplete evidence for review.
4. After editing a tag or link, choose **Review proposed updates** to refresh the preview. For a Gitea repository with linked update groups, review all changed files and choose **Create update pull request**. Use **Create draft pull request** when the update needs more review.
5. For Compose-only updates, choose **Save selected drafts**, then open **Changes** to inspect and commit them. On a credentialed Gitea repository, **Preview as one PR per repository** lets you review and publish the same selection as a PR.

For automatic suggestions, create an API token with the `read` scope in WUD 9.9. Enter the HTTPS base URL and token under **Settings → WUD** and choose **Test and save**. Stack Manager reads WUD's stored results every 15 minutes with the worker enabled. **Refresh from WUD** reads those results on demand, and WUD checks registries on its own schedule.

Under **Image updates → WUD matches**, choose **Run reconciliation report** to check the whole workspace. Reports also run when you connect WUD, after successful refreshes, and when Git sync changes tracked inputs. The report explains likely matches, unresolved choices and saved matches that need attention. It can identify Swarm stacks using Docker labels that WUD already collects. Running a report preserves saved mappings and Git files.

When several stacks share a verified Git checkout, choose **Set up deployment identity → Add shared checkout**. Select the watcher and tracked Git source, then enter the absolute checkout path from your deployment records. Use **Add Swarm cluster** for watchers you have verified are in the same cluster. **Preview changes** shows how the current report would change before you save the rule. The report groups open cases by what you can check next. Swarm matches remain advisory.

For Portainer-managed Git stacks, you can optionally configure **Portainer workspace identity (report-only)** under **Settings → WUD**. Stack Manager sends bounded HTTPS `GET` requests to read Portainer's stack records and corroborate observed Docker container IDs (and Swarm manager node membership for advisory Swarm visibility) without requiring individual manual checkout rules. Portainer API tokens inherit the full permissions of the account that created them and are not independently read-only scoped: on Portainer Business Edition, create a dedicated Read-only user or Helpdesk account for this token; Portainer Community Edition has no read-only role and a Standard User token can still modify resources in environments that account can access, so scope its environments narrowly or treat an Administrator token as privileged. Derived Portainer claims are stored separately from manual rules, expire or invalidate when the Portainer connection, WUD snapshot or tracked Git scope changes, and stay report-only — they preserve existing confirmed bindings, suppressions and manual rules, and do not enter the Compose mapping pilot.

Under **WUD matches → Compose mapping pilot**, preview a one-time batch for a verified shared checkout. Have an independent reviewer check the deployments against your deployed-state records first, because a preview lasts at most 10 minutes and ends sooner if WUD refreshes or Git changes. The reviewer then compares the preview with those records and returns a receipt such as `{"reference":"<UUID>","pairIds":["<match ID>"]}`, naming their evidence record and only the matches they verified. Stack Manager checks that the IDs belong to the current preview. It can’t check who reviewed them or their evidence, so keep that evidence outside the app. Approval applies once. Confirm each resulting match before it can suggest Git tag changes. **Stop pilot** cancels a queued batch and keeps reports running. **Review rollback** shows the unchanged pilot matches you can remove while preserving confirmations, edits and intentional unlinks. Before you [roll back an upgrade](BACKUP_RESTORE.md#rolling-back-an-upgrade), confirm or roll back every pilot match, since earlier versions don’t hold unconfirmed ones out of image updates. Swarm matches remain advisory.

Use **Find Compose matches to confirm** to explicitly save Compose matches. For an individual stack, **Find WUD matches** lets you confirm a Docker host and Compose project. WUD calls each host a watcher. Edit a saved match from the stack’s setup guide after confirming that it still points to the intended deployment.

Rotating a token keeps the connection identity. Changing the endpoint or disconnecting and reconnecting keeps your saved choices and places them on hold for review. If you replace the WUD instance at the same URL, open **Replacing the WUD instance?** in **Settings → WUD** and select the new connection identity before saving. If WUD refuses a token, replace it with a read token. For other connection failures, check that Stack Manager can reach the WUD HTTPS URL.

When WUD reports an update without its last registry scan time, the planner asks you to acknowledge that the scan time is unavailable before staging. Results from an old or failed Stack Manager refresh need a new read from WUD.

#### Repository image update policy

Commit `.stack-manager/image-updates.json` at the root of a repository to configure the planning workflow. The app uses the policy from the same fetched commit as the Compose file.

```json
{
  "version": 1,
  "sources": { "manual": true, "wud": false },
  "missingEvidence": "review",
  "riskSignals": "review",
  "exclude": [{ "path": "apps/wiki/compose.yaml", "service": "database" }],
  "changelogs": { "nginx": "https://nginx.org/en/CHANGES" },
  "serviceChangelogs": [
    { "path": "apps/wiki/compose.yaml", "service": "web", "url": "https://example.org/releases/{{target}}" }
  ]
}
```

Both sources are enabled by default. Set `missingEvidence` or `riskSignals` to `block` to exclude those updates from staging. An exclusion without `service` covers the entire Compose file. Manual updates respect `wud.watch=false` by default. A repository can set `respectWudOptOut` to `false` for manual updates, while WUD suggestions always respect the label.

An entered link takes precedence over the service or image link in Git, followed by a WUD-provided link when available. Link paths can contain `{{current}}` and `{{target}}`.

#### Linked updates and automatic pull requests

For a Gitea repository with a write-capable token, `docs/wud-update-groups.json`, and both TechStack documents,
Stack Manager reads the groups from Git and shows one diff for Compose, the linked files, and the matching
entries in `docs/TechStack.md` and `docs/TechStack.json`. Select every member together when the policy requires it.
Stack Manager brings stale documentation tags up to date when it can identify the service and image. If a Markdown section or service entry is missing, ambiguous, or uses free text for the version, the preview and draft pull request name the service to check before merging. Other matched entries in the batch still update.
Stack Manager puts the reviewed changes in one commit on a proposal branch. Git stays the source of truth
and the tracked branch can keep its normal review and deployment rules.

Open **Image updates → Update pull requests** to see Gitea’s checks. **Merge update** is available
for a ready proposal after its current commit passes checks. Gitea still enforces the repository’s review and
branch protections. Draft pull requests need review and must be marked ready in Gitea first.

If another image-update PR blocks publication, open the existing PR and compare its changes with the preview. **Supersede PR** creates the reviewed replacement, then closes the confirmed predecessor. Include every update you want to keep. The option is available for a single matching same-repository WUD proposal, including recognized legacy update branches.

If a merge leaves a Stack Manager proposal in conflict, choose **Rebase update**. Review the new head and its checks before merging. If Gitea reports overlapping edits, fetch the latest tracked branch, preview the desired updates again, and supersede the conflicted PR with the freshly generated diff.

Use `"automation": { "mode": "report" }` in `.stack-manager/image-updates.json` to check candidates after
each WUD refresh and record the result in **Activity**. After comparing with your existing update job, set
`"mode": "publish"` and provide an `author` with `name` and `email` in that object. Ready updates can then
create a Gitea pull request on each refresh. Updates with missing evidence or compatibility warnings stay
in **Image updates** for review. Stack Manager reuses an identical open proposal and waits when the
repository already has another open update pull request.

**Preview only** remains available for linked repositories that use an external workflow. **Open setup guide**
links to that workflow and its pull requests.

### Drafts

Drafts are stored in stack-manager's database. After a fetch, drafts whose contents match the fetched files are
cleared. If a fetched file has changed since you started a draft and the draft still differs from the file, the
editor marks it **Changed upstream** and blocks committing it. To keep your edit, copy what you need, discard the
outdated draft and apply your edit to the current version.

## 5. Commit and push

1. Set your **Git identity** (name and email) under **Settings → Account**. Commits use exactly this identity.
2. Open the stack's **Changes** tab, or the repository's **Changes** tab for every draft in the repository. A count
   on the tab and a badge in the stack header show when drafts are waiting.
3. Review each diff. Untick any draft you want to leave out of this commit.
4. Fix any **errors** the validation shows (they always block the commit). If there are **warnings**, such as a value
   that looks like a hard-coded secret, review them and tick **Commit despite warnings**.
5. Write a commit message, then choose **Commit**, or **Commit & Push** to send it to your Git server straight away.
   Pushing needs a token with write access.
6. After pushing, Stack Manager queues a background fetch. When it finishes, the open **Changes** tab refreshes
   automatically and clears drafts that match the fetched files. The commit appears on the stack's **History**
   tab. Choose **Fetch now** to retry or clear matching drafts left over from an earlier version.

Stack Manager pushes only to the repository's tracked branch and **never force pushes**. If someone else pushed
first, you'll see *"The remote branch changed since your copy was last updated."* Nothing is overwritten, and your
drafts and any local commit are kept. If you hadn't committed yet, fetch, review your drafts and commit again. If
you already have a local commit that wasn't pushed, follow
[Recovering an unpushed local commit](GIT_WORKFLOW.md#recovering-an-unpushed-local-commit) instead. A failed or
refused push never discards your work either. See [Git workflow](GIT_WORKFLOW.md) for what each message means.

## 6. Files outside stacks

Not everything lives in a stack folder: a root `README.md`, a `docs/` folder or a shared `.env.example` belong to the
whole repository. The repository page has tabs for them:

| Tab | What it's for |
| --- | --- |
| **Overview** | Fetch status, stacks, branches and the credential. |
| **Files** | The whole repository in the same editor as a stack, with the same draft and secret-file rules. |
| **Docs** | Every Markdown file in the repository, grouped by folder, rendered and editable as drafts. |
| **Changes** | Every draft in the repository, including the ones made inside stacks, with the same commit and push controls. |

## 7. Keep it up to date

Stack Manager checks your repository automatically every 15 minutes by default while its job worker runs. You can
open the repository **Overview → Automatic fetching**, turn **Automatically check for changes** on or off,
and choose a check interval. Presets and custom whole-minute intervals from 5 to 1440 are supported. Choose
**Use server default** and **Save settings** to clear an override and inherit the current server interval.
The saved effective policy shows what will actually run; failed saves keep your edits available to retry.

The server administrator's worker and automatic-fetch switches take precedence over repository settings.
When either is off, the interface explains that saved repository settings cannot enable scheduled checks.
Policy changes apply on the next one-minute scheduler tick, using the existing fetch/attempt/failure timestamps;
shortening an interval can make a repository due immediately, while extending it postpones the next check.
Disabling a repository stops new scheduled jobs. Pending/running jobs, their retries and durable post-push
refreshes continue. **Fetch now** and **Test connection** remain available independently of scheduled policy;
with the worker disabled, requested fetch jobs wait until the worker is enabled again.
Fetching alone does not authorize deployment or indicate that a stack is healthy.
The editor, docs and environment views read from the fetched commit plus your drafts. History lists only commits
in the fetched repository; drafts and unpushed commits don't appear there. Fetching never changes or deletes drafts.

## Optional Git push webhooks

Repository Overview → **Git webhooks** accepts signed GitHub, Gitea and Forgejo push deliveries.
Configure a separate encrypted signing secret and POST JSON webhook in the forge. Verified pushes
queue a source fetch and authorize routing only for stacks that explicitly enable automatic deployment.
Polling remains available; fetching alone does not authorize deployment or verify container health.
See [Git push webhooks](GIT_WEBHOOKS.md) for HTTPS, proxy, signature, rotation and recovery instructions.

## Optional deployment webhooks

Open an explicitly registered stack’s **Deployment** tab to save a Portainer or generic HTTPS webhook.
The complete URL and optional bearer token are encrypted and masked after saving. **Deploy now** requires
a deliberate confirmation and records queued, running, accepted, rejected or unknown outcomes. Acceptance
is not container health. Automatic deployment defaults to off. To opt in, configure a signed Git webhook,
fetch successfully, review the routing rules and select **Deploy automatically after verified Git pushes**.
Saving establishes the current fetched HEAD as a baseline; old history never deploys. Only corresponding
signed tracked-branch forge pushes authorize automatic requests; Fetch now, polling and in-app pushes alone
only fetch. Use **Preview routing** to check sample paths without saving or sending a request.
A later push during an active deployment is saved as blocked for manual action. An unknown outcome holds
automation: inspect the receiver, then deliberately use **Deploy now** to resume. Saving does not clear the hold.
Private homelab destinations require the existing operator network opt-in; TLS verification stays enabled.
See [Deployment webhooks](DEPLOYMENT_WEBHOOKS.md) for setup, request contracts, rotation, uncertainty,
network security, migrations, backups and rollback.
