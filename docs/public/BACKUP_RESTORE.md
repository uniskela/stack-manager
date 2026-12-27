# Backup, restore and upgrades

A complete backup has two parts that you store **separately**:

1. **The data directory** (`/data` in the container by default): the SQLite database plus local Git clones.
2. **The configuration secrets**: `STACK_MANAGER_ENCRYPTION_KEY` (and `STACK_MANAGER_ENCRYPTION_KEY_VERSION` if set)
   and `STACK_MANAGER_SESSION_SECRET`, kept in your password manager or host secret management — **never** inside the
   data backup archive and **never** in Git.

Without the matching encryption key, a restored database starts but cannot decrypt stored Git tokens, Git webhook
signing secrets, deployment webhook URLs/tokens or What's Up Docker (WUD) tokens. Without the session secret, all
users are signed out (safe to regenerate if needed).

## What is in `/data`

```text
/data/
  stack-manager.sqlite       # users, session digests, workspaces, credential ciphertext, jobs, audit,
                             # webhook delivery ledger, deployment bindings, attempts, routing and WUD state
  stack-manager.sqlite-wal   # write-ahead log while running (absent after a clean stop)
  stack-manager.sqlite-shm
  repos/<connection-id>/     # local clones, including unpushed commits under refs/stack-manager/heads/*
  git-home/                  # isolated HOME for git (re-created automatically)
```

Uncommitted drafts live in `stack-manager.sqlite`. Commits made in the app but not yet pushed live only in `repos/`.
Back up the entire `/data` volume or bind mount, not only the database file.

## Discover your exact persistent storage

Do not guess volume names or host paths before backing up or restoring. Portainer and Compose prefix named volumes
with the stack/project name, and Swarm tasks only see storage on the node where the single replica runs.

### Docker Compose and standalone Portainer containers

Find the running container and inspect both its mounts and `STACK_MANAGER_DATA_DIR`:

```sh
docker ps --format 'table {{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Status}}' | grep -E '^(CONTAINER|.*stack-manager)'

# Replace <container> with the container name or ID from above
docker inspect -f '{{range .Mounts}}{{.Type}}  name={{.Name}}  source={{.Source}}  dest={{.Destination}}  rw={{.RW}}{{"\n"}}{{end}}' <container>
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' <container> | grep '^STACK_MANAGER_DATA_DIR='
```

- If `Type` is `volume`, note the exact `name=` value (for example `stack-manager_stack-manager-data`).
- If `Type` is `bind`, note the exact `source=` host path (for example `/srv/stack-manager/data`).

### Docker Swarm services

SQLite requires a **single replica pinned to one node**. Find that node and inspect the service's mount spec:

```sh
# Find which node is running the active replica
docker service ps --filter desired-state=running <service>

# Inspect the configured mount (named volume or bind mount) and data directory
docker service inspect --format '{{json .Spec.TaskTemplate.ContainerSpec.Mounts}}' <service>
docker service inspect --format '{{range .Spec.TaskTemplate.ContainerSpec.Env}}{{println .}}{{end}}' <service> | grep '^STACK_MANAGER_DATA_DIR='
```

Run the backup and restore commands on the **pinned node** where that volume or bind mount lives.

## Preserve encryption keys and configuration secrets

Before upgrading or migrating hosts, confirm you have a separate, verified copy of:

- `STACK_MANAGER_ENCRYPTION_KEY` (required — 32 random bytes, base64)
- `STACK_MANAGER_ENCRYPTION_KEY_VERSION` (if customised from default `1`)
- `STACK_MANAGER_SESSION_SECRET` (required — ≥ 32 random characters)
- Non-secret runtime configuration you rely on (`STACK_MANAGER_PUBLIC_URL`, `STACK_MANAGER_TRUSTED_PROXY_HOPS`,
  `STACK_MANAGER_ALLOW_PRIVATE_NETWORKS`, `STACK_MANAGER_BIND`, `STACK_MANAGER_PORT`)

Where to check (keep output out of shell history and shared logs):

- **Docker Compose:** your host `.env` file (ensure `chmod 600 .env` and verify it is excluded from Git).
- **Portainer:** Stack **Environment variables** (or stack `.env` editor); record the secrets in your password manager
  rather than exporting them into the data archive.
- **Docker Swarm:** your host secret store / external Docker secrets or stack deployment `.env` file.

Never place `STACK_MANAGER_ENCRYPTION_KEY` inside the `/data` backup archive: keeping ciphertext and key separate
prevents a leaked archive from exposing decrypted credentials.

## Take a consistent backup

SQLite runs in WAL mode. Copying `stack-manager.sqlite` while the app is running, without its `-wal` file or a
coordinated SQLite backup, can produce an inconsistent or corrupted copy.

### Stopped backup (recommended before every upgrade)

A clean stop checkpoints the WAL into `stack-manager.sqlite` and freezes `repos/` in sync with the database.

1. **Stop Stack Manager cleanly** according to your deployment tool:
   - **Docker Compose:**
     ```sh
     docker compose stop stack-manager
     ```
   - **Portainer:** Open the stack or container in Portainer and click **Stop** (or run `docker stop <container>` on
     the host). Do not click **Update the stack / Pull and redeploy** before stopping and backing up, because
     redeploying starts the new image and runs migrations immediately.
   - **Docker Swarm:** Scale the service to zero and wait until no running task remains:
     ```sh
     docker service scale <service>=0
     docker service ps --filter desired-state=running <service>   # wait until empty
     ```

2. **Archive the exact volume or bind mount** discovered in step 1:

   **Named Docker volume** (replace `<volume-name>` with the exact `name=` from `docker inspect`):

   ```sh
   BACKUP_FILE="$PWD/stack-manager-data-$(date +%F-%H%M).tgz"
   docker run --rm -v <volume-name>:/data:ro -v "$PWD":/backup alpine \
     tar -C /data -czf "/backup/$(basename "$BACKUP_FILE")" .
   chmod 600 "$BACKUP_FILE"
   (cd "$(dirname "$BACKUP_FILE")" && sha256sum "$(basename "$BACKUP_FILE")" > "$(basename "$BACKUP_FILE").sha256")
   ```

   **Host bind mount** (replace `/srv/stack-manager/data` with the exact `source=` path):

   ```sh
   BACKUP_FILE="$PWD/stack-manager-data-$(date +%F-%H%M).tgz"
   tar -C /srv/stack-manager/data -czf "$BACKUP_FILE" .
   chmod 600 "$BACKUP_FILE"
   (cd "$(dirname "$BACKUP_FILE")" && sha256sum "$(basename "$BACKUP_FILE")" > "$(basename "$BACKUP_FILE").sha256")
   ```

3. **Verify the backup** (see [Verify your backup](#verify-your-backup)) before starting the container or upgrading.

4. **Start Stack Manager again** (if not immediately upgrading):
   - **Docker Compose:** `docker compose start stack-manager`
   - **Portainer:** Click **Start** on the container/stack.
   - **Docker Swarm:** `docker service scale <service>=1`

### Online backup (routine scheduled backups, no downtime)

For routine backups between upgrades without stopping Stack Manager, SQLite's online `.backup` API creates a
consistent database snapshot while the container continues running.

Because the live database runs in `WAL` mode, the resulting backup copy can retain `WAL` journal mode in its header.
Convert **the backup copy only** (never the live `/data/stack-manager.sqlite`) to `DELETE` journal mode before
running `PRAGMA integrity_check;` and confirming no companion `-wal` or `-shm` files exist beside the backup:

**Host bind mount** (where `sqlite3` is installed on the host):

```sh
umask 077
sqlite3 -cmd ".timeout 10000" /srv/stack-manager/data/stack-manager.sqlite ".backup '/backups/stack-manager.sqlite'"
sqlite3 /backups/stack-manager.sqlite "PRAGMA journal_mode=DELETE;"          # expect: delete
sqlite3 -readonly /backups/stack-manager.sqlite "PRAGMA integrity_check;"    # expect: ok
test ! -e /backups/stack-manager.sqlite-wal && test ! -e /backups/stack-manager.sqlite-shm
tar -C /srv/stack-manager/data -czf /backups/stack-manager-repos.tgz repos
chmod 600 /backups/stack-manager.sqlite /backups/stack-manager-repos.tgz
```

**Named Docker volume (or host without `sqlite3`):** mount the exact volume name discovered above into a disposable
container (`<volume-name>` at `/data` and a `0700` host backup directory at `/out`):

```sh
umask 077
docker run --rm -v <volume-name>:/data -v /backups:/out alpine:3.21 sh -eu -c '
  apk add --no-cache sqlite >/dev/null
  sqlite3 -cmd ".timeout 10000" /data/stack-manager.sqlite ".backup /out/stack-manager.sqlite"
  sqlite3 /out/stack-manager.sqlite "PRAGMA journal_mode=DELETE;"
  sqlite3 -readonly /out/stack-manager.sqlite "PRAGMA integrity_check;"
'
chmod 600 /backups/stack-manager.sqlite
test ! -e /backups/stack-manager.sqlite-wal && test ! -e /backups/stack-manager.sqlite-shm
```

Because `repos/` is archived separately while the app runs, it may be slightly ahead of or behind the database.
**Always prefer a stopped backup before an upgrade.**

Backups contain credential ciphertext and session digests. Keep archives `chmod 600` and treat them as sensitive.

## Verify your backup

Verify every pre-upgrade backup before pulling a newer image:

```sh
# 1. Verify archive checksum and contents (run from the directory containing both files)
(cd "$(dirname "$BACKUP_FILE")" && sha256sum -c "$(basename "$BACKUP_FILE").sha256")
tar -tzf "$BACKUP_FILE" | head -n 30
# Confirm ./stack-manager.sqlite and ./repos/ are listed.
# After a clean stop, stack-manager.sqlite-wal should normally be absent or empty.

# 2. Extract the database to a private temporary directory and run PRAGMA integrity_check
TMP_VERIFY="$(mktemp -d)"
chmod 700 "$TMP_VERIFY"
tar -C "$TMP_VERIFY" -xzf "$BACKUP_FILE" ./stack-manager.sqlite

# If sqlite3 is installed on the host:
sqlite3 -readonly "$TMP_VERIFY/stack-manager.sqlite" "PRAGMA integrity_check;"   # expect: ok

# Or using Node 24's built-in node:sqlite inside a disposable container (no host sqlite3 needed):
# docker run --rm -v "$TMP_VERIFY":/check:ro node:24-bookworm-slim \
#   node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync("/check/stack-manager.sqlite",{readOnly:true});console.log(db.prepare("PRAGMA integrity_check").get());'

rm -rf "$TMP_VERIFY"
```

Do not proceed with an upgrade if `PRAGMA integrity_check` returns anything other than `ok`.

## Safe upgrade workflow

Always pin an explicit immutable release tag (for example `0.11.0`, not floating `latest`) so upgrades and database
migrations happen only after you have taken and verified a backup.

1. Read the [release notes](https://github.com/uniskela/stack-manager/releases) for every release between your current
   version and the target version.
2. Confirm your secrets are preserved separately and complete a **stopped, verified backup** (steps 1–4 above).
3. Deploy the target pinned image:
   - **Docker Compose:**
     Update `STACK_MANAGER_VERSION` in `.env` (for example `STACK_MANAGER_VERSION=0.11.0`), then:
     ```sh
     docker compose pull stack-manager
     docker compose up -d stack-manager
     docker compose ps
     ```
   - **Portainer:**
     With the stack/container already stopped and backed up, edit the stack or container to set the pinned image tag
     (for example `ghcr.io/uniskela/stack-manager:0.11.0`), keep all existing environment variables and volume/bind
     mounts intact, and redeploy/start.
   - **Docker Swarm:**
     Ensure your stack file keeps `deploy.replicas: 1`, a node placement constraint for the volume's host, and
     `deploy.update_config.order: stop-first` (never `start-first`, which starts a second container against the same
     SQLite database). Update the pinned image tag in the stack YAML and redeploy (`docker stack deploy -c <stack.yml> <stack>`),
     or update the stopped service and scale back to 1:
     ```sh
     docker service update --image ghcr.io/uniskela/stack-manager:0.11.0 <service>
     docker service scale <service>=1
     ```
4. **Verify after upgrade:**
   - Confirm container health reports `healthy` and `GET /api/health` returns `{"status":"ok"}`.
   - Sign in, confirm workspaces and stacks load, and run **Fetch now** on a connected repository to verify stored Git
     credentials decrypt cleanly.
   - If WUD is configured, confirm WUD matches load cleanly.

## Restore

1. **Stop Stack Manager cleanly** (Compose `stop`, Portainer **Stop**, or Swarm `scale <service>=0`).
2. **Restore into a clean, empty volume or directory.**
   Never extract a backup over an existing data directory: leftover `stack-manager.sqlite-wal` or `-shm` files from a
   newer database can corrupt the restored database on start. Move the old volume or directory aside first.

   **Named Docker volume:**

   ```sh
   # Create a fresh empty volume (or remove/rename the old volume after confirming it is no longer needed)
   docker volume create <volume-name>
   docker run --rm -v <volume-name>:/data -v "$PWD":/backup:ro alpine \
     sh -c 'tar -C /data -xzpf "/backup/<backup-file.tgz>" --numeric-owner && chown -R 1000:1000 /data && chmod 700 /data && chmod 600 /data/stack-manager.sqlite'
   ```

   **Host bind mount:**

   ```sh
   mv /srv/stack-manager/data "/srv/stack-manager/data.before-restore-$(date +%F-%H%M)"
   mkdir -p /srv/stack-manager/data
   tar -C /srv/stack-manager/data -xzpf "<backup-file.tgz>" --numeric-owner
   chown -R 1000:1000 /srv/stack-manager/data
   chmod 700 /srv/stack-manager/data
   chmod 600 /srv/stack-manager/data/stack-manager.sqlite
   ```

   The container runs as `node` (uid/gid `1000`). `--numeric-owner` and `chown -R 1000:1000` ensure the app can open
   the database and Git clones under `read_only: true`.
3. Configure the **same** `STACK_MANAGER_ENCRYPTION_KEY` (and key version) that was active when the backup was taken.
4. Pin the **application version that created the backup** (or a newer version if intentionally migrating forward).
   Never run an older version against a database migrated by a newer release.
5. Start Stack Manager, confirm `GET /api/health` returns `{"status":"ok"}`, sign in, and click **Fetch now** on each
   repository to verify clone credentials decrypt and work.

## Rolling back an upgrade

Database migrations run automatically on startup and **only move forward** — there are no down migrations.

- **Never point an older image at a migrated database**, even if it appears to start. Newer tables, columns and queued
  jobs remain in SQLite without the code that understands them (for example, queued deployment requests from a newer
  release can stay dormant and fire unexpectedly later).
- **To roll back an upgrade:**
  1. Stop Stack Manager (or scale Swarm service to `0`).
  2. If rolling back from a **security release** (such as `v0.11.0`), restrict network access (VPN/LAN allowlist or
     reverse-proxy authentication on every path) **before** starting the older image so you do not re-expose patched
     vulnerabilities.
  3. If automatic deployment was enabled, inspect your deployment receivers (Portainer, generic endpoints) for any
     requests sent after the backup — restoring SQLite cannot undo requests already delivered.
  4. Restore your **pre-upgrade** backup into an **empty** volume/directory (see [Restore](#restore)), keep the matching encryption
     key, pin the previous release tag, and start Stack Manager.

### Restoring an older replay and routing ledger

Since `v0.6.0`, Stack Manager records accepted Git webhook deliveries, routing decisions and deployment requests.
Restoring an older backup restores that older ledger:

- Forge redeliveries of pushes received after the backup are no longer recognised as duplicates and can be fetched and,
  for opted-in stacks, routed again.
- Deployment requests sent after the backup are not undone and will not appear in history.

After restoring a backup older than your last deployments, keep automatic deployment **off** (or disable forge
webhooks) until you have inspected the receivers. Re-enabling and saving automatic settings establishes a new baseline
at the current fetched commit.

## Failure modes

| Situation | Result |
| --- | --- |
| Encryption key missing, empty or placeholder | The server refuses to start (`invalid configuration; refusing to start`). |
| Database restored with a different encryption key | The server starts, but stored credentials fail to decrypt: fetches fail, signed Git webhooks return 401 and deployment/WUD requests fail before sending. Restore the matching key. |
| Encryption key restored, database empty or missing | Fresh first-run setup; previous workspaces and credentials are gone. |
| Stale `-wal`/`-shm` left in target directory during restore | SQLite may apply mismatched WAL frames or report corruption. Always restore into an empty volume or directory. |
| Wrong ownership on bind mount (not uid/gid `1000`) | Startup fails with permission denied when opening `/data/stack-manager.sqlite`. Run `chown -R 1000:1000` on the data directory. |
| Two containers/replicas share one SQLite volume (e.g. Swarm `start-first` or `replicas > 1`) | SQLite lock errors or database corruption. Always use `replicas: 1` and `order: stop-first`. |
| `repos/` missing | Clones are re-created on the next fetch, but unpushed in-app commits are lost. |

## What never belongs in Git

- The `/data` volume or any backup archive
- `STACK_MANAGER_ENCRYPTION_KEY`, `STACK_MANAGER_SESSION_SECRET`, `.env` files or Portainer/Swarm secret exports
- Decrypted credential material
