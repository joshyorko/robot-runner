'use strict';

// The buttons are the chart. Their geometry, hit targets and labels work even
// before the worker paints or when the browser has no WebGL support.
let summaries = [], projection, redraw, focusIndex = -1, selectedMap = '', collapsedMap = false;
let renderer, visibility, visibleMap = false, unavailable = false, previousFrame = '';
let preferTasks = true;
function setHistory(list) {
  summaries = list;
  refreshOverview();
}
function refreshOverview() {
  if (!redraw) redraw = requestAnimationFrame(renderOverview);
}

function historyMap() {
  const query = $(page === 'library' ? 'search' : 'run-search').value.trim().toLowerCase();
  const outcomeFilter = page === 'activity' && $('outcome').value;
  const list = summaries.map(s => s.run === latest?.run ? {...s,...latest} : s);
  if (latest?.run && !list.some(s => s.run === latest.run)) list.unshift(latest);
  const visible = list.filter(s => (!outcomeFilter || outcome(s) === outcomeFilter) &&
    (s.robot+' '+s.title).toLowerCase().includes(query));
  if (!visible.length) return;
  const failed = visible.filter(s => outcome(s) === 'Failed');
  const time = new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
  return {
    title:'Run duration', mode:'history', host:page === 'activity' ? $('runs').parentElement : $('library'),
    before:page === 'activity' ? document.querySelector('.run-columns') : $('columns'),
    summary:visible.length + (visible.length === 1 ? ' run' : ' runs') + ' · ' + failed.length + ' failed',
    action:failed.length ? ['Latest failure',()=>openRun(failed[0])] : null,
    items:visible.reverse().map(s => {
      const seconds = Math.max(0,(s.finished || Date.now()/1000) - s.started);
      const clock = time.format(new Date(s.started*1000));
      return {id:s.run, name:clock, heading:s.title, amount:seconds, unit:seconds<1 ? '<1s' : elapsed(seconds), status:outcome(s),
        detail:s.title+' · '+clock+' · '+s.results+' results', action:'Open run', open:()=>openRun(s)};
    })
  };
}

function taskMap() {
  const cards = [];
  for (const [card,{item}] of libraryCards) {
    if (!card.hidden) cards.push({card,item,count:item.tasks.length + item.devTasks.length});
  }
  if (!cards.length) return;
  if (cards.length === 1) {
    const {item} = cards[0];
    const groups = new Map();
    for (const choice of item.choices) {
      const name = choice.group === 'devTasks' ? 'Developer' : choice.steps ? 'Workflows' : choice.kind;
      if (!groups.has(name)) groups.set(name,[]);
      groups.get(name).push(choice);
    }
    if (groups.size < 2) return;
    return {title:'Task launcher',mode:'tasks',host:$('library'),before:$('columns'),summary:item.name,
      items:[...groups].map(([name,choices])=>({
        id:item.path+'/'+name, name, amount:choices.length, robot:item, choices:choices.reverse(),
        detail:item.name+' · '+name, unit:String(choices.length), status:'Unknown', action:'Review task'
      }))};
  }
  const items = cards.sort((a,b)=>b.count-a.count).slice(0,10).map(({card,item,count})=>({
    id:item.path,name:item.name,amount:count,unit:count + (count === 1 ? ' task' : ' tasks'),status:'Unknown',
    robot:item,choices:item.choices.filter(c=>c.group!=='workflows').reverse(),
    detail:item.name+' · '+item.tasks.length+' tasks · '+item.devTasks.length+' developer',
    action:'Show tasks',open:()=>{
      reveal(card,true);
      if (!item.tasks.length) openLibraryDeveloper(libraryCards.get(card));
      card.querySelector('.open-robot').focus({preventScroll:true});
      card.scrollIntoView({block:'nearest'});
    }
  }));
  return {title:'Task launcher',mode:'tasks',host:$('library'),before:$('columns'),items,
    summary:cards.length > items.length ? 'Top '+items.length+' of '+cards.length+' robots' : 'Select a level to inspect a task'};
}

function runMap(s) {
  if (!s) return;
  if (page === 'monitor' && s.steps?.length && $('stage-chart').getAttribute('aria-pressed') === 'true') {
    const failed = s.workers.filter(w => w.failed);
    const items = s.steps.map(step=>{
      const {task,source,parallel} = step;
      const result = s.stage_results[task];
      const current = s.stage === task && s.active;
      const status = result === 'failed' || (parallel && failed.length) ? 'Failed' :
        result === 'skipped' ? 'Stopped' : current ? 'Running' : 'Unknown';
      const seconds = s.durations[task];
      return {id:task,name:task,status,amount:seconds || 0,unit:result === 'skipped' ? 'Skipped' :
        seconds == null ? 'Observed' : seconds < 1 ? '<1s' : elapsed(seconds),
        detail:task+' · '+(result || (current ? 'Running' : 'Observed'))+(parallel ? ' · '+s.workers.length+' workers' : ''),
        progress:parallel && s.total ? s.done/s.total : null,
        action:'Open logs',open:()=>openLogs(source)};
    });
    return {title:'Stage duration',summary:'Observed this run',host:$('stages'),mode:'stages',items,
      action:null};
  }
  if (page === 'worker-heading' && s.workers?.length && $('worker-chart').getAttribute('aria-pressed') === 'true') {
    const filtered = $('workers').classList.contains('issues-only');
    const workers = s.workers.filter(w=>!filtered || w.failed);
    const metric = $('worker-metric').value;
    const items = workers.map(w=>{
      const files = workerFiles.get(w.worker);
      const activity = workerStatus(s,w);
      const done = w.done+w.failed;
      const amount = metric === 'processed' ? done : metric === 'files' ? files?.count || 0 : files?.bytes || 0;
      const unit = metric === 'processed' ? (w.measured ? done+' processed' : 'No count') :
        !files?.count ? 'No files' : metric === 'files' ? amount+' files' : humanSize(amount);
      const openFiles = metric !== 'processed' && files;
      return {
        id:w.worker,name:w.worker,amount,unit,activity,
        failedPart:metric === 'processed' ? w.failed/(done || 1) : 0,
        status:w.failed || w.abandoned ? 'Failed' : activity === 'Stopped' ? 'Stopped' :
          activity === 'Working' ? 'Running' : activity === 'Finished' ? 'Completed' : 'Unknown',
        detail:[w.worker,w.measured ? w.done+' completed · '+w.failed+' failed' : 'Item counts unavailable',
          w.attempts != null && w.attempts !== done ? w.attempts+' attempts' : '',
          w.abandoned ? w.abandoned+' abandoned' : '',artifactSummary(w.worker)].filter(Boolean).join(' · '),
        fileSource:files ? w.worker : null,
        action:openFiles ? 'View artifacts' : 'Open logs',
        open:()=>openFiles ? navigate('artifacts',{fileSource:w.worker}) : openLogs(w.worker)
      };
    });
    const known = workers.every(w=>w.measured);
    const total = items.reduce((sum,item)=>sum+item.amount,0);
    const summary = metric === 'processed' ? (known ? total+' processed' : 'Partial worker counts') :
      metric === 'files' ? total+' linked artifacts' : humanSize(total)+' linked';
    return {title:'Compare workers',host:$('worker-page'),before:$('workers'),mode:'workers',summary,items};
  }
  if (page === 'artifacts' && files.length > 1 && $('compare-files').getAttribute('aria-pressed') === 'true') {
    const ranked = visibleFiles().sort((a,b)=>b.size-a.size);
    if (ranked.length < 2) return;
    const items = ranked.slice(0,8).map(f=>({
      id:String(f.id),name:f.name.split('/').at(-1),amount:f.size,unit:humanSize(f.size),status:'Unknown',
      detail:f.name,action:f.kind === 'file' ? 'Find file' : 'View log',open:()=>{
        if (f.kind === 'file') {
          $('file-search').value = f.name;
          filterFiles();
          $('file-search').focus();
        } else {
          if (!reports.includes(f)) reports.push(f);
          navigate('report',{id:f.id});
        }
      }
    }));
    return {title:'Largest files',host:$('artifacts'),before:$('files'),mode:'history',
      summary:items.length+' of '+ranked.length,items};
  }
}

function renderOverview() {
  redraw = 0;
  const panel = $('navigator');
  const tasks = page === 'library' && taskMap();
  const runs = browsing() && historyMap();
  const data = (preferTasks && tasks) || runs || tasks || runMap(selected);
  $('map-switch').hidden = !tasks || !runs;
  $('map-switch').textContent = preferTasks ? 'Run history' : 'Task launcher';
  panel.hidden = !data?.items.length;
  if (panel.hidden) {
    renderer?.postMessage({hidden:true});
    previousFrame = '';
    return;
  }
  if (panel.parentElement !== data.host) data.host.insertBefore(panel,data.before || null);
  const prior = projection;
  projection = data;
  const mapKey = page + data.title + (run || '');
  const changed = selectedMap !== mapKey;
  if (changed) {
    focusIndex = -1;
    selectedMap = mapKey;
    $('map-scroll').scrollLeft = 0;
  }
  $('map-title').textContent = data.title;
  $('worker-metric').hidden = data.mode !== 'workers';
  $('map-summary').textContent = data.summary;
  $('map-action').hidden = !data.action;
  if (data.action) {
    $('map-action').textContent = data.action[0] + ' →';
    $('map-action').onclick = data.action[1];
  }
  if (collapsedMap) return;
  const bars = $('bars');
  const max = Math.max(1,...data.items.map(item => item.amount));
  const width = data.items.length > 10 ? 56 : 96;
  $('plot').style.minWidth = (width * data.items.length)+'px';
  data.items.forEach((item,i)=>{
    const old = prior?.items[i];
    item.tier = item.choices ?
      (old?.id === item.id && old.amount === item.amount ? old.tier : item.amount-1) : -1;
    let b = bars.children[i];
    if (!b) {
      b = element('button','');
      b.append(element('strong',''),element('small',''));
      b.onfocus = b.onpointerenter = () => focusColumn(i);
      b.onpointermove = e => {
        const item = projection.items[i];
        if (item?.tier < 0 || !item?.choices || item.amount>12 || e.pointerType==='touch') return;
        const rect = b.getBoundingClientRect();
        const height = rect.height-48;
        const ratio = (rect.bottom-48-e.clientY-24)/((height-41)*item.value);
        if (ratio < -.02 || ratio > 1.05) return;
        selectTier(i,Math.min(item.amount-1,Math.max(0,Math.floor(ratio*item.amount))));
      };
      b.onclick = () => {
        const current = projection.items[i];
        const choice = current.choices?.[current.tier];
        if (choice) {
          if (!active) start(current.robot,choice);
        } else current.open();
      };
      bars.append(b);
    }
    const label = [item.detail,item.unit,item.activity || (item.status === 'Unknown' ? '' : item.status),item.action].filter(Boolean).join(' · ');
    if (item.activity) b.dataset.activity = item.activity;
    else delete b.dataset.activity;
    if (b.title !== label) {
      b.firstChild.textContent = item.name;
      b.lastChild.textContent = item.unit;
      b.title = label;
      b.setAttribute('aria-label',label);
    }
    b.dataset.outcome = item.status;
    item.value = item.amount / max;
    b.style.setProperty('--value',item.value);
  });
  while (bars.childElementCount > data.items.length) bars.lastChild.remove();
  let index = data.items.findIndex(item => item.status === 'Failed');
  if (index === -1) index = data.items.findIndex(item => item.status === 'Running');
  if (focusIndex === -1 || focusIndex >= data.items.length)
    focusIndex = index >= 0 ? index : data.title === 'Run duration' ? data.items.length-1 : 0;
  focusColumn(focusIndex);
  if (changed && data.title === 'Run duration') $('map-scroll').scrollLeft = $('map-scroll').scrollWidth;
  drawMap();
}

function selectTier(index,tier) {
  const item = projection.items[index];
  if (item.tier === tier) return;
  item.tier = tier;
  focusColumn(index);
  drawMap();
}

function focusColumn(index) {
  const item = projection?.items[index];
  if (!item) return;
  const bars = $('bars');
  bars.querySelector('[data-focus]')?.removeAttribute('data-focus');
  bars.children[index].dataset.focus = '';
  const button = $('map-open');
  $('map-files').hidden = !item.fileSource;
  const byFiles = item.action === 'View artifacts';
  $('map-files').textContent = byFiles ? 'Open logs →' : 'View artifacts →';
  $('map-files').onclick = () => byFiles ? openLogs(item.fileSource) : navigate('artifacts',{fileSource:item.fileSource});
  const choice = item.choices?.[item.tier];
  if (choice) bars.children[index].setAttribute('aria-label',item.name+' · '+choice.task+' · Review task');
  const kind = $('map-kind');
  kind.textContent = choice || (!item.activity && item.status === 'Unknown') ? item.unit : (item.activity || item.status) + ' · '+item.unit;
  kind.dataset.outcome = item.status;
  $('map-name').textContent = item.heading || item.name;
  $('map-info').textContent = item.detail.replace((item.heading || item.name)+' · ','');
  $('map-info').hidden = !!choice;
  const picker = $('task-select');
  picker.hidden = !choice;
  if (choice) {
    if (picker.robot !== item.robot || picker.groupId !== item.id) {
      picker.robot = item.robot;
      picker.groupId = item.id;
      picker.replaceChildren(...item.choices.map((c,i)=>new Option((c.group==='devTasks'?'Developer · ':'')+c.task,i)).reverse());
    }
    picker.value = item.tier;
    picker.onchange = () => selectTier(index,Number(picker.value));
  }
  button.textContent = choice ? (active ? 'Run in progress' : 'Review task →') : item.action + ' →';
  button.disabled = !!choice && active;
  button.onclick = choice ? () => start(item.robot,choice) : item.open;
  if (focusIndex !== index) renderer?.postMessage({focus:index});
  focusIndex = index;
}

function drawMap() {
  if (unavailable || !projection || document.hidden || !visibleMap || collapsedMap || $('navigator').hidden) {
    renderer?.postMessage({hidden:true});
    previousFrame = '';
    return;
  }
  const plot = $('plot');
  const width = plot.clientWidth, height = plot.clientHeight - 48;
  if (!width || height <= 0) return;
  const data = {width,height,mode:projection.mode,dpr:Math.min(2,devicePixelRatio,3200/width),
    motion:!reducedMotion.matches,hidden:false,dark:root.dataset.mode==='dark',focus:focusIndex,
    columns:projection.items.map(({value,status,progress,amount,tier,failedPart},i)=>({
      id:String(i),value,status,progress:progress ?? null,active:status==='Running',
      layers:tier>=0 && amount<=12 ? amount : 1, tier, failedPart
    }))};
  const frame = JSON.stringify(data);
  if (previousFrame === frame) return;
  previousFrame = frame;
  if (renderer) return renderer.postMessage(data);
  const canvas = document.createElement('canvas');
  function fallback() {
    unavailable = true;
    renderer?.terminate();
    renderer = null;
    canvas.remove();
    plot.classList.remove('ready');
  }
  try {
    if (!canvas.transferControlToOffscreen) return fallback();
    renderer = new Worker('/ui/scene.js',{type:'module'});
    renderer.onerror = fallback;
    renderer.onmessage = e => e.data === 'ready' ? plot.classList.add('ready') : fallback();
    canvas.setAttribute('aria-hidden','true');
    plot.prepend(canvas);
    data.canvas = canvas.transferControlToOffscreen();
    renderer.postMessage(data,[data.canvas]);
  } catch { fallback(); }
}

function setupOverview() {
  $('worker-metric').onchange = refreshOverview;
  $('map-switch').onclick = () => {preferTasks = !preferTasks;refreshOverview();};
  $('map-toggle').onclick = () => {
    collapsedMap = !collapsedMap;
    $('chart-area').hidden = collapsedMap;
    $('map-toggle').textContent = collapsedMap ? 'Expand' : 'Collapse';
    $('map-toggle').setAttribute('aria-expanded',String(!collapsedMap));
    refreshOverview();
  };
  $('bars').onkeydown = e => {
    const i = [...$('bars').children].indexOf(e.target);
    const item = projection.items[i];
    if (item?.tier >= 0 && ['ArrowUp','ArrowDown'].includes(e.key)) {
      e.preventDefault();
      selectTier(i,Math.min(item.amount-1,Math.max(0,item.tier+(e.key==='ArrowUp' ? 1 : -1))));
      return;
    }
    const step = {ArrowRight:i+1,ArrowLeft:i-1,Home:0,End:projection.items.length-1}[e.key];
    if (step == null) return;
    e.preventDefault();
    $('bars').children[step]?.focus();
  };
  if (!window.Worker || !window.IntersectionObserver || !window.ResizeObserver) return;
  visibility = new IntersectionObserver(entries=>{
    visibleMap = entries.at(-1).isIntersecting;
    drawMap();
  });
  visibility.observe($('plot'));
  new ResizeObserver(drawMap).observe($('plot'));
  document.addEventListener('visibilitychange',drawMap);
}
