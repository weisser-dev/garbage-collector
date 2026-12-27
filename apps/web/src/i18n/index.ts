import { createContext, useContext } from 'react';
import type { Language } from '@gc/shared';
import { de, type Messages } from './de';
import { en } from './en';

export type { Messages };

/** A new language is one more dictionary file plus one line here (and the Language type in @gc/shared). */
export const languages: Record<Language, { label: string; locale: string; messages: Messages }> = {
  de: { label: 'Deutsch', locale: 'de-DE', messages: de },
  en: { label: 'English', locale: 'en-GB', messages: en },
};

const STORAGE_KEY = 'gc.language';

const isLanguage = (value: unknown): value is Language => typeof value === 'string' && value in languages;

/** Language to use before the settings are loaded (or when the server is away). */
export function initialLanguage(): Language {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (isLanguage(stored)) return stored;
  } catch {
    /* storage blocked */
  }
  const browser = navigator.language?.slice(0, 2).toLowerCase();
  return isLanguage(browser) ? browser : 'en';
}

export function rememberLanguage(language: Language): void {
  try {
    localStorage.setItem(STORAGE_KEY, language);
  } catch {
    /* storage blocked */
  }
}

export const LanguageContext = createContext<Language>('de');

export function useI18n() {
  const language = useContext(LanguageContext);
  const { messages: t, locale } = languages[language];
  return { t, locale, language };
}
