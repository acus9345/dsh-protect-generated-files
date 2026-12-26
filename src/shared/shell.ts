/**
 * Minimal shell parser used to inspect model-written commands.
 *
 * It is deliberately approximate: it understands quoting, escapes, comments,
 * control operators, redirections, heredocs, here-strings and `$(...)`, which
 * is enough to tell a command from text that only mentions one. It never
 * executes or expands anything.
 */

import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

/** `posix` for bash/sh, `powershell` for pwsh. */
export type ShellDialect = 'posix' | 'powershell'

/** A word (quotes removed, `raw` as written) or a control/redirection operator. */
export type Token =
  | { kind: 'word'; value: string; raw: string }
  | { kind: 'op'; value: string; fd?: string }

/** One simple command inside a command line. */
export interface SimpleCommand {
  /** Program and arguments, quotes removed, without assignments, keywords and wrappers such as `sudo`. */
  argv: string[]
  /** The command as written, without its redirections. */
  text: string
  /** `cd` targets that apply to it, in order; see {@link commandDir}. */
  cd: string[]
  /** Redirections with the stream they name, e.g. `2` in `2>err.log`. */
  redirects: Array<{ op: string; target: string; fd?: string }>
}

const OPERATORS = ['&&', '||', '|&', ';;', '<<<', '<<-', '<<', '>>', '>|', '&>', '>&', '<&', '|', ';', '&', '<', '>', '\n', '(', ')']

/** Operators whose next word is a file or descriptor, not an argument. */
const REDIRECTIONS: ReadonlySet<string> = new Set(['<', '>', '>>', '>|', '&>', '>&', '<&', '<<<', '<<', '<<-'])

/**
 * Tokenize a command line.
 * @param input - raw shell text.
 * @param dialect - escape and here-string rules to use.
 * @returns words and operators in order.
 */
export function tokenize(input: string, dialect: ShellDialect = 'posix'): Token[] {
  const powershell = dialect === 'powershell'
  const escape = powershell ? '`' : '\\'
  const tokens: Token[] = []
  let i = 0
  let word = ''
  let raw = ''
  let inWord = false
  const take = (value: string, source: string): void => {
    word += value
    raw += source
    inWord = true
    i += source.length
  }
  const flush = (): void => {
    if (inWord) tokens.push({ kind: 'word', value: word, raw })
    word = ''
    raw = ''
    inWord = false
  }
  while (i < input.length) {
    const ch = input[i]!
    const next = input[i + 1]
    if (ch === escape && next !== undefined) {
      const newline = /^\r?\n/.exec(input.slice(i + 1, i + 3))
      if (newline !== null) i += 1 + newline[0].length
      // Bash never needs a backslash before a letter, so there it is a Windows path separator.
      else if (!powershell && /[\w.]/.test(next)) take(ch, ch)
      else take(next, ch + next)
      continue
    }
    if (powershell && ch === '@' && !inWord) {
      const here = /^@(['"])[ \t]*\r?\n[\s\S]*?\n\1@/.exec(input.slice(i))
      if (here !== null) {
        take(here[0].slice(2, -2), here[0])
        continue
      }
    }
    if (ch === "'") {
      const end = input.indexOf("'", i + 1)
      const stop = end === -1 ? input.length : end
      take(input.slice(i + 1, stop), input.slice(i, stop + 1))
      continue
    }
    if (ch === '"') {
      let j = i + 1
      let value = ''
      while (j < input.length && input[j] !== '"') {
        if (input[j] === escape && j + 1 < input.length && (powershell || '"\\$`'.includes(input[j + 1]!))) j += 1
        value += input[j]
        j += 1
      }
      take(value, input.slice(i, j + 1))
      continue
    }
    if (ch === '$' && next === '(') {
      let depth = 0
      let j = i + 1
      do {
        if (input[j] === '(') depth += 1
        else if (input[j] === ')') depth -= 1
        j += 1
      } while (j < input.length && depth > 0)
      take(input.slice(i, j), input.slice(i, j))
      continue
    }
    if (ch === '#' && !inWord) {
      const end = input.indexOf('\n', i)
      i = end === -1 ? input.length : end
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flush()
      i += 1
      continue
    }
    const op = OPERATORS.find(o => input.startsWith(o, i))
    if (op !== undefined) {
      // `2>&1` and PowerShell's `*>`: the stream prefix belongs to the redirection, not to the word list.
      const fd = /^[<>]/.test(op) && (/^\d+$/.test(raw) || (powershell && raw === '*')) ? raw : undefined
      if (fd !== undefined) inWord = false
      flush()
      tokens.push({ kind: 'op', value: op, ...(fd === undefined ? {} : { fd }) })
      i += op.length
      if (!powershell && (op === '<<' || op === '<<-')) i = skipHeredoc(input, i, tokens)
      continue
    }
    take(ch, ch)
  }
  flush()
  return tokens
}

/** Consume a heredoc delimiter and body, keeping the rest of its first line. */
function skipHeredoc(input: string, start: number, tokens: Token[]): number {
  const match = /^[ \t]*(['"]?)\\?([\w.-]+)\1/.exec(input.slice(start))
  if (match === null) return start
  tokens.push({ kind: 'word', value: match[2]!, raw: match[0].trim() })
  const restStart = start + match[0].length
  const lineEnd = input.indexOf('\n', restStart)
  // No body (`$((1 << 2))`, or an unfinished command): carry on after the word.
  if (lineEnd === -1) return restStart
  tokens.push(...tokenize(input.slice(restStart, lineEnd)))
  const body = input.slice(lineEnd + 1)
  const end = new RegExp(`^\\t*${match[2]!.replace(/[.-]/g, '\\$&')}\\r?$`, 'm').exec(body)
  return end === null ? input.length : lineEnd + 1 + end.index + end[0].length
}

/**
 * Apply the `cd`s of a command line to a starting directory.
 * @param base - directory the command line starts in.
 * @param cd - `cd` targets in order, from {@link simpleCommands}.
 * @returns the directory, or undefined when it depends on a variable or a command's output.
 */
export function commandDir(base: string, cd: readonly string[]): string | undefined {
  let dir: string | undefined = base
  for (const raw of cd) {
    const target = raw.replaceAll('\\', '/').replace(/^~(?=\/|$)/, () => homedir())
    if (/[$`]|^~/.test(target)) dir = undefined
    else if (isAbsolute(target)) dir = resolve(target)
    else if (dir !== undefined) dir = resolve(dir, target)
  }
  return dir
}

/** Words that may precede a command without changing what it is. */
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time'])
/** Programs that run the command after them, with their options that take a value. */
const WRAPPERS: Record<string, readonly string[]> = { sudo: ['-u', '-g'], env: ['-u', '-C'], command: [], exec: ['-a'], nohup: [] }

function unwrap(argv: string[]): string[] {
  const words = [...argv]
  if (words.at(-1) === '}') words.pop()
  for (;;) {
    const first = words[0]
    if (first === undefined) return words
    if (KEYWORDS.has(first) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
      words.shift()
      continue
    }
    if (!Object.hasOwn(WRAPPERS, first)) return words
    words.shift()
    while (words[0]?.startsWith('-')) if (WRAPPERS[first]!.includes(words.shift()!)) words.shift()
  }
}

/**
 * Split a command line into argv lists. Quoted text, comments, heredoc bodies
 * and redirections are not commands; `cd` is tracked, and undone at the end of
 * a subshell and by `popd` and `cd -`.
 * @param command - raw shell text.
 * @param dialect - shell the command is written for.
 * @returns each simple command with the directory it runs in, relative to the start.
 */
export function simpleCommands(command: string, dialect: ShellDialect = 'posix'): SimpleCommand[] {
  const out: SimpleCommand[] = []
  let cd: string[] = []
  let previous: string[] = []
  const pushed: string[][] = []
  const subshells: string[][] = []
  let words: string[] = []
  let raw: string[] = []
  let redirects: SimpleCommand['redirects'] = []
  let redirecting: { op: string; fd?: string } | undefined
  const finish = (): void => {
    const argv = unwrap(words)
    const text = raw.join(' ')
    const files = redirects
    words = []
    raw = []
    redirects = []
    redirecting = undefined
    if (argv.length === 0 && files.length === 0) return
    const name = (argv[0] ?? '').toLowerCase()
    if (/^(?:popd|pop-location)$/.test(name)) {
      cd = pushed.pop() ?? cd
      return
    }
    // PowerShell's Set-Location / sl / Push-Location move the same way `cd` does.
    if (/^(?:cd|set-location|sl|chdir|pushd|push-location)$/.test(name)) {
      const target = argv.slice(1).find(a => a === '-' || !(a.startsWith('-') || a.toLowerCase() === '/d'))
      if (name.startsWith('push')) pushed.push(cd)
      const from = cd
      if (target === '-') cd = previous
      else if (target !== undefined) cd = [...cd, target]
      else if (name === 'cd' && dialect === 'posix') cd = [...cd, '~']
      previous = from
      return
    }
    out.push({ argv, text, cd: [...cd], redirects: files })
  }
  for (const token of tokenize(command, dialect)) {
    if (token.kind === 'word') {
      if (redirecting !== undefined) {
        redirects.push({ ...redirecting, target: token.value })
        redirecting = undefined
      } else if (dialect === 'powershell' && (token.value === '{' || token.value === '}')) {
        finish()
      } else {
        words.push(token.value)
        raw.push(token.raw)
      }
    } else if (REDIRECTIONS.has(token.value)) {
      redirecting = { op: token.value, ...(token.fd === undefined ? {} : { fd: token.fd }) }
    } else {
      finish()
      if (token.value === '(') subshells.push(cd)
      if (token.value === ')') cd = subshells.pop() ?? cd
    }
  }
  finish()
  return out
}
