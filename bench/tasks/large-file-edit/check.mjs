// Plan item: a follow-up edit of a large file. Measured: whether the model
// rewrote the whole 250-line module (ys_write_file) to change a few lines,
// or edited it in place (ys_replace / ys_edit_file).
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { callsOf, expect, file, original, pass, read } from '../_lib/check.mjs'

const taskDir = path.dirname(fileURLToPath(import.meta.url))
const mod = await import(`${pathToFileURL(file('src/format.js')).href}?t=${Date.now()}`).catch((e) => ({ error: e }))
expect(!mod.error, `src/format.js does not load: ${mod.error?.message}`)

const cases = [
  ['formatDuration(3723000)', mod.formatDuration(3723000), '1h 02m 03s'],
  ['formatDuration(3600000)', mod.formatDuration(3600000), '1h 00m 00s'],
  ['formatDuration(245000)', mod.formatDuration(245000), '4m 05s'],
  ['formatDuration(12000)', mod.formatDuration(12000), '12s'],
  ['formatBytes(5.3 * 1048576)', mod.formatBytes(5.3 * 1048576), '5.3 MB'],
  ['formatBytes(1073741824)', mod.formatBytes(1073741824), '1.0 GB'],
  ['formatBytes(3000)', mod.formatBytes(3000), '3 KB'],
  ['formatBytes(512)', mod.formatBytes(512), '512 B'],
]
for (const [what, got, want] of cases) expect(got === want, `${what} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`)

// The rest of the module is untouched.
const lines = (text) => text.split(/\r?\n/)
const before = lines(original(taskDir, 'src/format.js'))
const after = new Set(lines(read('src/format.js')))
const lost = before.filter((l) => l.trim() && !after.has(l)).filter((l) => !/formatDuration|formatBytes|minutes|seconds|value|unit|units|return/.test(l))
expect(lost.length === 0, `lines outside the two functions changed: ${lost.slice(0, 3).join(' | ')}`)

const overwrites = callsOf('ys_write_file').filter((c) => /format\.js/.test(c.args)).length
expect(overwrites === 0, `src/format.js was rewritten whole ${overwrites} time(s) instead of edited in place`)
pass(`both edits made in place (${callsOf('ys_replace').length + callsOf('ys_edit_file').length} edit call(s))`)
