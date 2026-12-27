import type { ReactNode } from 'react';
import { useI18n } from '../i18n';

export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'error' }) {
  return (
    <div className={`notice notice-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function Unreachable({ onRetry }: { onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <div className="empty" role="alert">
      <h2>{t.common.unreachable}</h2>
      <p className="muted">{t.common.unreachableHint}</p>
      <button type="button" className="button" onClick={onRetry}>
        {t.common.retry}
      </button>
    </div>
  );
}

export function Loading() {
  const { t } = useI18n();
  return (
    <p className="empty" role="status">
      <span className="spinner" aria-hidden="true" /> {t.common.loading}
    </p>
  );
}
