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
    const data = res.headers.get('content-type')?.includes('application/json')
      ? await res.json().catch(() => null) : null;
    const message = typeof data?.detail === 'string' ? data.detail :
      res.status >= 500 ? 'Runner could not complete the request (' + res.status + ').' :
      'Check the selected task and its inputs.';
    throw Object.assign(Error(message), {status:res.status});
  }
  return res;
}

function element(tag, text, style) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (style) node.className = style;
  return node;
}

const root = document.documentElement;
const darkMode = matchMedia('(prefers-color-scheme: dark)');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
function paintTheme(theme) {
  const mode = theme === 'system' ? darkMode.matches ? 'dark' : 'light' : theme;
  root.dataset.theme = theme;
  root.dataset.mode = mode;
  const label = mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  $('appearance').title = label;
  $('appearance').setAttribute('aria-label',label);
  for (const button of $('theme-prefs').querySelectorAll('button'))
    button.setAttribute('aria-pressed',String(button.value === theme));
  refreshOverview();
}

let savingTheme = false;
async function chooseTheme(theme) {
  paintTheme(theme);
  if (savingTheme) return;
  savingTheme = true;
  try {
    do {
      theme = root.dataset.theme;
      await request('appearance',{theme});
    } while (theme !== root.dataset.theme);
  } catch (e) { error(e); }
  finally { savingTheme = false; }
}
$('appearance').onclick = () => chooseTheme(root.dataset.mode === 'dark' ? 'light' : 'dark');
for (const button of $('theme-prefs').querySelectorAll('button')) button.onclick = () => chooseTheme(button.value);
darkMode.onchange = () => paintTheme(root.dataset.theme);
reducedMotion.onchange = () => refreshOverview();

function filterRobots() {
  const query = $('search').value.trim().toLowerCase();
  let count = 0;
  const matches = [];
  for (const [card, state] of libraryCards) {
    if (state.query !== query) {
      state.query = query;
      state.match = librarySearchMatch(state, query);
    }
    const hidden = !state.match;
    if (card.hidden !== hidden) card.hidden = hidden;
    if (hidden) continue;
    count++;
    if (state.match === 'task' || state.match === 'developer') matches.push([card,state]);
  }
  // Broad queries should not construct every task and button in the library.
  if (count <= 8) {
    for (const [card,state] of matches) {
      reveal(card, true);
      if (state.match === 'developer') openLibraryDeveloper(state);
    }
  }
  refreshOverview();
  const total = $('total');
  const columns = $('columns');
  const noMatch = $('no-match');
  if (total.textContent !== String(count)) total.textContent = count;
  if (columns.hidden !== !count) columns.hidden = !count;
  const hideNoMatch = !query || count > 0;
  if (noMatch.hidden !== hideNoMatch) noMatch.hidden = hideNoMatch;
}

const libraryCards = new Map();

function librarySearchMatch(state, query) {
  if (!state.search.includes(query)) return '';
  if (!query) return 'card';
  if (libraryRowSearch(state.devTasks).includes(query)) return 'developer';
  if (libraryRowSearch(state.tasks).includes(query)) return 'task';
  return 'card';
}

function libraryRowSearch(list) {
  // Match the concatenated text of the task list, including action labels.
  return list.search ??= libraryRows(list)
    .map(({choice, subtitle, label}) => choice.task + subtitle + label).join('').toLowerCase();
}

function libraryChoiceDetail({usage, steps}) {
  if (steps) return 'Possible tasks · ' + steps.map(step => step.task).join(' · ');
  const reads = usage.includes('Reads');
  const writes = usage.includes('Writes');
  if (reads && writes) return 'Reads and writes work items';
  if (reads) return 'Reads work items';
  if (writes) return 'Writes work items';
  return usage[0];
}

function libraryRows(list) {
  return list.rows ??= list.choices.map(choice => ({
    choice,
    subtitle: [choice.kind, libraryChoiceDetail(choice)].filter(Boolean).join(' · '),
    label: choice.group === 'workflows' ? 'Run workflow' : 'Run',
  }));
}

function renderLibraryRows(list, item) {
  if (list.rendered || !list.choices.length) return;
  const fragment = document.createDocumentFragment();
  for (const {choice, subtitle, label} of libraryRows(list)) {
    const row = element('div', '', 'task');
    const name = element('div');
    name.append(element('strong', choice.task), element('small', subtitle));
    const button = element('button', label, 'run');
    button.setAttribute('aria-label', label + ' ' + choice.task + ' in ' + item.name);
    button.onclick = () => start(item, choice);
    syncLibraryRunButton(button);
    row.append(name, button);
    fragment.append(row);
  }
  list.node.append(fragment);
  list.rendered = true;
}

function openLibraryDeveloper(state) {
  if (!state.developer.open) state.developer.open = true;
  renderLibraryRows(state.devTasks, state.item);
}

function reveal(card, open) {
  const state = libraryCards.get(card);
  if (open) {
    renderLibraryRows(state.tasks, state.item);
    if (state.developer.open) renderLibraryRows(state.devTasks, state.item);
  }
  if (state.settings.hidden !== !open) state.settings.hidden = !open;
  const expanded = String(open);
  if (state.toggle.getAttribute('aria-expanded') !== expanded) state.toggle.setAttribute('aria-expanded', expanded);
}

function library(data) {
  $('destination').defaultValue = data.destination || '~/robots';
  $('error').textContent = '';
  $('skipped').textContent = data.skipped.length ? 'Could not read tasks in ' + data.skipped.join(', ') : '';
  $('empty').hidden = data.robots.length > 0;
  refreshOverview();
  $('library-tools').hidden = page !== 'library' || !data.robots.length;
  libraryCards.clear();
  const fragment = document.createDocumentFragment();
  const template = $('robot').content.firstElementChild;
  for (const item of data.robots) {
    const card = template.cloneNode(true);
    const count = item.tasks.length + item.devTasks.length;
    const workflows = [];
    const tasks = [];
    const devTasks = [];
    const kinds = new Set();
    const choiceSearch = [];
    let hasSteps = false;
    for (const choice of item.choices) {
      if (choice.group === 'workflows') workflows.push(choice);
      else if (choice.group === 'devTasks') devTasks.push(choice);
      else tasks.push(choice);
      if (choice.group === 'tasks') kinds.add(choice.kind);
      if (choice.steps) hasSteps = true;
      choiceSearch.push(choice.task, choice.kind, ...choice.usage);
    }
    const summary = [item.workitems, hasSteps ? 'Workflow' : ''].filter(Boolean);
    if (!summary.length && kinds.size === 1) summary.push(...kinds);
    const settings = card.querySelector('.settings');
    const toggle = card.querySelector('.open-robot');
    const launch = card.querySelector('.launch');
    const developer = card.querySelector('details');
    const origin = card.querySelector('.origin');
    origin.textContent = {local:'Local folder', github:'GitHub', bundle:'RCC bundle'}[item.kind]
      + (item.ref ? ' · ' + item.ref : '');
    origin.title = origin.textContent;
    const singleTask = item.choices.length === 1 && item.choices[0].group === 'tasks' ? item.choices[0] : null;
    const state = {
      item,
      settings,
      toggle,
      developer,
      search: [item.name, item.path, origin.textContent, ...summary].concat(choiceSearch).join(' ').toLowerCase(),
      tasks: {node: card.querySelector('.tasks'), choices: workflows.concat(tasks)},
      devTasks: {node: card.querySelector('.devTasks'), choices: devTasks},
    };
    libraryCards.set(card, state);
    toggle.querySelector('strong').textContent = item.name;
    toggle.title = item.path;
    toggle.setAttribute('aria-label', item.name);
    toggle.onclick = () => reveal(card, settings.hidden);
    card.querySelector('.task-count').textContent = count;
    card.querySelector('.profile').textContent = summary.join(' · ');
    if (singleTask) {
      launch.textContent = 'Run ' + singleTask.task;
      launch.setAttribute('aria-label', 'Run ' + singleTask.task + ' in ' + item.name);
      launch.classList.add('run');
      launch.onclick = () => start(item, singleTask);
      if (!libraryChoiceDetail(singleTask)) state.tasks.choices = [];
    } else {
      launch.textContent = 'Choose task';
      launch.setAttribute('aria-label', 'Choose task in ' + item.name);
      launch.onclick = () => {
        reveal(card, true);
        if (!item.tasks.length && !workflows.length) openLibraryDeveloper(state);
        card.querySelector('.run, summary').focus();
      };
    }
    const location = card.querySelector('.location');
    location.textContent = item.path;
    location.title = item.path;
    card.dataset.path = item.path;
    const remove = card.querySelector('.remove');
    remove.setAttribute('aria-label', 'Remove ' + item.name + ' from library');
    remove.onclick = async () => {
      $('parameters').replaceChildren();
      if (await confirmAction('Remove ' + item.name + '?', item.path, 'Only the library entry will be removed. Your files stay on disk.', 'Remove'))
        updateLibrary('library/remove?path=' + encodeURIComponent(item.path), 'Removed ' + item.name + ' from library.');
    };
    developer.hidden = !item.devTasks.length;
    developer.querySelector('summary').textContent = 'Developer · ' + item.devTasks.length;
    developer.ontoggle = () => {
      if (developer.open) renderLibraryRows(state.devTasks, item);
    };
    if (item.handoffs.length) {
      const paths = element('details', '', 'handoffs');
      paths.append(element('summary', 'Matching work-item inputs and outputs'));
      for (const [from, to] of item.handoffs) paths.append(element('div', from + ' → ' + to));
      location.parentElement.before(paths);
    }
    fragment.append(card);
  }
  $('robots').replaceChildren(fragment);
  filterRobots();
  setBusy(active);
}

function syncLibraryRunButton(button) {
  const disabled = Boolean(active);
  if (button.disabled !== disabled) button.disabled = disabled;
  if (disabled) {
    const title = 'Another run is in progress';
    if (button.title !== title) button.title = title;
  } else if (button.hasAttribute('title')) {
    button.removeAttribute('title');
  }
}

function setBusy(value) {
  active = value;
  for (const button of document.querySelectorAll('.run')) syncLibraryRunButton(button);
}

function outcome(s) {
  if (s.active) return 'Running';
  if (s.stopped) return 'Stopped';
  if (s.code || s.counts?.failed || s.counts?.rejected || (s.verdict && !['success','passed','completed'].includes(s.verdict.toLowerCase()))) return 'Failed';
  return 'Completed';
}

let latest, selected, files = [], reports = [], previewId, revision = -1;
let loadingRun = 0, previewRequest = 0;

function liveStatus(s) {
  latest = s;
  if (browsing()) refreshOverview();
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
    outcome(s);
  $('monitor').classList.toggle('ended', !s.active);
  $('monitor').classList.toggle('preparing', s.active && !s.stage);

  stageFlow(s);
  if (s.stage) workerView(s);
  else $('metrics').hidden = true;
  if (page !== 'terminal') logState();
  updateTabs();
  const when = new Date(s.started * 1000).toLocaleString(undefined,
    {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'});
  const progress = s.stage && s.total ? s.done + ' of ' + s.total + ' processed' :
    s.code != null ? 'Exit ' + s.code : '';
  const tracker = s.progress && 'Progress ' + s.progress.join(' / ');
  $('progress').textContent = [when, s.finished && elapsed(s.finished - s.started), progress,tracker].filter(Boolean).join(' · ');
  $('queue-stats').replaceChildren(...(s.queues || []).map((row,i) =>
    element('small','Queue ' + (i+1) + ' · ' + row.total + ' total · ' + row.pending + ' pending · ' +
      row.in_progress + ' active · ' + row.done + ' done · ' + row.failed + ' failed')));
  $('file-count').textContent = s.results || '';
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
        worker ? 'One or more items failed on ' + worker.worker + '.' :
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
  const paths = [['Output folder',s.output],['Run folder',s.path]];
  if (s.path) {
    for (const f of files.filter(f => f.name.startsWith('final/') && /\.(zip|zst|gz)$/i.test(f.name)))
      paths.push([f.name.split('/').at(-1),s.path + '/' + f.name]);
  }
  for (const [label,path] of paths) {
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

let taskClock;

function updateTaskTime() {
  const s = selected;
  if (page !== 'monitor' || !s || s.steps?.length || document.hidden) return;
  const seconds = Math.max(0,(s.finished ?? Date.now()/1000)-s.started);
  const duration = seconds < 1 ? '<1s' : elapsed(seconds);
  const detail = $('steps').querySelector('.step small');
  const label = s.progress ? s.progress.join(' / ') + ' · ' + duration : duration;
  if (detail && detail.textContent !== label) detail.textContent = label;
}

function stageFlow(s) {
  const flow = $('steps');
  const standalone = !s.steps?.length;
  const steps = standalone ? [{task:s.task, source:''}] : s.steps;
  $('flow-title').textContent = standalone ? 'Task' : 'Pipeline';
  $('stage-chart').hidden = standalone;
  $('worker-chart').hidden = !s.workers?.length;
  flow.hidden = !standalone && $('stage-chart').getAttribute('aria-pressed') === 'true';
  const ticking = standalone && s.active && !s.finished && page === 'monitor';
  if (ticking && !taskClock) taskClock = setInterval(updateTaskTime, 1000);
  if (!ticking && taskClock) {
    clearInterval(taskClock);
    taskClock = null;
  }
  if (flow.hidden) return;
  if (flow.dataset.run !== s.run || flow.classList.contains('standalone') !== standalone) {
    flow.classList.toggle('standalone',standalone);
    const first = element('li','Inputs','end');
    const last = element('li','','end');
    const output = element('button','Outputs','jump');
    output.onclick = () => navigate('artifacts');
    last.append(output);
    flow.replaceChildren(first,last);
    flow.dataset.run = s.run;
  }
  const current = standalone ? 0 : steps.findIndex(step => step.task === s.stage);
  steps.forEach(({task,source,parallel},i) => {
    let card = flow.children[i+1];
    if (card === flow.lastElementChild) {
      card = element('li','','step');
      const button = element('button','','stage-log');
      button.onclick = () => openLogs(button.value);
      card.append(element('strong',task),element('small',''),element('span',''),button);
      flow.lastElementChild.before(card);
    }
    const [,detail,status,button] = card.children;
    const result = s.stage_results?.[task];
    const running = s.active && !s.stopped && i === current;
    const failed = standalone ? outcome(s) === 'Failed' :
      result === 'failed' || (parallel && s.workers.some(w=>w.failed));
    const done = i < current || (!s.active && !s.stopped && !s.code) || (current === -1 && i < steps.length-1);
    const caption = standalone && s.collecting ? 'Saving files' : standalone && s.active && s.stopped ? 'Stopping' :
      result === 'skipped' ? 'Skipped' : failed ? (running ? 'Issues' : 'Failed') :
      running ? 'Running' : done ? 'Done' : s.stopped ? 'Stopped' : 'Ended';
    card.classList.toggle('current',running);
    card.classList.toggle('passed',caption === 'Done');
    card.classList.toggle('broken',failed);
    if (standalone) updateTaskTime();
    else {
      const t = s.durations[task];
      const duration = t == null || result === 'skipped' ? '' : t < 1 ? '<1s' : elapsed(t);
      detail.textContent = [parallel ? s.workers.length+' workers' : '',duration].filter(Boolean).join(' · ');
    }
    if (status.textContent !== caption) status.textContent = caption;
    button.value = source;
    button.setAttribute('aria-label',task+' · '+caption+' · View logs');
  });
}

for (const [id,alternate] of [['stage-chart','Compare durations'],['worker-chart','Compare workers']]) {
  $(id).onclick = () => {
    const enable = $(id).getAttribute('aria-pressed') !== 'true';
    if (id === 'worker-chart' && enable && !selected.workers.some(w=>w.measured) &&
        selected.workers.some(w=>workerFiles.get(w.worker)?.count)) $('worker-metric').value = 'files';
    $(id).setAttribute('aria-pressed',String(enable));
    $(id).textContent = enable ? (id === 'stage-chart' ? 'Show pipeline' : 'Hide comparison') : alternate;
    stageFlow(selected);
    refreshOverview();
  };
}

const workerFiles = new Map();
function indexWorkerFiles() {
  workerFiles.clear();
  for (const f of files) {
    const entry = workerFiles.get(f.source) || {count:0,bytes:0,diagnostics:0};
    if (f.diagnostic) entry.diagnostics++;
    else {
      entry.count++;
      entry.bytes += f.size;
    }
    workerFiles.set(f.source,entry);
  }
}

function workerStatus(s,w) {
  if (s.stopped) return 'Stopped';
  if (s.active && !s.collecting &&
      (s.stage === 'starting' || s.steps.some(step=>step.parallel && step.task === s.stage))) {
    if (w.item) return 'Working';
    return w.starting ? 'Starting' : 'Idle';
  }
  if (w.failed) return 'Failed';
  if (w.abandoned) return 'Incomplete';
  return w.measured ? 'Finished' : 'Unknown';
}

function artifactSummary(worker) {
  const entry = workerFiles.get(worker);
  if (!entry?.count) return entry?.diagnostics ? 'Diagnostics only' : 'No linked artifacts';
  return entry.count + (entry.count === 1 ? ' artifact · ' : ' artifacts · ') + humanSize(entry.bytes);
}

function workerView(s) {
  $('failed-workers').hidden = !s.workers.some(w => w.failed);
  const working = s.active && !s.stopped && (s.stage === 'starting' ||
    s.steps.some(step => step.parallel && step.task === s.stage));
  const busy = working ? s.workers.filter(w => w.item).length : 0;
  const failed = s.counts?.failed ?? s.workers.reduce((sum,w) => sum+w.failed,0);
  const known = !!s.total || s.counts?.accepted != null;
  $('metrics').hidden = !known && !s.workers.length;
  $('planned').textContent = known ? s.total : '—';
  $('completed').textContent = s.counts?.succeeded ?? Math.max(0,s.done-failed);
  $('failures').textContent = failed;
  $('failures').classList.toggle('bad', !!failed);
  $('working').textContent = busy;
  $('remaining').textContent = known ? Math.max(0,s.total-s.done-busy) : '—';
  $('pool-count').textContent = s.workers.length;
  const issues = s.workers.filter(w => w.failed).length;
  $('issues').hidden = !issues;
  $('busy').textContent = (working ? busy + ' busy' : s.stopped ? 'Stopped' : 'Finished')
    + (issues ? ' · ' + issues + ' with failures' : '');
  $('busy').classList.toggle('live', working && busy > 0);
  $('processed').textContent = s.total ? s.done + ' / ' + s.total + ' processed' :
    s.active ? 'Waiting for progress' : s.done + ' processed';
  if (s.total || !s.active) {
    $('bar').max = s.total || 1;
    $('bar').value = s.done;
  } else $('bar').removeAttribute('value');
  $('waiting').textContent = s.active ? 'Workers appear when the workflow reports progress.' : 'No workers launched.';
  $('waiting').hidden = !!s.workers.length;
  const existing = new Map([...$('workers').children].map(node => [node.value,node]));
  for (const [i,w] of s.workers.entries()) {
    const state = workerStatus(s,w);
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
    const summary = artifactSummary(w.worker);
    const signature = [state,w.item,w.last,w.done,w.failed,w.measured,w.attempts,w.busy_ms,summary].join('|');
    if (card.dataset.signature === signature) continue;
    card.dataset.signature = signature;
    card.dataset.state = state;
    card.classList.toggle('issue', !!w.failed);
    card.querySelector('.badge').textContent = state;
    card.querySelector('.logs').textContent = reports.some(f => f.source === w.worker) ? 'Report →' : 'Logs →';
    const current = card.querySelector('.work-item');
    const totals = [w.attempts != null ? w.attempts+' attempts' : '',
      w.busy_ms != null ? elapsed(w.busy_ms/1000)+' busy' : ''].filter(Boolean).join(' · ');
    current.textContent = w.item || w.last || totals || (w.starting && working ? 'Waiting for RCC' :
      w.measured ? (w.done+w.failed)+' processed' : 'Item counts unavailable');
    current.title = current.textContent;
    card.querySelector('.worker-files').textContent = summary;
    card.querySelector('.finished').textContent = (w.measured ? w.done : '—') + ' completed';
    card.querySelector('.errors').textContent = (w.measured ? w.failed : '—') + ' failed';
    card.querySelector('.errors').classList.toggle('bad', !!w.failed);
    const marks = (w.recent || []).map(item => {
      const mark = element('i','',item.result);
      mark.title = item.item + ' · ' + (item.result === 'done' ? 'completed' : 'failed');
      return mark;
    });
    if (w.item && working) marks.push(element('i','','working'));
    const history = card.querySelector('.history');
    history.replaceChildren(...marks.slice(-24));
    history.hidden = !marks.length && !w.done && !w.failed;
    history.classList.toggle('totals', !marks.length);
    if (!marks.length && w.done+w.failed) {
      history.style.setProperty('--completed', 100*w.done/(w.done+w.failed)+'%');
      history.title = w.done+' completed · '+w.failed+' failed';
    }
  }
  for (const card of existing.values()) card.remove();
}

function activity(source, message) {
  if (/^(?:Collecting task |={4,}|Log \(html\): |\w+ status: PASS$)/.test(message.trimStart())) return '';
  return source === 'pipeline' ? message.replace(/^==> \[[^\]]+\] /,'') : message;
}

function workerSource(source) {
  return /^(worker|consumer)[-_ ]?\d+$/i.test(source) || selected?.workers?.some(w=>w.worker===source);
}

function timeline(recent = false) {
  const mode = recent ? 'activity' : $('view').value;
  const source = recent ? '' : $('source').value;
  const query = recent ? '' : $('find').value.trim().toLowerCase();
  const list = [];
  const include = (id, time, scope, message, style, repeat = 1, meta = '') => {
    if (!message || (source && !matchesSource({source:scope},source))) return;
    if (query && ![message,scope,meta].join(' ').toLowerCase().includes(query)) return;
    const last = list.at(-1);
    if (mode !== 'full' && last && last.scope === scope && last.message === message && last.meta === meta) {
      last.repeat += repeat;
      return;
    }
    list.push({id,time,scope,message,style,meta,repeat});
  };
  let index = 0;
  function insertEvents(before) {
    if (mode === 'full') return;
    while (index < logEvents.length && logEvents[index].after_line < before) {
      const e = logEvents[index++];
      const method = e.label.startsWith('Step · ');
      const keys = Object.entries(e.refs).filter(([key])=>key !== 'worker');
      const refs = keys.map(([key,value])=>key+' '+value).join(' · ');
      if (mode === 'activity' && ['Info','Debug'].includes(e.label) && !keys.length) continue;
      const label = method ? e.label.slice(7) : e.label;
      const style = /Exception|Failure|Error|FAIL|ERROR/.test(label) ? 'fail' :
        /Warning/.test(label) ? 'warn' : /PASS/.test(label) ? 'pass' : method ? 'method' : 'event';
      const message = [e.task || e.run,label].filter(Boolean).join(' · ');
      include('e'+e.seq,e.time,e.refs.worker || '@run',message,style,e.repeat,refs);
    }
  }
  if (mode !== 'steps') {
    for (const [seq,time,scope,raw] of rows) {
      insertEvents(seq);
      const prefix = '['+scope+'] ';
      const message = mode === 'activity' ? activity(scope, raw.startsWith(prefix) ? raw.slice(prefix.length) : raw) : raw;
      const style = /\b(error|failed|exception|traceback)\b(?!["']?\s*[:=]\s*0\b)/i.test(message) ? 'fail' :
        /\bwarn(ing)?\b/i.test(message) ? 'warn' : /\b(ok|success|passed|completed|archived)\b/i.test(message) ? 'pass' : '';
      include('c'+seq,time,scope,message,style);
    }
  }
  insertEvents(Infinity);
  return list;
}

function display() {
  if (page !== 'terminal') return;
  const mode = $('view').value;
  const lines = $('lines');
  const entries = timeline();
  lines.classList.toggle('raw',mode === 'full');
  const existing = new Map([...lines.children].map(row=>[row.dataset.seq,row]));
  let previous = null;
  for (const entry of entries) {
    const {id,time,scope,message,style,meta,repeat} = entry;
    let row = existing.get(id);
    existing.delete(id);
    if (!row || row.dataset.mode !== mode) {
      row?.remove();
      row = element('div','','line '+style);
      row.dataset.seq = id;
      row.dataset.mode = mode;
      const text = element('div',message);
      if (meta) text.append(element('small',meta));
      const source = element('span',scope === '@run' ? 'Run' : scope);
      source.title = source.textContent;
      row.append(element('time',time),source,text);
    }
    const text = row.lastChild;
    if (repeat > 1) text.dataset.repeat = '×'+repeat.toLocaleString();
    else delete text.dataset.repeat;
    const next = previous ? previous.nextSibling : lines.firstChild;
    if (row !== next) lines.insertBefore(row,next);
    previous = row;
  }
  for (const row of existing.values()) row.remove();
  lines.dataset.empty = $('find').value ? 'No lines match this filter.' :
    $('source').value ? 'No retained output for this source.' :
    selected?.active ? 'Waiting for task output…' : mode === 'activity' && rows.length ?
      'No highlights. Open Raw console for setup and diagnostics.' : 'No output for this view.';
  drawLogMap();
  if (following) lines.scrollTop = lines.scrollHeight;
  $('counter').textContent = entries.length+' shown · '+cursor.toLocaleString()+' console lines';
}

function markLine(line) {
  follow(false);
  $('lines').querySelector('.marked')?.classList.remove('marked');
  line.classList.add('marked');
  line.scrollIntoView({block:'center'});
}

function drawLogMap() {
  const list = $('lines');
  const failures = [...list.querySelectorAll('.fail')];
  $('log-map').hidden = !failures.length && list.childElementCount < 30;
  if ($('log-map').hidden) return;
  const jump = $('next-issue');
  jump.hidden = !failures.length;
  jump.textContent = 'Next error (' + failures.length + ')';
  jump.onclick = () => {
    const marked = list.querySelector('.marked');
    markLine(failures[(failures.indexOf(marked)+1)%failures.length]);
  };
  const groups = $('log-buckets');
  const length = Math.ceil(list.childElementCount/32);
  const items = [...list.children];
  let index = 0;
  for (let i=0; i<items.length; i+=length) {
    const part = items.slice(i,i+length);
    const line = part.find(n=>n.classList.contains('fail')) || part.find(n=>n.classList.contains('warn')) || part[0];
    let tick = groups.children[index++];
    if (!tick) {
      tick = element('button','');
      groups.append(tick);
    }
    tick.className = line.classList.contains('fail') ? 'fail' : line.classList.contains('warn') ? 'warn' : '';
    tick.title = 'Jump to line ' + line.dataset.seq.slice(1) + ' · ' + line.firstChild.textContent;
    tick.setAttribute('aria-label',tick.title);
    tick.onclick = () => markLine(line);
  }
  while (groups.childElementCount > index) groups.lastChild.remove();
}

function filterLogs() {
  logState();
  display();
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

let logEvents = [], logLimited = false, logFrame;

function addEvents(packet) {
  logLimited ||= packet.limited;
  const last = logEvents.at(-1)?.seq || 0;
  const fresh = packet.events.filter(e => e.seq > last);
  if (!fresh.length) return;
  // The receiver assigns the growing group a new cursor. Replace its earlier version.
  const head = fresh[0];
  if (head.repeat && last >= head.seq - head.repeat + 1) logEvents.pop();
  logEvents = logEvents.concat(fresh).slice(-512);
  const sources = new Set([...$('source').options].map(o=>o.value));
  if (!sources.has('@workers') && fresh.some(e=>workerSource(e.refs.worker)))
    $('source').add(new Option('All workers','@workers'));
  for (const scope of new Set(fresh.map(e=>e.refs.worker || '@run'))) {
    if (!sources.has(scope)) $('source').add(new Option(scope === '@run' ? 'Run events' : scope,scope));
  }
}

function logState() {
  const s = selected;
  if (!s) return;
  const errors = s.send_errors || 0;
  const note = $('log-note');
  note.hidden = !errors && !s.limited && !logLimited;
  note.textContent = errors ? 'Robocorp reported '+errors.toLocaleString()+' log delivery errors. Check the saved report for missing events.' :
    'Some live events could not be decoded. The console and saved reports are still available.';
  for (const button of $('log-modes').children) {
    button.hidden = button.value === 'steps' && !logEvents.length;
    button.setAttribute('aria-pressed',String(button.value === $('view').value));
  }
  const scope = $('source').value;
  const unscoped = logEvents.some(e=>e.label.startsWith('Step · ') && !e.refs.worker);
  $('show-steps').hidden = !logEvents.length;
  $('run-steps').hidden = !unscoped || !scope || scope === '@run' || $('view').value === 'full';
  const current = s.workers?.filter(w=>w.item && (!scope || scope === '@workers' || scope === w.worker)) || [];
  const step = logEvents.findLast(e=>e.label.startsWith('Step · ') &&
    (!scope || matchesSource({source:e.refs.worker || '@run'},scope)));
  const task = logEvents.findLast(e=>e.task && (!scope || matchesSource({source:e.refs.worker || '@run'},scope)));
  const stage = s.stage && !['starting','done'].includes(s.stage) ? s.stage : '';
  const action = current.length ? current.map(w=>w.worker+' · '+w.item).join('   /   ') :
    stage || (step ? [step.task,step.label.slice(7)].filter(Boolean).join(' · ') : task?.task);
  $('current').hidden = !s.active || !action || $('view').value === 'full';
  $('now-label').textContent = current.length ? 'Working' : stage ? 'Stage' : 'Last observed';
  $('now').textContent = action || '';
  $('now').title = action || '';
  $('now-count').textContent = s.total ? s.done+' / '+s.total+' processed' : step?.repeat ? step.repeat.toLocaleString()+' calls' : '';
}
function queueLogPaint() {
  if (logFrame || page !== 'terminal') return;
  logFrame = requestAnimationFrame(()=>{
    logFrame = 0;
    if (page !== 'terminal') return;
    logState();
    if (following) display();
  });
}
for (const button of $('log-modes').children) button.onclick = () => {
  $('view').value = button.value;
  $('view').onchange();
};

function recentActivity() {
  const events = $('events');
  events.replaceChildren(...timeline(true).slice(-4).map(({time,scope,message,repeat,style}) => {
    const line = element('div','','line '+style);
    line.append(element('time',time),element('span',scope === '@run' ? 'Run' : scope),
      element('div',message+(repeat > 1 ? ' ×'+repeat.toLocaleString() : '')));
    return line;
  }));
  events.dataset.empty = selected.active ? 'Waiting for activity…' : 'No activity recorded.';
}

function addLines(batch, final) {
  if (batch.length) {
    cursor = batch.at(-1)[0];
    rows = rows.concat(batch).slice(-512);
    const sources = new Set([...$('source').options].map(o => o.value));
    if (!sources.has('@workers') && batch.some(line=>workerSource(line[2])))
      $('source').add(new Option('All workers','@workers'));
    for (const source of new Set(batch.map(line => line[2]))) {
      if (!sources.has(source)) $('source').add(new Option(source, source));
    }
  }
  queueLogPaint();
  $('connection').textContent = final ? 'Run ended · up to 512 lines retained' : 'Live output';
}

async function watch() {
  stream?.abort();
  const current = stream = new AbortController();
  let watched = run, after = cursor, eventAfter = logEvents.at(-1)?.seq || 0;
  while (!current.signal.aborted) {
    try {
      const res = await request('stream?run=' + watched + '&after=' + after + '&event_after=' + eventAfter);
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
          if (watched !== packet.run) after = eventAfter = 0;
          watched = packet.run;
          if (packet.lines.length) after = packet.lines.at(-1)[0];
          if (packet.events.length) eventAfter = packet.events.at(-1).seq;
          liveStatus(packet.state);
          if (run === packet.run && selected) {
            showState(packet.state);
            addEvents(packet);
            addLines(packet.lines.filter(line => line[0] > cursor), packet.final);
            if (page === 'monitor' && (packet.lines.length || packet.events.length || packet.final)) recentActivity();
            if (page === 'monitor' && packet.events.length) logState();
          }
          if (packet.final) {
            if (browsing()) loadRuns();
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

function runOptions(item, choice) {
  const panel = $('parameters');
  panel.replaceChildren();
  if (choice.steps) {
    const route = choice.steps.map(s => s.task + (s.parallel ? ' × workers' : '')).join(' · ');
    panel.append(element('small', 'Possible tasks · ' + route));
  }
  if (choice.fields.length) panel.append(element('small','Optional inputs detected in the project. Blank fields leave the environment unchanged.'));
  const fields = new Map();
  for (const key of choice.fields) {
    const label = element('label',key);
    const input = element('input','');
    input.placeholder = 'Leave unchanged';
    input.autocomplete = 'off';
    if (key === choice.scope?.live) input.placeholder = '1 to enable live output';
    if (/(MAX_WORKERS|WORKER_COUNT)$/.test(key)) {
      input.type = 'number';
      input.min = 1;
      input.max = 16;
    }
    input.maxLength = 1024;
    fields.set(key,input);
    label.append(input);
    panel.append(label);
  }
  const environment = element('select','');
  if (item.environments.length && choice.group !== 'workflows') {
    const label = element('label','Work-item environment');
    environment.add(new Option('Use project environment',''));
    for (const path of item.environments) environment.add(new Option(path, path));
    label.append(environment);
    panel.append(label);
  }
  return () => ({
    inputs:Object.fromEntries([...fields].filter(([,input]) => input.value.trim()).map(([key,input]) => [key,input.value.trim()])),
    environment:environment.value
  });
}

async function start(item, choice) {
  if (active) return;
  const {group, task} = choice;
  const options = runOptions(item, choice);
  const script = group === 'workflows';
  const reason = script ? 'Runs this local Bash script with your permissions. It controls the steps and their order.' :
    'Runs this RCC task with your permissions. Only run robots you trust.';
  if (!await confirmAction('Run ' + task + '?', item.path, reason, script ? 'Run workflow' : 'Run task')) return;
  $('error').textContent = '';
  setBusy(true);
  try {
    const res = await request('start', {path:item.path, group, task, ...options()});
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
  refreshOverview();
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
  refreshOverview();
  $('no-runs').textContent = $('runs').childElementCount ? 'No runs match these filters.' :
    'Your runs will appear here. Choose a task in Robots to start.';
}
$('run-search').oninput = $('outcome').onchange = filterRuns;

function elapsed(seconds) {
  const n = Math.max(0, Math.round(seconds));
  return n < 60 ? n + 's' : Math.floor(n/60) + 'm ' + n%60 + 's';
}

const pages = {library:'Robots', activity:'Activity', monitor:'Overview', 'worker-heading':'Workers',
  report:'Reports', terminal:'Logs', artifacts:'Artifacts'};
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
    element('span',s.finished ? elapsed(s.finished - s.started) : 'Live'), element('span',s.results + ' ›'));
  row.onclick = () => openRun(s);
  return row;
}

async function loadRuns() {
  try {
    const runs = await (await request('runs')).json();
    setHistory(runs);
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
  navigate('monitor', {run:s.run, auto:!s.stage});
}

function openLogs(source = '') {
  const matches = selected?.active ? [] : reports.filter(f => matchesSource(f,source));
  const report = matches.length === 1 ? matches[0] : null;
  navigate(report ? 'report' : 'terminal', {source, view:'activity', id:report?.id});
}

function navigate(next, options = {}) {
  const workspace = ['library','activity'].includes(next);
  const target = workspace ? '' : options.run || run;
  if (next === page && target === run && !options.source && options.id == null) return;
  const drill = options.source || options.fileSource || options.id != null || options.view != null;
  if (page === 'terminal') history.replaceState({...history.state,find:$('find').value,
    following,offset:$('lines').scrollTop},'');
  const sameRun = target && target === run && !drill && !history.state.source && page !== 'terminal';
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
  clearInterval(taskClock);
  taskClock = null;
  run = state.run;
  if (changed) {
    $('stage-chart').setAttribute('aria-pressed','false');
    $('stage-chart').textContent = 'Compare durations';
    $('worker-chart').setAttribute('aria-pressed','false');
    $('worker-chart').textContent = 'Compare workers';
    selected = null;
    files = [];
    workerFiles.clear();
    $('worker-metric').value = 'processed';
    reports = [];
    revision = -1;
    rows = [];
    cursor = 0;
    logEvents = [];
    logLimited = false;
    $('log-note').hidden = true;
    for (const id of ['files','events','workers','outputs','lines','report-choice']) $(id).replaceChildren();
    $('issues').setAttribute('aria-pressed','false');
    $('workers').classList.remove('issues-only');
    $('file-search').value = '';
    $('file-source').replaceChildren();
    fileGroup = 'results';
    $('compare-files').setAttribute('aria-pressed','false');
  }
  if (page !== 'report' || changed) clearPreview();
  $('error').textContent = '';
  expand(false);
  $('library').hidden = $('library-heading').hidden = page !== 'library';
  $('library-tools').hidden = page !== 'library' || !$('empty').hidden;
  $('activity').hidden = page !== 'activity';
  $('monitor').hidden = browsing() || changed;
  if (browsing()) loadRuns();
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
        if (selected.stage) $('source').add(new Option('All workers', '@workers'));
        $('view').value = 'activity';
        addEvents(detail);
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
      $('view').value = state.view || 'activity';
      selectSource(state.source);
      $('find').value = state.find || '';
      follow(state.following !== false);
      if (!following) {
        filterLogs();
        $('lines').scrollTop = state.offset || 0;
      }
    }
    showState(selected);
    if (page === 'monitor') recentActivity();
    logState();
    paintFiles();
  }
  updateTabs();
  window.scrollTo(0, state.scroll || 0);
}

function updateTabs() {
  document.body.dataset.page = page;
  refreshOverview();
  document.title = [pages[page],selected?.title,'Robot Runner'].filter(Boolean).join(' · ');
  for (const button of sections) {
    const id = button.dataset.page;
    button.hidden = id === 'report' && !reports.length && page !== id;
    if (id === 'worker-heading') button.hidden = !selected?.workers?.length && !selected?.steps?.some(step => step.parallel);
    if (id === page) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  }
}
for (const button of sections) button.onclick = () => {
  const next = button.dataset.page;
  if (page === 'terminal' && next === 'report' && reports.some(f => matchesSource(f,$('source').value))) {
    navigate('report',{source:$('source').value});
  } else if (page === 'report' && next === 'terminal' && selected.stage && previewId != null) {
    $('report-console').click();
  } else navigate(next);
};
window.onpopstate = restore;
$('failed-workers').onclick = () => {
  $('workers').classList.add('issues-only');
  $('issues').setAttribute('aria-pressed','true');
  navigate('worker-heading');
};
$('show-console').onclick = () => navigate('terminal');
$('show-steps').onclick = () => navigate('terminal',{view:'steps'});
$('run-steps').onclick = () => navigate('terminal',{view:'steps',source:'@run'});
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
  return source === '@workers' ? workerSource(file.source) : file.source === source;
}

async function loadFiles(s) {
  revision = s.revision;
  try {
    const manifest = await (await request('runs/' + s.run + '/artifacts')).json();
    if (s.run !== run || s.revision !== revision) return;
    files = manifest;
    indexWorkerFiles();
    if (selected.workers?.length) workerView(selected);
    const source = $('file-source');
    const previous = source.value;
    const sources = [...new Set(files.map(f=>f.source))];
    source.replaceChildren(new Option('All sources',''),...sources.map(s=>new Option(s,s)));
    source.hidden = sources.length < 2;
    if (sources.includes(previous)) source.value = previous;
    const html = files.filter(f => f.kind === 'html' && f.size);
    const folders = new Set(html.map(f => f.name.slice(0, f.name.lastIndexOf('/')+1)));
    reports = html.concat(files.filter(f => f.kind === 'events' &&
      (f.id === history.state.id || !folders.has(f.name.slice(0, f.name.lastIndexOf('/')+1)))));
    for (const card of $('workers').children) {
      card.querySelector('.logs').textContent = reports.some(f => f.source === card.value) ? 'Report →' : 'Logs →';
    }
    renderOutputs(selected,outcome(selected) === 'Failed');
    if (page === 'monitor' && history.state.auto && !s.stage && reports.length && !s.active) {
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
  if (page === 'artifacts') {
    const source = history.state.fileSource;
    if (source && workerFiles.has(source)) {
      $('file-source').value = source;
      $('file-search').value = '';
      fileGroup = workerFiles.get(source).count ? 'results' : 'diagnostics';
    }
    filterFiles();
  }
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

let fileGroup = 'results';

function visibleFiles() {
  const query = $('file-search').value.trim().toLowerCase();
  const source = $('file-source').value;
  return files.filter(f => f.diagnostic === (fileGroup === 'diagnostics') &&
    (!source || f.source === source) && f.name.toLowerCase().includes(query));
}

async function readPreview(file) {
  const path = 'runs/'+run+'/artifacts/'+file.id;
  try {
    return await (await request(path+'/text')).json();
  } catch (e) {
    if (!(e.status >= 500 || e instanceof SyntaxError)) throw e;
  }

  // A failed preview must not require buffering an entire download.
  const limit = 64 * 1024;
  const response = await request(path);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(Math.min(file.size,limit));
  let offset = 0;
  try {
    while (offset < bytes.length) {
      const {value,done} = await reader.read();
      if (done) throw Error('Incomplete preview. Download the original file.');
      const part = value.subarray(0,bytes.length-offset);
      bytes.set(part,offset);
      offset += part.length;
    }
  } finally {
    await reader.cancel();
  }
  if (bytes.includes(0)) throw Error('No text preview. Download the original file.');
  return {content:new TextDecoder().decode(bytes),truncated:file.size > limit};
}

function previewButton(file, row) {
  const button = element('button','Preview','jump');
  button.setAttribute('aria-expanded','false');
  button.setAttribute('aria-label','Preview ' + file.name);
  button.onclick = async () => {
    const old = $('files').querySelector('.text-preview');
    if (old) {
      const trigger = old.previousElementSibling.querySelector('[aria-expanded]');
      trigger.setAttribute('aria-expanded','false');
      trigger.textContent = 'Preview';
      old.remove();
      if (trigger === button) return;
    }
    button.setAttribute('aria-expanded','true');
    button.textContent = 'Close';
    const preview = element('div','','text-preview');
    const body = element('pre','Loading…');
    body.tabIndex = 0;
    preview.append(body);
    row.after(preview);
    try {
      const data = await readPreview(file);
      body.textContent = data.content || 'Empty file';
      if (data.truncated) preview.prepend(element('small','Showing the first 64 KiB. Download for the full file.'));
    } catch (e) { body.textContent = e.message; }
  };
  row.append(button);
}

function filterFiles() {
  const results = files.filter(f=>!f.diagnostic);
  const diagnostics = files.length - results.length;
  const matches = visibleFiles();
  for (const button of $('file-groups').children) {
    button.textContent = button.value === 'results' ? 'Results '+results.length : 'Diagnostics '+diagnostics;
    button.setAttribute('aria-pressed',String(button.value === fileGroup));
  }
  refreshOverview();
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  const outputBytes = results.reduce((sum,f)=>sum+f.size,0);
  const visibleBytes = matches.reduce((sum,f)=>sum+f.size,0);
  $('size').textContent = matches.length+' shown · '+humanSize(visibleBytes)+' · '+
    (fileGroup === 'results' ? 'Task output and reports' : 'Runtime files and supporting logs');
  $('compare-files').hidden = matches.length < 2;
  $('compare-files').textContent = $('compare-files').getAttribute('aria-pressed') === 'true' ? 'Hide comparison' : 'Compare sizes';
  $('get-results').disabled = !results.length;
  $('get-results').onclick = () => downloadFile($('get-results'), null, outputBytes, true);
  $('get-results').title = 'All results, including files outside this search · '+humanSize(outputBytes);
  $('get-all').title = 'Results and diagnostics · '+humanSize(bytes);
  $('get-all').disabled = !files.length;
  $('get-all').onclick = () => downloadFile($('get-all'), null, bytes);
  const list = $('files');
  list.replaceChildren();
  if (!matches.length) {
    const empty = element('div', $('file-search').value || $('file-source').value ? 'No matching files in this group.' :
      selected.active ? 'Files appear as reports finish and the run ends.' :
      fileGroup === 'diagnostics' ? 'No diagnostic files captured.' : 'No task output or reports captured.', 'empty-list');
    const other = fileGroup === 'results' ? 'diagnostics' : 'results';
    if (other === 'diagnostics' ? diagnostics : results.length) {
      const open = element('button','Show '+other+' →','jump');
      open.onclick = () => $('file-groups').querySelector('[value="'+other+'"]').click();
      empty.append(open);
    }
    list.append(empty);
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
      } else if (f.text) previewButton(f,row);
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
$('file-source').onchange = filterFiles;
for (const button of $('file-groups').children) button.onclick = () => {
  fileGroup = button.value;
  filterFiles();
};
$('compare-files').onclick = () => {
  const button = $('compare-files');
  button.setAttribute('aria-pressed',String(button.getAttribute('aria-pressed') !== 'true'));
  filterFiles();
};

async function downloadFile(button, file, bytes, resultsOnly = false) {
  const filename = file ? file.name.split('/').at(-1) : 'runner-' + run + (resultsOnly ? '-results.zip' : '.zip');
  const path = 'runs/' + run + '/artifacts' + (file ? '/' + file.id : resultsOnly ? '.zip?results_only=true' : '.zip');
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
  history.replaceState({...history.state,auto:false,source:$('source').value}, '');
  filterLogs();
};
$('view').onchange = () => {
  history.replaceState({...history.state, auto:false, view:$('view').value}, '');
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
setupOverview();
paintTheme(root.dataset.theme);
request('library').then(res => res.json()).then(library).catch(error);
initialize();
