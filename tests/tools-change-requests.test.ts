import { describe, it, expect } from 'vitest';
import { mockApi, connectClient } from './helpers.js';

const ORG = 'acme';
const BASE = `/api/v1/orgs/${ORG}/projects/web/change-requests`;
const text = (r: { content: unknown }) => (r.content as { text: string }[])[0].text;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const changeRequest = (o: Record<string, unknown> = {}) => ({
  id: 'cr-1',
  kind: 'flag',
  flagKey: 'checkout',
  flagId: 'f-1',
  environmentKey: 'production',
  environmentId: 'e-1',
  title: 'Turn on checkout',
  status: 'pending',
  stale: false,
  approvals: 0,
  requiredApprovals: 1,
  approved: false,
  requestedBy: { id: 'u-1', email: 'a@b.c', name: 'A' },
  reviews: [],
  baseVersion: 7,
  currentVersion: 7,
  proposalRevision: 1,
  ...o,
});

describe('change request read tools', () => {
  it('explains a 404 as change requests not being available to the organization (#6598)', async () => {
    const { api } = mockApi([
      { method: 'GET', path: BASE, status: 404, json: { error: 'not_found', message: 'The requested resource was not found.' } },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'list_change_requests', arguments: { project: 'web' } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/change requests are not available to this organization/);
    expect(text(r)).not.toMatch(/public Management API/);
  });

  it('list_change_requests passes status, environment, flag, segment, mine, limit and cursor as query parameters', async () => {
    const items = [changeRequest()];
    const { api, calls } = mockApi([
      {
        method: 'GET',
        path: BASE,
        query: {
          status: 'pending', environment: 'production', flag: 'checkout', segment: 'beta', mine: 'true',
          limit: '5', cursor: 'c1',
        },
        json: { items, next_cursor: null },
      },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'list_change_requests',
      arguments: {
        project: 'web', status: 'pending', environment: 'production', flag: 'checkout', segment: 'beta', mine: true,
        limit: 5, cursor: 'c1',
      },
    });
    expect(r.isError).toBeFalsy();
    expect(calls).toHaveLength(1);
    expect((r.structuredContent as { items: unknown[] }).items).toEqual(items);
  });

  it('list_change_requests sends no filter it was not given', async () => {
    const { api } = mockApi([
      {
        method: 'GET', path: BASE,
        query: { status: null, environment: null, flag: null, segment: null, mine: null },
        json: { items: [], next_cursor: null },
      },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'list_change_requests', arguments: { project: 'web' } });
    expect(r.isError).toBeFalsy();
  });

  it('get_change_request returns the request with currentFlag and proposedFlag', async () => {
    const snapshot = { isEnabled: false, defaultVariation: { id: 'v-off', key: 'false', name: 'Off' }, rules: [] };
    const body = changeRequest({ proposedFlag: { ...snapshot, isEnabled: true }, currentFlag: snapshot });
    const { api } = mockApi([{ method: 'GET', path: `${BASE}/cr-1`, json: body }]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'get_change_request', arguments: { project: 'web', change_request: 'cr-1' } });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(text(r))).toEqual(body);
  });

  it('both read tools are read-only', async () => {
    const { api } = mockApi([]);
    const client = await connectClient({ api, org: ORG });
    const { tools } = await client.listTools();
    for (const name of ['list_change_requests', 'get_change_request']) {
      expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(true);
    }
  });
});

describe('change request write tools', () => {
  const args = { project: 'web', change_request: 'cr-1' };

  it('review sends decision, proposalRevision and comment with an Idempotency-Key', async () => {
    const { api, calls } = mockApi([
      { method: 'POST', path: `${BASE}/cr-1/reviews`, json: changeRequest({ approvals: 1, approved: true }) },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'review_change_request',
      arguments: { ...args, decision: 'approve', proposalRevision: 2, comment: 'lgtm' },
    });
    expect(r.isError).toBeFalsy();
    expect(calls[0].body).toEqual({ decision: 'approve', proposalRevision: 2, comment: 'lgtm' });
    expect(calls[0].headers['Idempotency-Key']).toMatch(UUID);
  });

  it('review without proposalRevision is rejected by the schema', async () => {
    const { api, calls } = mockApi([]);
    const client = await connectClient({ api, org: ORG });
    let refused: boolean;
    try {
      refused = (await client.callTool({ name: 'review_change_request', arguments: { ...args, decision: 'approve' } }))
        .isError === true;
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('a stale review says to read the request again', async () => {
    const { api } = mockApi([
      { method: 'POST', path: `${BASE}/cr-1/reviews`, status: 409, json: { error: 'change_request_stale', message: 'Revised.' } },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'review_change_request', arguments: { ...args, decision: 'decline', proposalRevision: 1 },
    });
    expect(text(r)).toContain('get_change_request');
  });

  it('self-approval says someone else must review', async () => {
    const { api } = mockApi([
      { method: 'POST', path: `${BASE}/cr-1/reviews`, status: 409, json: { error: 'self_approval_not_allowed', message: 'No.' } },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'review_change_request', arguments: { ...args, decision: 'approve', proposalRevision: 1 },
    });
    expect(text(r)).toContain('someone else');
  });

  it('apply sends the reason and freeze override headers', async () => {
    const { api, calls } = mockApi([
      { method: 'POST', path: `${BASE}/cr-1/apply`, json: changeRequest({ status: 'applied' }) },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'apply_change_request', arguments: { ...args, reason: 'INC-1', freeze_override: true },
    });
    expect(r.isError).toBeFalsy();
    expect(calls[0].headers['X-Intent-Reason']).toBe('INC-1');
    expect(calls[0].headers['X-Freeze-Override']).toBe('true');
    expect(calls[0].headers['Idempotency-Key']).toMatch(UUID);
  });

  it('apply with freeze_override and no reason is refused before any request', async () => {
    const { api, calls } = mockApi([]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'apply_change_request', arguments: { ...args, freeze_override: true } });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("apply's change_request_not_approved names approvals against requiredApprovals", async () => {
    const { api } = mockApi([
      { method: 'POST', path: `${BASE}/cr-1/apply`, status: 409, json: { error: 'change_request_not_approved', message: 'Not yet.' } },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'apply_change_request', arguments: args });
    expect(text(r)).toContain('approvals against requiredApprovals');
  });

  it("apply's stale refusal says the requester rebases with change_request", async () => {
    const { api } = mockApi([
      { method: 'POST', path: `${BASE}/cr-1/apply`, status: 409, json: { error: 'change_request_stale', message: 'Moved.' } },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'apply_change_request', arguments: args });
    expect(text(r)).toContain('change_request set');
  });

  it('withdraw posts to /withdraw and returns the closed request', async () => {
    const closed = changeRequest({ status: 'withdrawn' });
    const { api, calls } = mockApi([{ method: 'POST', path: `${BASE}/cr-1/withdraw`, json: closed }]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'withdraw_change_request', arguments: args });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(text(r))).toEqual(closed);
    expect(calls[0].headers['Idempotency-Key']).toMatch(UUID);
  });

  it('a closed request is reported as already closed', async () => {
    const { api } = mockApi([
      { method: 'POST', path: `${BASE}/cr-1/withdraw`, status: 409, json: { error: 'change_request_closed', message: 'Closed.' } },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'withdraw_change_request', arguments: args });
    expect(text(r)).toContain('already applied, declined or withdrawn');
  });

  it('a service-token 403 passes the server\'s message through', async () => {
    const message = 'Change requests are opened, reviewed and applied by people; use a personal access token.';
    const { api } = mockApi([
      { method: 'POST', path: `${BASE}/cr-1/apply`, status: 403, json: { error: 'forbidden', message } },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'apply_change_request', arguments: args });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain(message);
  });

  it('apply is destructive; review and withdraw are not', async () => {
    const { api } = mockApi([]);
    const client = await connectClient({ api, org: ORG });
    const { tools } = await client.listTools();
    const hint = (name: string) => tools.find((t) => t.name === name)?.annotations?.destructiveHint;
    expect(hint('apply_change_request')).toBe(true);
    expect(hint('review_change_request')).toBe(false);
    expect(hint('withdraw_change_request')).toBe(false);
  });
});
