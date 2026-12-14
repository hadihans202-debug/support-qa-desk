const $ = (id) => document.getElementById(id);

const VIEWS = { queue: 'Review queue', incidents: 'Incidents', metrics: 'QA metrics' };
const ROLE_LABELS = { user: 'Customer', customer: 'Customer', assistant: 'AI assistant', agent: 'Agent', tool: 'Tool', system: 'System' };
const CONVERSATION_LIMIT = 100;
const IMPORT_LIMIT = 2 * 1024 * 1024;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const rateFormat = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });

const state = { view: 'queue', queue: [], detail: null, detailId: null, queueRequest: null, detailRequest: null };
const evidence = new Set();

function element(tag, text, classes) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (classes) node.className = classes;
  return node;
}

function title(value) {
  if (value === 'sms') return 'SMS';
  return typeof value === 'string' && value ? value[0].toUpperCase() + value.slice(1) : '—';
}

function localDate(value) {
  if (!value) return 'Date unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Date unavailable' : dateFormat.format(date);
}

function labelCount(count, noun, plural = noun + 's') {
  return count + ' ' + (count === 1 ? noun : plural);
}

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data?.error ?? 'The request failed (' + response.status + ').';
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (!data) throw new Error('The server returned an unreadable response.');
  return data;
}

function message(node, content) {
  node.textContent = content ?? '';
  node.hidden = !content;
}

function notify(content, isError = false) {
  const status = $('workspace-status');
  status.classList.toggle('notice-error', isError);
  message(status, content);
}

function tag(text, tone, isCode = false) {
  const classes = ['tag'];
  if (tone) classes.push('tag-' + tone);
  if (isCode) classes.push('tag-code');
  return element('span', text, classes.join(' '));
}

function severityTone(value) {
  if (['critical', 'urgent', 'high'].includes(value)) return 'bad';
  return value === 'medium' ? 'warm' : undefined;
}

function priorityTag(value) {
  if (typeof value === 'number') return tag('Priority ' + value);
  return value && value !== 'normal' ? tag(title(value), severityTone(value)) : null;
}

function openImport() {
  const dialog = $('import-dialog');
  message($('import-error'), '');
  if (!dialog.open) dialog.showModal();
}

function setQueueEmpty(messageText, allowImport = false) {
  const empty = $('queue-empty');
  empty.replaceChildren(element('p', messageText));
  if (allowImport) {
    const button = element('button', 'Import conversations', 'button button-outline');
    button.type = 'button';
    button.addEventListener('click', openImport);
    empty.append(button);
  }
  empty.hidden = false;
}

function drawQueue() {
  const list = $('queue-items');
  list.replaceChildren(...state.queue.map((item) => {
    const row = element('li');
    const button = element('button', undefined, 'queue-item');
    button.type = 'button';
    if (String(item.id) === state.detailId) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => showFromQueue(String(item.id), true));
    const top = element('span', undefined, 'queue-item-top');
    top.append(tag(title(item.channel)));
    const priority = priorityTag(item.priority);
    if (priority) top.append(priority);
    const summary = element('span', item.summary || item.externalId, 'queue-title');
    const bottom = element('span', undefined, 'queue-item-bottom');
    const info = element('span', [item.externalId, item.promptVersion].filter(Boolean).join(' / '));
    const count = element('span', labelCount(item.issueCount ?? 0, 'signal'));
    bottom.append(info, count);
    button.append(top, summary, bottom);
    row.append(button);
    return row;
  }));
}

function showFromQueue(id, focus) {
  const hash = '#queue/' + encodeURIComponent(id);
  if (hash !== location.hash) history.replaceState(null, '', hash);
  void selectConversation(id, { focus });
}

async function loadQueue({ chooseFirst = true } = {}) {
  state.queueRequest?.abort();
  const request = new AbortController();
  state.queueRequest = request;
  const search = new URLSearchParams(new FormData($('queue-filters')));
  if (!search.get('channel')) search.delete('channel');
  search.set('limit', CONVERSATION_LIMIT);
  const status = $('queue-count');
  $('queue-empty').hidden = true;
  status.textContent = 'Loading…';
  try {
    const { items } = await api('/api/queue?' + search, { signal: request.signal });
    if (request.signal.aborted) return;
    state.queue = items;
    drawQueue();
    status.textContent = items.length === CONVERSATION_LIMIT
      ? 'Showing the first ' + CONVERSATION_LIMIT + ' matches'
      : labelCount(items.length, 'conversation');
    if (!items.length) {
      const defaultFilters = search.get('status') === 'open' && !search.has('channel');
      setQueueEmpty(defaultFilters ? 'No conversations are waiting for review.' : 'No conversations match these filters.', defaultFilters);
    } else if (chooseFirst && !state.detailId) {
      await selectConversation(String(items[0].id));
    }
  } catch (error) {
    if (request.signal.aborted) return;
    state.queue = [];
    drawQueue();
    status.textContent = 'Queue unavailable';
    setQueueEmpty(error.message);
  } finally {
    if (state.queueRequest === request) state.queueRequest = null;
  }
}

function clearDetail(instruction = 'Select a conversation to see its transcript and QA signals.') {
  state.detailRequest?.abort();
  state.detailRequest = null;
  state.detail = null;
  state.detailId = null;
  $('detail-content').hidden = true;
  $('detail-title').textContent = 'Conversation review';
  $('detail-tags').replaceChildren();
  message($('detail-id'), '');
  message($('detail-summary'), '');
  message($('detail-empty'), instruction);
}

function showEvidenceCount() {
  $('evidence-count').textContent = evidence.size + ' evidence selected';
}

function buildMessage(entry, review) {
  const role = ROLE_LABELS[entry.role] ?? title(entry.role);
  const wrapper = element('li', undefined, 'message' + (entry.role === 'assistant' ? ' message-assistant' : ''));
  wrapper.id = 'message-' + entry.index;
  wrapper.tabIndex = -1;
  const header = element('div', undefined, 'message-header');
  const description = element('span', undefined, 'message-role');
  description.append(element('span', '#' + entry.index, 'message-index'), document.createTextNode(role));
  header.append(description);
  if (entry.role === 'tool' && entry.toolName) {
    const tool = element('span', entry.toolName, 'message-tool');
    description.append(document.createTextNode(' '), tool);
    if (entry.status) description.append(document.createTextNode(' '), tag(title(entry.status),
      entry.status === 'success' ? 'good' : 'bad'));
  }
  if (review) {
    if (evidence.has(entry.index)) header.append(tag('Evidence', 'good'));
  } else {
    const label = element('label', undefined, 'message-evidence');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.setAttribute('aria-label', 'Select message ' + entry.index + ' as evidence (' + role + ')');
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) evidence.add(entry.index);
      else evidence.delete(entry.index);
      showEvidenceCount();
    });
    label.append(checkbox, document.createTextNode('Evidence'));
    header.append(label);
  }
  wrapper.append(header, element('p', entry.text, 'message-text'));
  return wrapper;
}

function buildSignal(signal) {
  const item = element('li');
  const atMessage = Number.isInteger(signal.messageIndex);
  if (!atMessage) {
    item.textContent = signal.label ?? title(signal.code);
    return item;
  }
  const link = element('button', (signal.label ?? title(signal.code)) + ' · #' + signal.messageIndex, 'signal-link');
  link.type = 'button';
  link.addEventListener('click', () => $('message-' + signal.messageIndex)?.focus());
  item.append(link);
  return item;
}

function renderDetail(detail) {
  state.detail = detail;
  const review = detail.review;
  evidence.clear();
  for (const index of review?.evidence ?? []) evidence.add(index);
  message($('detail-empty'), '');
  message($('detail-id'), detail.externalId);
  $('detail-title').textContent = detail.summary || detail.externalId || 'Conversation review';
  const detailCaption = localDate(detail.createdAt);
  message($('detail-summary'), detailCaption);
  $('detail-tags').replaceChildren(
    tag(title(detail.channel)),
    tag(detail.promptVersion ?? 'Unversioned', undefined, true),
    tag(title(detail.status), detail.status === 'reviewed' ? 'good' : undefined),
  );
  $('signals').replaceChildren(...(detail.signals ?? []).map(buildSignal));
  $('signals-section').hidden = !detail.signals?.length;
  $('messages').replaceChildren(...detail.messages.map((entry) => buildMessage(entry, review)));
  $('audit-history').hidden = !detail.audit?.length;
  $('audit-history').open = false;
  $('audit-events').replaceChildren(...(detail.audit ?? []).map((event) => {
    const item = element('li');
    item.append(element('strong', title(event.action)), element('span', localDate(event.at) + ' · v' + event.version));
    return item;
  }));
  showEvidenceCount();
  $('saved-review').hidden = !review;
  $('review-form').hidden = Boolean(review);
  if (review) {
    $('saved-review-tags').replaceChildren(tag(title(review.outcome), review.outcome === 'pass' ? 'good' : 'bad'));
    if (review.category) $('saved-review-tags').append(tag(title(review.category)));
    if (review.severity) $('saved-review-tags').append(tag(title(review.severity), severityTone(review.severity)));
    message($('saved-review-notes'), review.notes);
    message($('saved-review-time'), 'Reviewed ' + localDate(review.reviewedAt));
  } else {
    $('review-form').reset();
    toggleFailureFields();
  }
  message($('review-error'), '');
  $('detail-content').hidden = false;
}

async function selectConversation(id, { focus = false } = {}) {
  clearDetail('Loading conversation…');
  state.detailId = id;
  drawQueue();
  const request = new AbortController();
  state.detailRequest = request;
  try {
    const detail = await api('/api/conversations/' + encodeURIComponent(id), { signal: request.signal });
    if (request.signal.aborted) return;
    renderDetail(detail);
    if (focus) $('detail-title').focus();
  } catch (error) {
    if (!request.signal.aborted) message($('detail-empty'), error.message);
  } finally {
    if (state.detailRequest === request) state.detailRequest = null;
  }
}

function toggleFailureFields() {
  const form = $('review-form');
  const fail = form.elements.outcome.value === 'fail';
  $('failure-fields').hidden = !fail;
  form.elements.category.required = fail;
  form.elements.severity.required = fail;
  form.elements.notes.required = fail;
}

async function saveDecision(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const detail = state.detail;
  if (!detail || detail.review) return;
  const id = String(detail.id);
  const fields = new FormData(form);
  const outcome = fields.get('outcome');
  const body = {
    version: detail.version,
    outcome,
    notes: fields.get('notes').trim(),
    evidence: [...evidence].sort((a, b) => a - b),
  };
  if (outcome === 'fail') {
    body.category = fields.get('category');
    body.severity = fields.get('severity');
    if (!body.notes || !body.evidence.length) {
      message($('review-error'), 'Add review notes and at least one transcript message when marking a failure.');
      return;
    }
  }
  if (body.evidence.length > 10) {
    message($('review-error'), 'Select up to 10 transcript messages as evidence.');
    return;
  }
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  message($('review-error'), '');
  try {
    const saved = await api('/api/conversations/' + encodeURIComponent(id) + '/review', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (state.detailId === id) renderDetail(saved);
    notify('QA decision saved for ' + detail.externalId + '.');
    if (state.view === 'queue') void loadQueue({ chooseFirst: false });
  } catch (error) {
    if (state.detailId !== id) {
      notify('Could not save the QA decision for ' + detail.externalId + '.', true);
      return;
    }
    message($('review-error'), error.message);
    if (error.status === 409) {
      const reload = element('button', 'Reload conversation', 'button button-outline');
      reload.type = 'button';
      reload.addEventListener('click', () => showFromQueue(id, true));
      $('review-error').append(document.createTextNode(' '), reload);
    }
  } finally {
    submit.disabled = false;
  }
}

async function loadIncidents() {
  const empty = $('incidents-empty');
  const table = $('incidents-table');
  const count = $('incident-count');
  message(empty, '');
  table.hidden = true;
  count.textContent = 'Loading…';
  try {
    const { items } = await api('/api/incidents');
    count.textContent = labelCount(items.length, 'failure group');
    if (!items.length) {
      message(empty, 'A failure group will appear after a conversation is reviewed and marked as failed.');
      return;
    }
    $('incident-rows').replaceChildren(...items.map((incident) => {
      const row = element('tr');
      const category = element('th', title(incident.category));
      category.scope = 'row';
      const severity = element('td');
      severity.append(tag(title(incident.severity), severityTone(incident.severity)));
      const actions = element('div', undefined, 'action-links');
      if (incident.conversationIds?.length) {
        const open = element('a', 'View conversation', 'text-action');
        open.href = '#queue/' + encodeURIComponent(incident.conversationIds[0]);
        actions.append(open);
      }
      const fields = {
        category: incident.category, severity: incident.severity, promptVersion: incident.promptVersion, channel: incident.channel,
      };
      const download = element('a', 'Export Markdown', 'text-action');
      download.href = '/api/incidents/export?' + new URLSearchParams(fields);
      download.download = '';
      const cases = element('a', 'Export JSONL', 'text-action');
      cases.href = '/api/incidents/cases.jsonl?' + new URLSearchParams(fields);
      cases.download = '';
      cases.title = 'All reviewed failures in this group, with cited messages only';
      actions.append(download, cases);
      const actionCell = element('td');
      actionCell.append(actions);
      row.append(category, severity, element('td', incident.promptVersion), element('td', title(incident.channel)),
        element('td', incident.count), element('td', localDate(incident.latestAt)), actionCell);
      return row;
    }));
    table.hidden = false;
  } catch (error) {
    count.textContent = 'Incidents unavailable';
    message(empty, error.message);
  }
}

async function loadMetrics() {
  const cards = $('metric-cards');
  const table = $('metrics-table');
  const empty = $('metrics-empty');
  cards.hidden = true;
  table.hidden = true;
  message(empty, 'Loading metrics…');
  try {
    const { rows } = await api('/api/metrics');
    if (!rows.length) {
      message(empty, 'Import conversations to start tracking review coverage.');
      return;
    }
    const totals = rows.reduce((result, row) => ({
      reviewed: result.reviewed + row.reviewed,
      failed: result.failed + row.failed,
      imported: result.imported + (row.total ?? row.reviewed),
    }), { reviewed: 0, failed: 0, imported: 0 });
    const ratio = (count, denominator) => denominator ? rateFormat.format(count / denominator) : '—';
    cards.replaceChildren(...[
      ['Reviewed conversations', totals.reviewed + ' / ' + totals.imported],
      ['Review coverage', ratio(totals.reviewed, totals.imported)],
      ['Failure rate', ratio(totals.failed, totals.reviewed)],
    ].map(([caption, value]) => {
      const card = element('div', undefined, 'metric-card');
      card.append(element('p', caption), element('strong', value));
      return card;
    }));
    $('metric-rows').replaceChildren(...rows.map((entry) => {
      const row = element('tr');
      const version = element('th', entry.promptVersion);
      version.scope = 'row';
      const rate = element('td');
      if (typeof entry.rate === 'number') {
        const progress = document.createElement('progress');
        progress.max = 1;
        progress.value = entry.rate;
        progress.className = 'rate-bar';
        progress.setAttribute('aria-hidden', 'true');
        rate.append(progress, document.createTextNode(rateFormat.format(entry.rate)));
      } else {
        rate.textContent = 'No reviews';
      }
      row.append(version, element('td', title(entry.channel)), element('td', entry.reviewed), element('td', entry.failed), rate);
      return row;
    }));
    cards.hidden = false;
    table.hidden = false;
    message(empty, '');
  } catch (error) {
    message(empty, error.message);
  }
}

function readRoute() {
  const [view, raw] = location.hash.slice(1).split('/');
  if (!Object.hasOwn(VIEWS, view)) return { view: 'queue', id: null };
  let id = null;
  if (view === 'queue' && raw) {
    try { id = decodeURIComponent(raw); }
    catch { id = null; }
  }
  return { view, id };
}

function activateView() {
  const { view, id } = readRoute();
  const changed = state.view !== view;
  state.view = view;
  for (const name of Object.keys(VIEWS)) $('view-' + name).hidden = name !== view;
  for (const link of document.querySelectorAll('[data-view]')) {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('breadcrumb').textContent = 'Workspace / ' + VIEWS[view];
  document.title = VIEWS[view] + ' · Support QA Desk';
  if (changed) {
    notify('');
    $('view-' + view).querySelector('h1').setAttribute('tabindex', '-1');
    $('view-' + view).querySelector('h1').focus();
  }
  if (view === 'queue') {
    if (id && id !== state.detailId) void selectConversation(id, { focus: changed });
    else if (!id && !state.detailId) clearDetail();
    void loadQueue({ chooseFirst: !id });
    return;
  }
  state.queueRequest?.abort();
  state.detailRequest?.abort();
  if (state.detailRequest) state.detailId = null;
  if (view === 'incidents') void loadIncidents();
  else void loadMetrics();
}

async function readImportFile() {
  const file = $('import-file').files[0];
  if (!file) return;
  if (file.size > IMPORT_LIMIT) {
    message($('import-error'), 'Choose a file smaller than 2 MB.');
    return;
  }
  try {
    $('import-data').value = await file.text();
    message($('import-error'), '');
  } catch {
    message($('import-error'), 'Could not read the selected file.');
  }
}

async function loadSample(event) {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch('/sample.jsonl');
    if (!response.ok) throw new Error('Demo data is unavailable.');
    $('import-data').value = await response.text();
    $('import-data').focus();
    message($('import-error'), '');
  } catch (error) {
    message($('import-error'), error.message);
  } finally {
    button.disabled = false;
  }
}

async function importConversations(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  message($('import-error'), '');
  try {
    const result = await api('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: $('import-data').value,
    });
    $('import-dialog').close();
    form.reset();
    $('queue-filters').reset();
    history.replaceState(null, '', '#queue');
    clearDetail();
    activateView();
    const duplicateText = result.duplicates ? ' ' + labelCount(result.duplicates, 'duplicate') + ' skipped.' : '';
    notify(labelCount(result.imported, 'conversation') + ' imported.' + duplicateText);
  } catch (error) {
    message($('import-error'), error.message);
  } finally {
    submit.disabled = false;
  }
}

$('open-import').addEventListener('click', openImport);
$('close-import').addEventListener('click', () => $('import-dialog').close());
$('load-sample').addEventListener('click', loadSample);
$('import-file').addEventListener('change', readImportFile);
$('import-form').addEventListener('submit', importConversations);
$('queue-filters').addEventListener('submit', (event) => event.preventDefault());
$('queue-filters').addEventListener('change', () => {
  history.replaceState(null, '', '#queue');
  clearDetail();
  void loadQueue();
});
$('refresh-queue').addEventListener('click', () => void loadQueue());
$('review-form').addEventListener('change', toggleFailureFields);
$('review-form').addEventListener('submit', saveDecision);
window.addEventListener('hashchange', activateView);
activateView();
