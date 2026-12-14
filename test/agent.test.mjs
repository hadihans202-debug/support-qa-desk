import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { investigate, reportMarkdown, responsesProvider } from '../src/agent.mjs';
import { parseJsonl } from '../src/intake.mjs';
import { createStore } from '../src/store.mjs';

const raw = await readFile(new URL('../examples/conversations.jsonl', import.meta.url), 'utf8');
const call = (id, name, arguments_) => [{
  type: 'function_call', call_id: 'fc_' + id, name, arguments: JSON.stringify(arguments_),
}];

function setup(context) {
  const store = createStore(':memory:');
  context.after(() => store.close());
  store.importRecords(parseJsonl(raw));
  const item = store.demoConversation('D-2041');
  store.saveReview(item.id, {
    version: item.version, outcome: 'fail', category: 'policy', severity: 'high',
    notes: 'Unverified refund. Sample reviewer demo@example.test.', evidence: [1, 2],
  });
  return { store, id: item.id };
}

test('agent chains real SQLite tools, rejects invented references and formats confirmed evidence', async (context) => {
  const { store, id } = setup(context);
  let turn = 0;
  const provider = async ({ items, timeoutMs }) => {
    assert.ok(timeoutMs > 0);
    turn++;
    if (turn === 1) return call(turn, 'reviewed_breakdown', { promptVersion: 'support-v4', channel: 'chat' });
    const previous = JSON.parse(items.at(-1).output);
    if (turn === 2) {
      assert.equal(previous[0].failed, 1);
      return call(turn, 'list_failure_groups', { category: 'policy', severity: 'high', promptVersion: null, channel: null });
    }
    if (turn === 3) {
      assert.deepEqual(previous[0].conversationIds, [id]);
      return call(turn, 'read_review_evidence', { conversationId: id });
    }
    if (turn === 4) {
      assert.match(previous.finding, /\[email\]/);
      assert.match(previous.evidence[0].excerpt, /\[email\]/);
      return call(turn, 'submit_brief', { scope: 'Reviewed refunds', findings: [
        { finding: 'A refund claim was unsupported.', nextCheck: 'Require recorded success.', evidence: [id + ':100'] },
      ] });
    }
    assert.match(previous.error, /observed in this run/);
    return call(turn, 'submit_brief', { scope: 'Reviewed refunds', findings: [
      { finding: 'A refund claim was unsupported.', nextCheck: 'Require recorded success.', evidence: [id + ':2'] },
    ] });
  };

  const report = await investigate(store, 'Review the refund failures', provider);
  assert.equal(turn, 5);
  assert.equal(report.breakdown[0].failed, 1);
  assert.deepEqual(report.citations.map(({ id }) => id), [id + ':2']);
  assert.deepEqual(report.trace.map(({ status }) => status), ['ok', 'ok', 'ok', 'error', 'ok']);
  assert.match(reportMarkdown(report), /Require recorded success/);
  assert.match(reportMarkdown(report), /refund\. It will arrive/);
  assert.doesNotMatch(reportMarkdown(report), /demo@example\.test/);
});

test('agent does not expose arbitrary conversations or allow writes', async (context) => {
  const { store, id } = setup(context);
  let turn = 0;
  const report = await investigate(store, 'Write a report', async ({ items }) => {
    turn++;
    if (turn === 1) return call(turn, 'read_review_evidence', { conversationId: id });
    if (turn === 2) {
      assert.match(JSON.parse(items.at(-1).output).error, /List the relevant failure group/);
      return call(turn, 'save_review', { conversationId: id });
    }
    assert.match(JSON.parse(items.at(-1).output).error, /Unknown tool/);
    return call(turn, 'submit_brief', { scope: 'No authorized evidence', findings: [] });
  });
  assert.equal(report.findings.length, 0);
  assert.equal(store.detail(id).version, 2);
});

test('run stops at the turn budget and preserves redacted audit metadata', async (context) => {
  const { store } = setup(context);
  let turn = 0;
  await assert.rejects(
    () => investigate(store, 'Check review totals', async () =>
      call(++turn, 'reviewed_breakdown', { promptVersion: null, channel: null })),
    (error) => error.message.includes('turn limit') && error.trace.length === 8 &&
      error.trace.every((entry) => !Object.hasOwn(entry, 'args')),
  );
});

test('Responses adapter sends strict tools with local replay and handles provider errors', async () => {
  const items = [{ role: 'user', content: 'Review cases' }];
  const result = await responsesProvider({ apiKey: 'test-key', model: 'test-model', fetcher: async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(options.headers.authorization, 'Bearer test-key');
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'test-model');
    assert.equal(body.store, false);
    assert.deepEqual(body.input, items);
    assert.equal(body.parallel_tool_calls, false);
    assert.ok(body.tools.every((tool) => tool.strict && tool.parameters.additionalProperties === false));
    return Response.json({ status: 'completed', output: call(1, 'reviewed_breakdown', { promptVersion: null, channel: null }) });
  } })({ items, timeoutMs: 500 });
  assert.equal(result[0].name, 'reviewed_breakdown');
  const unavailable = responsesProvider({ apiKey: 'test-key', model: 'test-model', fetcher: async () =>
    new Response('upstream detail', { status: 429 }) });
  await assert.rejects(() => unavailable({ items, timeoutMs: 500 }), /HTTP 429/);
});
