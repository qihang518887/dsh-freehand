const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { snapshot, applyEdit, plugin, view } = require('./bundle/context.cjs')
const { create: createTranscript } = require('./bundle/transcript.cjs')
const load = name => require(require.resolve('@deepseek-ai/' + name, { paths: [process.env.DSH_INSTALL_DIR] }))
const dsh = name => load('dsh-' + name)
const { Context } = load('cordis')
const { LlmAdapter, LlmError, createUserMessage, isAgentLoopRequest } = dsh('llm')
const { isAppendSurfaceEvent } = dsh('session')

const text = value => [{ type: 'text', text: value }]
const show = messages => messages.map(m => m.content[0]?.text ?? m.content[0]?.id)
const byText = (messages, value) => messages.find(m => m.content.some(b => b.type === 'text' && b.text === value))
const storage = process.argv.includes('--sqlite') ? 'session-persistence-sqlite' : 'session-persistence-jsonl'
const retryPolicy = { mode: 'normal', maxRetries: 2, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }

const calls = []
const unrelatedCalls = []
const expectedUsage = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
let toolExecutions = 0
let current

class Offline extends LlmAdapter {
  constructor(name) {
    super()
    this.name = name
  }
  providerInfo(provider) { return { id: provider, name: `${this.name}:${provider}` } }
  providerRetryPolicy() { return retryPolicy }
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 } } }
  async *stream(options) {
    if (options.sessionId !== 'freehand-test' || options.purpose !== undefined || this.captureUnrelated) {
      unrelatedCalls.push({ adapter: this.name, ...options })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: text('unrelated-ok')[0] }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    calls.push({ adapter: this.name, provider: options.provider, model: options.model, messages: options.messages })
    const n = calls.length
    if (n === 5) {
      throw LlmError.fromFailure({ message: 'rate limit', code: 'RATE_LIMIT', retryable: true })
    }
    const tool = n === 1 || n === 4
    const idx = n <= 4 ? n : n - 1
    const block = tool
      ? { type: 'tool-call', id: `call${n}`, name: 'fixture', arguments: '{}' }
      : text('answer' + idx)[0]
    const usage = { inputTokens: 10 * idx, outputTokens: 4 + idx, cacheReadTokens: 2 * idx }
    expectedUsage.uncachedInputTokens += usage.inputTokens
    expectedUsage.outputTokens += usage.outputTokens
    expectedUsage.cacheReadTokens += usage.cacheReadTokens
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'usage', usage }
    yield {
      type: 'finish',
      reason: { kind: tool ? 'tool-calls' : 'stop' },
      replayState: { sig: `sig-${idx}`, adapter: this.name, provider: options.provider },
    }
  }
}

async function run(root, resume) {
  const ctx = new Context()
  try {
    for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt', 'tools', 'tool-registry-native', 'agent', storage, 'agent-loop', 'llm-retry', 'token-meter']) {
      const mod = dsh(name)
      await ctx.plugin(mod.default ?? mod, name === storage ? { root, compression: 'none' } : {})
    }
    const adapterA = new Offline('adapter-a')
    const adapterB = new Offline('adapter-b')
    ctx.llm.registerAdapter(['offline-a', 'offline-a2'], adapterA)
    ctx.llm.registerAdapter(['offline-b'], adapterB)
    const store = createTranscript(root)
    await ctx.plugin(plugin({ isAgentLoopRequest, sessions: new Set(['freehand-test']),
      resolve: () => current?.session, store, status: false }))

    ctx.tools.register(dsh('tools').defineTool({
      name: 'fixture',
      description: 'Offline test',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_, v) => text(v) },
      async execute() {
        toolExecutions += 1
        if (toolExecutions === 1) return 'verbose result'
        // Edit the exported transcript the way the model will: read the file, rewrite it, leave
        // the revision alone so the host can prove the edit belongs to this export.
        const file = store.file('freehand-test')
        const edit = JSON.parse(fs.readFileSync(file, 'utf8'))
        const [, call, result, answer, b, other, c] = edit.items
        result.content = text('short')
        edit.items = [b, other, { role: 'user', content: text('inserted') }, call, result, answer, c]
        fs.writeFileSync(file, JSON.stringify(edit, null, 2) + '\n')
        return 'edited'
      },
    }))

    const sessionId = 'freehand-test'
    const agentOptions = { provider: 'offline-a', model: 'model-a' }
    const handle = resume
      ? await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions })
      : await ctx.agents.create({ sessionId, agentOptions })
    current = handle.agent
    const s = current.session

    const sendTurn = async q => {
      current.followup(createUserMessage({ source: { kind: 'user' }, content: text(q) }))
      await current.whenIdle()
      const events = await s.readEvents()
      const end = events.at(-1)
      assert.equal(end?.data.reason?.kind, 'completed', JSON.stringify(end))
      return events
    }

    if (!resume) {
      await sendTurn('A')
      assert.equal(calls.length, 2)
      assert.equal(toolExecutions, 1)
      assert.deepEqual(calls[1].messages[2].source.replayState, { sig: 'sig-1', adapter: 'adapter-a', provider: 'offline-a' })

      await sendTurn('B')
      assert.equal(calls.length, 3)
      assert.deepEqual(byText(calls.at(-1).messages, 'answer2').source.replayState, { sig: 'sig-2', adapter: 'adapter-a', provider: 'offline-a' })

      const beforeRetryTurn = calls.length
      await sendTurn('C')
      assert.equal(calls.length - beforeRetryTurn, 3, 'tool turn with one retryable failure should issue 1 tool-call + 1 failed + 1 retry')
      assert.equal(toolExecutions, 2, 'retry must not re-run tool')
      assert.equal(calls.at(-1).provider, 'offline-a')
      assert.deepEqual(show(calls.at(-2).messages), show(calls.at(-1).messages), 'retry must resend the exact expanded history')
      assert.deepEqual(byText(calls.at(-1).messages, 'answer3').source.replayState, { sig: 'sig-3', adapter: 'adapter-a', provider: 'offline-a' })

      const beforeNormal = calls.length
      current.model.select({ provider: 'offline-a2', model: 'model-a2' })
      await sendTurn('S1')
      assert.equal(calls.length - beforeNormal, 1, 'normal expanded request should dispatch downstream exactly once')
      assert.equal(calls.at(-1).adapter, 'adapter-a')
      assert.equal(calls.at(-1).provider, 'offline-a2')
      assert.deepEqual(byText(calls.at(-1).messages, 'answer5').source.replayState, { sig: 'sig-5', adapter: 'adapter-a', provider: 'offline-a' })

      current.model.select({ provider: 'offline-b', model: 'model-b' })
      await sendTurn('S2')
      assert.equal(calls.at(-1).adapter, 'adapter-b')
      assert.equal(calls.at(-1).provider, 'offline-b')
      assert.equal(byText(calls.at(-1).messages, 'answer3').source.replayState, undefined)
      assert.equal(byText(calls.at(-1).messages, 'answer5').source.replayState, undefined)
      assert.equal(byText(calls.at(-1).messages, 'answer6').source.replayState, undefined)
      assert.equal(byText(calls.at(-1).messages, 'answer6').source.provider, 'offline-a2')

      // Unrelated session and non-main/direct llm.stream calls must bypass FreeHand expansion.
      const otherHandle = await ctx.agents.create({ sessionId: 'unrelated-session', agentOptions: { provider: 'offline-a', model: 'model-a' } })
      otherHandle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text('unrelated freehand-history-v1') }))
      await otherHandle.agent.whenIdle()
      assert.equal(unrelatedCalls.length, 1)
      assert.deepEqual(show(unrelatedCalls[0].messages), [calls[0].messages[0].content[0].text, 'unrelated freehand-history-v1'])

      const derivedWithPlaceholder = s.deriveMessages()
      assert.ok(derivedWithPlaceholder.some(m => m.content[0]?.text?.includes('[FreeHand history:')))
      for await (const _ of ctx.llm.stream({ provider: 'offline-a', model: 'model-a', sessionId, purpose: 'compaction', messages: derivedWithPlaceholder })) { /* drain */ }
      assert.equal(unrelatedCalls.length, 2)
      assert.ok(unrelatedCalls[1].messages.some(m => m.content[0]?.text?.includes('[FreeHand history:')))

      adapterA.captureUnrelated = true
      try {
        for await (const _ of ctx.llm.stream({ provider: 'offline-a', model: 'model-a', sessionId, messages: derivedWithPlaceholder })) { /* drain */ }
      } finally {
        adapterA.captureUnrelated = false
      }
      assert.equal(unrelatedCalls.length, 3)
      assert.ok(unrelatedCalls[2].messages.some(m => m.content[0]?.text?.includes('[FreeHand history:')))
    } else {
      assert.deepEqual(current.model.current(), { provider: 'offline-b', model: 'model-b' })
      await sendTurn('D')
      assert.equal(calls.at(-1).adapter, 'adapter-b')
    }

    const events = await s.readEvents()
    assert.equal(events.filter(e => e.type === 'llm/retry').length, 1, 'exactly one retry event should be recorded')
    const tokenUsage = ctx.sessionProjections.getProjections(s, ['tokenUsage']).values.tokenUsage
    assert.deepEqual(tokenUsage, expectedUsage, 'tokenUsage must match actual adapter calls without double counting')

    const original = events.filter(isAppendSurfaceEvent).map(e => dsh('session').deriveEventMessage(e)).filter(Boolean)
    const sys = calls[0].messages[0].content[0].text
    assert.deepEqual(show(original), [
      sys, 'A', 'call1', 'verbose result', 'answer2', 'B', 'answer3', 'C', 'call4', 'edited', 'answer5',
      'S1', 'answer6', 'S2', 'answer7',
      ...resume ? ['D', 'answer8'] : [],
    ])
    assert.deepEqual(show(calls.at(-1).messages), [
      sys, 'B', 'answer3', 'inserted', 'call1', 'short', 'answer2', 'C', 'call4', 'edited', 'answer5',
      'S1', 'answer6', 'S2',
      ...resume ? ['answer7', 'D'] : [],
    ])
    for (const c of calls) {
      assert.ok(!c.messages.some(m => m.content.some(b => b.type === 'text' && b.text.includes('[FreeHand history:'))), 'placeholder must never reach model')
    }

    const v = snapshot(s)
    const before = s.seq
    // An edit is the exported projection, never the host-side message objects.
    const publicItems = v.items.map(view)
    await assert.rejects(() => applyEdit(v, { revision: v.revision, items: publicItems.filter(m => m.role !== 'tool') }), /missing tool/)
    await assert.rejects(() => applyEdit(v, { revision: v.revision, items: v.items }), /protected metadata/)
    await assert.rejects(() => applyEdit(v, { revision: v.revision, items: [{ role: 'system', content: text('bad') }] }), /text edit/)
    await applyEdit(v, structuredClone({ revision: v.revision, items: publicItems }))
    assert.equal(s.seq, before)
    console.log('PASS', resume ? 'cold restore' : 'live edit', 'routing, retry, usage, isolation and history checks')

    if (resume) {
      const items = structuredClone(publicItems.filter(m => m.toolCallId !== 'call1' && m.content[0]?.id !== 'call1'))
      const answer5 = byText(items, 'answer5')
      answer5.content = text('answer5-edited')
      for (const role of ['user', 'assistant', 'user', 'assistant']) items.push({ role, content: text('new-' + role) })
      assert.ok(items.length > v.items.length)
      await applyEdit(v, { revision: v.revision, items })
      assert.ok(byText(v.items, 'answer5').source.replayState)
      assert.equal(byText(snapshot(s).items, 'answer5-edited').source.replayState, undefined)

      await sendTurn('E')
      assert.deepEqual(show(calls.at(-1).messages), [sys, ...show(items), 'E'])
      assert.equal(byText(calls.at(-1).messages, 'answer5-edited').source.replayState, undefined, 'edited assistant text must strip replayState')
      assert.deepEqual(byText(calls.at(-1).messages, 'answer7').source.replayState, { sig: 'sig-7', adapter: 'adapter-b', provider: 'offline-b' })
      assert.deepEqual(byText(calls.at(-1).messages, 'answer8').source.replayState, { sig: 'sig-8', adapter: 'adapter-b', provider: 'offline-b' })

      current.model.select({ provider: 'offline-a', model: 'model-a' })
      await sendTurn('F')
      assert.equal(calls.at(-1).adapter, 'adapter-a')
      assert.equal(calls.at(-1).provider, 'offline-a')
      assert.deepEqual(byText(calls.at(-1).messages, 'answer3').source.replayState, { sig: 'sig-3', adapter: 'adapter-a', provider: 'offline-a' })
      assert.deepEqual(byText(calls.at(-1).messages, 'answer6').source.replayState, { sig: 'sig-6', adapter: 'adapter-a', provider: 'offline-a2' })
      assert.equal(byText(calls.at(-1).messages, 'answer7').source.replayState, undefined)
      assert.equal(byText(calls.at(-1).messages, 'answer9').source.replayState, undefined)

      assert.deepEqual(calls.at(-1).messages[0], calls[0].messages[0])
      assert.deepEqual((await s.readEvents()).slice(0, events.length), events)
      assert.deepEqual(ctx.sessionProjections.getProjections(s, ['tokenUsage']).values.tokenUsage, expectedUsage)
      assert.equal(calls.length, 11)
      assert.equal(toolExecutions, 2)
      console.log('PASS second edit: grew history, removed tool pair, isolated replayState, preserved log/system/usage')
    }
  } finally {
    await ctx.fiber.dispose()
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(__dirname, 'test-run-'))
  console.log(storage, 'Test directory:', root)
  try {
    await run(root, false)
    base = current = undefined
    await run(root, true)
  } finally {
    if (path.dirname(root) !== __dirname || !/^test-run-[a-zA-Z0-9]{6}$/.test(path.basename(root)) || fs.realpathSync(root) !== root) {
      throw Error('unexpected test directory')
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, e => console.error(e))

