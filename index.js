import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { projectRoot, readPolicy, classify, managed } from './policy.js'

export const name = 'dsh-scope-guard'
export const inject = ['tools', 'sessions', 'workingDirectory', 'fs']

function flush(state) {
  if (!state?.rows.length) return
  const folder = path.join(state.root, '.dsh-scope')
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { mode: 0o700 })
  if (!fs.lstatSync(folder).isDirectory()) throw Error('Unsafe summary directory')
  const id = /^[a-zA-Z0-9_-]{1,100}$/.test(state.id) ? state.id : createHash('sha256').update(state.id).digest('hex')
  const file = path.join(folder, 'session-' + id + '.md')
  const prior = fs.lstatSync(file, { throwIfNoEntry: false })
  if (prior && (!prior.isFile() || prior.nlink !== 1)) throw Error('Unsafe summary file')
  const header = prior?.size ? '' : '# Scope Guard · ' + id + '\n\n| Tool | Call | Scope | Reason | Result |\n|---|---|---|---|---|\n'
  const cell = v => String(v).replace(/[<>&|\\\r\n]/g, c => '&#' + c.charCodeAt(0) + ';')
  const lines = state.rows.map(row => '| ' + row.map(cell).join(' | ') + ' |')
  fs.appendFileSync(file, header + lines.join('\n') + '\n', { mode: 0o600 })
  state.rows.length = 0
}

export function apply(ctx) {
  const sessions = new Map()
  const decisions = new Map()
  function sessionState(agent) {
    if (!agent) throw Error('No session for scope check')
    const id = agent.sessionId
    if (!sessions.has(id)) {
      const root = projectRoot(ctx.sessions.get(id)?.header.cwd)
      sessions.set(id, { id, root, rows: [] })
    }
    return sessions.get(id)
  }
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!managed(exec)) return next()
    let verdict
    try {
      const session = sessionState(exec.agent)
      session.policy ??= readPolicy(session.root)
      const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      if (!cwd || !path.isAbsolute(cwd)) throw Error('Unknown tool working directory')
      verdict = await classify(ctx, exec, session.root, cwd, session.policy)
    } catch (error) {
      verdict = { level: 'DENIED', reason: 'Scope verification failed: ' + error.message }
    }
    decisions.set(exec.token, verdict)
    if (verdict.level === 'DENIED') return { kind: 'deny', reason: verdict.reason }
    return next()
  }, true)

  ctx.tools.guard(exec => {
    if (!managed(exec)) return
    const verdict = decisions.get(exec.token)
    if (!verdict || verdict.level === 'DENIED') return verdict?.reason ?? 'Scope pre-check did not complete'
  })

  ctx.on('tools/result', (exec, result) => {
    const verdict = decisions.get(exec.token)
    decisions.delete(exec.token)
    if (!exec.agent) return
    const state = sessionState(exec.agent)
    state.rows.push([exec.name, exec.callId, verdict?.level ?? (managed(exec) ? 'UNCHECKED' : 'OBSERVED'),
      verdict?.reason ?? 'no scope decision', result.isError ? 'error' : 'success'])
  })
  ctx.on('session/flush', session => flush(sessions.get(session.id)))
  ctx.on('session/disposed', session => {
    flush(sessions.get(session.id))
    sessions.delete(session.id)
  })
}
