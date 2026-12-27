import { useEffect, useState } from 'react';
import type { EnhanceRequest, Item, Photo } from '@gc/shared';
import { api } from '../api';
import { useI18n } from '../i18n';
import { copyText, downloadUrl, listingText, TITLE_LIMIT } from '../explain';
import { ExternalIcon } from './Icons';
import { Notice } from './Notice';
import type { Run } from './run';

const POST_URL = 'https://www.kleinanzeigen.de/p-anzeige-aufgeben-schritt2.html';

function ListingPhoto({ item, photo, index, run, codex }: { item: Item; photo: Photo; index: number; run: Run; codex: boolean }) {
  const { t } = useI18n();
  const [working, setWorking] = useState(false);
  const [useImproved, setUseImproved] = useState(true);
  const improved = photo.enhancedUrl;
  const chosen = improved && useImproved ? improved : photo.imageUrl;

  const enhance = async (method: EnhanceRequest['method']) => {
    setWorking(true);
    if (await run(() => api.enhancePhoto(item.id, photo.id, { method }))) setUseImproved(true);
    setWorking(false);
  };

  return (
    <li>
      {improved ? (
        <div className="compare" role="radiogroup" aria-label={t.listing.downloadNth(index + 1)}>
          {([false, true] as const).map((after) => (
            <label key={String(after)}>
              <input type="radio" name={`version-${photo.id}`} checked={useImproved === after} onChange={() => setUseImproved(after)} />
              <img src={after ? improved : photo.imageUrl} alt="" />
              <span>{after ? t.listing.improved : t.listing.original}</span>
            </label>
          ))}
        </div>
      ) : (
        <img className="listing-photo" src={photo.thumbUrl} alt="" />
      )}
      <div className="photo-actions">
        <a className="button button-small" href={downloadUrl(chosen)} download aria-label={t.listing.downloadNth(index + 1)}>
          {t.listing.download}
        </a>
        <button type="button" className="button button-small" disabled={working} onClick={() => void enhance('basic')}>
          {working ? t.listing.improving : t.listing.improve}
        </button>
        {codex && (
          <button type="button" className="button button-small" disabled={working} onClick={() => void enhance('codex')}>
            {t.listing.improveCodex}
          </button>
        )}
      </div>
    </li>
  );
}

export function ListingBlock({ item, run, onRewrite, writing }: { item: Item; run: Run; onRewrite: () => void; writing: boolean }) {
  const { t } = useI18n();
  const listing = item.listing!;
  const stored = { title: listing.title, description: listing.description, price: String(listing.priceEur) };
  const [values, setValues] = useState(stored);
  const [copied, setCopied] = useState<'' | 'ok' | 'failed'>('');
  const [confirming, setConfirming] = useState(false);
  const [codex, setCodex] = useState(false);

  // Take over new text from the server, but keep what is being typed on unrelated updates.
  const key = JSON.stringify([stored, listing.createdAt]);
  useEffect(() => setValues(stored), [key]);
  useEffect(() => {
    api.providers().then(
      (list) => setCodex(list.some((p) => p.available && p.supportsImageEdit)),
      () => undefined,
    );
  }, []);

  const price = Number(values.price.trim().replace(',', '.'));
  const priceOk = values.price.trim() !== '' && price >= 0;
  const dirty = values.title !== stored.title || values.description !== stored.description || values.price !== stored.price;

  const copy = async (text: string) => {
    setCopied('');
    setCopied((await copyText(text)) ? 'ok' : 'failed');
  };

  const copyButton = (what: string, text: string) => (
    <button type="button" className="button button-small" aria-label={t.listing.copyWhat(what)} onClick={() => void copy(text)}>
      {t.listing.copy}
    </button>
  );

  const rewrite = () => {
    if ((listing.edited || dirty) && !confirming) return setConfirming(true);
    setConfirming(false);
    onRewrite();
  };

  const tooLong = values.title.length > TITLE_LIMIT;

  return (
    <section className="panel listing" aria-labelledby="listing-heading">
      <h2 id="listing-heading">{t.listing.heading}</h2>
      <p className="warning">{t.listing.selfPost}</p>

      <div className="field">
        <div className="field-head">
          <label htmlFor="listing-title">{t.listing.title}</label>
          <span className={tooLong ? 'error-text' : 'muted'}>
            {values.title.length}/{TITLE_LIMIT}
            {tooLong ? ` ${t.listing.tooLong}` : ''}
          </span>
        </div>
        <div className="with-copy">
          <input id="listing-title" value={values.title} aria-invalid={tooLong} onChange={(e) => setValues({ ...values, title: e.target.value })} />
          {copyButton(t.listing.title, values.title)}
        </div>
      </div>
      <div className="field">
        <div className="field-head">
          <label htmlFor="listing-description">{t.listing.description}</label>
          {copyButton(t.listing.description, values.description)}
        </div>
        <textarea id="listing-description" rows={9} value={values.description} onChange={(e) => setValues({ ...values, description: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="listing-price">{t.listing.price}</label>
        <div className="with-copy">
          <input id="listing-price" inputMode="decimal" value={values.price} aria-invalid={!priceOk} onChange={(e) => setValues({ ...values, price: e.target.value })} />
          {copyButton(t.listing.price, values.price)}
        </div>
        {!priceOk && <span className="error-text">{t.listing.priceInvalid}</span>}
      </div>

      <div className="photo-actions">
        {dirty && (
          <button
            type="button"
            className="button button-primary"
            disabled={!priceOk}
            onClick={() => void run(() => api.patchItem(item.id, { listing: { title: values.title, description: values.description, priceEur: price } }))}
          >
            {t.listing.saveChanges}
          </button>
        )}
        <button type="button" className="button" onClick={() => void copy(listingText({ title: values.title, description: values.description, priceEur: priceOk ? price : listing.priceEur }))}>
          {t.listing.copyAll}
        </button>
        <button type="button" className={`button${confirming ? ' button-danger' : ''}`} disabled={writing} onClick={rewrite}>
          {confirming ? t.listing.againConfirm : t.listing.again}
        </button>
        {confirming && (
          <button type="button" className="button button-quiet" onClick={() => setConfirming(false)}>
            {t.common.cancel}
          </button>
        )}
      </div>
      <div aria-live="polite">
        {copied === 'ok' && <p className="muted">{t.listing.copied}</p>}
        {copied === 'failed' && <Notice tone="error">{t.listing.copyFailed}</Notice>}
      </div>

      <h3>{t.listing.photos}</h3>
      <p className="muted">{t.listing.improveNote}</p>
      <ul className="listing-photos">
        {item.photos.map((photo, i) => (
          <ListingPhoto key={photo.id} item={item} photo={photo} index={i} run={run} codex={codex} />
        ))}
      </ul>
      <a className="button button-primary button-big" href={POST_URL} target="_blank" rel="noopener noreferrer">
        {t.listing.open}
        <ExternalIcon />
        <span className="visually-hidden"> ({t.detail.newTab})</span>
      </a>
    </section>
  );
}
