import { describe, it, expect } from 'vitest';
import { mockApi, connectClient } from './helpers.js';
// Shared with scripts/docker-smoke.mjs, which asserts the same surface against
// the CONTAINER. Two copies of this list would drift, and the copy that drifted
// would be the one nothing notices — the container is inspected by registries,
// not by us.
import EXPECTED_TOOLS from './expected-tools.json' with { type: 'json' };

describe('full tool surface', () => {
  it('registers exactly the expected tools, every one titled and annotated', async () => {
    const { api } = mockApi([]);
    const client = await connectClient({ api, org: 'acme' });
    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort());
    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.description, tool.name).toBeTruthy();
      const a = tool.annotations ?? {};
      // Every tool must state its behaviour explicitly. An empty {} is NOT
      // sufficient: the MCP spec defaults an absent destructiveHint to TRUE, so
      // an unannotated write is advertised to clients as destructive — the
      // opposite of the "explicit non-destructive write" this once assumed. The
      // previous form of this assertion also admitted {} as a third branch,
      // which made it true for every possible object and caught nothing.
      expect(
        'readOnlyHint' in a || 'destructiveHint' in a,
        `${tool.name} declares neither readOnlyHint nor destructiveHint`,
      ).toBe(true);
    }
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort();
    expect(readOnly).toEqual(
      [
        'list_projects', 'list_environments', 'list_sdk_keys', 'list_segments', 'get_segment',
        'list_flags', 'get_flag', 'flag_status', 'flag_evaluations', 'compare_environments', 'get_targeting', 'find_stale_flags', 'list_removal_candidates',
        'list_webhooks', 'list_webhook_deliveries', 'list_flag_triggers', 'list_rollout_ramps', 'list_change_freezes', 'list_flag_versions', 'get_flag_policy',
        'list_change_requests', 'get_change_request',
      ].sort(),
    );
    const destructive = tools.filter((t) => t.annotations?.destructiveHint).map((t) => t.name).sort();
    expect(destructive).toEqual(
      [
        'delete_flag', 'archive_flag', 'toggle_flag', 'update_flag_environment_config', 'copy_flag_config',
        // A restore rewrites the environment's targeting to an older version's.
        'restore_flag_version',
        // update_flag is not metadata-only: clientSideVisible decides whether the
        // browser/React/Swift SDKs can see the flag at all, so a bad write breaks
        // client-side evaluation the same way a targeting change would.
        'update_flag',
        'update_targeting', 'manage_targeting_rule', 'manage_variation',
        // Deleting a subscription or retiring a secret stops deliveries a receiver relies on.
        'manage_webhook',
        // Renaming a project changes nothing served, but the tool is one write surface with create.
        'manage_project',
        // Rewrites the policy that decides which flags may be created, and clear: true removes it.
        'set_flag_policy',
        'manage_environment',
        // Revoking a key cuts off every app still using it.
        'manage_sdk_key',
        // Deleting, disabling or rotating a trigger breaks the alert that calls it; creating one hands out a URL that changes production.
        'manage_flag_trigger',
        // Ending or deleting a freeze lifts the guard on production; approving lets a scheduled change through it.
        'manage_change_freeze',
        // Each ramp step changes who a rule serves; abort can lower a rollout.
        'manage_rollout_ramp',
        // Changing or deleting a segment changes who every rule referencing it serves.
        'manage_segment',
        // Applying a change request replaces a flag's or segment's live configuration.
        'apply_change_request',
      ].sort(),
    );
    // The writes that cannot change what any caller is served: pinned so a future
    // tool cannot quietly join them, and so these stay distinguishable from an
    // unannotated one. set_flag_expiry, set_flag_owner, set_flag_permanent and set_default_flag_lifetime are here because
    // expiry, ownership and the permanent marker are advisory only.
    // deliver_webhook sends an event to a receiver but changes nothing in Featureflip.
    const additive = tools
      .filter((t) => t.annotations?.destructiveHint === false)
      .map((t) => t.name)
      .sort();
    expect(additive).toEqual(
      [
        'create_flag', 'restore_flag', 'set_flag_expiry', 'set_flag_owner', 'set_flag_permanent', 'wrap_feature',
        'deliver_webhook',
        // The default lifetime is advisory like expiry: it decides what is reported as expired.
        'set_default_flag_lifetime',
        // Opens or revises a change request; nothing is served differently until apply_change_request.
        'propose_flag_change', 'propose_segment_change',
        // A review records a decision and a withdrawal closes a request; neither changes what is served.
        'review_change_request', 'withdraw_change_request',
      ].sort(),
    );
  });

  it('declares an object outputSchema on every tool', async () => {
    // Clients and registries type-check results against it. Every existing tool test
    // doubles as a check that the result matches, because the SDK validates
    // structuredContent against the declared schema on every successful call.
    const { api } = mockApi([]);
    const client = await connectClient({ api, org: 'acme' });
    const { tools } = await client.listTools();

    const missing = tools.filter((t) => t.outputSchema?.type !== 'object').map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it('describes every input parameter of every tool', async () => {
    // An undescribed parameter is all an agent sees of it: a name and a type.
    // Registry quality scores also count these, and 54 of 113 were bare
    // before this test existed, mostly copies of limit/cursor/project.
    const { api } = mockApi([]);
    const client = await connectClient({ api, org: 'acme' });
    const { tools } = await client.listTools();

    const bare = tools.flatMap((tool) =>
      Object.entries(tool.inputSchema.properties ?? {})
        .filter(([, schema]) => !(schema as { description?: string }).description?.trim())
        .map(([param]) => `${tool.name}.${param}`),
    );
    expect(bare).toEqual([]);
  });

  it('describes the Bucket by default as user_id, with userId as an alias', async () => {
    const { api } = mockApi([]);
    const client = await connectClient({ api, org: 'acme' });
    const { tools } = await client.listTools();

    const text = JSON.stringify(tools.map((t) => t.inputSchema));
    expect(text).toContain('default `user_id`; `userId` is accepted as an alias');
    expect(text).not.toContain('default userId');
  });
});
