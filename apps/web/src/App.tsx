import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { Language, Settings } from '@gc/shared';
import { api } from './api';
import { initialLanguage, LanguageContext, languages, rememberLanguage } from './i18n';
import { useRoute, type Route } from './router';
import { useItems } from './items/useItems';
import type { UploadQueue } from './queue/queue';
import { CameraIcon, ListIcon, SlidersIcon } from './components/Icons';
import { Capture } from './screens/Capture';
import { PAGE, Results, type ListView } from './screens/Results';
import { Detail } from './screens/Detail';
import { SettingsScreen } from './screens/Settings';

export type QueueListener = Pick<ReturnType<typeof useItems>, 'apply' | 'reload'>;

export function App({ queue, connect }: { queue: UploadQueue; connect: (listener: QueueListener) => void }) {
  const route = useRoute();
  const state = useItems();
  const [language, setLanguage] = useState<Language>(initialLanguage);
  const [settings, setSettings] = useState<Settings>();
  const [view, setView] = useState<ListView>({ filter: 'all', setsOnly: false, category: 'all', limit: PAGE, sort: 'newest', minPrice: '' });

  const adopt = useCallback((settings: Settings) => {
    setSettings(settings);
    if (!(settings.language in languages)) return;
    setLanguage(settings.language);
    rememberLanguage(settings.language);
  }, []);

  useEffect(() => {
    api.settings().then(adopt, () => undefined);
  }, [adopt]);

  useEffect(() => connect({ apply: state.apply, reload: state.reload }), [connect, state.apply, state.reload]);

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

  const itemId = route.screen === 'detail' ? route.id : undefined;
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route.screen, itemId]);

  return (
    <LanguageContext.Provider value={language}>
      <Shell route={route} language={language} queue={queue}>
        {route.screen === 'capture' && <Capture queue={queue} />}
        {route.screen === 'results' && <Results state={state} view={view} onView={setView} queue={queue} settings={settings} />}
        {route.screen === 'detail' && <Detail key={route.id} id={route.id} state={state} queue={queue} />}
        {route.screen === 'settings' && <SettingsScreen onSaved={adopt} />}
      </Shell>
    </LanguageContext.Provider>
  );
}

function Shell({ route, language, queue, children }: { route: Route; language: Language; queue: UploadQueue; children: React.ReactNode }) {
  const drafts = useSyncExternalStore(queue.subscribe, queue.getSnapshot).drafts.length;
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
            {entry.screen === 'capture' && drafts > 0 && <b className="badge">{drafts}</b>}
          </a>
        ))}
      </nav>
      <main className="main">{children}</main>
    </div>
  );
}
