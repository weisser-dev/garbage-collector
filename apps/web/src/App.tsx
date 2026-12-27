import { useCallback, useEffect, useState } from 'react';
import type { Language, Settings } from '@gc/shared';
import { api } from './api';
import { initialLanguage, LanguageContext, languages, rememberLanguage } from './i18n';
import { useRoute, type Route } from './router';
import { useItems } from './items/useItems';
import type { UploadQueue } from './queue/queue';
import { CameraIcon, ListIcon, SlidersIcon } from './components/Icons';
import { Capture } from './screens/Capture';
import { Results, type ListView } from './screens/Results';
import { Detail } from './screens/Detail';
import { SettingsScreen } from './screens/Settings';

export function App({ queue, onUploaded }: { queue: UploadQueue; onUploaded: (apply: ReturnType<typeof useItems>['apply']) => void }) {
  const route = useRoute();
  const state = useItems();
  const [language, setLanguage] = useState<Language>(initialLanguage);
  const [view, setView] = useState<ListView>({ filter: 'all', sort: 'newest', minPrice: '' });

  const adopt = useCallback((settings: Settings) => {
    if (!(settings.language in languages)) return;
    setLanguage(settings.language);
    rememberLanguage(settings.language);
  }, []);

  useEffect(() => {
    api.settings().then(adopt, () => undefined);
  }, [adopt]);

  useEffect(() => onUploaded(state.apply), [onUploaded, state.apply]);

  // Send stored photos now, when the connection returns, and every 30 s in between.
  useEffect(() => {
    const resume = () => void queue.resume();
    void queue.load().then(resume);
    window.addEventListener('online', resume);
    const timer = setInterval(resume, 30_000);
    return () => {
      window.removeEventListener('online', resume);
      clearInterval(timer);
    };
  }, [queue]);

  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route.screen]);

  return (
    <LanguageContext.Provider value={language}>
      <Shell route={route} language={language}>
        {route.screen === 'capture' && <Capture queue={queue} />}
        {route.screen === 'results' && <Results state={state} view={view} onView={setView} />}
        {route.screen === 'detail' && <Detail key={route.id} id={route.id} state={state} />}
        {route.screen === 'settings' && <SettingsScreen onSaved={adopt} />}
      </Shell>
    </LanguageContext.Provider>
  );
}

function Shell({ route, language, children }: { route: Route; language: Language; children: React.ReactNode }) {
  const t = languages[language].messages;
  const current = route.screen === 'detail' ? 'results' : route.screen;
  const entries = [
    { screen: 'capture', label: t.nav.capture, icon: <CameraIcon /> },
    { screen: 'results', label: t.nav.results, icon: <ListIcon /> },
    { screen: 'settings', label: t.nav.settings, icon: <SlidersIcon /> },
  ];
  return (
    <div className="shell">
      <nav className="nav" aria-label={t.nav.main}>
        <div className="brand">
          <img src="/logo.svg" alt="" width="40" height="40" />
          <span>{t.appName}</span>
        </div>
        {entries.map((entry) => (
          <a key={entry.screen} href={`#/${entry.screen}`} aria-current={current === entry.screen ? 'page' : undefined}>
            {entry.icon}
            <span>{entry.label}</span>
          </a>
        ))}
      </nav>
      <main className="main">{children}</main>
    </div>
  );
}
