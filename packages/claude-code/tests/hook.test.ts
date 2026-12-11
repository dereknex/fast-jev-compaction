import type { SessionMessage } from 'claude-code';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  compactSession,
  decisionLog,
  decisionLogLines,
  jevAsker,
  register,
  resolveHookConfig,
  summarize,
  toSessionMessages,
} from '../hooks/fast-jev.js';
import {
  applyDecisions,
  collectToolCalls,
  CLOUDFLARE_CLEF_FLASH_CONTEXT_WINDOW,
  decideCall,
  estimateTokens,
  SYSTEM_ONE_URL,
  type Message,
} from '../src/index.js';

function message(role: Message['role'], text: string, extra: Partial<SessionMessage> = {}): SessionMessage {
  return { role, text, toolUses: [], ...extra };
}

function call(id: string, tool: string, input: Record<string, unknown>, text: string): SessionMessage {
  return message('assistant', '', {
    toolUses: [{ tool_use_id: id, tool, input, text }],
    handle: `h-${id}`,
  });
}

function result(id: string, text: string, isError = false): SessionMessage {
  return message('user', '', { toolResults: [{ tool_use_id: id, text, isError }], handle: `r-${id}` });
}

const fileA = 'export const a = 1;\n'.repeat(50);

function transcript(): SessionMessage[] {
  return [
    message('user', 'Fix the failing test.', { handle: 'h-0' }),
    call('tool-1', 'Read', { file_path: 'src/a.ts' }, fileA),
    result('tool-1', fileA),
    call('tool-2', 'Bash', { command: 'npm test' }, 'FAIL'),
    result('tool-2', 'FAIL b.test.ts: expected 2 to be 3', true),
    message('assistant', 'Fixing now.', { handle: 'h-5' }),
    message('user', 'go ahead', { handle: 'h-6' }),
  ];
}

function jevFetch(answer: (name: string) => number, bodies: string[] = []) {
  return async (_url: string, init?: { body?: string }) => {
    bodies.push(init?.body ?? '');
    const { questions } = JSON.parse(init?.body ?? '{}') as { questions: Record<string, unknown> };
    const answers = Object.fromEntries(
      Object.keys(questions).map((key) => [key, { type: 'noul', noul: answer(key) }]),
    );
    return { status: 200, ok: true, text: JSON.stringify({ answers }) };
  };
}

describe('hook config', () => {
  it('reads userConfig values and falls back to defaults', () => {
    expect(resolveHookConfig({})).toEqual({ compactAtPercent: 60, minReductionRatio: 0.25, model: 'jev-latest' });
    expect(
      resolveHookConfig({
        apiKey: 'k',
        accountId: 'acc-1',
        baseUrl: 'https://gateway.example.com',
        keepThreshold: 0.3,
        maxStateTokens: 1000,
        model: '@cf/cloudflare/clef',
        goal: 'g',
        compactAtPercent: 'no',
      }),
    ).toEqual({
      apiKey: 'k',
      accountId: 'acc-1',
      baseUrl: 'https://gateway.example.com',
      keepThreshold: 0.3,
      maxStateTokens: 1000,
      model: '@cf/cloudflare/clef',
      goal: 'g',
      compactAtPercent: 60,
      minReductionRatio: 0.25,
    });
  });

  it('accepts the numeric strings Claude Code stores userConfig values as', () => {
    const config = resolveHookConfig({
      backend: 'cloudflare',
      model: 'clef-flash',
      compactAtPercent: '45',
      keepThreshold: '0.3',
      preserveRecentMessages: '2',
    });
    expect(config).toMatchObject({
      backend: 'cloudflare',
      model: 'clef-flash',
      compactAtPercent: 45,
      keepThreshold: 0.3,
      preserveRecentMessages: 2,
    });
  });

  it('treats an unset (empty string) number as not configured', () => {
    expect(resolveHookConfig({ compactAtPercent: '', maxStateTokens: '', preserveRecentMessages: '  ' })).toEqual({
      compactAtPercent: 60,
      minReductionRatio: 0.25,
      model: 'jev-latest',
    });
  });
});

describe('session message mapping', () => {
  it('returns the engine objects for untouched messages and handle-less copies for rebuilt ones', () => {
    const messages = transcript();
    const calls = collectToolCalls(messages, 0);
    const decisions = [
      decideCall(calls[0]!, { keepCall: 0.9, keepResult: 0.1 }, { keepThreshold: 0.5 }),
      decideCall(calls[1]!, { keepCall: 0.9, keepResult: 0.9 }, { keepThreshold: 0.5 }),
    ];
    messages[1]!.toolUses[0]!.text = 'x'.repeat(2000);
    messages[2]!.toolResults![0]!.text = 'x'.repeat(2000);
    const out = toSessionMessages(messages, applyDecisions(messages, decisions, calls, 300));
    expect(out).toHaveLength(messages.length);
    expect(out[0]).toBe(messages[0]);
    expect(out[1]?.handle).toBeUndefined();
    expect(out[1]?.toolUses[0]?.text).toMatch(
      new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 1700 chars`),
    );
    expect(out[2]?.handle).toBeUndefined();
    expect(out[2]?.toolResults?.[0]?.text).toMatch(
      new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 1700 chars`),
    );
    expect(out[2]?.toolResults?.[0]).toMatchObject({ tool_use_id: 'tool-1', isError: false });
    expect(out[3]).toBe(messages[3]);
    expect(out[4]).toBe(messages[4]);
  });

  it('preserves short dropped-result messages and their handles', () => {
    const messages = transcript();
    messages[1]!.toolUses[0]!.text = 'y'.repeat(100);
    messages[2]!.toolResults![0]!.text = 'y'.repeat(100);
    const calls = collectToolCalls(messages, 0);
    const decisions = [
      decideCall(calls[0]!, { keepCall: 0.9, keepResult: 0.1 }, { keepThreshold: 0.5 }),
      decideCall(calls[1]!, { keepCall: 0.9, keepResult: 0.9 }, { keepThreshold: 0.5 }),
    ];
    const out = toSessionMessages(messages, applyDecisions(messages, decisions, calls, 300));
    expect(out[1]).toBe(messages[1]);
    expect(out[2]).toBe(messages[2]);
  });
});

describe('compactSession', () => {
  it('runs the library over the engine fetch and reports the outcome', async () => {
    const bodies: string[] = [];
    const config = { ...resolveHookConfig({ preserveRecentMessages: 1 }), apiKey: 'k', model: 'jev-x' };
    const { result: output, messages } = await compactSession(
      transcript(),
      config,
      jevFetch((name) => (name === 'call_t2' || name === 'result_t2' ? 0.9 : 0.1), bodies),
    );
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!).model).toBe('jev-x');
    expect(output.decisions.map((d) => d.action)).toEqual(['drop_call', 'keep']);
    expect(messages.map((m) => m.handle)).toEqual(['h-0', 'h-tool-2', 'r-tool-2', 'h-5', 'h-6']);
    expect(summarize(output)).toMatch(/^\d+% reduction; 1 kept, 1 call_dropped; state ~\d+ tokens \(full\) in 1 request\(s\)$/);
    expect(decisionLog(output)).toBe('t1:Read:drop_call/call=0.10/result=0.10 t2:Bash:keep/call=0.90/result=0.90');
    expect(decisionLogLines(output)).toEqual([`decisions: ${decisionLog(output)}`]);
  });

  it('splits a long decision log into ui.log lines under the host limit', async () => {
    const config = { ...resolveHookConfig({ preserveRecentMessages: 1 }), apiKey: 'k' };
    const { result: output } = await compactSession(transcript(), config, jevFetch(() => 0.1));
    const lines = decisionLogLines(output, 60);
    expect(lines).toEqual([
      'decisions (1/2): t1:Read:drop_call/call=0.10/result=0.10',
      'decisions (2/2): t2:Bash:drop_call/call=0.10/result=0.10',
    ]);
    expect(lines.every((line) => line.length <= 60)).toBe(true);
    expect(decisionLogLines({ ...output, decisions: [] })).toEqual(['decisions: (none)']);
  });

  it('throws on a missing key and on failed requests so the hook falls back', async () => {
    const config = resolveHookConfig({ preserveRecentMessages: 1 });
    await expect(compactSession(transcript(), config, jevFetch(() => 0))).rejects.toThrow(/TYPESAFE_API_KEY/);
    await expect(
      compactSession(transcript(), { ...config, apiKey: 'k' }, async () => ({ status: 500, ok: false, text: 'x' })),
    ).rejects.toThrow(/500/);

    const cfConfig = resolveHookConfig({
      preserveRecentMessages: 1,
      model: '@cf/cloudflare/clef',
      accountId: 'acc-1',
    });
    await expect(compactSession(transcript(), cfConfig, jevFetch(() => 0))).rejects.toThrow(
      /CLOUDFLARE_API_TOKEN/,
    );
  });

  it('runs compactSession configured with Cloudflare Clef', async () => {
    const requestedUrls: string[] = [];
    const bodies: string[] = [];
    const config = {
      ...resolveHookConfig({ preserveRecentMessages: 1 }),
      apiKey: 'cf-token',
      accountId: 'test-acc',
      model: '@cf/cloudflare/clef',
    };
    const { result: output } = await compactSession(
      transcript(),
      config,
      async (url, init) => {
        requestedUrls.push(url);
        bodies.push(init?.body ?? '');
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({
            success: true,
            result: {
              model: 'clef',
              answers: {
                call_t1: { type: 'noul', noul: 0.1 },
                result_t1: { type: 'noul', noul: 0.1 },
                call_t2: { type: 'noul', noul: 0.9 },
                result_t2: { type: 'noul', noul: 0.9 },
              },
            },
          }),
        };
      },
    );
    expect(requestedUrls[0]).toBe(
      'https://api.cloudflare.com/client/v4/accounts/test-acc/ai/run/@cf/cloudflare/clef',
    );
    expect(JSON.parse(bodies[0]!).model).toBe('clef');
    expect(output.decisions.map((d) => d.action)).toEqual(['drop_call', 'keep']);
  });

  it('reports the Clef window so every request body stays inside it', async () => {
    const asker = jevAsker(async () => ({ status: 200, ok: true, text: '{"answers":{}}' }), {
      apiKey: 'cf-token',
      backend: 'cloudflare',
      model: 'clef-flash',
      accountId: 'acc-1',
    });
    expect(asker.contextWindow).toBe(CLOUDFLARE_CLEF_FLASH_CONTEXT_WINDOW);

    // History this size fits the default 25,000-token state budget, but not
    // clef-flash's 24,576-token window once a batch of questions is added.
    const prose = 'the quick brown fox jumps over the lazy dog. '.repeat(67).slice(0, 3000);
    const messages: SessionMessage[] = [message('user', 'Fix the failing test.', { handle: 'h-0' })];
    for (let i = 0; i < 40; i += 1) {
      messages.push(
        message('assistant', prose, {
          toolUses: [{ tool_use_id: `t${i}`, tool: 'Read', input: { file_path: `src/${i}.ts` } }],
          handle: `h-${i}`,
        }),
      );
      messages.push(result(`t${i}`, 'ok'));
    }
    messages.push(message('assistant', 'done', { handle: 'h-last' }));

    const bodies: string[] = [];
    await compactSession(
      messages,
      {
        ...resolveHookConfig({ preserveRecentMessages: 1 }),
        apiKey: 'cf-token',
        accountId: 'acc-1',
        model: 'clef-flash',
      },
      jevFetch(() => 0.1, bodies),
    );
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(estimateTokens(body)).toBeLessThanOrEqual(CLOUDFLARE_CLEF_FLASH_CONTEXT_WINDOW);
    }
  });

  it.each([
    {
      name: 'ignores CLOUDFLARE_ACCOUNT_ID on the typesafe backend',
      options: { backend: 'typesafe', model: 'jev', baseUrl: 'https://jev.example.com' },
      env: { TYPESAFE_API_KEY: 'k', CLOUDFLARE_ACCOUNT_ID: 'env-acc' },
      url: 'https://jev.example.com',
    },
    {
      name: 'does not switch an unset backend to cloudflare because of CLOUDFLARE_ACCOUNT_ID',
      options: {},
      env: { TYPESAFE_API_KEY: 'k', CLOUDFLARE_ACCOUNT_ID: 'env-acc' },
      url: SYSTEM_ONE_URL,
    },
    {
      name: 'takes the account and token from the environment on the cloudflare backend',
      options: { backend: 'cloudflare', model: 'clef' },
      env: { CLOUDFLARE_API_TOKEN: 'k', CLOUDFLARE_ACCOUNT_ID: 'env-acc' },
      url: 'https://api.cloudflare.com/client/v4/accounts/env-acc/ai/run/@cf/cloudflare/clef',
    },
  ])('session.compact $name', async ({ options, env, url }) => {
    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
    register(
      ((event: string, handler: (...args: any[]) => Promise<unknown>) => handlers.set(event, handler)) as any,
      { preserveRecentMessages: 1, ...options } as any,
    );
    const urls: string[] = [];
    const logs: string[] = [];
    const respond = jevFetch(() => 0.1);
    await handlers.get('session.compact')!(
      {
        env: { get: async (name: string) => (env as Record<string, string | undefined>)[name] },
        settings: { read: async () => ({}) },
        http: {
          fetch: (requested: string, init?: { body?: string }) => {
            urls.push(requested);
            return respond(requested, init);
          },
        },
        ui: { log: (text: string) => logs.push(text), toast: () => {} },
      },
      { messages: transcript() },
      async () => ({}),
    );
    expect(urls, logs.join('\n')).toContain(url);
  });

  it('ships the plugin at the version of the core sources it bundles', () => {
    const read = (path: string) =>
      JSON.parse(
        readFileSync(new URL(`../../../${path}`, import.meta.url).pathname, 'utf8'),
      );
    const version = read('packages/core/package.json').version;
    expect(read('packages/claude-code/.claude-plugin/plugin.json').version).toBe(version);
    expect(read('.claude-plugin/marketplace.json').plugins[0].version).toBe(version);
  });
});
