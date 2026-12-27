import type { Item } from '@gc/shared';
import { useI18n } from '../i18n';
import { isSet, piecesOf } from '../format';

/** Set or single piece, at a glance: a filled label for sets, quiet text for single things. */
export function SetMark({ item }: { item: Item }) {
  const { t } = useI18n();
  const id = item.identification;
  if (!id) return null;
  if (isSet(item)) {
    const pieces = piecesOf(item);
    return <span className="set-mark">{pieces ? t.set.mark(pieces) : t.set.name}</span>;
  }
  // Older items carry no kind; a counted lot among them must not be called a single piece.
  if (id.kind === undefined && (item.focus?.pieces ?? 1) > 1) return null;
  return <span className="single-mark muted">{t.set.single}</span>;
}
