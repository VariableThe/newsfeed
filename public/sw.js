/**
 * newsfeed Service Worker
 * Cache-first for shell, network-first for feeds, stale-while-revalidate for static assets
 */

const CACHE = 'newsfeed-v2'
const RUNTIME = 'newsfeed-feeds-v2'
const SHELL = '/index.html'

// Extract existing icon paths from manifest for precaching
const manifestIcons = [
  '/icons-192.png',
  '/icons-512.png',
  '/icons-512-maskable.png',
]

const STATIC_SHELL = ['/manifest.webmanifest', '/favicon.svg', ...manifestIcons]

// The hashed bundles a built shell loads (Vite emits them under /assets/)
const SHELL_ASSET = /(?:src|href)="(\/assets\/[^"]+)"/g

function shellAssets(html) {
  return [...new Set(Array.from(html.matchAll(SHELL_ASSET), (match) => match[1]))]
}

// Both install and refresh replace the shell last. A missing bundle must
// leave the previous shell and its hashed assets available to the old worker.
async function cacheShell(cache, response, assets) {
  await cache.addAll(assets)
  await cache.put(SHELL, response)
}

async function refreshShell(cache, cached) {
  const response = await fetch(SHELL, { cache: 'no-cache' })
  if (!response.ok) return
  const html = await response.clone().text()
  const assets = shellAssets(html)
  if (await cached.text() === html) {
    const cachedAssets = await Promise.all(assets.map((path) => cache.match(path)))
    if (cachedAssets.every(Boolean)) return
  }
  await cacheShell(cache, response, assets)
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      // Fetch the exact shell we are going to store only once. If an
      // asset fails during an upgrade, do not replace the working shell.
      const shell = await fetch(SHELL, { cache: 'no-cache' })
      if (!shell.ok) throw new Error('Offline shell was not available')
      const html = await shell.clone().text()
      await cacheShell(cache, shell, [...STATIC_SHELL, ...shellAssets(html)])
    }).then(() => {
      self.skipWaiting()
    })
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE && key !== RUNTIME) {
            return caches.delete(key)
          }
        })
      )
    }).then(() => {
      clients.claim()
    })
  )
})

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  const isSameOrigin = url.origin === self.location.origin

  // Never cache non-ok or opaque responses
  // Never intercept non-GET
  if (event.request.method !== 'GET') {
    return
  }

  // Feed routes: network-first with cache fallback
  if (isSameOrigin && url.pathname.startsWith('/feeds/')) {
    event.respondWith(
      (async () => {
        try {
          const networkResp = await fetch(event.request)
          if (networkResp.ok) {
            const feedCache = await caches.open(RUNTIME)
            feedCache.put(event.request, networkResp.clone())
          }
          return networkResp
        } catch (err) {
          // Fallback to cache
          const cache = await caches.open(RUNTIME)
          const cached = await cache.match(event.request)
          if (cached) return cached
          // Total failure: synthetic error response
          return new Response('Feed fetch failed offline', {
            status: 503,
            statusText: 'Service Unavailable',
            headers: { 'Content-Type': 'text/plain' },
          })
        }
      })()
    )
    return
  }

  // Navigations: serve cached shell first, revalidate in background
  // mode lives on the request, not on the parsed URL
  if (isSameOrigin && event.request.mode === 'navigate') {
    const cachedShell = caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(SHELL)
      // The browser consumes the navigation body as soon as respondWith resolves.
      // Give refresh its own body before handing the original to the browser.
      return { cache, cached, refreshCopy: cached?.clone() }
    })
    // Keep the worker alive for the refresh without delaying the cached response.
    event.waitUntil(cachedShell.then(({ cache, refreshCopy }) => {
      if (refreshCopy) return refreshShell(cache, refreshCopy)
    }).catch(() => {
      // Background revalidation must never affect the served response.
    }))
    event.respondWith(
      (async () => {
        const { cache, cached } = await cachedShell
        if (cached) return cached
        // No shell cached, fall back to network without throwing
        try {
          const networkResp = await fetch(event.request)
          return networkResp
        } catch (err) {
          // Last resort: any cached shell, then a plain non-HTML error
          const fallback = await cache.match(SHELL)
          if (fallback) return fallback
          return new Response('Offline', { status: 503, statusText: 'Offline', headers: { 'Content-Type': 'text/plain' } })
        }
      })()
    )
    return
  }

  // Do not let a non-navigation shell request overwrite the cached shell
  // without going through the atomic bundle-and-shell update above.
  if (isSameOrigin && url.pathname === SHELL) return

  // Other same-origin static assets: cache-first (consult cache BEFORE network)
  if (isSameOrigin) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE)
        const cached = await cache.match(event.request)
        if (cached) {
          // Revalidate in background
          try {
            const networkResp = await fetch(event.request)
            if (networkResp.ok) {
              cache.put(event.request, networkResp.clone())
            }
          } catch (err) {
            // ignore background revalidate failures
          }
          return cached
        }
        // Not in cache, fetch from network
        try {
          const networkResp = await fetch(event.request)
          if (networkResp.ok) {
            cache.put(event.request, networkResp.clone())
          }
          return networkResp
        } catch (err) {
          // Network rejected, return cached if present (already checked above)
          return cached || new Response('Offline', { status: 503, statusText: 'Offline', headers: { 'Content-Type': 'text/plain' } })
        }
      })()
    )
    return
  }

  // Cross-origin: just fetch
  event.respondWith(fetch(event.request))
})