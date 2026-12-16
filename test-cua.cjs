'use strict'
// Regression: with the desktop CUA provider enabled (as on a real profile), a FreeHand session
// must still expose exactly `bash`. The provider registers its program tool `cua_run_code` in a
// scope owned by the live Agent, so the inherited-tool mask alone does not remove it from the
// model catalog. A scripted model stands in for the real API and a fake CUA backend refuses to
// start any native helper; nothing here touches the desktop or a real profile.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')

const here = __dirname
const bundleDir = path.join(here, 'bundle')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-freehand-cua-'))
process.env.DSH_HOME = path.join(root, 'home')

const load = name => require(require.resolve('@deepseek-ai/' + name, { paths: [process.env.DSH_INSTALL_DIR] }))
const dsh = name => load('dsh-' + name)
const { Context } = load('cordis')
const YAML = require(require.resolve('yaml', { paths: [process.env.DSH_INSTALL_DIR] }))
const { LlmAdapter, createUserMessage } = dsh('llm')
const PACKAGE = JSON.parse(fs.readFileSync(path.join(bundleDir, 'package.json'), 'utf8')).name

const text = value => [{ type: 'text', text: value }]
const say = value => ({ blocks: [{ type: 'text', text: value }] })
const bashCall = command => ({
  blocks: [{ type: 'tool-call', id: 'call-' + randomUUID().slice(0, 8), name: 'bash', arguments: JSON.stringify({ command, description: 'Probe the preset shell' }) }],
})

class Scripted extends LlmAdapter {
  constructor() {
    super()
    this.name = 'scripted'
    this.plan = []
    this.catalogs = []
    this.calls = []
  }
  providerInfo(provider) { return { id: provider, name: 'scripted' } }
  providerRetryPolicy() { return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } }
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 } } }
  async *stream(options) {
    this.catalogs.push((options.tools ?? []).map(tool => tool.name))
    this.calls.push(options)
    const step = this.plan.shift()
    if (!step) throw Error('scripted plan ran out after ' + this.catalogs.length + ' calls')
    for (const block of step.blocks) {
      yield { type: 'block-start', index: 0, blockType: block.type }
      yield { type: 'block-end', index: 0, block }
    }
    yield { type: 'finish', reason: { kind: step.blocks.some(block => block.type === 'tool-call') ? 'tool-calls' : 'stop' } }
  }
}

const readDeclaration = () => {
  const patch = YAML.parse(fs.readFileSync(path.join(bundleDir, 'cordis.patch.yml'), 'utf8'))
  const rows = patch.flatMap(layer => layer.insert ?? [])
  const preset = rows.find(row => row.id === 'preset-freehand')
  assert.ok(preset, 'the bundle patch declares the FreeHand preset row')
  return preset.config
}

function installedRows(rows) {
  return rows.map(row => ({
    ...row,
    ...typeof row.name === 'string' && row.name.startsWith(PACKAGE + '/')
      ? { name: path.join(bundleDir, row.name.slice(PACKAGE.length + 1)) }
      : {},
    ...Array.isArray(row.config) ? { config: installedRows(row.config) } : {},
  }))
}

async function main() {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(path.join(process.env.DSH_INSTALL_DIR, 'index.js')).href
  const mount = async (name, config = {}) => {
    const mod = dsh(name)
    await ctx.plugin(mod.default ?? mod, config)
  }
  let nativeChannelCalls = 0
  try {
    for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
      'tools', 'tool-registry-native', 'agent', 'session-persistence-jsonl', 'agent-loop', 'llm-retry', 'token-meter']) {
      await mount(name, name === 'session-persistence-jsonl' ? { root: path.join(root, 'sessions'), compression: 'none' } : {})
    }
    for (const name of ['fs-local', 'working-directory', 'subprocess-local', 'shell-env']) await mount(name)
    await mount('sandbox-local')
    await mount('sandbox-policy', { mode: 'danger-full-access', workspaceRoot: root })
    await mount('pwsh-sandbox')
    await mount('tool-pwsh')
    await mount('tool-todo', { allowParallelInProgress: true })

    const Loader = load('cordis-plugin-loader').default
    await ctx.plugin(Loader, {})
    ctx.loader.builtins.group = load('cordis-plugin-group').default
    await mount('agent-preset-registry', { default: 'standard' })

    await ctx.agentPresets.register({
      id: 'standard',
      name: 'Standard',
      order: 1,
      plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a synthetic standard agent.' } }],
    })

    const transcriptRoot = path.join(root, 'freehand')
    const declaration = readDeclaration()
    await ctx.agentPresets.register({
      id: declaration.id,
      name: declaration.name,
      order: declaration.order,
      plugins: installedRows(declaration.plugins).map(row => row.id === 'freehand-context'
        ? { ...row, config: { ...row.config, root: transcriptRoot } }
        : row),
    })
    const listed = await ctx.agentPresets.list()
    for (const id of ['standard', 'freehand']) {
      const row = listed.find(entry => entry.id === id)
      assert.ok(row && row.broken === undefined, `${id} preset must mount cleanly: ` + JSON.stringify(listed))
    }

    const adapter = new Scripted()
    ctx.llm.registerAdapter(['scripted'], adapter)

    // The installed CUA shared package, mounted through the same `installCua` entry the Windows
    // provider uses. The backend is synthetic: it exposes no native channel and grants nothing.
    const cua = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-cua', { paths: [process.env.DSH_INSTALL_DIR] })).href)
    await mount('computer-use')
    const provider = {
      name: 'cua-isolated-fixture',
      inject: ['computerUse', 'subprocess', 'tools', 'systemPrompt', 'agents'],
      Config: cua.CuaConfig,
      apply(owner, config) {
        cua.installCua(owner, config, {
          helperPath: path.join(root, 'unused-cua-helper'),
          createChannel() { nativeChannelCalls += 1; throw new Error('isolated test must not start a native helper') },
          permissionParameters: (_method, permission, locale) => ({ permission, locale }),
          getGuidance: kind => kind === 'raw' ? 'Synthetic raw CUA guidance' : 'Synthetic CUA program guidance',
          capabilities: {
            platform: 'win32', methods: ['getCapabilities', 'getApp', 'getState'], appLevelAccessibility: true,
            keyboard: ['window'], browser: false, coordinateSpace: 'screenshot-pixels',
          },
        })
      },
    }
    const cuaFiber = await ctx.plugin(provider, {})
    for (let i = 0; i < 100 && ctx.get('cuaPrograms') === undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(ctx.get('cuaPrograms') !== undefined, true, 'the installed CUA provider published its program service')
    assert.equal(nativeChannelCalls, 0, 'mounting CUA must not touch a native helper')

    const send = async (agent, prompt) => {
      const before = adapter.calls.length
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(prompt) }))
      await agent.whenIdle()
      const events = await agent.session.readEvents()
      assert.equal(events.at(-1)?.data?.reason?.kind, 'completed', 'scripted turn completes: ' + JSON.stringify(events.at(-1)?.data?.reason))
      return { catalogs: adapter.catalogs.slice(before), calls: adapter.calls.slice(before) }
    }

    // CUA stays live for other sessions: a standard Agent is offered its program tool.
    const standard = await ctx.agents.create({
      sessionId: 'cua-standard',
      meta: { agentPreset: 'standard', cwd: path.join(root, 'standard-workspace') },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    const standardTools = ctx.tools.getAll(standard.agent).map(tool => tool.name)
    assert.ok(standardTools.includes('cua_run_code'), 'standard keeps cua_run_code: ' + JSON.stringify(standardTools))
    assert.ok(!standardTools.includes('cua'), 'standard gets the program form, not raw cua: ' + JSON.stringify(standardTools))
    adapter.plan.push(say('standard-ok'))
    const standardTurn = await send(standard.agent, 'hello')
    assert.deepEqual([...standardTurn.catalogs[0]].sort(), [...standardTools].sort(),
      'standard model catalog matches its scoped view: ' + JSON.stringify(standardTurn.catalogs[0]) + ' vs ' + JSON.stringify(standardTools))

    // FreeHand created directly under the preset.
    const directWorkspace = path.join(root, 'direct-workspace')
    fs.mkdirSync(directWorkspace, { recursive: true })
    const direct = await ctx.agents.create({
      sessionId: 'cua-direct-freehand',
      meta: { agentPreset: 'freehand', cwd: directWorkspace },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    const directTools = ctx.tools.getAll(direct.agent).map(tool => tool.name)
    adapter.plan.push(bashCall('echo CUA-ISOLATED-BASH'), say('direct-ok'))
    const directTurn = await send(direct.agent, 'run a command')
    assert.deepEqual(directTools, ['bash'], 'direct FreeHand scoped view exposes exactly bash: ' + JSON.stringify(directTools))
    assert.deepEqual(directTurn.catalogs[0], ['bash'], 'direct FreeHand model catalog exposes exactly bash: ' + JSON.stringify(directTurn.catalogs[0]))
    const result = directTurn.calls.at(-1).messages.find(message => message.role === 'tool')
    assert.ok(JSON.stringify(result).includes('CUA-ISOLATED-BASH'), 'real bash still ran in FreeHand: ' + JSON.stringify(result))

    // Real user path: blank standard session switched to FreeHand via the native selector.
    const switchedWorkspace = path.join(root, 'switched-workspace')
    fs.mkdirSync(switchedWorkspace, { recursive: true })
    const switched = await ctx.agents.create({
      sessionId: 'cua-standard-blank',
      meta: { agentPreset: 'standard', cwd: switchedWorkspace },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    assert.ok(ctx.tools.getAll(switched.agent).map(tool => tool.name).includes('cua_run_code'),
      'before switching, the standard Agent sees cua_run_code')
    assert.equal(await ctx.agentPresets.select(switched.agent, 'freehand'), 'freehand')
    const switchedTools = ctx.tools.getAll(switched.agent).map(tool => tool.name)
    adapter.plan.push(say('switched-ok'))
    const switchedTurn = await send(switched.agent, 'hello after switching')
    assert.deepEqual(switchedTools, ['bash'], 'switched FreeHand scoped view exposes exactly bash: ' + JSON.stringify(switchedTools))
    assert.deepEqual(switchedTurn.catalogs[0], ['bash'], 'switched FreeHand model catalog exposes exactly bash: ' + JSON.stringify(switchedTurn.catalogs[0]))
    assert.equal(nativeChannelCalls, 0, 'the test never started a native CUA helper')
    console.log('PASS CUA enabled: standard keeps cua_run_code; direct and switched FreeHand expose only bash; no native helper')
    await cuaFiber.dispose()
  } finally {
    try { await ctx.fiber.dispose() } catch { /* best effort */ }
    const realRoot = fs.realpathSync(root)
    if (path.dirname(realRoot) !== fs.realpathSync(os.tmpdir()) || !/^dsh-freehand-cua-[A-Za-z0-9]{6}$/.test(path.basename(realRoot))) {
      throw Error('unexpected test directory: ' + realRoot)
    }
    fs.rmSync(realRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, error => console.error(error))
