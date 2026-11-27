import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { matches, readPolicy } from '../policy.js'
import { referencedPaths } from '../imports.js'

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'dsh-scope-'))
  t.after(() => fs.rmSync(root, { recursive:true, force:true }))
  for (const d of ['src','lib','.git']) fs.mkdirSync(path.join(root,d))
  fs.copyFileSync(new URL('../default.yaml',import.meta.url),path.join(root,'.dsh-scope.yaml'))
  fs.writeFileSync(path.join(root,'src/main.ts'), "import {x} from '../lib/helper';")
  fs.writeFileSync(path.join(root,'lib/helper.ts'),'export const x = 1')
  const hooks = new Map()
  const session = {id:'mock',header:{cwd: root}}
  const ctx = {
    on: (event, fn) => hooks.set(event,fn),
    tools: { guard(fn) { this.check = fn } },
    sessions: {get: () => session},
    fs: {resolve: (file,{cwd}) => path.resolve(cwd,file), processPath:p=>p, processPathFromHostPath:p=>p},
    workingDirectory: {ensure: () => root}
  }
  apply(ctx)
  let calls = 0
  async function run(name, args, next = async () => ({kind:'allow'})) {
    const exec = {name, arguments:args, agent:{sessionId:'mock'}, callId:String(++calls), token:Symbol(), signal:new AbortController().signal}
    const decision = await hooks.get('tools/pre-execute')(exec,next)
    const refusal = decision.kind === 'allow' ? ctx.tools.check(exec) : decision.reason
    hooks.get('tools/result')(exec,{isError: Boolean(refusal)})
    return refusal
  }
  return {root,ctx,hooks,run,session}
}

test('glob uses directory boundaries', () => {
  assert(matches('src/a.ts',['src/**/*.ts']))
  assert(!matches('src/sub/a.ts',['src/*.ts']))
  assert(!matches('src-other/a.ts',['src/**']))
})

test('syntax-based imports exclude comments, strings and dynamic arguments', () => {
  const py = referencedPaths('src/pkg/main.py','from . import helper as h\nfrom lib import a, b\nimport other.util as u\n# import nope')
  for (const name of ['src/pkg/helper.py','lib/a.py','lib/b.py','other/util.py']) assert(py.has(name),name)
  assert(!py.has('nope.py'))
  const js = referencedPaths('src/mod.ts',"export {x} from './x'; const a=require('../lib/a'); // require('./nope')\nconst s=\"require('./fake')\"; import('./'+name)")
  assert(js.has('lib/a.ts') && js.has('src/x.js'))
  assert(!js.has('src/nope.js') && !js.has('src/fake.js'))
})

test('full hook sequence and persistent Markdown', async t => {
  const {run,hooks,session,root} = fixture(t)
  assert.equal(await run('write',{file_path:'src/new.ts'}),undefined)
  assert.equal(await run('edit',{file_path:'lib/helper.ts'}),undefined)
  assert.match(await run('write',{file_path:'notes.md'}),/no in-scope importer/)
  assert.equal(await run('str_replace_editor',{command:'view',path:'notes.md'}),undefined)
  hooks.get('session/flush')(session)
  hooks.get('session/flush')(session)
  assert.equal(await run('read',{}),undefined)
  hooks.get('session/disposed')(session)
  const report = fs.readFileSync(path.join(root,'.dsh-scope/session-mock.md'),'utf8')
  assert.match(report,/LINKED.*src\/main.ts → lib\/helper.ts.*success/)
  assert.match(report,/DENIED.*notes.md.*error/)
  assert.equal(report.split('| IN_SCOPE |').length,2)
  assert.equal(report.split('| OBSERVED |').length,3)
})

test('patch checks every path including move destinations; refuses invalid patch',async t => {
  const {run} = fixture(t)
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: outside.ts\n@@\n-a\n+b\n*** End Patch'
  assert.match(await run('apply_patch',{input:patch}),/outside.ts/)
  assert.match(await run('apply_patch',{input:'bad'}),/verification failed/)
})

test('project boundaries and protected files',async t => {
  const {run,ctx} = fixture(t)
  for (const file of ['../outside','.dsh-scope.yaml','.git/config','.github/workflows/job.yml'])
    assert(await run('write',{file_path:file}), file)
  ctx.fs.processPathFromHostPath = () => undefined
  assert.match(await run('edit',{file_path:'src/new.ts'}),/identity/)
})

test('shell switches, combined commands, CI path and unrelated calls',async t => {
  const {run} = fixture(t)
  for (const command of ['echo ok && npm install a','python -m pip install x','go get x','pnpm add -D x','cargo add x'])
    assert.match(await run('bash',{command}),/installation/)
  assert.match(await run('pwsh',{command:'Set-Content .github\\workflows\\ci.yml hello'}),/CI configuration/)
  assert.equal(await run('bash',{command:'npm test'}),undefined)
  assert.equal(await run('write',{file_path:'src/x'},async()=>({kind:'deny',reason:'another guard'})),'another guard')
})

test('permission toggles and malformed config fail closed', async t => {
  const {run,root} = fixture(t)
  const file = path.join(root,'.dsh-scope.yaml')
  fs.writeFileSync(file,'allowed_paths: ["**"]\nallow_ci_changes: "false"')
  assert.throws(()=>readPolicy(root))
  assert.match(await run('bash',{command:'npm install x'}),/boolean/)
  fs.writeFileSync(file,'allowed_paths: [".github/**"]\nallow_ci_changes: true\nallow_new_dependencies: true')
  assert.equal(await run('bash',{command:'npm install x'}),undefined)
  assert.equal(await run('write',{file_path:'.github/workflows/a.yml'}),undefined)
})

test('unchecked writes cannot pass final guard',t => {
  const {ctx} = fixture(t)
  assert.match(ctx.tools.check({name:'write',arguments:{file_path:'src/a'},token:Symbol()}),/did not complete/)
})
