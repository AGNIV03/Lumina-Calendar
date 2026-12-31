import { api } from './api.js';
import * as D from './dates.js';
import { PRIORITIES, priorityOf, priorityFlag } from './priority.js';

const MAX_PER_DAY = 4;
const MAX_TASKS = 5; // overdue and undated lists, so a backlog can't bury the rest

let retryTimer = null;
let loadSeq = 0;
let options = { widgetSections: {}, widgetShow: 'all', widgetTaskList: '' };
const expanded = new Set(); // lists opened with "+N more"; survives the periodic re-render

async function load() {
  const start = D.startOfDay(new Date());
  const end = D.addDays(start, 32); // level-4 events surface a month early
  const seq = ++loadSeq;
  let items = { events: [], tasks: [] };
  let problem = '';
  try {
    options = await api.getWidgetOptions();
    items = await api.getItems({ start: start.toISOString(), end: end.toISOString() });
    problem = items.errors?.[0] || '';
  } catch {
    problem = "Can't reach Google.";
  }
  if (seq !== loadSeq) return; // a newer load superseded this one
  render(items, problem);
  clearTimeout(retryTimer);
  if (problem) retryTimer = setTimeout(load, 15_000);
}

// ---------- status line: a lasting problem, or a short-lived message ----------
const noteEl = document.getElementById('w-note');
let problemText = '';
let flashTimer = null;
function paintNote(text, isError) {
  noteEl.hidden = !text;
  noteEl.textContent = text;
  noteEl.classList.toggle('error', isError);
}
function flash(text, isError = false) {
  clearTimeout(flashTimer);
  paintNote(text, isError);
  flashTimer = setTimeout(() => { flashTimer = null; paintNote(problemText, true); }, 4000);
}

// ---------- sections ----------
function paintDate(now) {
  document.getElementById('w-day').textContent =
    now.toLocaleDateString([], { weekday: 'long' });
  document.getElementById('w-date').textContent =
    now.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' });
}

function render(items, problem) {
  const now = new Date();
  const today = D.startOfDay(now);
  paintDate(now);

  problemText = problem && `${problem} Retrying…`;
  if (!flashTimer) paintNote(problemText, true);

  const show = options.widgetShow;
  const events = show === 'tasks' ? [] : items.events;
  const tasks = show === 'events' ? [] : items.tasks;
  document.getElementById('w-add').hidden = show === 'events';
  if (show === 'events') toggleForm(false);

  const byDay = new Map();
  for (const item of [...events, ...tasks.filter((t) => t.due)]) {
    for (const key of D.itemDayKeys(item)) {
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(item);
    }
  }

  section('today', (root) => {
    const list = D.sortDayItems(byDay.get(D.dateKey(today)) || []);
    for (const item of list) root.appendChild(row(item, now));
    if (!list.length && !problem) empty(root, 'Nothing scheduled — enjoy! ✨');
    return list.length || !problem;
  });

  section('overdue', (root) => {
    const list = D.overdueTasks(tasks);
    capped(root, 'overdue', list, MAX_TASKS, (t) => row(t, now, D.fmtDue(t)));
    return list.length;
  });

  // How far ahead an event appears depends on its priority:
  // L1 day-of only, L2 = 1 day, L3 = 1 week, L4 = 1 month. Tasks: 1 week.
  section('upcoming', (root) => {
    let any = false;
    for (let i = 1; i <= 31; i++) {
      const d = D.addDays(today, i);
      const dayItems = D.sortDayItems(byDay.get(D.dateKey(d)) || [])
        .filter((it) => {
          if (it.kind === 'task') return !it.completed && i <= 7;
          return i <= PRIORITIES[priorityOf(it)].days;
        });
      if (!dayItems.length) continue;
      any = true;
      const lbl = document.createElement('div');
      lbl.className = 'w-daylabel';
      lbl.textContent = i === 1 ? 'Tomorrow'
        : d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
      root.appendChild(lbl);
      capped(root, D.dateKey(d), dayItems, MAX_PER_DAY, (it) => row(it, now));
    }
    if (!any && !problem) empty(root, 'Nothing coming up.');
    return any || !problem;
  });

  section('undated', (root) => {
    const list = D.undatedTasks(tasks);
    capped(root, 'undated', list, MAX_TASKS, (t) => row(t, now, t.tasklistTitle));
    return list.length;
  });
}

// Fills one section and hides it when it is switched off or has nothing to say.
function section(name, fill) {
  const sec = document.querySelector(`[data-section="${name}"]`);
  const root = sec.querySelector('.w-list');
  root.innerHTML = '';
  sec.hidden = !options.widgetSections[name] || !fill(root);
}

function empty(root, text) {
  const el = document.createElement('div');
  el.className = 'w-empty';
  el.textContent = text;
  root.appendChild(el);
}

function capped(root, key, list, max, makeRow) {
  // hiding a single item behind a button would save no space
  const all = expanded.has(key) || list.length <= max + 1;
  for (const item of all ? list : list.slice(0, max)) root.appendChild(makeRow(item));
  if (all) return;
  const more = document.createElement('button');
  more.className = 'w-more';
  more.textContent = `+${list.length - max} more`;
  more.onclick = () => {
    expanded.add(key);
    more.replaceWith(...list.slice(max).map(makeRow));
  };
  root.appendChild(more);
}

function row(item, now, taskSub = 'Task') {
  const r = document.createElement(item.kind === 'task' ? 'div' : 'button');
  r.className = 'w-row';
  if (item.kind === 'task') {
    if (item.completed) r.classList.add('done');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'w-check';
    cb.checked = item.completed;
    cb.onchange = async () => {
      try {
        await api.setTaskCompleted({
          accountEmail: item.accountEmail, tasklistId: item.tasklistId,
          taskId: item.id, completed: cb.checked,
        });
      } catch (e) {
        cb.checked = !cb.checked;
        flash(e.message, true);
      }
    };
    const main = document.createElement('div');
    main.className = 'w-main';
    main.innerHTML = '<span class="w-title"></span><span class="w-sub"></span>';
    main.querySelector('.w-title').textContent = item.title;
    main.querySelector('.w-sub').textContent = taskSub;
    r.append(cb, main);
  } else {
    const s = D.parseWhen(item.start);
    const e = D.parseWhen(item.end);
    if (!item.allDay && e < now) r.classList.add('past');
    if (item.declined) r.classList.add('declined');
    const dot = document.createElement('span');
    dot.className = 'w-dot';
    dot.style.setProperty('--c', item.color);
    const main = document.createElement('div');
    main.className = 'w-main';
    main.innerHTML = '<span class="w-title"></span><span class="w-sub"></span>';
    main.querySelector('.w-title').textContent = item.summary;
    main.querySelector('.w-sub').textContent = item.allDay
      ? 'All day'
      : `${D.fmtTime(s)} – ${D.fmtTime(e)}${item.location ? ' · ' + item.location : ''}`;
    const flag = priorityFlag(item);
    if (flag) main.querySelector('.w-title').prepend(flag);
    r.append(dot, main);
    r.onclick = () => api.openMain();
  }
  return r;
}

// ---------- quick add ----------
const form = document.getElementById('w-form');
const addBtn = document.getElementById('w-add');

function toggleForm(open) {
  form.hidden = !open;
  addBtn.setAttribute('aria-expanded', String(open));
}

addBtn.onclick = async () => {
  if (!form.hidden) { toggleForm(false); return; }
  form.reset();
  form.elements.due.value = D.dateKey(new Date());
  toggleForm(true);
  form.elements.title.focus();
  const sel = form.elements.list;
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const lists = await api.getTaskLists();
    sel.replaceChildren(...lists.map((l) => new Option(`${l.title} (${l.accountEmail})`, `${l.accountEmail}::${l.id}`)));
    if (lists.some((l) => `${l.accountEmail}::${l.id}` === options.widgetTaskList)) sel.value = options.widgetTaskList;
    sel.hidden = lists.length < 2;
    submit.disabled = !lists.length;
    if (!lists.length) flash('No task list available. Open Lumina to sign in.', true);
  } catch (e) { flash(e.message, true); }
};

form.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { toggleForm(false); addBtn.focus(); }
});

form.onsubmit = async (e) => {
  e.preventDefault();
  const title = form.elements.title.value.trim();
  if (!title) return;
  const key = form.elements.list.value;
  const [accountEmail, tasklistId] = key.split('::');
  const due = form.elements.due.value;
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    await api.createTask({
      accountEmail, tasklistId,
      resource: { title, due: due ? `${due}T00:00:00.000Z` : undefined },
    });
    toggleForm(false);
    flash('Task added');
    if (key !== options.widgetTaskList) await api.setWidgetOptions({ taskList: key });
  } catch (err) {
    flash(err.message, true);
  } finally {
    submit.disabled = false;
  }
};

document.getElementById('w-open').onclick = () => api.openMain();
api.onDataChanged(load);
paintDate(new Date());
load();
setInterval(load, 60 * 1000); // keep "past" fading and date fresh
