'use strict'
// Shared scaffolding for the root offline tests. Not part of the bundle.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const bundleDir = path.join(__dirname, 'bundle')
const load = name => require(require.resolve('@deepseek-ai/' + name, { paths: [process.env.DSH_INSTALL_DIR] }))
const dsh = name => load('dsh-' + name)
const { LlmAdapter } = dsh('llm')

const readDeclaration = () => {
  const YAML = require(require.resolve('yaml', { paths: [process.env.DSH_INSTALL_DIR] }))
  const patch = YAML.parse(fs.readFileSync(path.join(bundleDir, 'cordis.patch.yml'), 'utf8'))
  const rows = patch.flatMap(layer => layer.insert ?? [])
  const preset = rows.find(row => row.id === 'preset-freehand')
  assert.ok(preset, 'the bundle patch declares the FreeHand preset row')
  assert.equal(preset.name, '@deepseek-ai/dsh-agent-preset')
  return preset.config
}

function installedRows(rows) {
  const PACKAGE = JSON.parse(fs.readFileSync(path.join(bundleDir, 'package.json'), 'utf8')).name
  return rows.map(row => ({
    ...row,
    ...typeof row.name === 'string' && row.name.startsWith(PACKAGE + '/')
      ? { name: path.join(bundleDir, row.name.slice(PACKAGE.length + 1)) }
      : {},
    ...Array.isArray(row.config) ? { config: installedRows(row.config) } : {},
  }))
}

/** Records the tool catalog and the messages the model would receive. */
class Scripted extends LlmAdapter {
  constructor() {
    super()
    this.name = 'scripted'
    this.plan = []
    this.catalogs = []
    this.messages = []
  }
  providerInfo(provider) { return { id: provider, name: 'scripted' } }
  providerRetryPolicy() { return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } }
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 } } }
  async *stream(options) {
    this.catalogs.push((options.tools ?? []).map(tool => tool.name))
    this.messages = options.messages
    const step = this.plan.shift()
    if (!step) throw Error('scripted plan ran out after ' + this.catalogs.length + ' calls')
    for (const block of step.blocks) {
      yield { type: 'block-start', index: 0, blockType: block.type }
      yield { type: 'block-end', index: 0, block }
    }
    yield { type: 'finish', reason: { kind: step.blocks.some(block => block.type === 'tool-call') ? 'tool-calls' : 'stop' } }
  }
}

async function mountSettings(ctx, root, withPlugin = true) {
  for (const [name, config] of [['storage', {}], ['storage-json', { root: path.join(root, 'settings') }],
    ['storage-domain', { backend: 'json' }]]) {
    const mod = dsh(name)
    await ctx.plugin(mod.default ?? mod, config)
  }
  if (withPlugin) await ctx.plugin(require('./bundle/settings.cjs'))
}
module.exports = { load, dsh, readDeclaration, installedRows, Scripted, mountSettings }
