import { createHash } from 'node:crypto';
import { RequestError } from './errors.mjs';

export const channels = ['chat', 'voice', 'sms'];
export const categories = ['accuracy', 'policy', 'handoff', 'tooling', 'other'];
export const severities = ['low', 'medium', 'high', 'critical'];
const roles = ['customer', 'assistant', 'human', 'tool'];
const slug = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/;
const toolStatuses = ['success', 'error', 'pending'];

const patterns = [
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]'],
  [/(?<![\w-])\+?\d(?:[\s().-]*\d){7,18}(?![\w-])/g, '[number]'],
];
const blockedControls = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function redact(text) {
  let result = text.replace(blockedControls, '');
  for (const [pattern, replacement] of patterns) result = result.replace(pattern, replacement);
  return result;
}

function fingerprint(source, externalId) {
  return createHash('sha256').update(JSON.stringify([source, externalId])).digest('hex');
}

function date(value) {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  const canonical = parsed.toISOString();
  return value === canonical || value === canonical.replace('.000Z', 'Z') ? canonical : null;
}

const isSlug = (value) => typeof value === 'string' && slug.test(value);
const isText = (value, max) => typeof value === 'string' && value.length <= max && !!value.trim();

export function intake(record) {
  if (!record || !isSlug(record.source) || !isSlug(record.externalId) || !channels.includes(record.channel) ||
      !isSlug(record.promptVersion) || !date(record.createdAt) || !Array.isArray(record.messages) ||
      record.messages.length < 2 || record.messages.length > 150) {
    throw new Error('Provide source, externalId, channel, promptVersion, UTC createdAt, and 2–150 messages');
  }
  const messages = record.messages.map((message, index) => {
    if (!message || !roles.includes(message.role) || !isText(message.text, 8000)) {
      throw new Error('Invalid role or text at message ' + (index + 1));
    }
    const text = redact(message.text.trim());
    if (!text.trim()) throw new Error('Blank text at message ' + (index + 1));
    const clean = { index: index + 1, role: message.role, text };
    if (message.role === 'tool') {
      if (!isSlug(message.toolName) || !toolStatuses.includes(message.status)) {
        throw new Error('Tool message ' + (index + 1) + ' requires a toolName and status');
      }
      clean.toolName = redact(message.toolName);
      clean.status = message.status;
    }
    return clean;
  });
  if (!messages.some(({ role }) => role === 'customer') || !messages.some(({ role }) => role === 'assistant')) {
    throw new Error('Include at least one customer message and one assistant message');
  }
  const summary = messages.find(({ role }) => role === 'customer').text.replace(/\s+/g, ' ').slice(0, 160);
  return {
    key: fingerprint(record.source, record.externalId),
    source: redact(record.source),
    externalId: redact(record.externalId),
    channel: record.channel,
    promptVersion: redact(record.promptVersion),
    createdAt: date(record.createdAt),
    summary,
    messages,
    ...spot(messages),
  };
}

export function parseJsonl(text) {
  const records = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    if (records.length >= 500) throw new RequestError(413, 'Import up to 500 conversations per file');
    try {
      records.push(intake(JSON.parse(line)));
    } catch (error) {
      const reason = error instanceof SyntaxError ? 'Invalid JSON' : error.message;
      throw new RequestError(422, 'Line ' + (index + 1) + ': ' + reason);
    }
  }
  if (!records.length) throw new RequestError(422, 'Import at least one JSONL record');
  return records;
}

const lookup = new Map([
  ['failed_tool', { label: 'Failed tool call', weight: 2 }],
  ['missing_handoff', { label: 'Requested a person without a recorded handoff', weight: 3 }],
  ['unconfirmed_refund', { label: 'Refund completion claimed without a successful refund tool', weight: 4 }],
  ['repeat_reply', { label: 'Assistant repeated a prior reply', weight: 1 }],
]);
const handoffRequest = /\b(?:(?:speak|talk|connect|transfer)\s+(?:me\s+)?(?:to|with)\s+(?:a\s+)?(?:real\s+)?(?:human|person|agent|supervisor)|human agent|want (?:a|an) (?:human|person|agent|supervisor))\b/i;
const refundClaim = /\b(?:(?:have |already )?(?:issued|processed|completed) (?:your|the|a) refund|(?:your|the) refund (?:has been|was|is) (?:issued|processed|completed))\b/i;

export function spot(messages) {
  const signals = [];
  const replies = new Set();
  let successfulRefund = false;
  let unansweredHandoff;
  const add = (code, messageIndex) => signals.push({ code, messageIndex, label: lookup.get(code).label });
  for (const message of messages) {
    const { index, role, text, status, toolName } = message;
    if (role === 'customer' && handoffRequest.test(text)) unansweredHandoff = index;
    if (role === 'human') unansweredHandoff = undefined;
    if (role === 'tool') {
      if (status === 'error') add('failed_tool', index);
      if (status === 'success' && /^(handoff|transfer_to_agent)$/.test(toolName)) unansweredHandoff = undefined;
      if (/^(issue_refund|refund_payment)$/.test(toolName)) successfulRefund = status === 'success';
    }
    if (role === 'assistant') {
      if (!successfulRefund && refundClaim.test(text)) add('unconfirmed_refund', index);
      const comparable = text.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
      if (comparable.length >= 20 && replies.has(comparable)) add('repeat_reply', index);
      replies.add(comparable);
    }
  }
  if (unansweredHandoff !== undefined) add('missing_handoff', unansweredHandoff);
  const score = [...new Set(signals.map(({ code }) => code))].reduce((sum, code) => sum + lookup.get(code).weight, 0);
  return { signals, priority: score >= 4 ? 'high' : score > 0 ? 'medium' : 'routine' };
}

export function reviewInput(body, messages) {
  if (!body || !Number.isSafeInteger(body.version) || body.version < 1 ||
      !['pass', 'fail'].includes(body.outcome) || !Array.isArray(body.evidence) ||
      body.evidence.length > 10 || !body.evidence.every((index) => Number.isInteger(index) && index >= 1 && index <= messages.length) ||
      (body.notes !== undefined && (typeof body.notes !== 'string' || body.notes.length > 3000))) {
    throw new RequestError(422, 'Provide a valid verdict, version, and up to 10 transcript message numbers');
  }
  const notes = redact(body.notes?.trim() ?? '');
  const evidence = [...new Set(body.evidence)].sort((a, b) => a - b);
  if (body.outcome === 'fail' &&
      (!categories.includes(body.category) || !severities.includes(body.severity) || !notes.trim() || !evidence.length)) {
    throw new RequestError(422, 'A failure needs a category, severity, explanation, and transcript evidence');
  }
  return {
    version: body.version, outcome: body.outcome, notes, evidence,
    category: body.outcome === 'fail' ? body.category : null,
    severity: body.outcome === 'fail' ? body.severity : null,
  };
}
