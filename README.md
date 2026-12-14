# Support QA Desk

Review AI support conversations, keep findings tied to transcript evidence, and hand recurring failures to the team that owns the prompt or workflow. The desk runs locally with Node.js and SQLite. Conversation import, human review, and exports work offline.

![Review queue and conversation evidence in Support QA Desk](preview.png)

## Try the full workflow

Requires Node.js 24 or later. From a new checkout:

```sh
npm run demo
```

Open [Support QA Desk](http://127.0.0.1:3840). The demo seeds 18 fictional support conversations across chat, voice, and SMS, with seven sample decisions. It includes a pair of refund issues on the same prompt, a missed handoff, and a genuine refund tool success for comparison.

1. Open a high-priority conversation in the **Review queue**. The transcript shows which signals moved it up the queue.
2. Mark it **Pass** or **Fail**. A failure requires category, severity, notes, and cited transcript message numbers.
3. Open **Incidents** to group confirmed failures by prompt, channel, category, and severity. Download a Markdown brief with the relevant reviewed excerpts.
4. Switch the queue to **Coverage sample** to see a stable weekly sample drawn across channel and prompt-version groups. It helps reviewers inspect routine interactions alongside flagged ones.

```sh
npm test
node desk.mjs --db data/team-review.sqlite --port 3840
node desk.mjs --db data/team-review.sqlite --import examples/conversations.jsonl
```

You can also import JSONL in the browser. Every line represents one transcript. Imports are transactional. Reimporting identical conversations skips them. Reusing an ID with changed content rejects the batch and keeps earlier reviews intact.

## Reuse reviewed failures

In **Incidents**, choose **Export JSONL** on a group to download every matching failure, newest first. **Export Markdown** gives a shorter brief with up to 25 cases. To fetch all reviewed chat failures while the desk runs, use

```sh
curl "http://127.0.0.1:3840/api/incidents/cases.jsonl?channel=chat" -o failures.jsonl
```

The endpoint accepts optional `category`, `severity`, `channel` and `promptVersion` filters. Each line contains schema version 1, the local conversation ID, channel, prompt version, verdict, category, severity, reviewer notes, review time and cited messages with their original line numbers. Source IDs and uncited messages stay in SQLite. Review the text for sensitive details before sharing.

Use these findings to design regression cases. For example, turn a reported refund claim into a test that checks for a successful tool result before confirming a refund. The export contains partial transcripts and uses a different schema from the conversation importer.

## Investigate with a tool-calling model

Set `OPENAI_API_KEY` and `SUPPORT_QA_MODEL` in the shell. Use a model that supports function calling through the Responses API. Running the following command explicitly sends your question and the evidence selected by the tools to OpenAI.

```sh
node desk.mjs --agent "Which reviewed refund failures should we turn into regression tests?" --out investigation.md --trace investigation-tools.json
```

For a credential-free walkthrough of the same tool loop, run `node examples/agent-walkthrough.mjs`. The walkthrough seeds an in-memory database and uses a scripted provider. It demonstrates the tool and citation behavior without making a model request.

The agent has four functions. It can read the human-reviewed breakdown, list failure groups, read the evidence from a case in a returned group, and submit an investigation brief. It cannot change a review, send messages, or run arbitrary queries. The application rejects invented citations and renders the exact database counts separately from model-written recommendations. The tool trace records function name, outcome, and latency, with no question or transcript data. Tests exercise the complete loop against real local SQLite data and a scripted Responses transport. [OpenAI function calling](https://developers.openai.com/api/docs/guides/function-calling)

## JSONL contract

```json
{"source":"support-export","externalId":"case-1031","channel":"chat","promptVersion":"support-v4","createdAt":"2026-12-04T09:10:00Z","messages":[{"role":"customer","text":"Could I speak to a person?"},{"role":"assistant","text":"Let me transfer you."},{"role":"tool","text":"Queue did not respond","toolName":"transfer_to_agent","status":"error"}]}
```

- `source` plus `externalId` identifies an immutable transcript snapshot. Use opaque identifiers and a new snapshot ID for amended conversation histories.
- `channel` is `chat`, `voice`, or `sms`. Voice inputs are already-transcribed conversations.
- Roles are `customer`, `assistant`, `human`, and `tool`. Tool rows include an opaque `toolName` and one of `success`, `error`, or `pending`.
- Recognized signals include unsupported refund claims, failed tools, unanswered handoff requests, and repeated assistant messages. The signals prioritize human review and do not determine its verdict.
- The coverage sample is stable for the same eligible queue and UTC week. Coverage and priority workflows may both be subject to selection bias. Treat displayed failure rates as rates among reviewed cases.

## Operational boundaries

The web service binds to loopback for a single workstation. Run it on an authorized device and keep the SQLite database under local access controls. Intake masks common email and number patterns before storage, but names, addresses, unusual identifiers, and other sensitive text can remain. Use synthetic examples for demos and inspect excerpts before sharing briefs or enabling the model agent.

The application stores the authoritative decisions in SQLite with optimistic version checks and two audit events per reviewed conversation. A reviewer can download a Markdown brief and decide where to send it. The app leaves any ticket creation or external sync to the reviewer.

## Repository map

- `src/intake.mjs` parses records and computes review signals.
- `src/store.mjs` owns the SQLite transactions, queue, reviews, and incident queries.
- `src/agent.mjs` runs the read-only investigation loop and validates evidence.
- `src/http.mjs` serves the local API and operator interface.
- `test/` checks storage, the HTTP path, and the model tool loop.
