import { useSyncExternalStore } from 'react';

export type Route = { screen: 'capture' } | { screen: 'results' } | { screen: 'detail'; id: string } | { screen: 'settings' };

export function parseRoute(hash: string): Route {
  const [first, second] = hash.replace(/^#\/?/, '').split('/');
  if (first === 'results') return second ? { screen: 'detail', id: decodeURIComponent(second) } : { screen: 'results' };
  if (first === 'settings') return { screen: 'settings' };
  return { screen: 'capture' };
}

const subscribe = (listener: () => void) => {
  window.addEventListener('hashchange', listener);
  return () => window.removeEventListener('hashchange', listener);
};

export function useRoute(): Route {
  return parseRoute(useSyncExternalStore(subscribe, () => window.location.hash));
}
