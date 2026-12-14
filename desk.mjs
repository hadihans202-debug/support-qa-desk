#!/usr/bin/env node
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createStore } from './src/store.mjs';
import { createDeskServer } from './src/http.mjs';
import { parseJsonl } from './src/intake.mjs';
import { investigate, reportMarkdown, responsesProvider } from './src/agent.mjs';

const help = 'Usage: node desk.mjs [--db FILE] [--port PORT] [--seed] | --import FILE [--db FILE] | --agent QUESTION [--db FILE] [--out FILE] [--trace FILE]';
let store;
let server;

try {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, port: { type: 'string' }, seed: { type: 'boolean' },
    import: { type: 'string' }, help: { type: 'boolean' },
    agent: { type: 'string' }, out: { type: 'string' }, trace: { type: 'string' },
  } });
  if (values.help) {
    console.log(help);
  } else {
    if ((values.import && values.seed) || (values.agent !== undefined && (values.seed || values.import))) {
      throw new Error('Choose --seed, --import, or --agent');
    }
    if ((values.out || values.trace) && values.agent === undefined) throw new Error('--out and --trace require --agent');
    if (values.out && values.trace && resolve(values.out) === resolve(values.trace)) {
      throw new Error('Use different paths for the brief and tool trace');
    }
    const port = Number(values.port ?? 3840);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
    const filename = values.db === ':memory:' ? ':memory:' : resolve(values.db ?? 'data/support-qa.sqlite');
    if (filename !== ':memory:') await mkdir(dirname(filename), { recursive: true });
    store = createStore(filename);
    if (values.seed || values.import) {
      const file = values.import ?? new URL('./examples/conversations.jsonl', import.meta.url);
      const raw = await readFile(file, 'utf8');
      const result = store.importRecords(parseJsonl(raw));
      if (values.seed) {
        const decisions = JSON.parse(await readFile(new URL('./examples/reviews.json', import.meta.url), 'utf8'));
        for (const [externalId, decision] of Object.entries(decisions)) {
          const conversation = store.demoConversation(externalId);
          if (conversation?.status === 'open') store.saveReview(conversation.id, { version: conversation.version, ...decision });
        }
      }
      console.log(JSON.stringify(result));
    }
    if (values.agent !== undefined) {
      const provider = responsesProvider({ apiKey: process.env.OPENAI_API_KEY, model: process.env.SUPPORT_QA_MODEL });
      let report;
      try {
        report = await investigate(store, values.agent, provider);
      } catch (error) {
        if (values.trace && error.trace) await writeFile(values.trace, JSON.stringify(error.trace, null, 2) + '\n');
        throw error;
      }
      const markdown = reportMarkdown(report);
      if (values.out) {
        await writeFile(values.out, markdown);
        console.log('Wrote investigation to ' + values.out);
      } else {
        process.stdout.write(markdown);
      }
      if (values.trace) await writeFile(values.trace, JSON.stringify(report.trace, null, 2) + '\n');
      store.close();
    } else if (!values.import) {
      server = createDeskServer(store);
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      console.log('Support QA Desk: http://127.0.0.1:' + server.address().port);
      const stop = () => server.close(() => store.close());
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    } else {
      store.close();
    }
  }
} catch (error) {
  if (server?.listening) server.close();
  store?.close();
  console.error('Support QA Desk: ' + error.message);
  process.exitCode = 1;
}
