// Sidebar inbox: Frequent and Active sections plus a Settled shelf in place of
// the Today / Yesterday / This week / Older date groups.
//
// - Frequent: threads you open often. Open times are stored by the
//   sidebar-inbox widget on this node, so every device shares them.
// - Active: every unsettled thread, newest activity first.
// - Settled: archived threads. Settle archives on the server, so it follows you
//   across devices; threads idle IDLE_DAYS settle automatically.
//
// The native date list stays mounted but hidden. It is both the signal that
// something changed and the source of live row state (running, waiting,
// unseen). App-owned nodes are never moved or edited; this only appends its own
// container to the end of #sessionGroups.

const KEY = 'term-llm:sidebar-inbox';
const DAY = 86_400_000;
const IDLE_DAYS = 14;
const WARN_DAYS = 3;
const FREQ_LIMIT = 5;
const FREQ_MIN_WEEK = 3;
const HALF_LIFE = 3 * DAY;
const VISIT_KEEP = 21 * DAY;
// Bouncing between two threads should not count as dozens of visits.
const VISIT_GAP = 10 * 60_000;
const SHELF_PAGE = 25;
const WIDGET = '/widgets/sidebar-inbox';
const MERGE_GRACE = 60 * 60_000;
const DRY_RUN_DEFAULT = false;
const POLL_MS = 60_000;
const LIVE_CLASSES = ['is-active', 'is-input-required', 'is-unseen'];
const BUSY_CLASSES = ['is-active', 'is-input-required'];
const CACHE_FIELDS = [
  'id', 'number', 'short_title', 'long_title', 'name', 'archived', 'pinned',
  'created_at', 'last_message_at', 'message_count', 'project_name',
];

const icons = {
  pin: '<path d="M10 13.5V18M7.5 3h5l-.8 5.5 3.3 3H5l3.3-3z"/>',
  settle: '<path d="m4.5 10.5 3.5 3.5 7.5-8"/>',
  unsettle: '<path d="M4 9a6 6 0 1 1 1.8 4.3M4 4v5h5"/>',
  shelf: '<path d="M16.5 7v9.5h-13V7M2 3.5h16V7H2zM8.5 10.5h3"/>',
  chevron: '<path d="m7.5 5 5 5-5 5"/>',
  more: '<circle cx="4.5" cy="10" r=".9" fill="currentColor"/><circle cx="10" cy="10" r=".9" fill="currentColor"/><circle cx="15.5" cy="10" r=".9" fill="currentColor"/>',
  pr: '<circle cx="5.5" cy="4.5" r="1.8"/><circle cx="5.5" cy="15.5" r="1.8"/><circle cx="14.5" cy="15.5" r="1.8"/><path d="M5.5 6.3v7.4M14.5 13.7V8.5a2.5 2.5 0 0 0-2.5-2.5H9M10.5 4 8.5 6l2 2"/>',
  unfollow: '<path d="m5 5 10 10M15 5 5 15"/>',
  rename: '<path d="M12.5 4.5 15.5 7.5 7 16H4v-3z"/>',
  back: '<path d="m11.5 5-5 5 5 5"/>',
  park: '<rect x="3.5" y="3.5" width="13" height="13" rx="3.2"/><path d="M8.5 13.5v-7h2.3a2 2 0 0 1 0 4H8.5"/>',
  unpark: '<path d="M4 9a6 6 0 1 1 1.8 4.3M4 4v5h5"/>',
};

const make = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
const svg = (name) =>
  `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
const load = (name, fallback) => {
  try {
    const raw = localStorage.getItem(`${KEY}:${name}`);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
};
const save = (name, value) => {
  try {
    localStorage.setItem(`${KEY}:${name}`, JSON.stringify(value));
  } catch {
    // Storage may be full or unavailable; the inbox still works for this page.
  }
};

export function titleOf(session) {
  return session.short_title || session.name || 'New chat';
}

// Mirrors the native sidebar's relative time so rows read the same.
export function relativeTime(value, now = Date.now()) {
  const difference = Math.max(0, now - value);
  if (difference < 45_000) return 'just now';
  if (difference < 3_600_000) return `${Math.max(1, Math.floor(difference / 60_000))}m ago`;
  if (difference < DAY) return `${Math.max(1, Math.floor(difference / 3_600_000))}h ago`;
  if (difference < 7 * DAY) return `${Math.max(1, Math.floor(difference / DAY))}d ago`;
  const date = new Date(value);
  const month = date.toLocaleString(undefined, { month: 'short' });
  return date.getFullYear() === new Date(now).getFullYear()
    ? `${date.getDate()} ${month}`
    : `${month} ${date.getFullYear()}`;
}

export function returnLabel(at, now = Date.now()) {
  const date = new Date(at);
  const days = (at - now) / 86_400_000;
  if (days < 6) return date.toLocaleString(undefined, { weekday: 'short' });
  return date.toLocaleString(undefined, { day: 'numeric', month: 'short' });
}

// Return-date presets for "Park until…", at 9:00 local time.
export function parkPresets(now = new Date()) {
  const at9 = (date) => {
    const copy = new Date(date);
    copy.setHours(9, 0, 0, 0);
    return copy.getTime();
  };
  const plus = (days) => {
    const date = new Date(now);
    date.setDate(date.getDate() + days);
    return at9(date);
  };
  const nextMonday = (() => {
    const date = new Date(now);
    const delta = ((8 - date.getDay()) % 7) || 7;
    date.setDate(date.getDate() + delta);
    return at9(date);
  })();
  const inMonth = (() => {
    const date = new Date(now);
    date.setMonth(date.getMonth() + 1);
    return at9(date);
  })();
  return [
    { label: 'Tomorrow', at: plus(1) },
    { label: 'Next Monday', at: nextMonday },
    { label: 'In 2 weeks', at: plus(14) },
    { label: 'In a month', at: inMonth },
  ];
}

export function frequency(times = [], now = Date.now()) {
  let score = 0;
  let week = 0;
  for (const at of times) {
    const age = now - at;
    score += 0.5 ** (age / HALF_LIFE);
    if (age < 7 * DAY) week += 1;
  }
  return { score, week };
}

export function settleLabel(idleSince, now = Date.now()) {
  const due = idleSince + IDLE_DAYS * DAY;
  const left = due - now;
  if (left > WARN_DAYS * DAY) return '';
  if (left < DAY) return 'settles soon';
  if (left < 2 * DAY) return 'settles tomorrow';
  return `settles ${new Date(due).toLocaleString(undefined, { weekday: 'short' })}`;
}

export function activate(api) {
  const root = api.root || document.getElementById('root');
  const prefix = (api.getContext?.().prefix || '').replace(/\/$/, '');

  const container = make('div', 'si-inbox');
  container.setAttribute('role', 'presentation');

  let sessions = load('cache', null);
  let loaded = Array.isArray(sessions);
  if (!loaded) sessions = [];
  // Open times live in the sidebar-inbox widget on this node, so every device
  // shares them. The localStorage copy only paints the first frame.
  const opensCache = load('opens', { opens: {}, touched: {} });
  let visits = opensCache.opens || {};
  let touched = opensCache.touched || {};
  let opensSynced = false;
  let follows = opensCache.follows || {};
  let prs = opensCache.prs || {};
  let parked = opensCache.parked || {};
  let settledLog = opensCache.settledLog || {};
  let parkedOpen = load('parked-open', false);
  let shelfOpen = load('shelf-open', false);
  let shelfShown = SHELF_PAGE;
  let currentId = '';
  let lastRender = '';
  let enteredAt = 0;
  let lastNative = '';
  let frame = 0;
  let inflight = false;
  let failed = false;
  let again = false;
  let refreshTimer = 0;
  const settling = new Set();

  function authHeaders() {
    const headers = { Accept: 'application/json' };
    // Direct (token) nodes need the bearer for writes; Hub passkey sessions
    // ride on their own cookie and have no token cookie.
    const match = document.cookie.match(/(?:^|;\s*)term_llm_token=([^;]*)/);
    if (match && match[1]) headers.Authorization = `Bearer ${decodeURIComponent(match[1])}`;
    return headers;
  }

  async function request(path, init = {}) {
    const headers = authHeaders();
    if (init.body) headers['Content-Type'] = 'application/json';
    const response = await fetch(prefix + path, { credentials: 'same-origin', ...init, headers });
    if (!response.ok) throw new Error(`${init.method || 'GET'} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  }

  async function fetchAll() {
    const all = [];
    let cursor = '';
    for (let page = 0; page < 50; page += 1) {
      const query = new URLSearchParams({
        scope: 'all',
        limit: '100',
        categories: 'web',
        include_archived: '1',
      });
      if (cursor) query.set('cursor', cursor);
      const data = await request(`/v1/sessions?${query}`);
      all.push(...(data.sessions || []));
      cursor = data.next_cursor || '';
      if (!cursor) break;
    }
    return all;
  }

  const lastActivity = (s) => s.last_message_at || s.created_at || 0;
  // Opening or un-settling a thread restarts its idle clock.
  const idleSince = (s) => Math.max(lastActivity(s), touched[s.id] || 0);
  const byActivity = (a, b) => lastActivity(b) - lastActivity(a);
  const pathFor = (s) => `/v1/sessions/${encodeURIComponent(s.number > 0 ? s.number : s.id)}`;

  function pinnedMenuRows() {
    return root.querySelectorAll('#sessionGroups > .sidebar-pinned-group .session-row');
  }

  function nativeRows() {
    return root.querySelectorAll('#sessionGroups > .flat-session-date-groups .session-row');
  }

  // Live state by title from the hidden native rows. Titles are not unique, so
  // a duplicate title can borrow another row's dot; that is cosmetic only.
  function liveState() {
    const live = new Map();
    for (const row of nativeRows()) {
      const title = row.querySelector('.session-title')?.textContent.trim();
      if (!title) continue;
      const classes = LIVE_CLASSES.filter((name) => row.classList.contains(name));
      if (classes.length) live.set(title, classes);
    }
    return live;
  }

  // The widget is the source of truth for open history. An open that has not
  // been confirmed yet stays in `pending`, so a GET racing the POST cannot drop
  // it, and it is never counted twice. Touches merge by taking the later time,
  // so a racing GET cannot make an un-settled thread look idle again.
  const pending = {};
  const opensOf = (id) => [...(visits[id] || []), ...(pending[id] ? [pending[id]] : [])];

  function applyOpens(state) {
    visits = state.opens || {};
    const nextTouched = { ...touched };
    for (const [id, at] of Object.entries(state.touched || {})) {
      nextTouched[id] = Math.max(nextTouched[id] || 0, at);
    }
    touched = nextTouched;
    if (state.follows) follows = state.follows;
    if (state.prs) prs = state.prs;
    if (state.parked) parked = state.parked;
    if (state.settled_log) settledLog = state.settled_log;
    save('opens', { opens: visits, touched, follows, prs, parked, settledLog });
  }

  // The PR a thread follows, with its last known status (null if none).
  function followedPr(s) {
    const follow = follows[s.id];
    if (!follow) return null;
    const info = prs[`${follow.repo}#${follow.number}`] || {};
    return {
      ...follow,
      state: info.state || 'unknown',
      merged_at: info.merged_at,
      title: info.title || '',
      checks: info.checks || null,
      review: info.review || null,
    };
  }

  // A merged PR settles its thread only if the thread went quiet around the
  // merge: work resumed more than MERGE_GRACE after it means the thread moved on.
  function mergedAndQuiet(s) {
    const pr = followedPr(s);
    return Boolean(pr && pr.state === 'merged' && pr.merged_at && lastActivity(s) <= pr.merged_at + MERGE_GRACE);
  }

  // Parked: set aside on purpose, never auto-settled. A parked thread comes
  // back to Active when its return date passes or when you work in it again.
  const RESUME_GRACE = 60_000;
  function parkState(s, now = Date.now()) {
    const entry = parked[s.id];
    if (!entry) return null;
    if (entry.until && entry.until <= now) return 'due';
    if (lastActivity(s) > entry.at + RESUME_GRACE) return 'resumed';
    return 'parked';
  }
  const isParked = (s) => parkState(s) === 'parked';

  async function storeOpen(kind, id) {
    try {
      applyOpens(
        await request(`${WIDGET}/${kind}`, { method: 'POST', body: JSON.stringify({ id }) }),
      );
    } catch (error) {
      console.warn(`[sidebar-inbox] could not record ${kind}`, error);
    } finally {
      if (kind === 'open') delete pending[id];
      schedule();
    }
  }

  function recordVisit(id) {
    if (!id) return;
    const now = Date.now();
    const times = opensOf(id);
    if (!times.length || now - times[times.length - 1] >= VISIT_GAP) pending[id] = now;
    touched = { ...touched, [id]: now };
    void storeOpen('open', id);
  }

  function cache() {
    save('cache', sessions.map((s) => Object.fromEntries(CACHE_FIELDS.map((k) => [k, s[k]]))));
  }

  async function refresh() {
    if (inflight) {
      again = true;
      return;
    }
    inflight = true;
    try {
      const [list, opens] = await Promise.all([
        fetchAll(),
        request(`${WIDGET}/state`).catch((error) => {
          console.warn('[sidebar-inbox] open times unavailable', error);
          return null;
        }),
      ]);
      // Threads that went from unsettled to settled since the last look, by any
      // route (auto-settle, a merged PR, a click, the app's Archive).
      const wasArchived = new Map(loaded ? sessions.map((s) => [s.id, s.archived]) : []);
      const newlySettled = list
        .filter((s) => s.archived && wasArchived.get(s.id) === false)
        .map((s) => s.id);
      sessions = list;
      loaded = true;
      failed = false;
      if (newlySettled.length) void logSettled(newlySettled);
      cache();
      opensSynced = Boolean(opens);
      if (opens) applyOpens(opens);
      // Without the shared open times a thread opened on another device would
      // look idle, so nothing auto-settles until they load.
      if (opensSynced) {
        await wakeParked();
        await autoSettle();
      }
    } catch (error) {
      failed = true;
      console.warn('[sidebar-inbox] refresh failed', error);
    } finally {
      inflight = false;
      schedule();
      if (again) {
        again = false;
        void refresh();
      }
    }
  }

  function scheduleRefresh(delay = 700) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => void refresh(), delay);
  }

  // --- undo toast: "Settled · <title> · Undo" for a few seconds after a
  // one-click Settle / Park (and their reverses). ⌘Z / Ctrl+Z also undoes it,
  // except while typing, so the composer keeps its own undo.
  const UNDO_MS = 5000;
  const toast = make('div', 'si-toast');
  toast.setAttribute('role', 'status');
  toast.setAttribute('aria-live', 'polite');
  toast.hidden = true;
  const toastText = make('span', 'si-toast-text');
  const toastUndo = make('button', 'si-toast-undo', 'Undo');
  toastUndo.type = 'button';
  toast.append(toastText, toastUndo);
  (api.mount || document.body).append(toast);
  let undoAction = null;
  let toastTimer = 0;

  function hideToast() {
    clearTimeout(toastTimer);
    undoAction = null;
    toast.classList.remove('si-toast-in');
    toastTimer = setTimeout(() => { toast.hidden = true; }, 180);
  }

  function armToastTimer() {
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, UNDO_MS);
  }

  function offerUndo(verb, session, action) {
    clearTimeout(toastTimer);
    undoAction = action;
    toastText.replaceChildren(make('b', null, verb), ` · ${titleOf(session)}`);
    toast.hidden = false;
    requestAnimationFrame(() => toast.classList.add('si-toast-in'));
    armToastTimer();
  }

  function runUndo() {
    const action = undoAction;
    hideToast();
    if (action) void action();
  }

  toastUndo.addEventListener('click', runUndo);
  // Reading or reaching for the button shouldn't let it vanish underneath you.
  toast.addEventListener('pointerenter', () => clearTimeout(toastTimer));
  toast.addEventListener('pointerleave', () => { if (undoAction) armToastTimer(); });
  document.addEventListener('keydown', (event) => {
    if (!undoAction || event.key.toLowerCase() !== 'z' || !(event.metaKey || event.ctrlKey) || event.shiftKey) return;
    const target = event.target;
    if (target?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
    event.preventDefault();
    runUndo();
  });

  async function setArchived(session, archived, { undo = false } = {}) {
    const previous = session.archived;
    if (undo) {
      offerUndo(archived ? 'Settled' : 'Un-settled', session, () =>
        setArchived(current(session), !archived),
      );
    }
    session.archived = archived;
    if (!archived) {
      touched = { ...touched, [session.id]: Date.now() };
      void storeOpen('touch', session.id);
      if (followedPr(session)?.state === 'merged') void setFollow(session, null);
    }
    render();
    try {
      await request(pathFor(session), { method: 'PATCH', body: JSON.stringify({ archived }) });
      cache();
      if (archived) void logSettled([session.id]);
    } catch (error) {
      session.archived = previous;
      render();
      console.warn('[sidebar-inbox] archive failed', error);
    }
  }

  async function pin(session) {
    session.pinned = true;
    render();
    try {
      await request(pathFor(session), { method: 'PATCH', body: JSON.stringify({ pinned: true }) });
      cache();
    } catch (error) {
      session.pinned = false;
      render();
      console.warn('[sidebar-inbox] pin failed', error);
    }
  }

  async function logSettled(ids) {
    const now = Date.now();
    settledLog = { ...Object.fromEntries(ids.map((id) => [id, now])), ...settledLog };
    try {
      applyOpens(await request(`${WIDGET}/settled`, { method: 'POST', body: JSON.stringify({ ids }) }));
    } catch (error) {
      console.warn('[sidebar-inbox] could not log settles', error);
    }
    schedule();
  }

  async function setFollow(session, pr) {
    const body = pr ? { id: session.id, repo: pr.repo, number: pr.number } : { id: session.id };
    try {
      applyOpens(
        await request(`${WIDGET}/${pr ? 'follow' : 'unfollow'}`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      );
    } catch (error) {
      console.warn('[sidebar-inbox] follow failed', error);
    }
    render();
    // A follow of an already-merged PR on a quiet thread settles right away.
    if (pr && opensSynced) {
      await autoSettle();
      render();
    }
  }

  async function rename(session, name) {
    const previous = session.short_title;
    session.short_title = name || previous;
    render();
    try {
      await request(pathFor(session), { method: 'PATCH', body: JSON.stringify({ name }) });
      scheduleRefresh(200);
    } catch (error) {
      session.short_title = previous;
      render();
      console.warn('[sidebar-inbox] rename failed', error);
    }
  }

  async function park(session, until = null, { undo = true } = {}) {
    parked = { ...parked, [session.id]: { at: Date.now(), until } };
    const wasPinned = session.pinned;
    if (undo) {
      offerUndo(until ? `Parked until ${returnLabel(until)}` : 'Parked', session, async () => {
        await unpark(current(session), { undo: false });
        if (wasPinned) await pin(current(session));
      });
    }
    session.pinned = false;
    render();
    try {
      // A parked thread leaves Pinned; unpin through the app's own API.
      if (wasPinned) {
        await request(pathFor(session), { method: 'PATCH', body: JSON.stringify({ pinned: false }) });
      }
      applyOpens(
        await request(`${WIDGET}/park`, {
          method: 'POST',
          body: JSON.stringify(until ? { id: session.id, until } : { id: session.id }),
        }),
      );
    } catch (error) {
      console.warn('[sidebar-inbox] park failed', error);
      scheduleRefresh(100);
    }
    render();
  }

  async function unpark(session, { undo = false } = {}) {
    const previous = parked[session.id];
    if (undo && previous) {
      offerUndo('Unparked', session, () => park(current(session), previous.until || null, { undo: false }));
    }
    const { [session.id]: _gone, ...rest } = parked;
    parked = rest;
    touched = { ...touched, [session.id]: Date.now() };
    render();
    try {
      applyOpens(
        await request(`${WIDGET}/unpark`, { method: 'POST', body: JSON.stringify({ id: session.id }) }),
      );
    } catch (error) {
      console.warn('[sidebar-inbox] unpark failed', error);
    }
    render();
  }

  // Brings due or resumed threads back to Active (server-side, so every
  // device agrees and the idle clock restarts).
  async function wakeParked() {
    const now = Date.now();
    for (const session of sessions) {
      const state = parkState(session, now);
      if (state === 'due' || state === 'resumed') await unpark(session);
    }
  }

  async function autoSettle() {
    const now = Date.now();
    const live = liveState();
    const due = sessions.filter(
      (s) =>
        !s.archived &&
        !s.pinned &&
        !isParked(s) &&
        s.id !== currentId &&
        !settling.has(s.id) &&
        !(live.get(titleOf(s)) || []).some((name) => BUSY_CLASSES.includes(name)) &&
        (now - idleSince(s) > IDLE_DAYS * DAY || mergedAndQuiet(s)),
    );
    if (!due.length) return;
    // localStorage['term-llm:sidebar-inbox:dry-run'] = 'true' logs instead of archiving.
    if (load('dry-run', DRY_RUN_DEFAULT)) {
      console.info(`[sidebar-inbox] dry run: would auto-settle ${due.length}`, due.map(titleOf));
      return;
    }
    console.info(`[sidebar-inbox] auto-settling ${due.length} thread(s)`, due.map(titleOf));
    for (const session of due) {
      settling.add(session.id);
      try {
        await request(pathFor(session), {
          method: 'PATCH',
          body: JSON.stringify({ archived: true }),
        });
        session.archived = true;
        void logSettled([session.id]);
      } catch (error) {
        console.warn('[sidebar-inbox] auto-settle failed', titleOf(session), error);
      } finally {
        settling.delete(session.id);
      }
    }
    cache();
  }

  function openSession(session) {
    const slug = session.number > 0 ? session.number : session.id;
    const path = `${prefix}/chat/${encodeURIComponent(slug)}`;
    if (location.pathname !== path) history.pushState(null, '', path + location.search);
    dispatchEvent(new PopStateEvent('popstate'));
    // Close the mobile drawer the way a native row click does.
    root.querySelector('.sidebar-backdrop.open')?.click();
  }

  function model() {
    const now = Date.now();
    const live = liveState();
    const visible = sessions.filter((s) => !s.pinned);
    const unarchived = visible.filter((s) => !s.archived);
    const parkedList = unarchived
      .filter(isParked)
      .sort((a, b) => (parked[b.id]?.at || 0) - (parked[a.id]?.at || 0));
    const open = unarchived.filter((s) => !isParked(s));
    const settled = visible.filter((s) => s.archived).sort(byActivity);
    const frequent = open
      .map((s) => ({ s, ...frequency(opensOf(s.id), now) }))
      .filter((entry) => entry.week >= FREQ_MIN_WEEK)
      .sort((a, b) => b.score - a.score)
      .slice(0, FREQ_LIMIT);
    const frequentIds = new Set(frequent.map((entry) => entry.s.id));
    const active = open.filter((s) => !frequentIds.has(s.id)).sort(byActivity);
    const base = (s) => {
      const count = s.message_count || 0;
      return `${count} ${count === 1 ? 'message' : 'messages'} · ${relativeTime(lastActivity(s), now)} · ${s.project_name || 'Chat'}`;
    };
    const item = (s, meta) => ({ s, meta, live: live.get(titleOf(s)) || [], pr: followedPr(s) });
    return {
      frequent: frequent.map(({ s, week }) =>
        item(s, `opened ${week}× this week · ${relativeTime(lastActivity(s), now)}`),
      ),
      active: active.map((s) => {
        const due = settleLabel(idleSince(s), now);
        return item(s, due ? `${base(s)} · ${due}` : base(s));
      }),
      settled: settled.map((s) => item(s, base(s))),
      settledToday: (() => {
        const midnight = new Date(now).setHours(0, 0, 0, 0);
        return settled.filter((s) => (settledLog[s.id] || 0) >= midnight).length;
      })(),
      parked: parkedList.map((s) => {
        const entry = parked[s.id];
        return item(s, entry.until ? `back ${returnLabel(entry.until, now)}` : `parked ${relativeTime(entry.at, now)}`);
      }),
    };
  }

  // Acts on the current copy of a session: rows can outlive a refresh.
  const current = (s) => sessions.find((candidate) => candidate.id === s.id) || s;

  // The one thing worth knowing about an open PR, most urgent first.
  function prStatus(pr) {
    if (pr.state !== 'open' && pr.state !== 'draft') return null;
    if (pr.checks === 'failing') return { tone: 'bad', text: 'checks failing' };
    if (pr.review === 'changes') return { tone: 'warn', text: 'changes requested' };
    if (pr.checks === 'running') return { tone: 'pending', text: 'checks running' };
    if (pr.review === 'approved') return { tone: 'good', text: 'approved' };
    if (pr.review === 'requested') return { tone: 'pending', text: 'review requested' };
    return null;
  }

  function prChip(pr) {
    const status = prStatus(pr);
    const chip = make('span', `si-pr si-pr-${pr.state}${status ? ` si-pr-${status.tone}` : ''}`);
    chip.innerHTML = svg('pr');
    chip.append(`#${pr.number}`);
    if (status) chip.append(make('span', 'si-pr-status', status.text));
    chip.title = [`${pr.repo}#${pr.number}`, pr.title, pr.state, pr.checks && `checks ${pr.checks}`, pr.review && `review ${pr.review}`]
      .filter(Boolean)
      .join(' · ');
    return chip;
  }

  // Hover shows two small icons in the slot native rows use for their menu:
  // the quick action (Settle, or Un-settle on the shelf) and the ⋯ menu.
  // A short hover delay keeps a click aimed at the title from landing on them.
  function row({ s, meta, live, pr }, quick, kind) {
    const node = make('div', ['session-row', 'si-row', ...live].join(' '));
    node.dataset.siId = s.id;
    const button = make('button', `session-btn${s.id === currentId ? ' active' : ''}`);
    button.type = 'button';
    button.title = s.long_title || titleOf(s);
    button.setAttribute('aria-label', titleOf(s));
    if (s.id === currentId) button.setAttribute('aria-current', 'page');
    const metaNode = make('span', 'session-meta');
    if (pr) metaNode.append(prChip(pr), ' ');
    metaNode.append(meta);
    button.append(make('span', 'session-title', titleOf(s)), metaNode);
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => openSession(s));
    node.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      if (kind === 'active' && openNativeMenu(s, node)) return;
      openMenu(s, kind, { x: event.clientX, y: event.clientY });
    });
    button.addEventListener('keydown', (event) => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        if (kind === 'active' && openNativeMenu(s, node, true)) return;
        const box = button.getBoundingClientRect();
        openMenu(s, kind, { x: box.right - 8, y: box.bottom - 4, alignRight: true });
      }
    });
    const bar = make('div', 'si-actions');
    const quickButton = make('button', 'si-act');
    quickButton.type = 'button';
    quickButton.title = quick.title;
    quickButton.setAttribute('aria-label', `${quick.label}: ${titleOf(s)}`);
    quickButton.innerHTML = svg(quick.icon);
    quickButton.addEventListener('mousedown', (event) => event.preventDefault());
    quickButton.addEventListener('click', (event) => {
      event.stopPropagation();
      quick.run(current(s));
    });
    const moreButton = make('button', 'si-act si-more-btn');
    moreButton.type = 'button';
    moreButton.title = 'More actions';
    moreButton.setAttribute('aria-label', `Actions for ${titleOf(s)}`);
    moreButton.setAttribute('aria-haspopup', 'menu');
    moreButton.innerHTML = svg('more');
    moreButton.addEventListener('mousedown', (event) => event.preventDefault());
    moreButton.addEventListener('click', (event) => {
      event.stopPropagation();
      if (kind === 'active' && openNativeMenu(s, node)) return;
      const box = moreButton.getBoundingClientRect();
      openMenu(s, kind, { x: box.right, y: box.bottom + 4, alignRight: true });
    });
    bar.append(quickButton, moreButton);
    node.append(button, bar);
    return node;
  }

  // --- native ⋯ menu
  // The app's own row menu (Rename, Inspect, Assign project, Pin, Mark unread,
  // Archive) lives inside each native row, and the native rows are still
  // mounted, only hidden. For an unsettled thread, ⋯ opens that real menu: the
  // matching native row is pinned over this row, invisible, so the app's menu
  // drops down in the right place and every action runs through the app.
  // Settled threads have no native row (it hides archived ones) and keep the
  // extension's own menu.
  const PROXY_STYLE = ['position', 'top', 'left', 'width', 'height', 'margin', 'z-index'];
  let proxy = null;

  function nativeRowFor(s) {
    const title = titleOf(current(s));
    return [...nativeRows()].find(
      (candidate) => candidate.querySelector('.session-title')?.textContent.trim() === title,
    );
  }

  function closeNativeMenu() {
    if (!proxy) return;
    const { row: nativeRow, observer: watch } = proxy;
    proxy = null;
    watch.disconnect();
    nativeRow.removeAttribute('data-si-proxy');
    for (const name of PROXY_STYLE) nativeRow.style.removeProperty(name);
    document.documentElement.classList.remove('si-proxy-open');
  }

  function openNativeMenu(s, rowNode, viaKeyboard = false) {
    const nativeRow = nativeRowFor(s);
    const trigger = nativeRow?.querySelector('.session-menu-trigger');
    if (!trigger) return false;
    if (proxy?.row === nativeRow) {
      trigger.click();
      return true;
    }
    closeNativeMenu();
    closeMenu();
    const target = rowNode.getBoundingClientRect();
    document.documentElement.classList.add('si-proxy-open');
    nativeRow.setAttribute('data-si-proxy', '');
    Object.assign(nativeRow.style, {
      position: 'fixed',
      top: `${target.top}px`,
      left: `${target.left}px`,
      width: `${target.width}px`,
      height: `${target.height}px`,
      margin: '0',
      'z-index': '60',
    });
    // A transformed or filtered ancestor moves the origin of position: fixed,
    // so correct by however far the row actually landed from the target.
    const landed = nativeRow.getBoundingClientRect();
    nativeRow.style.top = `${2 * target.top - landed.top}px`;
    nativeRow.style.left = `${2 * target.left - landed.left}px`;
    let shown = false;
    const watch = new MutationObserver(() => {
      const menu = nativeRow.isConnected && nativeRow.querySelector('.session-menu');
      if (menu) {
        if (!shown && !viaKeyboard) {
          // Opened by mouse: the app focuses the first item after it renders,
          // which draws a keyboard focus ring. Move focus to the menu itself.
          setTimeout(() => {
            if (menu.isConnected && menu.contains(document.activeElement) && document.activeElement !== menu) {
              if (!menu.hasAttribute('tabindex')) menu.setAttribute('tabindex', '-1');
              menu.focus({ preventScroll: true });
            }
          }, 60);
        }
        shown = true;
        addFollowToNativeMenu(s, nativeRow);
      } else if (shown || !nativeRow.isConnected) {
        closeNativeMenu();
      }
    });
    watch.observe(nativeRow, { childList: true, subtree: true });
    const opened = { row: nativeRow, observer: watch };
    proxy = opened;
    trigger.click();
    // The app renders the menu on its next update, not synchronously. If it
    // never shows up, fall back to the extension's own menu.
    setTimeout(() => {
      if (proxy !== opened || nativeRow.querySelector('.session-menu')) return;
      closeNativeMenu();
      const box = rowNode.getBoundingClientRect();
      openMenu(s, 'active', { x: box.right - 6, y: box.bottom, alignRight: true });
    }, 400);
    return true;
  }

  // Appends the extension's Follow PR entry to the bottom of the native menu.
  function addFollowToNativeMenu(s, nativeRow) {
    const menu = nativeRow.querySelector('.session-menu');
    if (!menu || menu.querySelector('.si-native-follow')) return;
    const item = make('button', 'si-native-follow');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    const label = make('span', 'si-native-follow-label');
    const hint = make('span', 'si-menu-hint');
    item.append(label, hint);
    const box = () => nativeRow.getBoundingClientRect();
    const closeNative = () => nativeRow.querySelector('.session-menu-trigger')?.click();
    let action = null;
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      if (!action) return;
      const run = action;
      const anchor = { x: box().right, y: box().bottom + 4, alignRight: true };
      closeNative();
      run(anchor);
    });
    const fill = (list) => {
      const pr = followedPr(current(s));
      item.disabled = false;
      if (pr) {
        label.textContent = `Unfollow PR #${pr.number}`;
        hint.textContent = pr.state;
        action = () => void setFollow(current(s), null);
      } else if (list === undefined) {
        label.textContent = 'Follow PR';
        hint.textContent = 'finding…';
        action = null;
      } else if (!list || !list.length) {
        label.textContent = 'Follow PR';
        hint.textContent = list ? 'no PR links' : 'unavailable';
        item.disabled = true;
        action = null;
      } else if (list.length === 1) {
        label.textContent = `Follow PR #${list[0].number}`;
        hint.textContent = list[0].state;
        action = () => void setFollow(current(s), list[0]);
      } else {
        label.textContent = 'Follow PR…';
        hint.textContent = `${list.length} found`;
        action = (anchor) => {
          menuAnchor = anchor;
          menuKind = 'active';
          showFollow(s, ++menuToken);
        };
      }
    };
    fill(followedPr(current(s)) ? [] : candidateCache.get(s.id)?.list);
    const nativeItem = (label, run) => {
      const button = make('button', 'si-native-item', label);
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        const anchor = { x: box().right, y: box().bottom + 4, alignRight: true };
        closeNative();
        run(anchor);
      });
      return button;
    };
    menu.append(
      make('div', 'si-native-sep'),
      nativeItem('Park', () => void park(current(s))),
      nativeItem('Park until…', (anchor) => {
        menuAnchor = anchor;
        menuKind = 'active';
        showParkUntil(s, ++menuToken);
      }),
      make('div', 'si-native-sep'),
      item,
    );
    if (!followedPr(current(s))) {
      loadCandidates(s)
        .catch(() => null)
        .then((list) => {
          if (item.isConnected) fill(list);
        });
    }
  }

  const menuNode = make('div', 'si-menu');
  menuNode.setAttribute('role', 'menu');
  menuNode.hidden = true;
  (api.mount || document.body).append(menuNode);
  let menuAnchor = null;
  let menuKind = 'active';
  let menuToken = 0;
  // PR links per thread, so reopening a menu is instant.
  const candidateCache = new Map();

  function closeMenu() {
    if (menuNode.hidden) return;
    menuNode.hidden = true;
    menuNode.replaceChildren();
    menuToken += 1;
  }

  function place() {
    if (!menuAnchor) return;
    const { width, height } = menuNode.getBoundingClientRect();
    const left = menuAnchor.alignRight ? menuAnchor.x - width : menuAnchor.x;
    menuNode.style.left = `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`;
    menuNode.style.top = `${Math.max(8, Math.min(menuAnchor.y, innerHeight - height - 8))}px`;
  }

  function menuItem({ icon, label, hint, run, disabled, cls }) {
    const item = make('button', `si-menu-item${cls ? ` ${cls}` : ''}`);
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.innerHTML = svg(icon);
    item.append(make('span', 'si-menu-label', label));
    if (hint) item.append(make('span', 'si-menu-hint', hint));
    if (disabled) {
      item.disabled = true;
      item.setAttribute('aria-disabled', 'true');
    } else {
      item.addEventListener('click', run);
    }
    return item;
  }

  function showMenu(children) {
    menuNode.replaceChildren(...children);
    menuNode.hidden = false;
    place();
    menuNode.querySelector('button:not(:disabled), input')?.focus();
  }

  async function loadCandidates(s) {
    const cached = candidateCache.get(s.id);
    if (cached && Date.now() - cached.at < 60_000) return cached.list;
    const data = await request(`${WIDGET}/candidates?id=${encodeURIComponent(s.id)}`);
    const list = data.candidates || [];
    candidateCache.set(s.id, { at: Date.now(), list });
    return list;
  }

  function prLabel(pr) {
    return `#${pr.number}${pr.title ? ` ${pr.title}` : ''}`;
  }

  function followItem(s, token, list) {
    const pr = followedPr(s);
    if (pr) {
      return menuItem({
        icon: 'unfollow',
        label: `Unfollow PR #${pr.number}`,
        hint: pr.state,
        run: () => {
          closeMenu();
          void setFollow(current(s), null);
        },
      });
    }
    if (list === undefined) {
      return menuItem({ icon: 'pr', label: 'Follow PR', hint: 'finding…', cls: 'si-follow', run: () => showFollow(s, token) });
    }
    if (list === null) {
      return menuItem({ icon: 'pr', label: 'Follow PR', hint: 'unavailable', disabled: true, cls: 'si-follow' });
    }
    if (!list.length) {
      return menuItem({ icon: 'pr', label: 'Follow PR', hint: 'no PR links', disabled: true, cls: 'si-follow' });
    }
    if (list.length === 1) {
      return menuItem({
        icon: 'pr',
        label: `Follow PR #${list[0].number}`,
        hint: list[0].state,
        cls: 'si-follow',
        run: () => {
          closeMenu();
          void setFollow(current(s), list[0]);
        },
      });
    }
    return menuItem({ icon: 'pr', label: 'Follow PR…', hint: `${list.length} found`, cls: 'si-follow', run: () => showFollow(s, token) });
  }

  function mainItems(s, kind, token, list) {
    const items = [
      menuItem({ icon: 'rename', label: 'Rename…', run: () => showRename(s) }),
    ];
    if (kind === 'settled') {
      items.push(menuItem({ icon: 'unsettle', label: 'Un-settle', run: () => { closeMenu(); UNSETTLE.run(current(s)); } }));
    } else if (kind === 'parked') {
      const until = parked[s.id]?.until;
      items.push(
        menuItem({ icon: 'unpark', label: 'Unpark', run: () => { closeMenu(); void unpark(current(s), { undo: true }); } }),
        menuItem({
          icon: 'park',
          label: until ? 'Change return date…' : 'Set a return date…',
          hint: until ? returnLabel(until) : '',
          run: () => showParkUntil(s, token),
        }),
        menuItem({ icon: 'settle', label: 'Settle', run: () => { closeMenu(); SETTLE.run(current(s)); } }),
      );
    } else {
      items.push(
        menuItem({ icon: 'pin', label: 'Pin', run: () => { closeMenu(); PIN.run(current(s)); } }),
        menuItem({ icon: 'park', label: 'Park', run: () => { closeMenu(); void park(current(s)); } }),
        menuItem({ icon: 'park', label: 'Park until…', run: () => showParkUntil(s, token) }),
        menuItem({ icon: 'settle', label: 'Settle', run: () => { closeMenu(); SETTLE.run(current(s)); } }),
      );
    }
    items.push(make('div', 'si-menu-sep'), followItem(s, token, list));
    return items;
  }

  function openMenu(s, kind, anchor) {
    menuAnchor = anchor;
    menuKind = kind;
    const token = ++menuToken;
    showMenu(mainItems(s, kind, token, followedPr(s) ? [] : candidateCache.get(s.id)?.list));
    if (followedPr(s)) return;
    // Find PR links in the background and fill in the Follow item.
    loadCandidates(s)
      .then((list) => list)
      .catch(() => null)
      .then((list) => {
        if (token !== menuToken || menuNode.hidden) return;
        const old = menuNode.querySelector('.si-follow');
        if (!old) return;
        const hadFocus = document.activeElement === old;
        const next = followItem(s, token, list);
        old.replaceWith(next);
        if (hadFocus) next.focus();
        place();
      });
  }

  function showFollow(s, token) {
    const back = menuItem({ icon: 'back', label: 'Back', cls: 'si-menu-back', run: () => openMenu(s, menuKind, menuAnchor) });
    showMenu([back, make('div', 'si-menu-note', 'Finding PR links in this thread…')]);
    loadCandidates(s)
      .catch(() => null)
      .then((list) => {
        if (token !== menuToken || menuNode.hidden) return;
        if (!list || !list.length) {
          showMenu([back, make('div', 'si-menu-note', list ? 'No PR links in this thread.' : 'Could not look up PRs.')]);
          return;
        }
        showMenu([
          back,
          make('div', 'si-menu-note', 'Settle this thread when this PR merges:'),
          ...list.map((pr) =>
            menuItem({
              icon: 'pr',
              label: prLabel(pr),
              hint: pr.state,
              cls: 'si-menu-pr',
              run: () => {
                closeMenu();
                void setFollow(current(s), pr);
              },
            }),
          ),
        ]);
      });
  }

  function showParkUntil(s, token) {
    const back = menuItem({ icon: 'back', label: 'Back', cls: 'si-menu-back', run: () => openMenu(s, menuKind, menuAnchor) });
    const choose = (until) => {
      closeMenu();
      void park(current(s), until);
    };
    const form = make('form', 'si-rename si-park-date');
    const input = make('input', 'si-rename-input');
    input.type = 'date';
    input.setAttribute('aria-label', 'Return date');
    const tomorrow = new Date(Date.now() + 86_400_000);
    input.min = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
    const go = make('button', 'si-rename-save', 'Park');
    go.type = 'submit';
    form.append(input, go);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!input.value) return;
      const [year, month, day] = input.value.split('-').map(Number);
      choose(new Date(year, month - 1, day, 9, 0, 0, 0).getTime());
    });
    showMenu([
      back,
      make('div', 'si-menu-note', 'Bring it back to Active on:'),
      ...parkPresets().map((preset) =>
        menuItem({ icon: 'park', label: preset.label, hint: returnLabel(preset.at), run: () => choose(preset.at) }),
      ),
      form,
      make('div', 'si-menu-sep'),
      menuItem({ icon: 'park', label: 'No date', hint: 'until I open it', run: () => choose(null) }),
    ]);
    // Start on the first preset, not the date field.
    menuNode.querySelector('.si-menu-item:not(.si-menu-back)')?.focus();
  }

  function showRename(s) {
    const form = make('form', 'si-rename');
    const input = make('input', 'si-rename-input');
    input.type = 'text';
    input.value = titleOf(current(s));
    input.setAttribute('aria-label', 'Thread name');
    input.maxLength = 200;
    const save = make('button', 'si-rename-save', 'Save');
    save.type = 'submit';
    form.append(input, save);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = input.value.trim();
      closeMenu();
      if (name && name !== titleOf(current(s))) void rename(current(s), name);
    });
    showMenu([form]);
    input.select();
  }

  menuNode.addEventListener('keydown', (event) => {
    if (event.target.matches?.('input')) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu();
      }
      return;
    }
    const items = [...menuNode.querySelectorAll('button:not(:disabled)')];
    const at = items.indexOf(document.activeElement);
    if (event.key === 'Escape') closeMenu();
    else if (event.key === 'ArrowDown') items[(at + 1) % items.length]?.focus();
    else if (event.key === 'ArrowUp') items[(at - 1 + items.length) % items.length]?.focus();
    else return;
    event.preventDefault();
  });
  document.addEventListener('pointerdown', (event) => {
    if (!menuNode.contains(event.target)) closeMenu();
  }, true);
  addEventListener('blur', closeMenu);
  addEventListener('resize', closeMenu);
  root.addEventListener('scroll', closeMenu, true);

  const PIN = { icon: 'pin', label: 'Pin', title: 'Pin to the top', run: (s) => void pin(s) };
  const SETTLE = {
    icon: 'settle',
    label: 'Settle',
    title: 'Settle (archive) this thread',
    run: (s) => void setArchived(s, true, { undo: true }),
  };
  const UNSETTLE = {
    icon: 'unsettle',
    label: 'Un-settle',
    title: 'Move back to Active',
    run: (s) => void setArchived(s, false, { undo: true }),
  };

  function section(cls, label, rows) {
    const node = make('section', `session-group si-section ${cls}`);
    node.append(make('h3', null, label), ...rows);
    return node;
  }

  function shelf({ cls, label, icon, items, hint, badge, open, setOpen, quick, kind, empty, paged }) {
    const node = make('section', `si-shelf ${cls}`);
    node.toggleAttribute('data-open', open);
    const toggle = make('button', 'si-shelf-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(open));
    toggle.innerHTML = svg(icon);
    toggle.append(
      make('span', 'si-shelf-label', label),
      make('span', 'si-shelf-count', String(items.length)),
      make('span', 'si-grow'),
      badge ? make('span', 'si-shelf-badge', badge) : make('small', 'si-shelf-hint', hint),
    );
    const chevron = make('span', 'si-chevron');
    chevron.innerHTML = svg('chevron');
    toggle.append(chevron);
    toggle.addEventListener('click', () => {
      setOpen(!open);
      render();
    });
    node.append(toggle);
    if (open) {
      const list = make('div', 'si-shelf-list');
      const shown = paged ? items.slice(0, shelfShown) : items;
      list.append(...shown.map((entry) => row(entry, quick, kind)));
      if (paged && items.length > shelfShown) {
        const more = make('button', 'si-more', `Show ${Math.min(SHELF_PAGE, items.length - shelfShown)} more`);
        more.type = 'button';
        more.addEventListener('click', () => {
          shelfShown += SHELF_PAGE;
          render();
        });
        list.append(more);
      }
      if (!items.length) list.append(make('div', 'sidebar-empty', empty));
      node.append(list);
    }
    return node;
  }

  const UNPARK = {
    icon: 'unpark',
    label: 'Unpark',
    title: 'Move back to Active',
    run: (s) => void unpark(s, { undo: true }),
  };

  function render() {
    if (!loaded) return;
    const data = model();
    const key = JSON.stringify([
      data.frequent.map((e) => [e.s.id, titleOf(e.s), e.meta, e.live, e.pr]),
      data.active.map((e) => [e.s.id, titleOf(e.s), e.meta, e.live, e.pr]),
      data.settled.map((e) => [e.s.id, titleOf(e.s), e.meta, e.pr]),
      data.parked.map((e) => [e.s.id, titleOf(e.s), e.meta, e.live, e.pr]),
      data.settledToday,
      parkedOpen,
      currentId,
      shelfOpen,
      shelfShown,
    ]);
    if (key === lastRender) return;
    lastRender = key;
    const parts = [];
    if (data.frequent.length) {
      parts.push(section('si-frequent', 'Frequent', data.frequent.map((e) => row(e, SETTLE, 'active'))));
    }
    if (data.active.length) {
      parts.push(section('si-active', 'Active', data.active.map((e) => row(e, SETTLE, 'active'))));
    } else if (!data.frequent.length) {
      const empty = make('div', 'sidebar-empty si-empty', 'Nothing active. Settled threads are below.');
      parts.push(empty);
    }
    if (data.parked.length) {
      const next = data.parked
        .map((e) => parked[e.s.id]?.until)
        .filter(Boolean)
        .sort((a, b) => a - b)[0];
      parts.push(
        shelf({
          cls: 'si-parked',
          label: 'Parked',
          icon: 'park',
          items: data.parked,
          hint: next ? `next back ${returnLabel(next)}` : 'until you open them',
          open: parkedOpen,
          setOpen: (value) => {
            parkedOpen = value;
            save('parked-open', value);
          },
          quick: UNPARK,
          kind: 'parked',
          empty: '',
        }),
      );
    }
    parts.push(
      shelf({
        cls: 'si-settled',
        label: 'Settled',
        icon: 'shelf',
        items: data.settled,
        hint: `auto after ${IDLE_DAYS}d idle`,
        badge: data.settledToday ? `+${data.settledToday} today` : '',
        open: shelfOpen,
        setOpen: (value) => {
          shelfOpen = value;
          shelfShown = SHELF_PAGE;
          save('shelf-open', value);
        },
        quick: UNSETTLE,
        kind: 'settled',
        empty: 'Nothing settled yet.',
        paged: true,
      }),
    );
    container.replaceChildren(...parts);
    // Stagger the first paint of each page load; later updates swap in place.
    // A redraw during the entrance (cached rows replaced by fresh ones) picks
    // the animation up where it is, via a negative delay, instead of blinking.
    if (!enteredAt) {
      enteredAt = performance.now();
      container.classList.add('si-enter');
      setTimeout(() => container.classList.remove('si-enter'), 1200);
    }
    if (container.classList.contains('si-enter')) {
      container.style.setProperty('--si-t', `${-Math.round(performance.now() - enteredAt)}ms`);
      let index = 0;
      for (const node of container.querySelectorAll('h3, .session-row, .si-shelf')) {
        node.style.setProperty('--si-i', String(Math.min(index, 12)));
        index += 1;
      }
    }
  }

  function nativeSignature() {
    let signature = '';
    for (const row of nativeRows()) {
      signature += `${row.className}|${row.textContent}\n`;
    }
    return signature;
  }

  function mount() {
    frame = 0;
    const groups = root.querySelector('#sessionGroups');
    const flat = groups?.querySelector(':scope > .flat-session-date-groups');
    // Only take over the Recent list; search results and the Projects view
    // keep their native rendering.
    const show = Boolean(flat && loaded);
    // Fall back to the native list only when there is nothing to show instead.
    document.documentElement.classList.toggle('si-off', Boolean(flat) && !loaded && failed);
    if (!show) {
      container.remove();
      return;
    }
    if (container.parentElement !== groups || container.nextElementSibling) groups.append(container);
    // The app's own menu on a pinned row gets Park and Follow PR too.
    for (const pinnedRow of pinnedMenuRows()) {
      if (!pinnedRow.querySelector('.session-menu')) continue;
      const session = sessions.find((candidate) => candidate.id === pinnedRow.dataset.reorderId);
      if (session) addFollowToNativeMenu(session, pinnedRow);
    }
    const signature = nativeSignature();
    if (signature !== lastNative) {
      const first = !lastNative;
      lastNative = signature;
      if (!first) scheduleRefresh();
    }
    render();
  }

  function schedule() {
    frame ||= requestAnimationFrame(mount);
  }

  const observer = new MutationObserver((records) => {
    if (records.every((record) => container.contains(record.target))) return;
    schedule();
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class'],
  });

  api.onSessionChanged?.((id) => {
    if (id && id !== currentId) recordVisit(id);
    currentId = id || '';
    schedule();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh();
  });
  setInterval(() => {
    if (!document.hidden) void refresh();
  }, POLL_MS);

  schedule();
  void refresh();
}
