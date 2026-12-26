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

const { load, dsh, readDeclaration, installedRows, Scripted } = require('./test-helpers.cjs')
const { Context } = load('cordis')
const { createUserMessage } = dsh('llm')

const text = value => [{ type: 'text', text: value }]
const here = __dirname
const bundleDir = path.join(here, 'bundle')
// The patch names this package for its own rows; a subpath request resolves the installed copy.
const PACKAGE = JSON.parse(fs.readFileSync(path.join(bundleDir, 'package.json'), 'utf8')).name
const upstream = path.join(here, '..', 'FreeHand', 'src', 'freehand', 'prompt.md')

const bashCall = command => ({
  blocks: [{ type: 'tool-call', id: 'call-' + Math.random().toString(36).slice(2, 10), name: 'bash', arguments: JSON.stringify({ command, description: 'Probe the preset shell' }) }],
})
const say = value => ({ blocks: [{ type: 'text', text: value }] })

/** Mount one @deepseek-ai/dsh-* plugin, accepting the module's default or named export. */
async function mount(ctx, name, config = {}) {
  const mod = dsh(name)
  await ctx.plugin(mod.default ?? mod, config)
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
  assert.deepEqual(inner.map(row => row.name), [PACKAGE + '/bash-executor.cjs', '@deepseek-ai/dsh-tool-bash'])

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
  process.env.DSH_HOME = path.join(root, 'home')
  process.env.DSH_AGENTS_HOME = path.join(root, 'agents')
  delete process.env.DSH_BUNDLED_SKILL_DIR
  const project = path.join(root, 'repo', 'trusted project')
  fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true })
  fixture(root, 'repo/.agents/skills/local/SKILL.md', '---\nname: local\ndescription: outside skill\n---\nOUTSIDE')
  const unknown = path.join(root, 'other project')
  function fixture(base, file, contents) {
    fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true })
    fs.writeFileSync(path.join(base, file), contents)
  }
  fixture(process.env.DSH_HOME, 'AGENTS.md', 'GLOBAL-INSTRUCTION')
  fixture(process.env.DSH_HOME, 'skills/global/SKILL.md', '---\nname: global\ndescription: global skill\n---\nPRIVATE-BODY')
  for (const dir of [project, unknown]) {
    fixture(dir, 'AGENTS.md', 'PROJECT-INSTRUCTION')
    fixture(dir, 'CLAUDE.md', 'FALLBACK-ONLY')
    fixture(dir, '.agents/skills/local/SKILL.md', '---\nname: local\ndescription: project skill\n---\nLOCAL-BODY')
    fixture(dir, '.agents/skills/hidden/SKILL.md', '---\nname: hidden\ndescription: hidden skill\ndisable-model-invocation: true\n---\nHIDDEN')
  }
  fs.mkdirSync(path.join(project, '.dsh', 'skills'), { recursive: true })
  fs.symlinkSync(path.join(project, 'AGENTS.md'), path.join(project, '.agents', 'skills', 'notes.txt'), 'file')
  fs.symlinkSync(path.join(root, 'repo', '.agents', 'skills', 'local'), path.join(project, '.dsh', 'skills', 'escape'), 'junction')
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
    await require('./test-helpers.cjs').mountSettings(ctx, root)
    await mount(ctx, 'skill')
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
    assert.equal(byId('freehand-context')[0].config.initialContext, false)
    const transcriptRoot = path.join(root, 'freehand')
    await ctx.agentPresets.register({
      id: 'freehand',
      name: 'FreeHand',
      order: 6,
      plugins: installedRows(rows).map(row => row.id === 'freehand-context'
        ? { ...row, config: { ...row.config, root: transcriptRoot, initialContext: true, trustedProjects: [project] } }
        : row),
    })
    const listed = await ctx.agentPresets.list()
    assert.equal(listed.find(row => row.id === 'freehand')?.broken, undefined,
      'the preset declaration mounts without a broken row: ' + JSON.stringify(listed))

    const adapter = new Scripted()
    ctx.llm.registerAdapter(['scripted'], adapter)
    const handle = await ctx.agents.create({
      sessionId: 'preset-test',
      meta: { agentPreset: 'freehand', cwd: project },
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
      const reason = events.findLast(e => e.type === 'turn/end')?.data.reason
      assert.equal(reason?.kind, 'completed', JSON.stringify(reason))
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

    const probe = await run('if shopt -q login_shell; then exit 1; fi; for cmd in grep sed awk head cat git; do command -v "$cmd" >/dev/null || exit 2; done; echo READY')
    assert.equal(output(probe).trim(), 'READY', 'native non-login Bash resolves common commands: ' + output(probe))
    // Quoting survives verbatim: the command is one argv element, never re-parsed by a second shell.
    const quoting = await run(`printf '%s|' "a b" 'c"d' '$HOME' \`echo BACKTICK\``)
    assert.equal(output(quoting).trim(), `a b|c"d|$HOME|BACKTICK|`,
      'quotes, $ and backticks reach bash unchanged: ' + output(quoting))
    // Working directory is still the session workspace, and a failure is still reported, not thrown.
    const cwd = await run('pwd')
    assert.equal(output(cwd).trim(), output(pwd).trim(), 'the working directory is stable across commands')
    const failed = await run('exit 7')
    assert.match(output(failed), /\[exit code: 7\]/, 'the exit code still reaches the model: ' + output(failed))
    // The prompt names the managed shell variable; the real Bash resolves it to this session's
    // own transcript file, so the system text stays identical across sessions.
    const system = adapter.messages[0].content[0].text
    assert.ok(system.startsWith('You are a coding agent.'), 'the model receives the original prompt')
    assert.ok(system.includes('Your editable context is stored in $DSH_FREEHAND_TRANSCRIPT. The framework writes it after every turn.'),
      'the prompt names the fixed transcript variable')
    const transcript = path.join(transcriptRoot, Buffer.from(session.header.id, 'utf8').toString('hex'), 'transcript.json')
    const resolved = await run('printf \'%s\' "$DSH_FREEHAND_TRANSCRIPT"')
    assert.equal(output(resolved).trim(), transcript,
      'real Bash resolves the managed variable to this session\'s transcript file: ' + output(resolved))
    const initial = adapter.messages.filter(m => m.source.kind === 'freehand-initial-context')
    assert.equal(initial.length, 1, 'only the first step adds local context')
    const block = output(initial[0])
    assert.match(block, /GLOBAL-INSTRUCTION/)
    assert.match(block, /PROJECT-INSTRUCTION/)
    assert.match(block, /global skill/)
    assert.match(block, /project skill/)
    assert.doesNotMatch(block, /outside skill|hidden skill|PRIVATE-BODY|LOCAL-BODY|FALLBACK-ONLY/)
    assert.ok(JSON.parse(fs.readFileSync(transcript)).items.some(m => m.id === initial[0].id))
    const skillPath = block.match(/project skill \((.+)\)/)[1]
    assert.match(output(await run(`cat '${skillPath}'`)), /LOCAL-BODY/)
    const doc = JSON.parse(fs.readFileSync(transcript))
    doc.items = doc.items.filter(m => m.id !== initial[0].id)
    fs.writeFileSync(transcript, JSON.stringify(doc))
    await run('echo EDITED')
    assert.ok(!JSON.stringify(adapter.messages).includes('GLOBAL-INSTRUCTION'), 'deleted context is not reinjected')
    const guest = await ctx.agents.create({
      sessionId: 'untrusted', meta: { agentPreset: 'freehand', cwd: unknown },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    adapter.plan.push(say('done'))
    guest.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('hello') }))
    await guest.agent.whenIdle()
    const guestContext = output(adapter.messages.find(m => m.source.kind === 'freehand-initial-context'))
    assert.match(guestContext, /GLOBAL-INSTRUCTION/)
    assert.match(guestContext, /global skill/)
    assert.doesNotMatch(guestContext, /PROJECT-INSTRUCTION|project skill|FALLBACK-ONLY/)
    assert.deepEqual(adapter.catalogs.at(-1), ['bash'])
    const uiSkills = await ctx.skills.list({ scope: guest.agent, cwd: unknown })
    assert.ok(!uiSkills.some(s => s.provider === 'freehand-local'), 'no extra provider remains for UI queries')
    await guest.dispose()
    console.log('PASS initial context: trusted directory only, no parent or link, Bash skill read, editable once, guest isolated')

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
      sessionOf: id => id === bundleSession ? bundleAgent.agent.session : undefined,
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
