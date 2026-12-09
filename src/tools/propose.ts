import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ApiError, enc } from '../client.js';
import { errorResult, okJson, run, type ToolResult } from '../errors.js';
import type { components } from '../generated/api-types.js';
import { CHANGE_REQUESTS_NOT_FOUND, changeRequestParam, changeRequestsPath } from './change-requests.js';
import type { ToolContext } from './context.js';
import { apiOutputWith } from './outputs.js';
import { environmentParam, flagParam, projectParam, reasonParam } from './params.js';
import { segmentCondition } from './segments.js';
import { ruleSchema } from './targeting.js';

type Schemas = components['schemas'];
type ChangeRequest = Schemas['PublicChangeRequestResponse'];
type FlagProposal = Schemas['PublicFlagProposal'];
type SegmentProposal = Schemas['PublicSegmentProposal'];

// The propose tools (#1315) open a change request, or revise an open one, from the target's current state: the agent
// passes only what it wants changed, as it would to the direct write tools, and everything else is carried over.
// Variations and segments are named by id: a key is null once its target is deleted, and an id round-trips unchanged.

/** A flag's configuration in one environment, as a proposal that changes nothing. */
export function snapshotToProposal(s: Schemas['PublicEnvironmentSnapshot']): FlagProposal {
  return {
    isEnabled: s.isEnabled,
    defaultVariation: s.defaultVariation.id,
    strategy: s.strategy,
    fallthroughRolloutVariation: s.fallthroughRolloutVariation?.id ?? null,
    fallthroughRolloutPercentage: s.fallthroughRolloutPercentage,
    fallthroughBucketBy: s.fallthroughBucketBy,
    rules: s.rules.map((r) => ({
      description: r.description,
      variation: r.variation.id,
      segment: r.segment?.id ?? null,
      rolloutPercentage: r.rolloutPercentage,
      bucketBy: r.bucketBy,
      conditionGroups: r.conditionGroups.map((g) => ({
        operator: g.operator,
        conditions: g.conditions.map(({ attribute, operator, values, negate }) => ({ attribute, operator, values, negate })),
      })),
    })),
    prerequisites: s.prerequisites,
  };
}

/** The parts of a flag proposal a rebase merges as a whole: two edits inside one section can't be told apart. */
export type FlagSection = 'state' | 'defaultVariation' | 'fallthrough' | 'rules' | 'prerequisites';

const FLAG_SECTIONS: Record<FlagSection, (keyof FlagProposal)[]> = {
  state: ['isEnabled'],
  defaultVariation: ['defaultVariation'],
  fallthrough: ['strategy', 'fallthroughRolloutVariation', 'fallthroughRolloutPercentage', 'fallthroughBucketBy'],
  rules: ['rules'],
  prerequisites: ['prerequisites'],
};

/** The propose_flag_change argument that sets each section; the fallthrough rollout has none. */
const FLAG_SECTION_ARGS: Record<FlagSection, string | undefined> = {
  state: 'enabled',
  defaultVariation: 'defaultVariationId',
  fallthrough: undefined,
  rules: 'rules',
  prerequisites: 'prerequisites',
};

const sectionOf = <T>(p: T, fields: (keyof T)[]) => JSON.stringify(fields.map((f) => p[f] ?? null));

/**
 * Moves a request's proposal (`mine`, written against `base`) onto the current configuration (`theirs`), section by
 * section: a section only the other change touched comes from `theirs` (listed in `keptCurrent`), one only the
 * request touched stays as proposed, and one both touched differently is a conflict unless the caller passes it
 * again (`passed`). Without `base` (the version left the history) every section that differs is a conflict.
 * Re-asserting the old proposal on the new base would quietly undo the change that made the request stale.
 */
export function rebaseFlagProposal(
  mine: FlagProposal,
  theirs: FlagProposal,
  base: FlagProposal | undefined,
  passed: ReadonlySet<FlagSection>,
): { proposal: FlagProposal; conflicts: FlagSection[]; keptCurrent: FlagSection[] } {
  const proposal: FlagProposal = { ...mine };
  const conflicts: FlagSection[] = [];
  const keptCurrent: FlagSection[] = [];
  for (const [section, fields] of Object.entries(FLAG_SECTIONS) as [FlagSection, (keyof FlagProposal)[]][]) {
    const m = sectionOf(mine, fields);
    const t = sectionOf(theirs, fields);
    if (m === t || passed.has(section)) continue;
    const b = base ? sectionOf(base, fields) : undefined;
    if (b === m) {
      for (const f of fields) (proposal as Record<string, unknown>)[f] = theirs[f];
      keptCurrent.push(section);
    } else if (b !== t) {
      conflicts.push(section);
    }
  }
  return { proposal, conflicts, keptCurrent };
}

/** A stale request moved onto the current version, and which sections came from the configuration now. */
type Rebased = { from: number; to: number; kept_current: string[] };

const proposeOutput = apiOutputWith('POST /api/v1/orgs/{org}/projects/{project}/change-requests', {
  next_steps: { type: 'array', items: { type: 'string' } },
  rebased: {
    type: 'object',
    description: 'Present when a stale request was rebased: the versions it moved between, and the sections taken ' +
      'from the current configuration because only the change made since touched them',
    properties: {
      from: { type: 'integer' },
      to: { type: 'integer' },
      kept_current: { type: 'array', items: { type: 'string' } },
    },
  },
});

function withNextSteps(request: ChangeRequest, rebased?: Rebased): ToolResult {
  return okJson({
    ...request,
    ...(rebased ? { rebased } : {}),
    next_steps: [
      `Reviewers approve with review_change_request { project, change_request: "${request.id}", decision: "approve", ` +
        `proposalRevision: ${request.proposalRevision} }.`,
      `Once approved, apply_change_request { project, change_request: "${request.id}" } makes it live.`,
    ],
  });
}

/** A segment as a proposal that changes nothing: the GET body's condition ids and _actions are not part of one. */
function segmentToProposal(s: SegmentProposal): SegmentProposal {
  return {
    name: s.name,
    description: s.description,
    conditions: (s.conditions ?? []).map(({ attribute, operator, values, negate }) => ({ attribute, operator, values, negate })),
  };
}

const refuse = (message: string) => errorResult(new Error(message));

const closedHint = (tool: string) =>
  `That request was applied, declined or withdrawn. Call ${tool} without change_request to open a new one.`;

const reviseParam = changeRequestParam
  .optional()
  .describe(
    'Revise this open request of yours instead of opening a new one. A stale request is rebased onto the current ' +
      'version, keeping what changed since; a section both sides changed must be passed again. Voids its approvals',
  );

// A proposal replaces each rule whole, so update_targeting's "omit to keep the current value" doesn't hold here.
const proposedRule = ruleSchema.extend({
  bucketBy: ruleSchema.shape.bucketBy.describe(
    'Context attribute the rule\'s rollout hashes on. Omitted means `user_id`: copy bucketBy from get_targeting to ' +
      'keep what a rule hashes on now, since changing it reshuffles who is in the rollout.',
  ),
});

export function registerProposeTools(server: McpServer, ctx: ToolContext): void {
  const flagBase = (project: string, flag: string) =>
    `/api/v1/orgs/${enc(ctx.org)}/projects/${enc(project)}/flags/${enc(flag)}`;

  // The newest config version, read BEFORE the configuration: if the config moves between the two reads, the
  // proposal's base is older than the head and the server refuses it as stale. The other order could pair an old
  // configuration with a newer base and silently undo the change in between.
  const headVersion = async (project: string, flag: string, environment: string) => {
    const page = await ctx.api.request<Schemas['PublicFlagVersionSummaryPagedResult']>(
      'GET',
      `${flagBase(project, flag)}/environments/${enc(environment)}/versions`,
      { query: { limit: 1 } },
    );
    return page.items[0]?.version ?? 0;
  };

  /** The configuration at one version, as a proposal; undefined when that version isn't in the history. */
  const configAt = async (project: string, flag: string, environment: string, version: number) => {
    if (version < 1) return undefined;
    try {
      const v = await ctx.api.request<Schemas['PublicFlagVersion']>(
        'GET',
        `${flagBase(project, flag)}/environments/${enc(environment)}/versions/${version}`,
      );
      return snapshotToProposal(v.config);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return undefined;
      throw err;
    }
  };

  const currentConfig = async (project: string, flag: string, environment: string) => {
    const comparison = await ctx.api.request<Schemas['PublicFlagComparison']>('GET', `${flagBase(project, flag)}/compare`, {
      query: { base: environment, other: environment },
    });
    return comparison.base?.snapshot;
  };

  server.registerTool(
    'propose_flag_change',
    {
      title: 'Propose a flag change',
      description:
        'Open a change request for one flag in one environment that requires approval. Nothing changes until it is ' +
        'approved and applied. It starts from the environment\'s current configuration and changes only the fields ' +
        'you pass: enabled, defaultVariationId, rules (the complete list, as update_targeting) and prerequisites. Use ' +
        'it after toggle_flag, update_targeting or update_flag_environment_config is refused with approval_required. ' +
        'With change_request it revises your own open request instead, starting from its proposal. A stale request ' +
        'is rebased onto the current version, which is how it becomes applicable again: sections only the change ' +
        'made since touched come from the current configuration, and a section both changed must be passed again. ' +
        'Revising voids its approvals. Needs a personal access token (ffp_): service tokens can\'t open change ' +
        'requests. reason is required when the environment requires a change reason.',
      inputSchema: z.object({
        project: projectParam,
        flag: flagParam.optional().describe('Flag key or id; required unless change_request is set'),
        environment: environmentParam.optional().describe('Environment key; required unless change_request is set'),
        change_request: reviseParam,
        title: z.string().optional().describe('Short summary for reviewers; required to open a request'),
        description: z.string().optional().describe('Longer explanation, for reviewers'),
        enabled: z.boolean().optional().describe('Propose turning the flag on (true) or off (false) in the environment'),
        defaultVariationId: z.string().optional().describe('Variation id or key served on fallthrough'),
        rules: z
          .array(proposedRule)
          .optional()
          .describe('The complete ordered rule list, as update_targeting; rules left out are removed'),
        prerequisites: z
          .array(z.object({ prerequisiteFlagKey: z.string(), expectedVariationKey: z.string() }))
          .optional()
          .describe('Flags that must evaluate to the expected variation first; replaces the whole list ([] clears it)'),
        reason: reasonParam,
      }),
      outputSchema: proposeOutput,
      annotations: { destructiveHint: false },
    },
    async (args) => {
      const { project, change_request, title, description, enabled, defaultVariationId, rules, prerequisites, reason } =
        args;
      const missingVariation = rules?.findIndex((r) => !r.variationId?.trim()) ?? -1;
      if (missingVariation >= 0) {
        return refuse(`rules[${missingVariation}] needs variationId: a proposed rule must name the variation it serves`);
      }
      const changes: Partial<FlagProposal> = {
        ...(enabled !== undefined ? { isEnabled: enabled } : {}),
        ...(defaultVariationId !== undefined ? { defaultVariation: defaultVariationId } : {}),
        ...(rules !== undefined
          ? {
              rules: rules.map((r) => ({
                description: r.description,
                variation: r.variationId!,
                segment: r.userSegmentId ?? null,
                rolloutPercentage: r.rolloutPercentage,
                bucketBy: r.bucketBy,
                // The operator is a free string, as update_targeting takes it: the server refuses an unknown one.
                conditionGroups: (r.conditionGroups ?? []) as Schemas['PublicConditionGroupRequest'][],
              })),
            }
          : {}),
        ...(prerequisites !== undefined ? { prerequisites } : {}),
      };
      const hints = {
        change_request_stale: "The flag's configuration changed while this tool read it. Call propose_flag_change again.",
        approval_not_required:
          'Nothing in this environment requires approval: make the change directly with toggle_flag, ' +
          'update_targeting or update_flag_environment_config.',
        change_request_closed: closedHint('propose_flag_change'),
        validation_failed:
          "If the field above is a rule's variation or segment, or a prerequisite, that thing no longer exists: " +
          'pass rules or prerequisites again without it.',
      };
      const passed = new Set<FlagSection>([
        ...(enabled !== undefined ? (['state'] as const) : []),
        ...(defaultVariationId !== undefined ? (['defaultVariation'] as const) : []),
        ...(rules !== undefined ? (['rules'] as const) : []),
        ...(prerequisites !== undefined ? (['prerequisites'] as const) : []),
      ]);

      if (change_request === undefined) {
        const missing = [
          ...(args.flag === undefined ? ['flag'] : []),
          ...(args.environment === undefined ? ['environment'] : []),
          ...(title?.trim() ? [] : ['title']),
        ];
        if (missing.length) return refuse(`Opening a change request needs ${missing.join(', ')}`);
        if (Object.keys(changes).length === 0) {
          return refuse('Nothing to propose: pass at least one of enabled, defaultVariationId, rules or prerequisites');
        }
        const flag = args.flag!;
        const environment = args.environment!;
        return run(async () => {
          const baseVersion = await headVersion(project, flag, environment);
          const snapshot = await currentConfig(project, flag, environment);
          // No configuration in the environment yet: there is nothing to carry over, so the proposal starts empty.
          const current: Partial<FlagProposal> = snapshot
            ? snapshotToProposal(snapshot)
            : { isEnabled: false, rules: [], prerequisites: [] };
          const flagProposal = { ...current, ...changes };
          if (!flagProposal.defaultVariation) {
            return refuse(
              `Flag ${flag} has no configuration in ${environment} yet: pass defaultVariationId to propose one`,
            );
          }
          const request = await ctx.api.request<ChangeRequest>('POST', changeRequestsPath(ctx, project), {
            body: { kind: 'flag', flagKey: flag, environmentKey: environment, flagProposal, baseVersion, title, description },
            reason,
            idempotencyKey: randomUUID(),
          });
          return withNextSteps(request);
        }, { hints, notFoundHint: CHANGE_REQUESTS_NOT_FOUND });
      }

      return run(async () => {
        const url = `${changeRequestsPath(ctx, project)}/${enc(change_request)}`;
        const request = await ctx.api.request<ChangeRequest>('GET', url);
        if (request.status !== 'pending') return refuse(hints.change_request_closed);
        if (request.kind !== 'flag') {
          return refuse(`change request ${change_request} is a segment request: use propose_segment_change`);
        }
        const flag = request.flagKey ?? request.flagId!;
        const environment = request.environmentKey ?? request.environmentId!;
        if (args.flag !== undefined && args.flag !== request.flagKey && args.flag !== request.flagId) {
          return refuse(`change request ${change_request} is for flag ${flag}, not ${args.flag}`);
        }
        if (
          args.environment !== undefined &&
          args.environment !== request.environmentKey &&
          args.environment !== request.environmentId
        ) {
          return refuse(`change request ${change_request} is for environment ${environment}, not ${args.environment}`);
        }
        if (!request.proposedFlag) return refuse(`change request ${change_request} carries no flag proposal`);
        const baseVersion = await headVersion(project, flag, environment);
        let proposal = snapshotToProposal(request.proposedFlag);
        let rebased: Rebased | undefined;
        if (request.baseVersion < baseVersion) {
          // Stale: the head first, then the configuration, then the request's base, as on open.
          const snapshot = await currentConfig(project, flag, environment);
          if (!snapshot) return refuse(`Flag ${flag} has no configuration in ${environment} to rebase onto`);
          const base = await configAt(project, flag, environment, request.baseVersion);
          const merged = rebaseFlagProposal(proposal, snapshotToProposal(snapshot), base, passed);
          if (merged.conflicts.length) {
            return refuse(rebaseConflict(change_request, request.baseVersion, baseVersion, merged.conflicts, !!base));
          }
          proposal = merged.proposal;
          rebased = { from: request.baseVersion, to: baseVersion, kept_current: merged.keptCurrent };
        }
        const revised = await ctx.api.request<ChangeRequest>('PATCH', url, {
          body: {
            flagProposal: { ...proposal, ...changes },
            baseVersion,
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
          },
          reason,
        });
        return withNextSteps(revised, rebased);
      }, { hints, notFoundHint: CHANGE_REQUESTS_NOT_FOUND });
    },
  );

  const segmentUrl = (project: string, segment: string) =>
    `/api/v1/orgs/${enc(ctx.org)}/projects/${enc(project)}/segments/${enc(segment)}`;

  server.registerTool(
    'propose_segment_change',
    {
      title: 'Propose a segment change',
      description:
        'Open a change request for a segment that a flag rule uses in an environment that requires approval; such a ' +
        'segment can\'t be edited directly there. It is approved once every such environment has its required ' +
        'approvals, and nothing changes until it is applied. It starts from the segment\'s current state and changes ' +
        'only the fields you pass: name, segmentDescription, conditions (the whole list). Creating segments is never ' +
        'gated: use manage_segment. With change_request it revises your own open segment request instead. A stale ' +
        'one is rebased onto the segment\'s current version, and every field where the request and the segment now ' +
        'differ must be passed again, because segments keep no history to merge against. Revising voids its ' +
        'approvals. Needs a personal access token (ffp_): service tokens can\'t open change requests.',
      inputSchema: z.object({
        project: projectParam,
        segment: z.string().optional().describe('Segment key or id; required unless change_request is set'),
        change_request: reviseParam,
        title: z.string().optional().describe('Short summary for reviewers; required to open a request'),
        description: z.string().optional().describe('Longer explanation, for reviewers'),
        name: z.string().optional().describe("The segment's proposed display name"),
        segmentDescription: z.string().optional().describe('The segment\'s own description; "" clears it'),
        conditions: z
          .array(segmentCondition)
          .optional()
          .describe('Conditions a user must match to be in the segment; replaces the whole list'),
        reason: reasonParam,
      }),
      outputSchema: proposeOutput,
      annotations: { destructiveHint: false },
    },
    async (args) => {
      const { project, change_request, title, description, name, segmentDescription, conditions, reason } = args;
      const changes: Partial<SegmentProposal> = {
        ...(name !== undefined ? { name } : {}),
        ...(segmentDescription !== undefined ? { description: segmentDescription } : {}),
        ...(conditions !== undefined ? { conditions: conditions as SegmentProposal['conditions'] } : {}),
      };
      const hints = {
        change_request_stale: 'The segment changed while this tool read it. Call propose_segment_change again.',
        approval_not_required:
          'No flag in an environment that requires approval uses this segment: change it directly with manage_segment.',
        change_request_closed: closedHint('propose_segment_change'),
      };

      if (change_request === undefined) {
        const missing = [...(args.segment === undefined ? ['segment'] : []), ...(title?.trim() ? [] : ['title'])];
        if (missing.length) return refuse(`Opening a change request needs ${missing.join(', ')}`);
        if (Object.keys(changes).length === 0) {
          return refuse('Nothing to propose: pass at least one of name, segmentDescription or conditions');
        }
        const segment = args.segment!;
        return run(async () => {
          // One read gives both the state and the version it is at.
          const current = await ctx.api.request<Schemas['PublicSegmentResponse']>('GET', segmentUrl(project, segment));
          const request = await ctx.api.request<ChangeRequest>('POST', changeRequestsPath(ctx, project), {
            body: {
              kind: 'segment',
              segmentKey: segment,
              segmentProposal: { ...segmentToProposal(current), ...changes },
              baseVersion: current.version,
              title,
              description,
            },
            reason,
            idempotencyKey: randomUUID(),
          });
          return withNextSteps(request);
        }, { hints, notFoundHint: CHANGE_REQUESTS_NOT_FOUND });
      }

      return run(async () => {
        const url = `${changeRequestsPath(ctx, project)}/${enc(change_request)}`;
        const request = await ctx.api.request<ChangeRequest>('GET', url);
        if (request.status !== 'pending') return refuse(hints.change_request_closed);
        if (request.kind !== 'segment') {
          return refuse(`change request ${change_request} is a flag request: use propose_flag_change`);
        }
        const segment = request.segmentKey ?? request.segmentId!;
        if (args.segment !== undefined && args.segment !== request.segmentKey && args.segment !== request.segmentId) {
          return refuse(`change request ${change_request} is for segment ${segment}, not ${args.segment}`);
        }
        if (!request.proposedSegment) return refuse(`change request ${change_request} carries no segment proposal`);
        const current = await ctx.api.request<Schemas['PublicSegmentResponse']>('GET', segmentUrl(project, segment));
        const mine = segmentToProposal(request.proposedSegment);
        let rebased: Rebased | undefined;
        if (request.baseVersion < current.version) {
          const theirs = segmentToProposal(current);
          const differ = (
            [['name', 'name'], ['description', 'segmentDescription'], ['conditions', 'conditions']] as const
          )
            .filter(([field]) => sectionOf(mine, [field]) !== sectionOf(theirs, [field]))
            .map(([, arg]) => arg)
            .filter((arg) => args[arg] === undefined);
          if (differ.length) {
            return refuse(
              `Change request ${change_request} was written against version ${request.baseVersion} of segment ` +
                `${segment}, which is at version ${current.version} now. Segments keep no history, so the tool ` +
                `can't tell the request's changes from the ones made since. Pass ${differ.join(', ')} with what ` +
                'the request should propose now (get_segment shows the current values).',
            );
          }
          rebased = { from: request.baseVersion, to: current.version, kept_current: [] };
        }
        const revised = await ctx.api.request<ChangeRequest>('PATCH', url, {
          body: {
            segmentProposal: { ...mine, ...changes },
            baseVersion: current.version,
            ...(title !== undefined ? { title } : {}),
            ...(description !== undefined ? { description } : {}),
          },
          reason,
        });
        return withNextSteps(revised, rebased);
      }, { hints, notFoundHint: CHANGE_REQUESTS_NOT_FOUND });
    },
  );
}

function rebaseConflict(id: string, from: number, to: number, conflicts: FlagSection[], hadBase: boolean): string {
  const args = conflicts.map((c) => FLAG_SECTION_ARGS[c]).filter((a): a is string => !!a);
  const lines = [
    hadBase
      ? `Change request ${id} was written against version ${from}, and the flag is at version ${to} now. The ` +
        `request and the change since both touched ${conflicts.join(', ')}.`
      : `Change request ${id} was written against version ${from}, which is no longer in the flag's history, so ` +
        `the tool can't tell its changes from the ones made up to version ${to}. These differ between the request ` +
        `and the current configuration: ${conflicts.join(', ')}.`,
  ];
  if (args.length) lines.push(`Pass ${args.join(', ')} with what the request should propose now (get_targeting shows the current values).`);
  if (conflicts.includes('fallthrough')) {
    lines.push(
      "This tool can't set the fallthrough rollout: revise the request in the dashboard, or withdraw it and open a new one.",
    );
  }
  return lines.join(' ');
}
