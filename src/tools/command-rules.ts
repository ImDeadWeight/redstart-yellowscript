// =============================================================================
// The person's command rules (`allowedCommands`): what one allows, and which
// to offer under "Always allow".
// =============================================================================
// A rule is a string in the workspace setting `redstartYellowscript.allowedCommands`:
//
//   "npm install"            a prefix: the part, or the part followed by more
//                            words (approval.ts isCommandAllowed).
//   "curl @local"            curl whose every URL is this machine (localhost,
//                            127.0.0.1, [::1]), any method.
//   "curl @host:api.x.com"   curl that only reads (GET/HEAD, no body) from
//                            exactly that host.
//
// Why curl gets rules of its own (yellowscript-tools plan, D5/D6): a prefix
// for "curl" would allow uploading any file it can read (`-d @~/.ssh/id_rsa`)
// to anywhere, and the exact line, which is what a prefix degrades to once a
// flag follows "curl", never matched the next curl the model wrote. In the
// 2026-12-08 Phoenix chats all 45 curl lines asked; 40 only ever talked to
// the dev server on localhost.
//
// So a curl rule reads curl's arguments. Only flags on the list below are
// understood; any other flag, a URL it can't parse, shell expansion, or a
// file read into the request means the rule does not apply, and the line asks
// as before. Files curl writes (-o, -c, -D, --output-dir, -O) must be inside
// the workspace and not a file Yellowscript protects; a cookie file it reads
// (-b) must be one the read tools could read.
// =============================================================================

import { allowPrefixFor, isCommandAllowed, SHELL_COMPOSITION } from './approval.ts'
import { classifyCommand, pathChecks, withoutStderrRedirects, type CommandContext } from './safe-commands.ts'
import { refusedOutside, suggestReadRoot } from './read-scope.ts'
import type { PendingCommand } from './types.ts'

/** What a rule needs to know about the place a part runs in. */
export interface RuleContext {
  platform: NodeJS.Platform
  /** Curl may write this path (relative to the part's folder). */
  writable(word: string): boolean
  /** Curl may read this path. */
  readable(word: string): boolean
}

export const LOCAL_RULE = 'curl @local'
const HOST_RULE = /^curl @host:([a-z0-9.-]+)$/i

/** Hosts that are this machine. URL.hostname spells IPv6 with brackets. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

// --- curl's arguments ----------------------------------------------------------

/** Short flags that take no value. */
const SHORT_BARE = new Set([...'sSiIvLfkGNO46#q'])
/** Short flags that take a value (the next word, or the rest of the word). */
const SHORT_VALUE = new Set([...'ocbdHXFmwAeuD'])
const LONG_BARE = new Set([
  '--silent', '--show-error', '--include', '--head', '--verbose', '--location', '--fail', '--fail-with-body',
  '--insecure', '--get', '--compressed', '--no-buffer', '--http1.1', '--http2', '--progress-bar', '--create-dirs',
  '--remote-name', '--globoff', '--no-progress-meter', '--ipv4', '--ipv6', '--raw', '--disable',
])
const LONG_VALUE = new Set([
  '--output', '--cookie-jar', '--cookie', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode',
  '--json', '--header', '--request', '--form', '--max-time', '--connect-timeout', '--retry', '--retry-delay',
  '--write-out', '--user-agent', '--referer', '--user', '--url', '--dump-header', '--output-dir',
])
/** Short spelling → long, for the checks below. */
const LONG_OF: Record<string, string> = {
  o: '--output', c: '--cookie-jar', b: '--cookie', d: '--data', H: '--header', X: '--request', F: '--form',
  m: '--max-time', w: '--write-out', A: '--user-agent', e: '--referer', u: '--user', D: '--dump-header',
  G: '--get', O: '--remote-name', I: '--head',
}
const BODY_FLAGS = new Set(['--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode', '--json', '--form'])
const NULL_OUTPUTS = new Set(['-', 'nul', '/dev/null'])

/** What a curl part does, or why no rule can judge it. */
export type CurlCall =
  | { ok: true; hosts: string[]; readOnly: boolean }
  | { ok: false; why: string }

const no = (why: string): CurlCall => ({ ok: false, why })

/** A word the shell would change before curl sees it. `%{http_code}` (curl's
 *  own -w syntax) and `%%` are left alone; `%VAR%`, `$`, backticks are not. */
function expands(word: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return /\^/.test(word) || /%[A-Za-z_][\w()]*%/.test(word.replace(/%%/g, '').replace(/%\{\w+\}/g, ''))
  return /[$`]/.test(word) || word.startsWith('~')
}

/** The host of a URL argument, or null when it is not a plain http(s) URL. */
function hostOf(raw: string): string | null {
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
  if (hasScheme && !/^https?:\/\//i.test(raw)) return null
  // curl expands {a,b} and [1-3] in URLs; only an IPv6 literal may bracket.
  if (/[{}]/.test(raw) || /\[/.test(raw.replace(/^(https?:\/\/)?(?:[^/@]*@)?\[[0-9a-f:.]+\]/i, ''))) return null
  try {
    const url = new URL(hasScheme ? raw : `http://${raw}`)
    return url.hostname.toLowerCase() || null
  } catch {
    return null
  }
}

/**
 * curl's words, as the shell hands them over: double quotes (and single quotes
 * off Windows) removed, and `\"` inside double quotes a literal quote, which
 * both cmd.exe's argument parsing and sh give curl. The model's JSON bodies
 * (`-d "{\"board\":\"The Zoo\"}"`) are written that way. Null when the quotes
 * do not balance.
 */
export function curlWords(part: string, platform: NodeJS.Platform): string[] | null {
  const words: string[] = []
  let current = ''
  let started = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < part.length; i++) {
    const ch = part[i]!
    if (quote === '"') {
      if (ch === '\\' && part[i + 1] === '"') {
        current += '"'
        i++
      } else if (ch === '"') quote = null
      else current += ch
    } else if (quote === "'") {
      if (ch === "'") quote = null
      else current += ch
    } else if (ch === '"' || (ch === "'" && platform !== 'win32')) {
      quote = ch
      started = true
    } else if (/\s/.test(ch)) {
      if (started) words.push(current)
      current = ''
      started = false
    } else {
      current += ch
      started = true
    }
  }
  if (quote) return null
  if (started) words.push(current)
  return words
}

/** The part with its quoted text taken out, for shell syntax checks: `&` in
 *  `-d "user=a&pass=b"` is data, not a chain. */
function unquoted(part: string, platform: NodeJS.Platform): string {
  let out = ''
  let quote: string | null = null
  for (let i = 0; i < part.length; i++) {
    const ch = part[i]!
    if (quote === '"' && ch === '\\' && part[i + 1] === '"') i++
    else if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || (ch === "'" && platform !== 'win32')) quote = ch
    else out += ch
  }
  return out
}

/**
 * A curl part's stdout redirect at its end (`curl … > .tmp-state.json`, the
 * model's habit), taken off: it writes what `-o` would, so it is judged like
 * `-o`. Null when the part has none; `'other'` for any other redirect.
 */
function takeStdoutRedirect(part: string, platform: NodeJS.Platform): { rest: string; target: string } | null | 'other' {
  const bare = unquoted(part, platform)
  if (!/[<>]/.test(bare)) return null
  const m = /^(.*?)\s+1?>>?\s*([^\s"'<>|&;]+)\s*$/.exec(part)
  if (!m || /[<>]/.test(unquoted(m[1]!, platform))) return 'other'
  return { rest: m[1]!, target: m[2]! }
}

/** Read one curl part. */
export function readCurl(part: string, ctx: RuleContext): CurlCall {
  const redirect = takeStdoutRedirect(part, ctx.platform)
  if (redirect === 'other') return no('the part redirects other than stdout into a file at its end')
  if (redirect) {
    if (!NULL_OUTPUTS.has(redirect.target.toLowerCase()) && !ctx.writable(redirect.target)) {
      return no(`the redirect would write "${redirect.target}", outside the workspace or a file Yellowscript protects`)
    }
    part = redirect.rest
  }
  if (SHELL_COMPOSITION.test(unquoted(part, ctx.platform))) return no('the part pipes, redirects or chains')
  const words = curlWords(part, ctx.platform)
  if (!words || words.length < 2) return no('nothing to fetch')
  if (words[0]!.toLowerCase().replace(/\.exe$/, '') !== 'curl') return no('not curl')
  const args = words.slice(1)
  for (const w of args) if (expands(w, ctx.platform)) return no(`"${w}" would be expanded by the shell`)

  const flags: { name: string; value: string | null }[] = []
  const urls: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const name = eq === -1 ? arg : arg.slice(0, eq)
      if (LONG_BARE.has(name) && eq === -1) flags.push({ name, value: null })
      else if (LONG_VALUE.has(name)) {
        const value = eq === -1 ? args[++i] : arg.slice(eq + 1)
        if (value === undefined) return no(`${name} has no value`)
        flags.push({ name, value })
      } else return no(`curl ${name} is not a flag the rule knows`)
    } else if (arg.startsWith('-') && arg.length > 1) {
      // A cluster: -sS, -fsSL, -so out.txt, -ofile.
      for (let k = 1; k < arg.length; k++) {
        const ch = arg[k]!
        if (SHORT_BARE.has(ch)) flags.push({ name: LONG_OF[ch] ?? `-${ch}`, value: null })
        else if (SHORT_VALUE.has(ch)) {
          const rest = arg.slice(k + 1)
          const value = rest !== '' ? rest : args[++i]
          if (value === undefined) return no(`-${ch} has no value`)
          flags.push({ name: LONG_OF[ch] ?? `-${ch}`, value })
          break
        } else return no(`curl -${ch} is not a flag the rule knows`)
      }
    } else urls.push(arg)
  }
  for (const f of flags) if (f.name === '--url' && f.value !== null) urls.push(f.value)
  if (urls.length === 0) return no('no URL')

  const hosts: string[] = []
  for (const u of urls) {
    const host = hostOf(u)
    if (!host) return no(`"${u}" is not a plain http(s) URL`)
    hosts.push(host)
  }

  let method: string | null = null
  let body = false
  for (const { name, value } of flags) {
    const v = value ?? ''
    if (name === '--request') method = v.toUpperCase()
    if (BODY_FLAGS.has(name)) body = true
    // Reading a file into the request.
    if ((name === '--data' || name === '--data-binary' || name === '--data-ascii' || name === '--json') && v.startsWith('@')) return no(`${name} @… sends a file`)
    if (name === '--data-urlencode' && /^[^=]*@/.test(v)) return no('--data-urlencode …@file sends a file')
    if (name === '--form' && /=[@<]/.test(v)) return no('--form …=@file sends a file')
    if ((name === '--header' || name === '--write-out') && v.startsWith('@')) return no(`${name} @… reads a file`)
    if (name === '--cookie' && !v.includes('=') && !ctx.readable(v)) return no(`the cookie file "${v}" is not one the read tools could read`)
    // Writing a file.
    if ((name === '--output' || name === '--cookie-jar' || name === '--dump-header' || name === '--output-dir') &&
        !NULL_OUTPUTS.has(v.toLowerCase()) && !ctx.writable(v)) {
      return no(`curl would write "${v}", outside the workspace or a file Yellowscript protects`)
    }
  }
  if (flags.some((f) => f.name === '--remote-name')) {
    for (const u of urls) {
      const name = decodeURIComponent(new URL(/^https?:\/\//i.test(u) ? u : `http://${u}`).pathname.split('/').pop() ?? '')
      if (!name || !ctx.writable(name)) return no(`-O would write "${name || '(no name)'}"`)
    }
  }
  const readOnly = !body && (method === null || method === 'GET' || method === 'HEAD')
  return { ok: true, hosts, readOnly }
}

// --- Rules ------------------------------------------------------------------------

/** True when `rule` allows this one part (no `&&`, pipes or redirects in it). */
export function ruleAllows(rule: string, part: string, ctx: RuleContext): boolean {
  const trimmed = rule.trim()
  if (trimmed.toLowerCase() === LOCAL_RULE) {
    const call = readCurl(part, ctx)
    return call.ok && call.hosts.every((h) => LOCAL_HOSTS.has(h))
  }
  const host = HOST_RULE.exec(trimmed)
  if (host) {
    const call = readCurl(part, ctx)
    return call.ok && call.readOnly && call.hosts.every((h) => h === host[1]!.toLowerCase())
  }
  // An unknown "curl @…" spelling allows nothing, rather than every line
  // that happens to start with it.
  if (/^curl @/i.test(trimmed)) return false
  return isCommandAllowed(part, [trimmed])
}

/** The rule "Always allow" offers for a part that asked, or null for none. */
export function ruleToOffer(part: string, ctx: RuleContext): string | null {
  const words = curlWords(part, ctx.platform)
  if (words?.[0]?.toLowerCase().replace(/\.exe$/, '') === 'curl') {
    const call = readCurl(part, ctx)
    if (call.ok) {
      if (call.hosts.every((h) => LOCAL_HOSTS.has(h))) return LOCAL_RULE
      const only = call.hosts[0]!
      if (call.readOnly && call.hosts.every((h) => h === only) && /^[a-z0-9.-]+$/.test(only)) return `curl @host:${only}`
    }
    // A curl no rule can read gets the exact line, as before.
  }
  return allowPrefixFor(part)
}

/** How a rule reads on the card's "Always allow" button. */
export function ruleLabel(rule: string): string {
  if (rule.toLowerCase() === LOCAL_RULE) return 'curl to this machine'
  const host = HOST_RULE.exec(rule)
  if (host) return `curl GETs from ${host[1]}`
  return `"${rule}"`
}

// --- The decision -------------------------------------------------------------------

/** What the command gate does with a line. */
export type CommandDecision =
  /** Built-in safe or a project check (safe-commands.ts tier A/B). */
  | { kind: 'safe'; rule: string; run?: string; env?: Record<string, string> }
  /** Every part that would ask is allowed by one of the person's rules. */
  | { kind: 'allowed'; rules: string[] }
  /** Ask. `offer`: the rules "Always allow" adds, one per part that asked;
   *  `readRoots`: the folders it allows reading (extraReadRoots), for parts
   *  that only read outside the workspace. Both empty when any part has
   *  nothing to offer, or the line is asked every time. */
  | { kind: 'ask'; reason: string; neverAlways?: string; offer: string[]; readRoots?: string[] }

/** The rule context for a command context. */
export function ruleContext(ctx: CommandContext): RuleContext {
  return { platform: ctx.platform, ...pathChecks(ctx) }
}

/**
 * The folder "Always allow" offers for a read outside the workspace: the one
 * the read tools would (read-scope.ts suggestReadRoot), or null for a path
 * that is never read from outside (home, credentials, system folders).
 */
export function readRootToOffer(outside: string): string | null {
  if (refusedOutside(outside)) return null
  const folder = suggestReadRoot(outside)
  return refusedOutside(folder) ? null : folder
}

/**
 * Safe, allowed, or ask, for one line. A compound line is judged part by part
 * (safe-commands.ts splitLine): it runs without asking when each part is safe
 * or allowed by a rule, each judged in the folder it runs in.
 */
export function decideCommand(line: string, ctx: CommandContext, allowed: readonly string[]): CommandDecision {
  const tier = classifyCommand(line, ctx)
  if (tier.tier !== 'C') {
    return { kind: 'safe', rule: tier.rule, ...(tier.run ? { run: tier.run } : {}), ...(tier.env ? { env: tier.env } : {}) }
  }
  if (tier.neverAlways) return { kind: 'ask', reason: tier.reason, neverAlways: tier.neverAlways, offer: [] }
  const parts = tier.asks ?? [{ part: withoutStderrRedirects(line), cwd: ctx.cwd, ...(tier.outside ? { outside: tier.outside } : {}) }]
  const used: string[] = []
  const offers: (string | null)[] = []
  const readRoots: string[] = []
  for (const { part, cwd, outside } of parts) {
    const here = ruleContext(cwd === ctx.cwd ? ctx : (ctx.at?.(cwd) ?? ctx))
    const rule = allowed.find((r) => ruleAllows(r, part, here))
    if (rule !== undefined) {
      if (!used.includes(rule)) used.push(rule)
      continue
    }
    // A read outside the workspace: offer its folder, which also lets the
    // read tools in, rather than a line that will never be written again.
    const folder = outside === undefined ? null : readRootToOffer(outside)
    if (folder !== null) {
      if (!readRoots.includes(folder)) readRoots.push(folder)
    } else offers.push(ruleToOffer(part, here))
  }
  if (offers.length === 0 && readRoots.length === 0) return { kind: 'allowed', rules: used }
  if (offers.includes(null)) return { kind: 'ask', reason: tier.reason, offer: [] }
  const offer = [...new Set(offers as string[])]
  return { kind: 'ask', reason: tier.reason, offer, ...(readRoots.length ? { readRoots } : {}) }
}

/**
 * The decision for a pending command: a ys_run_script script asks every time
 * (an allowed "python -" would run anything); otherwise `decide` judges it
 * with the command context, or, without one, only the person's prefixes are
 * matched against the whole line.
 */
export function decisionFor(
  pending: PendingCommand,
  allowed: readonly string[],
  decide?: (pending: PendingCommand, allowed: readonly string[]) => CommandDecision,
): CommandDecision {
  if (pending.script) return { kind: 'ask', reason: 'a script', neverAlways: 'it runs a script', offer: [] }
  if (decide) return decide(pending, allowed)
  const line = withoutStderrRedirects(pending.command)
  const rules = allowed.filter((r) => isCommandAllowed(line, [r]))
  if (rules.length) return { kind: 'allowed', rules }
  const prefix = allowPrefixFor(line)
  return { kind: 'ask', reason: 'not on a list', offer: prefix ? [prefix] : [] }
}

/** The "Always allow" button's label for these rules and folders, or null for none. */
export function alwaysLabel(offer: readonly string[], readRoots: readonly string[] = []): string | null {
  const items = [...readRoots.map((folder) => `reading ${folder}`), ...offer.map(ruleLabel)]
  return items.length ? `Always allow ${items.join(' and ')}` : null
}
