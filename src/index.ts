/**
 * dsh-protect-generated-files: stops hand edits to generated files.
 *
 * Runs on `tools/pre-execute` for `write`, `edit`, and `str_replace_editor`,
 * plus `sed -i`/`perl -pi` style in-place edits from the shell. When the
 * target is a lockfile, a known build/codegen output, or carries a generated
 * marker in its header, the call is blocked and the model is told which
 * source to change and what to run. An identical retry confirms an
 * intentional edit (for example, a one-off hotfix to vendored code).
 *
 * @module dsh-protect-generated-files
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import { generatedInfo, type GeneratedInfo } from './detect.ts'
import { canonicalJson, fileMutation, readExisting, resolvePath, workspaceOf } from './shared/files.ts'
import { resolveConfig } from './shared/live.ts'
import { commandDir, simpleCommands, type ShellDialect, type SimpleCommand } from './shared/shell.ts'

export { generatedInfo, hintFor, DEFAULT_GENERATED_GLOBS } from './detect.ts'
export type { GeneratedInfo, GeneratedOptions } from './detect.ts'

export const name = 'protect-generated-files'

/** Plugin configuration. */
export interface Config {
  mode: 'deny' | 'ask'
  /** Extra globs treated as generated, mapped to the hint shown to the model. */
  extraGlobs: Record<string, string>
  /** Globs never treated as generated. */
  ignore: string[]
  /** Use the built-in output globs (dist/, node_modules/, *.pb.go, *.min.js, ...). Lockfiles are always on. */
  defaultGlobs: boolean
  /** Leading lines searched for `@generated` / `DO NOT EDIT` markers. */
  headerLines: number
  allowIdenticalRetry: boolean
  /** Also inspect in-place shell edits (`sed -i`, `perl -pi`, `> file`). */
  guardShell: boolean
  shellTools: string[]
  maxFileBytes: number
}

// Every field is `.volatile()` so the settings page on DSH's Plugins page can
// change it live; `apply` reads the current values on each call.
export const Config: Schema<Config> = Schema.object({
  mode: Schema.union(['deny', 'ask']).default('deny').volatile(),
  extraGlobs: Schema.dict(Schema.string()).default({}).volatile(),
  ignore: Schema.array(Schema.string()).default([]).volatile(),
  defaultGlobs: Schema.boolean().default(true).volatile(),
  headerLines: Schema.natural().min(1).default(15).volatile(),
  allowIdenticalRetry: Schema.boolean().default(true).volatile(),
  guardShell: Schema.boolean().default(true).volatile(),
  shellTools: Schema.array(Schema.string()).default(['bash', 'pwsh']).volatile(),
  maxFileBytes: Schema.natural().default(5_000_000).volatile(),
}) as unknown as Schema<Config>

/**
 * Render the model-facing reason.
 * @param path - workspace-relative path.
 * @param info - why it is generated.
 * @param retryAllowed - whether an identical retry is accepted.
 * @returns the denial text.
 */
export function denialText(path: string, info: GeneratedInfo, retryAllowed: boolean): string {
  const why = info.via === 'marker' ? `its header says it is generated (\`${info.evidence}\`)` : `it is a generated file (matches \`${info.evidence}\`)`
  return `dsh-protect-generated-files blocked this edit to ${path}: ${why}. A hand edit will be overwritten the next time it is regenerated, or leave it out of sync with its source. `
    + `Instead: ${info.hint}.`
    + (retryAllowed ? ' If a direct edit really is the right call here, repeat the identical call once to confirm.' : '')
}

const POWERSHELL_WRITERS = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file', 'tee-object', 'tee'])
/** Parameters of those cmdlets that take a value which is not the file. */
const POWERSHELL_VALUES = /^-(?:encoding|value|width|stream|filter|include|exclude|credential|inputobject|variable|delimiter)$/i

/** Files a simple command edits in place or writes, as written. */
function editedFiles({ argv, redirects }: SimpleCommand): string[] {
  // `2> err.log` only holds messages; every other stream is the file's new content.
  const out = redirects.filter(r => /^(?:>>?|>\||&>)$/.test(r.op) && (r.fd === undefined || r.fd === '1' || r.fd === '*')).map(r => r.target)
  const name = (argv[0] ?? '').split(/[/\\]/).at(-1)!.toLowerCase().replace(/\.exe$/, '')
  const args = argv.slice(1)
  if (name === 'sed' || name === 'gsed') {
    if (!args.some(a => /^-[nErsuz]*[iI]/.test(a) || a.startsWith('--in-place'))) return out
    const files: string[] = []
    let script = false
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (/^(?:-[nErsuz]*[ef]|--expression|--file)$/.test(a)) {
        script = true
        i += 1
      } else if (/^(?:-[nErsuz]*[ef].|--expression=|--file=)/.test(a)) script = true
      else if (a !== '' && !a.startsWith('-')) files.push(a)
    }
    // Without -e or -f the first operand is the script.
    out.push(...(script ? files : files.slice(1)))
  } else if (name === 'perl') {
    const files: string[] = []
    let script = false
    let inPlace = false
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      const flags = /^-(?![mMI])([0-9a-zA-Z]+)/.exec(a)?.[1]
      if (flags === undefined) {
        if (!a.startsWith('-')) files.push(a)
        continue
      }
      // `-i.bak` takes the rest of the word, `-e` takes the next one.
      const at = flags.search(/[ie]/i)
      if (at !== -1 && flags[at] === 'i') inPlace = true
      else if (at !== -1 && flags[at]!.toLowerCase() === 'e') {
        script = true
        i += 1
      }
    }
    if (inPlace) out.push(...(script ? files : files.slice(1)))
  } else if (name === 'tee' && !args.some(a => /^-(?:filepath|literalpath|variable|inputobject)\b/i.test(a))) {
    out.push(...args.filter(a => !a.startsWith('-')))
  } else if (POWERSHELL_WRITERS.has(name)) {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      const named = /^-(?:path|filepath|literalpath)(?::(.+))?$/i.exec(a)
      if (named !== null) return [...out, named[1] ?? args[i + 1] ?? '']
    }
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!
      if (POWERSHELL_VALUES.test(a)) i += 1
      else if (!a.startsWith('-')) return [...out, a]
    }
  }
  return out
}

/** Each file a command line edits or writes, with the `cd`s that apply to it. */
function shellEdits(command: string, dialect: ShellDialect): Array<{ path: string; cd: string[] }> {
  return simpleCommands(command, dialect).flatMap(simple => editedFiles(simple)
    .filter(p => p !== '' && p !== '/dev/null' && !/^\$null$/i.test(p))
    .map(p => ({ path: p.replaceAll('\\', '/'), cd: simple.cd })))
}

/**
 * Targets of in-place shell edits: `sed -i … file`, `perl -pi … file`, `> file`, `tee file`,
 * and PowerShell's `Set-Content`, `Add-Content`, `Out-File` and `Tee-Object`.
 * @param command - raw shell text.
 * @param dialect - shell the command is written for.
 * @returns the paths as written, with `/` separators.
 */
export function shellEditTargets(command: string, dialect: ShellDialect = 'posix'): string[] {
  return shellEdits(command, dialect).map(e => e.path)
}

export function apply(ctx: Context, config: Config): void {
  const pending = new Set<string>()
  const remember = (key: string): void => {
    pending.add(key)
    if (pending.size > 200) pending.delete(pending.values().next().value!)
  }
  const MANIFESTS = ['package.json', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile', 'pyproject.toml', 'setup.py', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'deno.json', 'mix.exs', 'pubspec.yaml']
  const optionsFor = (cfg: Config, workspace: string) => ({
    extraGlobs: cfg.extraGlobs,
    ignore: cfg.ignore,
    defaultGlobs: cfg.defaultGlobs,
    headerLines: cfg.headerLines,
    isProjectRoot: (dir: string) => dir === '' || MANIFESTS.some(m => existsSync(join(workspace, dir, m))),
  })

  const check = async (cfg: Config, path: string, workspace: string): Promise<{ relative: string; info: GeneratedInfo } | undefined> => {
    const { absolute, relative } = resolvePath(path, workspace)
    if ((relative.startsWith('../') || isAbsolute(relative)) && !relative.includes('node_modules/')) return undefined
    const content = await readExisting(absolute, cfg.maxFileBytes)
    const info = generatedInfo(relative, content, optionsFor(cfg, workspace))
    return info === undefined ? undefined : { relative, info }
  }

  ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>) => {
    const cfg = resolveConfig(config)
    const workspace = workspaceOf(exec)
    let hit: { relative: string; info: GeneratedInfo } | undefined
    if (cfg.shellTools.includes(exec.name)) {
      if (!cfg.guardShell) return next()
      const args = exec.arguments as { command?: unknown; workdir?: unknown } | null
      if (typeof args?.command !== 'string') return next()
      const base = typeof args.workdir === 'string' ? resolve(workspace, args.workdir) : workspace
      for (const { path, cd } of shellEdits(args.command, exec.name === 'pwsh' ? 'powershell' : 'posix')) {
        // A folder that depends on a variable is unknown; the file name can still give a lockfile away.
        hit = await check(cfg, commandDir(base, [...cd, path]) ?? resolve(base, path), workspace)
        if (hit !== undefined) break
      }
    } else {
      const mutation = fileMutation(exec)
      if (mutation === undefined) return next()
      hit = await check(cfg, mutation.path, workspace)
    }
    if (hit === undefined) return next()
    const key = createHash('sha256').update(`${exec.name}\0${workspace}\0${canonicalJson(exec.arguments)}`).digest('hex')
    if (cfg.allowIdenticalRetry && pending.delete(key)) return next()
    const text = denialText(hit.relative, hit.info, cfg.allowIdenticalRetry)
    if (cfg.mode === 'ask') {
      return { kind: 'ask', reason: text, displayReason: { en: `${hit.relative} is a generated file. ${hit.info.hint}.` } }
    }
    if (cfg.allowIdenticalRetry) remember(key)
    return { kind: 'deny', reason: text }
  })
}
