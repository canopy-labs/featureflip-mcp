import { describe, it, expect } from 'vitest';
import { mockApi, connectClient, type Route } from './helpers.js';
import { rebaseFlagProposal, snapshotToProposal } from '../src/tools/propose.js';

const ORG = 'acme';
const PROJECT = `/api/v1/orgs/${ORG}/projects/web`;
const CR = `${PROJECT}/change-requests`;
const FLAG = `${PROJECT}/flags/checkout`;
const VERSIONS = `${FLAG}/environments/production/versions`;
const COMPARE = `${FLAG}/compare`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (r: { content: unknown }) => (r.content as { text: string }[])[0].text;

const snapshot = (o: Record<string, unknown> = {}) => ({
  isEnabled: false,
  defaultVariation: { id: 'v-off', key: 'false', name: 'Off' },
  strategy: 'SingleVariation',
  fallthroughRolloutVariation: null,
  fallthroughRolloutPercentage: null,
  fallthroughBucketBy: 'user_id',
  rules: [
    {
      description: 'Beta users',
      variation: { id: 'v-on', key: 'true', name: 'On' },
      segment: { id: 'seg-1', key: 'beta', name: 'Beta' },
      rolloutPercentage: null,
      bucketBy: null,
      conditionGroups: [
        { operator: 'And', conditions: [{ attribute: 'plan', operator: 'Equals', values: ['pro'], negate: false }] },
      ],
    },
  ],
  prerequisites: [{ prerequisiteFlagKey: 'base', expectedVariationKey: 'true' }],
  ...o,
});

const created = (o: Record<string, unknown> = {}) => ({
  id: 'cr-1', kind: 'flag', flagKey: 'checkout', flagId: 'f-1', environmentKey: 'production', environmentId: 'e-1',
  title: 'Turn on checkout', status: 'pending', stale: false, approvals: 0, requiredApprovals: 1, approved: false,
  requestedBy: { id: 'u-1', email: 'a@b.c', name: 'A' }, reviews: [], baseVersion: 7, currentVersion: 7,
  proposalRevision: 1, ...o,
});

const openRoutes = (o: { versions?: unknown[]; snap?: unknown; post?: Partial<Route> } = {}): Route[] => [
  { method: 'GET', path: VERSIONS, query: { limit: '1' }, json: { items: o.versions ?? [{ version: 7 }], next_cursor: null } },
  {
    method: 'GET', path: COMPARE, query: { base: 'production', other: 'production' },
    json: { flagKey: 'checkout', differences: [], base: { snapshot: o.snap ?? snapshot() }, other: { snapshot: o.snap ?? snapshot() } },
  },
  { method: 'POST', path: CR, status: 201, json: created(), ...o.post },
];

const open = { project: 'web', flag: 'checkout', environment: 'production', title: 'Turn on checkout' };

describe('snapshotToProposal', () => {
  it('names variations and segments by id and keeps the rest', () => {
    expect(snapshotToProposal(snapshot() as never)).toEqual({
      isEnabled: false,
      defaultVariation: 'v-off',
      strategy: 'SingleVariation',
      fallthroughRolloutVariation: null,
      fallthroughRolloutPercentage: null,
      fallthroughBucketBy: 'user_id',
      rules: [
        {
          description: 'Beta users', variation: 'v-on', segment: 'seg-1', rolloutPercentage: null, bucketBy: null,
          conditionGroups: [
            { operator: 'And', conditions: [{ attribute: 'plan', operator: 'Equals', values: ['pro'], negate: false }] },
          ],
        },
      ],
      prerequisites: [{ prerequisiteFlagKey: 'base', expectedVariationKey: 'true' }],
    });
  });

  it('keeps a fallthrough rollout variation by id', () => {
    const p = snapshotToProposal(snapshot({
      strategy: 'PercentageRollout', fallthroughRolloutVariation: { id: 'v-on', key: 'true', name: 'On' },
      fallthroughRolloutPercentage: 30,
    }) as never);
    expect(p.fallthroughRolloutVariation).toBe('v-on');
    expect(p.fallthroughRolloutPercentage).toBe(30);
  });
});

describe('rebaseFlagProposal', () => {
  const p = (o: Record<string, unknown> = {}) => snapshotToProposal(snapshot(o) as never);

  it('takes each side\'s change where only that side moved', () => {
    const out = rebaseFlagProposal(p({ isEnabled: true }), p({ prerequisites: [] }), p(), new Set());
    expect(out.conflicts).toEqual([]);
    expect(out.keptCurrent).toEqual(['prerequisites']);
    expect(out.proposal).toEqual(p({ isEnabled: true, prerequisites: [] }));
  });

  it('a section both sides changed differently is a conflict unless passed', () => {
    const mine = p({ defaultVariation: { id: 'v-on' } });
    const theirs = p({ defaultVariation: { id: 'v-x' } });
    expect(rebaseFlagProposal(mine, theirs, p(), new Set()).conflicts).toEqual(['defaultVariation']);
    expect(rebaseFlagProposal(mine, theirs, p(), new Set(['defaultVariation'])).conflicts).toEqual([]);
  });

  it('the same change on both sides is no conflict', () => {
    const out = rebaseFlagProposal(p({ isEnabled: true }), p({ isEnabled: true }), p(), new Set());
    expect(out.conflicts).toEqual([]);
    expect(out.keptCurrent).toEqual([]);
  });

  it('with no base every differing section is a conflict', () => {
    expect(rebaseFlagProposal(p({ isEnabled: true }), p(), undefined, new Set()).conflicts).toEqual(['state']);
  });
});

describe('propose_flag_change', () => {
  it('opens a request from the current snapshot with only the passed changes', async () => {
    const { api, calls } = mockApi(openRoutes());
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true } });
    expect(r.isError).toBeFalsy();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({
      kind: 'flag', flagKey: 'checkout', environmentKey: 'production',
      flagProposal: { ...snapshotToProposal(snapshot() as never), isEnabled: true },
      baseVersion: 7, title: 'Turn on checkout',
    });
    const out = r.structuredContent as { id: string; next_steps: string[] };
    expect(out.id).toBe('cr-1');
    expect(out.next_steps).toHaveLength(2);
    expect(out.next_steps[0]).toContain('proposalRevision: 1');
  });

  it('reads the head version before the configuration', async () => {
    const { api, calls } = mockApi(openRoutes());
    const client = await connectClient({ api, org: ORG });
    await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true } });
    const versions = calls.findIndex((c) => c.url.includes('/versions'));
    const compare = calls.findIndex((c) => c.url.includes('/compare'));
    expect(versions).toBeGreaterThanOrEqual(0);
    expect(versions).toBeLessThan(compare);
  });

  it('an environment with no history proposes against version 0', async () => {
    const { api, calls } = mockApi(openRoutes({ versions: [] }));
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true } });
    expect(r.isError).toBeFalsy();
    const body = calls.find((c) => c.method === 'POST')!.body as { baseVersion: number; flagProposal: { defaultVariation: string } };
    expect(body.baseVersion).toBe(0);
    expect(body.flagProposal.defaultVariation).toBe('v-off');
  });

  it('a deleted segment or variation in the snapshot is sent by id', async () => {
    const snap = snapshot({
      rules: [{
        description: null, variation: { id: 'v-gone', key: null, name: null }, segment: { id: 'seg-gone', key: null, name: null },
        rolloutPercentage: null, bucketBy: null, conditionGroups: [],
      }],
    });
    const { api, calls } = mockApi(openRoutes({ snap }));
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true } });
    expect(r.isError).toBeFalsy();
    const rule = (calls.find((c) => c.method === 'POST')!.body as { flagProposal: { rules: { variation: string; segment: string }[] } })
      .flagProposal.rules[0];
    expect(rule.segment).toBe('seg-gone');
    expect(rule.variation).toBe('v-gone');
  });

  it('a flag with no configuration in the environment needs defaultVariationId', async () => {
    const routes = openRoutes({ versions: [] });
    routes[1] = { ...routes[1], json: { flagKey: 'checkout', differences: [] } };
    const { api, calls } = mockApi(routes);
    const client = await connectClient({ api, org: ORG });
    const refused = await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true } });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('defaultVariationId');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);

    const r = await client.callTool({
      name: 'propose_flag_change', arguments: { ...open, enabled: true, defaultVariationId: 'v-on' },
    });
    expect(r.isError).toBeFalsy();
    const body = calls.find((c) => c.method === 'POST')!.body as { baseVersion: number; flagProposal: Record<string, unknown> };
    expect(body.baseVersion).toBe(0);
    expect(body.flagProposal).toEqual({ isEnabled: true, defaultVariation: 'v-on', rules: [], prerequisites: [] });
  });

  it('a rule without variationId is refused before any request', async () => {
    const { api, calls } = mockApi(openRoutes());
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'propose_flag_change',
      arguments: { ...open, rules: [{ variationId: 'v-on' }, { userSegmentId: 'seg-1' }] },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('rules[1] needs variationId');
    expect(calls).toHaveLength(0);
  });

  it('rules replace the list and map to proposal field names', async () => {
    const { api, calls } = mockApi(openRoutes());
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'propose_flag_change',
      arguments: { ...open, rules: [{ variationId: 'v-on', userSegmentId: 'seg-1', rolloutPercentage: 20 }] },
    });
    expect(r.isError).toBeFalsy();
    const proposal = (calls.find((c) => c.method === 'POST')!.body as { flagProposal: { rules: unknown[] } }).flagProposal;
    expect(proposal.rules).toEqual([
      { variation: 'v-on', segment: 'seg-1', rolloutPercentage: 20, conditionGroups: [] },
    ]);
  });

  it('defaultVariationId and prerequisites replace the current ones', async () => {
    const { api, calls } = mockApi(openRoutes());
    const client = await connectClient({ api, org: ORG });
    await client.callTool({
      name: 'propose_flag_change', arguments: { ...open, defaultVariationId: 'true', prerequisites: [] },
    });
    const proposal = (calls.find((c) => c.method === 'POST')!.body as { flagProposal: Record<string, unknown> }).flagProposal;
    expect(proposal.defaultVariation).toBe('true');
    expect(proposal.prerequisites).toEqual([]);
    expect(proposal.isEnabled).toBe(false);
  });

  it('opening with no change and no title is refused before any request', async () => {
    const { api, calls } = mockApi(openRoutes());
    const client = await connectClient({ api, org: ORG });
    const noChange = await client.callTool({ name: 'propose_flag_change', arguments: open });
    expect(noChange.isError).toBe(true);
    expect(text(noChange)).toContain('enabled, defaultVariationId, rules or prerequisites');
    const noTitle = await client.callTool({
      name: 'propose_flag_change', arguments: { project: 'web', flag: 'checkout', environment: 'production', enabled: true },
    });
    expect(noTitle.isError).toBe(true);
    expect(text(noTitle)).toContain('title');
    const noEnv = await client.callTool({
      name: 'propose_flag_change', arguments: { project: 'web', flag: 'checkout', title: 't', enabled: true },
    });
    expect(noEnv.isError).toBe(true);
    expect(text(noEnv)).toContain('environment');
    expect(calls).toHaveLength(0);
  });

  it('sends an Idempotency-Key and the reason header on the POST', async () => {
    const { api, calls } = mockApi(openRoutes());
    const client = await connectClient({ api, org: ORG });
    await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true, reason: 'ship it' } });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.headers['Idempotency-Key']).toMatch(UUID);
    expect(post.headers['X-Intent-Reason']).toBe(encodeURIComponent('ship it'));
  });

  it('a stale refusal says to call again', async () => {
    const { api } = mockApi(openRoutes({
      post: { status: 409, json: { error: 'change_request_stale', message: 'The flag is at version 8.' } },
    }));
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true } });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Call propose_flag_change again');
  });

  it('a proposal naming something since deleted gets a recovery line', async () => {
    const { api } = mockApi(openRoutes({
      post: { status: 400, json: { error: 'validation_failed', message: 'One or more fields are invalid.', fields: { 'flagProposal.rules[0].segment': ['No such segment.'] } } },
    }));
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true } });
    expect(text(r)).toContain('no longer exists');
  });

  it('describes bucketBy as user_id when omitted, not "keep the current value"', async () => {
    const { api } = mockApi([]);
    const client = await connectClient({ api, org: ORG });
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === 'propose_flag_change')!.inputSchema as unknown as {
      properties: { rules: { items: { properties: { bucketBy: { description: string } } } } };
    };
    const bucketBy = schema.properties.rules.items.properties.bucketBy.description;
    expect(bucketBy).toContain('user_id');
    expect(bucketBy).not.toContain('keep the current value');
  });

  it('approval_not_required points at the direct write tools', async () => {
    const { api } = mockApi(openRoutes({
      post: { status: 409, json: { error: 'approval_not_required', message: 'Nothing here requires approval.' } },
    }));
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'propose_flag_change', arguments: { ...open, enabled: true } });
    expect(text(r)).toContain('toggle_flag');
  });

  describe('revising', () => {
    const proposed = snapshot({ isEnabled: true });
    const reviseRoutes = (request: Record<string, unknown>, o: { patch?: Partial<Route> } = {}): Route[] => [
      // Not stale: the request was written against the head.
      { method: 'GET', path: `${CR}/cr-1`, json: created({ baseVersion: 9, ...request }) },
      { method: 'GET', path: VERSIONS, query: { limit: '1' }, json: { items: [{ version: 9 }], next_cursor: null } },
      { method: 'PATCH', path: `${CR}/cr-1`, json: created({ proposalRevision: 2, baseVersion: 9 }), ...o.patch },
    ];

    it('starts from the request\'s proposal and PATCHes with the new head', async () => {
      const { api, calls } = mockApi(reviseRoutes({ proposedFlag: proposed }));
      const client = await connectClient({ api, org: ORG });
      const r = await client.callTool({
        name: 'propose_flag_change', arguments: { project: 'web', change_request: 'cr-1', enabled: false },
      });
      expect(r.isError).toBeFalsy();
      const patch = calls.find((c) => c.method === 'PATCH')!;
      expect(patch.body).toEqual({
        flagProposal: { ...snapshotToProposal(proposed as never), isEnabled: false },
        baseVersion: 9,
      });
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      expect(calls.some((c) => c.url.includes('/compare'))).toBe(false);
      expect((r.structuredContent as { next_steps: string[] }).next_steps[0]).toContain('proposalRevision: 2');
    });

    it('rebases unchanged when no change is passed, and sends a new title', async () => {
      const { api, calls } = mockApi(reviseRoutes({ proposedFlag: proposed }));
      const client = await connectClient({ api, org: ORG });
      const r = await client.callTool({
        name: 'propose_flag_change', arguments: { project: 'web', change_request: 'cr-1', title: 'Renamed' },
      });
      expect(r.isError).toBeFalsy();
      expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({
        flagProposal: snapshotToProposal(proposed as never), baseVersion: 9, title: 'Renamed',
      });
    });

    it('a segment request is refused without a PATCH', async () => {
      const { api, calls } = mockApi(reviseRoutes({ kind: 'segment', flagKey: null, segmentKey: 'beta' }));
      const client = await connectClient({ api, org: ORG });
      const r = await client.callTool({
        name: 'propose_flag_change', arguments: { project: 'web', change_request: 'cr-1', enabled: false },
      });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('change request cr-1 is a segment request: use propose_segment_change');
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    });

    it('a flag or environment that differs from the request\'s is refused without a PATCH', async () => {
      const { api, calls } = mockApi(reviseRoutes({ proposedFlag: proposed }));
      const client = await connectClient({ api, org: ORG });
      const r = await client.callTool({
        name: 'propose_flag_change',
        arguments: { project: 'web', change_request: 'cr-1', environment: 'staging', enabled: false },
      });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('production');
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
    });

    it('a request that is no longer pending is refused before any other read', async () => {
      const { api, calls } = mockApi(reviseRoutes({ proposedFlag: proposed, status: 'applied' }));
      const client = await connectClient({ api, org: ORG });
      const r = await client.callTool({
        name: 'propose_flag_change', arguments: { project: 'web', change_request: 'cr-1', enabled: false },
      });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('without change_request');
      expect(calls).toHaveLength(1);
    });

    describe('a stale request', () => {
      // Written against v7; v8 (someone else) moved the head to 9 and replaced the rules.
      const base = snapshot();
      const theirRules = [{
        description: 'Staff', variation: { id: 'v-on', key: 'true', name: 'On' }, segment: null,
        rolloutPercentage: null, bucketBy: null,
        conditionGroups: [{ operator: 'And', conditions: [{ attribute: 'staff', operator: 'Equals', values: ['1'], negate: false }] }],
      }];
      const current = snapshot({ rules: theirRules });
      const staleRoutes = (mine: Record<string, unknown>, o: { base?: Partial<Route> } = {}): Route[] => [
        { method: 'GET', path: `${CR}/cr-1`, json: created({ baseVersion: 7, proposedFlag: mine }) },
        { method: 'GET', path: VERSIONS, query: { limit: '1' }, json: { items: [{ version: 9 }], next_cursor: null } },
        {
          method: 'GET', path: COMPARE, query: { base: 'production', other: 'production' },
          json: { flagKey: 'checkout', differences: [], base: { snapshot: current }, other: { snapshot: current } },
        },
        { method: 'GET', path: `${VERSIONS}/7`, json: { version: 7, config: base }, ...o.base },
        { method: 'PATCH', path: `${CR}/cr-1`, json: created({ proposalRevision: 2, baseVersion: 9 }) },
      ];

      it('keeps the change made since it was opened in sections the request did not touch', async () => {
        const { api, calls } = mockApi(staleRoutes(snapshot({ isEnabled: true })));
        const client = await connectClient({ api, org: ORG });
        const r = await client.callTool({
          name: 'propose_flag_change', arguments: { project: 'web', change_request: 'cr-1' },
        });
        expect(r.isError).toBeFalsy();
        const patch = calls.find((c) => c.method === 'PATCH')!;
        expect(patch.body).toEqual({
          flagProposal: { ...snapshotToProposal(current as never), isEnabled: true },
          baseVersion: 9,
        });
        expect((r.structuredContent as { rebased: unknown }).rebased).toEqual({
          from: 7, to: 9, kept_current: ['rules'],
        });
        // The head is read before the configuration, and the configuration before the base.
        const order = ['/versions?', '/compare', '/versions/7'].map((u) => calls.findIndex((c) => c.url.includes(u)));
        expect(order).toEqual([...order].sort((a, b) => a - b));
      });

      it('a section both sides changed is refused, naming what to pass', async () => {
        const mineRules = [{ ...theirRules[0], description: 'Mine' }];
        const { api, calls } = mockApi(staleRoutes(snapshot({ rules: mineRules })));
        const client = await connectClient({ api, org: ORG });
        const r = await client.callTool({
          name: 'propose_flag_change', arguments: { project: 'web', change_request: 'cr-1' },
        });
        expect(r.isError).toBe(true);
        expect(text(r)).toContain('rules');
        expect(text(r)).toContain('version 7');
        expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
      });

      it('passing the conflicting section settles it', async () => {
        const mineRules = [{ ...theirRules[0], description: 'Mine' }];
        const { api, calls } = mockApi(staleRoutes(snapshot({ rules: mineRules })));
        const client = await connectClient({ api, org: ORG });
        const r = await client.callTool({
          name: 'propose_flag_change',
          arguments: { project: 'web', change_request: 'cr-1', rules: [{ variationId: 'v-on', description: 'Final' }] },
        });
        expect(r.isError).toBeFalsy();
        const proposal = (calls.find((c) => c.method === 'PATCH')!.body as { flagProposal: { rules: unknown[] } }).flagProposal;
        expect(proposal.rules).toEqual([{ description: 'Final', variation: 'v-on', segment: null, conditionGroups: [] }]);
      });

      it('without the base version, every section that differs from now must be passed', async () => {
        const { api, calls } = mockApi(staleRoutes(snapshot({ isEnabled: true }), {
          base: { status: 404, json: { error: 'not_found', message: 'No version 7.' } },
        }));
        const client = await connectClient({ api, org: ORG });
        const refused = await client.callTool({
          name: 'propose_flag_change', arguments: { project: 'web', change_request: 'cr-1' },
        });
        expect(refused.isError).toBe(true);
        expect(text(refused)).toContain('enabled');
        expect(text(refused)).toContain('rules');
        const r = await client.callTool({
          name: 'propose_flag_change',
          arguments: { project: 'web', change_request: 'cr-1', enabled: true, rules: [] },
        });
        expect(r.isError).toBeFalsy();
        expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
      });
    });

    it('a closed request says to omit change_request to open a new one', async () => {
      const { api } = mockApi(reviseRoutes({ proposedFlag: proposed }, {
        patch: { status: 409, json: { error: 'change_request_closed', message: 'It was applied.' } },
      }));
      const client = await connectClient({ api, org: ORG });
      const r = await client.callTool({
        name: 'propose_flag_change', arguments: { project: 'web', change_request: 'cr-1', enabled: false },
      });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain('without change_request');
    });
  });
});

describe('propose_segment_change', () => {
  const SEGMENT = `${PROJECT}/segments/beta`;
  const segment = (o: Record<string, unknown> = {}) => ({
    id: 'seg-1', key: 'beta', name: 'Beta testers', description: 'Opted in',
    conditions: [{ id: 'c-1', attribute: 'plan', operator: 'Equals', values: ['pro'], negate: false }],
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', version: 4, ...o,
  });
  const segmentRequest = (o: Record<string, unknown> = {}) => created({
    kind: 'segment', flagKey: null, flagId: null, environmentKey: null, environmentId: null,
    segmentKey: 'beta', segmentId: 'seg-1', ...o,
  });
  const conditions = [{ attribute: 'country', operator: 'In', values: ['DE', 'FR'], negate: false }];

  it('opens a segment request from the segment\'s current state and version', async () => {
    const { api, calls } = mockApi([
      { method: 'GET', path: SEGMENT, json: segment() },
      { method: 'POST', path: CR, status: 201, json: segmentRequest() },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'propose_segment_change',
      arguments: { project: 'web', segment: 'beta', title: 'EU only', conditions, reason: 'gdpr' },
    });
    expect(r.isError).toBeFalsy();
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({
      kind: 'segment', segmentKey: 'beta',
      segmentProposal: { name: 'Beta testers', description: 'Opted in', conditions },
      baseVersion: 4, title: 'EU only',
    });
    expect(post.headers['Idempotency-Key']).toMatch(UUID);
    expect(post.headers['X-Intent-Reason']).toBe('gdpr');
    expect((r.structuredContent as { next_steps: string[] }).next_steps).toHaveLength(2);
  });

  it('keeps the current conditions without their ids when only the name changes', async () => {
    const { api, calls } = mockApi([
      { method: 'GET', path: SEGMENT, json: segment() },
      { method: 'POST', path: CR, status: 201, json: segmentRequest() },
    ]);
    const client = await connectClient({ api, org: ORG });
    await client.callTool({
      name: 'propose_segment_change', arguments: { project: 'web', segment: 'beta', title: 't', name: 'Beta' },
    });
    expect((calls.find((c) => c.method === 'POST')!.body as { segmentProposal: unknown }).segmentProposal).toEqual({
      name: 'Beta', description: 'Opted in',
      conditions: [{ attribute: 'plan', operator: 'Equals', values: ['pro'], negate: false }],
    });
  });

  it('segmentDescription "" clears the description', async () => {
    const { api, calls } = mockApi([
      { method: 'GET', path: SEGMENT, json: segment() },
      { method: 'POST', path: CR, status: 201, json: segmentRequest() },
    ]);
    const client = await connectClient({ api, org: ORG });
    await client.callTool({
      name: 'propose_segment_change', arguments: { project: 'web', segment: 'beta', title: 't', segmentDescription: '' },
    });
    const proposal = (calls.find((c) => c.method === 'POST')!.body as { segmentProposal: { description: string } }).segmentProposal;
    expect(proposal.description).toBe('');
  });

  it('opening with no change, no title or no segment is refused before any request', async () => {
    const { api, calls } = mockApi([]);
    const client = await connectClient({ api, org: ORG });
    const noChange = await client.callTool({
      name: 'propose_segment_change', arguments: { project: 'web', segment: 'beta', title: 't' },
    });
    expect(noChange.isError).toBe(true);
    expect(text(noChange)).toContain('name, segmentDescription or conditions');
    const noSegment = await client.callTool({
      name: 'propose_segment_change', arguments: { project: 'web', title: 't', name: 'x' },
    });
    expect(text(noSegment)).toContain('segment');
    expect(calls).toHaveLength(0);
  });

  it('revising a flag request is refused without a PATCH', async () => {
    const { api, calls } = mockApi([{ method: 'GET', path: `${CR}/cr-1`, json: created() }]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'propose_segment_change', arguments: { project: 'web', change_request: 'cr-1', name: 'x' },
    });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('change request cr-1 is a flag request: use propose_flag_change');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('revising PATCHes onto the request\'s proposal with the segment\'s current version', async () => {
    const proposedSegment = { name: 'Beta v2', description: null, conditions: [] };
    const { api, calls } = mockApi([
      { method: 'GET', path: `${CR}/cr-1`, json: segmentRequest({ proposedSegment, baseVersion: 6 }) },
      { method: 'GET', path: SEGMENT, json: segment({ version: 6 }) },
      { method: 'PATCH', path: `${CR}/cr-1`, json: segmentRequest({ proposalRevision: 3 }) },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'propose_segment_change', arguments: { project: 'web', change_request: 'cr-1', conditions },
    });
    expect(r.isError).toBeFalsy();
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({
      segmentProposal: { name: 'Beta v2', description: null, conditions }, baseVersion: 6,
    });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('a stale segment request needs every section that differs from the segment now', async () => {
    // Opened at v4; the segment is at v6 and has no version history to merge against.
    const proposedSegment = { name: 'Beta testers', description: 'Opted in', conditions };
    const routes: Route[] = [
      { method: 'GET', path: `${CR}/cr-1`, json: segmentRequest({ proposedSegment, baseVersion: 4 }) },
      { method: 'GET', path: SEGMENT, json: segment({ version: 6 }) },
      { method: 'PATCH', path: `${CR}/cr-1`, json: segmentRequest({ proposalRevision: 3 }) },
    ];
    const { api, calls } = mockApi(routes);
    const client = await connectClient({ api, org: ORG });
    const refused = await client.callTool({
      name: 'propose_segment_change', arguments: { project: 'web', change_request: 'cr-1' },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('conditions');
    expect(text(refused)).not.toContain('name,');
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);

    const r = await client.callTool({
      name: 'propose_segment_change', arguments: { project: 'web', change_request: 'cr-1', conditions },
    });
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent as { rebased: unknown }).rebased).toEqual({ from: 4, to: 6, kept_current: [] });
  });

  it('a stale refusal says to call it again, and approval_not_required points at manage_segment', async () => {
    for (const [code, expected] of [
      ['change_request_stale', 'Call propose_segment_change again'],
      ['approval_not_required', 'manage_segment'],
      ['change_request_closed', 'Call propose_segment_change without change_request'],
    ]) {
      const { api } = mockApi([
        { method: 'GET', path: SEGMENT, json: segment() },
        { method: 'POST', path: CR, status: 409, json: { error: code, message: 'Refused.' } },
      ]);
      const client = await connectClient({ api, org: ORG });
      const r = await client.callTool({
        name: 'propose_segment_change', arguments: { project: 'web', segment: 'beta', title: 't', name: 'x' },
      });
      expect(text(r)).toContain(expected);
    }
  });
});
