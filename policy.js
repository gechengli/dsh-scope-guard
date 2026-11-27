import fs from 'node:fs'
import path from 'node:path'
import { parse } from 'yaml'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { findImporter } from './imports.js'

const fields = new Set(['allowed_paths','allow_ci_changes','allow_new_dependencies'])
const shells = new Set(['bash','pwsh'])
const writers = new Set(['write','edit','apply_patch','str_replace_editor'])
const ci = /(?:^|[/\s"'=])(?:\.github\/workflows(?:\/|$|[\s"'])|\.circleci(?:\/|$)|\.gitlab-ci\.ya?ml\b|Jenkinsfile\b|azure-pipelines\.yml\b|\.travis\.yml\b)/i
const install = /(?:^|[\s;&|("'\/\\])(?:npm(?:\.cmd)?\s+(?:install|i|add|ci)|(?:pnpm|yarn|bun)(?:\.cmd)?\s+(?:install|add)|pip(?:\d+(?:\.\d+)?)?(?:\.exe)?\s+install|go\s+get|cargo\s+(?:add|install)|uv\s+(?:add|pip\s+install)|poetry\s+add)\b/i
const block = reason => ({ level: 'DENIED', reason })
const decision = (level, reason) => ({ level, reason })

export function managed(exec) {
  return shells.has(exec.name) || (writers.has(exec.name) &&
    !(exec.name === 'str_replace_editor' && exec.arguments?.command === 'view'))
}

export function projectRoot(initial) {
  if (!initial || !path.isAbsolute(initial)) throw Error('Missing absolute session cwd')
  const start = fs.realpathSync(initial)
  for (let p = start; ; p = path.dirname(p)) {
    if (fs.existsSync(path.join(p, '.git'))) return p
    if (path.dirname(p) === p) return start
  }
}

export function readPolicy(root) {
  const file = path.join(root, '.dsh-scope.yaml')
  if (!fs.lstatSync(file).isFile()) throw Error('Policy must be a regular file')
  const data = parse(fs.readFileSync(file, 'utf8'))
  if (!data || Object.keys(data).some(k => !fields.has(k)) || !Array.isArray(data.allowed_paths) ||
      !data.allowed_paths.every(p => typeof p === 'string' && p && !/^(?:\/|[A-Za-z]:|!)/.test(p) &&
        !p.includes('\\') && !p.split('/').includes('..'))) throw Error('Invalid allowed_paths or unknown field')
  for (const k of ['allow_ci_changes','allow_new_dependencies'])
    if (k in data && typeof data[k] !== 'boolean') throw Error('Expected boolean for ' + k)
  return data
}

export function matches(file, globs) {
  return globs.some(g => path.posix.matchesGlob(file, g))
}

function protectedPath(rel) {
  return /^(?:\.git(?:\/|$)|\.dsh-scope(?:\/|$)|\.dsh-scope\.yaml$)/i.test(rel)
}

export async function classify(ctx, exec, root, cwd, policy) {
  if (!managed(exec)) return decision('OBSERVED','outside managed tool types')
  const args = exec.arguments ?? {}
  if (shells.has(exec.name)) {
    if (typeof args.command !== 'string') return block('missing command')
    if (!policy.allow_new_dependencies && install.test(args.command)) return block('dependency installation')
    const location = path.resolve(cwd, args.workdir ?? '.')
    if (!policy.allow_ci_changes && ci.test((location + '/ ' + args.command).replaceAll('\\','/')))
      return block('CI configuration mentioned by shell')
    return decision('SHELL','no restricted shell pattern matched')
  }
  let paths
  if (exec.name === 'apply_patch') {
    const operations = parsePatch(args.input)
    paths = operations.flatMap(op => op.moveTo ? [op.path, op.moveTo] : [op.path])
  } else paths = [exec.name === 'str_replace_editor' ? args.path : args.file_path]
  if (!paths.length) return block('empty write set')
  const evidence = []
  let level = 'IN_SCOPE'
  for (const raw of new Set(paths)) {
    if (typeof raw !== 'string' || !raw.trim()) return block('missing target path')
    const absolute = path.resolve(cwd, raw)
    const rel = path.relative(root, absolute).split(path.sep).join('/')
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return block('outside project: ' + rel)
    if (protectedPath(rel)) return block('policy or internal metadata: ' + rel)
    if (!policy.allow_ci_changes && ci.test(rel)) return block('CI configuration: ' + rel)
    let parent = root
    for (const part of rel.split('/')) {
      parent = path.join(parent, part)
      const stat = fs.lstatSync(parent, { throwIfNoEntry: false })
      if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1)) return block('linked filesystem target: ' + rel)
    }
    const target = await ctx.fs.resolve(raw, { cwd, signal: exec.signal })
    if (ctx.fs.processPathFromHostPath(absolute) !== ctx.fs.processPath(target))
      return block('cannot establish local target identity: ' + rel)
    if (matches(rel, policy.allowed_paths)) evidence.push(rel)
    else {
      const importer = findImporter(root, rel, p => matches(p, policy.allowed_paths), exec.signal)
      if (!importer) return block('no in-scope importer: ' + rel)
      level = 'LINKED'
      evidence.push(importer + ' → ' + rel)
    }
  }
  return decision(level, evidence.join(', '))
}
