import { useSyncExternalStore } from 'react';
import { api, HttpError, isUnreachable } from '../api';
import { useI18n } from '../i18n';
import { Notice } from './Notice';

interface Job {
  pending: boolean;
  assigned?: number;
  /** Server message of a failure; empty string = no connection. */
  error?: string;
}

/** Outlives the result screen, so that looking at an item does not allow a second run. */
let job: Job = { pending: false };
const listeners = new Set<() => void>();
const set = (next: Job) => {
  job = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

async function assign(reload: () => void) {
  if (job.pending) return;
  set({ pending: true });
  try {
    const { assigned } = await api.assignCategories();
    set({ pending: false, assigned });
  } catch (error) {
    set({ pending: false, error: error instanceof HttpError && !isUnreachable(error) ? error.message : '' });
  }
  reload();
}

/** For items stored before there were categories. `open` = how many of them are left. */
export function AssignCategories({ open, reload }: { open: number; reload: () => void }) {
  const { t } = useI18n();
  const { pending, assigned, error } = useSyncExternalStore(subscribe, () => job);
  return (
    <div className="assign">
      {(open > 0 || pending) && (
        <button type="button" className="button button-quiet" disabled={pending} onClick={() => void assign(reload)}>
          {pending && <span className="spinner" aria-hidden="true" />}
          {t.category.assign(open)}
        </button>
      )}
      <div aria-live="polite">
        {pending && <p className="muted">{t.category.assigning}</p>}
        {assigned !== undefined && <p className="muted">{t.category.assigned(assigned)}</p>}
      </div>
      {error !== undefined && <Notice tone="error">{error ? t.common.requestFailed(error) : t.category.lost}</Notice>}
    </div>
  );
}
