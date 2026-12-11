// The write gate against a real shadow git and a real disk: the order
// (checkpoint before write), each choice on the card, and undoing a task,
// byte for byte, including after a reload (from stored effects alone).

import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { ApprovalRequest } from '../chat/approvals.ts'
import type { ApprovalStore } from './approval.ts'
import type { WriteBackend } from './apply.ts'
import type { Checkpoint, StagedFile } from './checkpoint.ts'
import type { FileChangePreview, PendingWrite, ToolEffect } from './types.ts'
import {
  checkpointForWorkspace,
  makeApprovalGate,
  realWriteBackend,
  revertCheckpoints,
  revertRun,
  shadowKey,
  type GateSurface,
  type ReviewDeps,
  type TaskCheckpoint,
} from './write-gate.ts'

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ys-write-gate-')))
after(() => fs.rmSync(base, { recursive: true, force: true }))

let n = 0
function workspace(): string {
  const ws = path.join(base, String(++n))
  fs.mkdirSync(ws, { recursive: true })
  return ws
}

const read = (file: string): string | null => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null)

function put(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

/** The change a tool would plan: `after` for `rel`, null to delete it. */
function change(ws: string, rel: string, after: string | null): FileChangePreview {
  const absolutePath = path.join(ws, ...rel.split('/'))
  const before = read(absolutePath)
  return {
    path: rel,
    absolutePath,
    isNew: before === null,
    isDeleted: after === null,
    before: before ?? '',
    after: after ?? '',
    diff: '',
  }
}

const write = (label: string, ...changes: FileChangePreview[]): PendingWrite => ({ label, changes })

function memoryStore(): ApprovalStore & { tools: string[] } {
  const s = {
    tools: [] as string[],
    getAllowedTools: () => s.tools,
    setAllowedTools: (t: readonly string[]) => {
      s.tools = [...t]
    },
  }
  return s
}

interface Harness {
  ws: string
  gate: (pending: PendingWrite) => ReturnType<ReturnType<typeof makeApprovalGate>>
  asked: ApprovalRequest[]
  /** What the card answers next, in order; asking with none left fails the test. */
  answers: string[]
  recorded: TaskCheckpoint[]
  surface: { checkpointFailed: unknown[]; writeFailed: string[]; diffs: string[] }
  store: ReturnType<typeof memoryStore>
  task: { trusted: boolean }
}

function harness(over: Partial<ReviewDeps> & { ws?: string } = {}): Harness {
  const ws = over.ws ?? workspace()
  const h: Harness = {
    ws,
    gate: null!,
    asked: [],
    answers: [],
    recorded: [],
    surface: { checkpointFailed: [], writeFailed: [], diffs: [] },
    store: memoryStore(),
    task: { trusted: false },
  }
  const surface: GateSurface = {
    checkpointFailed: (err) => void h.surface.checkpointFailed.push(err),
    writeFailed: (file, reason) => void h.surface.writeFailed.push(`${file}: ${reason}`),
    showDiff: (c) => void h.surface.diffs.push(c.path),
  }
  h.gate = makeApprovalGate({
    checkpoints: checkpointForWorkspace(ws),
    store: h.store,
    surface,
    root: ws,
    task: { trusted: () => h.task.trusted, trust: () => void (h.task.trusted = true) },
    recordCheckpoint: (checkpoint: Checkpoint, files: readonly StagedFile[]) => void h.recorded.push({ root: ws, checkpoint, files }),
    ask: async (request) => {
      h.asked.push(request)
      const answer = h.answers.shift()
      assert.ok(answer, `asked unexpectedly: ${request.title} ${request.subject}`)
      return answer
    },
    ...over,
  })
  return h
}

/** The effect the session stores for an applied write (run-log.ts reads it back). */
function effectOf(pending: PendingWrite, outcome: { applied: boolean; checkpoint?: { revision: string; root: string } }): ToolEffect {
  return {
    kind: 'write',
    applied: outcome.applied,
    files: pending.changes.map((c) => ({ path: c.path, absolutePath: c.absolutePath, isNew: c.isNew, isDeleted: c.isDeleted })),
    ...(outcome.checkpoint ? { checkpoint: outcome.checkpoint } : {}),
  }
}

describe('the order: checkpoint, then write', () => {
  test('the checkpoint holds the bytes from before the write, and is taken before it', async () => {
    const ws = workspace()
    put(path.join(ws, 'a.ts'), 'before\n')
    const events: string[] = []
    const spy: WriteBackend = {
      mkdirp: (abs) => realWriteBackend.mkdirp(abs),
      write: async (abs, content) => {
        events.push('write')
        await realWriteBackend.write(abs, content)
      },
      remove: (abs) => realWriteBackend.remove(abs),
    }
    const h = harness({ ws, backend: spy })
    const record = h.recorded.push.bind(h.recorded)
    h.recorded.push = (...items) => (events.push('checkpoint'), record(...items))
    h.answers.push('apply')

    const outcome = await h.gate(write('edit a.ts', change(ws, 'a.ts', 'after\n')))

    assert.deepEqual(events, ['checkpoint', 'write'])
    assert.equal(read(path.join(ws, 'a.ts')), 'after\n')
    assert.ok(outcome.applied && outcome.checkpoint)
    assert.equal(outcome.checkpoint.root, ws)
    const saved = await checkpointForWorkspace(ws).show(outcome.checkpoint.revision, shadowKey(path.join(ws, 'a.ts')))
    assert.equal(saved, 'before\n')
  })

  test('the shadow repository is inside .yellowscript, and the workspace\'s own git is untouched', async () => {
    const ws = workspace()
    put(path.join(ws, 'a.ts'), 'x')
    const h = harness({ ws })
    h.answers.push('apply')
    await h.gate(write('edit', change(ws, 'a.ts', 'y')))
    assert.ok(fs.existsSync(path.join(ws, '.yellowscript/shadow/.git')))
    assert.ok(!fs.existsSync(path.join(ws, '.git')))
  })
})

describe('each choice on the card', () => {
  test('Reject writes nothing and takes no checkpoint', async () => {
    const ws = workspace()
    put(path.join(ws, 'a.ts'), 'keep me')
    const h = harness({ ws })
    h.answers.push('reject')
    const outcome = await h.gate(write('edit', change(ws, 'a.ts', 'changed'), change(ws, 'new.ts', 'new')))
    assert.deepEqual(outcome, { applied: false })
    assert.equal(read(path.join(ws, 'a.ts')), 'keep me')
    assert.equal(read(path.join(ws, 'new.ts')), null)
    assert.equal(h.recorded.length, 0)
    assert.deepEqual(h.store.tools, [])
  })

  test('the card shows each file, what happens to it, and the choices', async () => {
    const ws = workspace()
    put(path.join(ws, 'a.ts'), 'a')
    const h = harness({ ws })
    h.answers.push('apply')
    await h.gate(write('two files', change(ws, 'a.ts', 'b'), change(ws, 'src/new.ts', 'n')))
    const card = h.asked[0]!
    assert.equal(card.kind, 'write')
    assert.equal(card.title, 'Change 2 files')
    assert.deepEqual(card.files?.map((f) => `${f.change} ${f.path}`), ['edit a.ts', 'create src/new.ts'])
    assert.deepEqual(card.options.map((o) => o.id), ['apply', 'task', 'always', 'reject'])
    card.openFile?.(1)
    assert.deepEqual(h.surface.diffs, ['src/new.ts'])
  })

  test('Always allow edits remembers it: the next edit applies without asking, and is still checkpointed', async () => {
    const ws = workspace()
    put(path.join(ws, 'a.ts'), 'one')
    const h = harness({ ws })
    h.answers.push('always')
    await h.gate(write('first', change(ws, 'a.ts', 'two')))
    assert.deepEqual(h.store.tools, ['ys_edit_file'])

    const outcome = await h.gate(write('second', change(ws, 'a.ts', 'three')))
    assert.equal(h.asked.length, 1, 'not asked again')
    assert.equal(read(path.join(ws, 'a.ts')), 'three')
    assert.ok(outcome.checkpoint, 'still a restore point')
    assert.equal(h.recorded.length, 2)
  })

  test('Apply all in this task lasts until the task ends', async () => {
    const ws = workspace()
    const h = harness({ ws })
    h.answers.push('task')
    await h.gate(write('1', change(ws, 'a.ts', '1')))
    await h.gate(write('2', change(ws, 'b.ts', '2')))
    assert.equal(h.asked.length, 1)
    assert.equal(read(path.join(ws, 'b.ts')), '2')

    h.task.trusted = false // The turn ended.
    h.answers.push('apply')
    await h.gate(write('3', change(ws, 'c.ts', '3')))
    assert.equal(h.asked.length, 2)
  })

  test('a deletion always asks, even when edits are always allowed or the task is trusted, and never offers "always"', async () => {
    const ws = workspace()
    put(path.join(ws, 'a.ts'), 'doomed')
    const h = harness({ ws })
    h.store.tools = ['ys_edit_file', 'ys_write_file']
    h.task.trusted = true
    h.answers.push('apply')
    await h.gate(write('delete a.ts', change(ws, 'a.ts', null)))
    assert.equal(h.asked.length, 1)
    assert.ok(!h.asked[0]!.options.some((o) => o.id === 'always'))
    assert.equal(read(path.join(ws, 'a.ts')), null)
  })

  test('a protected path (it runs code) always asks, says why, and offers only Apply and Reject', async () => {
    const ws = workspace()
    put(path.join(ws, 'package.json'), '{"scripts":{}}')
    const h = harness({ ws })
    h.store.tools = ['ys_edit_file']
    h.task.trusted = true
    h.answers.push('apply')
    await h.gate({ ...write('package.json', change(ws, 'package.json', '{"scripts":{"test":"x"}}')), alwaysAsk: 'it changes the scripts npm runs' })
    const card = h.asked[0]!
    assert.equal(card.detail, 'Always asked: it changes the scripts npm runs.')
    assert.deepEqual(card.options.map((o) => o.id), ['apply', 'reject'])
  })

  test('a file\'s warning (an overwrite losing half of it) is on the card, after the always-asked reason', async () => {
    const ws = workspace()
    put(path.join(ws, 'package.json'), '{"scripts":{}}')
    put(path.join(ws, 'b.ts'), 'x\n'.repeat(10))
    const h = harness({ ws })
    h.answers.push('apply')
    await h.gate({
      ...write('two files', change(ws, 'package.json', '{"scripts":{"t":"x"}}'), { ...change(ws, 'b.ts', 'x\n'), warning: 'Replaces 10 lines with 1.' }),
      alwaysAsk: 'it changes the scripts npm runs',
    })
    assert.equal(h.asked[0]!.detail, 'Always asked: it changes the scripts npm runs.\nb.ts: Replaces 10 lines with 1.')
  })
})

describe('when something fails', () => {
  test('a failed checkpoint still writes, warns the person, and gives the model no git text', async () => {
    const ws = workspace()
    put(path.join(ws, 'a.ts'), 'x')
    const broken = checkpointForWorkspace(ws)
    broken.checkpoint = async () => {
      throw new Error('fatal: unable to auto-detect email address (secret-ish internals)')
    }
    const h = harness({ ws, checkpoints: broken })
    h.answers.push('apply')
    const outcome = await h.gate(write('edit', change(ws, 'a.ts', 'y')))
    assert.deepEqual(outcome, { applied: true }, 'applied, with no checkpoint to revert to')
    assert.equal(read(path.join(ws, 'a.ts')), 'y')
    assert.equal(h.surface.checkpointFailed.length, 1)
    assert.ok(!JSON.stringify(outcome).includes('fatal'))
  })

  test('a file that cannot be written is reported to the person', async () => {
    const ws = workspace()
    const failing: WriteBackend = { ...realWriteBackend, write: async () => { throw new Error('EBUSY: locked') } }
    const h = harness({ ws, backend: failing })
    h.answers.push('apply')
    await h.gate(write('edit', change(ws, 'locked.ts', 'x')))
    assert.equal(h.surface.writeFailed.length, 1)
    assert.match(h.surface.writeFailed[0]!, /locked\.ts: .*EBUSY/)
  })

  test('git with no identity configured still commits the checkpoint', async () => {
    const ws = workspace()
    put(path.join(ws, 'a.ts'), 'x')
    const saved = { ...process.env }
    // No global or system config, so no user.name or user.email.
    process.env.GIT_CONFIG_GLOBAL = path.join(base, 'no-such-gitconfig')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    try {
      const h = harness({ ws })
      h.answers.push('apply')
      const outcome = await h.gate(write('edit', change(ws, 'a.ts', 'y')))
      assert.ok(outcome.checkpoint)
      assert.equal(h.surface.checkpointFailed.length, 0)
    } finally {
      process.env = saved
    }
  })
})

describe('undoing a task', () => {
  // The worst git config for exact bytes, whatever this machine has: Git for
  // Windows' default, core.autocrlf=true (it once turned CRLF into LF here).
  const saved = { global: process.env.GIT_CONFIG_GLOBAL }
  before(() => {
    const config = path.join(base, 'autocrlf-gitconfig')
    fs.writeFileSync(config, '[core]\n\tautocrlf = true\n')
    process.env.GIT_CONFIG_GLOBAL = config
  })
  after(() => {
    if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = saved.global
  })

  /** A task of several writes: an edit, the same file again, a new file, a
   *  deletion, and bytes that are easy to mangle. */
  async function runTask(h: Harness): Promise<{ before: Record<string, string | null>; run: ToolEffect[] }> {
    const { ws } = h
    put(path.join(ws, 'src/a.ts'), 'export const a = 1\n')
    put(path.join(ws, 'src/crlf.ts'), 'line one\r\nline two\r\n')
    put(path.join(ws, 'docs/unicode.md'), 'café — ünïcödé 😀\nno newline at end')
    put(path.join(ws, 'old.ts'), 'remove me\n')
    put(path.join(ws, 'src/b/index.ts'), 'b\n')
    put(path.join(ws, 'src/c/index.ts'), 'c\n')
    const files = ['src/a.ts', 'src/crlf.ts', 'docs/unicode.md', 'old.ts', 'src/b/index.ts', 'src/c/index.ts', 'src/new.ts']
    const before = Object.fromEntries(files.map((f) => [f, read(path.join(ws, f))]))

    const run: ToolEffect[] = []
    const step = async (pending: PendingWrite) => {
      h.answers.push('apply')
      run.push(effectOf(pending, await h.gate(pending)))
    }
    await step(write('edit a', change(ws, 'src/a.ts', 'export const a = 2\n')))
    await step(write('edit a again', change(ws, 'src/a.ts', 'export const a = 3\n')))
    await step(write('create new', change(ws, 'src/new.ts', 'new\n')))
    await step(write('edit new', change(ws, 'src/new.ts', 'newer\n')))
    await step(write('crlf to lf', change(ws, 'src/crlf.ts', 'line one\nline two\n')))
    await step(write('unicode', change(ws, 'docs/unicode.md', 'plain')))
    await step(write('delete old', change(ws, 'old.ts', null)))
    // Two files with one name in one write: their shadow keys must differ.
    await step(write('both index', change(ws, 'src/b/index.ts', 'B\n'), change(ws, 'src/c/index.ts', 'C\n')))

    assert.equal(read(path.join(ws, 'src/a.ts')), 'export const a = 3\n')
    assert.equal(read(path.join(ws, 'old.ts')), null)
    return { before, run }
  }

  function assertRestored(ws: string, before: Record<string, string | null>): void {
    for (const [file, bytes] of Object.entries(before)) {
      assert.equal(read(path.join(ws, file)), bytes, `${file} is back to exactly how it was`)
    }
  }

  test('Revert Last Task: every file back byte for byte, created files removed, deleted ones back', async () => {
    const h = harness()
    const { before } = await runTask(h)
    await revertCheckpoints(h.recorded)
    assertRestored(h.ws, before)
  })

  test('the summary\'s Revert, from stored effects alone (after a reload)', async () => {
    const h = harness()
    const { before, run } = await runTask(h)
    // Nothing from the session survives but the stored run.
    const stored = JSON.parse(JSON.stringify(run)) as ToolEffect[]
    await revertRun(stored)
    assertRestored(h.ws, before)
  })

  test('a rejected write in the run is skipped by the revert', async () => {
    const h = harness()
    const { ws } = h
    put(path.join(ws, 'a.ts'), 'original')
    const run: ToolEffect[] = []
    h.answers.push('apply')
    const first = write('edit', change(ws, 'a.ts', 'applied'))
    run.push(effectOf(first, await h.gate(first)))
    h.answers.push('reject')
    const second = write('rejected', change(ws, 'b.ts', 'never'))
    run.push(effectOf(second, await h.gate(second)))
    await revertRun(run)
    assert.equal(read(path.join(ws, 'a.ts')), 'original')
    assert.equal(read(path.join(ws, 'b.ts')), null)
  })

  test('a revert leaves files the task did not touch alone', async () => {
    const h = harness()
    const { ws } = h
    put(path.join(ws, 'a.ts'), 'a0')
    put(path.join(ws, 'mine.ts'), 'person\'s own work')
    h.answers.push('apply')
    await h.gate(write('edit', change(ws, 'a.ts', 'a1')))
    put(path.join(ws, 'mine.ts'), 'person\'s newer work')
    await revertCheckpoints(h.recorded)
    assert.equal(read(path.join(ws, 'a.ts')), 'a0')
    assert.equal(read(path.join(ws, 'mine.ts')), 'person\'s newer work')
  })
})

describe('shadowKey', () => {
  test('two files with one name get different keys', () => {
    assert.notEqual(shadowKey(path.join(base, 'src/b/index.ts')), shadowKey(path.join(base, 'src/c/index.ts')))
  })

  test('the drive letter\'s case does not matter, and the key has no separators', () => {
    assert.equal(shadowKey('E:\\work\\a.ts'), shadowKey('e:\\work\\a.ts'))
    assert.equal(shadowKey('E:\\work\\a.ts'), 'e__work__a.ts')
    assert.equal(shadowKey('/home/me/a.ts'), '__home__me__a.ts')
  })
})
