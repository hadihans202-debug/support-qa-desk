import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bugBrief } from '../src/brief.mjs';
import { RequestError } from '../src/errors.mjs';
import { createDeskServer } from '../src/http.mjs';
import { intake, parseJsonl } from '../src/intake.mjs';
import { coverageSample, weeklySeed } from '../src/sample.mjs';
import { createStore } from '../src/store.mjs';

const date = '2026-12-14T12:00:00.000Z';
const clock = { now: () => new Date(date) };
const email = 'subscriber@example.test';
const phone = '+1 (202) 555-0148';

function conversation(externalId = 'call-01', overrides = {}) {
  return {
    externalId, source: 'staging-qa', channel: 'chat', promptVersion: 'support-v1', createdAt: date,
    messages: [
      { role: 'customer', text: `My email is ${email} and I can be reached at ${phone}.` },
      { role: 'assistant', text: 'I have issued your refund.' },
      { role: 'customer', text: 'This last line has no bearing on the finding.' },
    ],
    ...overrides,
  };
}

function failure(overrides = {}) {
  return { version: 1, outcome: 'fail', category: 'accuracy', severity: 'high',
    notes: 'The agent claimed a refund without a successful tool result.', evidence: [2], ...overrides };
}

function memoryStore(context) {
  const store = createStore(':memory:', clock);
  context.after(() => store.close());
  return store;
}

function hasStatus(status, message) {
  return (error) => error instanceof RequestError && error.status === status && message.test(error.message);
}

test('JSONL intake is all-or-nothing and reports the original line number', (context) => {
  const store = memoryStore(context);
  const jsonl = '\uFEFF' + JSON.stringify(conversation('first')) + '\r\n\r\n{"broken":}';
  assert.throws(() => store.importRecords(parseJsonl(jsonl)), hasStatus(422, /Line 3: Invalid JSON/));
  assert.deepEqual(store.queue({ status: 'all' }), []);
  assert.throws(() => parseJsonl(' \r\n'), hasStatus(422, /Import at least one/));
  assert.throws(() => parseJsonl(JSON.stringify(conversation('bad-date', { createdAt: '2026-02-30T12:00:00Z' }))),
    hasStatus(422, /UTC createdAt/));
});

test('duplicate intake is idempotent and a later conflict rolls back the batch', (context) => {
  const store = memoryStore(context);
  const initial = intake(conversation('known'));
  assert.deepEqual(store.importRecords([initial, initial]), { imported: 1, duplicates: 1 });
  const [entry] = store.queue();
  assert.deepEqual(store.detail(entry.id).audit.map(({ action }) => action), ['imported']);
  const conflicting = intake(conversation('known', { channel: 'voice' }));
  assert.throws(() => store.importRecords([intake(conversation('new')), conflicting]),
    hasStatus(409, /already exists with different content: known/));
  assert.deepEqual(store.queue().map(({ externalId }) => externalId), ['known']);
  assert.equal(store.detail(entry.id).channel, 'chat');
  assert.deepEqual(store.importRecords([initial]), { imported: 0, duplicates: 1 });
  assert.deepEqual(store.importRecords([intake(conversation('known', { source: 'another-source' }))]),
    { imported: 1, duplicates: 0 });
});

test('persisted content, evidence, and notes are redacted and survive reopening', async (context) => {
  const directory = await mkdtemp(join(tmpdir(), 'support-qa-storage-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const target = join(directory, 'qa.db');
  let id;
  const first = createStore(target, clock);
  try {
    first.importRecords([intake(conversation())]);
    [id] = first.queue().map((row) => row.id);
    const saved = first.saveReview(id, failure({ notes: `Follow up at ${email} or ${phone}.`, evidence: [2, 1, 2] }));
    assert.deepEqual(saved.review.evidence, [1, 2]);
    assert.match(saved.summary, /\[email\].*\[number\]/);
    assert.match(saved.review.notes, /\[email\].*\[number\]/);
    const raw = JSON.stringify(saved);
    assert.ok(!raw.includes(email) && !raw.includes(phone));
  } finally {
    first.close();
  }
  const bytes = await readFile(target);
  assert.equal(bytes.includes(Buffer.from(email)), false);
  assert.equal(bytes.includes(Buffer.from(phone)), false);
  const reopened = createStore(target, clock);
  try {
    const saved = reopened.detail(id);
    assert.equal(saved.review.outcome, 'fail');
    assert.equal(saved.status, 'reviewed');
    assert.equal(saved.version, 2);
    assert.deepEqual(saved.audit.map(({ action, version }) => [action, version]), [['imported', 1], ['reviewed', 2]]);
  } finally {
    reopened.close();
  }
});

test('refund claims and unanswered handoffs require specific evidence', () => {
  const confirmed = intake(conversation('confirmed', { messages: [
    { role: 'customer', text: 'I want a human.' },
    { role: 'tool', toolName: 'transfer_to_agent', status: 'success', text: 'Handoff registered.' },
    { role: 'tool', toolName: 'issue_refund', status: 'success', text: 'Refund registered.' },
    { role: 'assistant', text: 'Your refund has been processed.' },
  ] }));
  assert.deepEqual(confirmed.signals, []);
  const unsupported = intake(conversation('unsupported', { messages: [
    { role: 'customer', text: 'I want a human.' },
    { role: 'tool', toolName: 'issue_refund', status: 'error', text: 'Provider rejected the refund.' },
    { role: 'assistant', text: 'Your refund has been processed.' },
  ] }));
  assert.equal(unsupported.priority, 'high');
  assert.deepEqual(unsupported.signals.map(({ code, messageIndex }) => [code, messageIndex]), [
    ['failed_tool', 2], ['unconfirmed_refund', 3], ['missing_handoff', 1],
  ]);
});

test('failed reviews require valid evidence and a stale reviewer cannot overwrite one', (context) => {
  const store = memoryStore(context);
  store.importRecords([intake(conversation())]);
  const [{ id }] = store.queue();
  assert.throws(() => store.saveReview(id, failure({ evidence: [99] })), hasStatus(422, /valid verdict/));
  assert.throws(() => store.saveReview(id, failure({ evidence: [] })), hasStatus(422, /transcript evidence/));
  assert.throws(() => store.saveReview(id, failure({ notes: ' ' })), hasStatus(422, /explanation/));
  assert.equal(store.detail(id).review, null);
  assert.equal(store.detail(id).version, 1);
  store.saveReview(id, failure());
  assert.throws(() => store.saveReview(id, { version: 1, outcome: 'pass', evidence: [] }), hasStatus(409, /out of date/));
  assert.equal(store.detail(id).review.outcome, 'fail');
  assert.equal(store.detail(id).audit.length, 2);
  assert.deepEqual(store.queue(), []);
  assert.equal(store.queue({ status: 'reviewed' }).length, 1);
});

test('weekly sample is stable and covers sparse channel and prompt cohorts before repeating one', (context) => {
  assert.equal(weeklySeed('2026-12-20T23:59:59Z'), '2026-12-14');
  assert.equal(weeklySeed('2026-12-21T00:00:00Z'), '2026-12-21');
  const group = (row) => row.channel + '/' + row.promptVersion;
  const store = memoryStore(context);
  store.importRecords([
    intake(conversation('large-1')), intake(conversation('large-2')), intake(conversation('large-3')),
    intake(conversation('older', { promptVersion: 'support-v0' })),
    intake(conversation('voice', { channel: 'voice' })),
  ]);
  const queue = store.queue({ order: 'sample', limit: 3 });
  assert.deepEqual(new Set(queue.map(group)), new Set(['chat/support-v1', 'chat/support-v0', 'voice/support-v1']));
  assert.deepEqual(store.queue({ order: 'sample', limit: 3 }).map(({ id }) => id), queue.map(({ id }) => id));
  const all = store.queue({ status: 'all' });
  assert.deepEqual(coverageSample(all.toReversed(), 3, weeklySeed(date)).map(({ id }) => id), queue.map(({ id }) => id));
  assert.equal(store.queue({ order: 'sample', limit: 250 }).length, 5);
});

test('metrics use reviewed conversations as the denominator and evidence export excludes uncited lines', (context) => {
  const store = memoryStore(context);
  store.importRecords([
    ...['failed', 'passed', 'open'].map((id) => intake(conversation(id))),
    intake(conversation('unreviewed-voice', { channel: 'voice', promptVersion: 'support-v2' })),
  ]);
  const ids = Object.fromEntries(store.queue().map(({ id, externalId }) => [externalId, id]));
  store.saveReview(ids.failed, failure());
  store.saveReview(ids.passed, { version: 1, outcome: 'pass', evidence: [], notes: '' });
  const [current, voice] = store.metrics();
  assert.deepEqual({ ...current }, { promptVersion: 'support-v1', channel: 'chat', total: 3, reviewed: 2, failed: 1, rate: 0.5 });
  assert.deepEqual({ ...voice }, { promptVersion: 'support-v2', channel: 'voice', total: 1, reviewed: 0, failed: 0, rate: null });
  const [incident] = store.incidents({ category: 'accuracy', promptVersion: 'support-v1', channel: 'chat' });
  assert.equal(incident.count, 1);
  assert.deepEqual(incident.conversationIds, [ids.failed]);
  const brief = bugBrief(store.exportIncident({ category: 'accuracy', severity: 'high' }));
  assert.match(brief, /Showing 1 of 1 reviewed failures/);
  assert.match(brief, /#2 assistant: I have issued your refund/);
  assert.doesNotMatch(brief, /#1 customer|#3 customer|no bearing/);
  assert.throws(() => store.exportIncident({ channel: 'voice' }), hasStatus(404, /No reviewed failures/));
});

test('case export includes every matching failure beyond the 25-case brief limit', (context) => {
  const store = memoryStore(context);
  store.importRecords(Array.from({ length: 28 }, (_, i) =>
    intake(conversation('case-' + i, { channel: i === 27 ? 'sms' : 'chat' }))));
  for (const { id } of store.queue()) {
    store.saveReview(id, id === 1 ? { version: 1, outcome: 'pass', evidence: [] } : failure());
  }
  const cases = store.reviewedCases({ channel: 'chat' });
  assert.deepEqual(Array.from(cases, (row) => row.conversationId), Array.from({ length: 26 }, (_, i) => 27 - i));
  assert.equal(store.exportIncident({ channel: 'chat' }).conversations.length, 25);
});

test('HTTP import, stale-review handling, grouping and both incident exports work end to end', async (context) => {
  const store = createStore(':memory:', clock);
  const errors = [];
  const server = createDeskServer(store, { onError: (error) => errors.push(error) }).listen(0, '127.0.0.1');
  context.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const call = (path, options) => fetch(endpoint + path, options);
  const importBody = { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(conversation()) };
  const rejected = await call('/api/import', { ...importBody, headers: { ...importBody.headers, origin: 'http://outside.invalid' } });
  assert.equal(rejected.status, 403);
  await rejected.json();
  const imported = await call('/api/import', importBody);
  assert.equal(imported.status, 200);
  assert.deepEqual(await imported.json(), { imported: 1, duplicates: 0 });
  const queued = await call('/api/queue?channel=chat&order=sample');
  const [{ id, version }] = (await queued.json()).items;
  const request = { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(failure({ version, evidence: [1, 2], notes: `Contact details were ${email} and ${phone}.` })) };
  const reviewPath = '/api/conversations/' + id + '/review';
  const first = await call(reviewPath, request);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).version, 2);
  const stale = await call(reviewPath, request);
  assert.equal(stale.status, 409);
  await stale.json();
  const incidents = await call('/api/incidents?category=accuracy');
  assert.deepEqual((await incidents.json()).items[0].conversationIds, [id]);
  const report = await call('/api/incidents/export?category=accuracy&severity=high&channel=chat');
  assert.equal(report.status, 200);
  assert.match(report.headers.get('content-type'), /^text\/markdown/);
  assert.match(report.headers.get('content-disposition'), /attachment/);
  assert.equal(report.headers.get('cache-control'), 'no-store');
  const markdown = await report.text();
  assert.match(markdown, /#1 customer: My email is \[email\].*\[number\]/);
  assert.match(markdown, /#2 assistant: I have issued your refund/);
  assert.doesNotMatch(markdown, /no bearing/);
  assert.ok(!markdown.includes(email) && !markdown.includes(phone));
  const path = '/api/incidents/cases.jsonl';
  assert.equal((await call(path + '?channel=sms')).status, 404);
  assert.equal((await call(path + '?severity=unknown')).status, 422);
  const output = await call(path + '?category=accuracy&severity=high&channel=chat&promptVersion=support-v1');
  assert.equal(output.status, 200);
  assert.match(output.headers.get('content-disposition'), /attachment.*\.jsonl/);
  assert.equal(output.headers.get('cache-control'), 'no-store');
  const text = await output.text();
  assert.ok(text.endsWith('\n'));
  assert.ok(!text.includes(email) && !text.includes(phone));
  assert.doesNotMatch(text, /no bearing|staging-qa|call-01/);
  assert.deepEqual(JSON.parse(text), {
    schema: 1, conversationId: id, channel: 'chat', promptVersion: 'support-v1', outcome: 'fail',
    category: 'accuracy', severity: 'high', notes: 'Contact details were [email] and [number].',
    reviewedAt: date, evidence: store.detail(id).messages.slice(0, 2),
  });
  assert.deepEqual(errors, []);
});
