import { describe, it, expect } from 'vitest';
import { ApiError } from '../src/client.js';
import { okJson, errorResult, run } from '../src/errors.js';

describe('okJson', () => {
  it('wraps data as pretty JSON text content', () => {
    const result = okJson({ a: 1 });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]).toEqual({ type: 'text', text: JSON.stringify({ a: 1 }, null, 2) });
  });
});

describe('errorResult', () => {
  it('flag_policy_violation lists every violation with rule, field and message', () => {
    const t = errorResult(
      new ApiError(422, {
        error: 'flag_policy_violation',
        message: 'The project flag policy refuses this flag.',
        policy_violations: [
          { rule: 'key_prefix', field: 'key', message: 'Key must start with one of: api-, web-' },
          { rule: 'owner_required', field: 'ownerEmail', message: 'An owner is required' },
        ],
      } as never),
    ).content[0].text;
    expect(t).toContain('key_prefix');
    expect(t).toContain('Key must start with one of: api-, web-');
    expect(t).toContain('ownerEmail');
    expect(t).toContain('An owner is required');
  });

  const frozen = (cf: Record<string, unknown>) =>
    errorResult(new ApiError(423, { error: 'change_frozen', message: 'Frozen', change_freeze: cf } as never)).content[0].text;

  it('change_frozen names the window, environment and end, and the override path', () => {
    const t = frozen({ id: 'i', name: 'Black Friday', environment_key: 'production', ends_at: '2026-11-30T00:00:00Z', can_override: true });
    expect(t).toContain('Black Friday');
    expect(t).toContain('production');
    expect(t).toContain('2026-11-30T00:00:00Z');
    expect(t).toContain('freeze_override: true');
    expect(t).toContain('reason');
  });

  it('change_frozen from an older server (no change_freeze slot) keeps the message and adds no override hint', () => {
    const t = errorResult(new ApiError(423, { error: 'change_frozen', message: 'Production is frozen' })).content[0].text;
    expect(t).toContain('Production is frozen');
    expect(t).not.toContain('freeze_override');
  });

  it('change_frozen without override tells the agent to ask an Owner or Admin, and an open end reads "until it is ended"', () => {
    const t = frozen({ id: 'i', name: 'Incident', environment_key: 'staging', ends_at: null, can_override: false });
    expect(t).toContain('until it is ended');
    expect(t).toContain('Owner or Admin');
    expect(t).not.toContain('freeze_override: true');
  });

  const approvalRequired = (message: string, approval?: { environment_keys: string[]; can_propose: boolean }) =>
    errorResult(new ApiError(409, { error: 'approval_required', message, ...(approval ? { approval } : {}) }))
      .content[0].text;

  it('approval_required that can be proposed points at propose_flag_change and the review/apply path', () => {
    const t = approvalRequired(
      "Changes to 'production' need an approved change request. Propose one with POST /api/v1/orgs/acme/projects/web/change-requests.",
      { environment_keys: ['production'], can_propose: true },
    );
    expect(t).toContain("Changes to 'production' need an approved change request.");
    expect(t).toContain('propose_flag_change');
    expect(t).toContain('propose_segment_change');
    expect(t).toContain('review_change_request');
    expect(t).toContain('apply_change_request');
    expect(t).toContain('in production');
  });

  it('approval_required for a service token says it needs a personal access token, not propose_flag_change (#6611)', () => {
    const t = errorResult(
      new ApiError(
        409,
        {
          error: 'approval_required',
          message: "Changes to 'production' need an approved change request.",
          approval: { environment_keys: ['production'], can_propose: true },
        },
        true,
      ),
    ).content[0].text;
    expect(t).toContain('service token (ffs_)');
    expect(t).toContain('personal access token (ffp_)');
    expect(t).not.toContain('Propose it instead');
    expect(t).not.toContain('review_change_request');
  });

  it('approval_required that cannot be proposed never mentions change requests', () => {
    const t = approvalRequired(
      "Changes to 'production' need approval, and a change request can't carry this kind of change. It needs a role that can skip approval there: Admin or Owner.",
      { environment_keys: ['production', 'staging'], can_propose: false },
    );
    expect(t).toContain('who can make it in production, staging');
    expect(t).not.toContain('propose_flag_change');
    expect(t).not.toContain('propose_segment_change');
    expect(t).not.toContain('change_request');
  });

  it.each([
    [
      'BypassOnly with no role that may skip approval',
      "Changes to 'production' need approval, and a change request can't carry this kind of change. Nobody can make it while approval is required there, because no role may skip approval. An Owner can change the environment's approval settings.",
    ],
    [
      'an Enable trigger',
      "An Enable trigger can't turn the flag on in 'production': changes there need approval, which a trigger can't give or skip, so every firing would be refused.",
    ],
  ])('approval_required that cannot be proposed (%s) defers to the message instead of promising a role', (_, message) => {
    const t = approvalRequired(message, { environment_keys: ['production'], can_propose: false });
    expect(t).toContain(message);
    expect(t).not.toContain('names the role');
    expect(t).not.toContain('ask them');
    expect(t).toContain('The message above says');
  });

  it('approval_required from an older server (no approval slot) keeps the message and adds no route hint', () => {
    const t = approvalRequired("Changes to 'production' need approval.");
    expect(t).toContain("Changes to 'production' need approval.");
    expect(t).not.toContain('propose_');
    expect(t).not.toContain('skip approval');
  });

  const err409 = (code: string) =>
    new ApiError(409, { error: code, message: 'Refused.', docs_url: `https://featureflip.io/docs/management-api/errors/${code}` });

  it('hints option appends the line for the matching code only, before Docs', () => {
    const t = errorResult(err409('change_request_stale'), {
      hints: { change_request_stale: 'HINT-A', change_request_closed: 'HINT-B' },
    }).content[0].text;
    expect(t).toContain('HINT-A');
    expect(t).not.toContain('HINT-B');
    expect(t.indexOf('HINT-A')).toBeLessThan(t.indexOf('Docs:'));
  });

  it('run passes its options to errorResult', async () => {
    const result = await run(
      async () => {
        throw err409('change_request_closed');
      },
      { hints: { change_request_closed: 'HINT-C' } },
    );
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('HINT-C');
  });

  it('renders envelope details including hints', () => {
    const err = new ApiError(404, {
      error: 'not_found',
      message: 'Flag "chekout" not found',
      did_you_mean: ['checkout'],
      next_actions: [{ method: 'GET', path: '/api/v1/orgs/acme/projects/web/flags' }],
      docs_url: 'https://featureflip.io/docs/management-api/errors/not_found',
    });
    const result = errorResult(err);
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('404');
    expect(text).toContain('not_found');
    expect(text).toContain('Did you mean: checkout');
    expect(text).toContain('GET /api/v1/orgs/acme/projects/web/flags');
    expect(text).toContain('a service token does not include this project'); // 404 hint
    expect(text).not.toContain('public Management API'); // /api/v1 is GA: no such gate any more (#6598)
  });

  it('lets a tool replace the generic 404 note', () => {
    const r = errorResult(new ApiError(404, { error: 'not_found', message: 'Not found' }), { notFoundHint: 'NF-HINT' });
    expect(r.content[0].text).toContain('NF-HINT');
    expect(r.content[0].text).not.toContain('a service token does not include this project');
  });

  it('renders rate-limit retry hint', () => {
    const result = errorResult(new ApiError(429, { error: 'rate_limited', message: 'Too many requests', retry_after: 12 }));
    expect(result.content[0].text).toContain('retry after 12s');
  });

  it('handles non-ApiError values', () => {
    expect(errorResult(new Error('boom')).content[0].text).toContain('boom');
    expect(errorResult('bad').content[0].text).toContain('bad');
  });

  it('explains a 412 as a concurrent change and says how to recover', () => {
    const r = errorResult(new ApiError(412, { error: 'precondition_failed', message: 'If-Match did not match' }));
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('changed since it was read');
    expect(r.content[0].text).toContain('re-apply');
    // Tools that read before writing (environments, webhooks, rules) recover by being called again.
    expect(r.content[0].text).toContain('call it again');
  });
});

describe('run', () => {
  it('passes through successful results and converts throws', async () => {
    const good = await run(async () => okJson({ ok: true }));
    expect(good.isError).toBeUndefined();
    const bad = await run(async () => {
      throw new ApiError(403, { error: 'forbidden', message: 'requires Member role' });
    });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain('forbidden');
  });
});
