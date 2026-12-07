'use strict';

const demoAccount = '00000000-0000-4000-8000-000000000001';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const limit = 8;
const date = new Intl.DateTimeFormat(undefined, {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit',
});
const number = new Intl.NumberFormat();
const get = (id) => document.getElementById(id);
const showNumber = (value) => value === null || value === undefined ? '—' : number.format(value);
const showDate = (time) => time ? date.format(new Date(time)) : '—';
const labelFor = (status) => status.toLowerCase().replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase());
const terminal = (status) => ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED'].includes(status);
const newPage = () => ({ cursors: [null], index: 0, next: null, items: [], error: '', loaded: false });
const state = {
  account: readAccount(), accountRevision: 0, view: 'actions', actionId: null, actionStatus: '',
  page: { actions: newPage(), logs: newPage(), contacts: newPage() },
  checkedContacts: new Set(), versions: new Map(), formAttempt: null, submitting: false,
};

function readAccount() {
  try {
    const saved = localStorage.getItem('shipmnts.demoAccount') ?? '';
    if (uuid.test(saved)) return saved;
  } catch {
    // The demo still works when browser storage is blocked.
  }
  return demoAccount;
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

const cell = (value, className) => node('td', className, value);

function badge(status) {
  return node('span', 'badge ' + status.toLowerCase(), labelFor(status));
}

function bar(value, name, className = '') {
  const element = node('progress', 'progress ' + className);
  element.max = 100;
  element.value = value ?? 0;
  element.setAttribute('aria-label', name);
  return element;
}

function begin(key) {
  const version = (state.versions.get(key) ?? 0) + 1;
  state.versions.set(key, version);
  const accountRevision = state.accountRevision;
  return () => state.accountRevision === accountRevision && state.versions.get(key) === version;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    signal: AbortSignal.timeout(8000),
    headers: { 'x-account-id': state.account, ...options.headers },
    cache: 'no-store',
  });
  if (response.ok) return response.json();
  const payload = await response.json().catch(() => ({}));
  const reason = {
    400: 'The API rejected the request. Check the fields and try again.',
    404: 'This account or action was not found.',
    409: 'This request key was already used for different changes.',
    503: 'The database is temporarily unavailable.',
  }[response.status] ?? 'The API returned HTTP ' + response.status + '.';
  const fields = (payload.fields ?? []).map((field) => field.path).filter(Boolean);
  throw new Error(fields.length ? reason + ' Fields: ' + fields.join(', ') : reason);
}

function setNotice(id, message, error = false) {
  const notice = get(id);
  notice.textContent = message;
  notice.classList.toggle('error', error);
  notice.hidden = !message;
}

function setService(name, connected, up = 'Online') {
  const status = get('health-' + name);
  status.textContent = connected === null ? 'Unknown' : connected ? up : 'Offline';
  status.className = 'service ' + (connected === null ? '' : connected ? 'online' : 'offline');
}

function clearOverview(message) {
  for (const id of ['active', 'scheduled', 'completed', 'errors']) get('metric-' + id).textContent = '—';
  get('quota-usage').textContent = '—';
  get('quota-bar').value = 0;
  get('quota-hint').textContent = message;
}

async function overview() {
  const current = begin('overview');
  const [health, monitor] = await Promise.allSettled([
    fetch('/health', { signal: AbortSignal.timeout(5000), cache: 'no-store' }),
    api('/dashboard/monitor'),
  ]);
  if (!current()) return;
  const reachable = health.status === 'fulfilled';
  const ready = reachable && health.value.ok;
  setService('api', reachable, 'Reachable');
  setService('postgres', reachable ? ready : null);
  const sync = get('sync-label');
  sync.className = 'sync ' + (ready ? 'online' : 'offline');
  sync.lastElementChild.textContent = ready ? 'Live · auto-refresh' : reachable ? 'Database unavailable' : 'API unreachable';
  if (monitor.status !== 'fulfilled') {
    setService('redis', null);
    clearOverview('Quota data is temporarily unavailable.');
    return;
  }
  const { counts, quota, services } = monitor.value;
  setService('redis', services.redis);
  const count = (status) => counts[status] ?? 0;
  get('metric-active').textContent = showNumber(count('QUEUED') + count('PREPARING') + count('PROCESSING'));
  get('metric-scheduled').textContent = showNumber(count('SCHEDULED'));
  get('metric-completed').textContent = showNumber(count('COMPLETED'));
  get('metric-errors').textContent = showNumber(count('FAILED') + count('COMPLETED_WITH_ERRORS'));
  get('quota-usage').textContent = showNumber(quota.used) + ' / ' + showNumber(quota.limit);
  get('quota-bar').value = Math.min(100, quota.used / quota.limit * 100);
  const window = number.format(quota.windowMs / 1000) + 's rolling window';
  get('quota-hint').textContent = window + (quota.nextExpiryAt ? ' · Next release ' + showDate(quota.nextExpiryAt) : '');
}

function pagePath(name) {
  const page = state.page[name];
  const query = new URLSearchParams({ limit: String(limit) });
  const cursor = page.cursors[page.index];
  if (cursor) query.set('cursor', cursor);
  if (name === 'contacts') return '/contacts?' + query;
  const status = get(name === 'actions' ? 'action-status' : 'log-status').value;
  if (status) query.set('status', status);
  if (name === 'actions') return '/bulk-actions?' + query;
  return '/bulk-actions/' + state.actionId + '/logs?' + query;
}

const pageIds = {
  actions: ['action-rows', 'action-page-label'],
  logs: ['log-rows', 'log-page-label'],
  contacts: ['contact-rows', 'contact-page-label'],
};

async function loadPage(name) {
  const current = begin(name);
  const page = state.page[name];
  if (name === 'logs' && !state.actionId) {
    renderPage(name);
    return;
  }
  try {
    const result = await api(pagePath(name));
    if (!current()) return;
    Object.assign(page, { items: result.items, next: result.nextCursor, error: '', loaded: true });
  } catch (error) {
    if (!current()) return;
    Object.assign(page, { error: error.message, loaded: true });
  }
  renderPage(name);
  if (name === 'actions' && !state.actionId && page.items.length) selectAction(page.items[0].id);
}

function movePage(name, direction) {
  const page = state.page[name];
  if (direction > 0 && page.next) page.cursors[page.index + 1] = page.next;
  else if (direction > 0 || page.index === 0) return;
  page.index += direction;
  page.items = [];
  page.next = null;
  page.error = '';
  page.loaded = false;
  renderPage(name);
  void loadPage(name);
}

function renderPage(name) {
  const page = state.page[name];
  const [tableId, labelId] = pageIds[name];
  const table = get(tableId);
  const focused = table.contains(document.activeElement) ? document.activeElement.dataset.rowFocus : undefined;
  const items = page.items;
  const empty = page.error || (name === 'logs' && !state.actionId ? 'Select an action to view its entity logs.'
    : !page.loaded ? 'Loading…' : name === 'actions' ? 'No actions match this filter.'
      : name === 'logs' ? 'No outcomes match this filter yet.' : 'No contacts found in this account.');
  const signature = JSON.stringify([items, empty, state.actionId, name === 'contacts' ? [...state.checkedContacts] : null]);
  if (table.dataset.signature !== signature) {
    const render = { actions: actionRow, logs: logRow, contacts: contactRow }[name];
    if (items.length && !page.error) table.replaceChildren(...items.map(render));
    else {
      const row = node('tr');
      const content = cell(empty, 'empty-row');
      content.colSpan = name === 'contacts' ? 5 : 4;
      row.append(content);
      table.replaceChildren(row);
    }
    table.dataset.signature = signature;
    if (focused) [...table.querySelectorAll('[data-row-focus]')].find((row) => row.dataset.rowFocus === focused)?.focus();
  }
  get(labelId).textContent = page.error ? 'Could not load this page'
    : page.loaded ? 'Page ' + (page.index + 1) + ' · ' + items.length + ' shown'
      : name === 'logs' && !state.actionId ? 'Select an action' : 'Loading…';
  get(name + '-prev').disabled = page.index === 0;
  get(name + '-next').disabled = !page.next || Boolean(page.error);
  if (name === 'contacts') updateSelectedControls();
}

function actionRow(action) {
  const active = action.id === state.actionId;
  const row = node('tr', 'action-row' + (active ? ' selected' : ''));
  row.dataset.action = action.id;
  const open = node('button', 'row-open', action.entity === 'contact' && action.action === 'update'
    ? 'Contact update' : labelFor(action.entity) + ' ' + action.action);
  open.type = 'button';
  open.dataset.rowFocus = action.id;
  if (active) open.setAttribute('aria-current', 'true');
  const nameCell = cell();
  nameCell.append(open, node('small', 'row-subtitle mono', action.id.slice(0, 8)));
  const status = cell();
  status.append(badge(action.status));
  const progress = cell();
  const value = node('div', 'row-progress');
  value.append(bar(action.progress, 'Action progress'), node('span', '', action.progress === null ? '—' : action.progress + '%'));
  progress.append(value);
  row.append(nameCell, status, progress, cell(showDate(action.createdAt), 'muted nowrap'));
  return row;
}

function logRow(item) {
  const row = node('tr');
  const status = cell();
  status.append(badge(item.status));
  row.append(cell(item.entityId, 'mono'), status, cell(item.errorCode ?? '—', 'mono'), cell(showDate(item.processedAt), 'muted nowrap'));
  return row;
}

function contactRow(contact) {
  const row = node('tr');
  const box = node('input');
  box.type = 'checkbox';
  box.dataset.contact = contact.id;
  box.dataset.rowFocus = contact.id;
  box.checked = state.checkedContacts.has(contact.id);
  box.setAttribute('aria-label', 'Select ' + contact.name);
  const selected = cell();
  selected.append(box);
  const name = cell();
  name.append(node('strong', '', contact.name), node('small', 'row-subtitle mono', contact.id));
  const status = cell();
  status.append(badge(contact.status));
  row.append(selected, name, cell(contact.email ?? '—'), cell(contact.age), status);
  return row;
}

function updateSelectedControls() {
  const items = state.page.contacts.error ? [] : state.page.contacts.items;
  const picked = items.filter((item) => state.checkedContacts.has(item.id)).length;
  get('select-page').disabled = items.length === 0;
  get('select-page').checked = items.length > 0 && picked === items.length;
  get('select-page').indeterminate = picked > 0 && picked < items.length;
  get('update-selected').disabled = state.checkedContacts.size === 0;
  get('clear-selection').disabled = state.checkedContacts.size === 0;
  get('selection-tally').textContent = showNumber(state.checkedContacts.size);
}

function dataList(entries) {
  const list = node('dl', 'detail-data');
  for (const [name, value] of entries) {
    const pair = node('div');
    pair.append(node('dt', '', name), node('dd', '', value));
    list.append(pair);
  }
  return list;
}

async function loadDetail() {
  if (!state.actionId) return;
  const id = state.actionId;
  const current = begin('detail');
  const [details, batches] = await Promise.allSettled([
    api('/bulk-actions/' + id),
    api('/dashboard/actions/' + id + '/batches'),
  ]);
  if (!current() || state.actionId !== id) return;
  const target = get('detail-content');
  if (details.status !== 'fulfilled') {
    target.replaceChildren(node('p', 'empty-detail', details.reason.message));
    return;
  }
  const action = details.value;
  if (terminal(action.status) && !terminal(state.actionStatus)) {
    void loadPage('logs');
    void loadPage('actions');
    void overview();
  }
  state.actionStatus = action.status;
  renderDetail(target, action, batches.status === 'fulfilled' ? batches.value : null);
}

function renderDetail(target, action, batches) {
  const status = node('div', 'detail-status');
  status.append(badge(action.status), node('strong', 'progress-number', action.progress === null ? '—' : action.progress + '%'));
  const outcomes = node('div', 'outcome-grid');
  for (const result of ['success', 'failed', 'skipped']) {
    const block = node('div', 'outcome outcome-' + result);
    block.append(node('span', '', labelFor(result)), node('strong', '', showNumber(action[result])));
    outcomes.append(block);
  }
  const list = [['Created', showDate(action.createdAt)]];
  for (const [heading, field] of [['Scheduled', 'scheduledAt'], ['Started', 'startedAt'], ['Snapshot ready', 'preparedAt'], ['Finished', 'finishedAt']]) {
    if (action[field]) list.push([heading, showDate(action[field])]);
  }
  if (action.preparedAt) {
    const end = action.finishedAt ? Date.parse(action.finishedAt) : Date.now();
    const seconds = Math.max(0, (end - Date.parse(action.preparedAt)) / 1000);
    const elapsed = seconds >= 60 ? Math.floor(seconds / 60) + 'm ' + Math.floor(seconds % 60) + 's' : seconds.toFixed(2) + 's';
    list.push(['Processing time', elapsed]);
    if (action.processed && seconds > 0) list.push(['Avg. processing rate', showNumber(Math.round(action.processed / seconds)) + ' contacts/s']);
  }
  const progressLabel = action.total === null
    ? action.status === 'FAILED' ? 'Selection was not finalized' : 'Selection total appears after preparation'
    : showNumber(action.processed) + ' of ' + showNumber(action.total) + ' processed · ' + showNumber(action.remaining) + ' remaining';
  const batchRows = batches ? [
    ['Finished', showNumber(batches.finished) + ' / ' + showNumber(batches.total)],
    ['Claimed', showNumber(batches.leased)],
    ['Waiting', showNumber(batches.waiting)],
    ['Deferred', showNumber(batches.delayed)],
    ['Retry attempts', showNumber(batches.retries)],
  ] : null;
  target.replaceChildren(
    status, bar(action.progress, 'Selected action progress', 'detail-progress'),
    node('p', 'progress-label', progressLabel), outcomes, node('h3', 'detail-subhead', 'Batches'),
    batchRows ? dataList(batchRows) : node('p', 'progress-label', 'Batch diagnostics unavailable.'),
    node('h3', 'detail-subhead', 'Timeline'), dataList(list),
  );
  if (action.deduplicateByEmail) target.append(node('p', 'progress-label', 'Email deduplication enabled'));
  if (action.errorCode) target.append(node('p', 'notice error', action.errorCode));
}

function selectAction(id) {
  if (!uuid.test(id) || state.actionId === id) return;
  state.actionId = id;
  state.actionStatus = '';
  state.page.logs = newPage();
  get('detail-id').textContent = id;
  get('detail-content').replaceChildren(node('p', 'empty-detail', 'Loading run details…'));
  get('copy-id').disabled = false;
  get('log-status').disabled = false;
  get('log-status').value = '';
  get('log-caption').textContent = 'Outcomes for action ' + id.slice(0, 8);
  renderPage('actions');
  renderPage('logs');
  void loadDetail();
  void loadPage('logs');
}

function setView(view, actionId) {
  state.view = view;
  for (const nav of document.querySelectorAll('[data-view]')) {
    const active = nav.dataset.view === view;
    nav.classList.toggle('active', active);
    if (active) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
  get('actions-view').hidden = view !== 'actions';
  get('contacts-view').hidden = view !== 'contacts';
  get('breadcrumb').lastChild.textContent = view === 'actions' ? ' Bulk actions' : ' Contacts';
  if (view === 'contacts') void loadPage('contacts');
  else {
    void loadPage('actions');
    if (actionId) selectAction(actionId);
    else {
      void loadDetail();
      void loadPage('logs');
    }
  }
}

function switchAccount(account) {
  get('account-label').textContent = account === demoAccount ? 'Demo account' : account.slice(0, 8);
  get('account-open').title = account;
  if (state.account !== account) {
    state.account = account;
    state.accountRevision++;
    state.actionId = null;
    state.actionStatus = '';
    state.page = { actions: newPage(), logs: newPage(), contacts: newPage() };
    state.checkedContacts.clear();
    get('detail-id').textContent = 'Select an action';
    get('detail-content').replaceChildren(node('p', 'empty-detail', 'Select a row to monitor its progress and outcomes.'));
    get('copy-id').disabled = true;
    get('log-status').disabled = true;
    get('log-caption').textContent = 'Select an action to inspect individual outcomes.';
    get('action-status').value = '';
    clearOverview('Loading account quota…');
    setNotice('page-alert', '');
    try { localStorage.setItem('shipmnts.demoAccount', account); } catch { /* optional preference */ }
  }
  for (const name of Object.keys(state.page)) renderPage(name);
  setView(state.view);
  void overview();
}

function showSelectionMethod() {
  const explicit = get('selection-method').value === 'ids';
  get('filter-fields').hidden = explicit;
  for (const id of ['filter-status', 'filter-min', 'filter-max']) get(id).disabled = explicit;
  get('ids-field').hidden = !explicit;
  get('contact-ids').disabled = !explicit;
  get('all-warning').hidden = explicit || Boolean(get('filter-status').value || get('filter-min').value || get('filter-max').value);
}

function openForm(useSelected = false) {
  get('action-form').reset();
  get('new-email').disabled = false;
  setNotice('form-error', '');
  state.formAttempt = null;
  if (useSelected) {
    get('selection-method').value = 'ids';
    get('contact-ids').value = [...state.checkedContacts].join('\n');
  }
  showSelectionMethod();
  get('action-dialog').showModal();
}

function requestBody() {
  const ids = [...new Set(get('contact-ids').value.trim().toLowerCase().split(/[\s,]+/).filter(Boolean))].sort();
  const filter = {};
  if (get('filter-status').value) filter.status = get('filter-status').value;
  if (get('filter-min').value) filter.minAge = get('filter-min').valueAsNumber;
  if (get('filter-max').value) filter.maxAge = get('filter-max').valueAsNumber;
  const explicit = get('selection-method').value === 'ids';
  if (explicit && (ids.length === 0 || ids.length > 2000 || ids.some((id) => !uuid.test(id)))) {
    throw new Error('Enter 1–2,000 valid contact IDs.');
  }
  if (!explicit && filter.minAge > filter.maxAge) throw new Error('Minimum age must be at most the maximum age.');
  const changes = {};
  if (get('new-name').value.trim()) changes.name = get('new-name').value.trim();
  if (get('clear-email').checked) changes.email = null;
  else if (get('new-email').value.trim()) changes.email = get('new-email').value.trim();
  if (get('new-age').value) changes.age = get('new-age').valueAsNumber;
  if (get('new-status').value) changes.status = get('new-status').value;
  if (Object.keys(changes).length === 0) throw new Error('Choose at least one field to change.');
  const scheduledFor = get('scheduled-for').value;
  return {
    entity: 'contact', action: 'update', selection: explicit ? { ids } : { filter },
    changes, deduplicateByEmail: get('dedupe').checked,
    ...(scheduledFor ? { scheduledAt: new Date(scheduledFor).toISOString() } : {}),
  };
}

async function submitAction(event) {
  event.preventDefault();
  if (state.submitting) return;
  const button = get('submit-action');
  state.submitting = true;
  button.disabled = true;
  setNotice('form-error', '');
  try {
    const body = JSON.stringify(requestBody());
    if (state.formAttempt?.body !== body) state.formAttempt = { body, key: crypto.randomUUID() };
    const action = await api('/bulk-actions', {
      method: 'POST', body, headers: { 'content-type': 'application/json', 'idempotency-key': state.formAttempt.key },
    });
    get('action-dialog').close();
    setNotice('page-alert', action.status === 'SCHEDULED' ? 'Bulk update scheduled.' : 'Bulk update accepted.');
    state.page.actions = newPage();
    get('action-status').value = '';
    setView('actions', action.id);
    void overview();
  } catch (error) {
    setNotice('form-error', error.message, true);
  } finally {
    state.submitting = false;
    button.disabled = false;
  }
}

for (const nav of document.querySelectorAll('[data-view]')) {
  nav.addEventListener('click', () => setView(nav.dataset.view));
}
for (const close of document.querySelectorAll('[data-close]')) {
  close.addEventListener('click', () => {
    if (!state.submitting) get(close.dataset.close).close();
  });
}
for (const name of Object.keys(state.page)) {
  get(name + '-prev').addEventListener('click', () => movePage(name, -1));
  get(name + '-next').addEventListener('click', () => movePage(name, 1));
}
for (const name of ['actions', 'logs']) {
  get(name === 'actions' ? 'action-status' : 'log-status').addEventListener('change', () => {
    state.page[name] = newPage();
    renderPage(name);
    void loadPage(name);
  });
}
get('action-rows').addEventListener('click', (event) => {
  const row = event.target.closest('tr[data-action]');
  if (!row) return;
  selectAction(row.dataset.action);
  if (matchMedia('(max-width: 900px)').matches) get('detail-title').scrollIntoView({ block: 'start' });
});
get('contact-rows').addEventListener('change', (event) => {
  const { contact } = event.target.dataset;
  if (!contact) return;
  if (!event.target.checked) state.checkedContacts.delete(contact);
  else if (state.checkedContacts.size < 2000) state.checkedContacts.add(contact);
  else {
    event.target.checked = false;
    setNotice('page-alert', 'Select up to 2,000 contacts per update.', true);
  }
  renderPage('contacts');
});
get('select-page').addEventListener('change', (event) => {
  for (const { id } of state.page.contacts.items) {
    if (!event.target.checked) state.checkedContacts.delete(id);
    else if (state.checkedContacts.size < 2000) state.checkedContacts.add(id);
  }
  renderPage('contacts');
});
get('clear-selection').addEventListener('click', () => {
  state.checkedContacts.clear();
  renderPage('contacts');
});
get('refresh-contacts').addEventListener('click', () => void loadPage('contacts'));
get('refresh-actions').addEventListener('click', () => {
  void overview();
  void loadPage('actions');
  void loadDetail();
  void loadPage('logs');
});
get('copy-id').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(state.actionId);
    setNotice('page-alert', 'Action ID copied.');
  } catch {
    setNotice('page-alert', 'Select and copy the ID shown in run details.', true);
  }
});
get('account-open').addEventListener('click', () => {
  get('account-input').value = state.account;
  get('account-dialog').showModal();
});
get('account-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!uuid.test(get('account-input').value)) return;
  get('account-dialog').close();
  switchAccount(get('account-input').value.toLowerCase());
});
get('reset-account').addEventListener('click', () => { get('account-input').value = demoAccount; });
get('new-action').addEventListener('click', () => openForm());
get('update-selected').addEventListener('click', () => openForm(true));
get('action-form').addEventListener('submit', submitAction);
get('action-dialog').addEventListener('cancel', (event) => { if (state.submitting) event.preventDefault(); });
for (const id of ['selection-method', 'filter-status', 'filter-min', 'filter-max']) {
  get(id).addEventListener('input', showSelectionMethod);
}
get('clear-email').addEventListener('change', (event) => { get('new-email').disabled = event.target.checked; });
get('schedule-zone').textContent = '(' + Intl.DateTimeFormat().resolvedOptions().timeZone + ')';

switchAccount(state.account);
let polling = false;
setInterval(async () => {
  if (polling || document.hidden) return;
  polling = true;
  try {
    const updates = [overview()];
    if (state.view === 'actions') {
      updates.push(loadPage('actions'));
      if (state.actionId && !terminal(state.actionStatus)) {
        updates.push(loadDetail());
        if (state.page.logs.index === 0) updates.push(loadPage('logs'));
      }
    }
    await Promise.allSettled(updates);
  } finally {
    polling = false;
  }
}, 3000);
