# WUD automatic reconciliation

P1 will discover and revalidate deployment associations automatically using the observation accounting and
workspace action from P0. The first implementation runs in report-only mode. A subsequent approval may
enable automatic writes for newly discovered, unambiguous mappings. Changing a confirmed target requires
an explicit operator decision. Report-only reconciliation and automatic image publication have independent
controls. [Product boundary](../../public/PRODUCT.md) · [Existing WUD plan](2026-11-23-wud-image-updates.md)

## Identity and persistence

Use separate identifiers for the active WUD connection, each accepted snapshot, the runtime deployment target
and the tracked source stack. Keep one active WUD connection per workspace and one active target per stack.

| Record | Identity and lifecycle |
| --- | --- |
| Connection | A durable source ID represents one enrollment at a canonical HTTPS endpoint, including its base path. Keep it during an explicit token rotation against the same endpoint. Generate a new ID when the endpoint changes, the integration is disconnected and reconnected, or the operator declares replacement at the same URL. Keep the existing configuration revision to fence in-flight reads. The WUD URL and watcher names alone cannot prove that a server behind a reverse proxy has remained the same. |
| Snapshot | Assign an opaque ID on each accepted successful refresh. Persist the snapshot and accounting together. Record refresh failures separately and keep the prior success available for diagnostics. Preserve the existing freshness requirements for candidate use. |
| Target | Key a deployment by connection source ID, orchestrator kind, scoped watcher or verified cluster identity, and exact project or stack namespace. Treat container IDs, task IDs, Docker service IDs and display names as observations. Keep IDs and names bounded and case-preserving. A name reused on another watcher, orchestrator or connection identifies a different target. |
| Source | Use the existing stack ID and its repository connection, tracked branch and exact committed Compose path. Pin the inspected Git head and blob for the decision. Mark material changes to the tracked repository, branch or Compose scope for revalidation. Re-evaluate ordinary commit changes against the saved link. |
| Binding | Record target identity, binding revision, provenance, and confirmation time or actor when known. Persist link health separately from the saved choice. A database uniqueness check prevents a scoped target from being assigned to two stacks. Keep a durable suppression for explicit unlink or ignore so the next run respects it. |

Maintain a mapping when observations disappear, the WUD scan fails, or tasks are replaced. Show a reason
such as **Target not observed**, **Connection replaced**, **Source scope changed** or **Conflicting metadata**.
Hold update candidates when the identity is uncertain. A reappearance in the original verified scope can restore
health automatically. Changed endpoint or watcher scope requires an explicit choice. Treat an unannounced
replacement at the same URL as a known limitation unless verified provider identity evidence detects it.
[Existing WUD persistence](../../../src/server/persistence/sqlite/wud.ts)

## Host-aware matching

Build candidate edges between tracked stacks and normalized runtime targets. Read source through the
existing Git-backed source service. Index named services and canonical image repositories to narrow candidates.
Evaluate evidence independently of installed tag, digest, WUD registry check result or the presence of an update.
A runtime tag mismatch, partial service coverage or stale registry timestamp can restrict eligibility for an
update while an independently verified deployment identity remains valid. Do not treat absent data from a
partial snapshot as evidence for a different target.

| Evidence | Decision |
| --- | --- |
| A verified destination maps the runtime server or cluster and exact project to the tracked stack. Named services and canonical image repositories corroborate it. | Predict an automatic link if the target and source are uniquely resolved and no evidence conflicts. |
| A connection- and watcher-scoped checkout root is tied to a specific repository and branch by an operator or trusted provider mapping. A reported Compose config path translates to the exact tracked blob path and named services and image repositories corroborate it. | Apply the same automatic-link rule. A shared root, unmatched override file, or unclear translation requires review. |
| Exact project name, source folder name, service/image overlap, WUD grouping, or a conventional task name is available without a verified destination or checkout mapping. | Show candidates for human confirmation. A single remaining weak match still requires confirmation. |
| Multiple targets or source stacks remain plausible, identity fields disagree, or the only strong target is claimed or suppressed. | Explain the conflict and withhold automatic linking. Retain existing confirmed choices. |

Use deterministic evidence rules with explicit vetoes. Avoid making a globally ambiguous graph appear unique by
eliminating candidates with version drift, choosing the first candidate, or using a maximum matching as a
tie-breaker. Keep conflict checks against the complete candidate set. Only dismiss a competing claim when
independent source or deployment evidence rules it out. A generic deploy webhook URL carries a credential
and does not identify a runtime destination. Keep any destination metadata in a typed, non-secret field.
[Stack source identity](../../../src/server/domain/stack.ts) · [Deployment binding](../../../src/server/domain/deployment.ts)

Treat labels and paths from WUD as untrusted evidence. Accept only a bounded set of metadata fields. Translate a
config path lexically under a configured, exact segment-boundary checkout root. Reject control characters,
traversals, ambiguous lists and mismatched path conventions. Verify that translated paths are tracked Git
objects at the inspected head. Avoid filesystem or network lookups using reported paths and never execute
repository content. Keep raw host paths, labels, provider errors and credentials out of client payloads, job
payloads and audit logs. Where several deployments share an established destination scope, allow a single
workspace-level confirmation of that scope to avoid per-stack data entry. [Path handling](../../../src/shared/source/paths.ts)

## Swarm and Dokploy

WUD 9.10.1 preserves Docker container labels on its read API. Collect the Compose project and service fields
and the Swarm `com.docker.stack.namespace`, `com.docker.swarm.service.name` and
`com.docker.swarm.service.id` fields. Where the exact namespace prefix and service name agree, strip the single
verified namespace and separator to derive the source service key. Preserve underscores within either name.
Check that the resulting key exists in Git. Incomplete or contradictory labels are diagnostic evidence.
Service IDs can corroborate a known service or group tasks within an established scope. IDs can change on
recreation and do not provide a durable cluster ID. Group cross-watcher replicas only when a verified
cluster association covers those watchers. Without it, keep distinct watcher-scoped candidates. Support
standalone Swarm services without a stack namespace only as unresolved observations until an explicit,
verified destination identifies one. Use labels already on the task and require no deployment changes.
[WUD label forwarding](https://github.com/getwud/wud/blob/9.10.1/app/watchers/providers/docker/Docker.ts#L2638) ·
[Docker stack labels](https://github.com/docker/cli/blob/v28.5.2/cli/compose/convert/service.go#L118) ·
[Engine task labels](https://github.com/moby/moby/blob/v28.5.2/daemon/cluster/executor/container/container.go#L231)

First qualify Compose and Swarm using sanitised WUD fixtures. Consider Dokploy only if a reviewed sample
still leaves Git-backed deployments without sufficient identity evidence. Dokploy's default Compose and
Stack commands use `appName` as the deployment name, while custom commands can change it. A narrowly
scoped read integration could corroborate app identity, deployment mode, server, repository, branch and
Compose path. Qualify the deployed version and credential scope and project only those fields. Raw templates
and image-only deployments without tracked Compose source remain visible with an explanation.
[Dokploy commands](https://github.com/dokploy/dokploy/blob/canary/packages/server/src/utils/builders/compose.ts#L152) ·
[Dokploy Compose API](https://docs.dokploy.com/docs/api/compose)

## Reconciliation runs and update isolation

1. **Request a run.** Schedule after initial connection and each accepted refresh. Use the same service for
   the workspace action and for Git sync that changes tracked inputs. A fresh stored snapshot supports a manual
   run without a WUD network call. If a fresh read is needed, request an observation-only refresh and resume
   reconciliation on success. Keep connection recovery visible if that read fails.
2. **Make the request durable.** Reuse persisted jobs and queue in the same transaction as the accepted
   snapshot or durable request marker. Coalesce requests per workspace and connection. A newer input arriving
   while a worker runs must leave one follow-up pending. Pass only IDs in job payloads. A reconciliation
   failure is distinct from a WUD fetch failure.
3. **Evaluate one input set.** Capture the connection revision, accepted snapshot ID, workspace source and
   binding revisions, and Git heads used by the decision. Produce a run summary and compact reason codes with
   the current stack choices. If inputs changed before commit, supersede the result and retry the latest
   inputs. Recompute competing claims when another stack's source, binding or suppression changes because
   these can invalidate an otherwise unchanged stack's uniqueness.
4. **Keep reports advisory.** Report-only can persist run summaries and health or present a choice. It cannot
   insert, replace or remove a binding on its own. Allow explicit confirmation through the existing
   authenticated API path, using conditional writes against the current snapshot, source and target claims.
   A future approved automatic mode may insert a new high-confidence binding atomically, with the same
   checks and a redacted audit event. Use unique constraints and a conditional insert so a retry does not
   double-write or override a concurrent manual selection.
5. **Separate proposal eligibility.** Build the actionable update inventory from active saved bindings.
   Keep predicted links and their would-be updates in the report. The existing refresh handler may run a
   separate opt-in publication workflow for already eligible saved mappings. Connection setup, a
   manual reconciliation or its observation-only refresh must not invoke that workflow. Even after approval
   to auto-link, keep newly automatic mappings out of scheduled publication until the operator explicitly
   allows that scope. Manual review can use a validated active link.
6. **Recheck the update when it matters.** After identity is established, apply existing checks for exact
   installed/version or comparable digest baseline, replica disagreement, drift, freshness, explicit tag,
   newer tag, source exclusions, compatibility and policy. Same-tag rebuilds and upstream-image mismatches
   may be informational. Bind reviewed WUD candidates to their verified target and binding revision. Stage
   and publish must check that identity and the current candidate alongside existing Git commit and blob
   checks. A different deployment suggesting the same tag cannot validate an earlier preview. Preserve the
   current policy checks, draft conflict handling, conditional publication, and deploy routing.

[Persisted jobs](../adr/0002-persisted-jobs.md) · [Current refresh handler](../../../src/server/container.ts) ·
[Image update staging and publication checks](../../../src/server/application/image-update-staging-service.ts)

## Implementation sequence

1. Introduce the snapshot ID, connection source ID and binding provenance through the existing WUD
   repository port. Add atomic request insertion using the queue's prepared-job input. Keep I/O in the
   current adapter and application services and put deterministic identity evaluation in a pure module.
2. Extend P0's normalized snapshot with typed Compose and Swarm identity evidence. Implement the source
   inventory and resolver against fixtures before wiring job triggers. Return proposed choices and reasons
   even when an image cannot produce an update.
3. Wire the persisted report to the existing workspace and stack reconciliation surfaces. Persist the input
   IDs and evidence decisions and discard old reports when inputs are superseded. Keep the existing
   authenticated confirmation flow as the single path for applying operator choices.
4. Add preview identity revalidation and the publication-isolation tests before comparing reports against
   the existing workflow. Keep automatic application disabled while collecting that evidence.

## Migration, rollback and review

P0 keeps the existing accepted-observation array readable by earlier releases. It records partial observations
in a nullable column tied to the connection revision and the successful read time. A refresh by an earlier
release makes those diagnostics unavailable until the next successful read by a current release.

1. Add the versioned snapshot and scoped binding fields with an additive migration. Use the existing
   connection and stored mapping values for legacy import. Preserve a legacy binding with its current
   connection when present, label it as legacy provenance, and retain the existing exact Compose match
   while its scope is still valid. The migration cannot reconstruct endpoint history. If disconnected,
   import the choice as inactive and require revalidation before associating it with a new connection.
   Keep old snapshots readable with unavailable diagnostics until the next successful read. Test
   restart and same-endpoint token rotation on a seeded database.
2. Implement host-aware evaluation and Swarm normalization in report-only mode. Keep the current mapping
   write path for explicit operator confirmation and include an opt-out that records suppression. Report
   the disposition of every WUD update row, eligible Git service suggestions, existing binding health,
   predicted links, and unresolved choices with reasons. Review a fixture with at least 106 rows and a
   separately approved sanitised WUD 9.10.1 sample. Use alias-preserving exports and no private values.
3. Review migration, evidence and publication independently before asking for enablement. The rollback
   control returns reconciliation to report-only and retains valid mappings and suppression decisions.
   If reverting the binary, qualify schema compatibility or restore the matching database backup. Confirm
   the disconnected/manual-tag workflow still works. Publish updated setup and recovery instructions as
   part of any user-facing implementation. [Backup and restore](../../public/BACKUP_RESTORE.md)

| Qualification | Passing condition |
| --- | --- |
| Compose, Swarm and multi-host fixtures | Every strongly corroborated unique target resolves. Zero incorrect or ambiguous automatic candidates. Include duplicate namespaces, identical images, tag drift, partial coverage, external services, nested underscores, cross-watcher replicas, and conflicting metadata. |
| Durable lifecycle | A refresh replaced during processing yields at most one current result after retry. Git-head, binding and suppression races produce no stale confirmation or automatic write. Job retry and duplicate delivery produce zero duplicate links. |
| Backward compatibility | Existing mappings survive restart, credential rotation and eligibility drift. A replacement connection reusing the same watcher/project names cannot silently inherit the link. Existing draft-only and manual-tag workflows still pass. |
| Update safeguards | Zero draft, publication or deployment side effects from report-only reconciliation, including in a workspace configured to auto-publish existing eligible updates. A rebind to a second deployment reporting the same tag invalidates a prior WUD approval. Digest rebuilds and rejected unsafe tags remain explainable. |
| UX and accounting | Every returned observation has a safe reason and every reported update has one primary disposition. Review candidates show the decisive evidence and a recovery action. The workspace action is accessible with zero unbound stacks on desktop and mobile. |

Run `pnpm check`, `pnpm build` and desktop/mobile Playwright qualification against sanitised fixtures.
Any rollout, deployment, or automatic mapping write enablement remains subject to explicit approval.

## P1 operator evidence and recovery

The report starts with the available Compose and Swarm labels. **Set up deployment identity** in **WUD
matches** lets the operator preview shared checkout and cluster changes. The editor lists observed watcher
names, tracked Git scopes and saved rule summaries. It does not return checkout paths from WUD or echo saved
paths. To edit a saved checkout, enter the verified path again.

Authenticated API clients can also submit a complete `rules` document. Read the connection revision and rules
revision using `GET /api/workspaces/{workspaceId}/image-updates/reconciliation/identity`, then POST the draft to
that endpoint. An empty array clears that rule category. Supply tracked repository IDs, tracked branch names
and exact repo-relative Compose paths. Use the watcher values WUD reports. After reviewing the preview, PUT the
same draft plus the returned `previewId` to `/api/workspaces/{workspaceId}/image-updates/reconciliation`. If
inputs change or the short-lived preview receipt expires, preview again. Save queues the existing durable report, with no
mapping or publication operation.

```json
{
  "expectedRevision": "00000000-0000-4000-8000-000000000001",
  "expectedRulesRevision": null,
  "rules": {
    "destinations": [
      {
        "repositoryId": "00000000-0000-4000-8000-000000000002",
        "branch": "main",
        "composePath": "metrics/compose.yaml",
        "kind": "swarm",
        "watcher": "host-a",
        "project": "metrics_stack"
      }
    ],
    "checkouts": [
      {
        "repositoryId": "00000000-0000-4000-8000-000000000002",
        "branch": "main",
        "watcher": "host-b",
        "root": "/synthetic/checkout"
      }
    ],
    "clusters": [{ "name": "cluster-a", "watchers": ["host-a", "host-c"] }]
  }
}
```

Supply a checkout rule when one watcher reports a reliable checkout root shared by several tracked stacks.
Use cluster rules only for watchers verified to belong to the same Swarm cluster. Checkouts and destination
rules support report discovery only. Confirming a Compose binding still uses the existing explicit editor.
Swarm discoveries remain advisory and do not feed Git tag suggestions.

The migration preserves legacy observation and mapping columns. An older binary can read the tables but
cannot enforce connection-scoped holds. Restore the pre-P1 backup before reverting to a binary that lacks
these checks if connection identity or mappings changed after migration. The new binary holds a binding
retargeted by an older binary until an operator confirms it.
