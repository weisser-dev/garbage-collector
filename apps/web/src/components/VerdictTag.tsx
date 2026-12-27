import type { Item } from '@gc/shared';
import { useI18n } from '../i18n';
import { isBusy, needsCloseup, verdictOf } from '../format';
import { CameraIcon, PauseIcon, VerdictIcon } from './Icons';

/** The luggage-tag label: verdict when finished, progress or failure before that. */
export function VerdictTag({ item }: { item: Item }) {
  const { t } = useI18n();
  if (isBusy(item)) {
    return (
      <span className="tag tag-busy">
        <span className="spinner" aria-hidden="true" />
        {t.status[item.status]}
      </span>
    );
  }
  if (item.status === 'waiting') {
    return (
      <span className="tag tag-unknown">
        <PauseIcon />
        {t.status.waiting}
      </span>
    );
  }
  if (needsCloseup(item)) {
    return (
      <span className="tag tag-unknown">
        <CameraIcon />
        {t.closeup.tag}
      </span>
    );
  }
  const verdict = verdictOf(item);
  return (
    <span className={`tag tag-${verdict}`}>
      <VerdictIcon verdict={verdict} />
      {item.status === 'error' ? t.status.error : t.verdict[verdict]}
    </span>
  );
}
