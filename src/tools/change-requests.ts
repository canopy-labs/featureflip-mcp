import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enc } from '../client.js';
import { okJson, run } from '../errors.js';
import type { ToolContext } from './context.js';
import { apiOutput } from './outputs.js';
import {
  environmentParam,
  flagParam,
  freezeOverrideError,
  freezeOverrideParam,
  pagination,
  projectParam,
  reasonParam,
} from './params.js';

// Change requests (#1315): a proposed change to one flag's configuration in one environment, or to one segment,
// that waits for the approvals its environments require before anyone can apply it.

export const changeRequestParam = z.string().describe('Change request id (from list_change_requests or a propose tool)');

export function changeRequestsPath(ctx: ToolContext, project: string): string {
  return `/api/v1/orgs/${enc(ctx.org)}/projects/${enc(project)}/change-requests`;
}

const ROUTE = 'GET /api/v1/orgs/{org}/projects/{project}/change-requests';
const ACTION_ROUTE = 'POST /api/v1/orgs/{org}/projects/{project}/change-requests/{id}';
const CLOSED = 'It was already applied, declined or withdrawn.';

/**
 * Every change-request route answers 404 while approval workflows aren't available to the organization and none of
 * its environments requires approval (#6598), so a 404 here rarely means a mistyped id alone.
 */
export const CHANGE_REQUESTS_NOT_FOUND =
  'Note: 404 can also mean change requests are not available to this organization: approval workflows are not ' +
  'enabled for it and none of its environments requires approval. Or a service token does not include this project.';

export function registerChangeRequestTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'list_change_requests',
    {
      title: 'List change requests',
      description:
        'List change requests in a project, newest first. Filter by status, environment, flag or segment; mine: true ' +
        'lists only the ones you opened, and status: "pending" alone lists everything awaiting review. Items carry no ' +
        'currentFlag/currentSegment: read one with get_change_request to compare its proposal with what is live.',
      inputSchema: z.object({
        project: projectParam,
        status: z
          .enum(['pending', 'applied', 'declined', 'withdrawn'])
          .optional()
          .describe('Only requests in this state'),
        environment: environmentParam.optional().describe('Only requests for this environment key'),
        flag: flagParam.optional().describe('Only requests for this flag key or id'),
        segment: z.string().optional().describe('Only requests for this segment key or id'),
        mine: z.boolean().optional().describe('true: only requests you opened (false or omitted: everyone\'s)'),
        ...pagination,
      }),
      outputSchema: apiOutput(ROUTE),
      annotations: { readOnlyHint: true },
    },
    async ({ project, status, environment, flag, segment, mine, limit, cursor }) =>
      run(async () =>
        okJson(
          await ctx.api.request('GET', changeRequestsPath(ctx, project), {
            query: { status, environment, flag, segment, mine, limit, cursor },
          }),
        ),
        { notFoundHint: CHANGE_REQUESTS_NOT_FOUND },
      ),
  );

  server.registerTool(
    'get_change_request',
    {
      title: 'Get change request',
      description:
        'Read one change request: the proposal (proposedFlag or proposedSegment) beside what the target holds now ' +
        '(currentFlag or currentSegment), approvals against requiredApprovals, stale (the target changed since the ' +
        'proposal was written, so it cannot be applied until the requester rebases it), reviews, and ' +
        'proposalRevision, which review_change_request needs. A closed request also carries flagAtClose or ' +
        'segmentAtClose, what the target held when it closed (for an applied one, what the apply replaced): compare ' +
        'the proposal with that to see what it changed.',
      inputSchema: z.object({ project: projectParam, change_request: changeRequestParam }),
      outputSchema: apiOutput(`${ROUTE}/{id}`),
      annotations: { readOnlyHint: true },
    },
    async ({ project, change_request }) =>
      run(async () =>
        okJson(await ctx.api.request('GET', `${changeRequestsPath(ctx, project)}/${enc(change_request)}`)),
        { notFoundHint: CHANGE_REQUESTS_NOT_FOUND },
      ),
  );

  const actionUrl = (project: string, changeRequest: string, action: string) =>
    `${changeRequestsPath(ctx, project)}/${enc(changeRequest)}/${action}`;

  server.registerTool(
    'review_change_request',
    {
      title: 'Review a change request',
      description:
        'Approve or decline a change request. Read it with get_change_request first and review its proposedFlag ' +
        'against currentFlag (or proposedSegment against currentSegment), then pass the proposalRevision you read. ' +
        'A decline closes the request. The requester can\'t review their own request, and the reviewer needs the ' +
        'approver role the environment names. Needs a personal access token (ffp_).',
      inputSchema: z.object({
        project: projectParam,
        change_request: changeRequestParam,
        decision: z.enum(['approve', 'decline']).describe('approve counts toward the approvals it needs; decline closes it'),
        proposalRevision: z
          .number()
          .int()
          .min(1)
          .describe("The request's proposalRevision when you read it with get_change_request"),
        comment: z.string().optional().describe('Note for the requester and other reviewers'),
      }),
      outputSchema: apiOutput(`${ACTION_ROUTE}/reviews`),
      annotations: { destructiveHint: false },
    },
    async ({ project, change_request, decision, proposalRevision, comment }) =>
      run(
        async () =>
          okJson(
            await ctx.api.request('POST', actionUrl(project, change_request, 'reviews'), {
              body: { decision, proposalRevision, comment },
              idempotencyKey: randomUUID(),
            }),
          ),
        {
          notFoundHint: CHANGE_REQUESTS_NOT_FOUND,
          hints: {
            change_request_stale:
              'The requester revised it after the proposalRevision you sent. Read it again with get_change_request ' +
              'and review the current proposal.',
            self_approval_not_allowed: 'You opened this request; someone else with the approver role must review it.',
            change_request_already_reviewed: 'You already gave this decision on the current revision.',
            change_request_closed: CLOSED,
          },
        },
      ),
  );

  server.registerTool(
    'apply_change_request',
    {
      title: 'Apply a change request',
      description:
        'Make an approved change request live: its proposal replaces the target\'s configuration. Allowed to the ' +
        'requester and to anyone who may approve it in every environment it reaches. A change freeze still applies ' +
        '(423 change_frozen). The request\'s own change reason is recorded; pass reason only when it was opened ' +
        'without one and the environment now requires one (422 change_reason_required). Needs a personal access ' +
        'token (ffp_).',
      inputSchema: z.object({
        project: projectParam,
        change_request: changeRequestParam,
        reason: reasonParam,
        freeze_override: freezeOverrideParam,
      }),
      outputSchema: apiOutput(`${ACTION_ROUTE}/apply`),
      annotations: { destructiveHint: true },
    },
    async ({ project, change_request, reason, freeze_override }) => {
      const bad = freezeOverrideError(freeze_override, reason);
      if (bad) return bad;
      return run(
        async () =>
          okJson(
            await ctx.api.request('POST', actionUrl(project, change_request, 'apply'), {
              reason,
              freezeOverride: freeze_override,
              idempotencyKey: randomUUID(),
            }),
          ),
        {
          notFoundHint: CHANGE_REQUESTS_NOT_FOUND,
          hints: {
            change_request_stale:
              'The target changed since the proposal was written. The requester rebases it with propose_flag_change ' +
              'or propose_segment_change and change_request set: that keeps the changes made since, asks again ' +
              'for anything both sides changed, and voids its approvals.',
            change_request_not_approved:
              "It doesn't have the approvals it needs now: get_change_request shows approvals against requiredApprovals.",
            change_request_closed: CLOSED,
          },
        },
      );
    },
  );

  server.registerTool(
    'withdraw_change_request',
    {
      title: 'Withdraw a change request',
      description:
        'Withdraw a pending change request so it can no longer be reviewed or applied. The requester, or an ' +
        'organization Admin or Owner, may withdraw it. Needs a personal access token (ffp_).',
      inputSchema: z.object({ project: projectParam, change_request: changeRequestParam }),
      outputSchema: apiOutput(`${ACTION_ROUTE}/withdraw`),
      annotations: { destructiveHint: false },
    },
    async ({ project, change_request }) =>
      run(
        async () =>
          okJson(
            await ctx.api.request('POST', actionUrl(project, change_request, 'withdraw'), {
              idempotencyKey: randomUUID(),
            }),
          ),
        { hints: { change_request_closed: CLOSED }, notFoundHint: CHANGE_REQUESTS_NOT_FOUND },
      ),
  );
}
