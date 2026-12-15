# Changelog

## 0.14.2 — 2026-12-15

### Changed

- The server is the same as 0.14.1. This release only republishes to the MCP Registry, which 0.14.1 never reached, so the registry listing catches up with npm.

## 0.14.1 — 2026-12-14

### Fixed

- `get_change_request` on a closed request now returns `flagAtClose` or `segmentAtClose`, the state the target held when the request closed. For an applied request that's the state the apply replaced. Before this, the only thing to compare a closed proposal with was `currentFlag` or `currentSegment`, the live state. An applied request then matched its own proposal, and a declined or withdrawn one picked up changes made after it closed. The tool's description now says to compare a closed proposal with the new field. Requests closed before this change and requests the system withdrew don't carry it. (#6754)

## 0.14.0 — 2026-12-09

### Added

- Change requests for environments that require approval. `propose_flag_change` opens one for a flag in one environment, and `propose_segment_change` does the same for a segment a rule there depends on. Each starts from the live configuration and changes only the fields you pass, which for a flag are its on/off state, default variation, rules and prerequisites, and for a segment its name, description and conditions. To revise one of your own open requests, pass its id as `change_request`. Revising clears its approvals. If the target changed after the request was opened, the tool also rebases it onto the current version, and that's how a stale request becomes applicable again. Changes made in the meantime are kept, and any part that both sides changed has to be passed again. `list_change_requests` and `get_change_request` read requests. `review_change_request` approves or declines the revision you read, `apply_change_request` makes an approved request live, and `withdraw_change_request` closes one. Reading works with any token. The five tools that write need a personal one (`ffp_`), since service tokens can't open, review or apply change requests. (#1315)
- `manage_environment` sets an environment's approval settings. `require_approval` turns approval on or off, `required_approvals` takes 1 to 5, `min_approver_role` is the lowest role that may approve, and `min_bypass_role` is the lowest role that may still write directly. Pass `nobody` there to let no one skip approval. On update, a setting you leave out keeps its current value. Turning approval on or tightening it needs an Admin or Owner token. Loosening it needs an Owner token and a `reason`. (#1315)

### Changed

- A 404 no longer suggests the public Management API might be off for the organization: it's generally available, so the note only says a service token may not include the project. On the change request tools the note says what a 404 usually means there instead: change requests aren't available to the organization, because approval workflows aren't enabled for it and no environment requires approval. (#6598)
- An `approval_required` refusal now tells the agent what to do next. When a change request can carry the change, the error names `propose_flag_change` and the review and apply steps after it. If none can, it says the change needs someone whose role may skip approval and leaves change requests out of it. When the server runs with a service token (`ffs_`), which can't open a change request, it says a personal access token (`ffp_`) is needed instead of pointing at `propose_flag_change`. (#1315, #6611)

## 0.13.1 — 2026-12-04

### Fixed

- A new Boolean flag's default variation is `false`, so enabling it serves `false` to everyone, and the tools an agent uses to ship a feature never said so. `wrap_feature`, `create_flag` and `toggle_flag` now say it in their descriptions. `wrap_feature` returns `trueVariationId`, and its `next_steps` give the `update_flag_environment_config` call that sets it as the default variation before `toggle_flag`. When `toggle_flag` enables a Boolean flag that still serves `false` to everyone (default variation `false`, no default-rule rollout, no targeting rule serving `true`), its result carries a `warning` and that call in `next_steps`. (#6398)

## 0.13.0 — 2026-12-03

### Added

- `get_flag_policy` and `set_flag_policy` read and change a project's flag policy (key convention and required flag metadata). `set_flag_policy` changes only the fields you pass, keeps the rest, and returns the previous policy; `clear: true` removes the policy. A `flag_policy_violation` refusal now lists each violation's rule, field and message. (#4641)
- `set_flag_permanent` takes `clearExpiry: true` to remove a flag's expiry date while marking it permanent, in one write. Without it, a dated flag is still refused with `PERMANENT_FLAG_HAS_EXPIRY`. This is the only way to make a dated flag permanent when the project's flag policy requires an expiry and there is no default flag lifetime, because clearing the date first breaks the policy. Passing it with `permanent: false` is refused. (#6355)
- `wrap_feature` takes `expiresAtUtc`, `ownerEmail` and `isPermanent`, so the flag it creates can meet a policy that requires an expiry or an owner. (#4641)

### Changed

- `create_flag` and `wrap_feature` point to `get_flag_policy` and explain how to retry after `flag_policy_violation`. `set_flag_expiry`, `set_flag_owner` and `set_flag_permanent` now say that clearing an expiry or an owner, or making a flag temporary, is refused when the project's flag policy requires it.

## 0.12.1 — 2026-11-24

### Fixed

- The `set_flag_expiry`, `set_flag_permanent` and `set_default_flag_lifetime` descriptions no longer say these writes can be refused with `FEATURE_NOT_ENABLED`. Expiry dates, permanent flags and default lifetimes are available to every organization, so the API never sends that refusal for them (#5100).

## 0.12.0 — 2026-11-23

### Added

- `list_flag_versions` lists one flag's configuration history in one environment, newest first, with cursor paging: each version's number, time, author, source, reason, on/off state and the version a restore came from. `restore_flag_version` puts an earlier version's default variation, strategy, rules and prerequisites back as a new version; on/off is restored only with `include_state: true`. It previews by default (`dry_run: true`) and changes nothing. To apply, call again with `dry_run: false` and the preview's `targetETag` as `etag` (an apply without it is refused); an ETag pasted without its quotes is accepted. A 412 means the environment changed, so preview again. It takes `reason` and `freeze_override` like the other flag-state writes. Previewing works on every plan; applying needs the Pro plan or above. Needs the API's flag version history (#4642).
- `freeze_override` on `manage_segment` (update) and `manage_variation` (add, update and remove). A change freeze now holds a segment's conditions while a frozen environment has a live, enabled flag using the segment, and a variation's value, or adding and removing one, while a frozen environment can serve it or splits a rule rollout over the flag's variations. The same Owner or Admin token and `reason` break it for one call (#5884).

### Changed

- Every request now also sends `X-Featureflip-Client: mcp/<version>`, so a flag version written through the MCP server is recorded with source `mcp` rather than `api`.
- Every request to the Featureflip API now sends `User-Agent: featureflip-mcp/<version>`, the same way the SDKs and the CLI identify themselves. Requests used to go out with Node's default `node`, which any Node script sends, so the API couldn't tell traffic from the MCP server apart from anything else.

## 0.11.1 — 2026-11-16

### Fixed

- The `list_change_freezes` and `manage_change_freeze` descriptions now give the plan rules correctly. Listing and getting freezes work on any plan. Creating a freeze or approving a scheduled change still needs the Business plan or above; below it, `update` can only rename, change the reason or shorten a freeze, and ending, deleting and revoking an approval work on any plan (#4645).

## 0.11.0 — 2026-11-16

### Added

- `list_change_freezes` lists an organization's change freezes, filtered by `status` (`Upcoming`, `Active` or `Ended`) and `project`, with cursor paging. Pass `freeze_id` to get one freeze and its `etag`. `manage_change_freeze` creates a scheduled freeze, freezes now (`freeze_now`, which refuses a `starts_at` so a freeze meant for later can't start by accident), updates one (`ifMatch`), ends it, deletes an upcoming one, and approves or revokes approval for a scheduled flag change that would otherwise be held by a freeze. Create, `end` and approval take an `idempotency_key`. Needs the Business plan or above to create or approve, and an Admin token (#4645).
- `freeze_override` on `toggle_flag`, `update_targeting`, `manage_targeting_rule`, `update_flag_environment_config`, `copy_flag_config` and `manage_rollout_ramp` (start, resume and advance) breaks an active change freeze for that one change. It needs an Owner or Admin token and a non-blank `reason`, and is refused before the call without one. The override is recorded in the audit log (#4645).
- A change refused by a freeze (`change_frozen`) now names the freeze, the environment and when the freeze ends, and says whether to retry with `reason` and `freeze_override: true` or to ask an Owner or Admin.

## 0.10.1 — 2026-11-12

### Fixed

- `manage_rollout_ramp` start checks step holds the way the API does: every step but the last holds 5 to 43200 minutes (30 days), and the last 0 to 43200. A hold of 0-4 minutes on an earlier step, or over 30 days on any step, used to pass and then fail at the API.

## 0.10.0 — 2026-11-10

### Added

- `list_rollout_ramps` lists a flag's rollout ramps in one environment, or gets one by id with its `etag`. `manage_rollout_ramp` starts a ramp on a targeting rule (`rule`: the rule id) or the default rule (`rule: "default"`, optionally with `variation` and `bucketBy`), and pauses, resumes, advances (`expectedStepIndex`) or aborts (`percent`) one, with `ifMatch` on the last four. A refusal for a plan below Team (`PLAN_FEATURE_UNAVAILABLE`) or for ramps not yet enabled (`FEATURE_NOT_ENABLED`) says what it means. A `ramp` or `rule` that isn't an id is refused before the call (#5180).

## 0.9.0 — 2026-11-06

### Added

- `list_flag_triggers` lists a flag's triggers in one environment, and `manage_flag_trigger` creates, updates (rename, re-describe, turn off and on), rotates and deletes them. A trigger is a secret URL that a monitoring tool such as a Grafana alert or Datadog monitor calls to turn the flag on or off. Create and rotate return the URL, the header-form `endpoint` and the `secret` once, with a warning to keep them out of source control. Needs the Team plan or above and a Member token (#4651).
- `list_flag_triggers` takes an optional `trigger` id to get one trigger. A refusal for a plan below Team (`PLAN_FEATURE_UNAVAILABLE`) or for triggers not yet enabled (`FEATURE_NOT_ENABLED`) now says what it means, including what a lower plan can still do. A `trigger` that isn't an id is refused before the call, instead of coming back as a 404 that suggests the public API is off. An update with nothing to change is refused, and `description: ""` clears the description (#5090).

## 0.8.0 — 2026-11-06

### Added

- `compare_environments` lists the flags whose configuration differs between two environments and which sections differ (state, default variation, strategy, rules, prerequisites). `copy_flag_config` copies one flag's targeting from one environment into another. It previews by default (`dry_run: true`) and changes nothing; on/off is copied only with `include_state: true`. To apply, call again with `dry_run: false` and both of the preview's ETags as `source_etag` and `target_etag` (an apply without both is refused); a 412 means something changed, so preview again. Copying needs the Team plan or above, and a `reason` when the target is a critical environment. Needs the API's environment compare and copy (#4643). (#5094)

### Changed

- The `Dockerfile`'s build and runtime stages move from `node:24-alpine` to `node:26-alpine`, the Active LTS line since 2026-10-28 (#5074).

## 0.7.0 — 2026-11-04

### Added

- Critical environments. `manage_environment` takes `require_change_reason` and `require_confirmation` on create and update (omit either on update to leave it unchanged), and `list_environments` returns both. An environment with `require_change_reason` needs a reason on every write to it. The write tools take an optional `reason`, sent as `X-Intent-Reason` and recorded in the audit log: `manage_environment`, `toggle_flag`, `update_flag_environment_config`, `update_targeting`, `manage_targeting_rule`, `manage_segment`, `manage_variation`, `delete_flag`, `archive_flag` and `restore_flag`. A write the API refuses with `change_reason_required` now tells the agent to retry with `reason`. Needs the API's critical environments (#4639). (#4994)
- `update_flag` and `manage_sdk_key` take `reason` too. The API requires one when a `clientSideVisible` change touches a project with a critical environment, and when revoking a critical environment's SDK key (#4999, #5000). (#5028)
- `manage_webhook` takes `provider: "Datadog"` (Events API change events) or `provider: "Grafana"` (annotations) on create. Both need a write-only `credential`, a Datadog API key or a Grafana service account token, which is stored encrypted and never returned. On update, omit `credential` to keep the stored one; changing the `url` of a Datadog or Grafana subscription needs it again. `rotate_secret` is refused on these subscriptions, which authenticate with the credential instead. Needs the API's Datadog and Grafana destinations (#4650). (#4979)

### Changed

- Turning a critical setting off through `manage_environment` needs an Admin or Owner token as well as a `reason` (#4998). (#5028)

## 0.6.0 — 2026-11-03

### Added

- `manage_webhook` takes an optional `provider` on create: `GenericHttp` (the default) or `Slack`, so an agent can send flag changes to a Slack channel. Needs the API's Slack destination (#4649). (#4664)

### Changed

- `manage_webhook` refuses a Slack incoming webhook URL (`https://hooks.slack.com/services/...`) on a `GenericHttp` subscription, at create or update. Slack rejects the generic JSON payload, so that subscription would fail every delivery until auto-disable paused it. It also refuses `provider` on any action except create, because a subscription's provider can't change, and refuses `rotate_secret` on a Slack subscription, whose signing secret is never used. (#4664)

## 0.5.0 — 2026-10-30

### Added

- `manage_targeting_rule` and `update_targeting` take an optional `bucketBy` on a rule: the context attribute its percentage rollout hashes on, such as `anonymous_id` or `accountId`. It defaults to `user_id`. A visitor whose context lacks the attribute skips the rule, even at 100%. A `manage_targeting_rule` update that leaves it out keeps the rule's current value, except that a fixed rule has none: one made a rollout that way gets `user_id` (#4607). `flag_evaluations` now returns `rollout.bucketBy`, and `rollout.unreached` when a live rollout rule got no evaluations while 100 or more reached the flag's rules. (#4224)

## 0.4.0 — 2026-10-27

### Added

- `flag_evaluations` reports what a flag served in one environment over the last 7, 30 or 90 days. It returns the total evaluations, the split by variation, and which rule (or the fallthrough, off, a prerequisite or an error) served what. A percentage-rollout rule also returns its configured weights and a sample-ratio check, and `rollout.flagged` is true when the served split is statistically off them. These are evaluation counts, not unique users. Zero means no SDK reported an evaluation, not necessarily that there was no traffic. Needs the API's new `GET .../flags/{flag}/environments/{env}/evaluations`. (#4225)

## 0.3.0 — 2026-10-15

### Added

- `update_flag`, `update_targeting` and a `manage_segment` update now return the `etag` of what they wrote, taken from the write's own response. An agent can pass it as `ifMatch` on its next write without reading the resource again. Before this, a second conditional write needed a fresh read first, or it failed with a 412. The ETag is never fetched with a follow-up read, which could pick up someone else's later write. When the API sends no ETag, the field is left out. (#3842)

### Fixed

- A `manage_targeting_rule` update that leaves out `conditionGroups` no longer fails with a `TypeError` when one of the rule's current groups has `conditions: null`. The API contract allows null there. The group is now carried over with an empty list. (#3842)

## 0.2.0 — 2026-10-14

### Added

- `set_default_flag_lifetime` sets or removes a project's default flag lifetime. `preview: true` reports how many flags would newly be, or stop being, past expiry, without changing anything. (#3794)
- `list_sdk_keys` and `manage_sdk_key` (create, rename, revoke). Creating a key returns the full key once, so an agent setting up an SDK can write it into an `.env` file. The list shows only the last four characters.
- `manage_segment` (create, update, delete). `update_targeting` could already reference a segment that nothing in the MCP server could create. A segment created without `conditions` is sent with an empty list, which the API requires.
- `manage_project` and `manage_environment` (create, update). Neither can delete.
- `manage_targeting_rule` adds, updates, removes or reorders one rule without replacing the whole list. A rule added here or through `update_targeting` without `conditionGroups` (segment-only or rollout-only) is sent with an empty list, which the API requires.
- Optimistic concurrency. `get_flag`, `get_targeting` and `get_segment` return an `etag`, and `update_flag`, `update_targeting` and a `manage_segment` update take it back as `ifMatch`. `manage_segment` refuses `ifMatch` on create and delete, which the API can't make conditional, instead of dropping it and writing unconditionally. (#3808) The write then fails with a 412 if the resource changed after the agent read it, instead of overwriting the other change. Tools that read before writing (`update_flag`, `manage_webhook`, `manage_segment`, `manage_environment`, `manage_targeting_rule`) also send the ETag from their own read.

### Changed

- A write carrying If-Match is no longer retried after a 502 or 504. If the first attempt landed, the retry would fail with a 412 and blame someone else for the agent's own change. A 503 is still retried.
- An `ifMatch` passed without its surrounding quotes (`abc` instead of `"abc"`) is quoted before it is sent. Otherwise every conditional write would fail with a 412 that looks like a concurrent change.

## 0.1.13 — 2026-10-13

### Added

- Every tool declares an `outputSchema` and returns `structuredContent` alongside the JSON text. Clients can type-check a result instead of parsing prose. Tools that pass an API response through take their schema from the public API spec, so it matches the API contract. The schema allows extra fields and nulls, so a field the API adds later can't make an older server version fail a call.
- `find_stale_flags` counts a project's default flag lifetime. Each result now carries `effectiveExpiresAtUtc`, the date in effect from the flag or its project's default, and `expirySource` (`explicit`, `project-default`, or `null`). A flag with no date of its own can still be reported as past expiry. Against an API that doesn't report project defaults yet, `effectiveExpiresAtUtc` falls back to the flag's own date. (#3194)

### Changed

- Every tool parameter now has a description. 54 of 113 had only a name and a type, mostly `project`, `flag`, `environment`, `limit` and `cursor`, along with fields like `create_flag`'s `type` and `update_targeting`'s `rules`. Agents now see what each parameter expects.

## 0.1.12 — 2026-10-12

### Added

- Each release now carries `featureflip-mcp-<version>.mcpb`, an MCP Bundle with the server and its dependencies inside. Claude Desktop installs it in one click and asks for the API token in its own settings, so there is no JSON config to write. Needs Node.js 20.19 or later. (#2588)

## 0.1.11 — 2026-10-11

### Added

- `set_flag_permanent` marks a flag permanent, for a kill switch or ops toggle that is meant to stay, or makes it temporary again with `permanent: false`. `create_flag` takes an optional `isPermanent` as well. Permanent flags are left out of `find_stale_flags` and `list_removal_candidates`. Marking is refused with `PERMANENT_FLAG_HAS_EXPIRY` while the flag has an expiry date, so clear the date first; making a flag temporary always works. (#3193, #3671)

### Changed

- `set_flag_expiry` documents its `PERMANENT_FLAG_HAS_EXPIRY` refusal on a permanent flag.
- `@modelcontextprotocol/server` 2.1.0 → 2.3.1.

## 0.1.10 — 2026-10-03

### Added

- `list_removal_candidates` lists the flags the server is confident can be removed from code, the same list the flag cleanup GitHub Action works from. Each item has `key`, `reason`, `status`, `treatment` (which branch to keep) and `blockedBy`. `staleness` is `dead` (the default) or `stale`. (#3458)
- `find_stale_flags` reports `blockedBy` for each flag: the live flags that still list it as a prerequisite and have to be removed and archived first. It is `[]` when nothing depends on the flag, and `null` when the server didn't classify the flag as a removal candidate, which means unknown rather than unblocked. If the lookup fails, the stale report still comes back, with every `blockedBy` set to `null` and a `blockedByNote` saying why. Against an API that predates `blockedBy`, every value is `null`. (#3458)

### Changed

- `find_stale_flags`, `list_removal_candidates` and `archive_flag` tell the agent to remove dependents first. `archive_flag` refuses a flag that another live flag still lists as a prerequisite (`FLAG_HAS_DEPENDENTS`), and the agent now hears that before trying.

## 0.1.9 — 2026-10-01

### Added

- `set_flag_owner` names the person responsible for a flag: an active member's email, or `me` for the token's own user. Pass `null` (or `none`) to leave the flag unowned. `create_flag` takes an optional `ownerEmail` as well. Naming an owner needs the Pro plan or above, and the API refuses it below that with `PLAN_FEATURE_UNAVAILABLE`; clearing works on every plan.
- `find_stale_flags` reports each flag's owner (`{id, email, name}`, or `null` when unowned), and both `find_stale_flags` and `list_flags` take an `owner` filter: an email, `none` for unowned flags, or `me` for the token's own user. `me` needs a personal access token (`ffp_...`), because a service token has no user and so owns no flags; the tool refuses it rather than dropping the filter and listing every flag. (#3189)

### Changed

- `@modelcontextprotocol/server` 2.0.0 → 2.1.0.

### Fixed

- `set_flag_expiry` and `create_flag` treat a bare date (`2026-12-01`) as the end of that day in UTC, the same as the dashboard. It used to mean midnight, so a flag dated through the MCP server expired a day earlier than one given the same date in the dashboard, and today's date was refused. A full timestamp is still stored exactly. The change is in the API, so it applies to every server version; this release updates the tool descriptions to match. (#3345)
- `update_flag` changes only the fields you pass. Before, leaving out `name` failed with a 400 ("The Name field is required"), and leaving out `description` erased the flag's description, because the API's `PUT` replaces the whole flag. When either one is missing, the tool now reads the flag first and sends its current value back. Pass `description: ""` to clear it. (#3220)

## 0.1.8 — 2026-09-24

### Added

- Four tools for outbound webhook subscriptions. (#3181)
  - `list_webhooks` lists subscriptions, plus `availableEventTypes`: the event types a subscription can filter on.
  - `list_webhook_deliveries` pages one subscription's delivery log.
  - `manage_webhook` creates, updates and deletes subscriptions, and rotates or retires signing secrets. `create` and `rotate_secret` return a secret that is shown only once. `update` changes only the fields you pass: the API's `PUT` replaces the whole subscription, so the tool reads it first and sends back everything else unchanged. An empty list widens that filter back to "all".
  - `deliver_webhook` queues a test event or redelivers a finished delivery.
- Webhook filters take project keys and `project/environment` keys (`web/production`), or ids. Environment keys need their project because every project tends to have a `production`.
- Every webhook action needs an Admin token, reads included. While webhooks aren't enabled for the organization, every webhook call returns 404.
- `set_flag_expiry` sets the date a flag is expected to be removed by, or clears it with `expiresAtUtc: null`. Expiry is advisory: evaluation never changes. The Management API refuses a time that has already passed (`EXPIRY_IN_PAST`) and refuses any new date while flag expiration isn't enabled for the organization (`FEATURE_NOT_ENABLED`). Clearing is always allowed. (#2563)
- `create_flag` takes an optional `expiresAtUtc`.

### Changed

- Requests that fail on a transient gateway error (502, 503, 504) or a dropped connection are retried, up to 3 attempts. That covers what a rolling deploy of the Management API produces. Reads and other requests that are safe to replay retry all of these. A `POST` without an idempotency key retries only a 503, because after a 502 or 504 it may already have been applied, and replaying it would report a spurious conflict. (#3147)
- The npm package now carries `keywords`, so it can be found by searching npm for "mcp" or "feature flags". (#3151)
- `find_stale_flags` reports each flag's `expiresAtUtc` and an `expired` boolean. A flag whose expiry has passed is a candidate however recently it was edited, since the date is its owner's stated intent. An expired flag that is on in some environments and off in others used to be skipped. It is now reported with the new reason `past-expiry`, because it has no obvious fold direction and its owner has to decide. Expired flags are checked before the 50-candidate cap applies, so truncation can't hide them. Against an API that doesn't return `expiresAtUtc`, results are the same as before.

## 0.1.7 — 2026-09-18

### Added

- `archive_flag` takes an optional `force`. The Management API now refuses to archive a flag that live traffic is still evaluating, and the reason is worth stating plainly: archiving stops the flag being served, so every caller falls back to its own hardcoded default. Archiving on the day a removal PR merges — but before that build reaches production — therefore changes behaviour for real users, which is the opposite of what the removal intended. The refusal clears itself once the deploy lands, so waiting is the right default rather than a limitation. `force: true` overrides it, for the one case that never drains on its own: clients that can never be updated, such as an old mobile app version still in the wild. (#3043)

- The `archive_flag` description names the `FLAG_RECENTLY_EVALUATED` refusal and what it means, so an agent that hits it can tell a guardrail from a failure without going to the API reference.

### Changed

- The `Dockerfile`'s build and runtime stages move from `node:22-alpine` to `node:24-alpine`, Node's Active LTS line.

## 0.1.6 — 2026-09-16

### Added

- A `Dockerfile`, so the server can actually be built and run from a source checkout. `bin/featureflip-mcp.mjs` imports `../dist/cli.mjs`, and `dist/` is build output that ships in the npm tarball but not in git — with no `prepare` script, `npm install` in a fresh clone never produced it, so launching the binary from the repo failed with `ERR_MODULE_NOT_FOUND` before the stdio transport opened. Anything that inspects the server from source — an MCP registry enumerating the tool surface, a contributor running it locally — got nothing. Installing from npm was unaffected.
- A container smoke check (`npm run smoke:docker`) that starts the built image over stdio with no credentials and asserts all 19 tools are enumerated. Every other test imports `src/` directly, so all of them passed while the shipped artifact had no runnable entry point at all.

## 0.1.5 — 2026-09-16

### Fixed

- The server starts and serves its tool definitions when no `FEATUREFLIP_TOKEN` is set, instead of exiting. Startup used to load the config, preflight `GET /api/v1/me` and resolve the organization *before* opening the stdio transport, so anything that inspected the server without credentials — a registry enumerating the tool surface, an editor probing on first run — got `process.exit(1)` and recorded zero tools. `tools/list` now answers in full and individual tool *calls* return the same `FEATUREFLIP_TOKEN is required` guidance that startup used to print.
- A token that is present but bad still fails fast at startup, unchanged: the 401 and 404 preflight messages are untouched. Only the no-token-at-all path is deferred.

## 0.1.4 — 2026-08-28

### Fixed

- `create_flag`, `restore_flag` and `wrap_feature` declare `destructiveHint: false`, and `update_flag` declares `destructiveHint: true`. All four previously carried an empty `annotations: {}`, which a comment described as "an explicit non-destructive write" — but the MCP specification defaults an absent `destructiveHint` to **true**, so clients were told the opposite: that creating a flag was destructive. `update_flag` genuinely is destructive, because `clientSideVisible` decides whether the browser, React and Swift SDKs can see the flag at all.
- The tool-surface test asserted `'readOnlyHint' in a || 'destructiveHint' in a || Object.keys(a).length === 0`, which is true for every possible object and so caught nothing. It now requires each tool to declare one hint or the other, and pins the three additive writes.

## 0.1.3 — 2026-08-28

### Added

- The server is published to the official MCP Registry as `io.github.canopy-labs/featureflip`. `package.json` carries the `mcpName` ownership marker the registry validates the npm tarball against, and `server.json` describes the package, its stdio transport and its three environment variables. Both versions in `server.json` are patched from the release tag by the publish workflow, which authenticates to the registry with GitHub OIDC.

## 0.1.2 — 2026-08-05

### Fixed

- `LICENSE` is now the verbatim Apache-2.0 text. Three phrases in the operative sections had been reworded and the appendix dropped, which left automated license scanners unable to identify it. The license itself is unchanged; the file now says what it always claimed to.
- The `go` snippet returned by `wrap_feature` installs and imports `github.com/canopy-labs/featureflip-go/v2`, matching the path the module declares. It emitted the unsuffixed path, which Go does not resolve to any v2 release, so an agent following the snippet could not build against the current SDK (#2138).
- The README states the license under its own heading rather than as one bullet in a notes list.

## 0.1.1 — 2026-07-14

### Fixed

- `wrap_feature` sets `clientSideVisible` on flags it creates for the browser, React and Swift SDKs. Without it the new flag was invisible to the very SDK the call had just wrapped a feature for (#1854).

## 0.1.0 — 2026-07-10

- Initial release: 18 MCP tools over the Featureflip public Management API.
