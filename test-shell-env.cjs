'use strict'
// Regression for the managed transcript shell variable and its lifecycle:
//   * native per-execution shellEnv values, effective-preset isolation and concurrency;
//   * a native forked child (real dsh-subagent + subagent-fork-in-process) gets its own path,
//     keeps one inherited system node, and its real-Bash add/reorder/delete edits reach downstream;
//   * the parent is woken by the native settlement notice without failing and is not polluted;
//   * re-registering FreeHand while an old generation still serves live sessions shares one
//     contributor, releases it only after the last generation goes away, and can register again.
// Model turns are scripted; Bash, PowerShell, shellEnv, subagents, presets and persistence are the
// installed Host modules. Everything runs under an isolated OS temp directory.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { pathToFileURL } = require('node:url')

const here = __dirname
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-freehand-shell-env-'))
// Redirect the bundle fallback home before any bundle module is loaded. The test also passes an
// explicit transcript root, so only this temp directory can be written.
process.env.DSH_HOME = path.join(root, 'home')
const ambientTranscriptEnv = process.env.DSH_FREEHAND_TRANSCRIPT

const { load, dsh, readDeclaration, installedRows } = require('./test-helpers.cjs')
const { Context } = load('cordis')
const { LlmAdapter, createUserMessage } = dsh('llm')

const text = value => [{ type: 'text', text: value }]
const bashCall = (command, description) => ({
  blocks: [{ type: 'tool-call', id: 'call-' + randomUUID().slice(0, 8), name: 'bash', arguments: JSON.stringify({ command, description }) }],
})
const pwshCall = (command, description) => ({
  blocks: [{ type: 'tool-call', id: 'call-' + randomUUID().slice(0, 8), name: 'pwsh', arguments: JSON.stringify({ command, description }) }],
})
const say = value => ({ blocks: [{ type: 'text', text: value }] })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const toolText = call => call.messages.filter(m => m.role === 'tool')
  .map(m => m.content.filter(b => b.type === 'text').map(b => b.text).join('')).join('\n')

/** Records requests including the surface/system-node state at the time each request is made. */
class Scripted extends LlmAdapter {
  constructor(ctx) {
    super()
    this.name = 'scripted'
    this.ctx = ctx
    this.plan = []
    this.sessionPlans = new Map()
    this.calls = []
  }
  providerInfo(provider) { return { id: provider, name: 'scripted' } }
  providerRetryPolicy() { return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } }
  async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 128000 } } }
  async *stream(options) {
    const session = this.ctx.sessions.get(options.sessionId)
    this.calls.push({
      sessionId: options.sessionId,
      tools: (options.tools ?? []).map(tool => tool.name),
      messages: JSON.parse(JSON.stringify(options.messages)),
      systemNodes: session ? session.surface.systemNodes.map(node => ({ seq: node.seq, isEmpty: node.isEmpty })) : null,
      systemEvents: session ? session.snapshotEvents().filter(event => event.type === 'system/message')
        .map(event => ({ seq: event.seq, reset: event.data.message.source.reset === true, complete: event.data.message.source.complete === true })) : null,
    })
    const queue = this.sessionPlans.get(options.sessionId) ?? this.plan
    const step = queue.shift()
    if (!step) throw Error('scripted plan ran out after ' + this.calls.length + ' calls')
    for (const block of step.blocks) {
      yield { type: 'block-start', index: 0, blockType: block.type }
      yield { type: 'block-end', index: 0, block }
    }
    yield { type: 'finish', reason: { kind: step.blocks.some(block => block.type === 'tool-call') ? 'tool-calls' : 'stop' } }
  }
}

async function main() {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(path.join(process.env.DSH_INSTALL_DIR, 'index.js')).href
  const mount = async (name, config = {}) => {
    const mod = dsh(name)
    await ctx.plugin(mod.default ?? mod, config)
  }
  try {
    const sessionsRoot = path.join(root, 'sessions')
    for (const name of ['llm', 'session-store', 'session-data-persisted', 'session-projection', 'system-prompt',
      'tools', 'tool-registry-native', 'agent', 'session-persistence-jsonl', 'agent-loop', 'llm-retry', 'token-meter']) {
      await mount(name, name === 'session-persistence-jsonl' ? { root: sessionsRoot, compression: 'none' } : {})
    }
    for (const name of ['fs-local', 'working-directory', 'subprocess-local', 'shell-env']) await mount(name)
    await mount('sandbox-local')
    await mount('sandbox-policy', { mode: 'danger-full-access', workspaceRoot: root })
    await mount('pwsh-sandbox')
    await mount('tool-pwsh')
    await mount('tool-todo', { allowParallelInProgress: true })
    await mount('subagent')
    await mount('subagent-fork-in-process', { providerName: 'fork' })
    // Native cold continuation (ctx.subagents.sendMessage) reads persisted sessions through this
    // service; the inherited exact reads need no full-text index.
    await mount('session-query-sqlite', { path: ':memory:', openAt: 'never' })

    const Loader = load('cordis-plugin-loader').default
    await ctx.plugin(Loader, {})
    ctx.loader.builtins.group = load('cordis-plugin-group').default
    await mount('agent-preset-registry', { default: 'standard' })
    await ctx.agentPresets.register({
      id: 'standard', name: 'Standard', order: 1,
      plugins: [{ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'You are a synthetic standard agent.' } }],
    })

    const transcriptRoot = path.join(root, 'freehand')
    const declaration = readDeclaration()
    const freehandDefinition = () => ({
      id: declaration.id,
      name: declaration.name,
      order: declaration.order,
      plugins: installedRows(declaration.plugins).map(row => row.id === 'freehand-context'
        ? { ...row, config: { ...row.config, root: transcriptRoot } } : row),
    })
    const assertNotBroken = async label => {
      const listed = await ctx.agentPresets.list()
      for (const id of ['standard', 'freehand']) {
        const row = listed.find(entry => entry.id === id)
        assert.ok(row && row.broken === undefined, `${label}: ${id} must not be broken: ` + JSON.stringify(listed))
      }
    }
    let unregisterFreehand = await ctx.agentPresets.register(freehandDefinition())
    await assertNotBroken('initial mount')

    const adapter = new Scripted(ctx)
    ctx.llm.registerAdapter(['scripted'], adapter)
    const store = require('./bundle/transcript.cjs').create(transcriptRoot)
    const transcriptOf = id => path.join(store.path(id), 'transcript.json')
    const envContributors = () => ctx.shellEnv.list().filter(v => v.key === 'DSH_FREEHAND_TRANSCRIPT')
    const makeWorkspace = name => {
      const dir = path.join(root, name)
      fs.mkdirSync(dir, { recursive: true })
      return dir
    }
    const createAgent = (sessionId, preset, cwd) => ctx.agents.create({
      sessionId, meta: { agentPreset: preset, cwd }, agentOptions: { provider: 'scripted', model: 'model-a' },
      setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset) },
    })
    const createFreehand = (sessionId, cwd) => createAgent(sessionId, 'freehand', cwd)
    const send = async (agent, steps, prompt) => {
      const before = adapter.calls.length
      for (const step of steps) adapter.plan.push(step)
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: text(prompt) }))
      await agent.whenIdle()
      const events = await agent.session.readEvents()
      return { calls: adapter.calls.slice(before), events, end: events.at(-1) }
    }
    const bashProbe = async (agent, prompt, label) => {
      const r = await send(agent, [bashCall('printf \'SAME=%s\\n\' "$DSH_FREEHAND_TRANSCRIPT"', 'Probe transcript variable'), say(label)], prompt)
      assert.equal(r.end?.data?.reason?.kind, 'completed', `${label}: turn completed: ` + JSON.stringify(r.end?.data?.reason))
      assert.ok(toolText(r.calls[1]).includes('SAME=' + transcriptOf(agent.session.header.id)), `${label}: real Bash sees its own path: ` + toolText(r.calls[1]))
    }

    // ---- 1. Native registry: one contributor, nothing for an agentless execution or process.env ----
    assert.equal(envContributors().length, 1, 'one FreeHand transcript contributor is registered')
    assert.equal(envContributors()[0].contributor, 'freehand-transcript')
    assert.equal(Object.hasOwn(ctx.shellEnv.collect({}), 'DSH_FREEHAND_TRANSCRIPT'), false, 'no transcript variable without a calling agent')
    assert.equal(process.env.DSH_FREEHAND_TRANSCRIPT, ambientTranscriptEnv, 'the plugin must not write process.env globally')

    // ---- 2. Two new FreeHand sessions: identical prompt, distinct real Bash paths ----
    const ws1 = makeWorkspace('ws-parent-1')
    const ws2 = makeWorkspace('ws-parent-2')
    const wsChild = makeWorkspace('ws-child')
    const wsStd = makeWorkspace('ws-standard')
    const wsSwitched = makeWorkspace('ws-switched')
    const PARENT_PROMPT = 'PARENT-TURN-ONE report environment'
    const ENV_PROBE = 'printf \'TRANSCRIPT=%s\\nSESSION=%s\\n\' "$DSH_FREEHAND_TRANSCRIPT" "$DSH_SESSION_ID"'
    const p1 = await createFreehand('env-parent-1', ws1)
    const t1 = await send(p1.agent, [bashCall(ENV_PROBE, 'Print managed transcript variable'), say('ok')], PARENT_PROMPT)
    assert.equal(t1.calls.length, 2)
    assert.equal(t1.end?.data?.reason?.kind, 'completed', 'parent turn completed: ' + JSON.stringify(t1.end?.data?.reason))
    assert.deepEqual(t1.calls[0].tools, ['bash'])
    const sys1 = t1.calls[0].messages[0].content[0].text
    assert.ok(sys1.startsWith('You are a coding agent.'))
    assert.ok(sys1.includes('Your editable context is stored in $DSH_FREEHAND_TRANSCRIPT. The framework writes it after every turn.'))
    assert.ok(!sys1.includes(root) && !sys1.includes('env-parent-1'), 'the prompt embeds neither the temp root nor the session id')
    const expect1 = transcriptOf('env-parent-1')
    assert.ok(toolText(t1.calls[1]).includes('TRANSCRIPT=' + expect1), 'parent 1 real Bash prints its exact transcript path: ' + toolText(t1.calls[1]))
    assert.ok(toolText(t1.calls[1]).includes('SESSION=env-parent-1'), 'native DSH_SESSION_ID reaches the same shell')
    assert.ok(fs.existsSync(expect1), 'parent transcript exists')

    const p2 = await createFreehand('env-parent-2', ws2)
    const t2 = await send(p2.agent, [bashCall(ENV_PROBE, 'Print managed transcript variable'), say('ok')], 'PARENT-TWO report environment')
    assert.equal(t2.end?.data?.reason?.kind, 'completed')
    const sys2 = t2.calls[0].messages[0].content[0].text
    assert.equal(sys1, sys2, 'two new FreeHand sessions render byte-identical system prompts')
    const expect2 = transcriptOf('env-parent-2')
    assert.notEqual(expect1, expect2)
    assert.ok(toolText(t2.calls[1]).includes('TRANSCRIPT=' + expect2), 'parent 2 real Bash prints its own transcript path')
    assert.ok(!toolText(t2.calls[1]).includes(expect1), 'parent 2 never sees parent 1 path')
    assert.ok(fs.existsSync(expect2))
    assert.equal(process.env.DSH_FREEHAND_TRANSCRIPT, ambientTranscriptEnv, 'resolution never writes process.env')
    console.log('PASS two new sessions: identical fixed prompt; real Bash receives distinct correct paths')

    // ---- 3. Concurrent FreeHand turns: per-execution resolution, no cross-session leak ----
    const pc1 = await createFreehand('env-concurrent-1', ws1)
    const pc2 = await createFreehand('env-concurrent-2', ws2)
    for (const [id, n] of [['env-concurrent-1', 1], ['env-concurrent-2', 2]]) {
      adapter.sessionPlans.set(id, [bashCall(`sleep 0.3; printf 'CONC=%s\\n' "$DSH_FREEHAND_TRANSCRIPT"`, `Concurrent env probe ${n}`), say('conc-ok')])
    }
    const [tc1, tc2] = await Promise.all([
      send(pc1.agent, [], 'CONCURRENT-ONE'),
      send(pc2.agent, [], 'CONCURRENT-TWO'),
    ])
    for (const [tc, ownId, otherId] of [[tc1, 'env-concurrent-1', 'env-concurrent-2'], [tc2, 'env-concurrent-2', 'env-concurrent-1']]) {
      assert.equal(tc.end?.data?.reason?.kind, 'completed', `${ownId} concurrent turn completed: ` + JSON.stringify(tc.end?.data?.reason))
      const own = tc.calls.filter(call => call.sessionId === ownId)
      assert.equal(own.length, 2, `${ownId} made exactly two downstream requests`)
      const out = toolText(own[1])
      assert.ok(out.includes('CONC=' + transcriptOf(ownId)), `${ownId} sees its own transcript path`)
      assert.ok(!out.includes(transcriptOf(otherId)), `${ownId} never sees the other concurrent path`)
      assert.equal(own[0].messages[0].content[0].text, sys1, `${ownId} uses the same fixed prompt`)
    }
    adapter.sessionPlans.delete('env-concurrent-1')
    adapter.sessionPlans.delete('env-concurrent-2')
    await pc1.dispose()
    await pc2.dispose()
    console.log('PASS concurrent FreeHand turns: each real Bash execution resolves only its own path')

    // ---- 4. Standard has no transcript variable, in collect() and in a real pwsh process ----
    const std = await createAgent('env-standard', 'standard', wsStd)
    const stdEnv = ctx.shellEnv.collect({ agent: std.agent })
    assert.equal(Object.hasOwn(stdEnv, 'DSH_FREEHAND_TRANSCRIPT'), false, 'collect() for Standard has no transcript variable')
    assert.equal(stdEnv.DSH_SESSION_ID, 'env-standard')
    const PS_PROBE = 'if ($env:DSH_FREEHAND_TRANSCRIPT) { Write-Output ("PROTO_VAR=" + $env:DSH_FREEHAND_TRANSCRIPT) } else { Write-Output "PROTO_NO_VAR" }; if ($env:DSH_SESSION_ID) { Write-Output ("PROTO_SESSION=" + $env:DSH_SESSION_ID) }'
    const ts = await send(std.agent, [pwshCall(PS_PROBE, 'Check environment in Standard'), say('std-ok')], 'standard env probe')
    assert.equal(ts.end?.data?.reason?.kind, 'completed', 'standard turn completed: ' + JSON.stringify(ts.end?.data?.reason))
    const stdOut = toolText(ts.calls[1])
    assert.ok(stdOut.includes('PROTO_NO_VAR'), 'real pwsh in Standard sees no transcript variable: ' + stdOut)
    assert.ok(!stdOut.includes('PROTO_VAR='), 'no transcript variable leaks into Standard')
    assert.ok(stdOut.includes('PROTO_SESSION=env-standard'), 'Standard still receives its own native session id')
    console.log('PASS Standard: collect() and real pwsh expose no DSH_FREEHAND_TRANSCRIPT')

    // ---- 5. Effective-preset isolation: blank Standard switched to FreeHand gets the variable ----
    const sw = await createAgent('env-switched', 'standard', wsSwitched)
    assert.equal(await ctx.agentPresets.select(sw.agent, 'freehand'), 'freehand')
    const tsw = await send(sw.agent, [bashCall(ENV_PROBE, 'Print managed transcript variable'), say('sw-ok')], 'switched env probe')
    assert.equal(tsw.end?.data?.reason?.kind, 'completed')
    assert.equal(tsw.calls[0].messages[0].content[0].text, sys1, 'switched session gets the same fixed prompt')
    assert.ok(toolText(tsw.calls[1]).includes('TRANSCRIPT=' + transcriptOf('env-switched')), 'switched session resolves its own path')
    console.log('PASS switched Standard->FreeHand: the variable follows the effective preset')

    // ---- 6. Native fork: identical prompt, one inherited system node, own path, history visible ----
    const parentId = 'env-parent-1'
    const childId = 'env-fork-child'
    const CHILD_PROMPT = 'CHILD-TASK inspect your environment'
    adapter.sessionPlans.set(parentId, [say('parent-ack')])
    const parentCallsBeforeFork = adapter.calls.filter(call => call.sessionId === parentId).length
    assert.equal(parentCallsBeforeFork, 2)
    const parentItemsBefore = JSON.parse(fs.readFileSync(expect1, 'utf8')).items
    const forkSteps = [
      bashCall('printf \'CHILD_TRANSCRIPT=%s\\nCHILD_SESSION=%s\\n\' "$DSH_FREEHAND_TRANSCRIPT" "$DSH_SESSION_ID"; printf \'PARENT_FILE=%s\\n\' "$(grep -c PARENT-TURN-ONE "$DSH_FREEHAND_TRANSCRIPT")"', 'Print child transcript variable'),
      say('child-ok'),
    ]
    for (const step of forkSteps) adapter.plan.push(step)
    const beforeFork = adapter.calls.length
    const activation = await ctx.subagents.startActivation({
      provider: 'fork', label: 'env-fork', childId, cwd: wsChild,
      prompt: text(CHILD_PROMPT), parent: p1.agent, signal: new AbortController().signal, delivery: 'caller',
    })
    const childResult = await activation.result
    assert.equal(childResult.stopReason, 'completed', 'fork child completed: ' + JSON.stringify(childResult))
    const childCalls = adapter.calls.slice(beforeFork).filter(call => call.sessionId === childId)
    assert.equal(childCalls.length, 2, 'fork child made two downstream requests')
    const cc1 = childCalls[0]
    assert.deepEqual(cc1.tools, ['bash'], 'forked FreeHand child still sees only bash')
    assert.equal(cc1.messages[0].content[0].text, sys1, 'forked child gets the same fixed prompt')
    assert.equal(cc1.systemNodes.length, 1, 'child surface has exactly the one inherited system node')
    assert.deepEqual(cc1.systemNodes, t1.calls[0].systemNodes, 'child inherited the parent system node at the same seq')
    assert.equal(cc1.systemEvents.length, 1, 'child log has exactly one inherited system/message event')
    assert.ok(cc1.messages.some(m => m.role === 'user' && m.content.some(b => b.type === 'text' && b.text === PARENT_PROMPT)), 'child inherits parent user history')
    assert.ok(cc1.messages.some(m => m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text === 'ok')), 'child inherits parent assistant history')
    assert.ok(cc1.messages.some(m => m.role === 'tool' && m.content.some(b => b.type === 'text' && b.text.includes(expect1))), 'child inherits parent tool result history')
    assert.ok(cc1.messages.some(m => m.role === 'user' && m.content.some(b => b.type === 'text' && b.text.includes(CHILD_PROMPT))), 'child sees its own delegated task')
    const childOut = toolText(childCalls[1])
    const expectChild = transcriptOf(childId)
    assert.notEqual(expectChild, expect1)
    assert.ok(childOut.includes('CHILD_TRANSCRIPT=' + expectChild), 'child real Bash resolves its own transcript path: ' + childOut)
    assert.ok(childOut.includes('CHILD_SESSION=' + childId), 'child real Bash sees the child session id')
    assert.ok(childOut.includes('PARENT_FILE=1'), 'child transcript file contains inherited parent history')
    assert.ok(fs.existsSync(expectChild), 'child owns a transcript file')

    const parentCalls = () => adapter.calls.filter(call => call.sessionId === parentId)
    // `delivery: 'caller'` does not notify the parent after this first activation. The native
    // settlement notice arrives when the cold-resumed child (started by sendMessage below) ends.
    assert.equal(parentCalls().length, parentCallsBeforeFork, 'the caller-delivery first activation does not wake the parent')
    console.log('PASS native fork: identical prompt, one inherited system node, inherited history visible, own Bash path')

    // ---- 7. Child edits through its real Bash variable: add, reorder, delete reach downstream ----
    const ADD = [
      'set -eu',
      'token=PROTO-$(od -An -N6 -tx1 /dev/urandom | tr -d " \\n")',
      'printf "%s" "$token" > .proto-token',
      'awk -v tok="$token" \'',
      '  /^  \\{"id":/ && !ins {',
      '    print "  {\\"role\\":\\"user\\",\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"proto-add:" tok "\\"}]},"',
      '    ins=1',
      '  }',
      '  { print }',
      '\' "$DSH_FREEHAND_TRANSCRIPT" > "$DSH_FREEHAND_TRANSCRIPT.proto-tmp" && mv "$DSH_FREEHAND_TRANSCRIPT.proto-tmp" "$DSH_FREEHAND_TRANSCRIPT"',
    ].join('\n')
    const REORDER = [
      'set -eu',
      'awk \'',
      '  /^  \\{"id":/ { items[++n]=$0; next }',
      '  /^ \\]$/ {',
      '    for (i=1;i<=n;i++) { line=items[i]; sub(/,$/,"",line); order[i]=line }',
      '    for (i=1;i<=n;i++) if (order[i] ~ /"text":"child-ok"/) head=i',
      '    print order[head] ","',
      '    for (i=1;i<=n;i++) { if (i==head) continue; if (i<n) print order[i] ","; else print order[i] }',
      '    print; next',
      '  }',
      '  { print }',
      '\' "$DSH_FREEHAND_TRANSCRIPT" > "$DSH_FREEHAND_TRANSCRIPT.proto-tmp" && mv "$DSH_FREEHAND_TRANSCRIPT.proto-tmp" "$DSH_FREEHAND_TRANSCRIPT"',
    ].join('\n')
    const DELETE = [
      'set -eu',
      'awk \'',
      '  /^  \\{"id":"[^"]+","role":"user","content":\\[\\{"type":"text","text":"PARENT-TURN-ONE / { next }',
      '  { print }',
      '\' "$DSH_FREEHAND_TRANSCRIPT" > "$DSH_FREEHAND_TRANSCRIPT.proto-tmp" && mv "$DSH_FREEHAND_TRANSCRIPT.proto-tmp" "$DSH_FREEHAND_TRANSCRIPT"',
    ].join('\n')
    const findLog = (dir, id) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          const found = findLog(full, id)
          if (found) return found
        } else if (entry.name === id + '.jsonl' || (entry.name === 'session.v4.jsonl' && path.basename(dir) === id)) return full
      }
      return undefined
    }
    const readChildEvents = () => fs.readFileSync(findLog(sessionsRoot, childId), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    // The seeded prefix includes the parent's completed turn; only events after `session/end-seed`
    // belong to the child itself.
    const ownTurnEnds = events => {
      const seed = events.find(event => event.type === 'session/end-seed')
      return events.filter(event => event.type === 'turn/end' && event.seq > (seed?.seq ?? -1))
    }
    assert.equal(ownTurnEnds(readChildEvents()).length, 1, 'child first activation completed one turn')
    const beforeEdit = adapter.calls.length
    const editSteps = [
      bashCall(ADD, 'Add a random memory item to the editable transcript'),
      bashCall(REORDER, 'Reorder the editable transcript items'),
      bashCall(DELETE, 'Delete the inherited parent item from the editable transcript'),
      say('edited-ok'),
    ]
    for (const step of editSteps) adapter.plan.push(step)
    const receipt = await ctx.subagents.sendMessage(p1.agent, childId, text('CHILD-EDIT-TURN modify your own transcript'), { signal: new AbortController().signal })
    assert.ok(receipt, 'native sendMessage accepted the follow-up for the cold-resumed child')
    const editDeadline = Date.now() + 60000
    let te
    while (Date.now() < editDeadline) {
      const calls = adapter.calls.slice(beforeEdit).filter(call => call.sessionId === childId)
      if (calls.length >= 4 && adapter.plan.length === 0) {
        await sleep(150)
        const events = readChildEvents()
        const ownEnds = ownTurnEnds(events)
        if (ownEnds.length >= 2) {
          te = { calls: calls.slice(0, 4), events, end: ownEnds.at(-1) }
          break
        }
      }
      await sleep(50)
    }
    assert.ok(te, 'cold-resumed child finished its edit turn with four downstream requests')
    assert.equal(te.end.data.reason.kind, 'completed', 'cold-resumed child turn completed: ' + JSON.stringify(te.end.data.reason))
    const token = fs.readFileSync(path.join(wsChild, '.proto-token'), 'utf8').trim()
    assert.match(token, /^PROTO-[0-9a-f]{12}$/)
    const addedUser = m => m.role === 'user' && m.content.some(b => b.type === 'text' && b.text === 'proto-add:' + token)
    const parentUser = m => m.role === 'user' && m.content.some(b => b.type === 'text' && b.text === PARENT_PROMPT)
    const afterAdd = te.calls[1]
    assert.ok(afterAdd.messages.some(addedUser), 'ADD: the random memory written by Bash reaches the next downstream request')
    assert.ok(!toolText(te.calls[1]).includes(token), 'ADD: the token is not echoed by the tool result')
    const assistantArgs = afterAdd.messages.filter(m => m.role === 'assistant').flatMap(m => m.content).filter(b => b.type === 'tool-call').map(b => String(b.arguments)).join('\n')
    assert.ok(!assistantArgs.includes(token), 'ADD: the token is not in any model tool-call arguments')
    const afterReorder = te.calls[2]
    assert.equal(afterReorder.messages[0].role, 'system')
    assert.equal(afterReorder.messages[1].role, 'assistant', 'REORDER: the first non-system message is the moved assistant item')
    assert.ok(afterReorder.messages[1].content.some(b => b.type === 'text' && b.text === 'child-ok'), 'REORDER: the moved item is child-ok')
    assert.ok(afterReorder.messages[2].role === 'user' && afterReorder.messages[2].content.some(b => b.type === 'text' && b.text === 'proto-add:' + token), 'REORDER: the added memory follows the moved item')
    const afterDelete = te.calls[3]
    assert.ok(!afterDelete.messages.some(parentUser), 'DELETE: the removed inherited parent user item no longer reaches downstream')
    assert.ok(afterDelete.messages.some(addedUser), 'DELETE: the added memory still reaches downstream')
    assert.ok(afterDelete.messages[1].role === 'assistant' && afterDelete.messages[1].content.some(b => b.type === 'text' && b.text === 'child-ok'), 'DELETE: the reordered head is preserved')
    for (const call of te.calls) {
      assert.equal(call.systemNodes.length, 1, 'child keeps exactly one system node through every edited request')
      assert.equal(call.systemNodes[0].seq, t1.calls[0].systemNodes[0].seq, 'the system node keeps the inherited seq')
      assert.equal(call.systemEvents.length, 1, 'no system/message is appended in the child during edits')
      assert.equal(call.messages[0].content[0].text, sys1, 'child system text stays identical during edits')
    }
    const childFinal = JSON.parse(fs.readFileSync(expectChild, 'utf8'))
    assert.ok(childFinal.items[0].role === 'assistant' && childFinal.items[0].content[0].text === 'child-ok', 'child file persisted with the reordered head')
    assert.ok(childFinal.items.some(m => m.content.some(b => b.type === 'text' && b.text === 'proto-add:' + token)), 'child file persisted with the added memory')
    assert.ok(!childFinal.items.some(parentUser), 'child file persisted without the deleted parent user item')

    // The cold-resumed child's settlement notice wakes the parent. The scripted plan answers it,
    // so the parent turn must complete normally. Its only change is its own native wake export.
    const wakeDeadline = Date.now() + 20000
    while (Date.now() < wakeDeadline) {
      if (parentCalls().length >= parentCallsBeforeFork + 1 && adapter.sessionPlans.get(parentId).length === 0) break
      await sleep(50)
    }
    assert.equal(parentCalls().length, parentCallsBeforeFork + 1, 'the parent was woken once by the child settlement notice')
    await p1.agent.whenIdle()
    const parentEventsAfterWake = await p1.agent.session.readEvents()
    const parentEnds = parentEventsAfterWake.filter(event => event.type === 'turn/end')
    assert.equal(parentEnds.length, 2, 'parent ran its initial turn and the wake turn')
    assert.ok(parentEnds.every(event => event.data.reason.kind === 'completed'), 'parent initial and wake turns both complete without error: ' + JSON.stringify(parentEnds.map(e => e.data.reason)))
    assert.ok(parentEventsAfterWake.some(event => event.type === 'user/message' && JSON.stringify(event.data).includes('Background subagent agent-1 finished')), 'parent received the native settlement notice')
    assert.equal(parentEventsAfterWake.filter(event => event.type === 'system/message').length, 1, 'parent wake adds no system node')
    assert.ok(!JSON.stringify(parentEventsAfterWake).includes(token) && !JSON.stringify(parentEventsAfterWake).includes('CHILD-EDIT-TURN'), 'parent log contains no child edit-turn text or memory')
    const parentAfterWake = fs.readFileSync(expect1, 'utf8')
    assert.ok(parentAfterWake.includes('PARENT-TURN-ONE report environment'), 'parent keeps its own history')
    assert.ok(!parentAfterWake.includes(token) && !parentAfterWake.includes('proto-add:') && !parentAfterWake.includes('CHILD-EDIT-TURN'), 'parent transcript never receives child edits or memory')
    const parentItemsAfter = JSON.parse(parentAfterWake).items
    assert.ok(parentItemsAfter.length > parentItemsBefore.length, 'parent wake re-exported its own transcript with the native notice')
    assert.deepEqual(parentItemsAfter.slice(0, parentItemsBefore.length), parentItemsBefore, 'parent re-export keeps its own items intact')
    const addedParentItems = parentItemsAfter.slice(parentItemsBefore.length)
    assert.ok(addedParentItems.every(m => !JSON.stringify(m).includes(token) && !JSON.stringify(m).includes('proto-add:')), 'items added to parent are only its own turn state and native notice, never child memory')
    adapter.sessionPlans.delete(parentId)
    console.log('PASS child edits: add, reorder and delete reach downstream in order; child file persisted; parent woken without error and not polluted')

    // ---- 8. Standard still has no variable after all FreeHand activity ----
    assert.equal(Object.hasOwn(ctx.shellEnv.collect({ agent: std.agent }), 'DSH_FREEHAND_TRANSCRIPT'), false)

    // ---- 9. Re-registration while the old generation still serves sessions ----
    assert.equal(envContributors().length, 1, 'one FreeHand contributor before re-registration')
    await unregisterFreehand()
    assert.equal(envContributors().length, 1, 'old generation still alive keeps its contributor after definition unregister')
    await bashProbe(p2.agent, 'OLD-GEN-STILL-SERVED', 'old generation still works while definition is unregistered')
    unregisterFreehand = await ctx.agentPresets.register(freehandDefinition())
    await assertNotBroken('live re-registration while old generation retained')
    assert.equal(envContributors().length, 1, 're-added generation shares the single contributor; no duplicate registration')
    assert.equal(envContributors()[0].contributor, 'freehand-transcript')
    const newGen = await createFreehand('env-newgen', makeWorkspace('ws-newgen'))
    await bashProbe(newGen.agent, 'NEW-GEN-SERVED', 'new generation session served after live re-registration')
    await bashProbe(p2.agent, 'OLD-GEN-STILL-SERVED-2', 'old generation keeps working alongside the new generation')
    assert.equal(envContributors().length, 1)
    // Release the old generation one session at a time. The shared contributor must survive for
    // the live new generation, even after the old generation's plugin fibers are collected.
    for (const handle of [p1, p2, sw]) await handle.dispose()
    await sleep(120)
    await assertNotBroken('after old generation sessions disposed')
    assert.equal(envContributors().length, 1, 'contributor stays after old generation is collected, for the live new generation')
    await bashProbe(newGen.agent, 'NEW-GEN-AFTER-OLD-GONE', 'new generation served after old generation is gone')
    assert.equal(process.env.DSH_FREEHAND_TRANSCRIPT, ambientTranscriptEnv, 'live re-registration never writes process.env')
    console.log('PASS live re-registration: old generation retained, new generation clean, one shared contributor, release keeps new generation served')

    // Release the new generation too: with no live FreeHand generation the contributor disappears.
    await newGen.dispose()
    await unregisterFreehand()
    await sleep(120)
    assert.equal(envContributors().length, 0, 'contributor disposed when the last generation is released')
    // Registering from scratch again must work; nothing stale in the host root blocks registration.
    unregisterFreehand = await ctx.agentPresets.register(freehandDefinition())
    await assertNotBroken('third registration after full release')
    assert.equal(envContributors().length, 1, 'fresh registration after full release registers the contributor again')
    const third = await createFreehand('env-third', makeWorkspace('ws-third'))
    await bashProbe(third.agent, 'THIRD-GEN-SERVED', 'third generation served after full release')
    await third.dispose()
    await unregisterFreehand()
    await sleep(120)
    assert.equal(envContributors().length, 0, 'contributor released again after third generation disposed')
    assert.equal(Object.hasOwn(ctx.shellEnv.collect({ agent: std.agent }), 'DSH_FREEHAND_TRANSCRIPT'), false, 'Standard never gains the variable')
    await std.dispose()
    console.log('PASS contributor lifecycle: released after last generation, fresh registration works, Standard isolated')
    console.log('PASS test-shell-env synthetic regression')
  } finally {
    await ctx.fiber.dispose().catch(() => {})
    const realRoot = fs.realpathSync(root)
    if (path.dirname(realRoot) !== fs.realpathSync(os.tmpdir()) || !/^dsh-freehand-shell-env-[A-Za-z0-9]{6}$/.test(path.basename(realRoot))) {
      throw Error('unexpected test directory: ' + realRoot)
    }
    fs.rmSync(realRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

process.exitCode = 1
main().then(() => { process.exitCode = 0 }, error => console.error(error))
