import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { enc } from '../../client.js';
import { okJson, run } from '../../errors.js';
import type { ToolContext } from '../context.js';
import { endpoint, objectOutput, shape } from '../outputs.js';
import { LANGUAGES, isClientSideLanguage, snippetFor } from './snippets.js';

export function registerWrapFeatureTool(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'wrap_feature',
    {
      title: 'Wrap a feature in a new flag',
      description:
        'Create a Boolean feature flag and get back the SDK code snippet to guard the new code path with it. ' +
        'Returns the snippet only — apply the edit yourself. The flag starts DISABLED in every environment; ' +
        'enable it with toggle_flag when ready.' +
        ' A project may have a flag policy (see get_flag_policy). If creation fails with flag_policy_violation, read policy_violations, fix the key/fields and retry.',
      inputSchema: z.object({
        project: z.string().describe('Project key'),
        key: z.string().describe('Flag key, e.g. new-checkout'),
        name: z.string().optional().describe('Display name; defaults to the key'),
        description: z.string().optional().describe('What this flag guards'),
        tags: z.array(z.string()).optional().describe('Tags for filtering, e.g. team or area'),
        expiresAtUtc: z
          .string()
          .optional()
          .describe('Optional date (YYYY-MM-DD, end of that UTC day) or ISO-8601 timestamp the flag is expected to be removed by (see set_flag_expiry)'),
        ownerEmail: z
          .string()
          .optional()
          .describe(
            'Optional owner: the email of an active member (Pro plan and above, see set_flag_owner). ' +
              'Omitted, a personal access token makes its own user the owner and a service token leaves the flag unowned',
          ),
        isPermanent: z
          .boolean()
          .optional()
          .describe(
            'Mark the flag permanent: a kill switch, ops toggle or entitlement gate that is meant to stay. ' +
              'Permanent flags are never listed as removal candidates or by find_stale_flags. Cannot be combined with expiresAtUtc',
          ),
        language: z.enum(LANGUAGES).describe('SDK language of the codebase being edited'),
        idempotency_key: z.string().optional().describe('Idempotency-Key header for safe retries'),
      }),
      outputSchema: objectOutput(
        { flag: endpoint('POST /api/v1/orgs/{org}/projects/{project}/flags'), integration: shape({ language: { type: 'string' }, install: { type: 'string' }, code: { type: 'string' }, notes: { type: 'string' } }), next_steps: { type: 'array', items: { type: 'string' } } },
        ['flag', 'integration', 'next_steps'],
      ),
      annotations: { destructiveHint: false },
    },
    async ({ project, key, name, description, tags, expiresAtUtc, ownerEmail, isPermanent, language, idempotency_key }) =>
      run(async () => {
        const flag = await ctx.api.request(
          'POST',
          `/api/v1/orgs/${enc(ctx.org)}/projects/${enc(project)}/flags`,
          {
            body: {
              key,
              name: name ?? key,
              type: 'Boolean',
              description,
              tags,
              expiresAtUtc,
              ownerEmail,
              isPermanent,
              // Client SDKs only receive flags where clientSideVisible === true;
              // opt in for client-side snippets so the flag is actually evaluable.
              ...(isClientSideLanguage(language) ? { clientSideVisible: true } : {}),
            },
            idempotencyKey: idempotency_key,
          },
        );
        const snippet = snippetFor(language, key);
        return okJson({
          flag,
          integration: {
            language,
            install: snippet.install,
            code: snippet.code,
            notes: snippet.notes,
          },
          next_steps: [
            'Apply the snippet around the new code path.',
            `Enable in a non-production environment first: toggle_flag { project: "${project}", flag: "${key}", environment: "<env>", enabled: true }.`,
            'Ramp with update_targeting (rolloutPercentage) when ready.',
          ],
        });
      }),
  );
}
