// =============================================================================
// Node scripts in a sandbox: run without asking when they cannot do harm.
// =============================================================================
// ys_run_script asked every time, and most scripts are harmless: fetch some
// JSON from a registry and print it, parse a file and count something. The
// person clicked Run all day ("I'm having to do it constantly", 2026-12-15).
//
// So a Node script first runs under Node's permission model (`--permission`,
// Node 22+): no writes, no child processes, no workers, no addons, no
// inspector, and an environment with no tokens in it. Node cannot turn the
// network off, so a script gets ONE of two profiles:
//
//   network  it may fetch, and can read no file at all. Nothing local can
//            leave: no file, no environment variable.
//   files    it may read the workspace and the folders the person allowed
//            (extraReadRoots), and the network is off: a preload removes
//            fetch/WebSocket/EventSource and refuses http, https, net, tls, dgram, dns
//            however they are reached (require, import, getBuiltinModule).
//
// The profile comes from the code (`pickProfile`). A guess that is wrong
// costs nothing: the script fails with ERR_ACCESS_DENIED, and the gate asks
// the person to run it with full access, as every script was before. So the
// person is asked only for a script that needs more than the sandbox gives.
//
// A script that names a secrets file (.env, id_rsa, .npmrc…) asks, as reading
// one with ys_read_file does. Python has no such sandbox: it still asks.
//
// Node's docs call the permission model a seat belt, not a sandbox for
// malicious code. That is the right strength here: it stops a model's
// mistake or a prompt-injected script from writing, spawning or leaking,
// and the person still sees every script ran on its card.
//
// No `vscode` import.
// =============================================================================

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { BackgroundProcesses } from './background-processes.ts'
import { formatCommandRun, runFailed } from './command-run.ts'
import type { PendingCommand } from './types.ts'

export type SandboxProfile = 'network' | 'files'

const NET_MODULES = ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises', 'inspector', 'inspector/promises']
const NET_NAMES = NET_MODULES.map((m) => m.replace('/', '\\/')).join('|')

/** Code that reaches the network: fetch, a socket, a network module. */
const USES_NETWORK = new RegExp(
  String.raw`\bfetch\s*\(|\bWebSocket\b|\bEventSource\b|\bXMLHttpRequest\b|\baxios\b|\bundici\b|` +
    String.raw`(?:require|import)\s*\(\s*['"\x60](?:node:)?(?:${NET_NAMES})['"\x60]|` +
    String.raw`\bfrom\s*['"](?:node:)?(?:${NET_NAMES})['"]|getBuiltinModule\s*\(`,
)

/** A secrets file named in the code: ask, as ys_read_file would. */
const NAMES_SECRET = /(^|[\\/'"\s`])\.env(\.[\w-]+)?\b|\bid_(rsa|ed25519|ecdsa)\b|\.npmrc\b|\.netrc\b|\.pem\b|\.p12\b|\.pfx\b|credentials\.json\b|\.aws[\\/]/i

/** Which sandbox fits this code, or null when it asks (a secret named). */
export function pickProfile(code: string): SandboxProfile | null {
  if (NAMES_SECRET.test(code)) return null
  return USES_NETWORK.test(code) ? 'network' : 'files'
}

/** The preload that turns the network off (profile "files"). */
export const NO_NETWORK_PRELOAD = `'use strict'
// Yellowscript's file-reading script sandbox: the network is off.
const NET = new Set(${JSON.stringify(NET_MODULES)})
const blocked = (s) => NET.has(String(s).replace(/^node:/, ''))
const denied = (s) => Object.assign(new Error('the network is off in this sandbox (' + s + ')'), { code: 'ERR_ACCESS_DENIED' })
require('module').registerHooks({
  resolve(specifier, context, next) {
    if (blocked(specifier)) throw denied(specifier)
    return next(specifier, context)
  },
})
const getBuiltin = process.getBuiltinModule
process.getBuiltinModule = function (id) {
  if (blocked(id)) throw denied(id)
  return getBuiltin.call(process, id)
}
// Replaced, not deleted: the script then fails with the refusal, and the
// person is asked, instead of failing with "fetch is not a function".
for (const name of ['fetch', 'WebSocket', 'EventSource']) {
  const off = function () { throw denied(name) }
  try { Object.defineProperty(globalThis, name, { value: off, writable: false, configurable: false }) } catch {}
}
`

/** Where the preload is written (once per content), and its path. */
export function ensurePreload(dir = os.tmpdir()): string {
  const file = path.join(dir, `yellowscript-no-network-${hash(NO_NETWORK_PRELOAD)}.cjs`)
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== NO_NETWORK_PRELOAD) fs.writeFileSync(file, NO_NETWORK_PRELOAD)
  return file
}

function hash(text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0
  return h.toString(36)
}

/** A path as one argument for the shell, or null when it cannot be quoted safely. */
function quoted(p: string): string | null {
  return /["%!^&|<>\r\n]/.test(p) ? null : `"${p}"`
}

/**
 * The command line for a sandboxed `node -`, or null when a path cannot be
 * put on it safely (then the script asks). `readRoots`: what profile
 * "files" may read.
 */
export function sandboxCommand(profile: SandboxProfile, readRoots: readonly string[], preload: string | null): string | null {
  const parts = ['node', '--permission']
  if (profile === 'files') {
    if (!preload) return null
    const pre = quoted(preload)
    if (!pre) return null
    for (const root of readRoots) {
      // "C:\x\" would end in \" , which Windows reads as an escaped quote.
      const q = quoted(root.replace(/[\\/]+$/, '') || root)
      if (!q) return null
      parts.push(`--allow-fs-read=${q}`)
    }
    parts.push(`--allow-fs-read=${pre}`, '--require', pre)
  }
  parts.push('-')
  return parts.join(' ')
}

/**
 * The environment a sandboxed script runs in: what Windows and the shell
 * need to start node, a proxy if one is set, and nothing else (no tokens,
 * no keys, no NODE_OPTIONS that could widen what it may do).
 */
export function sandboxEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keep = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL',
    'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy']
  const out: Record<string, string> = {}
  for (const name of keep) {
    const value = env[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

/** The sandbox refused something the script tried: its first such line. */
export function sandboxRefusal(stderr: string): string | null {
  if (!/ERR_ACCESS_DENIED|network is off in this sandbox/.test(stderr)) return null
  const lines = stderr.split(/\r?\n/)
  const line =
    lines.find((l) => /network is off in this sandbox/.test(l)) ??
    lines.find((l) => /Access to this API has been restricted|ERR_ACCESS_DENIED/.test(l)) ??
    'ERR_ACCESS_DENIED'
  const resource = /resource:\s*'([^']+)'/.exec(stderr)?.[1]
  const permission = /permission:\s*'([^']+)'/.exec(stderr)?.[1]
  return [line.trim(), permission ? `(${permission}${resource ? ` ${resource}` : ''})` : ''].filter(Boolean).join(' ').slice(0, 300)
}

/** How the card and the model name a profile. */
export function describeProfile(profile: SandboxProfile): string {
  return profile === 'network' ? 'sandboxed: network, no files' : 'sandboxed: reads the workspace, no network'
}

/** What the sandbox did: ran it (the outcome for the model), refused
 *  something it tried (ask the person, saying what), or not tried (null). */
export type SandboxRun =
  | { outcome: { text: string; isError: boolean; exitCode: number | null; autoRule: string } }
  | { refused: string }
  | null

/**
 * Run a ys_run_script Node script in the sandbox. Not tried (null) for
 * Python, a script that names a secrets file, or a path that cannot be put
 * on the command line safely: those ask, as every script did before.
 */
export async function runScriptSandboxed(options: {
  pending: PendingCommand
  processes: Pick<BackgroundProcesses, 'run'>
  /** What profile "files" may read: the workspace and extraReadRoots. */
  readRoots: readonly string[]
  log?: { line(text: string): void; chunk(text: string): void }
  chat?: string
  signal?: AbortSignal
  preloadDir?: string
}): Promise<SandboxRun> {
  const { pending, log } = options
  if (pending.script !== 'node' || pending.stdin === undefined) return null
  const profile = pickProfile(pending.stdin)
  if (!profile) return null
  let preload: string | null = null
  if (profile === 'files') {
    try {
      preload = ensurePreload(options.preloadDir)
    } catch {
      return null
    }
  }
  const command = sandboxCommand(profile, options.readRoots, preload)
  if (!command) return null
  const how = describeProfile(profile)
  log?.line(`\n$ node -    (${pending.label}, ${how})`)
  const run = await options.processes.run({
    command,
    cwd: pending.cwd,
    stdin: pending.stdin,
    cleanEnv: sandboxEnv(),
    ...(pending.timeoutMs ? { timeoutMs: pending.timeoutMs } : {}),
    ...(options.chat ? { chat: options.chat } : {}),
    nonInteractive: true,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(log ? { onOutput: (chunk: string) => log.chunk(chunk) } : {}),
  })
  const refused = sandboxRefusal(run.stderr)
  if (refused) {
    log?.line(`[the sandbox refused: ${refused}; asking to run it with full access]`)
    return { refused: `${how}: ${refused}` }
  }
  const text = formatCommandRun(run, 'node -')
  log?.line(`[${text.split('\n')[0]}]`)
  return {
    outcome: {
      text: `[Ran without asking, ${how}. It could not write files or start programs.]\n${text}`,
      isError: runFailed(run, 'node -'),
      exitCode: run.exitCode,
      autoRule: how,
    },
  }
}
