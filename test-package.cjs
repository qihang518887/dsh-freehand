'use strict'
// Install-time verification of the delivered archive, run against the FINAL `.tgz` only.
//
// Nothing here reads the source tree: the archive is unpacked into a temporary directory, placed
// in a synthetic profile the way an installation places it, and then driven through the
// production path — `loadProfileDirectory` reads the bundle, `PluginPackages` installs the Host's
// own module resolution, the real Loader imports every row, and `@deepseek-ai/dsh-agent-preset`
// registers the declaration. The model is a scripted stand-in; bash is the real Git for Windows
// bash.
//
// Two install forms are exercised, because they resolve differently:
//   * `copy`   — the archive's `package/` directory copied into the profile, which is what a
//                tarball install produces;
//   * `link`   — the profile entry is a directory junction to the unpacked package, which is what
//                installing a local directory produces, and which the Host treats as a "linked
//                root" outside its own package resolution.
//
// Usage: node test-package.cjs [<archive>]
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')

const here = __dirname
const archive = process.argv[2] === undefined
  ? path.join(here, 'dist', 'local-dsh-freehand-preset-0.1.1.tgz')
  : path.resolve(process.argv[2])

const load = name => require(require.resolve('@deepseek-ai/' + name, { paths: [process.env.DSH_INSTALL_DIR] }))
const dsh = name => load('dsh-' + name)
const { Context } = load('cordis')
const { LlmAdapter, createUserMessage } = dsh('llm')

const text = value => [{ type: 'text', text: value }]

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

const bashCall = command => ({
  blocks: [{ type: 'tool-call', id: 'call-' + Math.random().toString(36).slice(2, 10), name: 'bash', arguments: JSON.stringify({ command, description: 'Probe the installed preset' }) }],
})
const say = value => ({ blocks: [{ type: 'text', text: value }] })
const output = message => message.content.map(block => block.text ?? '').join('')

/** Unpack the archive with the system tar, then return the extracted package directory. */
function unpack(from, into) {
  fs.mkdirSync(into, { recursive: true })
  const result = spawnSync('tar', ['-xzf', from, '-C', into], { encoding: 'utf8' })
  assert.equal(result.status, 0, 'the archive must extract with standard tar: ' + result.stderr)
  const packageDir = path.join(into, 'package')
  assert.ok(fs.existsSync(packageDir), 'the archive root is package/')
  return packageDir
}

/** Every file under a directory, with `/` separators, in a stable order. */
function files(dir, prefix = '') {
  const found = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    const relative = prefix + entry.name
    if (entry.isDirectory()) found.push(...files(path.join(dir, entry.name), relative + '/'))
    else found.push(relative)
  }
  return found
}

async function mount(ctx, name, config = {}) {
  const mod = dsh(name)
  await ctx.plugin(mod.default ?? mod, config)
}

/** The archive must be self-contained and carry no secrets. Checked once, before any scenario. */
function assertSelfContained(packageDir, manifest) {
  const shipped = files(packageDir)
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'the archive declares its bundle patch')
  assert.ok(manifest.engines?.dsh, 'the bundle declares the DSH versions it supports')
  for (const required of ['package.json', 'cordis.patch.yml', 'bash-login.cjs', 'plugin.cjs', 'tools-only.cjs',
    'context.cjs', 'transcript.cjs', 'dsh-require.cjs', 'locale/en.json', 'locale/zh.json', 'icon.svg',
    'docs/DETAIL.md', 'docs/DETAIL.zh.md', 'docs/preview.svg', 'LICENSE', 'NOTICE']) {
    assert.ok(shipped.includes(required), `the archive ships ${required}: ${shipped.join(', ')}`)
  }
  // Every manifest `files` entry is really in the archive, and nothing else is.
  const declared = manifest.files.flatMap(entry => entry.includes('*')
    ? shipped.filter(file => file.startsWith(path.dirname(entry) + '/') && file.endsWith(entry.slice(entry.indexOf('*') + 1)))
    : [entry])
  const missing = declared.filter(file => !shipped.includes(file) && !fs.existsSync(path.join(packageDir, file)))
  assert.deepEqual(missing, [], 'every file the manifest lists is packaged')
  // Nothing may reach outside the package: no absolute development path, no parent-directory hop.
  for (const file of shipped) {
    if (!/\.(cjs|js|json|yml|md)$/.test(file)) continue
    const contents = fs.readFileSync(path.join(packageDir, file), 'utf8')
    assert.ok(!/D:[\\/]Program file[\\/]work[\\/]dsh/.test(contents), `${file} must not name the development checkout`)
    assert.ok(!/\.\.\/(?:\.\.\/)?(?:context|transcript|FreeHand)/.test(contents), `${file} must not reach above the package`)
  }
  // No credentials or session data travel with the package.
  for (const file of shipped) {
    assert.ok(!/(^|\/)(\.env|\.credentials|sessions?|transcripts?)(\/|$)/.test(file), `the archive must not ship ${file}`)
    assert.ok(!/\.(pem|key|pfx|sqlite|jsonl)$/.test(file), `the archive must not ship ${file}`)
  }
  // A local-directory install is a linked root, and the Host resolves its DSH packages only for
  // peers the package declares. Measured: without these, the linked form fails to resolve them.
  for (const name of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-bash-sandbox']) {
    assert.ok(manifest.peerDependencies?.[name],
      `the manifest must declare ${name} as a peer, or a linked-directory install cannot resolve it`)
  }
}

/** Install the unpacked package into a synthetic profile in one of the two delivered forms. */
function install(packageDir, manifest, root, form) {
  const home = path.join(root, 'home')
  const profileDir = path.join(home, 'profiles', 'probe')
  const installed = path.join(profileDir, 'node_modules', ...manifest.name.split('/'))
  fs.mkdirSync(path.dirname(installed), { recursive: true })
  if (form === 'copy') {
    fs.cpSync(packageDir, installed, { recursive: true })
  } else {
    // What `pnpm add <local directory>` records: a link the Host resolves as a linked root.
    fs.symlinkSync(packageDir, installed, 'junction')
  }
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'probe-profile',
    private: true,
    dependencies: { [manifest.name]: form === 'copy' ? manifest.version : 'link:' + packageDir },
    dsh: { profile: { bundles: [manifest.name] } },
  }, undefined, 2) + '\n')
  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n')
  return { home, profileDir }
}

/** Read the installed bundle through the Host, then boot it and exercise the preset. */
async function exercise({ form, packageDir, manifest, home, profileDir, root }) {
  const installAnchor = path.join(process.env.DSH_INSTALL_DIR, 'package.json')
  const appBoot = load('dsh-app-boot')
  const profile = appBoot.loadProfileDirectory('dsh', profileDir, installAnchor, { userLayer: false })
  assert.deepEqual(profile.skippedBundles.map(bundle => bundle.packageName), [],
    `[${form}] the installed bundle is admitted: ` + JSON.stringify(profile.skippedBundles))
  assert.equal(profile.layers.length, 1, `[${form}] the profile selected the bundle`)
  const rows = appBoot.composeEntries(appBoot.readBundlePatches('dsh', {
    name: 'probe', dir: profileDir, patchPath: path.join(profileDir, 'cordis.patch.yml'),
    installAnchor, cwd: root, home, startedBundles: [manifest.name], overlayPaths: [], telemetryDisabledEnv: undefined,
  }, profile))
  assert.equal(rows.length, 1, `[${form}] the bundle inserts one row: ` + JSON.stringify(rows.map(row => row.id)))
  const declaration = rows[0].config
  assert.equal(declaration.id, 'freehand')
  // The preset's own rows must name the installed package, not a directory beside the patch.
  for (const row of declaration.plugins) {
    const nested = Array.isArray(row.config) ? row.config : []
    for (const child of [row, ...nested]) {
      if (typeof child.name !== 'string' || child.name.startsWith('@deepseek-ai/') || child.name.startsWith('cordis:')) continue
      assert.ok(child.name.startsWith(manifest.name + '/'),
        `[${form}] ${child.id} resolves inside the installed package, not beside the patch: ${child.name}`)
    }
  }

  // Boot the Host composition the preset needs, with the Host's own module resolution installed
  // from this profile, so the installed package resolves exactly as it does in the desktop app.
  const resolution = await appBoot.createRuntimeResolution({ installAnchor, profile, home })
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(path.join(profileDir, 'cordis.yml')).href
  const transcriptRoot = path.join(root, 'transcripts')
  try {
    for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
      'tools', 'tool-registry-native', 'agent', 'session-persistence-jsonl', 'agent-loop', 'llm-retry', 'token-meter']) {
      await mount(ctx, name, name === 'session-persistence-jsonl' ? { root: path.join(root, 'sessions'), compression: 'none' } : {})
    }
    for (const name of ['fs-local', 'working-directory', 'subprocess-local', 'shell-env']) await mount(ctx, name)
    await mount(ctx, 'sandbox-local')
    await mount(ctx, 'sandbox-policy', { mode: 'danger-full-access', workspaceRoot: root })
    // The Host's own win32 rows, which the preset has to mask and override.
    await mount(ctx, 'pwsh-sandbox')
    await mount(ctx, 'tool-pwsh')
    await ctx.plugin(appBoot.PluginPackages, { resolution })
    const Loader = load('cordis-plugin-loader').default
    await ctx.plugin(Loader, {})
    ctx.loader.builtins.group = load('cordis-plugin-group').default
    await mount(ctx, 'agent-preset-registry', { default: 'freehand' })

    // The production mount path for the declaration: the Loader imports the row it composed.
    const transcriptRow = declaration.plugins.find(row => row.id === 'freehand-context')
    assert.ok(transcriptRow, `[${form}] the declaration carries the context row`)
    // The only thing the test redirects is where transcripts go: the installed default is the
    // user's own $DSH_HOME/freehand, which a test may never write.
    transcriptRow.config = { ...transcriptRow.config, root: transcriptRoot }
    await ctx.loader.root.update(rows)
    const listed = await ctx.agentPresets.list()
    assert.equal(listed.find(row => row.id === 'freehand')?.broken, undefined,
      `[${form}] the installed declaration mounts without a broken row: ` + JSON.stringify(listed))
    // The declaration row imported through the Host's resolution from the installed package. Its
    // nested rows import inside the preset's own scope tree, so they are observed below through
    // the objects they publish: the archive's executor subclass, tool mask and transcript store.
    const mounted = [...ctx.loader.entries()].map(entry => entry.options.name)
    assert.deepEqual(mounted, ['@deepseek-ai/dsh-agent-preset'],
      `[${form}] the Host imports the declaration row: ` + mounted.join(', '))

    const adapter = new Scripted()
    ctx.llm.registerAdapter(['scripted'], adapter)
    const handle = await ctx.agents.create({
      sessionId: 'installed-preset',
      meta: { agentPreset: 'freehand' },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    assert.equal(ctx.agentPresets.composedPreset(handle.agent.ctx), 'freehand', `[${form}] the Agent joined the installed preset`)
    const shell = ctx.agentPresets.serviceFor(handle.agent, 'shell')
    assert.deepEqual(shell?.program, { dialect: 'bash', executable: 'bash' },
      `[${form}] the installed preset runs its own bash executor, not the Host PowerShell one`)
    assert.equal(shell?.constructor?.name, 'LoginBashExecutor',
      `[${form}] the executor is the archive's bash-login subclass: ` + shell?.constructor?.name)

    const run = async (command) => {
      adapter.plan.push(bashCall(command), say('done'))
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(command) }))
      await handle.agent.whenIdle()
      const events = await handle.agent.session.readEvents()
      return events.filter(event => event.type === 'tool/result').at(-1)?.data?.message
    }
    const session = handle.agent.session

    // The installed preset produces the original contract.
    const hello = await run('echo INSTALLED-OK')
    assert.deepEqual(adapter.catalogs[0], ['bash'], `[${form}] the model sees exactly the bash tool`)
    assert.equal(output(hello).trim(), 'INSTALLED-OK', `[${form}] real bash ran from the installed package: ` + output(hello))
    const login = await run('shopt -q login_shell && echo LOGIN || echo NOLOGIN')
    assert.equal(output(login).trim(), 'LOGIN', `[${form}] the installed executor still runs bash -lc: ` + output(login))
    const quoted = await run(`printf '%s|' "a b" 'c"d' '$HOME'`)
    assert.equal(output(quoted).trim(), 'a b|c"d|$HOME|', `[${form}] quoting survives the installed executor: ` + output(quoted))
    const failed = await run('exit 9')
    assert.match(output(failed), /\[exit code: 9\]/, `[${form}] the exit code reaches the model: ` + output(failed))

    const system = adapter.messages[0].content[0].text
    assert.ok(system.startsWith('You are a coding agent.'), `[${form}] the model receives the original prompt`)
    const file = path.join(transcriptRoot, Buffer.from(session.header.id, 'utf8').toString('hex'), 'transcript.json')
    assert.ok(system.includes(file), `[${form}] the prompt names this session's transcript file: ` + file)
    assert.ok(!/\{\{\w+\}\}/.test(system), `[${form}] no prompt variable is left unsubstituted: ` + system.slice(0, 400))

    // The model edits the exported transcript with its own bash tool, and the edit reaches the
    // model. Only plain text may be edited, so the marker is a user message and never part of a
    // tool call's arguments.
    assert.ok(fs.existsSync(file), `[${form}] the installed preset exported the editable transcript to ` + file)
    const dir = path.dirname(file)
    adapter.plan.push(say('noted'))
    handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('PLAINTEXT-ALPHA') }))
    await handle.agent.whenIdle()
    adapter.plan.push(bashCall(`cd "${dir.replace(/\\/g, '/')}" && sed -i 's/PLAINTEXT-ALPHA/PLAINTEXT-BETA/' transcript.json && echo patched`))
    adapter.plan.push(say('after edit'))
    handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('edit it') }))
    await handle.agent.whenIdle()
    const messages = adapter.messages.map(message => message.content.map(block => block.text ?? '').join(''))
    assert.ok(messages.some(value => value.includes('PLAINTEXT-BETA')),
      `[${form}] the edited history reaches the model: ` + messages.join(' | '))
    assert.ok(!messages.some(value => value.includes('PLAINTEXT-ALPHA')),
      `[${form}] the replaced text is gone from the request: ` + messages.join(' | '))

    // Dynamic binding: a blank session created under another preset and switched to FreeHand
    // with the native selector must be owned by the installed bundle, and an unrelated session
    // must keep its own tools and get no FreeHand transcript.
    const standardRow = {
      id: 'standard',
      name: 'Standard',
      order: 1,
      plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a synthetic standard agent.' } }],
    }
    await ctx.agentPresets.register(standardRow)
    const switchedWorkspace = path.join(root, 'switched-workspace')
    fs.mkdirSync(switchedWorkspace, { recursive: true })
    const switched = await ctx.agents.create({
      sessionId: 'installed-standard-blank',
      meta: { agentPreset: 'standard', cwd: switchedWorkspace },
      agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard') },
    })
    assert.equal(ctx.agentPresets.composedPreset(switched.agent.ctx), 'standard')
    assert.ok(ctx.tools.getAll(switched.agent).map(tool => tool.name).includes('pwsh'),
      `[${form}] the blank standard session initially sees the Host tools`)
    assert.equal(await ctx.agentPresets.select(switched.agent, 'freehand'), 'freehand')
    assert.equal(ctx.agentPresets.presetForSession(switched.agent.session), 'freehand')
    assert.equal(switched.agent.session.header.agentPreset, 'standard')
    assert.deepEqual(ctx.tools.getAll(switched.agent).map(tool => tool.name), ['bash'],
      `[${form}] the installed bundle masks other tools after switching`)
    const switchedFile = path.join(transcriptRoot, Buffer.from('installed-standard-blank', 'utf8').toString('hex'), 'transcript.json')
    adapter.plan.push(bashCall(`echo INSTALLED-SWITCHED && touch .installed-switched && pwd`), say('switched-done'))
    const switchedBefore = adapter.catalogs.length
    switched.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('run installed bash') }))
    await switched.agent.whenIdle()
    assert.ok(adapter.catalogs.length >= switchedBefore + 2, `[${form}] switched turn issued two downstream requests`)
    assert.deepEqual(adapter.catalogs[switchedBefore], ['bash'],
      `[${form}] the installed bundle exposes exactly bash on the switched session`)
    assert.ok(fs.existsSync(switchedFile), `[${form}] the installed bundle exported the switched session transcript`)
    assert.ok(fs.existsSync(path.join(switchedWorkspace, '.installed-switched')),
      `[${form}] the installed bundle ran real Bash in the switched session workspace`)
    const switchedMessages = adapter.messages.map(message => message.content.map(block => block.text ?? '').join(''))
    assert.ok(switchedMessages.some(value => value.includes('INSTALLED-SWITCHED')),
      `[${form}] the Bash tool result reaches the switched session's next request: ` + switchedMessages.map(v => v.slice(0, 160)).join(' | '))
  } finally {
    await ctx.fiber.dispose()
  }
  return { packageDir, manifest }
}

async function main() {
  assert.ok(fs.existsSync(archive), 'build the archive first: node pack.cjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'freehand-install-'))
  try {
    const packageDir = unpack(archive, path.join(root, 'staging'))
    const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'))
    assertSelfContained(packageDir, manifest)
    console.log('archive:', path.basename(archive), `(${manifest.name}@${manifest.version}, ${files(packageDir).length} files)`)
    for (const form of ['copy', 'link']) {
      const formRoot = path.join(root, form)
      fs.mkdirSync(formRoot, { recursive: true })
      const location = install(packageDir, manifest, formRoot, form)
      await exercise({ form, packageDir, manifest, root: formRoot, ...location })
      console.log(`PASS [${form}] admission, Host resolution, Loader mount, preset contract, edited transcript`)
    }
  } finally {
    if (!/freehand-install-/.test(path.basename(root))) throw Error('unexpected test directory')
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, error => console.error(error))
