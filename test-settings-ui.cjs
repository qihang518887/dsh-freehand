'use strict'

// Run with the installed DSH runtime. No real file settings, disk scan or socket.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const load = require('./bundle/dsh-require.cjs')
const { Context } = load('@deepseek-ai/cordis')
const { TypertRegistry } = load('@deepseek-ai/dsh-typert-registry')
const { TypertGatewayService } = load('@deepseek-ai/dsh-api-gateway')
const { RemoteAccessService } = load('@deepseek-ai/dsh-api-remote-access')

async function main() {
  const host = new Context()
  const client = new Context()
  new TypertRegistry(host)
  new TypertRegistry(client)
  new RemoteAccessService(host)
  const gateway = new TypertGatewayService(host, {})
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const calls = []
  require('./bundle/settings-remote.cjs')(host, {
    status: () => ({ windows: true }),
    save: async path => { calls.push(path); return { path } },
    rescan: async () => ({ scanStatus: 'found' }),
  })
  client.provide('connection', { interactions: 'none', rpc: { open() {}, async call(route, endpoint, { args }) {
    assert.equal(route, '/api')
    const [namespace, method] = endpoint.split('/')
    return { ok: true, value: await gateway.invoke({ namespace, method, peer, args }) }
  } } })
  load('@deepseek-ai/dsh-api-gateway/client').apply(client)
  let plugin, render
  const window = { __ModuleLoader__: { load({ factory }) { plugin = factory(() => ({ createElement: () => true })) } } }
  vm.runInNewContext(fs.readFileSync(require.resolve('./bundle/client.js'), 'utf8'), { window })
  client.provide('locale', { register() {} })
  client.provide('slots', {
    inject: (_, fn) => fn(),
    register(slot, view) {
      assert.equal(slot.name, 'plugins.bundle.config')
      assert.equal(slot.key, '@local/dsh-freehand-preset')
      render = view
    },
  })
  await plugin.apply(client)
  assert.equal(render({ useRemoteAccess: () => false }), null)
  assert.equal(render({ useRemoteAccess: () => true }), true)
  const api = client.remote.freehandBashSettings
  assert.equal((await api.status()).value.windows, true)
  assert.equal((await api.rescan()).value.scanStatus, 'found')
  for (const path of ['D:\\Git Test\\bin\\bash.exe', '']) assert.equal((await api.save(path)).value.path, path)
  assert.equal((await api.save(123)).ok, false)
  peer.principal = { kind: 'guest' }
  assert.equal((await api.save('refused')).ok, false)
  // Even a mistakenly granted global action must not enable non-owner edits.
  host.remoteAccess.decide = () => ({ kind: 'allow' })
  for (const method of ['status', 'save', 'rescan']) {
    const args = method === 'save' ? { path: 'refused' } : {}
    await assert.rejects(gateway.invoke({ namespace: 'freehandBashSettings', method, args, peer }), /Owner access required/)
  }
  assert.deepEqual(calls, ['D:\\Git Test\\bin\\bash.exe', ''])
  console.log('FreeHand settings: client slot, gateway round trip and owner checks passed')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
