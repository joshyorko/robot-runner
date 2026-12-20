'use strict';
const $ = id => document.getElementById(id);
const key = location.hash.slice(1) || sessionStorage.getItem('runner');
if (key) {
  sessionStorage.setItem('runner', key);
  history.replaceState(history.state, '', location.pathname);
}

let page = 'library', active = false, run = '', cursor = 0, stream;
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
    card.querySelector('.task-count').textContent = item.guided ? 'Pipeline' : count;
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

let latest, selected, files = [], reports = [], previewId, revision = -1;
let loadingRun = 0, previewRequest = 0;

function liveStatus(s) {
  latest = s;
  if (active !== !!s.active) setBusy(!!s.active);
  $('running').hidden = !active;
  $('add').hidden = page !== 'library' || active;
  $('running-name').hidden = !browsing() && run === s.run;
  $('running-name').textContent = s.title || '';
  $('running-name').onclick = () => openRun(s);
  $('stop').hidden = !active || run !== s.run;
  for (const button of document.querySelectorAll('.stop')) {
    button.dataset.run = s.run;
    button.disabled = !!(s.stopped || s.collecting);
    button.textContent = s.collecting ? 'Saving…' : s.stopped ? 'Stopping…' : 'Stop run';
  }
}

function showState(s) {
  selected = s;
  $('job').textContent = s.title;
  const failed = outcome(s) === 'Failed';
  $('state').className = s.active ? '' : s.stopped || failed ? 'bad' : 'good';
  $('state').textContent = s.collecting ? 'Collecting files' : s.active && s.stopped ? 'Stopping…' :
    s.jatt_error ? 'JATT failed' : s.archive_error ? 'ZIP creation failed' : outcome(s);
  $('monitor').classList.toggle('ended', !s.active);
  $('monitor').classList.toggle('preparing', s.active && !s.stage);
  $('view').hidden = !s.stage;
  if (s.stage) workerView(s);
  const when = new Date(s.started * 1000).toLocaleString(undefined,
    {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const progress = s.stage === 'jatt' ? 'Packing JATT capsule…' : s.stage && s.total ?
    $('archived').textContent + ' of ' + s.total + ' archived' : s.code != null ? 'Exit ' + s.code : '';
  $('progress').textContent = [when, s.finished && elapsed(s.finished - s.started), progress].filter(Boolean).join(' · ');
  $('file-count').textContent = s.artifacts || '';
  $('capture-warning').textContent = s.warnings.join(' ');
  if (s.revision !== revision) loadFiles(s);
  renderOutputs(s, failed);
}

function renderOutputs(s, failed) {
  const outputs = $('outputs');
  outputs.replaceChildren();
  if (!s.active) {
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
        logs.onclick = () => openLogs(worker?.worker);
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
    const file = s.path && files.find(f => s.path + '/' + f.name === path);
    if (file) {
      const download = element('button','Download');
      download.onclick = () => downloadFile(download,file,file.size);
      row.append(download);
    }
    outputs.append(row);
  }
}

function flow(node, s) {
  const stages = [['producer','Producer','Find repos'], ['consumers','Consumer','Download'], ['reporter','Reporter','Verify']];
  if (s.jatt) stages.push(['jatt','JATT','Package']);
  // Keep focused stage buttons mounted while the workers stream output.
  const signature = [s.stage,s.active,s.jatt,s.verdict,s.stopped,s.capsule,s.archive_error,
    s.jatt_error,s.counts?.failed,s.counts?.rejected,!!s.workers?.length,JSON.stringify(s.stage_results)].join('|');
  const timing = () => {
    for (const label of node.querySelectorAll('time')) {
      const seconds = s.durations?.[label.dataset.stage];
      label.textContent = seconds == null || s.stage_results?.[label.dataset.stage] === 'skipped' ?
        '' : seconds < 1 ? '<1s' : elapsed(seconds);
    }
  };
  if (node.dataset.signature === signature) return timing();
  node.dataset.signature = signature;
  const focused = node.contains(document.activeElement) ? document.activeElement.value : '';
  const current = stages.findIndex(([key]) => key === s.stage);
  const complete = ['success','completed_with_failures'].includes(s.verdict);
  const input = element('li', 'Inputs', 'end');
  const output = element('li', 'Outputs', 'end');
  const cards = stages.map(([key,label,action],i) => {
    const done = i < current || (!s.active && (complete || (key === 'producer' && s.workers?.length)) &&
      (key !== 'jatt' || s.capsule));
    const skipped = s.stage_results?.[key] === 'skipped';
    const failed = s.stage_results?.[key] === 'failed' || (key === 'consumers' && s.counts?.failed > 0) ||
      (key === 'producer' && s.counts?.rejected > 0) ||
      (key === 'jatt' && s.jatt_error) || (key === 'reporter' && s.archive_error);
    const state = skipped ? '' : failed ? 'broken' : done ? 'passed' : i === current && s.active ? 'current' : '';
    const step = element('li','', 'step ' + state);
    const caption = skipped ? 'Skipped' : failed ? 'Failed' : done ? 'Done' : s.stopped ? 'Stopped' :
      state === 'current' ? 'Running' : !s.stage ? 'Ready' : s.active ? 'Queued' : 'Incomplete';
    step.append(element('strong',label), element('small',action), element('span',caption));
    if (s.stage) {
      const duration = element('time','');
      duration.dataset.stage = key;
      step.querySelector('small').append(duration);
      const button = element('button','','stage-log');
      button.value = key === 'jatt' ? 'pipeline' : key;
      button.title = 'Open ' + label + ' logs';
      button.setAttribute('aria-label',label + ' · ' + caption + ' · View logs');
      button.onclick = () => openLogs(button.value);
      step.append(button);
    }
    return step;
  });
  node.replaceChildren(input,...cards,output);
  timing();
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
  const existing = new Map([...$('workers').children].map(node => [node.value,node]));
  for (const [i,w] of s.workers.entries()) {
    const state = s.stopped ? 'Stopped' : !working ? (w.failed ? 'Failed' : 'Finished') :
      w.repo ? 'Cloning' : w.starting ? 'Starting' : 'Idle';
    let card = existing.get(w.worker);
    if (!card) {
      card = $('worker').content.firstElementChild.cloneNode(true);
      card.value = w.worker;
      card.querySelector('strong').textContent = w.worker;
      card.onclick = () => openLogs(w.worker);
      $('workers').insertBefore(card, $('workers').children[i] || null);
    }
    existing.delete(w.worker);
    card.setAttribute('aria-pressed', String($('source').value === w.worker));
    const signature = [state,w.repo,w.last,w.done,w.failed].join('|');
    if (card.dataset.signature === signature) continue;
    card.dataset.signature = signature;
    card.dataset.state = state;
    card.classList.toggle('issue', !!w.failed);
    card.querySelector('.badge').textContent = state;
    card.querySelector('.logs').textContent = reports.some(f => f.source === w.worker) ? 'Report →' : 'Logs →';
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
      selected?.active ? 'Waiting for output…' :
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
  for (const b of document.querySelectorAll('#workers button'))
    b.setAttribute('aria-pressed', String(b.value === source));
}

function follow(value) {
  following = value;
  $('follow').textContent = value ? 'Pause' : 'Resume';
  $('follow').setAttribute('aria-pressed', String(value));
  if (value) filterLogs();
}

function addLines(batch, final) {
  if (batch.length) {
    cursor = batch.at(-1)[0];
    rows = rows.concat(batch).slice(-512);
    const sources = new Set([...$('source').options].map(o => o.value));
    for (const source of new Set(batch.map(line => line[2]))) {
      if (!sources.has(source)) $('source').add(new Option(source, source));
    }
    if (selected.stage) {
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
  if (following && (batch.length || final)) display(batch);
  $('connection').textContent = final ? 'Run ended · up to 512 lines retained' : 'Live output';
}

async function watch() {
  stream?.abort();
  const current = stream = new AbortController();
  let watched = '', after = 0;
  while (!current.signal.aborted) {
    try {
      const res = await request('stream?run=' + watched + '&after=' + after);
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
          if (watched !== packet.run) after = 0;
          watched = packet.run;
          if (packet.lines.length) after = packet.lines.at(-1)[0];
          liveStatus(packet.state);
          if (run === packet.run && selected) {
            showState(packet.state);
            addLines(packet.lines.filter(line => line[0] > cursor), packet.final);
          }
          if (packet.final) {
            if (page === 'activity') loadRuns();
            return;
          }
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
    const s = await res.json();
    liveStatus(s);
    openRun(s);
  } catch (e) {
    error(e);
    setBusy(false);
  }
}

$('issues').onclick = () => {
  const filtered = $('workers').classList.toggle('issues-only');
  $('issues').setAttribute('aria-pressed',String(filtered));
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

const pages = {library:'Robots', activity:'Activity', monitor:'Overview', 'worker-heading':'Workers',
  report:'Reports', terminal:'Console', artifacts:'Artifacts'};
const browsing = () => page === 'library' || page === 'activity';
const sections = [...$('sections').children];
history.scrollRestoration = 'manual';

function runRow(s) {
  const row = element('button', '', 'run-row');
  row.dataset.outcome = outcome(s);
  row.dataset.search = (s.robot + ' ' + s.title).toLowerCase();
  const title = element('strong', s.title);
  if (s.stage) title.append(element('small', s.robot));
  const when = new Date(s.started * 1000);
  const started = element('time', when.toLocaleString(undefined,
    {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'}));
  started.dateTime = when.toISOString();
  row.append(title, element('span',outcome(s),'result'), started,
    element('span',s.finished ? elapsed(s.finished - s.started) : 'Live'), element('span',s.artifacts + ' ›'));
  row.onclick = () => openRun(s);
  return row;
}

async function loadRuns() {
  try {
    const runs = await (await request('runs')).json();
    $('runs').replaceChildren(...runs.map(runRow));
    filterRuns();
  } catch (e) { error(e); }
}

function selectSource(source = '') {
  const select = $('source');
  if (source && ![...select.options].some(o => o.value === source))
    select.add(new Option(source, source));
  select.value = source;
}

function openRun(s) {
  navigate(s.stage ? 'monitor' : 'terminal', {run:s.run, auto:!s.stage});
}

function openLogs(source = '') {
  const report = reports.find(f => matchesSource(f,source));
  navigate(report ? 'report' : 'terminal', {source, view:'full', id:report?.id});
}

function navigate(next, options = {}) {
  const workspace = ['library','activity'].includes(next);
  const target = workspace ? '' : options.run || run;
  if (next === page && target === run && !options.source && options.id == null) return;
  const drill = options.source || options.id != null;
  const sameRun = target && target === run && !drill && !history.state.source;
  const state = {page:next, run:target, ...options, from:sameRun ? history.state.from : page};
  if (sameRun) history.replaceState(state,'');
  else {
    history.replaceState({...history.state, scroll:window.scrollY},'');
    history.pushState(state,'');
  }
  restore();
}

async function restore() {
  const ticket = ++loadingRun;
  const state = history.state;
  page = state.page;
  const changed = run !== state.run;
  run = state.run;
  if (changed) {
    selected = null;
    files = [];
    reports = [];
    revision = -1;
    rows = [];
    cursor = 0;
    for (const id of ['files','events','workers','outputs','lines','report-choice']) $(id).replaceChildren();
    $('issues').setAttribute('aria-pressed','false');
    $('workers').classList.remove('issues-only');
    $('file-search').value = '';
  }
  if (page !== 'report' || changed) clearPreview();
  $('error').textContent = '';
  expand(false);
  $('library').hidden = $('library-heading').hidden = page !== 'library';
  $('library-tools').hidden = page !== 'library' || !$('empty').hidden;
  $('activity').hidden = page !== 'activity';
  $('monitor').hidden = browsing() || changed;
  if (page === 'activity') loadRuns();
  const back = page === 'library' ? 'activity' : page === 'activity' ? 'library' : state.from || 'activity';
  $('back').textContent = (browsing() ? '' : '← ') + pages[back];
  $('back').onclick = () => !browsing() && state.from ? history.back() : navigate(back);
  liveStatus(latest || {});
  if (!browsing()) {
    if (changed || !selected) {
      try {
        const detail = await (await request('runs/' + run + '/detail')).json();
        if (ticket !== loadingRun) return;
        selected = detail.state;
        $('source').replaceChildren(new Option('All sources', ''));
        if (selected.stage) $('source').add(new Option('All workers', 'consumers'));
        $('view').value = selected.stage ? 'activity' : 'full';
        addLines(detail.lines, !selected.active);
        if (selected.run === latest.run) {
          liveStatus(selected);
          if (selected.active) watch();
        }
      } catch (e) {
        if (ticket !== loadingRun) return;
        history.replaceState({page:'activity',run:''},'');
        restore();
        return error(e);
      }
    }
    $('monitor').hidden = false;
    $('pool').hidden = !['monitor','worker-heading'].includes(page);
    $('overview').hidden = $('recent').hidden = page !== 'monitor';
    $('worker-page').hidden = page !== 'worker-heading';
    for (const id of ['terminal','artifacts','report']) $(id).hidden = page !== id;
    if (page === 'terminal') {
      $('view').value = state.view || (selected.stage ? 'activity' : 'full');
      selectSource(state.source);
      $('find').value = '';
      follow(true);
    }
    showState(selected);
    paintFiles();
  }
  updateTabs();
  window.scrollTo(0, state.scroll || 0);
}

function updateTabs() {
  document.body.dataset.page = page;
  document.title = [pages[page],selected?.title,'Robot Runner'].filter(Boolean).join(' · ');
  for (const button of sections) {
    const id = button.dataset.page;
    button.hidden = (['monitor','worker-heading'].includes(id) && !selected?.stage) ||
      (id === 'report' && !reports.length && page !== id);
    if (id === page) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
}
for (const button of sections) button.onclick = () => {
  const next = button.dataset.page;
  if (page === 'terminal' && next === 'report' && reports.some(f => matchesSource(f,$('source').value))) {
    openLogs($('source').value);
  } else if (page === 'report' && next === 'terminal' && selected.stage && previewId != null) {
    $('report-console').click();
  } else navigate(next);
};
window.onpopstate = restore;
$('show-console').onclick = () => navigate('terminal');
$('clear-source').onclick = () => {
  selectSource();
  $('source').onchange();
};

const menu = $('jump');
function filterMenu() {
  const term = $('jump-search').value.toLowerCase().trim();
  let count = 0;
  for (const button of $('destinations').children) {
    button.hidden = !button.textContent.toLowerCase().includes(term);
    if (!button.hidden) count++;
  }
  $('no-pages').hidden = !!count;
}

function openMenu() {
  const nav = $('destinations');
  nav.replaceChildren();
  function entry(id, label, action, hint = '') {
    const button = element('button',label);
    if (hint) button.append(element('small',hint));
    if (id === page) button.setAttribute('aria-current','page');
    button.onclick = () => { menu.close(); action(); };
    nav.append(button);
  }
  for (const id of ['library','activity']) entry(id,pages[id],()=>navigate(id));
  if (latest?.run && latest.run !== run) entry('latest', latest.active ? 'Current run' : 'Last run',
    () => openRun(latest), latest.title);
  if (selected) {
    for (const button of sections) {
      if (!button.hidden) entry(button.dataset.page, pages[button.dataset.page], () => button.click(), selected.title);
    }
  }
  entry('add','Add robot',()=>openSource('local'));
  $('jump-search').value = '';
  filterMenu();
  menu.showModal();
  $('jump-search').focus();
}
$('menu').onclick = openMenu;
$('dismiss').onclick = () => menu.close();
$('jump-search').oninput = filterMenu;
menu.onclick = e => {
  const r = menu.getBoundingClientRect();
  if (e.target === menu && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom))
    menu.close();
};
menu.onkeydown = e => {
  const buttons = [...$('destinations').querySelectorAll('button:not([hidden])')];
  if (!buttons.length) return;
  if (e.key === 'Enter' && e.target === $('jump-search')) {
    e.preventDefault();
    buttons[0].click();
  }
  if (['ArrowDown','ArrowUp'].includes(e.key)) {
    e.preventDefault();
    const offset = e.key === 'ArrowDown' ? 1 : -1;
    const index = buttons.indexOf(e.target);
    buttons[index < 0 ? (offset === 1 ? 0 : buttons.length-1) :
      (index + offset + buttons.length) % buttons.length].focus();
  }
};

async function initialize() {
  if (!history.state?.page) history.replaceState({page:'library',run:''},'');
  try {
    const state = await (await request('status')).json();
    liveStatus(state);
    await restore();
    if (state.active && state.run !== run) watch();
  } catch (e) { error(e); }
}

function humanSize(n) {
  let i = 0;
  while (n >= 1024 && i < 4) { i++; n /= 1024; }
  return (i ? n.toFixed(1) : n) + ' ' + ['B','KiB','MiB','GiB','TiB'][i];
}

function matchesSource(file,source) {
  return source === 'consumers' ? /^worker-\d+$/.test(file.source) : file.source === source;
}

async function loadFiles(s) {
  revision = s.revision;
  try {
    const manifest = await (await request('runs/' + s.run + '/artifacts')).json();
    if (s.run !== run || s.revision !== revision) return;
    files = manifest;
    const html = files.filter(f => f.kind === 'html' && f.size);
    const folders = new Set(html.map(f => f.name.slice(0, f.name.lastIndexOf('/')+1)));
    reports = html.concat(files.filter(f => f.kind === 'events' &&
      (f.id === history.state.id || !folders.has(f.name.slice(0, f.name.lastIndexOf('/')+1)))));
    for (const card of $('workers').children) {
      card.querySelector('.logs').textContent = reports.some(f => f.source === card.value) ? 'Report →' : 'Logs →';
    }
    renderOutputs(selected,outcome(selected) === 'Failed');
    if (history.state.auto && reports.length && !s.active && following && !$('find').value) {
      history.replaceState({...history.state, page:'report', auto:false}, '');
      return restore();
    }
    updateTabs();
    paintFiles();
  } catch (e) {
    if (s.run === run) { revision = -1; error(e); }
  }
}

function paintFiles() {
  if (page === 'artifacts') filterFiles();
  if (page !== 'report') return;
  const choice = $('report-choice');
  const source = history.state.source;
  const choices = source ? reports.filter(f => matchesSource(f,source)) : reports;
  choice.replaceChildren(...choices.map(f => new Option(f.name, f.id)));
  const report = choices.find(f => f.id === history.state.id) || choices[0];
  if (report) {
    choice.value = report.id;
    showReport(report);
  } else {
    $('viewer').textContent = selected.artifacts && !files.length ? 'Loading…' : 'No reports available.';
  }
}

function filterFiles() {
  const query = $('file-search').value.trim().toLowerCase();
  const matches = files.filter(f => f.name.toLowerCase().includes(query));
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  $('size').textContent = matches.length + ' of ' + files.length + ' files · ' + humanSize(bytes) + ' total';
  $('get-all').disabled = !files.length;
  $('get-all').onclick = () => downloadFile($('get-all'), null, bytes);
  const list = $('files');
  list.replaceChildren();
  if (!matches.length) {
    list.append(element('div', files.length ? 'No files match this search.' : selected.active ?
      'Files appear as reports finish and the run ends.' : 'No new files captured for this run.', 'empty-list'));
  }
  let offset = 0;
  function more() {
    const fragment = document.createDocumentFragment();
    for (const f of matches.slice(offset, offset + 200)) {
      const row = element('div','','file-row');
      const name = element('div');
      const slash = f.name.lastIndexOf('/') + 1;
      if (slash) name.append(element('small', f.name.slice(0,slash)));
      name.append(element('strong', f.name.slice(slash)));
      row.append(name,element('span',humanSize(f.size)));
      if (f.kind !== 'file') {
        const open = element('button', 'View log', 'jump');
        open.onclick = () => {
          if (!reports.includes(f)) reports.push(f);
          navigate('report',{id:f.id});
        };
        row.append(open);
      }
      const get = element('button','Download');
      get.setAttribute('aria-label','Download ' + f.name);
      get.onclick = () => downloadFile(get, f, f.size);
      row.append(get);
      fragment.append(row);
    }
    offset += 200;
    if (offset < matches.length) {
      const next = element('button','Show more files');
      next.onclick = () => { next.remove(); more(); };
      fragment.append(next);
    }
    list.append(fragment);
  }
  more();
}
$('file-search').oninput = filterFiles;

async function downloadFile(button, file, bytes) {
  const filename = file ? file.name.split('/').at(-1) : 'runner-' + run + '.zip';
  const path = 'runs/' + run + '/artifacts' + (file ? '/' + file.id : '.zip');
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Saving…';
  try {
    const handle = bytes > 64*1024*1024 && window.showSaveFilePicker ?
      await window.showSaveFilePicker({suggestedName:filename}) : null;
    const response = await request(path);
    if (handle) await response.body.pipeTo(await handle.createWritable());
    else {
      const a = element('a','');
      a.href = URL.createObjectURL(await response.blob());
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }
  } catch (e) {
    if (e.name !== 'AbortError') error(e);
  } finally {
    button.textContent = label;
    button.disabled = false;
  }
}

function clearPreview() {
  previewRequest++;
  previewId = undefined;
  $('viewer').replaceChildren();
}

async function showReport(file) {
  if (previewId === file.id) return;
  const ticket = ++previewRequest;
  previewId = file.id;
  const viewer = $('viewer');
  viewer.textContent = 'Opening report…';
  $('get-report').onclick = () => downloadFile($('get-report'),file,file.size);
  $('report-console').onclick = () => navigate('terminal',{source:history.state.source || (selected.stage ? file.source : ''),view:'full'});
  try {
    const response = await request('runs/' + run + '/reports/' + file.id);
    if (file.kind === 'html') {
      const html = await response.text();
      if (ticket !== previewRequest) return;
      const frame = document.createElement('iframe');
      frame.title = 'Robocorp log · ' + file.name;
      frame.setAttribute('sandbox','allow-scripts');
      frame.referrerPolicy = 'no-referrer';
      const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";
      // The SDK's fixed-width location column leaves no space for steps on phones.
      const compact = `<style>@media(max-width:600px){
        .oneRow .colLocation, body:has(.rowEntryStep) div:has(> [role=columnheader]):nth-child(2){display:none!important}
        .oneRow .rowEntryStep {flex:1!important;min-width:0}
      }</style>`;
      frame.srcdoc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + policy + '">' + compact + html;
      viewer.replaceChildren(frame);
    } else {
      const events = await response.json();
      if (ticket !== previewRequest) return;
      const list = element('div','','event-list');
      for (const [time, level, message] of events) {
        const row = element('div','','line');
        row.append(element('time',time),element('span',level),element('div',message));
        list.append(row);
      }
      if (!events.length) list.textContent = 'No readable events. Download the original file for details.';
      viewer.replaceChildren(list);
    }
  } catch (e) { if (ticket === previewRequest) viewer.textContent = e.message; }
}
$('report-choice').onchange = () => {
  const id = Number($('report-choice').value);
  history.replaceState({...history.state,id},'');
  showReport(reports.find(f => f.id === id));
};
$('wide').onclick = () => expand(!$('monitor').classList.contains('expanded'));

function expand(value) {
  $('monitor').classList.toggle('expanded', value);
  for (const button of [$('expand'),$('wide')]) {
    button.textContent = value ? 'Restore' : 'Expand';
    button.setAttribute('aria-pressed', String(value));
  }
}
for (const button of document.querySelectorAll('.stop')) button.onclick = async () => {
  const target = button.dataset.run;
  for (const stop of document.querySelectorAll('.stop')) {
    stop.disabled = true;
    stop.textContent = 'Stopping…';
  }
  try {
    const res = await request('stop?run=' + encodeURIComponent(target), {});
    if (button.dataset.run === target) liveStatus(await res.json());
  } catch (e) {
    error(e);
    watch();
  }
};
$('expand').onclick = () => expand(!$('monitor').classList.contains('expanded'));
document.onkeydown = e => {
  if (document.querySelector('dialog[open]')) return;
  if (e.key.toLowerCase() === 'j' && !e.altKey && !e.target.closest('input,textarea,select,[contenteditable]')) {
    e.preventDefault();
    openMenu();
    return;
  }
  if (e.key !== 'Escape') return;
  if ($('monitor').classList.contains('expanded')) expand(false);
  else if (['report','terminal'].includes(page) && history.state?.from) history.back();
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
request('library').then(res => res.json()).then(library).catch(error);
initialize();
