'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { selector, candidate, fromPath } = require('./bundle/bash-path.cjs')
const { load, mountSettings } = require('./test-helpers.cjs')
const { Context } = load('cordis')

async function test(root) {
  const data = new Map()
  const table = { get: k => data.get(k), put: async (k, v) => { data.set(k, v) } }
  let calls = 0, onPath = true, exists = true, output = { paths: ['private', 'git', 'alias', 'WSL'], errors: [] }
  let lookups = 0
  const options = {
    windows: true,
    inspect: p => exists && p !== 'WSL' ? { path: p, key: p === 'alias' ? 'git' : p } : undefined,
    find: () => { lookups++; return onPath ? { path: 'from-path' } : undefined },
    auto: item => item.key === 'git',
    scan: async () => {
      calls++
      assert.equal(data.get('scan').status, 'running', 'persist attempt before starting')
      if (output instanceof Error) throw output
      return output
    },
  }
  let api = selector(table, options)
  assert.equal((await api.resolve()).source, 'path')
  await api.save('manual')
  assert.equal((await api.resolve()).path, 'manual')
  exists = false
  assert.equal((await api.resolve()).source, 'none', 'invalid manual must not fall through')
  await assert.rejects(api.save('WSL'))
  assert.equal(api.status().manual, 'manual')
  exists = true
  onPath = false
  await api.save('')
  assert.equal(calls, 0, 'saving and displaying settings do not trigger a scan')
  const states = await Promise.all(Array.from({ length: 12 }, () => api.resolve()))
  assert.equal(calls, 1)
  assert.ok(states.every(s => s.source === 'ntfs' && s.path === 'git'))
  assert.deepEqual(api.status().candidates, ['private', 'git'])
  api = selector(table, options)
  lookups = 0
  assert.equal((await api.resolve()).path, 'git')
  assert.equal(lookups, 1)
  onPath = true
  assert.equal((await api.resolve()).source, 'path')
  onPath = false
  exists = false
  assert.equal((await api.resolve()).path, '')
  assert.equal(calls, 1, 'stale cache must not trigger another scan')
  exists = true
  await api.save('manual')
  output = { paths: ['private'], errors: [] }
  assert.equal((await api.rescan()).path, 'manual')
  assert.equal((await api.save('')).path, '', 'a private copy requires user selection')
  for (const [value, expected] of [[{ paths: [], errors: [] }, 'not_found'], [new Error('unavailable'), 'failed'],
    [{ paths: [], errors: ['access denied'] }, 'failed'], [{ paths: ['git'], errors: ['D: unavailable'] }, 'partial']]) {
    output = value
    const count = calls
    assert.equal((await api.rescan()).scanStatus, expected)
    assert.equal((await selector(table, options).resolve()).scanStatus, expected)
    assert.equal(calls, count + 1)
  }
  data.set('scan', { status: 'running', paths: [], error: '' })
  assert.equal((await selector(table, options).resolve()).scanStatus, 'interrupted')
  const broken = selector({ get: () => undefined, put: async () => { throw Error('read only') } }, options)
  await assert.rejects(broken.resolve(), /read only/)
  assert.equal(calls, 6)
  console.log('PASS priority, concurrency, explicit retry only, restart, interrupted, partial, denial and stale results')

  if (process.platform !== 'win32') return
  function fixture(name) {
    const dir = path.join(root, name)
    fs.mkdirSync(dir, { recursive: true })
    for (const f of ['bash.exe', 'msys-2.0.dll']) fs.writeFileSync(path.join(dir, f), 'test-only: never execute')
    return path.join(dir, 'bash.exe')
  }
  for (const dir of ['WindowsApps', 'System32', 'WinSxS/lxss', 'unknown', 'unknown/bin'])
    assert.equal(candidate(fixture(dir)), undefined, 'two names alone do not identify an installation')
  assert.ok(candidate(fixture('WSL/Git/usr/bin')), 'unrelated ancestor names do not disqualify an MSYS runtime')
  const missing = path.join(root, 'incomplete/usr/bin/bash.exe')
  fs.mkdirSync(path.dirname(missing), { recursive: true })
  fs.writeFileSync(missing, 'not a runtime')
  assert.equal(candidate(missing), undefined, 'runtime DLL required')
  const git = fixture('Git/usr/bin')
  const launcher = path.join(root, 'Git/bin/bash.exe')
  for (const f of [launcher, path.join(root, 'Git/cmd/git.exe')]) {
    fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'test')
  }
  assert.equal(candidate(git).key, candidate(launcher).key)
  const synthetic = new Map()
  const discovered = selector({ get: k => synthetic.get(k), put: (k, v) => synthetic.set(k, v) }, {
    find: () => undefined, scan: async () => ({ paths: [git, launcher], errors: [] }),
  })
  const result = await discovered.resolve()
  assert.deepEqual(result.candidates, [launcher], 'prefer the Git launcher when not on PATH')
  assert.equal(result.source, 'none', 'a portable Git from an unknown directory requires confirmation')
  assert.equal(candidate('bash.exe'), undefined)
  assert.equal(candidate('\\\\wsl$\\Ubuntu\\bash.exe'), undefined)
  const actual = fromPath()
  assert.ok(actual)
  for (const i of [0, 1]) {
    const ctx = new Context()
    try {
      await mountSettings(ctx, root)
      const service = ctx.get('freehandBash')
      if (!i) {
        assert.equal(service.status().source, 'path')
        await service.save(actual.path)
      }
      assert.equal(service.status().manual, actual.path)
      assert.equal(service.status().source, 'manual')
      assert.equal(service.status().scanStatus, 'never')
    } finally { await ctx.fiber.dispose() }
  }
  console.log('PASS Windows aliases and Git deduplication, host domain persists across two Context instances')
}
const root = fs.mkdtempSync(path.join(__dirname, 'test-run-'))
test(root).finally(() => {
  if (path.dirname(root) !== __dirname || !path.basename(root).startsWith('test-run-')) throw Error('unexpected temporary directory')
  fs.rmSync(root, { recursive: true, force: true })
}).catch(e => { console.error(e); process.exitCode = 1 })
