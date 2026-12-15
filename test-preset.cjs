'use strict'
// Checks the FreeHand preset declaration and the composition it really produces: the prompt matches
// the original, a session bound to this preset gets exactly one tool (`bash`) over its own Bash
// executor, no compaction backend is mounted, and nothing leaks into the Host or other presets.
//
// The composition is built through the production path — the real preset registry, the real Loader
// with the `cordis:group` builtin, and the Host's own win32 rows (`pwsh-sandbox` + `tool-pwsh`) —
// because that is the only way the `isolate` realm and the inherited-tool mask are actually
// exercised. The model is a scripted stand-in; bash is the real Git for Windows bash.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const load = name => require(require.resolve('@deepseek-ai/' + name, { paths: [process.env.DSH_INSTALL_DIR] }))
const dsh = name => load('dsh-' + name)
const { Context } = load('cordis')
// `yaml` is a Dependency of the installed Harness, not an @deepseek-ai package.
const YAML = require(require.resolve('yaml', { paths: [process.env.DSH_INSTALL_DIR] }))
const { LlmAdapter, createUserMessage } = dsh('llm')

const text = value => [{ type: 'text', text: value }]
const here = __dirname
const bundleDir = path.join(here, 'bundle')
// The patch names this package for its own rows; a subpath request resolves the installed copy.
const PACKAGE = JSON.parse(fs.readFileSync(path.join(bundleDir, 'package.json'), 'utf8')).name
const upstream = path.join(here, '..', 'FreeHand', 'src', 'freehand', 'prompt.md')

/** Records the tool catalog and the tool results the model would receive. */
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

const bashCall = command => ({
  blocks: [{ type: 'tool-call', id: 'call-' + Math.random().toString(36).slice(2, 10), name: 'bash', arguments: JSON.stringify({ command, description: 'Probe the preset shell' }) }],
})
const say = value => ({ blocks: [{ type: 'text', text: value }] })

const readDeclaration = () => {
  const patch = YAML.parse(fs.readFileSync(path.join(bundleDir, 'cordis.patch.yml'), 'utf8'))
  const rows = patch.flatMap(layer => layer.insert ?? [])
  const preset = rows.find(row => row.id === 'preset-freehand')
  assert.ok(preset, 'the patch inserts the preset row')
  assert.equal(preset.name, '@deepseek-ai/dsh-agent-preset')
  return preset.config
}

/** Mount one @deepseek-ai/dsh-* plugin, accepting the module's default or named export. */
async function mount(ctx, name, config = {}) {
  const mod = dsh(name)
  await ctx.plugin(mod.default ?? mod, config)
}

/**
 * Resolve the patch's own-package row names the way an installed bundle does. A row such as
 * `@local/dsh-freehand-preset/tools-only.cjs` is a subpath of this package, so the installed copy
 * resolves it from the profile; here the same file is addressed directly because the test mounts
 * the tree outside any profile resolution. Without this the test would fail on a specifier that
 * works in the real installation.
 */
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
  const config = readDeclaration()
  assert.equal(config.id, 'freehand')
  const rows = config.plugins
  const byId = id => rows.filter(row => row.id === id)

  // 1. Declaration shape: the Bash executor lives in its own `shell` realm, next to its tool.
  const shellGroup = byId('freehand-shell')
  assert.equal(shellGroup.length, 1, 'the preset declares one shell group')
  assert.equal(shellGroup[0].name, 'cordis:group')
  assert.equal(shellGroup[0].group, true)
  assert.deepEqual(shellGroup[0].isolate, { shell: true }, 'the group isolates ctx.shell for this preset only')
  const inner = shellGroup[0].config
  assert.deepEqual(inner.map(row => row.id), ['bash-sandbox', 'tool-bash'],
    'the group mounts the sandboxed Bash executor and the bash tool')
  assert.deepEqual(inner.map(row => row.name), [PACKAGE + '/bash-login.cjs', '@deepseek-ai/dsh-tool-bash'],
    'the local rows are subpaths of this package, which resolves from the installed copy')
  // The executor must be the confining one: `dsh-bash-local` would run unconfined on every platform.
  assert.ok(!inner.some(row => row.name === '@deepseek-ai/dsh-bash-local'),
    'the preset must not fall back to the unconfined executor')
  // The local row is a subclass, and it must extend the SANDBOX executor rather than replace it.
  const loginSource = fs.readFileSync(path.join(bundleDir, 'bash-login.cjs'), 'utf8')
  assert.match(loginSource, /extends SandboxBashExecutor/,
    'the login-shell executor must extend the confining executor')
  assert.ok(!/dsh-bash-local/.test(loginSource), 'it must not degrade to the unconfined executor')

  // 2. Exactly one model-facing tool, and no compaction backend.
  const toolRows = rows.filter(row => /^tool-/.test(row.id))
  assert.deepEqual(toolRows.map(row => row.id), [], 'no tool rows sit at the top level of the preset')
  assert.ok(!rows.some(row => /compaction|compact/.test(row.id) || /compaction|compact/.test(row.name)),
    'the preset must not mount a compaction backend')
  assert.deepEqual(byId('freehand-context').map(row => row.name), [PACKAGE + '/plugin.cjs'])
  assert.deepEqual(byId('freehand-tools-only').map(row => row.name), [PACKAGE + '/tools-only.cjs'])

  // 3. The prompt is the upstream prompt with only the two documented substitutions.
  // Line endings are the checkout's business; the words are what must match.
  const original = fs.readFileSync(upstream, 'utf8').replace(/\r\n/g, '\n').trim()
  const persona = rows.find(row => row.id === 'persona').config
  assert.equal(persona.prefix.replace(/\{\{(\w+)\}\}/g, '{$1}'), original,
    'the preset prompt must be the original prompt verbatim')
  assert.equal(persona.complete, true, 'the original prompt is the whole system prompt')
  assert.equal(persona.includeRuntimeContext, false)

  // 4. The declared composition really produces one tool over the preset's own bash.
  const root = fs.mkdtempSync(path.join(here, 'test-run-'))
  const ctx = new Context()
  // The launcher's resolution base: preset rows resolve `@deepseek-ai/*` from the installation.
  ctx.baseUrl = pathToFileURL(path.join(process.env.DSH_INSTALL_DIR, 'index.js')).href
  try {
    for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
      'tools', 'tool-registry-native', 'agent', 'session-persistence-jsonl', 'agent-loop', 'llm-retry', 'token-meter']) {
      await mount(ctx, name, name === 'session-persistence-jsonl' ? { root, compression: 'none' } : {})
    }
    for (const name of ['fs-local', 'working-directory', 'subprocess-local', 'shell-env']) await mount(ctx, name)
    await mount(ctx, 'sandbox-local')
    // The Desktop permission boundary, spelled out so the test states what it measures.
    await mount(ctx, 'sandbox-policy', { mode: 'danger-full-access', workspaceRoot: root })
    // The Host's own win32 rows. On POSIX the same rows are `bash-sandbox` + `tool-bash`.
    await mount(ctx, 'pwsh-sandbox')
    await mount(ctx, 'tool-pwsh')
    assert.deepEqual(ctx.tools.getAll().map(tool => tool.name), ['pwsh'], 'the Host fallback shell tool is mounted')

    // The production mount path: the Loader owns the entry tree, the registry owns the revision.
    const Loader = load('cordis-plugin-loader').default
    await ctx.plugin(Loader, {})
    ctx.loader.builtins.group = load('cordis-plugin-group').default
    await mount(ctx, 'agent-preset-registry', { default: 'freehand' })
    // The transcript root is the one thing the test must redirect: the installed default is the
    // user's own `$DSH_HOME/freehand`, and a test may never write there.
    const transcriptRoot = path.join(root, 'freehand')
    await ctx.agentPresets.register({
      id: 'freehand',
      name: 'FreeHand',
      order: 6,
      plugins: installedRows(rows).map(row => row.id === 'freehand-context'
        ? { ...row, config: { ...row.config, root: transcriptRoot } }
        : row),
    })
    const listed = await ctx.agentPresets.list()
    assert.equal(listed.find(row => row.id === 'freehand')?.broken, undefined,
      'the preset declaration mounts without a broken row: ' + JSON.stringify(listed))

    const adapter = new Scripted()
    ctx.llm.registerAdapter(['scripted'], adapter)
    const handle = await ctx.agents.create({
      sessionId: 'preset-test',
      meta: { agentPreset: 'freehand' },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    assert.equal(ctx.agentPresets.composedPreset(handle.agent.ctx), 'freehand', 'the Agent joined the preset')
    // The preset's own executor, not the Host's PowerShell one.
    const shell = ctx.agentPresets.serviceFor(handle.agent, 'shell')
    assert.deepEqual(shell?.program, { dialect: 'bash', executable: 'bash' },
      'the preset session runs the bash executor')
    assert.equal(typeof shell?.sandboxMode, 'string', 'the executor is the sandboxing one')

    const run = async (command) => {
      adapter.plan.push(bashCall(command), say('done'))
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(command) }))
      await handle.agent.whenIdle()
      const events = await handle.agent.session.readEvents()
      return events.filter(event => event.type === 'tool/result').at(-1)?.data?.message
    }
    const output = message => message.content.map(block => block.text ?? '').join('')
    const session = handle.agent.session

    // The model sees exactly `bash`, and real Git Bash runs the command in the session workspace.
    const hello = await run('echo HELLO-FROM-BASH')
    assert.deepEqual(adapter.catalogs[0], ['bash'], 'the model sees exactly the bash tool')
    assert.equal(output(hello).trim(), 'HELLO-FROM-BASH', 'real bash ran the command: ' + output(hello))
    assert.ok(!/signal pipe|fatal error/i.test(output(hello)), 'bash started cleanly under the Host composition')
    const pwd = await run('pwd')
    assert.match(output(pwd), /\//, 'pwd reports a POSIX path from Git Bash: ' + output(pwd))

    // The original runs `bash -lc`; this preset must too, and nothing else about the contract moves.
    const login = await run('shopt -q login_shell && echo LOGIN || echo NOLOGIN')
    assert.equal(output(login).trim(), 'LOGIN',
      'the command runs in a login shell, as the original runs it: ' + output(login))
    // Quoting survives verbatim: the command is one argv element, never re-parsed by a second shell.
    const quoting = await run(`printf '%s|' "a b" 'c"d' '$HOME' \`echo BACKTICK\``)
    assert.equal(output(quoting).trim(), `a b|c"d|$HOME|BACKTICK|`,
      'quotes, $ and backticks reach bash unchanged: ' + output(quoting))
    // Working directory is still the session workspace, and a failure is still reported, not thrown.
    const cwd = await run('pwd')
    assert.equal(output(cwd).trim(), output(pwd).trim(), 'the working directory is unchanged by -lc')
    const failed = await run('exit 7')
    assert.match(output(failed), /\[exit code: 7\]/, 'the exit code still reaches the model: ' + output(failed))
    // The prompt names this session's own transcript file and keeps the original wording.
    const system = adapter.messages[0].content[0].text
    assert.ok(system.startsWith('You are a coding agent.'), 'the model receives the original prompt')
    assert.ok(system.includes(path.join('freehand', Buffer.from(session.header.id, 'utf8').toString('hex'), 'transcript.json')),
      'the prompt names this session\'s transcript file')

    // The Host's own tool catalog is untouched, and a tool the Host registers later stays hidden.
    await mount(ctx, 'tool-todo', { allowParallelInProgress: true })
    assert.deepEqual(ctx.tools.getAll().map(tool => tool.name), ['pwsh', 'todo_write'],
      'the Host keeps its own tools')
    await run('echo AGAIN')
    assert.deepEqual(adapter.catalogs.at(-1), ['bash'],
      'a tool the Host registers after the preset mounted is still hidden from this preset')

    // A session under another preset keeps the Host catalog: the mask is scope-bound.
    const other = await ctx.agents.create({
      sessionId: 'preset-other',
      meta: { agentPreset: 'standard' },
      agentOptions: { provider: 'scripted', model: 'model-a' },
    })
    adapter.plan.push(say('hello there'))
    other.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('hello there') }))
    await other.agent.whenIdle()
    assert.deepEqual(adapter.catalogs.at(-1), ['pwsh', 'todo_write'],
      'a session under another preset keeps the Host tool catalog')

    // 5. Disposing the bundle lifts its own interception. Mounted here directly rather than through
    // the registry, because the registry keeps a revision alive while an Agent holds it; this checks
    // the bundle's own lifecycle, which is what a disable/uninstall does.
    const { plugin: bundlePlugin } = require('./bundle/context.cjs')
    const { create: createTranscript } = require('./bundle/transcript.cjs')
    const bundleSession = 'bundle-dispose'
    const bundleStore = createTranscript(path.join(root, 'freehand'))
    const bundleAgent = await ctx.agents.create({
      sessionId: bundleSession,
      agentOptions: { provider: 'scripted', model: 'model-a' },
    })
    // The persona names both variables; stand-ins keep prompt assembly valid for this row.
    ctx.systemPrompt.variable('image_part', () => '<stand-in>')
    ctx.systemPrompt.variable('transcript_path', () => '<stand-in>')
    const bundleFiber = ctx.plugin(bundlePlugin({
      isAgentLoopRequest: dsh('llm').isAgentLoopRequest,
      sessions: new Set([bundleSession]),
      resolve: () => bundleAgent.agent.session,
      store: bundleStore,
    }))
    await bundleFiber
    const sayOnce = async (value) => {
      adapter.plan.push(say(value))
      bundleAgent.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(value) }))
      await bundleAgent.agent.whenIdle()
      return adapter.messages
    }
    // With the bundle live, the export happens before the request.
    await sayOnce('while mounted')
    assert.ok(fs.existsSync(bundleStore.file(bundleSession)), 'the mounted bundle exports the transcript')
    await bundleFiber.dispose()
    fs.rmSync(bundleStore.dir(bundleSession), { recursive: true, force: true })
    const afterDispose = await sayOnce('after dispose')
    assert.equal(afterDispose.at(-1).content[0].text, 'after dispose', 'no expansion once the bundle is disposed')
    assert.ok(!fs.existsSync(bundleStore.dir(bundleSession)), 'a disposed bundle exports nothing')
  } finally {
    await ctx.fiber.dispose()
    if (path.dirname(root) !== here || !/^test-run-[a-zA-Z0-9]{6}$/.test(path.basename(root))) throw Error('unexpected test directory')
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }

  console.log('PASS preset declaration, prompt drift, single bash tool over the sandboxed executor, no compaction, scope isolation')
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, error => console.error(error))
