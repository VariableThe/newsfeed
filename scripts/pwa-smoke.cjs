// Run through .github/workflows/pwa-smoke.yml with a real, fresh Chromium profile.
// Only temporary localhost responses are used; no production origin or credentials.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { join } = require('node:path')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { chromium } = require('playwright')

const newWorker = readFileSync(join(__dirname, '../public/sw.js'), 'utf8')
const oldWorker = process.env.NEWSFEED_BASE_WORKER
  ? readFileSync(process.env.NEWSFEED_BASE_WORKER, 'utf8')
  : null
const cacheName = 'newsfeed-v2'
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
)

function fixtureShell(build) {
  return '<!doctype html><html><head><meta charset="utf-8"><title>Newsfeed smoke</title>'
    + '<script type="module" crossorigin src="/assets/bundle-' + build + '.js"></script>'
    + '<link rel="stylesheet" crossorigin href="/assets/bundle-' + build + '.css"></head>'
    + '<body data-shell="' + build + '"><h1>Fixture ' + build + '</h1>'
    + '<script>if (!navigator.serviceWorker.controller) {'
    + 'navigator.serviceWorker.register("/sw.js", {updateViaCache: "none"})'
    + '}</script></body></html>'
}

async function withFixture(run, worker = newWorker) {
  const state = { build: 'a', worker, offline: false, missingCss: false }
  const server = createServer((req, res) => {
    if (state.offline) {
      req.socket.destroy()
      return
    }
    function serve(type, body, status = 200) {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' })
      res.end(body)
    }
    switch (req.url) {
      case '/':
      case '/index.html':
        return serve('text/html; charset=utf-8', fixtureShell(state.build))
      case '/sw.js':
        return serve('text/javascript', state.worker)
      case '/manifest.webmanifest':
        return serve('application/manifest+json', '{"name":"Newsfeed smoke","start_url":"/"}')
      case '/favicon.svg':
        return serve('image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>')
      case '/icons-192.png':
      case '/icons-512.png':
      case '/icons-512-maskable.png':
        return serve('image/png', image)
      case '/assets/bundle-' + state.build + '.js':
        return serve('text/javascript', 'document.body.dataset.bundle = "' + state.build + '"')
      case '/assets/bundle-' + state.build + '.css':
        if (!state.missingCss) {
          return serve('text/css', 'body { --fixture-build: ' + state.build + '; }')
        }
        break
    }
    return serve('text/plain', 'Not Found', 404)
  })
  let browser
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = 'http://127.0.0.1:' + server.address().port
    browser = await chromium.launch()
    const context = await browser.newContext()
    const setOffline = async (value) => {
      state.offline = value
      await context.setOffline(value)
    }
    await run({ context, origin, state, setOffline })
  } finally {
    server.closeAllConnections()
    await Promise.all([
      browser?.close(),
      new Promise((resolve) => server.close(resolve)),
    ])
  }
}

async function openBuild(context, origin, build) {
  const page = await context.newPage()
  const network = []
  page.on('response', (res) => {
    network.push([res.url().replace(origin, ''), res.status(), res.fromServiceWorker()])
  })
  page.on('requestfailed', (req) => {
    network.push([req.url().replace(origin, ''), req.failure()?.errorText])
  })
  const response = await page.goto(origin, { timeout: 12_000 })
  assert.equal(response?.status(), 200, 'Expected a working shell navigation')
  try {
    await page.waitForFunction((expected) => (
      document.body.dataset.shell === expected
      && document.body.dataset.bundle === expected
      && getComputedStyle(document.body).getPropertyValue('--fixture-build').trim() === expected
    ), build, { timeout: 10_000 })
  } catch (error) {
    const actual = await page.evaluate(async (cacheName) => {
      const cache = await caches.open(cacheName)
      const shell = await cache.match('/index.html')
      const html = (await shell?.text()) || ''
      return {
        shell: document.body.dataset.shell,
        bundle: document.body.dataset.bundle,
        style: getComputedStyle(document.body).getPropertyValue('--fixture-build').trim(),
        controlled: Boolean(navigator.serviceWorker.controller),
        cachedShell: html.match(/data-shell="([^"]+)"/)?.[1],
        cachedAssets: (await cache.keys()).map((req) => new URL(req.url).pathname),
      }
    }, cacheName)
    throw new Error('Build ' + build + ' was not rendered: ' + JSON.stringify({ actual, network }), {
      cause: error,
    })
  }
  return page
}

async function waitForControl(page) {
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), undefined, {
    timeout: 10_000,
  })
}

async function waitForCachedBuild(page, build) {
  // Playwright's waitForFunction polls synchronously; an async predicate's
  // Promise is truthy even if the eventual CacheStorage result is false.
  const deadline = Date.now() + 10_000
  do {
    const found = await page.evaluate(async ({ cacheName, build }) => {
      const cache = await caches.open(cacheName)
      const shell = await cache.match('/index.html')
      return (await shell?.text())?.includes('data-shell="' + build + '"')
        && Boolean(await cache.match('/assets/bundle-' + build + '.js'))
        && Boolean(await cache.match('/assets/bundle-' + build + '.css'))
    }, { cacheName, build })
    if (found) return
    await delay(50)
  } while (Date.now() < deadline)
  assert.fail('Build ' + build + ' was not committed to the offline cache')
}

async function updateWorker(page, expectedState) {
  const state = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    const terminal = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Worker update did not finish')), 12_000)
      function observe() {
        const worker = registration.installing || registration.waiting
        if (!worker) return
        function changed() {
          if (worker.state === 'activated' || worker.state === 'redundant') {
            clearTimeout(timer)
            resolve(worker.state)
          }
        }
        worker.addEventListener('statechange', changed)
        changed()
      }
      registration.addEventListener('updatefound', observe, { once: true })
      observe()
    })
    const [, result] = await Promise.all([registration.update(), terminal])
    return result
  })
  assert.equal(state, expectedState)
}

test('a fresh install opens with its JavaScript and CSS when offline', { timeout: 35_000 }, async () => {
  await withFixture(async ({ context, origin, setOffline }) => {
    const first = await openBuild(context, origin, 'a')
    await waitForControl(first)
    await first.close()

    await setOffline(true)
    const second = await openBuild(context, origin, 'a')
    await waitForControl(second)
  })
})

test('an incomplete worker upgrade preserves the old shell until it can install cleanly', {
  timeout: 65_000,
  skip: !oldWorker || oldWorker === newWorker ? 'A distinct base-branch worker is required' : false,
}, async () => {
  await withFixture(async ({ context, origin, state, setOffline }) => {
    const first = await openBuild(context, origin, 'a')
    await waitForControl(first)
    // The old worker caches the bundles only after it controls an online launch.
    const cached = await openBuild(context, origin, 'a')
    await waitForCachedBuild(cached, 'a')

    Object.assign(state, { build: 'b', worker: newWorker, missingCss: true })
    await updateWorker(cached, 'redundant')
    await setOffline(true)
    const prior = await openBuild(context, origin, 'a')
    await waitForControl(prior)

    await setOffline(false)
    state.missingCss = false
    await updateWorker(prior, 'activated')
    await waitForCachedBuild(prior, 'b')
    await setOffline(true)
    const upgraded = await openBuild(context, origin, 'b')
    await waitForControl(upgraded)
  }, oldWorker)
})

test('a changed shell with the same worker is refreshed for the next offline launch', {
  timeout: 45_000,
}, async () => {
  await withFixture(async ({ context, origin, state, setOffline }) => {
    const first = await openBuild(context, origin, 'a')
    await waitForControl(first)
    state.build = 'b'
    const cached = await openBuild(context, origin, 'a')
    await waitForCachedBuild(cached, 'b')

    await setOffline(true)
    const refreshed = await openBuild(context, origin, 'b')
    await waitForControl(refreshed)
  })
})
