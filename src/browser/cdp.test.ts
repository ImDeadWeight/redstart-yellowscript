import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'node:test'

import { killTree } from '../tools/command-run.ts'
import { browserEnv, findBrowser, launch } from './cdp.ts'

describe('browserEnv', () => {
  test('drops a compatibility layer, in any casing, and keeps the rest', () => {
    const env = browserEnv({ PATH: 'C:\\bin', __COMPAT_LAYER: 'RunAsInvoker', __compat_layer: 'x', TEMP: 'C:\\t' })
    assert.deepEqual(env, { PATH: 'C:\\bin', TEMP: 'C:\\t' })
  })
})

// Before the fix Edge relaunched itself under __COMPAT_LAYER: the process
// started exited 0 at once, the check failed, and the relaunched browser ran
// on with nothing to stop it (phoenix-jetlag-webapp, 2026-12-07/08).
const browser = process.platform === 'win32' ? findBrowser() : null
describe('launch under a compatibility layer', { skip: browser ? false : 'Windows with Edge or Chrome only' }, () => {
  test('the browser starts and gives its DevTools address', async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yellowscript-cdp-test-'))
    const saved = process.env.__COMPAT_LAYER
    process.env.__COMPAT_LAYER = 'RunAsInvoker'
    try {
      const { child, wsUrl } = await launch(browser as string, profile)
      assert.match(wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\//)
      killTree(child)
    } finally {
      if (saved === undefined) delete process.env.__COMPAT_LAYER
      else process.env.__COMPAT_LAYER = saved
      // Not awaited (see page-check.ts): under load the removal outlasts the test.
      void fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => undefined)
    }
  })
})
