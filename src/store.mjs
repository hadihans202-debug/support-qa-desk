import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RequestError } from './errors.mjs';
import { categories, channels, reviewInput, severities } from './intake.mjs';
import { coverageSample, weeklySeed } from './sample.mjs';

const schema = `
  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY,
    source_key TEXT NOT NULL UNIQUE,
    body_hash TEXT NOT NULL,
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    channel TEXT NOT NULL CHECK(channel IN ('chat','voice','sms')),
    prompt_version TEXT NOT NULL,
    created_at TEXT NOT NULL,
    summary TEXT NOT NULL,
    priority TEXT NOT NULL CHECK(priority IN ('routine','medium','high')),
    messages TEXT NOT NULL,
    signals TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewed')),
    version INTEGER NOT NULL DEFAULT 1
  ) STRICT;

  CREATE TABLE IF NOT EXISTS reviews (
    conversation_id INTEGER PRIMARY KEY REFERENCES conversations(id),
    outcome TEXT NOT NULL CHECK(outcome IN ('pass','fail')),
    category TEXT,
    severity TEXT,
    notes TEXT NOT NULL,
    evidence TEXT NOT NULL,
    reviewed_at TEXT NOT NULL,
    CHECK((outcome = 'pass' AND category IS NULL AND severity IS NULL) OR
          (outcome = 'fail' AND category IS NOT NULL AND severity IS NOT NULL))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    action TEXT NOT NULL CHECK(action IN ('imported','reviewed')),
    at TEXT NOT NULL,
    version INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS conversation_queue ON conversations(status, channel, created_at DESC);
  CREATE INDEX IF NOT EXISTS review_incidents ON reviews(category, severity, reviewed_at DESC) WHERE outcome = 'fail';
  CREATE INDEX IF NOT EXISTS audit_conversation ON audit_events(conversation_id, id);
`;

const summaryColumns = `id, external_id AS externalId, channel, prompt_version AS promptVersion,
  created_at AS createdAt, priority, status, version, summary, json_array_length(signals) AS issueCount`;
const rank = `CASE severity WHEN 'critical' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`;
const priorityRank = `CASE priority WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`;

function checkChoice(value, choices, label) {
  if (value !== undefined && value !== null && !choices.includes(value)) {
    throw new RequestError(422, 'Invalid ' + label);
  }
}

function reviewRow(row) {
  if (!row) return null;
  return { ...row, evidence: JSON.parse(row.evidence) };
}

export function createStore(filename, { now = () => new Date() } = {}) {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  const schemaVersion = db.prepare('PRAGMA user_version').get().user_version;
  if (schemaVersion > 1) {
    db.close();
    throw new Error('Database requires a newer Support QA Desk version');
  }
  db.exec(schema + 'PRAGMA user_version = 1;');

  const timestamp = () => now().toISOString();
  const insert = db.prepare(`INSERT INTO conversations
    (source_key, body_hash, source, external_id, channel, prompt_version, created_at, summary, priority, messages, signals)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO NOTHING`);
  const byKey = db.prepare('SELECT body_hash AS bodyHash FROM conversations WHERE source_key = ?');
  const audit = db.prepare('INSERT INTO audit_events (conversation_id,action,at,version) VALUES (?, ?, ?, ?)');
  const read = db.prepare(`SELECT ${summaryColumns}, source, messages, signals FROM conversations WHERE id = ?`);
  const reviewed = db.prepare(`SELECT outcome,category,severity,notes,evidence,reviewed_at AS reviewedAt
    FROM reviews WHERE conversation_id = ?`);
  const eventHistory = db.prepare(`SELECT action, at, version FROM audit_events WHERE conversation_id = ? ORDER BY id`);
  const update = db.prepare(`UPDATE conversations SET version = version + 1, status = 'reviewed'
    WHERE id = ? AND version = ? AND status = 'open'`);
  const insertReview = db.prepare(`INSERT INTO reviews
    (conversation_id,outcome,category,severity,notes,evidence,reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function importRecords(records) {
    return transaction(() => {
      let imported = 0;
      let duplicates = 0;
      for (const entry of records) {
        const { key, source, externalId, channel, promptVersion, createdAt, summary, priority, messages, signals } = entry;
        const bodyHash = createHash('sha256').update(JSON.stringify([channel, promptVersion, createdAt, messages])).digest('hex');
        const saved = insert.run(key, bodyHash, source, externalId, channel, promptVersion, createdAt, summary,
          priority, JSON.stringify(messages), JSON.stringify(signals));
        if (!saved.changes) {
          if (byKey.get(key).bodyHash !== bodyHash) {
            throw new RequestError(409, 'A conversation ID already exists with different content: ' + externalId);
          }
          duplicates++;
          continue;
        }
        audit.run(saved.lastInsertRowid, 'imported', timestamp(), 1);
        imported++;
      }
      return { imported, duplicates };
    });
  }

  function detail(id) {
    const row = read.get(id);
    if (!row) throw new RequestError(404, 'Conversation not found');
    return {
      ...row,
      messages: JSON.parse(row.messages),
      signals: JSON.parse(row.signals),
      review: reviewRow(reviewed.get(id)),
      audit: eventHistory.all(id),
    };
  }

  function demoConversation(externalId) {
    const row = db.prepare("SELECT id FROM conversations WHERE source = 'support-demo' AND external_id = ?").get(externalId);
    return row && detail(row.id);
  }

  function saveReview(id, input) {
    return transaction(() => {
      const row = detail(id);
      const decision = reviewInput(input, row.messages);
      if (!update.run(id, decision.version).changes) {
        throw new RequestError(409, 'Another review was saved or this copy is out of date. Reload the conversation.');
      }
      const at = timestamp();
      insertReview.run(id, decision.outcome, decision.category, decision.severity, decision.notes,
        JSON.stringify(decision.evidence), at);
      audit.run(id, 'reviewed', at, row.version + 1);
      return detail(id);
    });
  }

  function queue({ status = 'open', channel, order = 'priority', limit = 100 } = {}) {
    checkChoice(status, ['open', 'reviewed', 'all'], 'queue status');
    checkChoice(channel, channels, 'channel');
    checkChoice(order, ['priority', 'sample'], 'queue order');
    if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw new RequestError(422, 'Limit must be between 1 and 250');
    const statusValue = status === 'all' ? null : status;
    const params = [statusValue, statusValue, channel ?? null, channel ?? null];
    const filter = 'WHERE (? IS NULL OR status = ?) AND (? IS NULL OR channel = ?)';
    if (order === 'sample') {
      const rows = db.prepare(`SELECT ${summaryColumns} FROM conversations ${filter}`).all(...params);
      return coverageSample(rows, limit, weeklySeed(timestamp()));
    }
    return db.prepare(`SELECT ${summaryColumns} FROM conversations ${filter}
      ORDER BY ${priorityRank} DESC, created_at DESC, id DESC LIMIT ?`).all(...params, limit);
  }

  function incidentFilter(filter = {}) {
    checkChoice(filter.category, categories, 'category');
    checkChoice(filter.severity, severities, 'severity');
    checkChoice(filter.channel, channels, 'channel');
    if (filter.promptVersion !== undefined &&
        (typeof filter.promptVersion !== 'string' || !filter.promptVersion || filter.promptVersion.length > 80)) {
      throw new RequestError(422, 'Invalid prompt version');
    }
    const params = ['category', 'severity', 'channel', 'promptVersion']
      .flatMap((key) => [filter[key] ?? null, filter[key] ?? null]);
    return {
      sql: `WHERE r.outcome = 'fail'
       AND (? IS NULL OR r.category = ?) AND (? IS NULL OR r.severity = ?)
       AND (? IS NULL OR c.channel = ?) AND (? IS NULL OR c.prompt_version = ?)`,
      params,
    };
  }

  function incidents(filter) {
    const { sql, params } = incidentFilter(filter);
    const rows = db.prepare(`SELECT r.category,r.severity,c.prompt_version AS promptVersion,c.channel,
      COUNT(*) AS count,MAX(r.reviewed_at) AS latestAt,json_group_array(c.id ORDER BY c.id) AS conversationIds
      FROM reviews r JOIN conversations c ON c.id = r.conversation_id ${sql}
      GROUP BY r.category,r.severity,c.prompt_version,c.channel
      ORDER BY ${rank} DESC,count DESC,latestAt DESC,r.category,c.prompt_version,c.channel`).all(...params);
    return rows.map((row) => ({ ...row, conversationIds: JSON.parse(row.conversationIds) }));
  }

  function metrics() {
    return db.prepare(`SELECT c.prompt_version AS promptVersion,c.channel,
      COUNT(*) AS total,COUNT(r.outcome) AS reviewed,
      SUM(CASE WHEN r.outcome = 'fail' THEN 1 ELSE 0 END) AS failed,
      1.0 * SUM(CASE WHEN r.outcome = 'fail' THEN 1 ELSE 0 END) / NULLIF(COUNT(r.outcome), 0) AS rate
      FROM conversations c LEFT JOIN reviews r ON r.conversation_id = c.id
      GROUP BY c.prompt_version,c.channel ORDER BY c.prompt_version,c.channel`).all();
  }

  function exportIncident(filter) {
    const { sql, params } = incidentFilter(filter);
    const total = db.prepare(`SELECT COUNT(*) AS count FROM reviews r JOIN conversations c
      ON c.id = r.conversation_id ${sql}`).get(...params).count;
    if (!total) throw new RequestError(404, 'No reviewed failures match this incident');
    const ids = db.prepare(`SELECT c.id FROM reviews r JOIN conversations c
      ON c.id = r.conversation_id ${sql} ORDER BY r.reviewed_at DESC,c.id DESC LIMIT 25`).all(...params);
    return { total, conversations: ids.map(({ id }) => detail(id)) };
  }

  function reviewedCases(filter) {
    const { sql, params } = incidentFilter(filter);
    // Freeze membership before streaming, without retaining full transcripts.
    const ids = db.prepare(`SELECT c.id FROM reviews r JOIN conversations c
      ON c.id = r.conversation_id ${sql} ORDER BY r.reviewed_at DESC,c.id DESC`).all(...params);
    if (!ids.length) throw new RequestError(404, 'No reviewed failures match this incident');
    return ids.values().map(({ id }) => {
      const { channel, promptVersion, messages, review } = detail(id);
      const { evidence, ...decision } = review;
      return { schema: 1, conversationId: id, channel, promptVersion, ...decision,
        evidence: messages.filter(({ index }) => evidence.includes(index)) };
    });
  }

  return { importRecords, detail, demoConversation, saveReview, queue, incidents, metrics, exportIncident, reviewedCases, close: () => db.close() };
}
