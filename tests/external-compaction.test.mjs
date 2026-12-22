import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createExternalAgentService } from '../lib/external-agent.mjs';
import { estimateContextTokens, isContextOverflow } from '../lib/external-compaction.mjs';

const id = 'ext_compactiontest1234';
const target = 'fixture::gpt-6-test';
const user = content => ({ role: 'user', content });
const call = (id, path, name = 'read_file') => ({ id, name, arguments: { path } });
const group = (calls, content) => [
  { role: 'assistant', content: '', toolCalls: calls },
  ...calls.map(tc => ({ role: 'tool', name: tc.name, toolCallId: tc.id, content: JSON.stringify({ ok: true, content }) }))
];

function fixture(t, { protocol = 'openai', fetcher, completeTextFn, summarizeFn, messages, model = 'gpt-6-test', modelMeta, permission = 'read-only', effort = '', idleTimeoutMinutes = 0 }) {
  const root = mkdtempSync(join(tmpdir(), 'agy-compaction-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  mkdirSync(join(dataDir, 'external-workers', 'sessions'), { recursive: true });
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
    externalSubagents: true,
    externalProfiles: [{ id: 'profile_default', name: 'Default', description: '', target, effort, permission, serviceTier: '' }],
    externalDefaultProfileId: 'profile_default',
    externalAllowProfileSwitch: false,
    externalWorkerIdleTimeoutMinutes: idleTimeoutMinutes
  }));
  const file = join(dataDir, 'external-workers', 'sessions', `${id}.json`);
  const seed = { version: 2, backend: 'api', target, profileId: 'profile_default', sessionId: id, cwd, status: 'completed', permission, messages, turns: [] };
  writeFileSync(file, JSON.stringify(seed));
  const service = createExternalAgentService({ dataDir, providerStore: {
    resolveModel: () => ({ ok: true, model, protocol, baseUrl: 'https://fixture.example', apiKey: 'fixture', modelMeta })
  }, fetcher, completeTextFn, summarizeFn });
  return { cwd, service, read: () => JSON.parse(readFileSync(file)), save: session => writeFileSync(file, JSON.stringify(session)),
    run: options => service.runWorker({ sessionId: id, prompt: 'Current instruction', enableProviderWebSearch: false, ...options }) };
}

function answer(protocol) {
  const text = 'All done';
  switch (protocol) {
    case 'openai': return { choices: [{ message: { content: text } }], usage: { prompt_tokens: 1200, completion_tokens: 20 } };
    case 'openai-responses': return { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 1200, output_tokens: 20 } };
    case 'anthropic': return { content: [{ type: 'text', text }], usage: { input_tokens: 1200, output_tokens: 20 } };
    case 'gemini': return { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 20 } };
  }
}

function assertWire(protocol, body) {
  const handoff = /Historical handoff/;
  assert.match(JSON.stringify(body), handoff);
  assert.match(JSON.stringify(body), /First task/);
  assert.match(JSON.stringify(body), /Current instruction/);
  assert.doesNotMatch(JSON.stringify(body), /old-large/);
  if (protocol === 'openai') {
    const i = body.messages.findIndex(m => m.tool_calls?.length === 2);
    assert.deepEqual(body.messages[i].tool_calls.map(c => c.id), ['recent-a', 'recent-b']);
    assert.deepEqual(body.messages.slice(i + 1, i + 3).map(m => [m.role, m.tool_call_id]), [['tool', 'recent-a'], ['tool', 'recent-b']]);
    assert.doesNotMatch(body.messages[0].content, handoff);
  } else if (protocol === 'openai-responses') {
    const i = body.input.findIndex(m => m.call_id === 'recent-a');
    assert.deepEqual(body.input.slice(i, i + 4).map(m => [m.type, m.call_id]), [
      ['function_call', 'recent-a'], ['function_call', 'recent-b'], ['function_call_output', 'recent-a'], ['function_call_output', 'recent-b']
    ]);
    assert.doesNotMatch(body.instructions, handoff);
  } else if (protocol === 'anthropic') {
    const i = body.messages.findIndex(m => m.content.filter(b => b.type === 'tool_use').length === 2);
    assert.deepEqual(body.messages[i].content.filter(b => b.type === 'tool_use').map(b => b.id), ['recent-a', 'recent-b']);
    assert.deepEqual(body.messages[i + 1].content.slice(0, 2).map(b => [b.type, b.tool_use_id]), [['tool_result', 'recent-a'], ['tool_result', 'recent-b']]);
    assert.doesNotMatch(JSON.stringify(body.system), handoff);
  } else {
    const i = body.contents.findIndex(m => m.parts.filter(p => p.functionCall).length === 2);
    const calls = body.contents[i].parts.filter(p => p.functionCall);
    assert.equal(calls[0].functionCall.id, 'recent-a');
    assert.equal(calls[0].thoughtSignature, 'opaque-a');
    assert.equal(calls[1].thoughtSignature, 'opaque-b');
    assert.equal('id' in calls[1].functionCall, false);
    const results = body.contents[i + 1].parts.filter(p => p.functionResponse).map(p => p.functionResponse);
    assert.deepEqual(results.map(r => r.id), ['recent-a', undefined]);
    assert.doesNotMatch(JSON.stringify(body.systemInstruction), handoff);
  }
}

for (const [protocol, budget] of [['openai', 1_000_000], ['openai-responses', 512_000], ['anthropic', 128_000], ['gemini', 128_000]]) {
  test(`${protocol}: ${budget} window compacts UTF-8 overflow, with legal tool history and separate usage`, async t => {
    const messages = [user('First task'), ...group([call('old-large', 'old.txt')], '证'.repeat(Math.floor(budget * 0.58))),
      ...group([{ ...call('recent-a', 'a'), thoughtSignature: 'opaque-a' }, { ...call('recent-b', 'b'), thoughtSignature: 'opaque-b', syntheticId: true }], 'Recent evidence'),
      { role: 'assistant', content: 'Most recent conclusion' }];
    const phases = [];
    let summaries = 0;
    let main = 0;
    let f;
    f = fixture(t, { protocol, messages,
      summarizeFn: async req => {
        summaries++;
        assert.equal(req.enableProviderWebSearch, false);
        assert.deepEqual(req.tools, []);
        assert.equal(req.signal.aborted, false);
        assert.ok(estimateContextTokens(req.prompt) < budget * 0.1);
        return { text: 'Goal: Complete the task. Evidence: File reviewed. Next: verify.', usage: { inputTokens: 77, outputTokens: 12 } };
      },
      fetcher: async (_url, init) => {
        main++;
        assertWire(protocol, JSON.parse(init.body));
        const live = f.service.getWorkerStatus({ sessionId: id }).worker.contextWindow;
        assert.equal(live.usageSource, 'estimated-after-compaction');
        assert.equal(live.cacheHitPercent, null);
        assert.ok(live.usedPercent < 65);
        return Response.json(answer(protocol));
      }
    });
    const result = await f.run({ contextWindow: budget, maxSteps: 1, onProgress: p => phases.push(p.phase) });
    assert.equal(result.ok, true, result.error);
    assert.equal(main, 1);
    assert.ok(summaries > 2);
    assert.ok(phases.includes('compacting'));
    assert.equal(result.contextWindow.usageSource, 'measured');
    assert.equal(result.contextWindow.usedTokens, 1200);
    assert.equal(result.usage.inputTokens, 1200);
    assert.equal(result.compactionUsage.inputTokens, 77 * summaries);
    const saved = f.read();
    assert.deepEqual(saved.messages.slice(0, messages.length), messages);
    assert.equal(saved.compactions[0].reason, 'high-watermark');
    assert.ok(saved.compactions[0].beforeTokens >= budget * 0.85);
    assert.match(saved.workingContext.sourceHash, /^[a-f0-9]{64}$/);
  });
}

test('default summaries use the same provider without tools and do not count toward main usage', async t => {
  const messages = [user('First task'), ...group([call('old-result', 'a')], 'x'.repeat(28_000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  let summaries = 0;
  let requests = 0;
  const f = fixture(t, { messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'gpt-6-test');
    if ('max_tokens' in body) return Response.json({ error: { message: 'Unsupported parameter: max_tokens' } }, { status: 400 });
    if (!body.stream) {
      summaries++;
      assert.equal(body.messages.length, 2);
      assert.equal(body.tools, undefined);
      assert.equal(body.web_search_options, undefined);
      assert.ok(body.max_completion_tokens > 0 && body.max_completion_tokens <= 1024);
      return Response.json({ choices: [{ message: { content: 'Concise handoff.' } }], usage: { prompt_tokens: 40, completion_tokens: 5 } });
    }
    requests++;
    assert.match(init.body, /Concise handoff/);
    return Response.json({ ...answer('openai'), context_window: 200_000 });
  } });
  const result = await f.run({ contextWindow: 10_000 });
  assert.equal(result.ok, true, result.error);
  assert.equal(requests, 1);
  assert.ok(summaries > 1);
  assert.equal(result.usage.inputTokens, 1200);
  assert.equal(result.compactionUsage.inputTokens, summaries * 40);
  assert.equal(result.observedWindow.maxTokens, 200_000);
  assert.equal(result.contextWindow.maxSource, 'override');
});

test('Chat main request omits both output caps unless explicitly supplied', async t => {
  let calls = 0;
  const f = fixture(t, { messages: [user('First task')], fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    calls++;
    if (calls === 1 && 'max_tokens' in body) return Response.json({ error: { message: 'Unsupported parameter: max_tokens' } }, { status: 400 });
    assert.equal(body.max_tokens, calls === 1 ? undefined : 500);
    assert.equal(body.max_completion_tokens, undefined);
    return Response.json(answer('openai'));
  } });
  assert.equal((await f.run()).ok, true);
  assert.equal((await f.run({ maxTokens: 500 })).ok, true);
});

for (const runtime of [false, true]) {
  test(`128K input ceiling compacts despite a 1M ${runtime ? 'runtime' : 'catalog'} window`, async t => {
    const messages = [user('First task')];
    let summaries = 0;
    const f = fixture(t, { messages, modelMeta: { ...(runtime ? {} : { contextWindow: 1_000_000 }), inputTokenLimit: 128_000 },
      summarizeFn: async () => { summaries++; return 'Old notes summarized.'; },
      fetcher: async (_url, init) => {
        assert.ok(estimateContextTokens(init.body) < 128_000);
        return Response.json({ ...answer('openai'), ...(runtime ? { context_window: 1_000_000 } : {}) });
      }
    });
    if (runtime) assert.equal((await f.run()).ok, true);
    const saved = f.read();
    saved.messages.push(...group([call('oversized', 'old')], 'x'.repeat(400_000)),
      { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' });
    f.save(saved);
    const result = await f.run();
    assert.equal(result.ok, true, result.error);
    assert.ok(summaries > 0);
    assert.equal(result.contextWindow.maxTokens, 1_000_000);
    assert.equal(result.contextWindow.maxSource, runtime ? 'runtime' : 'catalog');
  });
}

for (const protocol of ['openai', 'anthropic']) {
  test(`${protocol}: orphaned tool results stay on disk but not on the wire`, async t => {
    const messages = [user('First task'), { role: 'tool', toolCallId: 'orphan', name: 'read_file', content: 'orphan-result' }, user('Prior task')];
    const f = fixture(t, { protocol, messages, fetcher: async (_url, init) => {
      assert.doesNotMatch(init.body, /orphan/);
      assert.match(init.body, /First task/);
      return Response.json(answer(protocol));
    } });
    assert.equal((await f.run()).ok, true);
    assert.deepEqual(f.read().messages.slice(0, messages.length), messages);
  });
}

test('resume keeps legacy assistant.tool_calls paired without rewriting history', async t => {
  const legacy = { id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } };
  const messages = [user('First task'), { role: 'assistant', content: '', tool_calls: [legacy] },
    { role: 'tool', tool_call_id: 'a', content: 'Saved result' }, user('Prior task')];
  const f = fixture(t, { messages, fetcher: async (_url, init) => {
    const wire = JSON.parse(init.body).messages;
    const i = wire.findIndex(m => m.role === 'assistant');
    assert.deepEqual(wire[i].tool_calls, [legacy]);
    assert.deepEqual(wire[i + 1], { role: 'tool', tool_call_id: 'a', content: 'Saved result' });
    assert.equal(wire[i + 2].role, 'user');
    return Response.json(answer('openai'));
  } });
  const result = await f.run();
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.read().messages.slice(0, messages.length), messages);
});

test('Anthropic sends the same catalog-limited cap reserved by compaction', async t => {
  const messages = [user('First task'), ...group([call('old', 'old')], 'x'.repeat(30_000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  let summaries = 0;
  const f = fixture(t, { protocol: 'anthropic', messages, modelMeta: { outputTokenLimit: 1024 },
    summarizeFn: async () => { summaries++; return 'Old evidence summarized.'; },
    fetcher: async (_url, init) => {
      const wire = JSON.parse(init.body);
      assert.equal(wire.max_tokens, 1024);
      assert.match(init.body, /Historical handoff/);
      return Response.json(answer('anthropic'));
    }
  });
  const result = await f.run({ contextWindow: 12_000 });
  assert.equal(result.ok, true, result.error);
  assert.ok(summaries > 0);
  assert.equal(f.read().compactions[0].reason, 'high-watermark');
});

test('Anthropic reserves advertised output above 10% when it fits and respects a tighter context override', async t => {
  const caps = [];
  const f = fixture(t, {
    protocol: 'anthropic',
    model: 'claude-fable-5-2',
    messages: [user('First task')],
    modelMeta: { contextWindow: 200_000, outputTokenLimit: 64_000 },
    fetcher: async (_url, init) => {
      caps.push(JSON.parse(init.body).max_tokens);
      return Response.json(answer('anthropic'));
    }
  });
  for (const [options, expected] of [
    [{}, 64_000],
    [{ maxTokens: 4_000 }, 4_000],
    [{ maxTokens: 80_000 }, 64_000],
    [{ contextWindow: 32_000 }, 3_200]
  ]) {
    const result = await f.run(options);
    assert.equal(result.ok, true, result.error);
    assert.equal(caps.at(-1), expected);
    assert.equal(result.contextWindow.maxSource, options.contextWindow ? 'override' : 'catalog');
  }
});

test('Anthropic external turns without metadata use the larger fallback for new Claude model names', async t => {
  const f = fixture(t, {
    protocol: 'anthropic',
    model: 'claude-fable-5-2',
    messages: [user('First task')],
    fetcher: async (_url, init) => {
      assert.equal(JSON.parse(init.body).max_tokens, 16_384);
      return Response.json(answer('anthropic'));
    }
  });
  const result = await f.run();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.contextWindow.maxSource, 'estimate');
});

test('Anthropic compaction retries without an explicit cap using the catalog output limit', async t => {
  const messages = [user('First task'), ...group([call('old', 'old')], 'x'.repeat(30_000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  const summaryCaps = [];
  const f = fixture(t, {
    protocol: 'anthropic',
    model: 'claude-fable-5-2',
    messages,
    modelMeta: { contextWindow: 200_000, outputTokenLimit: 64_000 },
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.stream) {
        assert.match(init.body, /Historical handoff/);
        return Response.json(answer('anthropic'));
      }
      summaryCaps.push(body.max_tokens);
      return Response.json(body.max_tokens === 64_000 ? answer('anthropic') : {
        stop_reason: 'max_tokens', content: []
      });
    }
  });
  const result = await f.run({ contextWindow: 12_000 });
  assert.equal(result.ok, true, result.error);
  assert.ok(summaryCaps[0] <= 1024);
  assert.equal(summaryCaps.at(-1), 64_000);
});

test('output parameter 400 with search enabled is not retried or compacted', async t => {
  let requests = 0;
  let summaries = 0;
  const message = 'Output cap exceeds the maximum context length';
  const f = fixture(t, { protocol: 'openai-responses', messages: [user('First task')],
    summarizeFn: async () => { summaries++; return 'Unexpected'; },
    fetcher: async (_url, init) => {
      requests++;
      if (requests === 1) assert.ok(JSON.parse(init.body).tools.some(tool => tool.type === 'web_search_preview'));
      return Response.json({ error: { message, param: 'max_output_tokens' } }, { status: 400 });
    }
  });
  const result = await f.run({ enableProviderWebSearch: true });
  assert.equal(result.code, 'http-error');
  assert.equal(result.error, `HTTP 400: ${message}`);
  assert.equal(requests, 1);
  assert.equal(summaries, 0);
});

test('output parameter 400 passes through without calling the summarizer', async t => {
  const messages = [user('First task'), ...group([call('old', 'old')], 'x'.repeat(8000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  let summaries = 0;
  const message = 'max_tokens must not exceed the maximum context length';
  const errors = [{ message }, { message: 'The input exceeds the maximum context length', param: 'max_output_tokens', code: 'context_length_exceeded' }];
  let requests = 0;
  const f = fixture(t, { messages, summarizeFn: async () => { summaries++; return 'Unexpected'; },
    fetcher: async () => Response.json({ error: errors[requests++] }, { status: 400 }) });
  for (const error of errors) {
    const result = await f.run();
    assert.equal(result.code, 'http-error');
    assert.equal(result.error, `HTTP 400: ${error.message}`);
  }
  assert.equal(requests, errors.length);
  assert.equal(summaries, 0);
  assert.equal(isContextOverflow({ status: 400, message: 'Maximum context length' }), false);
  assert.equal(isContextOverflow({ status: 400, providerParam: 'max_completion_tokens', providerCode: 'context_length_exceeded' }), false);
  assert.equal(isContextOverflow({ status: 400, message: 'The input exceeds the maximum context length' }), true);
});

test('overflow retries one logical step, without replaying a completed write', async t => {
  const messages = [user('First task'), ...group([call('earlier', 'old')], 'x'.repeat(8000)), { role: 'assistant', content: 'Prior update' }];
  let main = 0;
  const requestBodies = [];
  const f = fixture(t, { messages, permission: 'workspace-write', summarizeFn: async () => 'Old records reviewed.',
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      requestBodies.push(body);
      main++;
      if (main === 1) return Response.json({ choices: [{ message: { tool_calls: [{ id: 'write-1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'once.txt', content: 'written\n' }) } }] } }] });
      if (main === 2 || main === 3) return Response.json({ error: { message: 'Maximum context length exceeded', code: 'context_length_exceeded' } }, { status: 400 });
      assert.fail('Unexpected extra main request');
    }
  });
  const result = await f.run({ contextWindow: '128k' });
  assert.equal(result.code, 'CONTEXT_UNCOMPACTABLE');
  assert.equal(main, 3);
  assert.equal(readFileSync(join(f.cwd, 'once.txt'), 'utf8'), 'written\n');
  const saved = f.read();
  assert.equal(saved.turns.at(-1).steps.flatMap(s => s.toolCalls).filter(c => c.name === 'write_file').length, 1);
  assert.equal(saved.compactions[0].reason, 'overflow');
  assert.equal(saved.compactions[0].step, 2);
  assert.doesNotMatch(JSON.stringify(requestBodies[2]), /earlier/);
  assert.match(JSON.stringify(requestBodies[2]), /write-1/);
});

test('OpenAI compaction retries an unsupported output field once on the wire', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(26000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  const summaryRequests = [];
  const f = fixture(t, { messages, fetcher: async (_url, init) => {
    const request = JSON.parse(init.body);
    if (request.stream) return Response.json(answer('openai'));
    summaryRequests.push(request);
    if (request.max_completion_tokens) {
      return Response.json({ error: { message: 'Unsupported parameter: max_completion_tokens', param: 'max_completion_tokens' } }, { status: 400 });
    }
    assert.ok(request.max_tokens > 0);
    return Response.json(answer('openai'));
  } });
  const result = await f.run({ contextWindow: 10_000 });
  assert.equal(result.ok, true, result.error);
  assert.ok(summaryRequests.length >= 2);
  assert.equal(summaryRequests.length % 2, 0);
  for (let i = 0; i < summaryRequests.length; i += 2) {
    const { max_completion_tokens: cap, ...original } = summaryRequests[i];
    assert.ok(cap > 0);
    assert.deepEqual(summaryRequests[i + 1], { ...original, max_tokens: cap });
  }
});

test('compaction merge clips at complete UTF-8 code points', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(26000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  const unicode = '\u8bc1\u{1f642}';
  const sourceNotes = [unicode.repeat(5000), 'x' + unicode.repeat(5000), 'xx' + unicode.repeat(5000)];
  let notes = 0;
  let merges = 0;
  const f = fixture(t, { messages,
    summarizeFn: async ({ prompt }) => {
      if (prompt.startsWith('Messages ')) return sourceNotes[notes++ % sourceNotes.length];
      merges++;
      for (const note of prompt.split('\n---\n')) {
        assert.ok(note.isWellFormed());
        assert.doesNotMatch(note, /\uFFFD/);
        assert.ok(note === 'Compact handoff' || sourceNotes.some(source => source.startsWith(note) && note.includes(unicode)));
      }
      return 'Compact handoff';
    },
    fetcher: async () => Response.json(answer('openai'))
  });
  const result = await f.run({ contextWindow: 10_000 });
  assert.equal(result.ok, true, result.error);
  assert.ok(merges > 0);
});

test('generic 400, quota/auth errors, max_tokens and cancellation are not overflow', async t => {
  for (const err of [{ status: 400, message: 'Invalid parameter' }, { status: 429, providerCode: 'context_length_exceeded' },
    { status: 401, message: 'prompt too long' }, { status: 403, message: 'maximum context length' },
    { code: 'stream-incomplete', message: 'max_tokens' }, { name: 'AbortError', code: 'context_length_exceeded' }]) {
    assert.equal(isContextOverflow(err), false);
  }
  let calls = 0;
  const f = fixture(t, { messages: [user('First task')], summarizeFn: () => assert.fail('Unexpected summary'), fetcher: async () => {
    calls++;
    return Response.json({ error: { message: 'Invalid parameter' } }, { status: 400 });
  } });
  assert.equal((await f.run({ contextWindow: '128k' })).code, 'http-error');
  assert.equal(calls, 1);
  assert.deepEqual(f.read().compactions, []);
});

for (const condition of ['uncompactable', 'failure', 'cancel', 'corrupt source hash']) {
  test(`${condition}: canonical messages remain intact`, async t => {
    const controller = new AbortController();
    const messages = condition === 'uncompactable' ? [user('x'.repeat(26000))] : [user('First task'),
      ...group([call('old-1', 'old')], 'x'.repeat(26000)), { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
    let summaries = 0;
    const f = fixture(t, { messages,
      summarizeFn: async () => {
        summaries++;
        if (condition === 'cancel') { controller.abort(); return new Promise(() => {}); }
        if (condition === 'failure') throw new Error('Summary service unavailable');
        return 'Fresh handoff.';
      },
      fetcher: async (_url, init) => {
        assert.equal(condition, 'corrupt source hash');
        assert.match(init.body, /Fresh handoff/);
        assert.doesNotMatch(init.body, /Invalid cached summary/);
        return Response.json(answer('openai'));
      }
    });
    if (condition === 'corrupt source hash') {
      const record = f.read();
      record.workingContext = { revision: 1, coveredRanges: [[1, 3]], pinnedIndices: [0, 3, 4], summary: 'Invalid cached summary', sourceHash: 'invalid' };
      f.save(record);
    }
    const result = await f.run({ contextWindow: 10_000, signal: controller.signal });
    assert.equal(result.code, { uncompactable: 'CONTEXT_UNCOMPACTABLE', failure: 'CONTEXT_COMPACTION_FAILED', cancel: 'ABORT_ERR' }[condition], result.error);
    const record = f.read();
    assert.deepEqual(record.messages.slice(0, messages.length), messages);
    if (condition === 'corrupt source hash') assert.equal(result.ok, true, result.error);
    else assert.deepEqual(record.compactions, []);
    assert.equal(summaries > 0, condition !== 'uncompactable');
  });
}

test('compaction expands budget and recovers when reasoning model hits finish_reason length', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(28_000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  const summaryCaps = [];
  const f = fixture(t, { messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!body.stream) {
      summaryCaps.push(body.max_completion_tokens ?? null);
      if (body.max_completion_tokens <= 1024) {
        return Response.json({
          choices: [{ finish_reason: 'length', message: { reasoning_content: 'Thinking...', content: 'Partial summary cut' } }],
          usage: { prompt_tokens: 80, completion_tokens: 1024 }
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { reasoning_content: 'Thinking...', content: 'Recovered full handoff.' } }],
        usage: { prompt_tokens: 80, completion_tokens: 450 }
      });
    }
    return Response.json(answer('openai'));
  } });
  const result = await f.run({ contextWindow: 10_000 });
  assert.equal(result.ok, true, result.error);
  assert.ok(summaryCaps.some(cap => cap > 0 && cap <= 1024));
  assert.ok(summaryCaps.some(cap => cap >= 4096));
});

test('compaction accepts truncated non-empty summary text after budget expansion while regular turns still fail on length', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(28_000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  const f = fixture(t, { messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!body.stream) {
      return Response.json({
        choices: [{ finish_reason: 'length', message: { reasoning_content: 'Deep reasoning', content: 'Goal: finish review. Decisions: kept schema.' } }],
        usage: { prompt_tokens: 60, completion_tokens: body.max_completion_tokens ?? 4096 }
      });
    }
    return Response.json(answer('openai'));
  } });
  const okResult = await f.run({ contextWindow: 10_000 });
  assert.equal(okResult.ok, true, okResult.error);

  const fNormal = fixture(t, { messages: [user('Regular turn')], fetcher: async () => Response.json({
    choices: [{ finish_reason: 'length', message: { content: 'Truncated normal turn' } }],
    usage: { prompt_tokens: 10, completion_tokens: 10 }
  }) });
  const failNormal = await fNormal.run();
  assert.equal(failNormal.ok, false);
  assert.equal(failNormal.code, 'stream-incomplete');
});

test('compaction retries without cap when reasoning consumes all tokens with empty text, and fails closed if still empty', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(28_000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  const seenCaps = [];
  const fRecover = fixture(t, { messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!body.stream) {
      seenCaps.push(body.max_completion_tokens ?? null);
      if (body.max_completion_tokens != null) {
        return Response.json({
          choices: [{ finish_reason: 'length', message: { reasoning_content: 'Still thinking...', content: '' } }],
          usage: { prompt_tokens: 50, completion_tokens: body.max_completion_tokens }
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'Uncapped handoff succeeded.' } }],
        usage: { prompt_tokens: 50, completion_tokens: 300 }
      });
    }
    return Response.json(answer('openai'));
  } });
  const recovered = await fRecover.run({ contextWindow: 10_000 });
  assert.equal(recovered.ok, true, recovered.error);
  assert.ok(seenCaps.includes(null));

  const fEmpty = fixture(t, { messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!body.stream) {
      return Response.json({
        choices: [{ finish_reason: 'length', message: { reasoning_content: 'Only thoughts', content: '' } }],
        usage: { prompt_tokens: 50, completion_tokens: 200 }
      });
    }
    return Response.json(answer('openai'));
  } });
  const failed = await fEmpty.run({ contextWindow: 10_000 });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'CONTEXT_COMPACTION_FAILED');
});

test('compaction remembers expanded budget across chunks and packs consecutive small groups into one chunk', async t => {
  const smallGroups = Array.from({ length: 8 }, (_, idx) => group([call(`small-${idx}`, 'read')], 'ok'));
  const bigGroup = group([call('big-1', 'read')], 'x'.repeat(28_000));
  const messages = [user('First task'), ...smallGroups.flat(), ...bigGroup,
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  const summaryCaps = [];
  let leafPrompts = [];
  const f = fixture(t, { messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!body.stream) {
      summaryCaps.push(body.max_completion_tokens ?? null);
      const userPrompt = body.messages?.[1]?.content || '';
      if (userPrompt.startsWith('Messages ')) leafPrompts.push(userPrompt);
      if (body.max_completion_tokens <= 1024) {
        return Response.json({
          choices: [{ finish_reason: 'length', message: { reasoning_content: 'Thinking...', content: 'Cut short' } }],
          usage: { prompt_tokens: 40, completion_tokens: 1024 }
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'Packed summary note.' } }],
        usage: { prompt_tokens: 40, completion_tokens: 120 }
      });
    }
    return Response.json(answer('openai'));
  } });
  const result = await f.run({ contextWindow: 10_000 });
  assert.equal(result.ok, true, result.error);
  // Only the very first summary call probes <= 1024; subsequent chunks/merges go directly to >= 4096.
  assert.equal(summaryCaps.filter(cap => cap !== null && cap <= 1024).length, 1);
  assert.ok(summaryCaps.filter(cap => cap !== null && cap >= 4096).length >= 2);
  // The 8 small groups (~240B each) pack into batch chunks within the ~1.8KB chunkBytes cap instead of 8 separate calls.
  const uniqueRanges = new Set(leafPrompts.map(p => p.split('\n', 1)[0]));
  assert.ok(uniqueRanges.has('Messages [1,15)'), `Expected packed small groups [1,15), got: ${[...uniqueRanges].join(', ')}`);
});

test('estimate-only window falls back cleanly on non-cancellation proactive compaction failure while still propagating cancellation', async () => {
  const { createContextProjection } = await import('../lib/external-compaction.mjs');
  const messages = [
    user('First task'),
    ...group([call('old-1', 'old')], 'x'.repeat(280_000)),
    ...group([call('recent-1', 'r1')], 'recent'),
    ...group([call('recent-2', 'r2')], 'recent2'),
    user('Follow up')
  ];
  const failedSummary = new Error('Summarizer endpoint unavailable');
  const attempts = [];
  const fallbacks = [];
  let commits = 0;
  const proj = createContextProjection({
    messages,
    resumeSession: null,
    repair: () => {},
    estimate: list => estimateContextTokens(list),
    getWindow: () => ({ maxTokens: 128_000, maxSource: 'estimate', limitKind: 'total', hardLimit: null, inputTokenLimit: null }),
    summarize: async () => { throw failedSummary; },
    onStart: (step, force) => attempts.push([step, force]),
    onFallback: (step, error) => fallbacks.push([step, error]),
    onCommit: () => { commits++; },
    now: () => 123,
    runId: 'r1',
    outputTokenLimit: 4096,
    requestedOutputTokens: null
  });
  const fallback = await proj.prepare(1, false);
  assert.equal(fallback.messages.length, messages.length);
  assert.equal(proj.workingContext, null);
  assert.equal(commits, 0);
  assert.deepEqual(fallbacks, [[1, failedSummary]]);

  assert.deepEqual(await proj.prepare(2), fallback);
  assert.deepEqual(attempts, [[1, false]]);
  await assert.rejects(() => proj.prepare(2, true), /Summarizer endpoint unavailable/);
  assert.deepEqual(attempts, [[1, false], [2, true]]);
  assert.deepEqual(fallbacks, [[1, failedSummary]]);

  const abortProj = createContextProjection({
    messages,
    resumeSession: null,
    repair: () => {},
    estimate: list => estimateContextTokens(list),
    getWindow: () => ({ maxTokens: 128_000, maxSource: 'estimate', limitKind: 'total', hardLimit: null, inputTokenLimit: null }),
    summarize: async () => { throw Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' }); },
    onStart: () => {},
    onCommit: () => {},
    now: () => 123,
    runId: 'r2',
    outputTokenLimit: 4096,
    requestedOutputTokens: null
  });
  await assert.rejects(() => abortProj.prepare(1, false), { code: 'ABORT_ERR' });
});

test('compaction chunk retries transient HTTP 503 and socket hang up, then keeps every chunk', async t => {
  const messages = [user('First task'), ...group([call('old-a', 'a')], 'A'.repeat(9000)),
    ...group([call('old-b', 'b')], 'B'.repeat(9000)),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2'),
    { role: 'assistant', content: 'Wrap up' }];
  let summaryRequests = 0;
  let transientResponses = 0;
  const f = fixture(t, { messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.stream) return Response.json(answer('openai'));
    summaryRequests++;
    const prompt = body.messages.at(-1).content;
    if (summaryRequests === 1) {
      transientResponses++;
      return Response.json({ error: { message: 'overloaded' } }, { status: 503, headers: { 'Retry-After': '0' } });
    }
    if (summaryRequests === 2) {
      transientResponses++;
      // Keep the backoff at zero so the retry is deterministic instead of a real multi-second wait.
      throw Object.assign(new Error('socket hang up'), { retryAfterMs: 0 });
    }
    if (prompt.includes('\n---\n')) return Response.json({ choices: [{ message: { content: prompt.trim() } }] });
    const note = prompt.includes('A'.repeat(50)) ? 'note-alpha' : 'note-beta';
    return Response.json({ choices: [{ message: { content: note } }] });
  } });
  const result = await f.run({ contextWindow: 4000, maxSteps: 1 });
  assert.equal(result.ok, true, result.error);
  assert.equal(transientResponses, 2);
  // Both chunks still reach the summary, so the retried request replaced no prior notes.
  assert.match(f.read().workingContext.summary, /note-alpha/);
  assert.match(f.read().workingContext.summary, /note-beta/);
});

test('compaction summarizes with a lighter reasoning effort while the main turn keeps the requested one', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(9000)),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2'),
    { role: 'assistant', content: 'Wrap up' }];
  const mainEfforts = [];
  const summaryEfforts = [];
  const f = fixture(t, { model: 'deepseek-v3', effort: 'high', messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.stream) {
      mainEfforts.push(body.reasoning_effort ?? null);
      return Response.json(answer('openai'));
    }
    summaryEfforts.push(body.reasoning_effort ?? null);
    return Response.json({ choices: [{ message: { content: 'Concise handoff.' } }] });
  } });
  const result = await f.run({ contextWindow: 4000, maxSteps: 1, reasoningEffort: 'high' });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual([...new Set(mainEfforts)], ['high']);
  assert.ok(summaryEfforts.length > 0);
  assert.deepEqual([...new Set(summaryEfforts)], [null], 'unknown models use the provider default');

  // When no low effort is advertised, use the lightest one the provider does advertise.
  const strictEfforts = [];
  const strict = fixture(t, { model: 'deepseek-v3', effort: 'high', modelMeta: { reasoningEfforts: ['medium', 'high'] }, messages,
    fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.stream) {
        assert.equal(body.reasoning_effort, 'high');
        return Response.json(answer('openai'));
      }
      strictEfforts.push(body.reasoning_effort ?? null);
      return Response.json({ choices: [{ message: { content: 'Concise handoff.' } }] });
    } });
  const strictResult = await strict.run({ contextWindow: 4000, maxSteps: 1, reasoningEffort: 'high' });
  assert.equal(strictResult.ok, true, strictResult.error);
  assert.ok(strictEfforts.length > 0);
  assert.deepEqual([...new Set(strictEfforts)], ['medium']);
});

test('Anthropic compaction keeps its small output budget when the worker uses extended thinking', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(28000)),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2')];
  const requests = [];
  const f = fixture(t, { protocol: 'anthropic', model: 'claude-sonnet-4', effort: 'high', messages, fetcher: async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    return Response.json(answer('anthropic'));
  } });
  const result = await f.run({ contextWindow: 8000, maxSteps: 1, reasoningEffort: 'high' });
  assert.equal(result.ok, true, result.error);
  assert.equal(requests.at(-1).thinking.type, 'enabled');
  const summaries = requests.slice(0, -1);
  assert.ok(summaries.length > 0);
  for (const body of summaries) {
    assert.equal(body.thinking.type, 'disabled');
    assert.ok(body.max_tokens <= 1024);
  }
});

test('compaction shares the transient retry budget across output field fallback', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(9000)),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2')];
  const fields = [];
  const f = fixture(t, { messages,
    summarizeFn: async ({ chatOutputTokenField }) => {
      fields.push(chatOutputTokenField);
      if (fields.length === 3) {
        return { ok: false, code: 'http-error', status: 400, providerParam: 'max_completion_tokens', error: 'Unsupported parameter' };
      }
      return { ok: false, code: 'http-error', status: 503, error: 'Summary unavailable', retryAfterMs: 0 };
    },
    fetcher: async () => Response.json(answer('openai'))
  });
  await f.run({ contextWindow: 4000, maxSteps: 1 });
  assert.deepEqual(fields, ['max_completion_tokens', 'max_completion_tokens', 'max_completion_tokens', 'max_tokens']);
  assert.equal(f.read().workingContext ?? null, null);
});

test('compaction does not repeat a failed uncapped request or retry authentication failure', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(9000)),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2')];
  for (const authenticationFailure of [false, true]) {
    const caps = [];
    const f = fixture(t, { messages,
      summarizeFn: async ({ maxTokens }) => {
        caps.push(maxTokens);
        if (authenticationFailure) return { ok: false, status: 401, error: 'Unauthorized' };
        if (maxTokens !== undefined) return { text: '', finishReason: 'length' };
        return { ok: false, code: 'stream-incomplete', incompleteReason: 'length', error: 'No text' };
      },
      fetcher: async () => Response.json(answer('openai'))
    });
    await f.run({ contextWindow: 4000, maxSteps: 1 });
    if (authenticationFailure) assert.equal(caps.length, 1);
    else {
      assert.equal(caps.length, 3);
      assert.deepEqual(caps.slice(1), [4096, undefined]);
    }
    assert.equal(f.read().workingContext ?? null, null);
  }
});

test('compaction honors the remaining deadline when a summarizer never resolves', { timeout: 5000 }, async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(9000)),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2')];
  let signal;
  const f = fixture(t, { messages,
    summarizeFn: request => {
      signal = request.signal;
      return new Promise(() => {});
    },
    fetcher: () => assert.fail('The worker deadline should end compaction')
  });
  const keepAlive = setTimeout(() => {}, 4000);
  t.after(() => clearTimeout(keepAlive));
  const result = await f.run({ contextWindow: 4000, maxSteps: 1, timeoutMs: 750 });
  assert.equal(signal?.aborted, true);
  assert.equal(result.code, 'TIMEOUT');
  assert.equal(f.read().workingContext ?? null, null);
});

test('compaction uses a separate first-byte and idle timeout so a stalled attempt can be retried', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(9000)),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2')];
  const attempts = [];
  const f = fixture(t, { messages,
    summarizeFn: async ({ timeoutMs, firstByteTimeoutMs, idleTimeoutMs }) => {
      attempts.push({ timeoutMs, firstByteTimeoutMs, idleTimeoutMs });
      if (attempts.length === 1) return { ok: false, code: 'TIMEOUT', error: 'No response bytes', retryAfterMs: 0 };
      return { text: 'Concise handoff.' };
    },
    fetcher: async () => Response.json(answer('openai')),
    idleTimeoutMinutes: 3
  });
  const result = await f.run({ contextWindow: 4000, maxSteps: 1, timeoutMs: 600000 });
  assert.equal(result.ok, true, result.error);
  assert.ok(attempts.length >= 2);
  for (const { timeoutMs, firstByteTimeoutMs, idleTimeoutMs } of attempts) {
    assert.ok(timeoutMs > 300000);
    assert.equal(firstByteTimeoutMs, 180000);
    assert.equal(idleTimeoutMs, 180000);
  }
});

test('compaction disables hidden idle and first-byte timeouts when no idle timeout is configured', async t => {
  const messages = [user('First task'), ...group([call('old-1', 'old')], 'x'.repeat(9000)),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2')];
  const attempts = [];
  const f = fixture(t, { messages,
    summarizeFn: async ({ timeoutMs, firstByteTimeoutMs, idleTimeoutMs }) => {
      attempts.push({ timeoutMs, firstByteTimeoutMs, idleTimeoutMs });
      return { text: 'Concise handoff.' };
    },
    fetcher: async () => Response.json(answer('openai'))
  });
  const result = await f.run({ contextWindow: 4000, maxSteps: 1 });
  assert.equal(result.ok, true, result.error);
  assert.ok(attempts.length >= 1);
  for (const { timeoutMs, firstByteTimeoutMs, idleTimeoutMs } of attempts) {
    assert.equal(timeoutMs, 0);
    assert.equal(firstByteTimeoutMs, 0);
    assert.equal(idleTimeoutMs, 0);
  }
});

test('non-estimate window falls back on proactive compaction failure only until the input budget is reached', async () => {
  const { createContextProjection } = await import('../lib/external-compaction.mjs');
  const groupAt = (name, len) => group([call(`${name}-old`, 'old')], 'x'.repeat(len));
  const messages = [user('First task'), ...groupAt('first', 78_000),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2'),
    user('Follow up')];
  const windowFor = maxSource => () => ({ maxTokens: 40_000, maxSource, limitKind: 'total', hardLimit: null, inputTokenLimit: null });
  const window = windowFor('override');
  const failedSummary = new Error('Summarizer endpoint unavailable');
  // Used sits between the high-watermark and the input budget, so a proactive failure is survivable.
  const baseRaw = estimateContextTokens(messages);

  // Both non-estimate window sources fall back instead of failing the turn.
  for (const maxSource of ['override', 'catalog']) {
    // Every summarize() call is a chunk or merge request, so count compaction starts instead.
    const live = [...messages];
    const starts = [];
    const fallbacks = [];
    let commits = 0;
    let failing = true;
    const proj = createContextProjection({
      messages: live,
      resumeSession: null,
      repair: () => {},
      estimate: list => estimateContextTokens(list),
      getWindow: windowFor(maxSource),
      summarize: async () => {
        if (failing) throw failedSummary;
        return 'Fresh handoff.';
      },
      onStart: step => starts.push(step),
      onFallback: (step, error) => fallbacks.push([step, error]),
      onCommit: () => { commits++; },
      now: () => 123,
      runId: 'r1',
      outputTokenLimit: 4096,
      requestedOutputTokens: null
    });
    const fallback = await proj.prepare(1, false);
    assert.equal(fallback.messages.length, live.length, maxSource);
    assert.equal(proj.workingContext, null, maxSource);
    assert.deepEqual(starts, [1], maxSource);
    assert.equal(fallbacks.length, 1, maxSource);
    assert.equal(commits, 0, maxSource);

    // Still under the input budget, so the failed projection stops hammering the summarizer.
    assert.deepEqual(await proj.prepare(2, false), fallback, maxSource);
    assert.deepEqual(starts, [1], maxSource);

    // Growing past the input budget makes compaction mandatory again, and it can now recover.
    failing = false;
    live.push(...group([call('grown', 'grown')], 'y'.repeat(30_000)));
    const compacted = await proj.prepare(3, false);
    assert.deepEqual(starts, [1, 3], maxSource);
    assert.equal(commits, 1, maxSource);
    assert.ok(compacted.raw < baseRaw, maxSource);
    assert.match(proj.workingContext.summary, /Fresh handoff/, maxSource);
  }

  // Failing closed once the uncompacted context no longer fits the input budget.
  const oversized = [user('First task'), ...groupAt('first', 78_000),
    ...group([call('recent-1', 'r1')], 'recent'), ...group([call('recent-2', 'r2')], 'recent2'),
    user('Follow up'), ...group([call('grown', 'grown')], 'y'.repeat(30_000))];
  const hardFail = createContextProjection({
    messages: oversized,
    resumeSession: null,
    repair: () => {},
    estimate: list => estimateContextTokens(list),
    getWindow: window,
    summarize: async () => { throw failedSummary; },
    onStart: () => {},
    onFallback: () => assert.fail('An overflowing context must not silently skip compaction'),
    onCommit: () => {},
    now: () => 123,
    runId: 'r2',
    outputTokenLimit: 4096,
    requestedOutputTokens: null
  });
  await assert.rejects(() => hardFail.prepare(1, false), /Summarizer endpoint unavailable/);

  // Forced compaction always fails closed, even while the view still fits.
  const forced = createContextProjection({
    messages,
    resumeSession: null,
    repair: () => {},
    estimate: list => estimateContextTokens(list),
    getWindow: window,
    summarize: async () => { throw failedSummary; },
    onStart: () => {},
    onFallback: () => assert.fail('Forced compaction must not fall back'),
    onCommit: () => {},
    now: () => 123,
    runId: 'r3',
    outputTokenLimit: 4096,
    requestedOutputTokens: null
  });
  await assert.rejects(() => forced.prepare(1, true), /Summarizer endpoint unavailable/);

  // Hard sizing errors and cancellations propagate instead of pretending compaction succeeded.
  const uncompactable = createContextProjection({
    messages: [user('First task'), { role: 'assistant', content: 'x'.repeat(3000) }, user('Follow up')],
    resumeSession: null,
    repair: () => {},
    estimate: list => estimateContextTokens(list),
    getWindow: () => ({ maxTokens: 1_000, maxSource: 'override', limitKind: 'total', hardLimit: null, inputTokenLimit: null }),
    summarize: async () => 'Unused.',
    onStart: () => {},
    onFallback: () => assert.fail('CONTEXT_UNCOMPACTABLE must not fall back'),
    onCommit: () => {},
    now: () => 123,
    runId: 'r4',
    outputTokenLimit: 100,
    requestedOutputTokens: null
  });
  await assert.rejects(() => uncompactable.prepare(1, false), { code: 'CONTEXT_UNCOMPACTABLE' });

  const cancelled = createContextProjection({
    messages,
    resumeSession: null,
    repair: () => {},
    estimate: list => estimateContextTokens(list),
    getWindow: window,
    summarize: async () => { throw Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR' }); },
    onStart: () => {},
    onFallback: () => assert.fail('Cancellation must not fall back'),
    onCommit: () => {},
    now: () => 123,
    runId: 'r5',
    outputTokenLimit: 4096,
    requestedOutputTokens: null
  });
  await assert.rejects(() => cancelled.prepare(1, false), { code: 'ABORT_ERR' });
});

test('heuristic compaction fallback restores thinking before a non-streaming turn starts', async t => {
  const messages = [user('First task'), ...group([call('old-large', 'old')], 'x'.repeat(280_000)),
    { role: 'assistant', content: 'Recent 1' }, { role: 'assistant', content: 'Recent 2' }];
  const phases = [];
  const f = fixture(t, {
    model: 'deepseek-v3',
    messages,
    summarizeFn: async () => { throw new Error('Summarizer endpoint unavailable'); },
    completeTextFn: async ({ prompt }) => {
      assert.equal(f.read().phase, 'thinking');
      assert.deepEqual(phases.slice(-2), ['compacting', 'thinking']);
      assert.match(prompt, /old-large/);
      return { text: 'All done' };
    }
  });
  const result = await f.run({ maxSteps: 1, onProgress: p => phases.push(p.phase) });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.read().compactions, []);
});
