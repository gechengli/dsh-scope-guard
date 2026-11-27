import { parser as python } from '@lezer/python'
import { parser as javascript } from '@lezer/javascript'
import fs from 'node:fs'
import path from 'node:path'

const js = javascript.configure({ dialect: 'ts jsx' })
const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts']
const skip = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.dsh-scope'])

function* children(node) {
  for (let child = node.firstChild; child; child = child.nextSibling) yield child
}

function pythonImports(statement, text, file) {
  const tokens = [...children(statement)].filter(n => n.name !== 'Comment').map(text)
  const start = tokens.indexOf('import')
  if (start < 0) return []
  const prefix = tokens.slice(1, start).join('')
  const dots = prefix.match(/^\.+/)?.[0] ?? ''
  const base = dots ? path.posix.join(path.posix.dirname(file), '../'.repeat(dots.length - 1)) : ''
  const module = prefix.slice(dots.length).replaceAll('.', '/')
  const names = tokens.slice(start + 1).filter(t => !['(', ')'].includes(t)).join(' ')
    .split(',').map(s => s.trim().split(/\s+as\s+/)[0].replaceAll(' ', '').replaceAll('.', '/'))
  const modules = [module, ...names.filter(n => n && n !== '*').map(n => path.posix.join(module, n))]
  return modules.filter(Boolean).map(m => (dots ? [base] : ['', 'src'])
    .flatMap(root => [path.posix.join(root, m) + '.py', path.posix.join(root, m, '__init__.py')]))
}

export function referencedPaths(file, source, exists = () => false) {
  const py = file.endsWith('.py')
  const tree = (py ? python : js).parse(source)
  const paths = new Set()
  function addModule(candidates) {
    const resolved = candidates.find(exists)
    for (const file of resolved ? [resolved] : candidates) paths.add(file)
  }
  const text = n => source.slice(n.from, n.to)
  tree.iterate({ enter(ref) {
    const node = ref.node
    if (py && ref.name === 'ImportStatement') {
      for (const candidates of pythonImports(node, text, file)) addModule(candidates)
      return false
    }
    if (py) return
    let literal
    if (['ImportDeclaration', 'ExportDeclaration'].includes(ref.name)) literal = node.getChild('String')
    if (ref.name === 'CallExpression' && node.firstChild && ['require','import'].includes(text(node.firstChild))) {
      const args = node.getChild('ArgList')
      const parts = args && [...children(args)]
      if (parts?.length === 3 && parts[1].name === 'String') literal = parts[1]
    }
    if (!literal) return
    const spec = text(literal).slice(1, -1)
    if (!/^\.{1,2}\//.test(spec)) return
    const stem = path.posix.join(path.posix.dirname(file), spec)
    const candidates = [stem, ...extensions.map(ext => stem + ext),
      ...extensions.map(ext => stem + '/index' + ext)]
    if (stem.endsWith('.js')) candidates.push(stem.slice(0,-3) + '.ts', stem.slice(0,-3) + '.tsx')
    addModule(candidates)
  } })
  return paths
}

export function findImporter(root, target, allowed, signal) {
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      signal?.throwIfAborted()
      const file = path.join(dir, entry.name)
      if (entry.isDirectory() && !skip.has(entry.name)) {
        const found = walk(file)
        if (found) return found
      } else if (entry.isFile()) {
        const rel = path.relative(root, file).split(path.sep).join('/')
        if (!allowed(rel) || ![...extensions, '.py'].includes(path.extname(rel))) continue
        const exists = p => !p.startsWith('../') && fs.lstatSync(path.join(root,p), {throwIfNoEntry:false})?.isFile()
        if (referencedPaths(rel, fs.readFileSync(file, 'utf8'), exists).has(target)) return rel
      }
    }
  }
  return walk(root)
}
