import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

// Keep the Host header: the server refuses writes whose Origin names another host.
const server = { target: 'http://localhost:8787', changeOrigin: false };

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['logo.svg', 'favicon.ico', 'favicon-32.png', 'apple-touch-icon.png'],
      manifest: {
        id: '/',
        name: 'Garbage Collector',
        short_name: 'Garbage',
        description: 'Appraise estate and barn finds from photos.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        theme_color: '#17443c',
        background_color: '#f4f0e6',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest}'],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api\//, /^\/media\//],
        // The only API response ever cached is the item list. These callbacks are
        // serialised into the service worker, so they must be self-contained.
        runtimeCaching: [
          {
            urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname === '/api/items',
            handler: 'NetworkFirst',
            method: 'GET',
            options: { cacheName: 'gc-item-lists', networkTimeoutSeconds: 5, expiration: { maxEntries: 8 } },
          },
          {
            urlPattern: ({ url, sameOrigin }) => sameOrigin && url.pathname.startsWith('/media/'),
            handler: 'CacheFirst',
            options: { cacheName: 'gc-media', expiration: { maxEntries: 300, maxAgeSeconds: 2592000 } },
          },
        ],
      },
    }),
  ],
  server: { proxy: { '/api': server, '/media': server } },
  preview: { proxy: { '/api': server, '/media': server } },
  test: { environment: 'happy-dom', include: ['test/**/*.test.{ts,tsx}'] },
} as Parameters<typeof defineConfig>[0]);
