'use strict'
// Integration test: the FreeHand transcript is edited by the real `bash` tool running real
// commands in the session's own directory, and the host keeps the acceptance, rollback and
// recovery contract around each request. Only the model is scripted.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { plugin, expand, classify, estimate, createSync } = require('./bundle/context.cjs')
const { create: createTranscript, serialize } = require('./bundle/transcript.cjs')

const load = name => require(require.resolve('@deepseek-ai/' + name, { paths: [process.env.DSH_INSTALL_DIR] }))
const dsh = name => load('dsh-' + name)
const { Context } = load('cordis')
const { LlmAdapter, LlmError, createUserMessage, isAgentLoopRequest } = dsh('llm')

const SESSION = 'bash-test'
const text = value => [{ type: 'text', text: value }]
const show = messages => messages.map(m => m.content[0]?.text ?? m.content[0]?.id)
const has = (messages, value) => messages.some(m => m.content.some(b => b.type === 'text' && b.text === value))
const storage = process.argv.includes('--sqlite') ? 'session-persistence-sqlite' : 'session-persistence-jsonl'
const retryPolicy = { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 }

/** One entry per downstream model call: a tool call, an answer, or a scripted failure. */
class Scripted extends LlmAdapter {
  constructor() {
    super()
    this.name = 'scripted'
    this.plan = []
    this.calls = []
    this.summaries = []
    this.toolCalls = 0
  }
  providerInfo(provider) { return { id: provider, name: `scripted:${provider}` } }
  providerRetryPolicy() { return retryPolicy }
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 } } }
  async *stream(options) {
    // The bounded forced summary is an auxiliary call: scripted separately, never a plan entry.
    if (options.purpose !== undefined) {
      this.summaries.push({ purpose: options.purpose, provider: options.provider, model: options.model,
        messages: options.messages, tools: options.tools })
      if (this.summaryFails) {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'scripted summary failure', code: 'SERVER' } } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'CHECKPOINT: earlier work condensed by the scripted summarizer.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    this.calls.push({ provider: options.provider, model: options.model, messages: options.messages })
    const step = this.plan.shift()
    if (!step) throw Error('scripted plan ran out after ' + this.calls.length + ' calls')
    if (step.blocks?.some(b => b.type === 'tool-call')) this.toolCalls += 1
    // Runs while the turn is in flight, the way a person typing lands after the export.
    step.during?.()
    if (step.fail) {
      throw LlmError.fromFailure({ message: step.fail.message, code: step.fail.code, ...step.fail.status ? { status: step.fail.status } : {} })
    }
    for (const block of step.blocks) {
      yield { type: 'block-start', index: 0, blockType: block.type }
      yield { type: 'block-end', index: 0, block }
    }
    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 0 } }
    yield { type: 'finish', reason: { kind: step.blocks.some(b => b.type === 'tool-call') ? 'tool-calls' : 'stop' } }
  }
}

const bash = (command, description) => ({ blocks: [{ type: 'tool-call', id: 'call-' + Math.random().toString(36).slice(2, 10), name: 'bash', arguments: JSON.stringify({ command, description }) }] })
const say = value => ({ blocks: [{ type: 'text', text: value }] })
const refuse = (code, status) => ({ fail: { code, message: 'scripted ' + code, ...status ? { status } : {} } })

const items = file => JSON.parse(fs.readFileSync(file, 'utf8')).items
const insertAfter = (dir, line, literal) =>
  `cd "${dir.replace(/\\/g, '/')}" && { head -n ${line} transcript.json; `
  + `printf '%s\\n' '${literal}'; tail -n +${line + 1} transcript.json; } > .edit && mv .edit transcript.json`

async function open(root, resume) {
  const ctx = new Context()
  const mount = async (name, config = {}) => { const mod = dsh(name); await ctx.plugin(mod.default ?? mod, config) }
  for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
    'tools', 'tool-registry-native', 'agent', storage, 'agent-loop', 'llm-retry', 'token-meter']) {
    await mount(name, name === storage ? { root, compression: 'none' } : {})
  }
  // `tool-bash` stays pending until the shell, environment, filesystem and working-directory
  // services it declares exist; the Desktop composition mounts the same rows.
  for (const name of ['fs-local', 'working-directory', 'subprocess-local', 'shell-env', 'bash-local', 'tool-bash']) await mount(name)
  const adapter = new Scripted()
  ctx.llm.registerAdapter(['scripted'], adapter)
  const store = createTranscript(path.join(root, 'freehand'))
  const handle = resume
    ? await ctx.agents.resume({ resumeSessionId: SESSION, agentOptions: { provider: 'scripted', model: 'model-a' } })
    : await ctx.agents.create({ sessionId: SESSION, agentOptions: { provider: 'scripted', model: 'model-a' } })
  await ctx.plugin(plugin({ isAgentLoopRequest, sessionOf: id => id === SESSION ? handle.agent.session : undefined, store }))
  return { ctx, adapter, store, agent: handle.agent, session: handle.agent.session, dir: store.dir(SESSION), file: store.file(SESSION) }
}

async function turn(harness, prompt) {
  harness.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(prompt) }))
  await harness.agent.whenIdle()
  const events = await harness.session.readEvents()
  return { end: events.at(-1), events }
}

const expectCompleted = ({ end }) => assert.equal(end?.data.reason?.kind, 'completed', JSON.stringify(end?.data?.reason))
const expectFailed = ({ end }, code) => {
  assert.equal(end?.data.reason?.kind, 'error', JSON.stringify(end?.data?.reason))
  assert.equal(end.data.reason.error.code, code, JSON.stringify(end.data.reason.error))
}

async function main() {
  const root = fs.mkdtempSync(path.join(__dirname, 'test-run-'))
  console.log(storage, 'Test directory:', root)
  let h
  try {
    h = await open(root, false)
    const { adapter, session, file, dir } = h
    const system = () => adapter.calls[0].messages[0].content[0].text

    // 1. The editable file is exported before the first request without host-private state.
    adapter.plan.push(say('answer1'))
    await turn(h, 'A')
    assert.equal(adapter.calls.length, 1)
    const statusLine = adapter.calls[0].messages.at(-1).content[0].text
    assert.match(statusLine,
      new RegExp('^<system-reminder>\\n\\[harness\\] turn 1 \\| context ~'
        + estimate(adapter.calls[0].messages.slice(0, -1)) + ' tokens / 128000 \\| [\\d.]+ min elapsed \\| cost unknown\\n</system-reminder>$'),
      'the per-turn status line reports turn, estimated context against the route window, elapsed time and an unknown cost')
    const exported = items(file)
    assert.deepEqual(exported.map(m => m.role), ['user'], 'only the conversation is exported')
    assert.ok(exported.every(m => m.source === undefined), 'the editable file must not carry provider-private state')
    assert.ok(!fs.readFileSync(file, 'utf8').includes('replayState'))
    assert.equal(fs.readdirSync(dir).filter(n => n.endsWith('.tmp')).length, 0, 'the atomic write leaves no temporary file')

    // 2. The model edits the file with real bash: shorten one item, then insert another.
    adapter.plan.push(bash(`cd "${dir.replace(/\\/g, '/')}" && sed -i 's/"answer1"/"a1"/' transcript.json && grep -c role transcript.json`,
      'Shorten one history item'))
    adapter.plan.push({ ...bash(insertAfter(dir, 4, '  {"role":"user","content":[{"type":"text","text":"inserted"}]},'),
      'Insert a history item'),
    // A person answering while the tool runs appends after the export boundary.
    during: () => session.append('user/message',
      { id: randomUUID(), role: 'user', source: { kind: 'user' },
        content: text('typed while you worked') }, { surfaceOp: 'append' }) })
    adapter.plan.push(say('answer2'))
    expectCompleted(await turn(h, 'B'))
    const edited = adapter.calls.at(-1).messages
    assert.deepEqual(show(edited).slice(1, 5), ['A', 'inserted', 'a1', 'B'], 'the edited history reaches the model in file order')
    assert.equal(edited[5].role, 'assistant', 'this turn\'s tool call is kept after the edited prefix')
    assert.equal(edited[6].role, 'tool', 'this turn\'s tool result is kept after the edited prefix')
    assert.equal(edited[6].content[0].text, '3\n', 'the bash tool really ran `grep -c role` in the session directory')
    assert.ok(items(file).some(m => m.content?.[0]?.text === 'inserted'), 'the adopted edit is exported again')
    assert.ok(show(edited).includes('typed while you worked'), 'a user message appended during the turn survives the edit')
    assert.ok(show(edited).indexOf('typed while you worked') > show(edited).indexOf('a1'), 'and it stays after the edited prefix')

    // 3. A forged revision is refused and the previous history is used.
    adapter.plan.push(bash(`cd "${dir.replace(/\\/g, '/')}" && sed -i '2s/"revision": "[^"]*"/"revision": "forged"/' transcript.json`,
      'Forge the transcript revision'))
    adapter.plan.push(say('answer3'))
    await turn(h, 'C')
    assert.match(adapter.calls.at(-1).messages.at(-1).content[0].text, /rejected \(stale edit\)/)
    assert.ok(fs.existsSync(path.join(dir, '.state', 'rejected-1.json')), 'the refused file is kept for diagnosis')

    // 4. A broken file keeps the previous history.
    adapter.plan.push(bash(`cd "${dir.replace(/\\/g, '/')}" && printf '{ broken' > transcript.json`, 'Truncate the transcript'))
    adapter.plan.push(say('answer4'))
    await turn(h, 'D')
    assert.match(adapter.calls.at(-1).messages.at(-1).content[0].text, /not valid JSON/)
    const restored = items(file)
    assert.ok(restored.some(m => m.content?.[0]?.text === 'A'), 'the previous history is exported again after a broken file')

    // 5. An API rejection rolls the edit back and the same turn continues.
    adapter.plan.push(bash(insertAfter(dir, 4, '  {"role":"user","content":[{"type":"text","text":"candidate"}]},'), 'Insert a candidate'))
    // A person answering while the rejected request is in flight must survive the rollback.
    adapter.plan.push({ ...refuse('INVALID_REQUEST', 400),
      during: () => session.append('user/message',
        { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: text('typed during failure') },
        { surfaceOp: 'append' }) })
    // A recovered response can itself call Bash. Its new edit has its own recovery budget.
    adapter.plan.push(bash(insertAfter(dir, 4, '  {"role":"user","content":[{"type":"text","text":"second-rejection"}]},'), 'Insert a new candidate'))
    adapter.plan.push(refuse('INVALID_REQUEST', 422))
    adapter.plan.push(say('answer5'))
    const beforeReject = adapter.calls.length
    const rejected = await turn(h, 'E')
    expectCompleted(rejected)
    assert.equal(adapter.calls.length - beforeReject, 5, 'two tool calls, two refusals and a final response')
    assert.ok(has(adapter.calls.at(-2).messages, 'second-rejection'))
    assert.ok(!has(adapter.calls.at(-1).messages, 'second-rejection'))
    assert.ok(!has(adapter.calls.at(-1).messages, 'candidate'), 'the rejected candidate is not resent')
    assert.ok(has(adapter.calls.at(-1).messages, 'typed during failure'),
      'a message appended while the request failed survives the rollback')
    assert.ok(has(adapter.calls.at(-1).messages, 'E'),
      'the turn\'s own user message survives the rollback')
    assert.ok(!items(file).some(m => m.content?.[0]?.text === 'candidate'), 'the file is exported from the restored history')

    // 6. A transport failure is not an edit rejection: the candidate stays, the turn fails.
    adapter.plan.push(bash(insertAfter(dir, 4, '  {"role":"user","content":[{"type":"text","text":"candidate2"}]},'), 'Insert another candidate'))
    adapter.plan.push(refuse('RATE_LIMIT', 429))
    const transport = await turn(h, 'F')
    expectFailed(transport, 'RATE_LIMIT')
    assert.equal(classify(transport.end.data.reason.error), 'transient')
    assert.ok(has(expand(await session.deriveMessages()), 'candidate2'), 'a transport failure keeps the candidate instead of rolling back')

    // 7. Cancellation keeps the candidate too.
    adapter.plan.push(bash(insertAfter(dir, 4, '  {"role":"user","content":[{"type":"text","text":"candidate3"}]},'), 'Insert one more candidate'))
    adapter.plan.push(refuse('ABORTED'))
    const cancelled = await turn(h, 'G')
    expectFailed(cancelled, 'ABORTED')
    assert.equal(classify(cancelled.end.data.reason.error), 'cancelled')
    assert.ok(has(expand(await session.deriveMessages()), 'candidate3'), 'cancellation must not roll back an edit')

    // 8. Overflow with a pending edit falls back once, then proceeds.
    adapter.plan.push(bash(insertAfter(dir, 4, '  {"role":"user","content":[{"type":"text","text":"toobig"}]},'), 'Insert a large candidate'))
    adapter.plan.push(refuse('CONTEXT_WINDOW_EXCEEDED'))
    adapter.plan.push(say('answer8'))
    const overflow = await turn(h, 'H')
    expectCompleted(overflow)
    assert.ok(!has(adapter.calls.at(-1).messages, 'toobig'))
    assert.match(adapter.calls.at(-1).messages.at(-1).content[0].text, /no longer fit the model window/)

    // 8b. Overflow with nothing edited: one bounded forced summary, newest input kept.
    adapter.plan.push(refuse('CONTEXT_WINDOW_EXCEEDED'))
    adapter.plan.push(say('answer8b'))
    const bare = await turn(h, 'H2')
    expectCompleted(bare)
    assert.equal(adapter.summaries.length, 1, 'exactly one bounded summary call')
    const summaryCall = adapter.summaries[0]
    assert.equal(summaryCall.purpose, 'compaction', 'the summary is an auxiliary request, not a turn')
    assert.deepEqual(summaryCall.tools, [], 'the summary cannot call tools')
    assert.ok(!has(summaryCall.messages, 'H2'), 'the newest input is not part of the summarized span')
    const afterSummary = adapter.calls.at(-1).messages
    const summaries = afterSummary.filter(m => String(m.content[0]?.text ?? '').startsWith('The conversation history before this point'))
    assert.equal(summaries.length, 1, 'the retried request carries exactly one checkpoint message')
    assert.ok(afterSummary.length < adapter.calls.at(-2).messages.length,
      'the condensed history is smaller than the request that overflowed: '
      + afterSummary.length + ' vs ' + adapter.calls.at(-2).messages.length)
    assert.ok(afterSummary.indexOf(summaries[0]) < show(afterSummary).indexOf('H2'),
      'the checkpoint sits before the newest input it does not replace')
    assert.ok(has(afterSummary, 'H2'), 'the newest input survives the forced summary: ' + JSON.stringify(show(afterSummary)))
    const summarized = expand(await session.deriveMessages())
    const callIdsS = summarized.filter(m => m.role === 'assistant').flatMap(m => m.content.filter(b => b.type === 'tool-call').map(b => b.id))
    assert.deepEqual(summarized.filter(m => m.role === 'tool').map(m => m.toolCallId), callIdsS,
      'the forced summary keeps every tool call paired with its result')

    // 8c. A summary that cannot be produced changes nothing and leaves the provider's error.
    const checkpoints = async () => expand(await session.deriveMessages())
      .filter(m => String(m.content[0]?.text ?? '').startsWith('The conversation history before this point')).length
    const before8c = await checkpoints()
    adapter.summaryFails = true
    adapter.plan.push(refuse('CONTEXT_WINDOW_EXCEEDED'))
    expectFailed(await turn(h, 'H3'), 'CONTEXT_WINDOW_EXCEEDED')
    adapter.summaryFails = false
    assert.ok(has(expand(await session.deriveMessages()), 'H3'), 'a failed summary does not drop the newest input')
    assert.equal(await checkpoints(), before8c, 'a failed summary adds no checkpoint')

    // 9. No tool is replayed: one result per call in the whole history.
    const final = expand(await session.deriveMessages())
    const callIds = final.filter(m => m.role === 'assistant').flatMap(m => m.content.filter(b => b.type === 'tool-call').map(b => b.id))
    const resultIds = final.filter(m => m.role === 'tool').map(m => m.toolCallId)
    assert.deepEqual(resultIds, callIds, 'every tool call has exactly one result, in order, and none repeats')
    assert.equal(new Set(callIds).size, callIds.length)
    assert.ok(callIds.length <= adapter.toolCalls, 'the history never holds more tool calls than were issued')

    // 10. One directory per session; nothing can point a session at another one's file.
    const other = createTranscript(path.join(root, 'freehand'))
    assert.notEqual(other.dir('a'), other.dir('b'))
    assert.ok(other.dir('../escape').startsWith(other.root + path.sep), 'a session id cannot escape the root')
    fs.writeFileSync(path.join(other.dir('a'), 'owner.json'), JSON.stringify({ sessionId: 'someone-else' }))
    assert.throws(() => createTranscript(path.join(root, 'freehand')).dir('a'), /another session/)
    const owner = path.join(other.dir('a'), 'owner.json')
    fs.writeFileSync(owner, '{')
    assert.throws(() => createTranscript(other.root).dir('a'), SyntaxError)
    assert.equal(fs.readFileSync(owner, 'utf8'), '{')
    const stateDir = path.join(other.dir('b'), '.state')
    assert.equal(other.keepRejected('b', 'first'), 1)
    const meta = path.join(stateDir, 'meta.json')
    fs.writeFileSync(meta, '{')
    assert.throws(() => other.keepRejected('b', 'broken'), SyntaxError)
    fs.writeFileSync(meta, '{"rejected":-1}')
    assert.throws(() => other.keepRejected('b', 'invalid'), /invalid rejected/)
    fs.writeFileSync(meta, '{"rejected":0}')
    assert.equal(other.keepRejected('b', 'second'), 2)
    assert.equal(fs.readFileSync(path.join(stateDir, 'rejected-1.json'), 'utf8'), 'first')

    // 10. Restart rebuilds the same history from the committed log, and keeps editing.
    const before = show(final)
    const sysBefore = system()
    await h.ctx.fiber.dispose()
    h = await open(root, true)
    const rebuilt = expand(await h.session.deriveMessages())
    assert.deepEqual(show(rebuilt), before, 'resume rebuilds the edited history from the log')
    assert.equal(h.adapter.calls.length, 0)
    h.adapter.plan.push(say('answer9'))
    await turn(h, 'I')
    assert.deepEqual(h.adapter.calls[0].messages[0].content[0].text, sysBefore, 'the system prompt is stable across restart')
    assert.equal(show(h.adapter.calls[0].messages).at(-2), 'I')
    assert.ok(!fs.readFileSync(h.file, 'utf8').includes('replayState'))

    // 11. An edit the previous run left unsent is recovered and confirmed against the log.
    const dirOf = h.dir
    const draft = JSON.parse(fs.readFileSync(h.file, 'utf8'))
    draft.items[0].content = text('renamed before the restart')
    fs.writeFileSync(h.file, serialize(draft))
    await h.ctx.fiber.dispose()

    h = await open(root, true)
    h.adapter.plan.push(say('answer10'))
    expectCompleted(await turn(h, 'J'))
    assert.match(h.adapter.calls[0].messages.at(-1).content[0].text, /edit your previous run left/)
    assert.ok(has(h.adapter.calls[0].messages, 'renamed before the restart'),
      'an unsent edit is adopted after the restart')
    assert.ok(has(h.adapter.calls[0].messages, 'J'), 'the new turn is kept after the recovered edit')
    assert.equal(h.session.id, SESSION, 'the same session is resumed')

    // 12. A candidate the previous run applied but never got accepted is rolled back from the log.
    h.adapter.plan.push(bash(insertAfter(dirOf, 4,
      '  {"role":"user","content":[{"type":"text","text":"unaccepted"}]},'), 'Insert a candidate'))
    h.adapter.plan.push(refuse('RATE_LIMIT', 429))
    const failedK = await turn(h, 'K')
    expectFailed(failedK, 'RATE_LIMIT')
    assert.equal(show(expand(await h.session.deriveMessages())).filter(t => t === 'unaccepted').length, 1,
      'the candidate was adopted before the request failed')
    await h.ctx.fiber.dispose()
    h = await open(root, true)
    let restores = 0
    const recovery = {
      id: SESSION, surface: h.session.surface,
      readEvents: async () => { throw Error('log unavailable') },
      append: () => ({ seq: ++restores }),
    }
    const probe = createSync({}, recovery)
    await assert.rejects(probe.reconcile(), /log unavailable/)
    assert.ok(!probe.reconciled)
    recovery.readEvents = cursor => h.session.readEvents(cursor)
    await probe.reconcile()
    await probe.reconcile()
    assert.equal(restores, 1, 'retry from durable log exactly once')
    h.adapter.plan.push(say('answer11'))
    expectCompleted(await turn(h, 'L'))
    const recovered = h.adapter.calls[0].messages
    assert.match(recovered.at(-1).content[0].text, /was never accepted/)
    assert.ok(!has(recovered, 'unaccepted'), 'the unaccepted candidate is not resent after a restart')
    assert.ok(has(recovered, 'K'), 'the turn that produced it survives the rollback')
    assert.ok(has(recovered, 'renamed before the restart'), 'the last accepted history is still there')
    const fresh = JSON.parse(fs.readFileSync(h.file, 'utf8'))
    fresh.items[0].content = text('fresh after recovery')
    fs.writeFileSync(h.file, serialize(fresh))
    h.adapter.plan.push(say('edited after recovery'))
    expectCompleted(await turn(h, 'L2'))
    assert.ok(has(h.adapter.calls.at(-1).messages, 'fresh after recovery'))
    assert.ok(!has(h.adapter.calls.at(-1).messages, 'unaccepted'))
    assert.ok(fs.readFileSync(h.file, 'utf8').includes('fresh after recovery'))

    // 13. A transcript that belongs to no version of this conversation is kept as a conflict copy.
    fs.writeFileSync(h.file, serialize({ revision: 'not-a-version',
      items: [{ role: 'user', content: text('a document from somewhere else') }] }))
    await h.ctx.fiber.dispose()
    h = await open(root, true)
    h.adapter.plan.push(say('answer12'))
    expectCompleted(await turn(h, 'M'))
    assert.match(h.adapter.calls[0].messages.at(-1).content[0].text, /could not be tied to a version/)
    assert.ok(!has(h.adapter.calls[0].messages, 'a document from somewhere else'))
    assert.ok(fs.readdirSync(path.join(h.dir, '.state')).some(n => /^rejected-\d+\.json$/.test(n)),
      'the unconfirmable file is kept as a conflict copy')

    console.log('PASS real bash edit, isolation, stale/broken edits, rollback, transport, cancel, bounded summary, restart recovery')
  } finally {
    if (h) { try { await h.ctx.fiber.dispose() } catch { /* disposed by the restart scenario */ } }
    if (path.dirname(root) !== __dirname || !/^test-run-[a-zA-Z0-9]{6}$/.test(path.basename(root)) || fs.realpathSync(root) !== root) {
      throw Error('unexpected test directory')
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, e => console.error(e))
