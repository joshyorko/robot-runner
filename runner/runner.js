'use strict';
const $ = id => document.getElementById(id);
const key = location.hash.slice(1) || sessionStorage.getItem('runner');
if (key) {
  sessionStorage.setItem('runner', key);
  history.replaceState(null, '', '/');
}

let active = false, run = '', cursor = 0, stream;
let rows = [], following = true;
const error = e => $('error').textContent = e.message;

async function request(path, body) {
  const upload = body instanceof File;
  const res = await fetch('/' + path, {
    method: body ? 'POST' : 'GET',
    headers: {'Content-Type': upload ? 'application/octet-stream' : 'application/json', 'X-Runner-Key': key},
    body: upload ? body : body && JSON.stringify(body),
    signal: path.startsWith('stream') ? stream.signal : undefined
  });
  if (res.status === 403) throw Error('Open the link printed by RCC to reconnect.');
  if (!res.ok) {
    const {detail} = await res.json();
    throw Error(typeof detail === 'string' ? detail : 'Check the selected task and its inputs.');
  }
  return res;
}

function element(tag, text, style) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (style) node.className = style;
  return node;
}

function filterRobots() {
  const query = $('search').value.trim().toLowerCase();
  let count = 0;
  for (const card of $('robots').children) {
    card.hidden = !card.textContent.toLowerCase().includes(query);
    if (!card.hidden) count++;
    if (query && card.querySelector('.devTasks').textContent.toLowerCase().includes(query))
      card.querySelector('details').open = true;
  }
  $('total').textContent = count;
}

function library(data) {
  $('error').textContent = '';
  $('skipped').textContent = data.skipped.length ? 'Could not read tasks in ' + data.skipped.join(', ') :
    !data.robots.length ?
      'Your library is empty. Select Add robot to get started.' : '';
  $('robots').replaceChildren();
  for (const item of data.robots) {
    const card = $('card').content.firstElementChild.cloneNode(true);
    const count = item.tasks.length + item.devTasks.length;
    card.querySelector('h2').textContent = item.name;
    card.querySelector('.count').textContent = count + (count === 1 ? ' task' : ' tasks');
    const location = card.querySelector('.location');
    location.textContent = item.path;
    location.title = item.path;
    card.dataset.path = item.path;
    card.querySelector('.origin span').textContent = {local:'Local folder', github:'GitHub', bundle:'RCC bundle'}[item.kind]
      + (item.ref ? ' · ' + item.ref : '');
    const remove = card.querySelector('.remove');
    remove.setAttribute('aria-label', 'Remove ' + item.name + ' from library');
    remove.onclick = () => {
      if (confirm('Remove ' + item.name + ' from your library? Files will stay on disk.'))
        updateLibrary('library/remove?path=' + encodeURIComponent(item.path), 'Removed ' + item.name + ' from library.');
    };
    card.querySelector('details').hidden = !item.devTasks.length;
    card.querySelector('summary').textContent = 'Developer · ' + item.devTasks.length;
    if (item.guided) {
      const form = $('archive').content.firstElementChild.cloneNode(true);
      form.onsubmit = e => {
        e.preventDefault();
        const {org, workers} = form.elements;
        start(item, 'pipeline', '', org.value.trim(), Number(workers.value));
      };
      card.querySelector('.tasks').before(form);
    }
    for (const group of ['tasks', 'devTasks']) {
      for (const task of item[group]) {
        const row = element('div', task, 'task');
        const button = element('button', 'Run', 'run');
        button.setAttribute('aria-label', 'Run ' + task + ' in ' + item.name);
        button.onclick = () => {
          const org = item.guided && task === 'Producer' ? card.querySelector('[name=org]').value.trim() : '';
          start(item, group, task, org);
        };
        row.append(button);
        card.querySelector('.' + group).append(row);
      }
    }
    $('robots').append(card);
  }
  filterRobots();
  setBusy(active);
}

function setBusy(value) {
  active = value;
  for (const button of document.querySelectorAll('.run')) button.disabled = active;
}

function status(s) {
  if (!s.title) return;
  if (s.active !== active) setBusy(s.active);
  $('monitor').hidden = false;
  $('stop').hidden = !active;
  $('job').textContent = s.title;
  const failed = s.failed || s.archive_error || (s.code != null && s.code !== 0) || (s.verdict && s.verdict !== 'success');
  $('state').className = active ? '' : s.stopped || failed ? 'bad' : 'good';
  $('state').textContent = active ? (s.stopped ? 'Stopping…' : 'Running') :
    s.stopped ? (s.verdict === 'incomplete' ? 'Stopped · incomplete' : 'Stopped') :
    s.archive_error ? 'ZIP creation failed' : s.failed ? 'Run failed' :
    s.verdict === 'success' ? 'Verified' : s.verdict?.replaceAll('_', ' ') || (failed ? 'Task failed' : 'Completed');
  const counts = s.counts;
  $('progress').textContent = counts ? [
    counts.succeeded + ' of ' + counts.expected + ' archived',
    ...['failed', 'rejected', 'unfinished', 'missing', 'unexpected', 'duplicates']
      .filter(k => counts[k]).map(k => counts[k] + ' ' + k)
  ].join(' · ') : s.stage || (s.code == null ? '' : 'RCC exit ' + s.code);
  $('pool').hidden = !s.stage;
  $('view').hidden = !s.stage;
  $('location').hidden = !s.path;
  $('path').textContent = s.path || '';
  if (!s.stage) return;
  $('processed').textContent = s.done + ' / ' + s.total;
  $('bar').max = s.total || 1;
  $('bar').value = s.done;
  $('workers').replaceChildren(...s.workers.map(w => {
    const activity = !active ? (s.stopped ? 'Stopped' : 'Finished') : w.repo || (w.starting ? 'Starting…' : 'Idle');
    const b = element('button', w.worker);
    b.append(element('small', activity), element('small', w.done + ' done · ' + w.failed + ' failed'));
    b.value = w.worker;
    b.setAttribute('aria-pressed', String($('source').value === w.worker));
    b.onclick = () => {
      $('source').value = $('source').value === w.worker ? '' : w.worker;
      filterLogs();
    };
    return b;
  }));
}

// Only condense known Fetch Repos chatter. Unknown lines and failures stay visible.
function activity(source, message) {
  if (/^(?:\[fetchbot\] run=|Collecting task |={4,}(?: Running: \w+ =+)?$|Log \(html\): |\w+ status: PASS$)/.test(message)) return '';
  if (source === 'pipeline') {
    const stage = message.replace(/^==> \[[^\]]+\] /, '');
    if (stage === 'producer') return 'Planning repositories';
    if (stage === 'reporter') return 'Verifying archives';
    if (stage === 'done rc=0' || stage === 'consumers joined failed_workers=0') return '';
    return stage.replace(/^consumers (\d+) pending=(\d+)$/, 'Starting $1 workers for $2 repositories');
  }
  if (source === 'producer' && /^Producer \S+ \[[#-]+\]/.test(message)) return '';
  if (source === 'queue-status' && message.startsWith('{"fetch_repos_')) return '';
  if (source === 'reporter' && /^(?:Report: |Dashboard: |\{"verdict":)/.test(message)) return '';
  if (source === 'reporter' && /^complete=True success=True /.test(message)) return 'Verification passed';
  if (/^worker-\d+$/.test(source) && /^queue drained after /.test(message)) return '';
  return message;
}

function display(batch) {
  const fragment = document.createDocumentFragment();
  for (const line of batch) {
    const [seq, time, source, raw] = line;
    if ($('source').value && source !== $('source').value) continue;
    const message = $('view').value === 'activity' ? activity(source, raw) : raw;
    if (!message || !message.toLowerCase().includes($('find').value.toLowerCase())) continue;
    const style = /\b(error|failed|exception|traceback)\b(?!["']?\s*[:=]\s*0\b)/i.test(message) ? 'fail' :
      /\bwarn(ing)?\b/i.test(message) ? 'warn' : /\b(ok|success|passed|archived)\b/i.test(message) ? 'pass' : '';
    const row = element('div', '', 'line ' + style);
    row.dataset.seq = seq;
    const prefix = '[' + source + '] ';
    row.append(element('time', time), element('span', source),
      element('div', message.startsWith(prefix) ? message.slice(prefix.length) : message));
    fragment.append(row);
  }
  const lines = $('lines');
  while (lines.firstChild && Number(lines.firstChild.dataset.seq) < rows[0][0]) lines.firstChild.remove();
  lines.append(fragment);
  if (following) lines.scrollTop = lines.scrollHeight;
  $('counter').textContent = lines.childElementCount + ' shown · ' + cursor + ' received';
}

function filterLogs() {
  $('lines').replaceChildren();
  display(rows);
  for (const b of $('workers').children) b.setAttribute('aria-pressed', String(b.value === $('source').value));
}

function follow(value) {
  following = value;
  $('follow').textContent = value ? 'Pause' : 'Resume';
  $('follow').setAttribute('aria-pressed', String(value));
  if (value) filterLogs();
}

function update(packet) {
  status(packet.state);
  if (packet.run !== run) {
    run = packet.run;
    rows = [];
    cursor = 0;
    $('view').value = packet.state.stage ? 'activity' : 'full';
    $('location').open = false;
    $('source').replaceChildren(new Option('All sources', ''));
    $('find').value = '';
    follow(true);
  }
  const batch = packet.lines;
  if (batch.length) {
    cursor = batch.at(-1)[0];
    rows = rows.concat(batch).slice(-512);
    const sources = new Set([...$('source').options].map(o => o.value));
    for (const source of new Set(batch.map(line => line[2]))) {
      if (!sources.has(source)) $('source').add(new Option(source, source));
    }
    if (following) display(batch);
  }
  $('connection').textContent = packet.final ? 'Run ended · up to 512 lines retained' : 'Live output';
}

async function watch() {
  stream?.abort();
  const current = stream = new AbortController();
  while (!current.signal.aborted) {
    try {
      const res = await request('stream?run=' + run + '&after=' + cursor);
      if (res.status === 204) return;
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '';
      while (true) {
        const {value, done} = await reader.read();
        if (done || current.signal.aborted) break;
        const parts = (pending + value).split('\n');
        pending = parts.pop();
        for (const part of parts) {
          const packet = JSON.parse(part);
          update(packet);
          if (packet.final) return;
        }
      }
    } catch (e) {
      if (current.signal.aborted) return;
      if (e.message.startsWith('Open the link')) return error(e);
    }
    $('connection').textContent = 'Reconnecting…';
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

async function start(item, group, task, org = '', workers = 4) {
  if (active) return;
  const title = group === 'pipeline' ? 'Archive ' + org + ' with up to ' + workers + ' workers' :
    item.name + ' · ' + task + (org ? ' · ' + org : '');
  if (!confirm(title + '\n' + item.path + '\n\nRun this trusted local task with your current environment?')) return;
  $('error').textContent = '';
  setBusy(true);
  try {
    const res = await request('start', {path:item.path, group, task, org, workers});
    status(await res.json());
    fold(false);
    $('monitor').scrollIntoView({block:'start'});
    watch();
  } catch (e) {
    error(e);
    setBusy(false);
  }
}

function fold(hidden) {
  $('details').hidden = hidden;
  $('fold').textContent = hidden ? 'Show output' : 'Collapse';
  $('fold').setAttribute('aria-expanded', String(!hidden));
  if (hidden) expand(false);
  if (!hidden && following) $('lines').scrollTop = $('lines').scrollHeight;
}
function expand(value) {
  $('monitor').classList.toggle('expanded', value);
  $('expand').textContent = value ? 'Restore' : 'Expand';
  $('expand').setAttribute('aria-pressed', String(value));
}
$('stop').onclick = async () => {
  $('stop').disabled = true;
  try { await request('stop'); } catch (e) { error(e); }
  finally { $('stop').disabled = false; }
};
$('fold').onclick = () => fold(!$('details').hidden);
$('expand').onclick = () => expand(!$('monitor').classList.contains('expanded'));
document.onkeydown = e => { if (e.key === 'Escape') expand(false); };
$('follow').onclick = () => follow(!following);
$('view').onchange = $('source').onchange = $('find').oninput = filterLogs;
$('save').onclick = () => {
  const text = [...$('lines').children].map(row => [...row.children].map(c => c.textContent).join(' ')).join('\n');
  const a = document.createElement('a');
  a.download = 'runner-' + run + '.log';
  a.href = URL.createObjectURL(new Blob([text], {type:'text/plain'}));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('search').oninput = filterRobots;
const dialog = $('dialog');
const form = $('add-form');
const choices = [...form.querySelectorAll('.choices button')];
let kind = 'local', saving = false;

function choose(next) {
  kind = next;
  for (const button of choices) {
    const selected = button.value === kind;
    button.setAttribute('aria-pressed', String(selected));
    const panel = $(button.value);
    panel.hidden = !selected;
    for (const field of panel.querySelectorAll('input')) field.disabled = !selected;
  }
  $('submit').textContent = {local:'Add robot', github:'Pull robot', bundle:'Import bundle'}[kind];
}
for (const button of choices) button.onclick = () => {
  $('add-error').textContent = '';
  choose(button.value);
};
$('add').onclick = () => {
  form.reset();
  $('add-error').textContent = '';
  choose('local');
  dialog.showModal();
  $('folder').focus();
};
$('cancel').onclick = () => dialog.close();
dialog.oncancel = e => { if (saving) e.preventDefault(); };
$('file').onchange = () => { if ($('file').files.length) $('bundle-path').value = ''; };
$('bundle-path').oninput = () => { $('file').value = ''; };

form.onsubmit = async e => {
  e.preventDefault();
  if (saving) return;
  const file = kind === 'bundle' && $('file').files[0];
  const source = $({local:'folder', github:'repository', bundle:'bundle-path'}[kind]).value.trim();
  if (!file && !source) {
    $('add-error').textContent = 'Choose a file or enter a source.';
    return;
  }
  saving = true;
  $('submit').textContent = {local:'Adding…', github:'Pulling…', bundle:'Unpacking…'}[kind];
  for (const field of form.elements) field.disabled = true;
  const previous = new Set([...$('robots').children].map(card => card.dataset.path));
  try {
    const res = file ? await request('library/bundle?filename=' + encodeURIComponent(file.name), file)
      : await request('library/add', {kind, source, ref:kind === 'github' ? $('ref').value.trim() : ''});
    const data = await res.json();
    const added = data.robots.filter(r => !previous.has(r.path));
    $('search').value = '';
    library(data);
    $('notice').textContent = !added.length ? 'Already in your library.' :
      added.length === 1 ? 'Added ' + added[0].name : 'Added ' + added.length + ' robots';
    dialog.close();
    const card = [...$('robots').children].find(c => !previous.has(c.dataset.path));
    card?.scrollIntoView({block:'nearest'});
  } catch (e) {
    $('add-error').textContent = e.message;
  } finally {
    saving = false;
    for (const field of form.elements) field.disabled = false;
    choose(kind);
  }
};

async function updateLibrary(path, message = '') {
  try {
    const res = await request(path, {});
    library(await res.json());
    $('notice').textContent = message;
  } catch (e) { error(e); }
}
$('refresh').onclick = () => updateLibrary('library');
request('library').then(res => res.json()).then(library).catch(error);
watch();
