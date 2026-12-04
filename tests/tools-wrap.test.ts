import { describe, it, expect } from 'vitest';
import { LANGUAGES, snippetFor } from '../src/tools/workflows/snippets.js';
import { mockApi, connectClient } from './helpers.js';

const ORG = 'acme';

describe('snippetFor', () => {
  it('produces a snippet containing the flag key for every language', () => {
    for (const lang of LANGUAGES) {
      const s = snippetFor(lang, 'my-new-flag');
      expect(s.code, lang).toContain('my-new-flag');
      expect(s.install.length, lang).toBeGreaterThan(0);
    }
  });

  it('the Java snippet builds its context with the real builder API', () => {
    const code = snippetFor('java', 'f').code;
    expect(code).toContain('EvaluationContext.builder(userId).build()');
    expect(code).not.toContain('EvaluationContext.of(');
  });

  it('no snippet keys its context on the camelCase alias', () => {
    for (const lang of LANGUAGES) {
      expect(snippetFor(lang, 'f').code, lang).not.toMatch(/\buserId:|"userId"|'userId'/);
    }
  });

  it('server SDKs use sdk key, client SDKs use client key', () => {
    expect(snippetFor('node', 'f').code).toContain('sdkKey');
    expect(snippetFor('browser', 'f').code).toContain('clientKey');
    expect(snippetFor('python', 'f').code).toContain('sdk_key');
  });

  it('JS-family snippets reference the real published npm package names', () => {
    const real = {
      js: '@featureflip/js',
      node: '@featureflip/node',
      browser: '@featureflip/browser',
      react: '@featureflip/react',
    } as const;
    const stale = ['@featureflip/sdk', '@featureflip/node-sdk', '@featureflip/browser-sdk', '@featureflip/react-sdk'];

    for (const lang of ['js', 'node', 'browser', 'react'] as const) {
      const s = snippetFor(lang, 'f');
      expect(s.install, lang).toContain(real[lang]);
      expect(s.code, lang).toContain(real[lang]);
      for (const name of stale) {
        expect(s.install, lang).not.toContain(name);
        expect(s.code, lang).not.toContain(name);
      }
    }
  });
});

describe('wrap_feature', () => {
  it('creates a Boolean flag and returns the snippet', async () => {
    const { api, calls } = mockApi([
      {
        method: 'POST',
        path: `/api/v1/orgs/${ORG}/projects/web/flags`,
        status: 201,
        json: { key: 'new-checkout', name: 'New checkout', type: 'Boolean' },
      },
    ]);
    const client = await connectClient({ api, org: ORG });
    const result = await client.callTool({
      name: 'wrap_feature',
      arguments: { project: 'web', key: 'new-checkout', description: 'New checkout flow', language: 'node' },
    });
    expect(result.isError).toBeFalsy();
    expect(calls[0].body).toMatchObject({ key: 'new-checkout', type: 'Boolean' });
    const text = (result.content as { text: string }[])[0].text;
    expect(text).toContain('new-checkout');
    expect(text).toContain('boolVariation');
    expect(text).toContain('npm install');
  });

  it('says the new flag serves false when enabled and returns the true variation id (#6398)', async () => {
    const { api } = mockApi([
      {
        method: 'POST',
        path: /\/flags$/,
        status: 201,
        json: {
          key: 'new-checkout',
          type: 'Boolean',
          variations: [
            { id: 'var-t', key: 'true', value: 'true' },
            { id: 'var-f', key: 'false', value: 'false' },
          ],
        },
      },
    ]);
    const client = await connectClient({ api, org: ORG });
    const result = await client.callTool({
      name: 'wrap_feature',
      arguments: { project: 'web', key: 'new-checkout', language: 'node' },
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as { trueVariationId: string | null; next_steps: string[] };
    expect(out.trueVariationId).toBe('var-t');
    const steps = out.next_steps.join('\n');
    expect(steps).toMatch(/serves false/);
    expect(steps).toContain('update_flag_environment_config');
    expect(steps).toContain('defaultVariationId: "var-t"');
  });

  it('describes the false default in its tool description, as do create_flag and toggle_flag (#6398)', async () => {
    const { api } = mockApi([]);
    const client = await connectClient({ api, org: ORG });
    const { tools } = await client.listTools();
    for (const name of ['wrap_feature', 'create_flag', 'toggle_flag']) {
      const d = tools.find((t) => t.name === name)?.description ?? '';
      expect(d, name).toMatch(/serves false/);
      expect(d, name).toContain('update_flag_environment_config');
    }
  });
});

describe('wrap_feature clientSideVisible', () => {
  // Client SDKs only receive flags where clientSideVisible === true, so a flag
  // created for one of these languages must opt in — otherwise it is silently
  // invisible to the generated snippet even once enabled (issue #1854).
  const CLIENT_LANGS = ['browser', 'react', 'swift'] as const;
  const SERVER_LANGS = ['js', 'node', 'python', 'csharp', 'java', 'go', 'php', 'ruby'] as const;

  async function createFor(language: string) {
    const { api, calls } = mockApi([
      {
        method: 'POST',
        path: /\/flags$/,
        status: 201,
        json: { key: 'new-flag', name: 'New flag', type: 'Boolean' },
      },
    ]);
    const client = await connectClient({ api, org: ORG });
    const result = await client.callTool({
      name: 'wrap_feature',
      arguments: { project: 'web', key: 'new-flag', language },
    });
    expect(result.isError, language).toBeFalsy();
    return calls[0].body as Record<string, unknown>;
  }

  it.each(CLIENT_LANGS)('sets clientSideVisible: true for client language %s', async (language) => {
    const body = await createFor(language);
    expect(body, language).toMatchObject({ clientSideVisible: true });
  });

  it.each(SERVER_LANGS)('omits clientSideVisible for server language %s', async (language) => {
    const body = await createFor(language);
    expect(body.clientSideVisible, language).toBeUndefined();
  });
});

describe('wrap_feature under a flag policy', () => {
  it('passes ownerEmail, expiresAtUtc and isPermanent through to the create call', async () => {
    const { api, calls } = mockApi([
      { method: 'POST', path: /\/flags$/, status: 201, json: { key: 'f', name: 'f', type: 'Boolean' } },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({
      name: 'wrap_feature',
      arguments: { project: 'web', key: 'f', language: 'node', ownerEmail: 'a@b.co', expiresAtUtc: '2027-01-31' },
    });
    expect(r.isError).toBeFalsy();
    expect(calls[0].body).toMatchObject({ ownerEmail: 'a@b.co', expiresAtUtc: '2027-01-31' });
    const { api: api2, calls: calls2 } = mockApi([
      { method: 'POST', path: /\/flags$/, status: 201, json: { key: 'f', name: 'f', type: 'Boolean' } },
    ]);
    const client2 = await connectClient({ api: api2, org: ORG });
    await client2.callTool({ name: 'wrap_feature', arguments: { project: 'web', key: 'f', language: 'node', isPermanent: true } });
    expect(calls2[0].body).toMatchObject({ isPermanent: true });
  });

  it('a 422 flag_policy_violation renders each violation', async () => {
    const { api } = mockApi([
      {
        method: 'POST', path: /\/flags$/, status: 422,
        json: {
          error: 'flag_policy_violation', message: 'Refused by policy',
          policy_violations: [
            { rule: 'key_prefix', field: 'key', message: 'Key must start with api- or web-' },
            { rule: 'owner_required', field: 'ownerEmail', message: 'An owner is required' },
          ],
        },
      },
    ]);
    const client = await connectClient({ api, org: ORG });
    const r = await client.callTool({ name: 'wrap_feature', arguments: { project: 'web', key: 'x', language: 'node' } });
    expect(r.isError).toBe(true);
    const t = (r.content as { text: string }[])[0].text;
    expect(t).toContain('Key must start with api- or web-');
    expect(t).toContain('An owner is required');
  });
});
