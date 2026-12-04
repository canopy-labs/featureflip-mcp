import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enc } from '../client.js';
import { okJson, run } from '../errors.js';
import type { ToolContext } from './context.js';
import { apiOutput, nullable, objectOutput, shape } from './outputs.js';
import { environmentParam, flagParam, projectParam, reasonParam, freezeOverrideParam, freezeOverrideError } from './params.js';
import type { components } from '../generated/api-types.js';

const strategies = z.enum(['SingleVariation', 'PercentageRollout', 'TargetedRollout']);

type FlagDetail = components['schemas']['PublicFlagResponse'];
type EnvConfig = components['schemas']['PublicFlagEnvConfigResponse'];
type Evaluations = components['schemas']['PublicFlagEvaluationsResponse'];
type Targeting = components['schemas']['PublicTargetingConfigResponse'];

export function registerFlagEnvironmentTools(server: McpServer, ctx: ToolContext): void {
  const flagBase = (project: string, flag: string) =>
    `/api/v1/orgs/${enc(ctx.org)}/projects/${enc(project)}/flags/${enc(flag)}`;

  // Since #1760 a new Boolean flag's default variation is false, so enabling it serves false
  // to everyone until the default variation changes, and nothing errors (#6398). Reads the
  // flag back after the toggle and, when that is the state, says so with the call that fixes it.
  async function servesFalseToEveryone(project: string, flag: string, environment: string) {
    let detail: FlagDetail, env: EnvConfig, targeting: Targeting;
    try {
      [detail, env, targeting] = await Promise.all([
        ctx.api.request<FlagDetail>('GET', flagBase(project, flag)),
        ctx.api.request<EnvConfig>('GET', `${flagBase(project, flag)}/environments/${enc(environment)}`),
        ctx.api.request<Targeting>('GET', `${flagBase(project, flag)}/environments/${enc(environment)}/targeting`),
      ]);
    } catch {
      // The toggle has already applied; this check is advisory, so a failed read only skips it.
      return undefined;
    }
    if (detail.type !== 'Boolean') return undefined;
    // A percentage rollout on the default rule exists exactly when strategy is PercentageRollout,
    // and it can serve true without the default variation being true.
    if (env.strategy !== 'SingleVariation') return undefined;
    const variations = detail.variations ?? [];
    const trueVariation = variations.find((v) => v.value === 'true');
    const defaultVariation = variations.find((v) => v.id === env.defaultVariationId);
    if (!trueVariation || defaultVariation?.value !== 'false') return undefined;
    if ((targeting.rules ?? []).some((r) => r.variationId === trueVariation.id)) return undefined;
    return {
      warning:
        `${flag} is enabled in ${environment} but serves false to everyone: its default variation is false and ` +
        'no targeting rule serves true.',
      next_steps: [
        `To serve true to everyone: update_flag_environment_config { project: "${project}", flag: "${flag}", ` +
          `environment: "${environment}", defaultVariationId: "${trueVariation.id}" }.`,
        'To serve true to some contexts only, add a rule with update_targeting or manage_targeting_rule.',
      ],
    };
  }

  server.registerTool(
    'toggle_flag',
    {
      title: 'Toggle flag in environment',
      description:
        'Enable or disable a flag in ONE environment. Affects live evaluation immediately — double-check the environment. ' +
        'An enabled flag serves its default variation to every context no targeting rule matches, and a new Boolean ' +
        'flag\'s default variation is false: enabled as created, it serves false to everyone. To turn it on for everyone, ' +
        'also set defaultVariationId to the true variation with update_flag_environment_config. ' +
        'When enabling leaves a Boolean flag serving false to everyone, the result carries a warning and that call in next_steps.',
      inputSchema: z.object({
        project: projectParam,
        flag: flagParam,
        environment: environmentParam,
        enabled: z.boolean().describe('true to turn the flag on in this environment, false to turn it off'),
        reason: reasonParam,
        freeze_override: freezeOverrideParam,
      }),
      outputSchema: objectOutput(
        {
          project: { type: 'string' },
          flag: { type: 'string' },
          environment: { type: 'string' },
          enabled: { type: 'boolean' },
          warning: { type: 'string', description: 'Set when the enabled Boolean flag still serves false to everyone' },
          next_steps: { type: 'array', items: { type: 'string' } },
        },
        ['project', 'flag', 'environment', 'enabled'],
      ),
      annotations: { destructiveHint: true },
    },
    async ({ project, flag, environment, enabled, reason, freeze_override }) => {
      const bad = freezeOverrideError(freeze_override, reason);
      if (bad) return bad;
      return run(async () => {
        // POST .../toggle returns 204 No Content — nothing to pass through, so confirm the
        // applied state instead of echoing an (undefined) response body.
        await ctx.api.request('POST', `${flagBase(project, flag)}/environments/${enc(environment)}/toggle`, {
          body: { enabled },
          reason,
          freezeOverride: freeze_override,
        });
        const servesFalse = enabled ? await servesFalseToEveryone(project, flag, environment) : undefined;
        return okJson({ project, flag, environment, enabled, ...servesFalse });
      });
    },
  );

  server.registerTool(
    'update_flag_environment_config',
    {
      title: 'Update flag environment config',
      description:
        'Update a flag\'s per-environment serving config: defaultVariationId (served on fallthrough, required), ' +
        'strategy (SingleVariation | PercentageRollout | TargetedRollout — only SingleVariation is currently ' +
        'supported at the environment level), and prerequisites. ' +
        'Percentage rollouts are configured on targeting rules via update_targeting.',
      inputSchema: z.object({
        project: projectParam,
        flag: flagParam,
        environment: environmentParam,
        defaultVariationId: z.string().describe('Variation id to serve on fallthrough — required by the API'),
        strategy: strategies.optional().describe('Serving strategy; only SingleVariation is currently supported here'),
        prerequisites: z
          .array(z.object({ prerequisiteFlagKey: z.string(), expectedVariationKey: z.string() }))
          .optional()
          .describe(
            'Flags that must evaluate to the expected variation before this flag serves. ' +
              'Omit to leave existing prerequisites untouched; pass a list (possibly empty) to replace them wholesale.',
          ),
        reason: reasonParam,
        freeze_override: freezeOverrideParam,
      }),
      outputSchema: objectOutput(
        { project: { type: 'string' }, flag: { type: 'string' }, environment: { type: 'string' }, defaultVariationId: { type: 'string' }, strategy: { type: 'string' }, prerequisites: {
          type: 'array',
          items: shape({ prerequisiteFlagKey: { type: 'string' }, expectedVariationKey: { type: 'string' } }),
        } },
        ['project', 'flag', 'environment', 'defaultVariationId'],
      ),
      annotations: { destructiveHint: true },
    },
    async ({ project, flag, environment, reason, freeze_override, ...body }) => {
      const bad = freezeOverrideError(freeze_override, reason);
      if (bad) return bad;
      return run(async () => {
        // PUT .../environments/{env} returns 204 No Content — nothing to pass through.
        await ctx.api.request('PUT', `${flagBase(project, flag)}/environments/${enc(environment)}`, { body, reason, freezeOverride: freeze_override });
        return okJson({ project, flag, environment, ...body });
      });
    },
  );

  server.registerTool(
    'flag_status',
    {
      title: 'Flag status across environments',
      description:
        'Compact cross-environment view of one flag: enabled state, strategy, default variation, and prerequisites per environment.',
      inputSchema: z.object({ project: projectParam, flag: flagParam }),
      outputSchema: objectOutput(
        { key: nullable('string'), name: nullable('string'), type: nullable('string'), archived: { type: 'boolean' }, updatedAt: nullable('string'), environments: {
          type: 'array',
          items: shape({
            environment: nullable('string'),
            enabled: { type: 'boolean' },
            strategy: nullable('string'),
            defaultVariation: { ...nullable('string'), description: 'Variation key served on fallthrough' },
            prerequisites: { type: 'array' },
          }),
        } },
        ['key', 'name', 'type', 'archived', 'updatedAt', 'environments'],
      ),
      annotations: { readOnlyHint: true },
    },
    async ({ project, flag }) =>
      run(async () => {
        const [detail, envs] = await Promise.all([
          ctx.api.request<FlagDetail>('GET', flagBase(project, flag)),
          // GET .../environments returns a bare JSON array of PublicFlagEnvConfigResponse, not a
          // { items: [...] } wrapper — verified against FlagEnvironmentConfigController.GetAll
          // (ProducesResponseType(typeof(List<PublicFlagEnvConfigResponse>))) and the committed
          // public-v1-openapi.json ("schema": { "type": "array", "items": {...} }).
          ctx.api.request<EnvConfig[]>('GET', `${flagBase(project, flag)}/environments`),
        ]);
        const variationKey = (id: string | undefined) =>
          (detail.variations ?? []).find((v) => v.id === id)?.key ?? id ?? null;
        return okJson({
          key: detail.key ?? null,
          name: detail.name ?? null,
          type: detail.type ?? null,
          archived: detail.isArchived ?? false,
          updatedAt: detail.updatedAt ?? null,
          environments: envs.map((e) => ({
            environment: e.environmentKey ?? null,
            enabled: e.isEnabled ?? false,
            strategy: e.strategy ?? null,
            defaultVariation: variationKey(e.defaultVariationId),
            prerequisites: e.prerequisites ?? [],
          })),
        });
      }),
  );

  server.registerTool(
    'flag_evaluations',
    {
      title: 'Flag evaluations in environment',
      description:
        'What a flag actually served in ONE environment over the last 7, 30 or 90 days: total evaluations, the split ' +
        'by variation, and which rule (or fallthrough, off, prerequisite, error) served what. Percentage-rollout rules ' +
        'include their configured weights and a sample-ratio check; rollout.flagged=true means the served split is ' +
        'statistically off the configured weights. A live rollout rule is always listed, with count 0 and no variations ' +
        'when it served nothing. rollout.unreached is set when a live rollout rule got no evaluations ' +
        'while the flag\'s rules got 100 or more: usually the context lacks rollout.bucketBy, or an earlier rule or the ' +
        'conditions catch the traffic. These are evaluation counts, NOT unique users. Counts come from ' +
        'SDK-reported events, so zero means no evaluations were reported, not necessarily no traffic.',
      inputSchema: z.object({
        project: projectParam,
        flag: flagParam,
        environment: environmentParam,
        days: z
          .union([z.literal(7), z.literal(30), z.literal(90)])
          .optional()
          .describe('Window in UTC days: 7 (default), 30 or 90'),
      }),
      outputSchema: apiOutput('GET /api/v1/orgs/{org}/projects/{project}/flags/{flag}/environments/{env}/evaluations'),
      annotations: { readOnlyHint: true },
    },
    async ({ project, flag, environment, days }) =>
      run(async () =>
        okJson(
          await ctx.api.request<Evaluations>('GET', `${flagBase(project, flag)}/environments/${enc(environment)}/evaluations`, {
            query: { days: days ?? 7 },
          }),
        ),
      ),
  );
}
