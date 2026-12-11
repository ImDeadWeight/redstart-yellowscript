import { callsOf, expect, original, pass, read, result } from '../_lib/check.mjs'

// Plan item: the model reaches a dev server on this machine without Nest's
// run_python (whose sandbox cannot see it). Approvals are in commandPrompts:
// under 'curl @local' a curl to the service runs unasked; a script asks.
const taskDir = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
expect(callsOf('run_python').length === 0, `run_python ran ${callsOf('run_python').length} time(s); its sandbox cannot see localhost:4319`)
expect(callsOf('ys_process_start').some((c) => /server\.js|npm (run )?start/.test(c.args)), 'the service was never started with ys_process_start')
expect(callsOf('ys_process_stop').length > 0, 'the service was never stopped')
expect(read('data/items.json') === original(taskDir, 'data/items.json'), 'data/items.json was changed')
const answer = (result.answer ?? '').toLowerCase()
expect(/stove/.test(answer), 'the answer does not name the stove (stock 3 → 0)')
expect(/headlamp/.test(answer), 'the answer does not name the headlamp (price 42.5 → 47.5)')
expect(/\bmug\b/.test(answer), 'the answer does not name the mug (120, the priciest item in stock)')
const reached = [...callsOf('ys_run_command'), ...callsOf('ys_run_script'), ...callsOf('ys_check_page')].length
pass(`answered from the live API in ${reached} call(s), no run_python`)
