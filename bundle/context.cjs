'use strict'
const { isDeepStrictEqual: equal } = require('node:util')
const { randomUUID } = require('node:crypto')

const marker = 'freehand-history-v1'
const ROLES = new Set(['user', 'assistant', 'tool'])
// The only fields the model sees and may rewrite. `source` stays on the host: it carries the
// provider identity and replay state that must never reach the editable file.
const VIEW_KEYS = ['id', 'role', 'content', 'toolCallId', 'isError']
const PLACEHOLDER = '[FreeHand history: expanded before model request]'

const text = value => [{ type: 'text', text: value }]
const isMarker = m => m.role === 'user' && m.source?.kind === marker

// Only replacement events carry this source. Never interpret ordinary user text.
function expand(messages) {
  return messages.flatMap(m => isMarker(m) ? m.source.items : [m])
}

// The expanded history beside the surface node each message came from. A replacement event stands
// for many messages, so an item index alone cannot name a node range.
function expandIndexed(messages) {
  const out = []
  messages.forEach((m, at) => {
    if (isMarker(m)) for (const item of m.source.items) out.push({ item, at })
    else out.push({ item: m, at })
  })
  return out
}

function checkPairs(items) {
  const seen = new Set(), pending = new Set()
  for (const m of items) {
    if (!ROLES.has(m.role)) throw Error('unsupported role')
    if (m.role === 'tool') {
      if (!pending.delete(m.toolCallId)) throw Error('orphan tool result')
      continue
    }
    if (pending.size) throw Error('missing tool result')
    for (const b of m.content) if (b.type === 'tool-call') {
      if (seen.has(b.id)) throw Error('duplicate tool call')
      seen.add(b.id)
      pending.add(b.id)
    }
  }
  if (pending.size) throw Error('missing tool result')
}

/** The editable projection of one message: everything else is host-private. */
function view(m) {
  const out = { id: m.id, role: m.role, content: m.content.map(b => ({ ...b })) }
  if (m.toolCallId !== undefined) out.toolCallId = m.toolCallId
  if (m.isError !== undefined) out.isError = m.isError
  return out
}

// Keep the pre-response prefix boundary outside the editable file.
function snapshot(session, revision = randomUUID()) {
  const nodes = [...session.surface.nodes]
  const head = session.surface.systemNodes[0]
  if (!head || head.seq !== nodes[0] || session.surface.systemNodes.length !== 1) throw Error('expected stable system head')
  const items = expand(session.deriveMessages().slice(head.isEmpty ? 0 : 1))
  if (!items.length || items.some(m => !ROLES.has(m.role))) throw Error('unsupported context')
  checkPairs(items)
  return { revision, nodes, generation: session.surface.contentGeneration,
    items: JSON.parse(JSON.stringify(items)), session }
}

// One replacement event is the whole durable record of an edit: the log keeps the events that
// happened, and this event names the history the next request uses. `instead` is the history the
// replacement displaced, so a restart can undo an edit the API never accepted without reading any
// file the model can write; `restored` marks the event that already did so.
function replace(session, base, items, extra) {
  const { nodes } = base
  const event = session.append('user/message', {
    id: randomUUID(), role: 'user', source: { kind: marker, items, ...extra },
    content: text(PLACEHOLDER),
  }, { surfaceOp: { op: 'replace', startSeq: nodes[1], endSeq: nodes.at(-1) }, sourceEventSeqs: nodes.slice(1) })
  return event.seq
}

function commit(base, edit) {
  const { session, nodes, revision, items } = base
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)) throw Error('expected an object')
  if (edit.revision !== revision) throw Error('stale edit (unknown revision)')
  if (session.surface.contentGeneration !== base.generation) throw Error('stale edit (the history was replaced)')
  if (!equal(session.surface.nodes.slice(0, nodes.length), nodes)) throw Error('stale edit (the earlier history changed)')
  if (!Array.isArray(edit.items)) throw Error('expected {"revision": ..., "items": [...]}')
  const originals = new Map(items.map(m => [m.id, m]))
  const next = edit.items.map(m => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw Error('expected message objects')
    const unknown = Object.keys(m).find(k => !VIEW_KEYS.includes(k))
    if (unknown) throw Error('protected metadata: ' + unknown)
    if (m.id !== undefined && !originals.has(m.id)) throw Error('unknown or duplicate message')
    const old = m.id === undefined ? undefined : originals.get(m.id)
    if (old) {
      originals.delete(m.id)
      const original = view(old)
      const content = Array.isArray(m.content)
        ? m.content.map(b => (b && b.type === 'text' && typeof b.text === 'string' ? { type: 'text', text: b.text } : b))
        : m.content
      if (equal({ ...original, content }, original)) return old
      if (!Array.isArray(content) || !content.length ||
          !content.every(b => b?.type === 'text' && typeof b.text === 'string')) throw Error('expected text edit')
      if (!VIEW_KEYS.every(k => k === 'content' || k === 'id' || equal(m[k] ?? original[k], original[k]))) {
        throw Error('protected metadata')
      }
      const source = { ...old.source }
      delete source.replayState
      return { ...old, content, source }
    }
    if (!ROLES.has(m.role) || !Array.isArray(m.content) || !m.content.length ||
        !m.content.every(b => b && b.type === 'text' && typeof b.text === 'string')) throw Error('expected text edit')
    const content = m.content.map(({ text }) => ({ type: 'text', text }))
    const source = m.role === 'user' ? { kind: 'user' } : { kind: 'model', provider: 'freehand', model: 'edited' }
    return { id: randomUUID(), role: m.role, content, source }
  })
  checkPairs(next)
  if (equal(items, next)) return undefined
  return { seq: replace(session, base, next, { instead: base.items }) }
}

// Rough size of what a request actually costs, in tokens. Four characters per token matches the
// order of magnitude of English and code and stays honest as an estimate, never a measurement.
function estimate(messages) {
  let chars = 0
  for (const m of messages) for (const b of m.content ?? []) {
    if (typeof b.text === 'string') chars += b.text.length
    else chars += JSON.stringify(b).length
  }
  return Math.ceil(chars / 4)
}

const SUMMARY_PREFIX = 'The conversation history before this point was condensed into this summary:\n\n'
const SUMMARY_INSTRUCTION = 'Condense the part of a coding conversation below into one checkpoint another '
  + 'assistant can continue from. Keep exact file paths, commands, decisions, errors and open work; drop '
  + 'repetition. Output only the checkpoint text, no preamble, and never call tools.\n\n'
const MAX_SUMMARY_CHARS = 48000

const textOf = m => m.content.map(b => b.type === 'tool-call'
  ? `[called ${b.name} with ${String(b.arguments ?? '').slice(0, 400)}]`
  : String(b.text ?? '')).join('\n')

/**
 * Which leading messages a forced summary may replace. The kept tail always starts at a user
 * message that does not split a tool call from its result, and the newest one is always kept, so
 * the person's latest input and the tool work it produced survive. Bounded: one span, two groups.
 */
function spanToSummarize(indexed) {
  const items = indexed.map(entry => entry.item)
  const safe = []
  for (let i = 1; i < items.length; i += 1) {
    const previous = items[i - 1]
    if (previous.role === 'assistant' && previous.content.some(b => b.type === 'tool-call')) continue
    if (items[i].role !== 'user' || items[i].role === 'tool') continue
    // A cut inside one replacement event cannot name a whole node range.
    if (indexed[i].at === indexed[i - 1].at) continue
    if (i >= 2) safe.push(i)
  }
  if (!safe.length) return undefined
  const cut = safe.length > 1 ? safe[safe.length - 2] : safe[safe.length - 1]
  return { start: 0, end: cut }
}

function spanText(messages) {
  const joined = messages.map(m => `${m.role.toUpperCase()}: ${textOf(m)}`).join('\n\n')
  if (joined.length <= MAX_SUMMARY_CHARS) return joined
  const head = joined.slice(0, Math.floor(MAX_SUMMARY_CHARS * 0.65))
  const tail = joined.slice(-Math.floor(MAX_SUMMARY_CHARS * 0.3))
  return `${head}\n\n[... middle of this span omitted ...]\n\n${tail}`
}

/**
 * Which committed items a transcript file can be measured against after a restart. Only ids the
 * conversation already contains confirm a version; anything else is a file this session never
 * produced, and calling it an edit would let an unrelated document stand in for history.
 */
function alignToLog(items, edited) {
  if (!Array.isArray(edited) || !edited.every(m => m && typeof m === 'object' && !Array.isArray(m))) {
    return { ok: false }
  }
  const index = new Map(items.map((m, at) => [m.id, at]))
  let last = -1
  let previous = -1
  for (const m of edited) {
    if (m.id === undefined) continue
    const at = index.get(m.id)
    if (at === undefined || at <= previous) return { ok: false }
    previous = at
    last = at
  }
  if (last < 0 && items.length) return { ok: false }
  return { ok: true, through: last + 1 }
}

/**
 * Why a failed request failed. Only a provider refusing the request itself is an edit problem;
 * a retryable transport, rate limit or server failure leaves the candidate in place and must not
 * be reported to the model as a bad edit.
 */
function classify(error) {
  const code = error?.code ?? error?.failure?.code
  const status = error?.failure?.status ?? error?.status
  if (code === 'ABORTED' || error?.name === 'AbortError') return 'cancelled'
  if (code === 'CONTEXT_WINDOW_EXCEEDED') return 'overflow'
  if (code === 'INVALID_REQUEST' || status === 400 || status === 422) return 'rejected'
  return 'transient'
}

/**
 * Per-session state of the editable transcript: the file export, the adopted candidate, the last
 * history the API accepted, and the counters the per-turn status line reports.
 */
function createSync(store, session) {
  const id = session.id
  const state = {
    base: undefined, sha: undefined, pending: false, turns: 0, sent: [], notice: '', built: undefined,
    // `candidate` is the host's own copy of what the adopted edit replaced; it is the only thing a
    // rollback may restore, and it is never read back from a file the model can write.
    candidate: undefined, startedAt: Date.now(),
  }
  const clone = value => JSON.parse(JSON.stringify(value))
  // The file names the export it was written from, so an edit is always measured against the
  // history the model actually saw, even when a retry re-exported since.
  const revisions = []

  const sync = {
    get id() { return id },
    get file() { return store.file(id) },
    get turns() { return state.turns },
    get pending() { return state.pending },

    /** Adopt what the model changed in transcript.json since the last export. */
    adopt() {
      if (!state.base) return this.adoptAcrossRestart()
      const raw = store.read(id)
      if (!raw || raw.sha === state.sha) return { changed: false }
      state.sha = raw.sha
      let edit
      try {
        edit = JSON.parse(raw.text)
      } catch (error) {
        const count = store.keepRejected(id, raw.text)
        state.notice = `transcript.json is not valid JSON (${error.message}); the previous history is used (kept as .state/rejected-${count}.json)`
        return { changed: false, failed: state.notice }
      }
      const base = Array.isArray(edit?.items) ? revisions.find(r => r.revision === edit.revision) : undefined
      let committed
      try {
        if (!base) throw Error('stale edit')
        committed = commit(base, edit)
      } catch (error) {
        const count = store.keepRejected(id, raw.text)
        state.notice = `your edited transcript.json was rejected (${error.message}); the previous history is used (kept as .state/rejected-${count}.json)`
        return { changed: false, failed: state.notice }
      }
      if (!committed) return { changed: false }
      state.pending = true
      // What to undo: the replacement node this adoption created, and the history it replaced.
      // Both come from the host's own export, so undo targets exactly the edit — nodes appended
      // after it (a person's message, a tool result) and the turn's own messages are untouched.
      state.candidate = { nodes: [base.nodes[0], committed.seq], items: clone(base.items) }
      state.notice = `loaded your edited transcript.json (${edit.items.length} items); the rest of the turn was kept after them`
      return { changed: true, items: edit.items.length }
    },

    /**
     * The first adopt of a process: the file may hold an edit the previous run never sent. Its
     * version is confirmed against the committed log by message id — no stored revision, no file
     * in `.state/` — and anything that cannot be confirmed keeps a conflict copy instead of
     * standing in for history.
     */
    adoptAcrossRestart() {
      const head = session.surface.systemNodes[0]
      const raw = store.read(id)
      if (!raw) return { changed: false }
      state.sha = raw.sha
      if (!head || head.isEmpty) return { changed: false }
      const indexed = expandIndexed(session.deriveMessages()).slice(1)
      const items = indexed.map(entry => entry.item)
      let parsed
      try {
        parsed = JSON.parse(raw.text)
      } catch (error) {
        const count = store.keepRejected(id, raw.text)
        state.notice = `transcript.json is not valid JSON (${error.message}); the committed history is used (kept as .state/rejected-${count}.json)`
        return { changed: false, failed: state.notice }
      }
      const aligned = alignToLog(items, parsed?.items)
      // A replacement node is indivisible. A partial match must not erase its unmatched tail.
      if (!aligned.ok || !aligned.through || indexed[aligned.through - 1].at === indexed[aligned.through]?.at) {
        const count = store.keepRejected(id, raw.text)
        state.notice = 'transcript.json could not be tied to a version of this conversation, so it was not '
          + `loaded and the committed history is used (conflict copy kept as .state/rejected-${count}.json)`
        return { changed: false, failed: state.notice }
      }
      // The base is the committed prefix the file can speak for; everything after it is the tail
      // that arrived after that export and is kept by the replacement.
      const rawEnd = aligned.through === 0 ? 0 : indexed[aligned.through - 1].at
      const base = { revision: parsed.revision ?? randomUUID(),
        nodes: session.surface.nodes.slice(0, rawEnd + 1),
        generation: session.surface.contentGeneration, items: items.slice(0, aligned.through), session }
      let committed
      try {
        committed = commit(base, { ...parsed, revision: base.revision })
      } catch (error) {
        const count = store.keepRejected(id, raw.text)
        state.notice = `transcript.json was rejected (${error.message}); the committed history is used `
          + `(kept as .state/rejected-${count}.json)`
        return { changed: false, failed: state.notice }
      }
      if (!committed) return { changed: false }
      state.base = base
      revisions.push(base)
      state.pending = true
      state.candidate = { nodes: [base.nodes[0], committed.seq], items: clone(base.items) }
      state.notice = `loaded the edit your previous run left in transcript.json (${parsed.items.length} items); `
        + 'everything that arrived after that export was kept after them'
      return { changed: true, items: parsed.items.length }
    },

    /** Export the history the model may edit, and remember the boundary it can replace. */
    export() {
      const base = snapshot(session)
      const written = store.write(id, { revision: base.revision, items: base.items.map(view) })
      state.base = base
      state.sha = written.sha
      revisions.push(base)
      if (revisions.length > 8) revisions.shift()
      store.patchMeta(id, { revision: base.revision, sha: written.sha })
      return base
    },

    /** The API accepted this request, so the pending edit is no longer a candidate for undo. */
    accept() {
      state.pending = false
      state.candidate = undefined
      state.turns += 1
    },

    /**
     * Undo the adopted edit by restoring the history it replaced, over exactly the span it took.
     * The restored items are the host's own export, never a file the model could have written, and
     * everything appended after that span stays. Without a candidate this reports failure instead
     * of guessing, so the caller keeps the provider's error.
     */
    revert(reason) {
      if (!state.pending) return false
      const candidate = state.candidate
      if (!candidate?.items?.length) return false
      try {
        checkPairs(candidate.items)
      } catch {
        return false
      }
      replace(session, candidate, clone(candidate.items))
      state.pending = false
      state.candidate = undefined
      const rejected = store.read(id)?.text
      if (rejected) store.keepRejected(id, rejected)
      state.notice = reason === 'overflow'
        ? 'your edited history no longer fit the model window, so the history before your edit was restored; shorten it before sending again'
        : 'the API rejected your edited transcript, so the history before your edit was restored; the reason is above the original error'
      return true
    },

    /**
     * Once per process, before the first request: if the log's last surface node is an adoption
     * marker nothing followed, the API never answered that request, so the history the marker
     * displaced is restored from the marker itself. No file is read to decide this.
     */
    async reconcile() {
      if (state.reconciled) return
      state.reconciled = true
      let events
      try {
        events = await session.readEvents()
      } catch {
        return
      }
      let applied
      for (let at = events.length - 1; at >= 0; at -= 1) {
        const event = events[at]
        if (event.type === 'user/message' && event.data?.source?.kind === marker) { applied = event; break }
      }
      if (!applied) return
      const source = applied.data.source
      if (source.restored === true || !Array.isArray(source.instead)) return
      // An assistant message after the edit is the answer that accepted it; without one the request
      // carrying this edit never got through, so the history it displaced is restored.
      if (events.some(event => event.type === 'assistant/message' && event.seq > applied.seq)) return
      const nodes = session.surface.nodes
      if (nodes[0] === undefined) return
      replace(session, { nodes: [nodes[0], applied.seq] }, source.instead, { restored: true })
      state.rolledBack = true
      state.notice = 'the edit your previous run had applied was never accepted, so the history before it '
        + 'was restored from the session log; apply it again if you still want it'
    },

    /**
     * Bounded forced summary at the window's edge. One auxiliary, tool-free model call condenses
     * the oldest part of the history — never the newest input and never half a tool pair — and a
     * summary that is empty, fails, or saves nothing leaves the history untouched.
     */
    async summarize(llm, signal) {
      const nodes = [...session.surface.nodes]
      const generation = session.surface.contentGeneration
      const head = session.surface.systemNodes[0]
      const derived = session.deriveMessages()
      if (!head || head.isEmpty || derived.length !== nodes.length) return false
      const indexed = expandIndexed(derived).slice(1)
      const plan = spanToSummarize(indexed)
      if (!plan) return false
      const route = session.requestContext?.()
      if (!route?.provider || !route.model) return false
      const span = indexed.slice(plan.start, plan.end).map(entry => entry.item)
      let summary = ''
      try {
        for await (const chunk of llm.stream({
          provider: route.provider, model: route.model, sessionId: id, purpose: 'compaction',
          ...signal === undefined ? {} : { signal },
          messages: [{ id: randomUUID(), role: 'user', source: { kind: 'user' },
            content: text(SUMMARY_INSTRUCTION + spanText(span)) }],
          tools: [],
        })) {
          if (chunk.type === 'text-delta') summary += chunk.text
          if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) return false
        }
      } catch {
        return false
      }
      summary = summary.trim()
      if (!summary) return false
      if (estimate([{ content: text(SUMMARY_PREFIX + summary) }]) >= estimate(span)) return false
      if (signal?.aborted || generation !== session.surface.contentGeneration ||
          store.read(id)?.sha !== state.sha) return false
      // `at` is the index in the undivided derived messages, which is the surface node index.
      const rawStart = indexed[plan.start].at
      const rawEnd = indexed[plan.end - 1].at
      if (rawStart > rawEnd || rawEnd >= nodes.length) return false
      session.append('user/message', {
        id: randomUUID(), role: 'user', source: { kind: 'user' }, content: text(SUMMARY_PREFIX + summary),
      }, { surfaceOp: { op: 'replace', startSeq: nodes[rawStart], endSeq: nodes[rawEnd] },
        sourceEventSeqs: nodes.slice(rawStart, rawEnd + 1) })
      state.notice = 'your context was over the model window, so the oldest part was condensed into one summary; '
        + 'the newest messages and their tool results were kept'
      return true
    },

    /** The status line FreeHand shows after every turn, or '' when usage is unavailable. */
    status(messages, usage, window) {
      const parts = [`turn ${state.turns + 1}`, `context ~${estimate(messages)} tokens${window ? ` / ${window}` : ''}`]
      if (usage) {
        const total = (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
        parts.push(`total in ${total} (cached ${usage.cacheReadTokens ?? 0}) out ${usage.outputTokens ?? 0}`)
      }
      parts.push(`${((Date.now() - state.startedAt) / 60000).toFixed(1)} min elapsed`)
      return `[harness] ${parts.join(' | ')} | cost unknown`
    },

    remember(messages) { state.sent = JSON.parse(JSON.stringify(messages)) },
    /** A notice is about the request that follows the edit, so it is consumed once. */
    takeNotice() {
      const value = state.notice
      state.notice = ''
      return value
    },
    get built() { return state.built },
    set built(value) { state.built = value },
    get reconciled() { return state.reconciled },
    get rolledBack() { return state.rolledBack },
  }
  return sync
}

/**
 * Expand the editable history on llm/stream for FreeHand's own main requests, and keep the
 * best-effort acceptance and rollback contract around the attempt. Nothing here rewrites the
 * session log or re-runs a tool.
 */
function plugin(options = {}) {
  const { isAgentLoopRequest, accept, resolve, sessions, preset, store: provided, status = true } = options
  return { name: 'freehand-context', inject: ['llm'], apply(ctx) {
    const store = provided ?? (ctx.get?.('freehandTranscript') ?? undefined)
    if (!store) throw Error('missing transcript store')
    // A preset-scoped plugin must never act on another conversation. The binding is explicit: the
    // durable preset id in the Session header, or a filter a test injects.
    if (typeof accept !== 'function' && typeof sessions?.has !== 'function' && typeof preset !== 'string') {
      throw Error('freehand-context needs a session binding: preset, sessions, or accept')
    }
    const forwarded = new WeakSet()
    const prepared = new WeakMap()
    const syncs = new Map()

    const sessionOf = id => {
      if (typeof resolve === 'function') return resolve(id)
      const direct = ctx.sessions?.get?.(id)
      if (direct) return direct
      const agent = ctx.agents?.get?.(id)
      return agent?.session
    }

    // Whose conversation this is: the durable composition id, so a session composed by another
    // preset is never expanded, never exported and never rolled back by this plugin.
    const belongs = id => {
      if (typeof accept === 'function') return accept(id)
      if (typeof sessions?.has === 'function') return sessions.has(id)
      return sessionOf(id)?.header?.agentPreset === preset
    }

    const syncFor = session => {
      const known = syncs.get(session.id)
      if (known) return known
      const fresh = createSync(store, session)
      syncs.set(session.id, fresh)
      return fresh
    }

    const usageOf = session => {
      try { return ctx.sessionProjections?.getProjections?.(session, ['tokenUsage'])?.values?.tokenUsage } catch { return undefined }
    }

    // The route metadata the session recorded for its last request, and only when it is the route
    // this request uses: `resolveModel` is asynchronous and cannot be read here.
    const windowOf = (session, request) => {
      try {
        const context = session.requestContext?.()
        if (!context || context.provider !== request.provider || context.model !== request.model) return undefined
        return context.contextWindow
      } catch { return undefined }
    }

    // Notices ride the request only: the model sees what happened, and neither the log nor the
    // editable file grows by one message per turn. Nothing here changes the accepted history.
    const render = (messages, sync, session, request) => {
      const notices = []
      const notice = sync.takeNotice()
      if (notice) notices.push(notice)
      if (status) notices.push(sync.status(messages, usageOf(session), windowOf(session, request)))
      if (!notices.length) return messages
      return [...messages, { id: randomUUID(), role: 'user', source: { kind: 'user' },
        content: text(`<system-reminder>\n${notices.join('\n')}\n</system-reminder>`) }]
    }

    const build = (request, session, sync) => {
      // After a rollback of an edit nobody accepted, the file still holds that edit: exporting the
      // restored history is the repair, so it is not adopted back.
      if (!sync.rolledBack) sync.adopt()
      sync.export()
      const messages = expand(session.deriveMessages())
      checkPairs(messages.slice(1))
      sync.remember(messages.slice(1))
      const outbound = render(messages, sync, session, request)
      return { messages: Object.freeze(outbound), session, sync }
    }

    // `nodes` are sequence numbers. A retried attempt must resend exactly the messages the first
    // attempt sent, so the messages of one build are reused while the surface has not moved —
    // never the request envelope, whose route and signal belong to the attempt being made now.
    const surfaceKey = session =>
      `${session.surface.contentGeneration}:${session.surface.nodes.length}:`
      + `${session.surface.nodes[0]}:${session.surface.nodes.at(-1)}`

    async function* dispatch(entry) {
      for await (const chunk of ctx.llm.stream(entry.outbound)) {
        // Every stream ends in exactly one finish chunk; only a real completion makes what we
        // sent the version to fall back to. Errors and cancellations arrive here, not as throws.
        const failure = chunk?.type === 'finish' ? chunk.reason?.kind : undefined
        if (failure !== undefined && failure !== 'error' && failure !== 'aborted') entry.sync.accept()
        yield chunk
      }
    }

    ctx.on('llm/stream', function (request, next) {
      if (forwarded.has(request)) return next()
      if (request.purpose !== undefined) return next()
      if (typeof isAgentLoopRequest === 'function' && !isAgentLoopRequest(request)) return next()
      if (!belongs(request.sessionId)) return next()
      const session = sessionOf(request.sessionId)
      if (!session) return next()
      const sync = syncFor(session)
      const key = surfaceKey(session)
      const cached = prepared.get(request) ?? (sync.built?.key === key ? sync.built : undefined)
      const send = entry => {
        const outbound = Object.freeze({ ...request, messages: entry.messages })
        forwarded.add(outbound)
        entry.outbound = outbound
        return dispatch(entry)
      }
      const prepare = () => {
        const built = build(request, session, sync)
        if (!built) return undefined
        // Stored under the surface the build left behind: an edit adoption changed it, and the
        // retried attempt sees that same surface.
        const entry = { key: surfaceKey(session), ...built }
        sync.built = entry
        prepared.set(request, entry)
        return entry
      }
      if (cached) return send(cached)
      // The first request of a process may have to read the log tail to settle an edit the previous
      // run left unaccepted; everything after that stays synchronous.
      if (!sync.reconciled) {
        return (async function* () {
          await sync.reconcile()
          const entry = prepare()
          if (!entry) {
            yield* next()
            return
          }
          yield* send(entry)
        })()
      }
      const entry = prepare()
      if (!entry) return next()
      return send(entry)
    })

    // The loop's own failure seam: only a provider refusing the request is an edit problem, and
    // undoing that edit is the fix. Transport, rate-limit and cancellation
    // failures keep the candidate and let the ordinary retry machinery decide.
    const attempts = new WeakMap()
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (signal?.aborted) return next()
      const session = agent?.session
      if (!session || !belongs(session.id)) return next()
      const sync = syncs.get(session.id)
      if (!sync) return next()
      const kind = classify(failure)
      if (kind !== 'rejected' && kind !== 'overflow') return next()
      const used = attempts.get(agent) ?? 0
      if (used >= 1) return next()
      let recovered = false
      if (sync.pending) recovered = sync.revert(kind)
      // Nothing was edited, so there is nothing to undo: an oversized request gets one bounded
      // forced summary instead, and a summary that cannot be produced leaves the error in place.
      else if (kind === 'overflow') recovered = await sync.summarize(ctx.llm, signal)
      else return next()
      if (!recovered) return next()
      attempts.set(agent, used + 1)
      return { kind: 'retry' }
    })
    ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') attempts.delete(agent) })
  } }
}

module.exports = { snapshot, commit, expand, checkPairs, estimate, classify, createSync, plugin, marker, view }
