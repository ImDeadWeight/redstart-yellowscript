// =============================================================================
// Tests for ys_check_page: a real headless run.
// =============================================================================
// The headless test drives whatever Chrome/Edge/Chromium this machine has and
// is skipped when there is none (a CI image without a browser).

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { Cdp, findBrowser, launch } from '../browser/cdp.ts'
import { isLocalPage } from '../browser/page-check.ts'
import { killTree } from './command-run.ts'
import { createCheckPageTool } from './check-page-tool.ts'

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-page-')))
after(() => fs.rmSync(root, { recursive: true, force: true }))
fs.writeFileSync(path.join(root, 'index.html'), '<title>Local</title><p>hello</p>')

const browser = findBrowser()

describe('ys_check_page in a real headless browser', { skip: browser ? false : 'no Chrome, Edge or Chromium on this machine' }, () => {
  test('reports the exception, the console error, the 404 and the canvas', async () => {
    const page = `<!doctype html><title>Barrels</title>
<canvas id="c" width="320" height="240"></canvas>
<img src="/missing.png">
<script>
  console.error('sprite sheet failed');
  setTimeout(() => { undefinedFunction() }, 200);
</script>`
    const server = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(page)
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    const shots = path.join(root, 'shots')
    try {
      const tool = createCheckPageTool({ browser: () => browser, screenshotDir: () => shots })
      const result = await tool.execute({ target: `http://127.0.0.1:${port}/`, wait_s: 1 }, { workspaceRoots: [root] })
      assert.equal(result.isError, false, result.content)
      assert.match(result.content, /loaded, title "Barrels"/)
      assert.match(result.content, /\[exception\].*undefinedFunction/)
      assert.match(result.content, /\[error\] sprite sheet failed/)
      assert.match(result.content, /404|ERR_|Failed to load/)
      assert.match(result.content, /canvas 320x240/)
      assert.equal(result.summary, 'ys_check_page — problems found')
      assert.ok(result.images?.[0]?.startsWith('data:image/png;base64,'))
      assert.equal(fs.readdirSync(shots).length, 1, 'the screenshot is saved for the person')
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  test('a clean workspace file reports no errors', async () => {
    const tool = createCheckPageTool({ browser: () => browser, screenshotDir: () => null })
    const result = await tool.execute({ target: 'index.html', wait_s: 0 }, { workspaceRoots: [root] })
    assert.match(result.content, /No errors/)
    assert.match(result.content, /hello/)
  })

  // A stand-in for a Tauri window: a browser already running with debugging
  // on, one local page and one that is not (the person's own tab).
  test('app:<port> checks the running local page in place and leaves the rest alone', { timeout: 120_000 }, async () => {
    fs.writeFileSync(path.join(root, 'app.html'), '<title>Blueprints</title><p>board</p><script>console.error("tasksOf is not a function")</script>')
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-attach-'))
    const { child, wsUrl } = await launch(browser!, profile)
    const cdp = await Cdp.connect(wsUrl)
    const port = Number(new URL(wsUrl).port)
    try {
      await cdp.send('Target.createTarget', { url: pathToFileURL(path.join(root, 'app.html')).toString() })
      await cdp.send('Target.createTarget', { url: 'data:text/html,<title>Bank</title>secret' })
      await new Promise((r) => setTimeout(r, 500))
      const tool = createCheckPageTool({ browser: () => null, screenshotDir: () => null })

      const result = await tool.execute({ target: `app:${port} app.html`, wait_s: 0 }, { workspaceRoots: [root] })
      assert.equal(result.isError, false, result.content)
      assert.match(result.content, /app\.html — loaded, title "Blueprints"/)
      assert.match(result.content, /board/)
      assert.match(result.content, /checked in place and left open/)
      assert.match(result.content, /page\(s\) not on this machine were left out/)
      assert.doesNotMatch(result.content, /secret|Bank/)

      // reload: the console error during load is caught.
      const reloaded = await tool.execute({ target: `app:${port} app.html`, steps: [{ reload: true }], wait_s: 0 }, { workspaceRoots: [root] })
      assert.match(reloaded.content, /\[error\] \(after step 1\) tasksOf is not a function/)

      // The pages are still open: nothing was closed.
      const { targetInfos } = await cdp.send('Target.getTargets')
      assert.ok(targetInfos.some((t: { url: string }) => t.url.endsWith('app.html')))
      assert.ok(targetInfos.some((t: { url: string }) => t.url.startsWith('data:')))

      const none = await tool.execute({ target: `app:${port} nope`, wait_s: 0 }, { workspaceRoots: [root] })
      assert.equal(none.isError, true)
      assert.match(none.content, /no local page .* matches "nope"/)
      assert.doesNotMatch(none.content, /secret|Bank/)
    } finally {
      cdp.close()
      killTree(child)
      await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => undefined)
    }
  })
})

describe('ys_check_page app:<port>, without a browser', () => {
  const tool = createCheckPageTool({ browser: () => null, screenshotDir: () => null })

  test('a closed port says how to open one', async () => {
    const server = http.createServer()
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    await new Promise<void>((r) => server.close(() => r()))
    const result = await tool.execute({ target: `app:${port}` }, { workspaceRoots: [root] })
    assert.equal(result.isError, true)
    assert.match(result.content, /nothing answers on 127\.0\.0\.1:\d+.*debug_port/)
  })

  test('bad arguments', async () => {
    assert.match((await tool.execute({ target: 'app:x' }, { workspaceRoots: [root] })).content, /takes a DevTools port/)
    assert.match((await tool.execute({ target: 'app:9222', viewport: '390x844' }, { workspaceRoots: [root] })).content, /resize its window/)
  })
})

describe('isLocalPage', () => {
  test('this machine and the workspace only', () => {
    assert.ok(isLocalPage('http://localhost:1420/', [root]))
    assert.ok(isLocalPage('http://tauri.localhost/index.html', [root]))
    assert.ok(isLocalPage('tauri://localhost/', [root]))
    assert.ok(isLocalPage('http://127.0.0.1:5173/board', [root]))
    assert.ok(isLocalPage(pathToFileURL(path.join(root, 'index.html')).toString(), [root]))
    assert.equal(isLocalPage('https://mail.example.com/', [root]), false)
    assert.equal(isLocalPage('http://localhost.example.com/', [root]), false)
    assert.equal(isLocalPage('data:text/html,hi', [root]), false)
    assert.equal(isLocalPage('about:blank', [root]), false)
    assert.equal(isLocalPage(pathToFileURL(path.join(os.tmpdir(), 'elsewhere.html')).toString(), [root]), false)
  })
})
