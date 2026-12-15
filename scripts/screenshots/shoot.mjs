// The README screenshots: the real webview bundle (dist/webview.js), drawn in
// headless Chromium with a stand-in host that answers `ready` with a scene
// from scenes.js. No VS Code and no Nest needed; the theme is Dark Modern's
// variables, set in harness.html.
//
//   npm run build
//   node scripts/screenshots/shoot.mjs [scene...]     → docs/screenshots/*.png
//   python scripts/screenshots/make_gif.py            → docs/screenshots/tour.gif
//
// Playwright is not a dependency of this repo: install it anywhere and point
// PLAYWRIGHT_PACKAGE_JSON at a package.json whose node_modules holds it, or
// run `npm i --no-save playwright` here first.

import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
const require = createRequire(process.env.PLAYWRIGHT_PACKAGE_JSON ?? path.join(root, 'package.json'))
const { chromium } = require('playwright')
const { SETTINGS } = await import(pathToFileURL(path.join(root, 'src/chat/settings.ts')).href)
const { PROTOCOL_VERSION } = await import(pathToFileURL(path.join(root, 'src/chat/protocol.ts')).href)

const outDir = path.join(root, 'docs/screenshots')
const harness = pathToFileURL(path.join(here, 'harness.html')).href

// The panel as an editor tab of about this size; shot at 2x.
const SIZE = { width: 620, height: 900 }
const SCENES = ['login', 'working', 'approval', 'question', 'done', 'settings']
const only = process.argv.slice(2)

const settingsView = SETTINGS.map((s) => ({ ...s, value: s.defaultValue, workspace: false }))

const browser = await chromium.launch({ args: ['--allow-file-access-from-files'] })
for (const name of only.length ? only : SCENES) {
  const page = await browser.newPage({ viewport: SIZE, deviceScaleFactor: 2 })
  page.on('console', (m) => { if (m.type() === 'error') console.log(`[${name}] console:`, m.text()) })
  page.on('pageerror', (e) => console.log(`[${name}] error:`, e.message))
  await page.addInitScript(([s, v]) => { window.SETTINGS_VIEW = s; window.PROTOCOL_VERSION = v }, [settingsView, PROTOCOL_VERSION])
  await page.goto(`${harness}?scene=${name}`)
  await page.waitForFunction(() => window.__rendered === true, null, { timeout: 10000 })
  await page.waitForTimeout(200)
  // The finished task: open its steps and show the end, where the summary is.
  if (name === 'done') {
    await page.click('button.group[aria-expanded="false"]')
    await page.waitForTimeout(200)
    await page.evaluate(() => {
      for (const el of document.querySelectorAll('*')) if (el.scrollHeight > el.clientHeight + 4 && getComputedStyle(el).overflowY !== 'visible') el.scrollTop = el.scrollHeight
    })
  }
  await page.waitForTimeout(300)
  const file = path.join(outDir, `${String(SCENES.indexOf(name) + 1).padStart(2, '0')}-${name}.png`)
  await page.screenshot({ path: file })
  console.log('wrote', path.relative(root, file))
  await page.close()
}
await browser.close()
