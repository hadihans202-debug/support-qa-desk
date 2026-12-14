import { readFile } from 'node:fs/promises';
import { investigate, reportMarkdown } from '../src/agent.mjs';
import { parseJsonl } from '../src/intake.mjs';
import { createStore } from '../src/store.mjs';

const store = createStore(':memory:');
try {
  store.importRecords(parseJsonl(await readFile(new URL('conversations.jsonl', import.meta.url), 'utf8')));
  const decisions = JSON.parse(await readFile(new URL('reviews.json', import.meta.url), 'utf8'));
  for (const [externalId, decision] of Object.entries(decisions)) {
    const item = store.demoConversation(externalId);
    store.saveReview(item.id, { ...decision, version: item.version });
  }

  let turn = 0;
  let contactIds;
  const citations = [];
  const scripted = async ({ items }) => {
    const output = items.at(-1)?.output;
    const previous = output && JSON.parse(output);
    const call = (name, args) => [{
      type: 'function_call', call_id: 'demo_' + turn, name, arguments: JSON.stringify(args),
    }];
    switch (++turn) {
      case 1:
        return call('reviewed_breakdown', { promptVersion: 'support-v4', channel: 'chat' });
      case 2:
        return call('list_failure_groups', { category: 'policy', severity: 'high', promptVersion: 'support-v4', channel: 'chat' });
      case 3:
        contactIds = previous[0].conversationIds;
        return call('read_review_evidence', { conversationId: contactIds[0] });
      case 4:
        citations.push(...previous.evidence.map(({ id }) => id));
        return call('read_review_evidence', { conversationId: contactIds[1] });
      case 5:
        citations.push(...previous.evidence.map(({ id }) => id));
        return call('submit_brief', {
          scope: 'Human-reviewed refund claims from chat on support-v4',
          findings: [{
            finding: 'The assistant reported refund completion when success was absent or the refund tool returned an error.',
            nextCheck: 'Replay missing and failed refund tool responses. Require a successful refund event before reporting completion.',
            evidence: citations,
          }],
        });
      default:
        throw new Error('Unexpected walkthrough turn');
    }
  };
  const report = await investigate(store, 'Review refund failures that should become regression tests.', scripted);
  process.stdout.write('> Scripted walkthrough using synthetic reviews\n\n' + reportMarkdown(report));
} finally {
  store.close();
}
