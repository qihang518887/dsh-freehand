'use strict'
// Offline A2 regression: the status line the model actually receives on every FreeHand request.
// Real DSH rc.3 services (agent loop, retry, token meter, session projections, persistence JSONL or
// SQLite) run with a scripted model. Only the model transport is synthetic; no network, real
// session or real model is used.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { plugin, expand, estimate } = require('./bundle/context.cjs')
const { create: createTranscript } = require('./bundle/transcript.cjs')

const load = name => require(require.resolve('@deepseek-ai/' + name, { paths: [process.env.DSH_INSTALL_DIR] }))
const dsh = name => load('dsh-' + name)
const { Context } = load('cordis')
const { LlmAdapter, LlmError, createUserMessage, isAgentLoopRequest } = dsh('llm')
const { isAppendSurfaceEvent } = dsh('session')

const SESSION = 'status-test'
const text = value => [{ type: 'text', text: value }]
const persistence = process.argv.includes('--sqlite') ? 'session-persistence-sqlite' : 'session-persistence-jsonl'
const retryPolicy = { mode: 'normal', maxRetries: 2, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 }
const zero = () => ({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 })
const add = (total, usage) => ({
  uncachedInputTokens: total.uncachedInputTokens + (usage.inputTokens ?? 0),
  cacheReadTokens: total.cacheReadTokens + (usage.cacheReadTokens ?? 0),
  cacheWriteTokens: total.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
  outputTokens: total.outputTokens + (usage.outputTokens ?? 0),
})
const promptInput = usage => (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)

const say = value => ({ blocks: [{ type: 'text', text: value }] })
const bash = (command, description) => ({
  blocks: [{ type: 'tool-call', id: 'call-' + randomUUID().slice(0, 8), name: 'bash', arguments: JSON.stringify({ command, description }) }],
})
const fail = (code, status) => ({ fail: { code, message: 'scripted ' + code, ...status ? { status } : {} } })

class Scripted extends LlmAdapter {
  constructor() {
    super()
    this.name = 'scripted'
    this.plan = []
    this.calls = []
    this.summaries = []
    this.session = undefined
  }
  providerInfo(provider) { return { id: provider, name: `scripted:${provider}` } }
  providerRetryPolicy() { return retryPolicy }
  async resolveModel(provider, model) {
    return { provider, id: model, name: model, context: { contextWindow: model === 'model-b' ? 64000 : 128000 } }
  }
  async *stream(options) {
    if (options.purpose !== undefined) {
      this.summaries.push({ purpose: options.purpose, provider: options.provider, model: options.model,
        messages: options.messages, tools: options.tools })
      yield { type: 'text-delta', index: 0, text: 'CHECKPOINT: earlier work condensed by the scripted summarizer.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    assert.equal(options.sessionId, SESSION, 'only the isolated test session may call the scripted model')
    const events = this.session?.snapshotEvents?.() ?? []
    const turn = events.filter(e => e.type === 'assistant/message' && e.data?.interrupted !== true).length + 1
    this.calls.push({ provider: options.provider, model: options.model, turn,
      messages: JSON.parse(JSON.stringify(options.messages)) })
    const step = this.plan.shift()
    if (!step) throw Error('scripted plan ran out after ' + this.calls.length + ' calls')
    if (step.fail) {
      if (step.usage) yield { type: 'usage', usage: step.usage }
      throw LlmError.fromFailure({ message: step.fail.message, code: step.fail.code, ...step.fail.status ? { status: step.fail.status } : {} })
    }
    for (const [index, block] of step.blocks.entries()) {
      yield { type: 'block-start', index, blockType: block.type }
      yield { type: 'block-end', index, block }
    }
    if (step.usage) yield { type: 'usage', usage: step.usage }
    yield { type: 'finish', reason: { kind: step.blocks.some(b => b.type === 'tool-call') ? 'tool-calls' : 'stop' } }
  }
}

const REMINDER_OPEN = '<system-reminder>\n'
const REMINDER_CLOSE = '\n</system-reminder>'

/** The reminder text the adapter actually received as the final user message of a request. */
function reminderOf(call) {
  const last = call.messages.at(-1)
  assert.equal(last.role, 'user', 'a status reminder is the last message of the request')
  const raw = last.content[0].text
  assert.ok(raw.startsWith(REMINDER_OPEN) && raw.endsWith(REMINDER_CLOSE), 'the reminder is wrapped in system-reminder tags')
  return raw.slice(REMINDER_OPEN.length, -REMINDER_CLOSE.length)
}

function statusOf(call) {
  const lines = reminderOf(call).split('\n').filter(line => line.startsWith('[harness] '))
  assert.equal(lines.length, 1, 'exactly one harness status line per request: ' + reminderOf(call))
  return lines[0]
}

const escape = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const ELAPSED = '([0-9]+\\.[0-9]) min elapsed'

/** Assert the full status line for a request before any provider usage exists. */
function expectFirstStatus(call, { turn, window }) {
  const core = call.messages.slice(0, -1)
  const est = estimate(core)
  const line = statusOf(call)
  const pattern = `^\\[harness\\] turn ${turn} \\| context ~${est} tokens${window ? ` / ${escape(window)}` : ''}`
    + ` \\| ${ELAPSED} \\| cost unknown$`
  assert.match(line, new RegExp(pattern), 'the first status line reports the estimated context, turn, elapsed and unknown cost')
  assert.ok(!/\$\s*\d/.test(line), 'an unknown cost must not be fabricated: ' + line)
  return { line, est, elapsed: Number(line.match(new RegExp(ELAPSED))[1]) }
}

/**
 * Assert the full status line once provider usage exists. `totals` are the cumulative buckets the
 * model should be told; `measured` is the latest provider-reported prompt size, if any.
 */
function expectStatus(call, { turn, window, totals, measured }) {
  const core = call.messages.slice(0, -1)
  const est = estimate(core)
  const line = statusOf(call)
  const totalIn = totals.uncachedInputTokens + totals.cacheReadTokens + totals.cacheWriteTokens
  const last = measured === undefined ? '' : ` \\(last measured ${measured}\\)`
  const win = window ? ` / ${escape(window)}` : ''
  const pattern = `^\\[harness\\] turn ${turn} \\| context ~${est} tokens${last}${win}`
    + ` \\| total in ${totalIn} \\(uncached ${totals.uncachedInputTokens}, cached ${totals.cacheReadTokens}, written ${totals.cacheWriteTokens}\\)`
    + ` out ${totals.outputTokens} \\| ${ELAPSED} \\| cost unknown$`
  assert.match(line, new RegExp(pattern), 'the status line reports the expanded context, measured input, every usage bucket, turn, elapsed and unknown cost')
  assert.ok(!/\$\s*\d/.test(line), 'an unknown cost must not be fabricated: ' + line)
  return { line, est, elapsed: Number(line.match(new RegExp(ELAPSED))[1]) }
}

const items = file => JSON.parse(fs.readFileSync(file, 'utf8')).items
const hasStatusText = value => value.includes('[harness]') || value.includes('<system-reminder>')
const project = (h, keys = ['tokenUsage']) => h.ctx.sessionProjections.getProjections(h.session, keys).values

async function open(root, resume) {
  const ctx = new Context()
  const mount = async (name, config = {}) => { const mod = dsh(name); await ctx.plugin(mod.default ?? mod, config) }
  for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
    'tools', 'tool-registry-native', 'agent', persistence, 'agent-loop', 'llm-retry', 'token-meter']) {
    await mount(name, name === persistence ? { root, compression: 'none' } : {})
  }
  for (const name of ['fs-local', 'working-directory', 'subprocess-local', 'shell-env', 'bash-local', 'tool-bash']) await mount(name)
  const adapter = new Scripted()
  ctx.llm.registerAdapter(['scripted'], adapter)
  const store = createTranscript(path.join(root, 'freehand'))
  const handle = resume
    ? await ctx.agents.resume({ resumeSessionId: SESSION, agentOptions: { provider: 'scripted', model: 'model-a' } })
    : await ctx.agents.create({ sessionId: SESSION, agentOptions: { provider: 'scripted', model: 'model-a' } })
  adapter.session = handle.agent.session
  await ctx.plugin(plugin({ isAgentLoopRequest, sessions: new Set([SESSION]), resolve: () => handle.agent.session, store }))
  return { ctx, adapter, store, agent: handle.agent, session: handle.agent.session,
    file: store.file(SESSION), dir: store.dir(SESSION) }
}

async function turn(h, prompt) {
  const before = h.adapter.calls.length
  h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(prompt) }))
  await h.agent.whenIdle()
  const events = await h.session.readEvents()
  assert.equal(events.at(-1)?.data.reason?.kind, 'completed', JSON.stringify(events.at(-1)?.data?.reason))
  return h.adapter.calls.slice(before)
}

async function main() {
  const root = fs.mkdtempSync(path.join(__dirname, 'test-run-'))
  console.log(persistence, 'Test directory:', root)
  let h
  let mainUsage = zero()
  let acceptedResponses = 0
  try {
    h = await open(root, false)
    const createdAt = h.session.header.createdAt
    assert.ok(Number.isSafeInteger(createdAt) && createdAt > 0, 'the native session header carries its creation time')

    // ---- 1. First request: no provider usage yet, estimate only, no fabricated cost. ----
    const u1 = { inputTokens: 100, outputTokens: 5, cacheReadTokens: 30, cacheWriteTokens: 7 }
    h.adapter.plan.push({ ...say('answer1'), usage: u1 })
    let calls = await turn(h, 'A')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].turn, 1)
    let status = expectFirstStatus(calls[0], { turn: 1, window: 128000 })
    assert.ok(status.est > 0)
    mainUsage = add(mainUsage, u1)
    assert.deepEqual(project(h).tokenUsage, mainUsage, 'native tokenUsage records all four buckets, including cache writes')
    assert.equal(mainUsage.cacheWriteTokens, 7, 'the first response really reports a nonzero cache write')

    // Status lives only in the request, never in the editable file, log, or derived history.
    assert.ok(!hasStatusText(fs.readFileSync(h.file, 'utf8')), 'transcript.json must not carry the status reminder')
    assert.deepEqual(items(h.file).map(m => m.role), ['user'], 'only the conversation is exported')
    acceptedResponses += 1
    const events1 = await h.session.readEvents()
    assert.ok(!JSON.stringify(events1).includes('[harness]'), 'no session event stores the status line')
    assert.ok(!JSON.stringify(events1).includes('<system-reminder>'), 'the status reminder is not a logged message')
    assert.ok(!expand(await h.session.deriveMessages()).some(m => hasStatusText(JSON.stringify(m))),
      'derived history never includes the ephemeral status reminder')

    // ---- 2. Later request: cumulative provider usage, all buckets, last measured prompt. ----
    const u2 = { inputTokens: 40, outputTokens: 3, cacheReadTokens: 20, cacheWriteTokens: 0 }
    h.adapter.plan.push({ ...say('answer2'), usage: u2 })
    calls = await turn(h, 'B')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].turn, 2)
    status = expectStatus(calls[0], { turn: 2, window: 128000, totals: mainUsage, measured: promptInput(u1) })
    assert.equal(promptInput(u1), 137, 'total input includes uncached + cache read + cache write')
    assert.ok(!calls[0].messages.slice(0, -1).some(m => hasStatusText(JSON.stringify(m))),
      'the previous turn\'s status reminder is not part of history')
    const core2 = calls[0].messages.slice(0, -1)
    assert.deepEqual(core2.slice(1).map(m => m.content[0]?.text ?? m.content[0]?.id), ['A', 'answer1', 'B'],
      'only the conversation reaches the model before the new status reminder')
    mainUsage = add(mainUsage, u2)
    assert.deepEqual(project(h).tokenUsage, mainUsage)
    acceptedResponses += 1

    // ---- 3. Edit through the real bash tool: estimate is distinct from the last measured input. ----
    const u3 = { inputTokens: 60, outputTokens: 4, cacheReadTokens: 10, cacheWriteTokens: 5 }
    const u4 = { inputTokens: 45, outputTokens: 6, cacheReadTokens: 15, cacheWriteTokens: 3 }
    const command = `cd "${h.dir.replace(/\\/g, '/')}" && sed -i 's/"answer2"/"answer2 with a much longer remembered detail"/' transcript.json && grep -c role transcript.json`
    h.adapter.plan.push({ ...bash(command, 'Extend an earlier answer in the editable transcript'), usage: u3 })
    h.adapter.plan.push({ ...say('answer3'), usage: u4 })
    calls = await turn(h, 'C')
    assert.equal(calls.length, 2, 'one tool-call request followed by one answer request')
    assert.equal(calls[0].turn, 3)
    assert.equal(calls[1].turn, 4, 'each accepted model request advances the turn number')
    // The tool-call request happens before the edit: measured 60 from u2, estimate of unedited history.
    status = expectStatus(calls[0], { turn: 3, window: 128000, totals: mainUsage, measured: promptInput(u2) })
    mainUsage = add(mainUsage, u3)
    // The next request adopts the edit. Its estimate must describe the edited expanded messages, while
    // "last measured" still reports the provider's last real prompt size (75 from the tool-call request).
    const coreAfterEdit = calls[1].messages.slice(0, -1)
    assert.ok(coreAfterEdit.some(m => m.content.some(b => b.text === 'answer2 with a much longer remembered detail')),
      'the bash edit is adopted into the next request')
    status = expectStatus(calls[1], { turn: 4, window: 128000, totals: mainUsage, measured: promptInput(u3) })
    assert.equal(promptInput(u3), 75)
    assert.notEqual(status.est, promptInput(u3), 'the edited estimate is reported separately from the last measured input')
    assert.ok(status.est > estimate(calls[0].messages.slice(0, -1)),
      'the estimate grows with the edited, longer history')
    assert.match(reminderOf(calls[1]), /loaded your edited transcript\.json/)
    mainUsage = add(mainUsage, u4)
    assert.deepEqual(project(h).tokenUsage, mainUsage)
    acceptedResponses += 2

    // The edit is in the exported conversation, but no status text is persisted or duplicated.
    const exportedAfterEdit = items(h.file)
    assert.ok(exportedAfterEdit.some(m => m.content.some(b => b.text === 'answer2 with a much longer remembered detail')))
    assert.ok(!hasStatusText(JSON.stringify(exportedAfterEdit)), 'the edited export contains no status reminder')
    const eventsAfterEdit = await h.session.readEvents()
    assert.ok(!JSON.stringify(eventsAfterEdit).includes('[harness]'), 'editing does not persist a status line')
    const original = eventsAfterEdit.filter(isAppendSurfaceEvent).map(e => dsh('session').deriveEventMessage(e)).filter(Boolean)
    assert.ok(original.some(m => m.content[0]?.text === 'answer2'), 'the original raw event is preserved unchanged')
    const replacement = eventsAfterEdit.find(e => e.type === 'user/message' && e.data?.source?.kind === 'freehand-history-v1')
    assert.ok(replacement && JSON.stringify(replacement.data.source.items).includes('answer2 with a much longer remembered detail'),
      'the committed replacement keeps the edit in the log')
    assert.ok(!hasStatusText(JSON.stringify(replacement)), 'the replacement event contains only the edited conversation')

    // ---- 4. Next request reports the latest measurement again, not the previous estimate. ----
    const u5 = { inputTokens: 80, outputTokens: 2, cacheReadTokens: 25, cacheWriteTokens: 9 }
    h.adapter.plan.push({ ...say('answer4'), usage: u5 })
    calls = await turn(h, 'D')
    assert.equal(calls[0].turn, 5)
    status = expectStatus(calls[0], { turn: 5, window: 128000, totals: mainUsage, measured: promptInput(u4) })
    assert.equal(promptInput(u4), 63)
    mainUsage = add(mainUsage, u5)
    assert.deepEqual(project(h).tokenUsage, mainUsage)
    acceptedResponses += 1

    // ---- 5. Retry: failed attempt usage and successful attempt usage each count once; retry reuses
    // the same status line and does not consume a turn. ----
    const uFail = { inputTokens: 70, outputTokens: 0, cacheReadTokens: 20, cacheWriteTokens: 11 }
    const u6 = { inputTokens: 50, outputTokens: 7, cacheReadTokens: 10, cacheWriteTokens: 0 }
    h.adapter.plan.push({ blocks: [], usage: uFail, fail: { code: 'RATE_LIMIT', message: 'scripted rate limit', status: 429 } })
    h.adapter.plan.push({ ...say('answer5'), usage: u6 })
    calls = await turn(h, 'E')
    assert.equal(calls.length, 2, 'the failed attempt is followed by one retry')
    assert.equal(calls[0].turn, 6)
    assert.equal(calls[1].turn, 6, 'a retry does not advance the turn number')
    status = expectStatus(calls[0], { turn: 6, window: 128000, totals: mainUsage, measured: promptInput(u5) })
    assert.equal(statusOf(calls[1]), status.line, 'the retry resends exactly the same status line')
    assert.deepEqual(calls[1].messages, calls[0].messages, 'the retry resends exactly the same messages')
    // DSH's native projection counts the failed attempt (it reported usage) and the successful retry.
    mainUsage = add(add(mainUsage, uFail), u6)
    assert.deepEqual(project(h).tokenUsage, mainUsage, 'retry usage is accumulated once per billed attempt')
    assert.equal((await h.session.readEvents()).filter(e => e.type === 'llm/retry').length, 1)
    acceptedResponses += 1

    // The next turn sees both attempts exactly once and only one new turn number.
    const u7 = { inputTokens: 35, outputTokens: 3, cacheReadTokens: 12, cacheWriteTokens: 4 }
    h.adapter.plan.push({ ...say('answer6'), usage: u7 })
    calls = await turn(h, 'F')
    assert.equal(calls[0].turn, 7, 'only the accepted retry advanced the turn')
    status = expectStatus(calls[0], { turn: 7, window: 128000, totals: mainUsage, measured: promptInput(u6) })
    mainUsage = add(mainUsage, u7)
    assert.deepEqual(project(h).tokenUsage, mainUsage)
    acceptedResponses += 1
    const retryEventsBeforeOverflow = (await h.session.readEvents())
      .filter(e => e.type === 'llm/retry' || e.type === 'llm/retry-started').length

    // ---- 6. Overflow recovery: one tool-free summary condenses history, then the retry succeeds.
    // The failed attempt's usage follows DSH's native projection (replaced once the retry succeeds);
    // the auxiliary summary usage is not part of the native cumulative value. ----
    const uOver = { inputTokens: 70, outputTokens: 0, cacheReadTokens: 20, cacheWriteTokens: 11 }
    const u8 = { inputTokens: 65, outputTokens: 4, cacheReadTokens: 15, cacheWriteTokens: 2 }
    h.adapter.plan.push({ blocks: [], usage: uOver, fail: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' } })
    h.adapter.plan.push({ ...say('answer7'), usage: u8 })
    calls = await turn(h, 'G')
    assert.equal(calls.length, 2, 'overflow without an edit retries after one bounded summary')
    assert.equal(h.adapter.summaries.length, 1)
    assert.equal(h.adapter.summaries[0].purpose, 'compaction')
    assert.deepEqual(h.adapter.summaries[0].tools, [], 'the auxiliary summary cannot call tools')
    assert.equal(calls[0].turn, 8)
    status = expectStatus(calls[0], { turn: 8, window: 128000, totals: mainUsage, measured: promptInput(u7) })
    // At the retry request, native tokenUsage still holds the failed attempt's reported usage.
    const failBuckets = add(zero(), uOver)
    assert.equal(calls[1].turn, 8, 'the auxiliary summary does not advance the turn number')
    expectStatus(calls[1], { turn: 8, window: 128000, totals: add(mainUsage, uOver), measured: promptInput(uOver) })
    assert.ok(reminderOf(calls[1]).includes('oldest part was condensed'), 'the summary notice accompanies the status line')
    const eventsAfterSummary = await h.session.readEvents()
    assert.equal(eventsAfterSummary.filter(e => e.type === 'llm/retry' || e.type === 'llm/retry-started').length,
      retryEventsBeforeOverflow, 'a FreeHand-triggered overflow retry writes no native llm retry event')
    assert.equal(eventsAfterSummary.filter(e => e.type === 'assistant/message').length, acceptedResponses + 1,
      'the auxiliary summary adds no assistant/message event of its own')
    // Once the retry succeeds, native tokenUsage replaces the failed same-step attempt with u8.
    mainUsage = add(mainUsage, u8)
    assert.deepEqual(project(h).tokenUsage, mainUsage,
      'native tokenUsage replaces the failed overflow attempt and omits the auxiliary summary call')
    acceptedResponses += 1
    assert.ok(failBuckets.cacheWriteTokens === 11)

    // The next turn reports the accepted retry's native cumulative usage without adding summary usage.
    const u9 = { inputTokens: 30, outputTokens: 3, cacheReadTokens: 10, cacheWriteTokens: 0 }
    h.adapter.plan.push({ ...say('answer8'), usage: u9 })
    calls = await turn(h, 'H')
    assert.equal(calls[0].turn, 9)
    status = expectStatus(calls[0], { turn: 9, window: 128000, totals: mainUsage, measured: promptInput(u8) })
    mainUsage = add(mainUsage, u9)
    assert.deepEqual(project(h).tokenUsage, mainUsage)
    acceptedResponses += 1

    // ---- 7. Switching models updates the window but keeps cumulative usage, turns and elapsed. ----
    h.agent.model.select({ provider: 'scripted', model: 'model-b' })
    const u10 = { inputTokens: 25, outputTokens: 4, cacheReadTokens: 8, cacheWriteTokens: 6 }
    h.adapter.plan.push({ ...say('answer9'), usage: u10 })
    calls = await turn(h, 'I')
    assert.equal(calls[0].model, 'model-b')
    assert.equal(calls[0].turn, 10)
    status = expectStatus(calls[0], { turn: 10, window: 64000, totals: mainUsage, measured: promptInput(u9) })
    assert.ok(!status.line.includes('128000'), 'the previous model window must not leak into the new route')
    mainUsage = add(mainUsage, u10)
    assert.deepEqual(project(h).tokenUsage, mainUsage)
    acceptedResponses += 1
    const elapsedBeforeResume = status.elapsed

    // ---- 8. Restart: turn, elapsed, window and native usage resume; status stays out of history. ----
    const wait = Math.max(0, createdAt + 3700 - Date.now())
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    await h.ctx.fiber.dispose()
    h = await open(root, true)
    assert.equal(h.session.header.createdAt, createdAt, 'the session keeps its original creation time')
    const u11 = { inputTokens: 20, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 4 }
    h.adapter.plan.push({ ...say('answer10'), usage: u11 })
    calls = await turn(h, 'J')
    assert.equal(calls[0].turn, 11, 'the turn number continues from the persisted log, not from 1')
    status = expectStatus(calls[0], { turn: 11, window: 64000, totals: mainUsage, measured: promptInput(u10) })
    assert.ok(status.elapsed >= 0.1, 'elapsed continues from the session creation time across a restart: ' + status.line)
    assert.ok(status.elapsed >= elapsedBeforeResume, 'elapsed never goes backwards across a restart')
    assert.ok(!calls[0].messages.slice(0, -1).some(m => hasStatusText(JSON.stringify(m))),
      'the resumed request carries no stale status reminder in history')
    assert.ok(!hasStatusText(fs.readFileSync(h.file, 'utf8')), 'the resumed export still contains no status text')
    mainUsage = add(mainUsage, u11)
    assert.deepEqual(project(h).tokenUsage, mainUsage, 'native usage is rebuilt from the durable log after restart')
    acceptedResponses += 1

    // A further turn after resume keeps accumulating and counting turns normally.
    const u12 = { inputTokens: 18, outputTokens: 1, cacheReadTokens: 6, cacheWriteTokens: 2 }
    h.adapter.plan.push({ ...say('answer11'), usage: u12 })
    calls = await turn(h, 'K')
    assert.equal(calls[0].turn, 12)
    status = expectStatus(calls[0], { turn: 12, window: 64000, totals: mainUsage, measured: promptInput(u11) })
    mainUsage = add(mainUsage, u12)
    assert.deepEqual(project(h).tokenUsage, mainUsage)
    acceptedResponses += 1
    assert.equal((await h.session.readEvents()).filter(e => e.type === 'assistant/message').length, acceptedResponses)
    assert.equal(h.adapter.summaries.length, 0, 'the resumed process makes no unexpected auxiliary call')

    // Final history check: one reminder per request, always at the end, never persisted.
    for (const call of h.adapter.calls) {
      const reminders = call.messages.filter(m => m.role === 'user' && String(m.content[0]?.text ?? '').startsWith('<system-reminder>'))
      assert.equal(reminders.length, 1, 'every request has exactly one trailing reminder')
      assert.equal(call.messages.at(-1), reminders[0], 'the reminder is the final message of the request')
    }
    const exported = items(h.file)
    assert.ok(!hasStatusText(JSON.stringify(exported)), 'the final exported transcript has no status reminder')
    const finalEvents = await h.session.readEvents()
    assert.ok(!JSON.stringify(finalEvents).includes('[harness]'), 'the final raw log has no status line')
    assert.equal(finalEvents.filter(e => e.type === 'assistant/message').length, acceptedResponses,
      'neither auxiliary summary adds an assistant message to the conversation')

    console.log('PASS status line: cache write, measured vs estimated context, native retry, overflow summary recovery, model switch, restart turn/elapsed, no history pollution')
  } finally {
    if (h) { try { await h.ctx.fiber.dispose() } catch { /* already disposed by restart */ } }
    if (path.dirname(root) !== __dirname || !/^test-run-[a-zA-Z0-9]{6}$/.test(path.basename(root)) || fs.realpathSync(root) !== root) {
      throw Error('unexpected test directory')
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, e => console.error(e))
