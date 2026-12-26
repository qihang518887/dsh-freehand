'use strict'
// Offline A1 regression: a FreeHand model adds a workspace image to its editable transcript
// through the real `bash` tool. The host admits the bytes through the native attachment service,
// keeps only the native reference in the log, expands it for vision requests, projects it to the
// native text placeholder for text-only models, removes it on edit, survives resume, and refuses
// bad, oversized, escaping or forged images without changing history or storage.
//
// Only the model transport is scripted; the preset composition, real Git Bash, attachment store,
// session persistence (JSONL or --sqlite) and DeepSeek wire serializer come from the installed DSH.
// All data lives in an isolated OS temp directory. No network, real session or model is used.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')

const here = __dirname
const storage = process.argv.includes('--sqlite') ? 'session-persistence-sqlite' : 'session-persistence-jsonl'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-freehand-image-'))
const home = path.join(root, 'home')
process.env.DSH_HOME = home

const { load, dsh, readDeclaration, installedRows } = require('./test-helpers.cjs')
const { Context } = load('cordis')
const sharp = require(require.resolve('sharp', { paths: [process.env.DSH_INSTALL_DIR] }))
const { LlmAdapter, createUserMessage, resolveImageAttachmentAccess } = dsh('llm')
const { DeepSeekAdapter, resolveAdapterOptions } = dsh('llm-deepseek')

const SESSION = 'image-test'
const workspace = path.join(root, 'workspace')
const outside = path.join(root, 'outside')
const transcriptRoot = path.join(root, 'freehand')
const text = value => [{ type: 'text', text: value }]
const say = value => ({ blocks: [{ type: 'text', text: value }] })
const bashCall = (command, description) => ({
  blocks: [{ type: 'tool-call', id: 'call-' + randomUUID().slice(0, 8), name: 'bash', arguments: JSON.stringify({ command, description }) }],
})
const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'"
const slashes = value => value.replace(/\\/g, '/')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const retryPolicy = { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 }
const LIMITS = { maxImageBytes: 4096, maxImagesPerMessage: 2, maxMessageImageBytes: 500, maxImagePixels: 4096 }

/** Scripted offline model: returns queued bash tool calls / text answers and records each request. */
class Offline extends LlmAdapter {
  constructor() {
    super()
    this.name = 'offline'
    this.plan = []
    this.calls = []
  }
  providerInfo(provider) { return { id: provider, name: 'offline:' + provider } }
  providerRetryPolicy() { return retryPolicy }
  async resolveModel(provider, model) {
    assert.equal(provider, 'offline')
    return { provider, id: model, name: model, context: { contextWindow: 128000 },
      inputModalities: model === 'vision' ? ['text', 'image'] : ['text'] }
  }
  async *stream(options) {
    assert.equal(options.sessionId, SESSION, 'only the isolated test session may call the scripted model')
    assert.equal(options.purpose, undefined, 'no auxiliary model calls are expected')
    this.calls.push({ provider: options.provider, model: options.model,
      tools: (options.tools ?? []).map(tool => tool.name), messages: JSON.parse(JSON.stringify(options.messages)) })
    const step = this.plan.shift()
    if (!step) throw Error('scripted plan ran out after ' + this.calls.length + ' calls')
    for (const [index, block] of step.blocks.entries()) {
      yield { type: 'block-start', index, blockType: block.type }
      yield { type: 'block-end', index, block }
    }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0 } }
    yield { type: 'finish', reason: { kind: step.blocks.some(block => block.type === 'tool-call') ? 'tool-calls' : 'stop' } }
  }
}

const EDITOR = [
  "'use strict'",
  "const fs = require('node:fs')",
  'const [transcriptPath, planPath] = process.argv.slice(2)',
  "const edit = JSON.parse(fs.readFileSync(transcriptPath, 'utf8'))",
  "const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'))",
  'const items = edit.items',
  "const hasText = (m, v) => Array.isArray(m.content) && m.content.some(b => b && b.type === 'text' && b.text === v)",
  'for (const op of plan.ops) {',
  "  if (op.op === 'append') items.push(op.item)",
  "  else if (op.op === 'setContent') { const m = items.find(x => hasText(x, op.text)); if (!m) throw Error('no message'); m.content = op.content }",
  "  else if (op.op === 'appendContent') { const m = items.find(x => hasText(x, op.text)); if (!m) throw Error('no message'); m.content.push(...op.blocks) }",
  "  else if (op.op === 'removeBlocks') { for (let i = items.length - 1; i >= 0; i--) { const m = items[i]; if (op.text !== undefined && !hasText(m, op.text)) continue; m.content = m.content.filter(b => !op.types.includes(b.type)); if (m.content.length === 0) items.splice(i, 1) } }",
  "  else if (op.op === 'removeItem') { for (let i = items.length - 1; i >= 0; i--) if (hasText(items[i], op.text)) items.splice(i, 1) }",
  "  else if (op.op === 'appendToFirstTool') { const m = items.find(x => x.role === 'tool'); if (!m) throw Error('no tool'); m.content.push(...op.blocks) }",
  "  else if (op.op === 'appendToLastAssistant') { const m = [...items].reverse().find(x => x.role === 'assistant'); if (!m) throw Error('no assistant'); m.content.push(...op.blocks) }",
  "  else throw Error('unknown op ' + op.op)",
  '}',
  "fs.writeFileSync(transcriptPath, JSON.stringify(edit, null, 2) + '\\n', 'utf8')",
  "process.stdout.write('edited ' + plan.ops.length + '\\n')",
].join('\n')

const editorPath = path.join(workspace, '.harness', 'editor.cjs')
const plansDir = path.join(workspace, '.plans')
let planCounter = 0
let transcriptFile
const writePlan = plan => {
  fs.mkdirSync(plansDir, { recursive: true })
  planCounter += 1
  const file = path.join(plansDir, `plan-${planCounter}.json`)
  fs.writeFileSync(file, JSON.stringify(plan), 'utf8')
  return file
}
const editCommand = planFile =>
  `ELECTRON_RUN_AS_NODE=1 ${shellQuote(slashes(process.execPath))} ${shellQuote(slashes(editorPath))} ` +
  `${shellQuote(slashes(transcriptFile))} ${shellQuote(slashes(planFile))}`

const imageBlocks = messages => {
  const out = []
  messages.forEach((message, at) => {
    for (const block of message.content ?? []) if (block?.type === 'image') out.push({ at, role: message.role, block })
  })
  return out
}
const imageRefs = messages => imageBlocks(messages).map(entry => entry.block.attachment)
const attachmentIds = messages => imageRefs(messages).map(ref => ref.attachmentId)
const textBlocks = messages => messages.flatMap(m => m.content.filter(b => b?.type === 'text').map(b => b.text))
const userMessage = (messages, value) => messages.find(m => m.role === 'user' && m.content.some(b => b?.type === 'text' && b.text === value))
const exportedItems = () => JSON.parse(fs.readFileSync(transcriptFile, 'utf8')).items
const nativeRefsInItems = items => items.flatMap(m => (m.content ?? []).filter(b => b?.type === 'image').map(b => b.attachment))
const rejectedCount = () => {
  const dir = path.join(path.dirname(transcriptFile), '.state')
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^rejected-\d+\.json$/.test(name)).length : 0
}
const objectFiles = () => {
  const objects = path.join(home, 'attachments', 'v1', 'objects')
  if (!fs.existsSync(objects)) return []
  return fs.readdirSync(objects, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath ?? entry.path, entry.name)).sort()
}
const collectImages = value => {
  const out = []
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    if (node.type === 'image') out.push(node)
    for (const child of Object.values(node)) walk(child)
  }
  walk(value)
  return out
}

async function fixtures() {
  const make = (width, height, channels, color) => sharp({ create: { width, height, channels, background: color } })
  const blue = await make(8, 8, 3, { r: 0, g: 0, b: 255 }).png().toBuffer()
  const alpha = await make(6, 6, 4, { r: 0, g: 0, b: 255, alpha: 1 }).png().toBuffer()
  const top = await make(10, 10, 3, { r: 0, g: 120, b: 0 }).png().toBuffer()
  const jpeg = await make(16, 10, 3, { r: 30, g: 200, b: 30 }).jpeg().toBuffer()
  const jpeg2 = await make(16, 10, 3, { r: 30, g: 150, b: 200 }).jpeg().toBuffer()
  const webp = await make(16, 10, 3, { r: 30, g: 30, b: 200 }).webp().toBuffer()
  const gif = await make(16, 10, 3, { r: 200, g: 200, b: 30 }).gif().toBuffer()
  const huge = await make(128, 128, 3, { r: 10, g: 20, b: 30 }).png().toBuffer()
  const size = 80
  const raw = Buffer.alloc(size * size * 3)
  for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) {
    const at = (y * size + x) * 3
    raw[at] = (x * 73 + y * 151 + (x * y) % 251) & 255
    raw[at + 1] = (x * 29 + y * 97 + x * y) & 255
    raw[at + 2] = (x * 197 + y * 31 + (x + y) * x) & 255
  }
  const big = await sharp(raw, { raw: { width: size, height: size, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer()
  // Fixture invariants keep each rejection aimed at exactly one limit.
  assert.ok(blue.length < LIMITS.maxMessageImageBytes && jpeg.length < LIMITS.maxMessageImageBytes)
  assert.ok(jpeg.length + jpeg2.length > LIMITS.maxMessageImageBytes, 'two JPEGs must exceed the aggregate byte limit')
  assert.ok(blue.length + alpha.length + top.length < LIMITS.maxMessageImageBytes, 'three PNGs must fit the aggregate byte limit')
  assert.ok(big.length > LIMITS.maxImageBytes, 'big.png must exceed the byte limit')
  assert.ok(huge.length <= LIMITS.maxImageBytes && 128 * 128 > LIMITS.maxImagePixels, 'huge.png must exceed only the pixel limit')
  const assets = path.join(workspace, 'assets')
  fs.mkdirSync(assets, { recursive: true })
  fs.mkdirSync(path.join(assets, 'with space'), { recursive: true })
  fs.mkdirSync(path.join(assets, 'dir.png'), { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(assets, 'blue.png'), blue)
  fs.writeFileSync(path.join(assets, 'alpha.png'), alpha)
  fs.writeFileSync(path.join(assets, 'top.png'), top)
  fs.writeFileSync(path.join(assets, 'green.jpeg'), jpeg)
  fs.writeFileSync(path.join(assets, 'green2.jpeg'), jpeg2)
  fs.writeFileSync(path.join(assets, 'icon.png'), jpeg)
  fs.writeFileSync(path.join(assets, 'photo.webp'), webp)
  fs.writeFileSync(path.join(assets, 'anim.gif'), gif)
  fs.writeFileSync(path.join(assets, 'big.png'), big)
  fs.writeFileSync(path.join(assets, 'huge.png'), huge)
  fs.writeFileSync(path.join(assets, 'bad.png'), '<!doctype html><html><body>not an image</body></html>')
  fs.writeFileSync(path.join(assets, 'trunc.png'), blue.subarray(0, 40))
  fs.writeFileSync(path.join(assets, 'trunc.gif'), gif.subarray(0, 20))
  fs.writeFileSync(path.join(assets, 'empty.png'), Buffer.alloc(0))
  fs.writeFileSync(path.join(assets, 'notes.txt'), 'plain text, not an image')
  fs.writeFileSync(path.join(assets, 'with space', '图片.png'), blue)
  fs.writeFileSync(path.join(workspace, 'top.png'), top)
  fs.writeFileSync(path.join(outside, 'secret.png'), blue)
  fs.symlinkSync(outside, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  let fileLink
  try {
    fs.symlinkSync(path.join(outside, 'secret.png'), path.join(workspace, 'link.png'), 'file')
    fileLink = 'link.png'
  } catch { /* file symlinks may require a privilege on Windows; the junction still covers escapes */ }
  fs.mkdirSync(path.join(workspace, '.harness'), { recursive: true })
  fs.writeFileSync(editorPath, EDITOR, 'utf8')
  return { blue, alpha, top, jpeg, jpeg2, webp, gif, big, huge, fileLink }
}

async function openContext() {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(path.join(process.env.DSH_INSTALL_DIR, 'index.js')).href
  const mount = async (name, config = {}) => {
    const mod = dsh(name)
    await ctx.plugin(mod.default ?? mod, config)
  }
  try {
    for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
      'tools', 'tool-registry-native', 'agent', storage, 'agent-loop', 'llm-retry', 'token-meter']) {
      await mount(name, name === storage ? { root: path.join(root, 'sessions'), compression: 'none' } : {})
    }
    for (const name of ['fs-local', 'working-directory', 'subprocess-local', 'shell-env']) {
      await mount(name, name === 'fs-local' ? { cwd: workspace }
        : name === 'working-directory' ? { defaultDirectory: workspace } : {})
    }
    await mount('sandbox-local')
    await require('./test-helpers.cjs').mountSettings(ctx, root)
    await mount('sandbox-policy', { mode: 'danger-full-access', workspaceRoot: workspace })
    await mount('pwsh-sandbox')
    await mount('tool-pwsh')
    await mount('tool-todo', { allowParallelInProgress: true })
    await mount('attachment-local', { dshHome: home, ...LIMITS })

    const Loader = load('cordis-plugin-loader').default
    await ctx.plugin(Loader, {})
    ctx.loader.builtins.group = load('cordis-plugin-group').default
    await mount('agent-preset-registry', { default: 'standard' })
    await ctx.agentPresets.register({
      id: 'standard', name: 'Standard', order: 1,
      plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a synthetic standard agent.' } }],
    })
    const declaration = readDeclaration()
    await ctx.agentPresets.register({
      id: declaration.id, name: declaration.name, order: declaration.order,
      plugins: installedRows(declaration.plugins).map(row => row.id === 'freehand-context'
        ? { ...row, config: { ...row.config, root: transcriptRoot } }
        : row),
    })
    const listed = await ctx.agentPresets.list()
    for (const id of ['standard', 'freehand']) {
      const row = listed.find(entry => entry.id === id)
      assert.ok(row && row.broken === undefined, `${id} preset must mount cleanly: ` + JSON.stringify(listed))
    }
    const adapter = new Offline()
    ctx.llm.registerAdapter(['offline'], adapter)
    return { ctx, adapter }
  } catch (error) {
    await ctx.fiber.dispose()
    throw error
  }
}

async function main() {
  console.log(storage, 'Test directory:', root)
  const f = await fixtures()
  transcriptFile = path.join(transcriptRoot, Buffer.from(SESSION, 'utf8').toString('hex'), 'transcript.json')
  let live = null
  let fetchStub
  const originalFetch = globalThis.fetch
  try {
    live = await openContext()
    const { ctx } = live
    let adapter = live.adapter
    const attachments = ctx.get('attachments')
    assert.ok(attachments && typeof attachments.saveImage === 'function', 'native attachment service is mounted')

    const agent = await ctx.agents.create({
      sessionId: SESSION,
      meta: { agentPreset: 'freehand', cwd: workspace },
      agentOptions: { provider: 'offline', model: 'vision' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    assert.equal(ctx.agentPresets.composedPreset(agent.agent.ctx), 'freehand')
    let active = agent
    const s = agent.agent.session
    assert.equal(s.header.cwd, workspace, 'the session records its real workspace')

    const sendTurn = async prompt => {
      const before = adapter.calls.length
      active.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(prompt) }))
      await active.agent.whenIdle()
      const events = await s.readEvents()
      const end = events.at(-1)
      assert.equal(end?.data?.reason?.kind, 'completed', 'scripted turn should complete: ' + JSON.stringify(end?.data?.reason))
      return { calls: adapter.calls.slice(before), events }
    }
    const editTurn = async (label, prompt, plan, finalText = 'done') => {
      const file = writePlan(plan)
      adapter.plan.push(bashCall(editCommand(file), 'Edit transcript.json: ' + label), say(finalText))
      return sendTurn(prompt)
    }
    const assertTools = call => assert.deepEqual(call.tools, ['bash'], 'the model catalog must stay exactly bash')
    const assertNativeShape = block => {
      assert.deepEqual(Object.keys(block).sort(), ['attachment', 'type'])
      const ref = block.attachment
      assert.deepEqual(Object.keys(ref).sort(), ['attachmentId', 'bytes', 'height', 'mediaType', 'width'])
      assert.match(ref.attachmentId, /^sha256:[0-9a-f]{64}$/)
      assert.equal(ref.attachmentId, 'sha256:' + ref.attachmentId.slice(7))
      for (const key of ['bytes', 'width', 'height']) assert.ok(Number.isInteger(ref[key]) && ref[key] > 0)
      assert.ok(!('name' in ref) && !('path' in ref), 'no source path or display name is stored')
    }
    const assertReadable = async (ref, expectedBytes) => {
      const read = await attachments.readImage(ref)
      const bytes = Buffer.from(read.data)
      assert.equal(sha256(bytes), ref.attachmentId.slice(7), 'stored bytes must match the native content address')
      assert.equal(bytes.length, ref.bytes)
      assert.equal(read.ref.mediaType, ref.mediaType)
      if (expectedBytes) assert.ok(bytes.equals(expectedBytes), 'pass-through normalized bytes should equal the synthetic source')
      return bytes
    }
    const assertNoPaths = value => {
      const json = JSON.stringify(value)
      for (const token of ['assets/', 'top.png', 'data:image', 'base64,']) assert.ok(!json.includes(token), 'must not persist ' + token)
    }

    // ---- 1. Bash inserts a new user message with text + workspace image path. ----
    let turn = await editTurn('add blue', 'Start', { ops: [
      { op: 'append', item: { role: 'user', content: [{ type: 'text', text: 'Look at the sketch' }, { type: 'image', path: 'assets/blue.png' }] } },
    ] }, 'noted')
    assert.equal(turn.calls.length, 2, 'the tool turn issues one request before and one after the Bash edit')
    assertTools(turn.calls[0]); assertTools(turn.calls[1])
    assert.equal(imageBlocks(turn.calls[0].messages).length, 0)
    let images = imageBlocks(turn.calls[1].messages)
    assert.equal(images.length, 1, 'the next vision request carries one native image')
    assertNativeShape(images[0].block)
    const refBlue = images[0].block.attachment
    assert.equal(refBlue.mediaType, 'image/png'); assert.equal(refBlue.width, 8); assert.equal(refBlue.height, 8); assert.equal(refBlue.bytes, f.blue.length)
    assert.equal(images[0].role, 'user')
    const lookedAt = userMessage(turn.calls[1].messages, 'Look at the sketch')
    assert.deepEqual(lookedAt.content.map(b => b.type), ['text', 'image'], 'text then image order is preserved')
    await assertReadable(refBlue, f.blue)
    assert.ok(textBlocks(turn.calls[1].messages).some(value => value.includes('loaded your edited transcript.json')), 'adoption notice reaches the model')
    let exported = exportedItems()
    assert.deepEqual(nativeRefsInItems(exported), [refBlue], 'transcript.json exports the native reference')
    assert.ok(!fs.readFileSync(transcriptFile, 'utf8').includes('assets/blue.png'), 'the workspace path is not exported')
    let raw = await s.readEvents()
    const markers = raw.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'freehand-history-v1')
    assert.equal(markers.length, 1, 'one native replacement event records the edit')
    assert.deepEqual(markers[0].data.source.items.find(m => m.role === 'user' && m.content.some(b => b.type === 'image')).content[1], images[0].block)
    assertNoPaths(raw)
    for (const block of collectImages(raw)) assertNativeShape(block)
    assert.ok(objectFiles().length >= 1, 'the attachment object is stored in the isolated home')

    // ---- 2. The image persists in later requests and the native file stays as-is. ----
    adapter.plan.push(say('seen'))
    turn = await sendTurn('Later')
    assert.equal(turn.calls.length, 1); assertTools(turn.calls[0])
    assert.deepEqual(attachmentIds(turn.calls[0].messages), [refBlue.attachmentId])
    assert.deepEqual(exportedItems().filter(m => m.content.some(b => b.type === 'image')), exported.filter(m => m.content.some(b => b.type === 'image')))

    // ---- 3. Modify existing user messages: keep original native image, add text and more images. ----
    turn = await editTurn('extend messages', 'Update', { ops: [
      { op: 'appendContent', text: 'Look at the sketch', blocks: [{ type: 'text', text: 'and this red one' }, { type: 'image', path: 'assets/icon.png' }] },
      { op: 'setContent', text: 'Start', content: [{ type: 'text', text: 'Start revised' }, { type: 'image', path: 'assets/alpha.png' }] },
      { op: 'append', item: { role: 'user', content: [{ type: 'text', text: 'Formats' }, { type: 'image', path: 'assets/photo.webp' }, { type: 'image', path: 'assets/anim.gif' }] } },
    ] })
    assert.equal(turn.calls.length, 2); assertTools(turn.calls[0]); assertTools(turn.calls[1])
    const afterUpdate = turn.calls[1].messages
    images = imageBlocks(afterUpdate)
    assert.equal(images.length, 5, 'blue, JPEG bytes named .png, alpha PNG, WebP and GIF images arrive')
    for (const entry of images) assertNativeShape(entry.block)
    const extended = userMessage(afterUpdate, 'Look at the sketch')
    assert.deepEqual(extended.content.map(b => b.type), ['text', 'image', 'text', 'image'])
    assert.deepEqual(extended.content[1], { type: 'image', attachment: refBlue }, 'the original native image block is kept unchanged')
    const refJpeg = extended.content[3].attachment
    assert.equal(refJpeg.mediaType, 'image/jpeg', 'format comes from bytes, not the .png extension')
    assert.equal(refJpeg.width, 16); assert.equal(refJpeg.height, 10); assert.equal(refJpeg.bytes, f.jpeg.length)
    assert.deepEqual(await assertReadable(refJpeg, f.jpeg), f.jpeg)
    const revised = userMessage(afterUpdate, 'Start revised')
    assert.deepEqual(revised.content.map(b => b.type), ['text', 'image'])
    const refAlpha = revised.content[1].attachment
    assert.equal(refAlpha.mediaType, 'image/png'); assert.equal(refAlpha.width, 6); assert.equal(refAlpha.height, 6)
    assert.equal(refAlpha.attachmentId, 'sha256:' + sha256(f.alpha))
    await assertReadable(refAlpha, f.alpha)
    const formats = userMessage(afterUpdate, 'Formats')
    assert.deepEqual(formats.content.map(b => b.type), ['text', 'image', 'image'])
    const refWebp = formats.content[1].attachment
    const refGif = formats.content[2].attachment
    assert.equal(refWebp.mediaType, 'image/webp'); assert.equal(refWebp.attachmentId, 'sha256:' + sha256(f.webp))
    assert.equal(refGif.mediaType, 'image/webp', 'the native store normalizes the GIF')
    assert.equal(refGif.width, 16); assert.equal(refGif.height, 10)
    await assertReadable(refWebp, f.webp)
    await assertReadable(refGif)
    // Message order is preserved: the revised earlier message (alpha) precedes the extended one.
    const refsAll = [refAlpha, refBlue, refJpeg, refWebp, refGif]
    exported = exportedItems()
    assert.deepEqual(nativeRefsInItems(exported), refsAll)
    assert.ok(!fs.readFileSync(transcriptFile, 'utf8').includes('assets/'), 'no workspace path survives export')
    raw = await s.readEvents()
    assert.equal(raw.filter(e => e.type === 'user/message' && e.data?.source?.kind === 'freehand-history-v1').length, 2)
    assertNoPaths(raw)
    for (const block of collectImages(raw)) assertNativeShape(block)

    // ---- 4. Text-only model: native LlmRuntime projection, history and storage stay intact. ----
    agent.agent.model.select({ provider: 'offline', model: 'text-only' })
    adapter.plan.push(say('described'))
    turn = await sendTurn('Describe')
    assert.equal(turn.calls.length, 1); assertTools(turn.calls[0])
    assert.equal(turn.calls[0].model, 'text-only')
    assert.equal(imageBlocks(turn.calls[0].messages).length, 0, 'a text-only model receives no image blocks')
    const placeholders = textBlocks(turn.calls[0].messages).filter(value => value.includes('image omitted because this model accepts text only'))
    assert.equal(placeholders.length, refsAll.length, 'every image becomes the native deterministic placeholder')
    for (const ref of refsAll) {
      const expected = `[image omitted because this model accepts text only; attachment ${ref.attachmentId.slice(0, 15)}]`
      assert.ok(placeholders.includes(expected), 'placeholder identifies ' + ref.attachmentId.slice(0, 15))
    }
    assert.deepEqual(nativeRefsInItems(exportedItems()), refsAll, 'text-only projection never rewrites the editable history')
    assert.equal(JSON.stringify(await s.readEvents()).includes('image omitted because'), false, 'projection is request-only')
    await assertReadable(refBlue, f.blue)

    agent.agent.model.select({ provider: 'offline', model: 'vision' })
    adapter.plan.push(say('back-ok'))
    turn = await sendTurn('Back')
    assert.equal(turn.calls.length, 1); assertTools(turn.calls[0])
    assert.deepEqual(imageRefs(turn.calls[0].messages), refsAll, 'switching back restores the native images')

    // ---- 5. Removing image blocks from the editable history removes them downstream. ----
    turn = await editTurn('remove images', 'Remove', { ops: [{ op: 'removeBlocks', types: ['image'] }] }, 'removed')
    assert.equal(turn.calls.length, 2); assertTools(turn.calls[0]); assertTools(turn.calls[1])
    assert.equal(imageBlocks(turn.calls[1].messages).length, 0, 'deleted images no longer reach the next request')
    const textsAfterRemoval = textBlocks(turn.calls[1].messages)
    assert.ok(textsAfterRemoval.includes('Look at the sketch') && textsAfterRemoval.includes('and this red one'))
    assert.ok(textsAfterRemoval.includes('Start revised') && textsAfterRemoval.includes('Formats'))
    assert.equal(textsAfterRemoval.some(value => value.includes('image omitted because')), false)
    assert.deepEqual(nativeRefsInItems(exportedItems()), [])
    for (const ref of refsAll) await assertReadable(ref)

    // ---- 6. Re-inserting the same workspace path reuses the content-addressed reference. ----
    turn = await editTurn('readd blue', 'Again', { ops: [
      { op: 'append', item: { role: 'user', content: [{ type: 'text', text: 'Again' }, { type: 'image', path: 'assets/blue.png' }] } },
    ] })
    images = imageBlocks(turn.calls[1].messages)
    assert.equal(images.length, 1)
    assert.equal(images[0].block.attachment.attachmentId, refBlue.attachmentId, 'the same bytes produce the same native reference')
    assert.deepEqual(images[0].block.attachment, refBlue)

    // ---- 7. Deleting the whole message also removes its image. ----
    turn = await editTurn('remove message', 'Gone', { ops: [{ op: 'removeItem', text: 'Again' }] }, 'gone')
    assert.equal(imageBlocks(turn.calls[1].messages).length, 0)
    assert.equal(userMessage(turn.calls[1].messages, 'Again'), undefined)
    assert.deepEqual(nativeRefsInItems(exportedItems()), [])

    // ---- 8. A later insertion remains for resume. Absolute path inside the workspace is accepted. ----
    turn = await editTurn('keep blue', 'Keep', { ops: [
      { op: 'append', item: { role: 'user', content: [{ type: 'text', text: 'Keep me' }, { type: 'image', path: path.join(workspace, 'assets', 'with space', '图片.png') }] } },
    ] })
    images = imageBlocks(turn.calls[1].messages)
    assert.equal(images.length, 1)
    assert.deepEqual(images[0].block.attachment, refBlue, 'a Unicode path with spaces resolves to the same native image')
    assert.deepEqual(nativeRefsInItems(exportedItems()), [refBlue])
    assert.equal(imageBlocks(turn.calls[1].messages)[0].role, 'user')

    // ---- 9. Refusals: history, exported file and attachment storage stay untouched. ----
    const badTokens = []
    let refusalCount = 0
    const reject = async (label, plan, token) => {
      refusalCount += 1
      if (token) badTokens.push(token)
      const beforeItems = exportedItems()
      const beforeRefs = nativeRefsInItems(beforeItems)
      const beforeObjects = objectFiles()
      const beforeRejected = rejectedCount()
      const result = await editTurn(label, 'Try ' + label, plan, 'recovered')
      assert.equal(result.calls.length, 2, label + ': a rejected edit must not add or drop model calls')
      const [first, second] = result.calls
      assertTools(first); assertTools(second)
      // The previous request carried only the status reminder; the retry resends the same
      // conversation and the new turn, replacing that reminder with the rejection notice.
      const withoutReminder = messages => messages.filter(m => !(m.role === 'user' && m.source?.kind === 'user' &&
        m.content.some(b => b.type === 'text' && b.text.startsWith('<system-reminder>'))))
      const firstCore = withoutReminder(first.messages)
      const secondCore = withoutReminder(second.messages)
      assert.deepEqual(secondCore.slice(0, firstCore.length), firstCore,
        label + ': the conversation the model saw before the bad edit is resent unchanged')
      assert.equal(secondCore.length, firstCore.length + 2, label + ': only the tool call and its result are appended')
      assert.equal(secondCore.at(-2).role, 'assistant')
      assert.equal(secondCore.at(-1).role, 'tool')
      assert.ok(JSON.stringify(secondCore.at(-1)).includes('edited 1'),
        label + ': the scripted editor actually ran on the transcript')
      assert.deepEqual(attachmentIds(second.messages), beforeRefs.map(ref => ref.attachmentId),
        label + ': no forged or rejected image reaches the next request')
      assert.equal(second.messages.at(-1).role, 'user')
      assert.ok(!second.messages.slice(0, -1).some(m => m.content.some(b => b.type === 'text' && b.text.includes('was rejected'))),
        label + ': the notice is not appended to history')
      const notice = second.messages.at(-1).content.map(b => b.text ?? '').join('\n')
      assert.ok(notice.includes('<system-reminder>') && notice.includes('was rejected') && notice.includes('previous history is used'),
        label + ': rejection notice must reach the model: ' + notice)
      assert.ok(notice.includes(`.state/rejected-${beforeRejected + 1}.json`), label + ': notice names the rejected copy')
      const rejectedFile = path.join(path.dirname(transcriptFile), '.state', `rejected-${beforeRejected + 1}.json`)
      assert.ok(fs.existsSync(rejectedFile), label + ': rejected edit is kept for diagnosis')
      if (token) assert.ok(fs.readFileSync(rejectedFile, 'utf8').includes(token), label + ': the kept rejected copy is the refused edit')
      assert.equal(rejectedCount(), beforeRejected + 1)
      assert.deepEqual(objectFiles(), beforeObjects, label + ': no attachment object is created or removed')
      const afterItems = exportedItems()
      assert.deepEqual(afterItems.slice(0, beforeItems.length), beforeItems, label + ': committed items are unchanged')
      assert.deepEqual(nativeRefsInItems(afterItems), beforeRefs, label + ': exported images are unchanged')
      assert.ok(!fs.readFileSync(transcriptFile, 'utf8').includes(token ?? '\u0000__none__'), label + ': the refused edit is not exported')
      console.log('PASS reject', label)
    }
    const appendImage = (marker, blocks, role = 'user') => ({ ops: [{ op: 'append', item: { role, content: [{ type: 'text', text: marker }, ...blocks] } }] })
    await reject('missing file', appendImage('BAD-missing', [{ type: 'image', path: 'assets/missing.png' }]), 'BAD-missing')
    await reject('html bytes', appendImage('BAD-html', [{ type: 'image', path: 'assets/bad.png' }]), 'assets/bad.png')
    await reject('truncated png', appendImage('BAD-trunc-png', [{ type: 'image', path: 'assets/trunc.png' }]), 'assets/trunc.png')
    await reject('truncated gif', appendImage('BAD-trunc-gif', [{ type: 'image', path: 'assets/trunc.gif' }]), 'assets/trunc.gif')
    await reject('empty file', appendImage('BAD-empty', [{ type: 'image', path: 'assets/empty.png' }]), 'assets/empty.png')
    await reject('directory', appendImage('BAD-dir', [{ type: 'image', path: 'assets/dir.png' }]), 'assets/dir.png')
    await reject('unsupported text', appendImage('BAD-text', [{ type: 'image', path: 'assets/notes.txt' }]), 'assets/notes.txt')
    await reject('byte limit', appendImage('BAD-bytes', [{ type: 'image', path: 'assets/big.png' }]), 'assets/big.png')
    await reject('pixel limit', appendImage('BAD-pixels', [{ type: 'image', path: 'assets/huge.png' }]), 'assets/huge.png')
    await reject('aggregate bytes', appendImage('BAD-aggregate', [{ type: 'image', path: 'assets/green.jpeg' }, { type: 'image', path: 'assets/green2.jpeg' }]), 'BAD-aggregate')
    await reject('image count', appendImage('BAD-count', [{ type: 'image', path: 'assets/blue.png' }, { type: 'image', path: 'assets/alpha.png' }, { type: 'image', path: 'assets/top.png' }]), 'BAD-count')
    await reject('relative escape', appendImage('BAD-relative', [{ type: 'image', path: '../outside/secret.png' }]), '../outside/secret.png')
    await reject('absolute escape', appendImage('BAD-absolute', [{ type: 'image', path: path.join(outside, 'secret.png') }]), 'BAD-absolute')
    await reject('junction escape', appendImage('BAD-junction', [{ type: 'image', path: 'linked/secret.png' }]), 'linked/secret.png')
    if (f.fileLink) await reject('file symlink escape', appendImage('BAD-filelink', [{ type: 'image', path: f.fileLink }]), f.fileLink)
    await reject('NUL path', appendImage('BAD-nul', [{ type: 'image', path: 'assets/blue.png\u0000.png' }]), 'BAD-nul')
    await reject('forged existing ref', appendImage('BAD-forged-real', [{ type: 'image', attachment: refBlue }]), 'BAD-forged-real')
    const forged = { attachmentId: 'sha256:' + 'ab'.repeat(32), mediaType: 'image/png', bytes: 73, width: 8, height: 8 }
    await reject('forged unknown ref', appendImage('BAD-forged-unknown', [{ type: 'image', attachment: forged }]), 'BAD-forged-unknown')
    await reject('path plus attachment', appendImage('BAD-both', [{ type: 'image', path: 'assets/blue.png', attachment: refBlue }]), 'BAD-both')
    await reject('data uri', appendImage('BAD-data', [{ type: 'image', data: 'data:image/png;base64,' + f.blue.toString('base64') }]), 'BAD-data')
    await reject('offloaded flag', appendImage('BAD-offloaded', [{ type: 'image', path: 'assets/blue.png', offloaded: true }]), 'BAD-offloaded')
    await reject('replace original ref', { ops: [{ op: 'setContent', text: 'Keep me', content: [{ type: 'text', text: 'Keep me' }, { type: 'image', attachment: forged }] }] }, 'abababababab')
    await reject('assistant image', { ops: [{ op: 'appendToLastAssistant', blocks: [{ type: 'text', text: 'BAD-assistant' }, { type: 'image', path: 'assets/blue.png' }] }] }, 'BAD-assistant')
    await reject('tool image', { ops: [{ op: 'appendToFirstTool', blocks: [{ type: 'text', text: 'BAD-tool' }, { type: 'image', path: 'assets/blue.png' }] }] }, 'BAD-tool')
    raw = await s.readEvents()
    for (const token of badTokens) assert.ok(!JSON.stringify(raw).includes(token), 'rejected content must not enter the raw session log: ' + token)
    assert.deepEqual(nativeRefsInItems(exportedItems()), [refBlue], 'after all refusals the valid image history is intact')
    assert.deepEqual(imageRefs(adapter.calls.at(-1).messages), [refBlue])

    // ---- 9b. Same local path, different execution host. No remote shell or network needed. ----
    const directories = ctx.get('workingDirectory')
    const remote = { id: 'offline-remote', cwd: '/project' }
    const localImage = fs.realpathSync(path.join(workspace, 'assets', 'alpha.png'))
    const draft = item => {
      const doc = JSON.parse(fs.readFileSync(transcriptFile, 'utf8'))
      doc.items.push(item)
      return JSON.stringify(doc)
    }
    const imageDraft = label => draft(appendImage(label, [{ type: 'image', path: 'assets/alpha.png' }]).ops[0].item)
    const open = fs.promises.open
    let opens = 0
    let onOpen
    fs.promises.open = async (file, ...args) => {
      if (file === localImage) {
        opens++
        onOpen?.()
      }
      return open(file, ...args)
    }
    try {
      await directories.setHost(agent.agent, remote)
      assert.deepEqual(directories.host(s), remote)
      assert.equal(directories.get(s), workspace)
      const objects = objectFiles()
      fs.writeFileSync(transcriptFile, imageDraft('remote draft'))
      adapter.plan.push(say('remote-ok'))
      turn = await sendTurn('Check isolation')
      assert.equal(opens, 0, 'remote session must not open the local image')
      assert.deepEqual(objectFiles(), objects)
      assert.match(textBlocks(turn.calls[0].messages).at(-1), /image edits need a session workspace directory/)
      assert.deepEqual(imageRefs(turn.calls[0].messages), [refBlue])
      assert.ok(!JSON.stringify(turn.events).includes('remote draft'))

      // ---- 9c. Local positive control: replace the draft during the first image open. ----
      await directories.setHost(agent.agent, null)
      assert.equal(directories.host(s), undefined)
      const newer = draft({ role: 'user', content: text('newer draft') })
      onOpen = () => { if (opens === 1) fs.writeFileSync(transcriptFile, newer) }
      fs.writeFileSync(transcriptFile, imageDraft('superseded draft'))
      const rejected = rejectedCount()
      adapter.plan.push(say('race-ok'))
      turn = await sendTurn('Check concurrent edit')
      assert.ok(opens > 0, 'local session opens the same image and triggers the racing write')
      assert.ok(userMessage(turn.calls[0].messages, 'newer draft'), 'a single racing write is adopted immediately')
      assert.ok(userMessage(exportedItems(), 'newer draft'))
      assert.deepEqual(imageRefs(turn.calls[0].messages), [refBlue])
      assert.ok(!JSON.stringify(turn.events).includes('superseded draft'))

      // Continuous writes exhaust the retry budget. Leave the last version for the next request.
      const base = JSON.parse(fs.readFileSync(transcriptFile, 'utf8'))
      let latest
      onOpen = () => {
        const item = appendImage(`racing ${opens}`, [{ type: 'image', path: 'assets/alpha.png' }]).ops[0].item
        latest = JSON.stringify({ ...base, items: [...base.items, item] })
        fs.writeFileSync(transcriptFile, latest)
      }
      onOpen()
      adapter.plan.push(say('busy-ok'))
      turn = await sendTurn('Check continuous edits')
      assert.ok(fs.readFileSync(transcriptFile, 'utf8') === latest, 'the latest draft survives byte for byte')
      assert.equal(rejectedCount(), rejected)
      assert.match(textBlocks(turn.calls[0].messages).at(-1), /newer draft was kept/)
      assert.deepEqual(imageRefs(turn.calls[0].messages), [refBlue])
      assert.ok(!JSON.stringify(turn.events).includes('racing '))
    } finally {
      fs.promises.open = open
    }
    adapter.plan.push(say('adopted'))
    turn = await sendTurn('Continue after edit')
    assert.ok(userMessage(turn.calls[0].messages, `racing ${opens}`))
    assert.ok(userMessage(turn.calls[0].messages, 'Check continuous edits'))
    assert.deepEqual(imageRefs(turn.calls[0].messages), [refBlue, refAlpha])
    await editTurn('remove racing image', 'Clean up', { ops: [{ op: 'removeItem', text: `racing ${opens}` }] })
    console.log('PASS remote isolation and concurrent edit: no local open, newer draft kept then adopted')

    // ---- 10. Restart: resume rebuilds the context from the persisted log; image still arrives. ----
    const eventsBeforeRestart = await s.readEvents()
    await agent.dispose()
    await live.ctx.fiber.dispose()
    live = await openContext()
    adapter = live.adapter
    const resumed = await live.ctx.agents.resume({
      resumeSessionId: SESSION,
      agentOptions: { provider: 'offline', model: 'vision' },
      setup: async agentCtx => { await live.ctx.agentPresets.mount(agentCtx, 'freehand') },
    })
    assert.equal(live.ctx.agentPresets.presetForSession(resumed.agent.session), 'freehand')
    active = resumed
    live.adapter.plan.push(say('resumed-ok'))
    resumed.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('After restart') }))
    await resumed.agent.whenIdle()
    const resumedEvents = await resumed.agent.session.readEvents()
    assert.equal(resumedEvents.at(-1)?.data?.reason?.kind, 'completed', JSON.stringify(resumedEvents.at(-1)?.data?.reason))
    assert.deepEqual(resumedEvents.slice(0, eventsBeforeRestart.length), eventsBeforeRestart, 'resume keeps the original event log')
    assert.equal(live.adapter.calls.length, 1)
    const resumedCall = live.adapter.calls[0]
    assertTools(resumedCall)
    const resumedImages = imageBlocks(resumedCall.messages)
    assert.equal(resumedImages.length, 1, 'the resumed vision request still carries the native image')
    assert.deepEqual(resumedImages[0].block.attachment, refBlue)
    await assertReadable(resumedImages[0].block.attachment, f.blue)
    assert.deepEqual(nativeRefsInItems(exportedItems()), [refBlue])
    assert.equal(JSON.stringify(resumedCall.messages).includes('assets/'), false, 'no path was persisted across restart')
    console.log('PASS resume: native image readable after context rebuild')

    // ---- 10b. The session changes its working directory through the native service. ----
    // The new relative path must resolve against the current directory; paths that only existed
    // under the creation directory are now outside it and must be refused without touching history.
    const workingDirectory = live.ctx.get('workingDirectory')
    assert.ok(workingDirectory && typeof workingDirectory.set === 'function' && typeof workingDirectory.get === 'function',
      'the host exposes the native working-directory service')
    const sub = path.join(workspace, 'sub')
    fs.mkdirSync(sub, { recursive: true })
    fs.writeFileSync(path.join(sub, 'nested.png'), f.blue)
    // A native directory move queues its own notice for the next step. It is delivered with the
    // next turn (no separate model call), and the model sees the host's working-directory notice.
    const changedTo = await workingDirectory.set(resumed.agent, sub)
    await resumed.agent.whenIdle()
    // The native move queues a model-visible notice for the next step. A plain follow-up turn
    // receives it; assert that host notice here, then continue with Bash-edit turns.
    live.adapter.plan.push(say('moved'))
    turn = await sendTurn('Directory move notice')
    assert.equal(turn.calls.length, 1, 'the queued native notice is delivered with the next turn')
    assertTools(turn.calls[0])
    assert.ok(turn.calls[0].messages.some(m => m.role === 'user' && m.source?.kind === 'working-directory'),
      'the native working-directory notice is delivered to the model')
    assert.ok(textBlocks(turn.calls[0].messages).some(value => value.includes('The working directory changed from')),
      'the model is told the working directory changed')
    assert.equal(changedTo, fs.realpathSync(sub), 'the native service committed the subdirectory')
    assert.equal(workingDirectory.get(resumed.agent.session), changedTo, 'the session now runs in the subdirectory')
    assert.equal(resumed.agent.session.header.cwd, workspace, 'the creation directory in the header is unchanged')
    const nestedRef = { ...refBlue }
    // Old paths are outside the current directory and refused; then the new relative path is accepted.
    await reject('old relative path after cd', appendImage('BAD-old-relative', [{ type: 'image', path: 'assets/blue.png' }]), 'BAD-old-relative')
    await reject('old absolute path after cd', appendImage('BAD-old-absolute', [{ type: 'image', path: path.join(workspace, 'assets', 'blue.png') }]), 'BAD-old-absolute')
    turn = await editTurn('new relative path after cd', 'In sub', { ops: [
      { op: 'append', item: { role: 'user', content: [{ type: 'text', text: 'Sub sketch' }, { type: 'image', path: 'nested.png' }] } },
    ] })
    assert.equal(turn.calls.length, 2); assertTools(turn.calls[0]); assertTools(turn.calls[1])
    const afterSwitch = imageBlocks(turn.calls[1].messages)
    assert.equal(afterSwitch.length, 2, 'the earlier native image and the new subdirectory image both arrive')
    assert.deepEqual(afterSwitch[0].block.attachment, refBlue, 'history before the directory change is kept')
    assert.deepEqual(afterSwitch[1].block.attachment, nestedRef, 'nested.png resolves to the same content-addressed image')
    assert.deepEqual(nativeRefsInItems(exportedItems()), [refBlue, nestedRef])
    await assertReadable(nestedRef, f.blue)
    // Returning to the original directory makes the original relative path available again.
    assert.equal(await workingDirectory.set(resumed.agent, workspace), fs.realpathSync(workspace))
    await resumed.agent.whenIdle()
    assert.equal(workingDirectory.get(resumed.agent.session), fs.realpathSync(workspace))
    turn = await editTurn('relative path after returning', 'Back in root', { ops: [
      { op: 'append', item: { role: 'user', content: [{ type: 'text', text: 'Root sketch' }, { type: 'image', path: 'top.png' }] } },
    ] })
    assert.equal(turn.calls.length, 2); assertTools(turn.calls[0]); assertTools(turn.calls[1])
    const afterReturn = imageBlocks(turn.calls[1].messages)
    assert.equal(afterReturn.length, 3)
    const refTop = afterReturn[2].block.attachment
    assert.equal(refTop.attachmentId, 'sha256:' + sha256(f.top))
    assert.equal(refTop.width, 10); assert.equal(refTop.height, 10)
    await assertReadable(refTop, f.top)
    assert.deepEqual(nativeRefsInItems(exportedItems()), [refBlue, nestedRef, refTop])
    console.log('PASS working directory: new relative path works after switch; old paths refused; returning restores root paths')

    // ---- 11. Real DeepSeek adapter wire form: synthetic fetch only, no network, inline native base64 image. ----
    const wire = { requests: [], messages: [], files: [] }
    fetchStub = async (url, init = {}) => {
      const target = String(url)
      assert.ok(target.startsWith('http://offline.invalid/anthropic/'), 'offline test refuses any non-stub URL: ' + target)
      if (target.includes('/files')) {
        wire.files.push({ url: target, method: init.method })
        return new Response(JSON.stringify({ error: { message: 'offline fixture: Files API unavailable' } }), { status: 404, headers: { 'content-type': 'application/json' } })
      }
      assert.ok(target.endsWith('/messages'), 'unexpected wire URL ' + target)
      const body = JSON.parse(init.body)
      wire.messages.push(body)
      const frames = [
        ['message_start', { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'wire-ok' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }],
        ['message_stop', { type: 'message_stop' }],
      ]
      const sse = frames.map(([event, payload]) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`).join('')
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    globalThis.fetch = fetchStub
    const connection = resolveAdapterOptions({
      baseURL: 'http://offline.invalid/anthropic', thinking: 'disabled', maxTokens: 4096,
      fileUploadMaxRetries: 0, fileUploadRetryDelayMs: 1, filesApiTimeoutMs: 1000,
      models: [{ id: 'vision', name: 'Offline Vision', inputModalities: ['text', 'image'], contextWindow: 128000 }],
    })
    const wireAdapter = new DeepSeekAdapter({
      options: () => connection,
      resolveAttachments: () => live.ctx.get('attachments'),
      resolveImageAccess: (store, ref) => resolveImageAttachmentAccess(store, hostPath => live.ctx.get('fs')?.processPathFromHostPath(hostPath), ref),
      resolveAuth: async () => ({ headers: { 'x-api-key': 'offline-placeholder-not-a-credential' } }),
      resolveUserId: () => 'offline-image-test-user',
      prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
    })
    live.ctx.llm.registerAdapter(['wire-vision'], wireAdapter)
    resumed.agent.model.select({ provider: 'wire-vision', model: 'vision' })
    resumed.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('Wire check') }))
    await resumed.agent.whenIdle()
    const wireEvents = await resumed.agent.session.readEvents()
    assert.equal(wireEvents.at(-1)?.data?.reason?.kind, 'completed', 'wire turn completes: ' + JSON.stringify(wireEvents.at(-1)?.data?.reason))
    assert.equal(wire.messages.length, 1, 'exactly one synthetic /messages request is serialized')
    const wireBody = wire.messages[0]
    assert.deepEqual((wireBody.tools ?? []).map(tool => tool.name), ['bash'], 'the serialized wire request offers only bash')
    const wireImages = wireBody.messages.flatMap(message => (Array.isArray(message.content) ? message.content : []).filter(block => block.type === 'image'))
    assert.equal(wireImages.length, 3, 'the wire body carries three native image content blocks (blue twice + subdirectory sketch + top)')
    const distinctWireIds = new Set(wireImages.map(block => block.source.type === 'base64' ? sha256(Buffer.from(block.source.data, 'base64')) : ''))
    assert.deepEqual([...distinctWireIds].sort(), [refBlue.attachmentId.slice(7), refTop.attachmentId.slice(7)].sort(),
      'the wire images decode to the blue and top native bytes; repeated reference stays inline')
    for (const block of wireImages) {
      assert.deepEqual(Object.keys(block).sort(), ['source', 'type'])
      assert.equal(block.source.type, 'base64')
      assert.equal(block.source.media_type, 'image/png')
    }
    const wireText = wireBody.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(block => block.type === 'text').map(block => block.text)
    assert.ok(wireText.some(value => value.includes(refBlue.attachmentId)), 'the native request handle names the durable attachment')
    for (const file of wire.files) assert.equal(file.url, 'http://offline.invalid/anthropic/v1/files')
    console.log('PASS wire: real DeepSeek adapter serialized a native base64 image block and only bash')

    console.log(`PASS test-image (${storage}): native image add/modify/remove/readd, text-only fallback, ${refusalCount} refusals, resume, working directory switch, wire image`)
  } finally {
    globalThis.fetch = originalFetch
    try { if (live) await live.ctx.fiber.dispose() } catch { /* best effort */ }
    const realRoot = fs.realpathSync(root)
    if (path.dirname(realRoot) !== fs.realpathSync(os.tmpdir()) || !/^dsh-freehand-image-[A-Za-z0-9]{6}$/.test(path.basename(realRoot))) {
      throw Error('unexpected test directory: ' + realRoot)
    }
    // Native attachment objects are read-only and the workspace contains synthetic junctions:
    // remove links themselves (never their targets), then clear read-only bits before removal.
    const detachLinks = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const target = path.join(dir, entry.name)
        if (entry.isSymbolicLink()) { fs.unlinkSync(target); continue }
        if (entry.isDirectory()) detachLinks(target)
        else try { fs.chmodSync(target, 0o666) } catch { /* best effort */ }
      }
    }
    try { detachLinks(realRoot) } catch { /* best effort */ }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { fs.rmSync(realRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); break } catch (error) {
        if (attempt === 4) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
      }
    }
  }
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, error => console.error(error))
