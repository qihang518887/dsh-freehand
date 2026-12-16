'use strict'
// Regression: a real user creates a blank `standard` session and switches it to FreeHand through
// the native preset selector. FreeHand must then own that session: its editable transcript exists
// before the first downstream request, a random memory written silently by Bash reaches the next
// downstream request, and after Bash deletes the memory it no longer reaches downstream.
//
// Positive control: a session created directly under FreeHand runs the same three turns.
// The model is a scripted adapter and Bash is the real Git for Windows bash. Everything lives in
// an isolated OS temp directory with a synthetic DSH_HOME; no profile, log or real model is used.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')

const here = __dirname
const bundleDir = path.join(here, 'bundle')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-freehand-m4-'))
// Redirect the bundle's fallback home before it is loaded; the transcript root is also explicit.
process.env.DSH_HOME = path.join(root, 'home')

const load = name => require(require.resolve('@deepseek-ai/' + name, { paths: [process.env.DSH_INSTALL_DIR] }))
const dsh = name => load('dsh-' + name)
const { Context } = load('cordis')
const YAML = require(require.resolve('yaml', { paths: [process.env.DSH_INSTALL_DIR] }))
const { LlmAdapter, createUserMessage } = dsh('llm')
const PACKAGE = JSON.parse(fs.readFileSync(path.join(bundleDir, 'package.json'), 'utf8')).name

const text = value => [{ type: 'text', text: value }]
const bashCall = (command, description) => ({
  blocks: [{ type: 'tool-call', id: 'call-' + randomUUID().slice(0, 8), name: 'bash', arguments: JSON.stringify({ command, description }) }],
})
const say = value => ({ blocks: [{ type: 'text', text: value }] })

// The Bash write runs in the session workspace (where the side file proves it), then enters the
// transcript directory the prompt named. It generates its own random memory, stores it in the side
// file for the test to read, and inserts it as a user item in transcript.json. Neither the command
// text nor stdout carries the random value, so a downstream request can only contain it by adopting
// the edited file.
const WRITE_MEMORY = [
  'set -eu',
  'token=M4-$(od -An -N6 -tx1 /dev/urandom | tr -d " \\n")',
  'printf "%s" "$token" > .m4-memory-token',
  'cd __TRANSCRIPT_DIR__',
  'awk -v tok="$token" \'',
  '  /^ \\]$/ {',
  '    if (prev != "") print prev ","',
  '    print "  {\\"role\\":\\"user\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"m4-memory:" tok "\\"}]}"',
  '    print; prev = ""; next',
  '  }',
  '  { if (prev != "") print prev; prev = $0 }',
  '  END { if (prev != "") print prev }',
  '\' transcript.json > transcript.json.m4 && mv transcript.json.m4 transcript.json',
].join('\n')
// Deleting by the fixed label never puts the random value in a command or in stdout. Only a real
// exported item line matches; a tool-call line whose command text mentions the label does not.
// The line before the memory already carries its own comma (the export puts commas at line ends),
// so it is printed unchanged and the next surviving item follows it.
const DELETE_MEMORY = [
  'set -eu',
  'cd __TRANSCRIPT_DIR__',
  'awk \'',
  '  /^  \\{"id":"[^"]+","role":"user","content":\\[\\{"type":"text","text":"m4-memory:/ { if (prev != "") print prev; prev = ""; next }',
  '  { if (prev != "") print prev; prev = $0 }',
  '  END { if (prev != "") print prev }',
  '\' transcript.json > transcript.json.m4 && mv transcript.json.m4 transcript.json',
].join('\n')
const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'"

/** Records the tool catalog, downstream messages, and whether the transcript already exists. */
class Scripted extends LlmAdapter {
  constructor() {
    super()
    this.name = 'scripted'
    this.plan = []
    this.calls = []
    this.probe = () => false
  }
  providerInfo(provider) { return { id: provider, name: 'scripted' } }
  providerRetryPolicy() { return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } }
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 } } }
  async *stream(options) {
    this.calls.push({ tools: (options.tools ?? []).map(tool => tool.name), messages: options.messages, fileExisted: this.probe() })
    const step = this.plan.shift()
    if (!step) throw Error('scripted plan ran out after ' + this.calls.length + ' calls')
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

/** Resolve the bundle's own subpath rows the way an installed package does (same as test-preset). */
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
  let adapter
  try {
    // The same minimal Host composition as test-preset.cjs: real desktop modules, win32 rows.
    for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
      'tools', 'tool-registry-native', 'agent', 'session-persistence-jsonl', 'agent-loop', 'llm-retry', 'token-meter']) {
      await mount(name, name === 'session-persistence-jsonl' ? { root: path.join(root, 'sessions'), compression: 'none' } : {})
    }
    for (const name of ['fs-local', 'working-directory', 'subprocess-local', 'shell-env']) await mount(name)
    await mount('sandbox-local')
    // Desktop permission boundary under test: Windows supports Bash only with full access.
    await mount('sandbox-policy', { mode: 'danger-full-access', workspaceRoot: root })
    await mount('pwsh-sandbox')
    await mount('tool-pwsh')
    await mount('tool-todo', { allowParallelInProgress: true })

    const Loader = load('cordis-plugin-loader').default
    await ctx.plugin(Loader, {})
    ctx.loader.builtins.group = load('cordis-plugin-group').default
    await mount('agent-preset-registry', { default: 'standard' })

    // A small synthetic `standard`: the real roster member is huge and irrelevant to this defect.
    // Its model-facing tool catalog still comes from the Host rows plus its own persona.
    await ctx.agentPresets.register({
      id: 'standard',
      name: 'Standard',
      order: 1,
      plugins: [
        { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a synthetic standard agent.' } },
      ],
    })

    // The real FreeHand declaration from bundle/cordis.patch.yml, with only the transcript root
    // redirected into the isolated temp directory so nothing can reach a real profile.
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

    adapter = new Scripted()
    ctx.llm.registerAdapter(['scripted'], adapter)

    // The bundle's own path computation; `path()` creates nothing, so only FreeHand can make the file.
    const store = require('./bundle/transcript.cjs').create(transcriptRoot)
    const transcriptOf = id => path.join(store.path(id), 'transcript.json')

    const send = async (agent, prompt) => {
      const before = adapter.calls.length
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(prompt) }))
      await agent.whenIdle()
      const events = await agent.session.readEvents()
      const end = events.at(-1)
      assert.equal(end?.data?.reason?.kind, 'completed', 'scripted turn should complete: ' + JSON.stringify(end?.data?.reason))
      return { calls: adapter.calls.slice(before), events }
    }

    const carriesMemory = (messages, token = memory) => messages.some(m => m.role === 'user'
      && m.content.some(block => block.type === 'text' && block.text.includes(token)))

    let memory
    /** Run store -> recall -> forget against a session that is supposed to be FreeHand. */
    const exercise = async (label, agent, workspace) => {
      const file = transcriptOf(agent.session.id)
      const namedDir = () => {
        const prompt = adapter.calls.at(-1).messages[0].content[0].text
        const match = /Your editable context is stored in (.+?)\. The framework writes it/.exec(prompt)
        assert.ok(match, `${label}: the system prompt names the editable transcript`)
        return path.dirname(match[1]).replace(/\\/g, '/')
      }
      adapter.probe = () => fs.existsSync(file)

      // Turn 1: the model asks Bash to store a random memory in the editable transcript.
      // The directory is the one the prompt names, which must be this session's redirected file.
      const writeCommand = WRITE_MEMORY.replace('__TRANSCRIPT_DIR__', shellQuote(path.dirname(file).replace(/\\/g, '/')))
      adapter.plan.push(bashCall(writeCommand, 'Store a synthetic memory in the editable transcript'), say('stored'))
      const first = await send(agent, 'Store one synthetic memory for the next turn.')
      assert.equal(first.calls.length, 2, `${label}: the tool turn issues two downstream requests`)
      assert.equal(namedDir(), path.dirname(file).replace(/\\/g, '/'),
        `${label}: the prompt names exactly this session's transcript directory`)
      const deleteCommand = DELETE_MEMORY.replace('__TRANSCRIPT_DIR__', shellQuote(path.dirname(file).replace(/\\/g, '/')))
      assert.deepEqual(first.calls[0].tools, ['bash'],
        `${label}: FreeHand's first request must expose only bash, got ${JSON.stringify(first.calls[0].tools)}`)
      assert.ok(first.calls[0].fileExisted,
        `${label}: transcript file must exist before the first downstream request: ${file}`)
      assert.ok(fs.existsSync(file), `${label}: transcript file is missing after the first turn: ${file}`)

      // The edited file is the only possible source: Bash's own result and the test command never
      // contain the random value, and a user item carrying it exists only in transcript.json.
      memory = fs.existsSync(path.join(workspace, '.m4-memory-token'))
        ? fs.readFileSync(path.join(workspace, '.m4-memory-token'), 'utf8').trim()
        : undefined
      assert.ok(memory && /^M4-[0-9a-f]{12}$/.test(memory),
        `${label}: Bash must have generated the random memory; transcript file present=${fs.existsSync(file)}`)
      const next = first.calls[1].messages
      const toolMessage = next.find(m => m.role === 'tool')
      assert.ok(toolMessage, `${label}: the second downstream request carries the Bash tool result`)
      assert.ok(!JSON.stringify(toolMessage).includes(memory),
        `${label}: Bash must not echo the random memory into its tool result`)
      const assistantArgs = next.filter(m => m.role === 'assistant').flatMap(m => m.content)
        .filter(block => block.type === 'tool-call').map(block => String(block.arguments)).join('\n')
      assert.ok(!assistantArgs.includes(memory),
        `${label}: the test command itself must not carry the random memory, so delivery can only come from the edited file`)
      assert.ok(fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(memory),
        `${label}: Bash wrote the memory into transcript.json at the path the prompt named`)
      assert.ok(carriesMemory(next),
        `${label}: the next downstream request after the Bash write must carry the random memory; messages=${JSON.stringify(next.map(m => m.role))}`)

      // Turn 2: the memory stays in the expanded history for a later downstream request.
      adapter.plan.push(say('recall-ok'))
      const second = await send(agent, 'Recall the stored memory.')
      assert.equal(second.calls.length, 1)
      assert.ok(carriesMemory(second.calls[0].messages), `${label}: later downstream requests keep the stored memory`)

      // Turn 3: the model asks Bash to delete the memory by its fixed label, then answers.
      adapter.plan.push(bashCall(deleteCommand, 'Delete the synthetic memory from the editable transcript'), say('forgotten'))
      const third = await send(agent, 'Delete the stored memory.')
      assert.equal(third.calls.length, 2, `${label}: the deletion turn issues two downstream requests`)
      const afterDelete = third.calls[1].messages
      assert.ok(!JSON.stringify(afterDelete).includes(memory),
        `${label}: the deleted memory must not reach the next downstream request`)
      assert.ok(!fs.readFileSync(file, 'utf8').includes(memory),
        `${label}: the deleted memory is gone from transcript.json`)
      assert.deepEqual(third.calls[1].tools, ['bash'], `${label}: the catalog stays exactly bash`)
    }

    // ---- Positive control: created directly under FreeHand. ----
    const directWorkspace = path.join(root, 'direct-workspace')
    fs.mkdirSync(directWorkspace, { recursive: true })
    const direct = await ctx.agents.create({
      sessionId: 'm4-direct-freehand',
      meta: { agentPreset: 'freehand', cwd: directWorkspace },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    assert.equal(ctx.agentPresets.composedPreset(direct.agent.ctx), 'freehand')
    assert.deepEqual(ctx.tools.getAll(direct.agent).map(tool => tool.name), ['bash'],
      'direct FreeHand: its scoped tool view must offer only bash')
    await exercise('direct FreeHand', direct.agent, directWorkspace)
    console.log('PASS direct FreeHand control: file before first request, Bash-written memory delivered, deletion propagated')

    // ---- Regression: real user flow, blank standard session switched by native select(). ----
    const switchedWorkspace = path.join(root, 'switched-workspace')
    fs.mkdirSync(switchedWorkspace, { recursive: true })
    const switched = await ctx.agents.create({
      sessionId: 'm4-standard-blank',
      meta: { agentPreset: 'standard', cwd: switchedWorkspace },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    assert.equal(ctx.agentPresets.composedPreset(switched.agent.ctx), 'standard')
    assert.equal(ctx.agentPresets.presetForSession(switched.agent.session), 'standard')
    // Blank: no turn has started yet, so the user can still pick another preset.
    assert.equal(ctx.agents.turnBoundaryOf(switched.agent.session).lastTurn, 0)
    assert.deepEqual(ctx.tools.getAll(switched.agent).map(tool => tool.name), ['pwsh', 'todo_write'],
      'before the switch the blank standard session sees the Host fallback tools')

    const selected = await ctx.agentPresets.select(switched.agent, 'freehand')
    assert.equal(selected, 'freehand', 'native select reports FreeHand')
    assert.equal(ctx.agentPresets.composedPreset(switched.agent.ctx), 'freehand', 'the live Agent joined FreeHand')
    assert.equal(ctx.agentPresets.presetForSession(switched.agent.session), 'freehand', 'the selection was recorded')
    assert.equal(switched.agent.session.header.agentPreset, 'standard', 'the creation header keeps its historical value')

    // Scope hygiene for the switched session: FreeHand's mask applies to this Agent's view only.
    assert.deepEqual(ctx.tools.getAll(switched.agent).map(tool => tool.name), ['bash'],
      'after switching, the same Agent\'s scoped tool view must offer only bash (no pwsh/todo_write leak)')
    assert.deepEqual(ctx.tools.getAll().map(tool => tool.name), ['pwsh', 'todo_write'],
      'the Host unscoped view keeps its own tools after the switch')

    await exercise('standard->select(freehand)', switched.agent, switchedWorkspace)
    console.log('PASS standard blank session switched with native select: transcript ownership follows the selected preset')

    // ---- Isolation: switching away stops FreeHand; other sessions and resume stay correct. ----
    const switchedMemory = memory
    assert.notEqual(switchedMemory, undefined, 'the switched session stored its random memory')
    // A second blank standard session is unrelated to the switched one: it must keep its own catalog.
    const bystander = await ctx.agents.create({
      sessionId: 'm4-standard-bystander',
      meta: { agentPreset: 'standard', cwd: path.join(root, 'bystander-workspace') },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    assert.deepEqual(ctx.tools.getAll(bystander.agent).map(tool => tool.name), ['pwsh', 'todo_write'],
      'an unrelated standard session keeps the Host catalog')

    // Switch the blank bystander into FreeHand, then back to standard before its first turn.
    assert.equal(await ctx.agentPresets.select(bystander.agent, 'freehand'), 'freehand')
    assert.deepEqual(ctx.tools.getAll(bystander.agent).map(tool => tool.name), ['bash'])
    assert.equal(await ctx.agentPresets.select(bystander.agent, 'standard'), 'standard')
    assert.equal(ctx.agentPresets.presetForSession(bystander.agent.session), 'standard')
    assert.deepEqual(ctx.tools.getAll(bystander.agent).map(tool => tool.name), ['pwsh', 'todo_write'],
      'switching a blank session back to standard restores the Host catalog')
    // Its first turn under standard must neither create a FreeHand transcript nor be expanded as FreeHand.
    adapter.plan.push(say('bystander-ok'))
    const bystanderBefore = adapter.calls.length
    bystander.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('plain standard turn') }))
    await bystander.agent.whenIdle()
    assert.equal(adapter.calls.length, bystanderBefore + 1)
    assert.ok(!fs.existsSync(transcriptOf(bystander.agent.session.id)),
      'a session switched out to standard gets no FreeHand transcript')
    assert.ok(!adapter.calls.at(-1).messages.some(m => JSON.stringify(m).includes('[FreeHand history:')),
      'a session switched out is never expanded by FreeHand')

    // A second FreeHand-owned session has its own transcript; edits in one never appear in the other.
    const other = await ctx.agents.create({
      sessionId: 'm4-direct-freehand-2',
      meta: { agentPreset: 'freehand', cwd: directWorkspace },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    await exercise('second direct FreeHand', other.agent, directWorkspace)
    const otherMemory = memory
    assert.notEqual(otherMemory, undefined)
    assert.ok(!fs.readFileSync(transcriptOf(switched.agent.session.id), 'utf8').includes(otherMemory),
      'a different FreeHand session\'s memory never appears in the switched session\'s transcript')
    assert.ok(fs.existsSync(transcriptOf(other.agent.session.id)), 'the second FreeHand session owns its own file')

    // Resume the switched session from its persisted log: the recorded selection (freehand) is the
    // effective preset even though its creation header still says standard.
    const switchedId = switched.agent.session.id
    await switched.dispose()
    assert.equal(ctx.sessions.get(switchedId), undefined, 'the switched session was disposed for resume')
    const resumed = await ctx.agents.resume({
      resumeSessionId: switchedId,
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    assert.equal(resumed.agent.session.header.agentPreset, 'standard', 'resume keeps the original creation header')
    assert.equal(ctx.agentPresets.presetForSession(resumed.agent.session), 'freehand',
      'resume rebuilds the effective preset from the logged native selection')
    assert.deepEqual(ctx.tools.getAll(resumed.agent).map(tool => tool.name), ['bash'])
    adapter.plan.push(say('resumed-ok'))
    const resumedBefore = adapter.calls.length
    resumed.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('after resume') }))
    await resumed.agent.whenIdle()
    const resumedCall = adapter.calls[resumedBefore]
    assert.ok(resumedCall, 'the resumed session made one downstream request')
    // The memory was deleted before the switch; the resumed request must show the same edited
    // history (no placeholder, no resurrected memory) and keep the selection's own prompt.
    assert.ok(!carriesMemory(resumedCall.messages, switchedMemory), 'the resumed FreeHand session does not resurrect the deleted memory')
    assert.ok(!carriesMemory(resumedCall.messages, otherMemory), 'the resumed session does not see the other session\'s memory')
    assert.ok(!resumedCall.messages.some(m => JSON.stringify(m).includes('[FreeHand history:')),
      'the resumed session is expanded by FreeHand, not sent as a raw placeholder')
    assert.ok(resumedCall.messages.some(m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text === 'forgotten')),
      'the resumed session carries the original assistant history from the committed log')
    assert.ok(resumedCall.messages.some(m => m.role === 'assistant' && m.content.some(b => b.type === 'tool-call' && b.name === 'bash')),
      'the resumed session carries its original Bash tool history')
    assert.ok(resumedCall.messages[0].content[0].text.startsWith('You are a coding agent.'),
      'the resumed session uses the FreeHand system prompt')
    assert.ok(fs.existsSync(transcriptOf(switchedId)), 'the resumed FreeHand session still owns its transcript')
    console.log('PASS isolation: switched-out session leaves FreeHand, unrelated sessions untouched, resume follows the recorded preset')
    console.log('PASS test-m4 synthetic regression')
  } finally {
    try { await ctx.fiber.dispose() } catch { /* best effort */ }
    const realRoot = fs.realpathSync(root)
    if (path.dirname(realRoot) !== fs.realpathSync(os.tmpdir()) || !/^dsh-freehand-m4-[A-Za-z0-9]{6}$/.test(path.basename(realRoot))) {
      throw Error('unexpected test directory: ' + realRoot)
    }
    fs.rmSync(realRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, error => console.error(error))
