import { ApiError } from './client.js';

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: boolean;
  [key: string]: unknown;
}

export function okJson(data: unknown): ToolResult {
  const content: ToolResult['content'] = [{ type: 'text', text: JSON.stringify(data, null, 2) }];
  // Every tool declares an outputSchema (tools/outputs.ts), and the SDK refuses a result
  // without structuredContent once one is declared. It must be an object; every tool
  // returns one, and the text stays for clients that read only content.
  const isObject = data !== null && typeof data === 'object' && !Array.isArray(data);
  return isObject ? { content, structuredContent: data as Record<string, unknown> } : { content };
}

export interface ErrorOptions {
  /** Replaces the generic 412 advice (ifMatch / re-read) for tools whose precondition is not an ifMatch. */
  preconditionFailedHint?: string;
  /** Replaces the generic 404 note for tools whose routes can be missing for a reason of their own. */
  notFoundHint?: string;
  /** A recovery line per error code, appended when the API answers with that code. */
  hints?: Partial<Record<string, string>>;
}

export function errorResult(err: unknown, options: ErrorOptions = {}): ToolResult {
  if (err instanceof ApiError) {
    const e = err.envelope;
    const lines = [`Featureflip API error ${err.status} (${e.error}): ${e.message}`];
    if (e.fields) lines.push(`Field errors: ${JSON.stringify(e.fields)}`);
    if (e.did_you_mean?.length) lines.push(`Did you mean: ${e.did_you_mean.join(', ')}`);
    if (e.next_actions?.length) {
      lines.push(`Next actions: ${e.next_actions.map((a) => `${a.method} ${a.path}`).join('; ')}`);
    }
    if (e.retry_after != null) lines.push(`Rate limited — retry after ${e.retry_after}s.`);
    if (err.status === 404) {
      lines.push(options.notFoundHint ?? 'Note: 404 can also mean a service token does not include this project.');
    }
    if (err.status === 412) {
      lines.push(
        options.preconditionFailedHint ??
        'The resource changed since it was read. If you passed ifMatch, re-read it (get_flag / get_targeting / ' +
          'get_segment), re-apply your change to what you read, and retry with the new etag. Otherwise the tool ' +
          'read it itself and lost a race: call it again.',
      );
    }
    if (e.error === 'change_reason_required') {
      lines.push('Retry this tool call with the `reason` argument explaining why you are making the change.');
    }
    if (e.error === 'change_frozen' && e.change_freeze) {
      const f = e.change_freeze;
      const until = f.ends_at ? `until ${f.ends_at}` : 'until it is ended';
      lines.push(
        `Change freeze "${f.name}" covers environment ${f.environment_key} ${until}.` +
          (f.can_override
            ? ' You can break it for this one change: retry with `reason` and `freeze_override: true`.'
            : ' Your token cannot override it: ask an Owner or Admin to make the change or end the freeze.'),
      );
    }
    if (e.error === 'flag_policy_violation' && e.policy_violations?.length) {
      lines.push('Policy violations (fix these fields, then retry):');
      for (const v of e.policy_violations) lines.push(`- ${v.rule} (${v.field}): ${v.message}`);
    }
    if (e.error === 'approval_required' && e.approval) {
      const keys = e.approval.environment_keys.join(', ');
      // A refusal no change request can get past must never point at one (#6495). Who, if anyone, may make it
      // varies (a bypass role, nobody, no role at all for an Enable trigger), so the line defers to the message.
      // can_propose describes the write, not the caller: a service token can't open a change request (#6611).
      lines.push(
        !e.approval.can_propose
          ? `A change request can't carry this change. The message above says who can make it in ${keys}, or what ` +
              "has to change first; an Owner can change the environment's approval settings."
          : err.serviceToken
            ? `A change request could carry this change in ${keys}, but this server uses a service token (ffs_), ` +
              "which can't open one. Configure a personal access token (ffp_) to propose it with propose_flag_change, " +
              'or ask someone who has one.'
            : `Propose it instead: propose_flag_change for a flag's configuration in ${keys} (propose_segment_change ` +
              'for a segment edit). Eligible reviewers approve it with review_change_request, then ' +
              'apply_change_request makes it live.',
      );
    }
    const hint = options.hints?.[e.error];
    if (hint) lines.push(hint);
    if (e.docs_url) lines.push(`Docs: ${e.docs_url}`);
    return { content: [{ type: 'text', text: lines.join('\n') }], isError: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

export async function run(fn: () => Promise<ToolResult>, options?: ErrorOptions): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    return errorResult(err, options);
  }
}
