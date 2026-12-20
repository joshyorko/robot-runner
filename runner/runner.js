'use strict';
const $ = id => document.getElementById(id);
const key = location.hash.slice(1) || sessionStorage.getItem('runner');
if (key) {
  sessionStorage.setItem('runner', key);
  history.replaceState(history.state, '', location.pathname);
}

let page = 'library', currentRun, active = false, run = '', cursor = 0, stream;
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
    card.hidden = !card.dataset.search.includes(query);
    if (!card.hidden) count++;
    if (query && !card.hidden && !card.classList.contains('guided')) {
      const dev = card.querySelector('.devTasks').textContent.toLowerCase().includes(query);
      if (dev || card.querySelector('.tasks')?.textContent.toLowerCase().includes(query)) {
        reveal(card, true);
        if (dev) card.querySelector('details').open = true;
      }
    }
  }
  $('total').textContent = count;
  $('columns').hidden = !count;
  $('no-match').hidden = !query || !!count;
}

function reveal(card, open) {
  card.querySelector('.settings').hidden = !open;
  card.querySelector('.open-robot').setAttribute('aria-expanded', String(open));
}

function library(data) {
  $('destination').defaultValue = data.destination || '~/robots';
  $('error').textContent = '';
  $('skipped').textContent = data.skipped.length ? 'Could not read tasks in ' + data.skipped.join(', ') :
    '';
  $('empty').hidden = data.robots.length > 0;
  $('library-tools').hidden = page !== 'library' || !data.robots.length;
  $('robots').replaceChildren();
  for (const item of data.robots) {
    const card = $('robot').content.firstElementChild.cloneNode(true);
    const count = item.tasks.length + item.devTasks.length;
    const toggle = card.querySelector('.open-robot');
    toggle.querySelector('strong').textContent = item.name;
    toggle.title = item.path;
    toggle.setAttribute('aria-label', item.name);
    toggle.onclick = () => reveal(card, card.querySelector('.settings').hidden);
    const launch = card.querySelector('.launch');
    launch.textContent = item.guided ? 'Archive repositories' : 'Choose task (' + count + ')';
    launch.setAttribute('aria-label', launch.textContent + ' in ' + item.name);
    launch.onclick = () => {
      reveal(card, true);
      if (!item.guided && !item.tasks.length) card.querySelector('details').open = true;
      const target = card.querySelector('input[name=org], .tasks .run, summary');
      target.focus();
    };
    const location = card.querySelector('.location');
    location.textContent = item.path;
    location.title = item.path;
    card.dataset.path = item.path;
    card.querySelector('.origin').textContent = {local:'Local folder', github:'GitHub', bundle:'RCC bundle'}[item.kind]
      + (item.ref ? ' · ' + item.ref : '');
    card.querySelector('.origin').title = card.querySelector('.origin').textContent;
    card.dataset.search = [item.name, item.path, card.querySelector('.origin').textContent,
      ...(item.guided ? ['Archive repositories', 'pipeline', 'JATT'] : [...item.tasks, ...item.devTasks])].join(' ').toLowerCase();
    const remove = card.querySelector('.remove');
    remove.setAttribute('aria-label', 'Remove ' + item.name + ' from library');
    remove.onclick = async () => {
      if (await confirmAction('Remove ' + item.name + '?', item.path, 'Only the library entry will be removed. Your files stay on disk.', 'Remove'))
        updateLibrary('library/remove?path=' + encodeURIComponent(item.path), 'Removed ' + item.name + ' from library.');
    };
    card.querySelector('details').hidden = !item.devTasks.length;
    card.querySelector('summary').textContent = 'Developer · ' + item.devTasks.length;
    if (item.guided) {
      const form = $('archive').content.firstElementChild.cloneNode(true);
      const preview = element('button','View pipeline','jump');
      const diagram = element('ol','','flow');
      diagram.hidden = true;
      preview.setAttribute('aria-expanded','false');
      const paint = () => flow(diagram, {jatt:form.elements.jatt.checked});
      preview.onclick = () => {
        diagram.hidden = !diagram.hidden;
        preview.setAttribute('aria-expanded', String(!diagram.hidden));
        preview.textContent = diagram.hidden ? 'View pipeline' : 'Hide pipeline';
        if (!diagram.hidden) paint();
      };
      form.elements.jatt.onchange = paint;
      card.querySelector('.location').before(preview);
      card.querySelector('.tasks').before(diagram);
      card.querySelector('details').hidden = true;
      card.classList.add('guided');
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
        if (count === 1 && group === 'tasks') {
          launch.textContent = 'Run ' + task;
          launch.setAttribute('aria-label', button.getAttribute('aria-label'));
          launch.classList.add('run');
          launch.onclick = button.onclick;
          continue;
        }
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
  for (const button of document.querySelectorAll('.run')) {
    button.disabled = active;
    if (active) button.title = 'Another run is in progress';
    else button.removeAttribute('title');
  }
}

function outcome(s) {
  if (s.active) return 'Running';
  if (s.stopped) return 'Stopped';
  if (s.failed || s.archive_error || s.jatt_error || s.code || (s.verdict && s.verdict !== 'success')) return 'Failed';
  return 'Completed';
}

function status(s) {
  if (!s.title) return;
  if (s.active !== active) setBusy(s.active);
  const newRun = currentRun !== s.run;
  currentRun = s.run;
  if (newRun) {
    $('monitor').classList.toggle('pipeline-run', !!s.stage);
    $('workers').replaceChildren();
    $('strip').replaceChildren();
    $('events').replaceChildren();
    $('issues').setAttribute('aria-pressed','false');
    $('issues').hidden = true;
    $('workers').classList.remove('issues-only');
    for (const link of document.querySelectorAll('nav a')) {
      link.hidden = !s.stage && ['#monitor','#worker-heading'].includes(link.hash);
    }
    $('run-label').hidden = false;
    const restored = history.state?.run === currentRun;
    const next = s.stage ? 'monitor' : 'terminal';
    navigate(restored ? history.state.page : next, {restore:restored});
  }
  $('run-label').textContent = active ? 'Current run' : 'Last run';
  $('stop').hidden = $('running').hidden = !active;
  $('running-name').textContent = s.title;
  $('running-name').onclick = () => navigate(s.stage ? 'monitor' : 'terminal');
  $('monitor').classList.toggle('preparing', s.active && !s.stage);
  for (const button of document.querySelectorAll('.stop')) {
    button.dataset.run = s.run;
    button.disabled = !!s.stopped;
    button.textContent = s.stopped ? 'Stopping…' : 'Stop run';
  }
  $('job').textContent = s.title;
  const failed = outcome(s) === 'Failed';
  $('state').className = active ? '' : s.stopped || failed ? 'bad' : 'good';
  $('state').textContent = active ? (s.stopped ? 'Stopping…' : 'Running') :
    s.stopped ? (s.verdict === 'incomplete' ? 'Stopped · incomplete' : 'Stopped') :
    s.jatt_error ? 'JATT failed' : s.archive_error ? 'ZIP creation failed' : s.failed ? 'Run failed' :
    s.verdict === 'success' ? (s.capsule ? 'Capsule ready' : 'Verified') :
    s.counts?.failed ? s.counts.failed + ' failed' :
    s.verdict?.replaceAll('_', ' ') || (failed ? 'Task failed' : 'Completed');
  $('monitor').classList.toggle('ended', !active);
  if (s.stage) workerView(s);
  $('view').hidden = !s.stage;
  $('progress').textContent = s.stage === 'jatt' ? 'Packing JATT capsule…' :
    s.stage ? (s.total ? $('archived').textContent + ' of ' + s.total + ' archived' : '') :
    s.code ? 'Exit ' + s.code : '';
  renderOutputs(s, failed);
}

function renderOutputs(s, failed) {
  const outputs = $('outputs');
  outputs.replaceChildren();
  if (!active) {
    if (s.stopped || failed) {
      const worker = s.workers?.find(w => w.failed);
      const why = s.stopped ? 'Run stopped. Any files already written remain on disk.' :
        s.jatt_error ? 'The archive run finished, but packaging failed.' :
        s.archive_error ? 'Runner could not create the combined ZIP.' :
        worker ? 'Download failed on ' + worker.worker + '.' :
        s.stage ? 'The pipeline reported a problem.' : 'Task exited with code ' + s.code + '.';
      const message = element('p',why, s.stopped ? '' : 'issue');
      if (!s.stopped && s.stage) {
        const logs = element('button',worker ? 'View worker log →' : 'Open console →','jump');
        logs.onclick = () => navigate('terminal',{source:worker?.worker});
        message.append(logs);
      }
      outputs.append(message);
    }
    appendPaths(outputs, s);
  }
  outputs.hidden = !outputs.children.length;
}

function appendPaths(outputs, s) {
  for (const [label,path] of [['Output folder',s.output],['Archive ZIP',s.zip],['JATT capsule',s.capsule],['Run folder',s.path]]) {
    if (!path) continue;
    const row = element('div','','bar');
    const copy = element('button','Copy path');
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(path); copy.textContent = 'Copied'; }
      catch { copy.textContent = 'Select path to copy'; }
    };
    const value = element('code',path);
    value.title = path;
    value.tabIndex = 0;
    copy.setAttribute('aria-label','Copy path for ' + label);
    row.append(element('b',label),value,copy);
    outputs.append(row);
  }
}

function flow(node, s) {
  const stages = [['producer','Producer','Find repos'], ['consumers','Consumer','Download'], ['reporter','Reporter','Verify']];
  if (s.jatt) stages.push(['jatt','JATT','Package']);
  // Keep focused stage buttons mounted while the workers stream output.
  const signature = [s.stage,s.active,s.jatt,s.verdict,s.stopped,s.capsule,s.archive_error,
    s.jatt_error,s.counts?.failed,s.counts?.rejected,!!s.workers?.length].join('|');
  if (node.dataset.signature === signature) return;
  node.dataset.signature = signature;
  const focused = node.contains(document.activeElement) ? document.activeElement.value : '';
  const current = stages.findIndex(([key]) => key === s.stage);
  const complete = ['success','completed_with_failures'].includes(s.verdict);
  const input = element('li', 'Inputs', 'end');
  const output = element('li', 'Outputs', 'end');
  const cards = stages.map(([key,label,action],i) => {
    const done = i < current || (!s.active && (complete || (key === 'producer' && s.workers?.length)) &&
      (key !== 'jatt' || s.capsule));
    const failed = (key === 'consumers' && s.counts?.failed > 0) ||
      (key === 'producer' && s.counts?.rejected > 0) ||
      (key === 'jatt' && s.jatt_error) || (key === 'reporter' && s.archive_error);
    const state = failed ? 'broken' : done ? 'passed' : i === current && s.active ? 'current' : '';
    const step = element('li','', 'step ' + state);
    const caption = failed ? 'Failed' : done ? 'Done' : s.stopped ? 'Stopped' :
      state === 'current' ? 'Running' : !s.stage ? 'Ready' : s.active ? 'Queued' : 'Incomplete';
    step.append(element('strong',label), element('small',action), element('span',caption));
    if (s.stage) {
      const button = element('button','','stage-log');
      button.value = key === 'jatt' ? 'pipeline' : key;
      button.title = 'Open ' + label + ' logs';
      button.setAttribute('aria-label',label + ' · ' + caption + ' · View logs');
      button.onclick = () => navigate('terminal', {source:button.value, view:'full'});
      step.append(button);
    }
    return step;
  });
  node.replaceChildren(input,...cards,output);
  if (focused) node.querySelector('button[value="' + focused + '"]')?.focus({preventScroll:true});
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
  const issues = s.workers.filter(w => w.failed).length;
  $('issues').hidden = !issues;
  $('busy').textContent = (working ? busy + ' busy' : s.stopped ? 'Stopped' : 'Finished')
    + (issues ? ' · ' + issues + ' with failures' : '');
  $('busy').classList.toggle('live', working && busy > 0);
  $('processed').textContent = s.total ? s.done + ' / ' + s.total + ' processed' :
    s.active ? 'Planning repositories' : s.done + ' processed';
  if (s.total || !s.active) {
    $('bar').max = s.total || 1;
    $('bar').value = s.done;
  } else $('bar').removeAttribute('value');
  $('waiting').textContent = s.active ? 'Workers appear when the producer queues repositories.' : 'No workers launched.';
  $('waiting').hidden = !!s.workers.length;
  $('strip').style.setProperty('--slots', Math.max(s.workers.length, 1));
  const shortcuts = new Map([...$('strip').children].map(node => [node.value,node]));
  const existing = new Map([...$('workers').children].map(node => [node.value,node]));
  for (const [i,w] of s.workers.entries()) {
    const state = s.stopped ? 'Stopped' : !working ? 'Finished' :
      w.repo ? 'Cloning' : w.starting ? 'Starting' : 'Idle';
    let card = existing.get(w.worker);
    let shortcut = shortcuts.get(w.worker);
    if (!card) {
      card = $('worker').content.firstElementChild.cloneNode(true);
      card.value = w.worker;
      card.querySelector('strong').textContent = w.worker;
      card.onclick = () => {
        navigate('terminal', {source:w.worker});
      };
      $('workers').insertBefore(card, $('workers').children[i] || null);
      shortcut = element('button',w.worker.replace('worker-', '').padStart(2, '0'));
      shortcut.value = w.worker;
      shortcut.onclick = card.onclick;
      $('strip').insertBefore(shortcut, $('strip').children[i] || null);
    }
    existing.delete(w.worker);
    card.setAttribute('aria-pressed', String($('source').value === w.worker));
    const signature = [state,w.repo,w.last,w.done,w.failed].join('|');
    if (card.dataset.signature === signature) continue;
    card.dataset.signature = signature;
    card.dataset.state = state;
    card.classList.toggle('issue', !!w.failed);
    shortcut.dataset.state = state;
    shortcut.classList.toggle('issue', w.failed > 0);
    shortcut.title = [w.worker, state, w.repo || w.last || 'Waiting', w.failed + ' failed', 'Open logs'].join(' · ');
    shortcut.setAttribute('aria-label',shortcut.title);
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
  for (const card of existing.values()) {
    shortcuts.get(card.value)?.remove();
    card.remove();
  }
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
  if (source === 'reporter' && /^complete=True success=False /.test(message))
    return 'Verification finished with issues. See the full log for details.';
  if (/^worker-\d+$/.test(source) && /^queue drained after /.test(message)) return '';
  return message;
}

function display(batch) {
  const fragment = document.createDocumentFragment();
  for (const line of batch) {
    const [seq, time, source, raw] = line;
    const selected = $('source').value;
    if (selected === 'consumers' ? !/^worker-\d+$/.test(source) : selected && selected !== source) continue;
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
  if (!lines.childElementCount) {
    lines.dataset.empty = $('find').value ? 'No lines match this filter.' :
      active ? 'Waiting for output…' :
      $('view').value === 'activity' && rows.length ? 'No activity shown. Try Full log.' :
      'No output retained for this selection.';
  }
  if (following) lines.scrollTop = lines.scrollHeight;
  $('counter').textContent = lines.childElementCount + ' shown · ' + cursor + ' received';
}

function filterLogs() {
  $('lines').replaceChildren();
  display(rows);
  const source = $('source').value;
  $('clear-source').textContent = $('source').selectedOptions[0]?.text + ' ×';
  $('clear-source').hidden = !source;
  $('source').hidden = !!source;
  for (const b of document.querySelectorAll('#workers button,#strip button'))
    b.setAttribute('aria-pressed', String(b.value === source));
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
    $('view').value = packet.state.stage ? history.state?.view || 'activity' : 'full';
    $('source').replaceChildren(new Option('All sources', ''));
    if (packet.state.stage) $('source').add(new Option('All workers', 'consumers'));
    if (page === 'terminal') selectSource(history.state?.source);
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
    if (packet.state.stage) {
      const events = $('events');
      for (const [,time,source,raw] of batch) {
        const message = activity(source,raw.replace('[' + source + '] ',''));
        if (!message) continue;
        const line = element('div','','line');
        line.append(element('time',time), element('span',source), element('div',message));
        events.append(line);
        if (events.childElementCount > 4) events.firstChild.remove();
      }
    }
  }
  if (following && (batch.length || packet.final)) display(batch);
  if (page === 'activity' && packet.final) loadRuns();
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

function confirmAction(question, path, reason, action) {
  const modal = $('confirm');
  $('question').textContent = question;
  $('reason').textContent = reason;
  $('target').textContent = path;
  $('proceed').textContent = action;
  modal.returnValue = '';
  modal.showModal();
  return new Promise(resolve => { modal.onclose = () => resolve(modal.returnValue === 'yes'); });
}

async function start(item, group, task, org = '', workers = 4, jatt = false) {
  if (active) return;
  const title = group === 'pipeline' ? 'Archive ' + org + ' with up to ' + workers + ' workers' + (jatt ? ' and create a JATT capsule' : '') :
    item.name + ' · ' + task;
  const reason = 'This runs local code with your permissions. Only run robots you trust.';
  if (!await confirmAction(title + '?', item.path, reason, group === 'pipeline' ? 'Run pipeline' : 'Run task')) return;
  $('error').textContent = '';
  setBusy(true);
  try {
    const res = await request('start', {path:item.path, group, task, org, workers, jatt});
    status(await res.json());
    watch();
  } catch (e) {
    error(e);
    setBusy(false);
  }
}

function density() {
  const list = localStorage.getItem('worker-layout') !== 'cards';
  $('workers').classList.toggle('list', list);
  $('density').textContent = list ? 'Show cards' : 'Show list';
}
$('issues').onclick = () => {
  const filtered = $('workers').classList.toggle('issues-only');
  $('issues').setAttribute('aria-pressed',String(filtered));
};
$('density').onclick = () => {
  localStorage.setItem('worker-layout', $('workers').classList.contains('list') ? 'cards' : 'list');
  density();
};

function filterRuns() {
  const query = $('run-search').value.trim().toLowerCase();
  let matches = 0;
  for (const row of $('runs').children) {
    row.hidden = !row.dataset.search.includes(query) ||
      (!!$('outcome').value && row.dataset.outcome !== $('outcome').value);
    if (!row.hidden) matches++;
  }
  $('no-runs').hidden = matches > 0;
  $('no-runs').textContent = $('runs').childElementCount ? 'No runs match these filters.' :
    'Your runs will appear here. Choose a task in Robots to start.';
}
$('run-search').oninput = $('outcome').onchange = filterRuns;

function elapsed(seconds) {
  const n = Math.max(0, Math.round(seconds));
  return n < 60 ? n + 's' : Math.floor(n/60) + 'm ' + n%60 + 's';
}

function runRow(s) {
  const row = element('details');
  const state = outcome(s);
  row.dataset.outcome = state;
  row.dataset.search = (s.robot + ' ' + s.title).toLowerCase();
  const summary = element('summary','','run-row');
  const title = element('strong',s.title);
  if (s.stage) title.append(element('small',s.robot));
  const when = new Date(s.started * 1000);
  const started = element('time',when.toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'}));
  started.dateTime = when.toISOString();
  const duration = element('span',s.finished ? elapsed(s.finished-s.started) : 'Live');
  summary.append(title,element('span',state,'result'),started,duration);
  const detail = element('div','','run-detail');
  row.append(summary,detail);
  if (s.run === currentRun) {
    const open = element('button',s.stage ? 'Open overview →' : 'Open console →','jump');
    open.onclick = () => navigate(s.stage ? 'monitor' : 'terminal');
    detail.append(open);
  }
  if (s.counts) detail.append(element('b',s.counts.succeeded + ' archived · ' + s.counts.failed + ' failed'));
  const outputs = element('div','','paths');
  appendPaths(outputs, s);
  if (outputs.childElementCount) detail.append(outputs);
  if (!s.active) {
    const log = element('pre','Loading output…');
    log.tabIndex = 0;
    detail.append(log);
    row.ontoggle = async () => {
      if (!row.open) return;
      row.ontoggle = null;
      try {
        const lines = await (await request('runs/' + s.run)).json();
        log.textContent = lines.map(([,time,source,message]) => [time,source,message].join('  ')).join('\n') || 'No console output.';
        log.scrollTop = log.scrollHeight;
      } catch (e) { log.textContent = e.message; }
    };
  }
  return row;
}

async function loadRuns() {
  try {
    const runs = await (await request('runs')).json();
    const expanded = new Set([...$('runs').querySelectorAll('details[open]')].map(row => row.dataset.id));
    $('runs').replaceChildren(...runs.map(s => {
      const row = runRow(s);
      row.dataset.id = s.run;
      row.open = expanded.has(s.run);
      return row;
    }));
    filterRuns();
  } catch (e) { error(e); }
}

const pages = {library:'Robots', activity:'Activity', monitor:'Overview', 'worker-heading':'Workers', terminal:'Console'};
history.scrollRestoration = 'manual';
if (!history.state?.page) history.replaceState({page:'library'}, '');

function selectSource(source = '') {
  const select = $('source');
  if (source && ![...select.options].some(o => o.value === source))
    select.add(new Option(source, source));
  select.value = source;
}

function navigate(next, {restore=false, source='', view} = {}) {
  if (!Object.hasOwn(pages, next)) return;
  const link = document.querySelector('nav a[href="#' + next + '"]');
  if (link.hidden) return;
  const workspace = ['library','activity'];
  const sideways = !source && !workspace.includes(page) && !workspace.includes(next)
    && (page === next || !history.state?.source) && currentRun === history.state?.run;
  if (!restore && sideways) {
    history.replaceState({...history.state, page:next, source, scroll:0}, '');
  } else if (!restore && (page !== next || history.state?.source !== source || currentRun !== history.state?.run)) {
    history.replaceState({...history.state, scroll:window.scrollY}, '');
    history.pushState({page:next, source, view, run:currentRun, from:page}, '');
  }
  page = next;
  expand(false);
  document.body.dataset.page = page;
  for (const item of document.querySelectorAll('nav a')) item.removeAttribute('aria-current');
  link.setAttribute('aria-current','location');
  const from = history.state?.from;
  $('back').hidden = !from || workspace.includes(next) || from === next;
  $('back').textContent = '← ' + (pages[from] || 'Back');
  const library = page === 'library';
  const overview = page === 'monitor';
  const browsing = workspace.includes(page);
  $('activity').hidden = $('activity-heading').hidden = page !== 'activity';
  if (page === 'activity') loadRuns();
  $('library-tools').hidden = !library || !$('empty').hidden;
  $('library').hidden = $('add').hidden = $('library-heading').hidden = !library;
  $('monitor').hidden = $('job').hidden = $('state').hidden = browsing;
  $('progress').hidden = browsing || overview;
  $('running-name').hidden = !browsing;
  $('pool').hidden = page === 'terminal';
  $('overview').hidden = $('strip').hidden = $('recent').hidden = $('show-workers').hidden = !overview;
  $('workers').hidden = $('density').hidden = page !== 'worker-heading';
  $('waiting').hidden = !!$('workers').children.length;
  $('processed').hidden = overview;
  $('terminal').hidden = page !== 'terminal';
  if (page === 'terminal') {
    if (history.state?.view) $('view').value = history.state.view;
    selectSource(restore ? history.state?.source : source);
    $('find').value = '';
    follow(true);
  }
  window.scrollTo(0, restore ? history.state?.scroll || 0 : 0);
}
window.onpopstate = event => {
  const state = event.state;
  if (state?.run && state.run !== currentRun && state.page !== 'activity') history.replaceState({page:'library'}, '');
  navigate(history.state?.page || 'library', {restore:true});
};
$('back').onclick = () => history.back();
for (const link of document.querySelectorAll('nav a')) link.onclick = e => {
  e.preventDefault();
  navigate(link.hash.slice(1));
};
density();
$('show-workers').onclick = () => navigate('worker-heading');
$('show-console').onclick = () => navigate('terminal');
$('clear-source').onclick = () => {
  selectSource();
  $('source').onchange();
};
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
$('expand').onclick = () => expand(!$('monitor').classList.contains('expanded'));
document.onkeydown = e => {
  if (e.key !== 'Escape' || dialog.open || $('confirm').open) return;
  if ($('monitor').classList.contains('expanded')) expand(false);
  else if (page === 'terminal' && history.state?.from) history.back();
};
$('follow').onclick = () => follow(!following);
$('lines').onscroll = () => {
  const lines = $('lines');
  if (page === 'terminal' && following && lines.scrollTop + lines.clientHeight < lines.scrollHeight - 24) {
    follow(false);
    $('follow').textContent = 'Jump to latest ↓';
  }
};
$('source').onchange = () => {
  history.replaceState({...history.state,source:$('source').value}, '');
  filterLogs();
};
$('view').onchange = () => {
  history.replaceState({...history.state, view:$('view').value}, '');
  filterLogs();
};
$('find').oninput = filterLogs;
$('save').onclick = () => {
  const text = [...$('lines').children].map(row => [...row.children].map(c => c.textContent).join(' ')).join('\n');
  const a = document.createElement('a');
  a.download = 'runner-' + run + '.log';
  a.href = URL.createObjectURL(new Blob([text], {type:'text/plain'}));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('search').oninput = filterRobots;
$('no-match').querySelector('button').onclick = () => {
  $('search').value = '';
  filterRobots();
  $('search').focus();
};
const dialog = $('dialog');
const form = $('add-form');
const choices = [...form.querySelectorAll('.choices button')];
let kind = 'local', saving = false;

function choose(next) {
  kind = next;
  $('download').hidden = $('destination').disabled = kind === 'local';
  for (const button of choices) {
    const selected = button.value === kind;
    button.setAttribute('aria-pressed', String(selected));
    const panel = $(button.value);
    panel.hidden = !selected;
    for (const field of panel.querySelectorAll('input')) field.disabled = !selected;
  }
  $('submit').textContent = {local:'Add robot', github:'Download robot', bundle:'Import bundle'}[kind];
}
for (const button of choices) button.onclick = () => {
  $('add-error').textContent = '';
  choose(button.value);
};
function openSource(source) {
  form.reset();
  $('github').querySelector('details').open = false;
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
  $('submit').textContent = {local:'Adding…', github:'Downloading…', bundle:'Unpacking…'}[kind];
  for (const field of form.elements) field.disabled = true;
  const previous = new Set([...$('robots').children].map(card => card.dataset.path));
  try {
    const destination = $('destination').value.trim();
    const res = file ? await request('library/bundle?' + new URLSearchParams({filename:file.name, destination}), file)
      : await request('library/add', {kind, source, destination, ref:kind === 'github' ? $('ref').value.trim() : ''});
    const data = await res.json();
    const added = data.robots.filter(r => !previous.has(r.path));
    $('search').value = '';
    library(data);
    $('notice').textContent = !added.length ? 'Already in your library.' :
      added.length === 1 ? 'Added ' + added[0].name : 'Added ' + added.length + ' robots';
    dialog.close();
    const card = [...$('robots').children].find(c => !previous.has(c.dataset.path));
    card?.classList.add('added');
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
if (history.state?.page === 'activity') navigate('activity',{restore:true});
request('library').then(res => res.json()).then(library).catch(error);
watch();
