import { $ } from '../kiosk/dom.ts';
import { snack } from '../kiosk/snackbar.ts';
import { peekCache, writeCache } from './cache.ts';
import { staffCall } from './call.ts';
import { bindStaffNav, staffNav } from './nav.ts';
import { type Staff } from './session.ts';
import { esc, go, icon } from './ui.ts';

export type NoteCategory = 'bug' | 'idea' | 'menu';
export type NoteStatus = 'open' | 'done';
export type NoteFilter = 'open' | 'done' | 'all';

export interface CustomerNote {
  id: string;
  category: NoteCategory;
  message: string;
  contact: string;
  page: string;
  orderNumber: string;
  viewport: string;
  status: NoteStatus;
  telegramSent: boolean;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
}

export interface NotesViewState {
  filter: NoteFilter;
  notes: CustomerNote[];
  counts: { open: number; done: number; total: number };
}

/**
 * Applies a completed note status mutation to the current view state.
 * When `stale` is true (e.g. staff switched filter tabs while the request was in flight),
 * returns the state untouched and signals a refresh instead of corrupting the active tab.
 */
export function applyNoteToggleState(
  state: NotesViewState,
  noteId: string,
  nextStatus: NoteStatus,
  stale: boolean,
): { next: NotesViewState; shouldRefetch: boolean } {
  if (stale) {
    return { next: state, shouldRefetch: true };
  }
  let counts = state.counts;
  const prev = state.notes.find((n) => n.id === noteId);
  if (prev && prev.status !== nextStatus) {
    counts = nextStatus === 'done'
      ? { open: Math.max(0, counts.open - 1), done: counts.done + 1, total: counts.total }
      : { open: counts.open + 1, done: Math.max(0, counts.done - 1), total: counts.total };
  }
  const notes = state.filter === 'all'
    ? state.notes.map((n) => (n.id === noteId ? { ...n, status: nextStatus } : n))
    : state.notes.filter((n) => n.id !== noteId);
  return { next: { filter: state.filter, notes, counts }, shouldRefetch: false };
}

const CATEGORY_META: Record<NoteCategory, { label: string; cls: string }> = {
  bug: { label: 'Something broke', cls: 'snotes-tag--bug' },
  idea: { label: 'Idea / tweak', cls: 'snotes-tag--idea' },
  menu: { label: 'Menu wish', cls: 'snotes-tag--menu' },
};

export function formatNoteTime(iso: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  // PHT so note times agree with the KDS/Telegram clocks on any device timezone.
  const datePart = dt.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' });
  const timePart = dt.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Manila' });
  return `${datePart} · ${timePart}`;
}

export function renderNoteCard(note: CustomerNote, busy: boolean): string {
  const meta = CATEGORY_META[note.category] ?? CATEGORY_META.idea;
  const isDone = note.status === 'done';
  const time = formatNoteTime(note.createdAt);
  const details: string[] = [];
  if (note.contact) details.push(`From: ${esc(note.contact)}`);
  else details.push('From: Anonymous');
  if (note.orderNumber) details.push(`Order: ${esc(note.orderNumber)}`);
  if (note.page) details.push(`Page: ${esc(note.page)}`);
  if (note.viewport) details.push(`Screen: ${esc(note.viewport)}`);

  return `<article class="snotes-card${isDone ? ' is-done' : ''}" data-note-id="${esc(note.id)}">
  <div class="snotes-card__top">
    <span class="snotes-tag ${meta.cls}">${esc(meta.label)}</span>
    ${note.telegramSent ? '' : '<span class="snotes-tag snotes-tag--undelivered">Not delivered to Telegram</span>'}
    ${time ? `<span class="snotes-card__time">${esc(time)}</span>` : ''}
  </div>
  <p class="snotes-card__msg">${esc(note.message)}</p>
  <p class="snotes-card__meta">${details.join(' · ')}</p>
  <div class="snotes-card__foot">
    <span class="snotes-card__state">${isDone ? 'Resolved' : 'Open'}</span>
    <button type="button" class="snotes-card__btn${isDone ? ' is-reopen' : ''}" data-toggle-id="${esc(note.id)}" data-next-status="${isDone ? 'open' : 'done'}" ${busy ? 'disabled' : ''}>
      ${icon(isDone ? 'refresh_rounded' : 'check_rounded')}
      <span>${busy ? 'Saving...' : isDone ? 'Reopen' : 'Mark Done'}</span>
    </button>
  </div>
</article>`;
}

export function mountNotes(root: HTMLElement, getStaff: () => Staff | null): () => void {
  let disposed = false;
  let fetchSeq = 0;
  let loading = false;
  let error: string | null = null;
  let filter: NoteFilter = 'open';
  let notes: CustomerNote[] = [];
  let counts: { open: number; done: number; total: number } = { open: 0, done: 0, total: 0 };
  const busyIds = new Set<string>();

  root.innerHTML = `<div class="staff-shell">${staffNav('notes', getStaff())}<div class="snotes">
  <header class="appbar snotes__bar">
    <button type="button" class="icon-btn" data-act="back" aria-label="Back to dashboard">${icon('arrow_back')}</button>
    <h1 class="appbar__title snotes__title">CUSTOMER NOTES</h1>
    <button type="button" class="icon-btn snotes__refresh" data-act="refresh" aria-label="Refresh notes">${icon('refresh_rounded')}</button>
  </header>
  <main class="snotes__main" data-notes-body></main>
</div></div>`;
  const unbindNav = bindStaffNav(root, getStaff);

  const bodyEl = $('[data-notes-body]', root);

  function render() {
    const visible = filter === 'all' ? notes : notes.filter((n) => n.status === filter);

    const filterBar = `<div class="snotes__filters" role="tablist" aria-label="Filter customer notes">
      <button type="button" role="tab" class="snotes__tab${filter === 'open' ? ' is-active' : ''}" aria-selected="${filter === 'open'}" data-filter="open">Open <span class="snotes__count">${counts.open}</span></button>
      <button type="button" role="tab" class="snotes__tab${filter === 'done' ? ' is-active' : ''}" aria-selected="${filter === 'done'}" data-filter="done">Done <span class="snotes__count">${counts.done}</span></button>
      <button type="button" role="tab" class="snotes__tab${filter === 'all' ? ' is-active' : ''}" aria-selected="${filter === 'all'}" data-filter="all">All <span class="snotes__count">${counts.total}</span></button>
    </div>`;

    if (loading && notes.length === 0) {
      bodyEl.innerHTML = `${filterBar}<div class="snotes__empty"><p class="snotes__empty-title">Loading customer notes…</p></div>`;
      return;
    }

    if (error && notes.length === 0) {
      bodyEl.innerHTML = `${filterBar}<div class="snotes__err"><p>${esc(error)}</p><button type="button" class="snotes__retry" data-act="refresh">Try again</button></div>`;
      return;
    }

    const listHtml = visible.length
      ? `<div class="snotes__list">${visible.map((n) => renderNoteCard(n, busyIds.has(n.id))).join('')}</div>`
      : `<div class="snotes__empty">
          ${icon('done_all_rounded')}
          <p class="snotes__empty-title">${filter === 'open' ? 'All caught up!' : 'No notes here yet'}</p>
          <p class="snotes__empty-sub">${filter === 'open' ? 'No open customer notes right now.' : 'Customer bug reports, ideas, and menu wishes will appear here.'}</p>
        </div>`;

    const activeCount = filter === 'all' ? counts.total : filter === 'open' ? counts.open : counts.done;
    const truncated = activeCount > notes.length;
    const truncationHtml = truncated
      ? `<p class="snotes__banner" role="status">Showing the latest ${notes.length} of ${activeCount} notes. Older notes are not loaded.</p>`
      : '';
    bodyEl.innerHTML = `${filterBar}${error ? `<p class="snotes__banner" role="alert">${esc(error)}</p>` : ''}${truncationHtml}${listHtml}`;
  }

  async function fetchNotes() {
    if (!getStaff()) return;
    const seq = ++fetchSeq;
    const cached = peekCache<{ notes: CustomerNote[]; counts: { open: number; done: number; total: number } }>(`notes:${filter}`);
    if (cached) {
      notes = cached.notes;
      counts = cached.counts;
      loading = false;
    } else {
      loading = true;
    }
    error = null;
    render();
    const res = await staffCall<{
      success?: boolean;
      error?: string;
      notes?: CustomerNote[];
      counts?: { open?: number; done?: number; total?: number };
    }>(
      'getCustomerFeedback',
      { status: filter, limit: 200 },
      { timeoutSecs: 150, prefix: 'Could not load customer notes', offline: 'Could not load customer notes. Check your connection.' },
    );
    if (disposed || seq !== fetchSeq) return;
    if (!res.ok) {
      if (res.kind === 'auth') return;
      loading = false;
      error = res.message;
      render();
      return;
    }
    const payload = res.data;
    if (payload.success === false) {
      loading = false;
      error = payload.error || 'Could not load customer notes.';
      render();
      return;
    }
    notes = Array.isArray(payload.notes) ? payload.notes : [];
    if (payload.counts && typeof payload.counts.open === 'number' && typeof payload.counts.done === 'number') {
      counts = {
        open: payload.counts.open,
        done: payload.counts.done,
        total: typeof payload.counts.total === 'number' ? payload.counts.total : payload.counts.open + payload.counts.done,
      };
    } else if (filter === 'all') {
      const open = notes.filter((n) => n.status === 'open').length;
      counts = { open, done: notes.length - open, total: notes.length };
    } else if (filter === 'open') {
      counts = { open: notes.length, done: counts.done, total: notes.length + counts.done };
    } else {
      counts = { open: counts.open, done: notes.length, total: counts.open + notes.length };
    }
    writeCache(`notes:${filter}`, { notes, counts });
    loading = false;
    render();
  }

  async function toggleNote(noteId: string, nextStatus: NoteStatus) {
    if (busyIds.has(noteId) || !getStaff()) return;
    const seq = fetchSeq;
    busyIds.add(noteId);
    render();
    // 60s like the reads on this screen: callFn's 15s default aborts cold
    // instances after the note flip already landed server-side.
    const res = await staffCall(
      'updateFeedbackStatus',
      { noteId, status: nextStatus },
      { timeoutSecs: 60, prefix: 'Could not update note', offline: 'Could not update note. Check your connection.' },
    );
    if (disposed) return;
    busyIds.delete(noteId);
    if (!res.ok) {
      if (res.kind === 'auth') return;
      render();
      snack(res.message, { color: 'var(--error)' });
      return;
    }
    const { next, shouldRefetch } = applyNoteToggleState(
      { filter, notes, counts },
      noteId,
      nextStatus,
      seq !== fetchSeq,
    );
    notes = next.notes;
    counts = next.counts;
    render();
    if (!shouldRefetch) writeCache(`notes:${filter}`, { notes, counts });
    snack(nextStatus === 'done' ? 'Note marked done' : 'Note reopened', { color: 'var(--success)' });
    if (shouldRefetch) void fetchNotes();
  }

  function onRootClick(ev: Event) {
    if (disposed) return;
    const target = (ev.target as HTMLElement).closest<HTMLElement>('button');
    if (!target || target.hasAttribute('disabled')) return;
    const act = target.dataset.act;
    if (act === 'back') {
      go('/staff/dashboard');
      return;
    }
    if (act === 'refresh') {
      void fetchNotes();
      return;
    }
    const nextFilter = target.dataset.filter as NoteFilter | undefined;
    if (nextFilter && nextFilter !== filter) {
      filter = nextFilter;
      notes = [];
      void fetchNotes();
      return;
    }
    const noteId = target.dataset.toggleId;
    const nextStatus = target.dataset.nextStatus as NoteStatus | undefined;
    if (noteId && (nextStatus === 'open' || nextStatus === 'done')) {
      void toggleNote(noteId, nextStatus);
    }
  }

  root.addEventListener('click', onRootClick);

  const cached = peekCache<{ notes: CustomerNote[]; counts: { open: number; done: number; total: number } }>(`notes:${filter}`);
  if (cached) {
    notes = cached.notes;
    counts = cached.counts;
    loading = false;
  }
  render();
  void fetchNotes();
  return () => {
    disposed = true;
    unbindNav();
    root.removeEventListener('click', onRootClick);
  };
}
