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
    '';
  $('empty').hidden = data.robots.length > 0;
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
      card.querySelector('.count').textContent = 'Pipeline';
      card.querySelector('details').hidden = true;
      card.classList.add('guided');
      const preview = () => flow(form.querySelector('.flow'), {jatt:form.elements.jatt.checked});
      form.elements.jatt.onchange = preview;
      preview();
      form.elements.jatt.parentElement.hidden = !item.tasks.includes('JATT');
      form.onsubmit = e => {
        e.preventDefault();
        const {org, workers, jatt} = form.elements;
        start(item, 'pipeline', '', org.value.trim(), Number(workers.value), jatt.checked);
      };
      card.querySelector('.tasks').replaceWith(form);
      $('robots').append(card);
      continue;
    }
    for (const group of ['tasks', 'devTasks']) {
      for (const task of item[group]) {
        const row = element('div', task, 'task');
        const button = element('button', 'Run', 'run');
        button.setAttribute('aria-label', 'Run ' + task + ' in ' + item.name);
        button.onclick = () => start(item, group, task);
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
  for (const link of document.querySelectorAll('nav a')) {
    link.hidden = link.hash === '#worker-heading' && !s.stage;
  }
  $('stop').hidden = $('running').hidden = !active;
  $('running-name').textContent = s.title;
  for (const button of document.querySelectorAll('.stop')) {
    button.dataset.run = s.run;
    button.disabled = !!s.stopped;
    button.textContent = s.stopped ? 'Stopping…' : 'Stop run';
  }
  $('job').textContent = s.title;
  const failed = s.failed || s.archive_error || (s.code != null && s.code !== 0) || (s.verdict && s.verdict !== 'success');
  $('state').className = active ? '' : s.stopped || failed ? 'bad' : 'good';
  $('state').textContent = active ? (s.stopped ? 'Stopping…' : 'Running') :
    s.stopped ? (s.verdict === 'incomplete' ? 'Stopped · incomplete' : 'Stopped') :
    s.jatt_error ? 'JATT failed' : s.archive_error ? 'ZIP creation failed' : s.failed ? 'Run failed' :
    s.verdict === 'success' ? (s.capsule ? 'Capsule ready' : 'Verified') : s.verdict?.replaceAll('_', ' ') || (failed ? 'Task failed' : 'Completed');
  $('capsule').hidden = !s.capsule;
  $('capsule').textContent = s.capsule ? 'JATT capsule · ' + s.capsule : '';
  const counts = s.counts;
  $('progress').textContent = counts ? [
    counts.succeeded + ' of ' + counts.expected + ' archived',
    ...['failed', 'rejected', 'unfinished', 'missing', 'unexpected', 'duplicates']
      .filter(k => counts[k]).map(k => counts[k] + ' ' + k)
  ].join(' · ') : s.stage === 'jatt' ? 'Packing JATT capsule…' : s.stage || (s.code == null ? '' : 'RCC exit ' + s.code);
  $('pool').hidden = !s.stage;
  $('view').hidden = !s.stage;
  $('location').hidden = !s.path;
  $('path').textContent = s.path || '';
  if (!s.stage) return;
  workerView(s);
}

function flow(node, s) {
  const stages = [['producer','Producer'], ['consumers','Consumer'], ['reporter','Reporter']];
  if (s.jatt) stages.push(['jatt','JATT']);
  const current = stages.findIndex(([key]) => key === s.stage);
  const complete = s.verdict === 'success' && !s.archive_error;
  const input = element('li', 'Inputs', 'end');
  const output = element('li', 'Outputs', 'end');
  const cards = stages.map(([key,label],i) => {
    const done = i < current || (!s.active && complete && (key !== 'jatt' || s.capsule));
    const failed = (s.jatt_error && key === 'jatt') || (s.archive_error && key === 'reporter');
    const state = failed ? 'broken' : done ? 'passed' : i === current && s.active ? 'current' : '';
    const step = element('li','', 'step ' + state);
    const caption = failed ? 'Failed' : done ? 'Done' : s.stopped ? 'Stopped' :
      state === 'current' ? 'Running' : !s.stage ? 'Ready' : s.active ? 'Queued' : 'Incomplete';
    step.append(element('strong',label), element('small','Step ' + (i+1)), element('span',caption));
    return step;
  });
  node.replaceChildren(input,...cards,output);
}

function workerView(s) {
  flow($('steps'),s);
  const working = s.active && !s.stopped && !['reporter','jatt'].includes(s.stage);
  const busy = working ? s.workers.filter(w => w.repo).length : 0;
  const failed = s.counts?.failed ?? s.workers.reduce((sum,w) => sum+w.failed,0);
  const known = !!s.total || !!s.counts;
  $('planned').textContent = known ? s.total : '—';
  $('archived').textContent = s.counts?.succeeded ?? Math.max(0,s.done-failed);
  $('failures').textContent = failed;
  $('failures').classList.toggle('bad', !!failed);
  $('cloning').textContent = busy;
  $('remaining').textContent = known ? Math.max(0,s.total-s.done-busy) : '—';
  $('pool-count').textContent = s.workers.length;
  $('busy').textContent = working ? busy + ' busy' : s.stopped ? 'Stopped' : 'Finished';
  $('busy').classList.toggle('live', working && busy > 0);
  $('processed').textContent = s.total ? s.done + ' / ' + s.total + ' processed' :
    s.active ? 'Planning repositories' : s.done + ' processed';
  if (s.total || !s.active) {
    $('bar').max = s.total || 1;
    $('bar').value = s.done;
  } else $('bar').removeAttribute('value');
  $('workers').hidden = !s.workers.length;
  const existing = new Map([...$('workers').children].map(node => [node.value,node]));
  for (const [i,w] of s.workers.entries()) {
    const state = s.stopped ? 'Stopped' : !working ? 'Finished' :
      w.repo ? 'Cloning' : w.starting ? 'Starting' : 'Idle';
    let card = existing.get(w.worker);
    if (!card) {
      card = $('worker').content.firstElementChild.cloneNode(true);
      card.value = w.worker;
      card.querySelector('strong').textContent = w.worker;
      card.onclick = () => {
        const source = $('source');
        if (![...source.options].some(o => o.value === w.worker)) source.add(new Option(w.worker, w.worker));
        source.value = source.value === w.worker ? '' : w.worker;
        filterLogs();
      };
      $('workers').insertBefore(card, $('workers').children[i] || null);
    }
    existing.delete(w.worker);
    card.setAttribute('aria-pressed', String($('source').value === w.worker));
    const signature = [state,w.repo,w.last,w.done,w.failed].join('|');
    if (card.dataset.signature === signature) continue;
    card.dataset.signature = signature;
    card.dataset.state = state;
    card.querySelector('.badge').textContent = state;
    const repo = card.querySelector('.repo');
    repo.textContent = w.repo || w.last || (w.starting && working ? 'Waiting for RCC' : 'No repository');
    repo.title = repo.textContent;
    card.querySelector('.finished').textContent = w.done + ' archived';
    card.querySelector('.errors').textContent = w.failed + ' failed';
    card.querySelector('.errors').classList.toggle('bad', !!w.failed);
    const marks = (w.recent || []).map(item => {
      const mark = element('i','',item.result);
      mark.title = item.repo + ' · ' + (item.result === 'done' ? 'archived' : 'failed');
      return mark;
    });
    if (w.repo && working) marks.push(element('i','','cloning'));
    card.querySelector('.history').replaceChildren(...marks.slice(-24));
  }
  for (const card of existing.values()) card.remove();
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

async function start(item, group, task, org = '', workers = 4, jatt = false) {
  if (active) return;
  const title = group === 'pipeline' ? 'Archive ' + org + ' with up to ' + workers + ' workers' + (jatt ? ' and create a JATT capsule' : '') :
    item.name + ' · ' + task;
  if (!confirm(title + '\n' + item.path + '\n\nRun this trusted local task with your current environment?')) return;
  $('error').textContent = '';
  setBusy(true);
  try {
    const res = await request('start', {path:item.path, group, task, org, workers, jatt});
    $('workers').replaceChildren();
    status(await res.json());
    fold(false);
    navigate('#monitor');
    watch();
  } catch (e) {
    error(e);
    setBusy(false);
  }
}

function navigate(hash) {
  if (hash !== '#library') fold(false);
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === hash) link.setAttribute('aria-current','location');
    else link.removeAttribute('aria-current');
  }
  $(hash.slice(1)).scrollIntoView({block:'start'});
}
for (const link of document.querySelectorAll('nav a')) link.onclick = e => {
  e.preventDefault();
  navigate(link.hash);
};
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
for (const button of document.querySelectorAll('.stop')) button.onclick = async () => {
  const target = button.dataset.run;
  for (const stop of document.querySelectorAll('.stop')) {
    stop.disabled = true;
    stop.textContent = 'Stopping…';
  }
  try {
    const res = await request('stop?run=' + encodeURIComponent(target), {});
    if (button.dataset.run === target) status(await res.json());
  } catch (e) {
    error(e);
    watch();
  }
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
function openSource(source) {
  form.reset();
  $('add-error').textContent = '';
  choose(source);
  dialog.showModal();
  $(source).querySelector('input').focus();
}
$('add').onclick = () => openSource('local');
for (const button of $('empty').querySelectorAll('button')) button.onclick = () => openSource(button.value);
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
