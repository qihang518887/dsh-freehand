'use strict'
const { isDeepStrictEqual: equal } = require('node:util')
const { randomUUID, createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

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

/**
 * Validate one editable transcript without touching attachment storage. Local image blocks are
 * left as pending slots for resolveImages(); every other block is already in its durable shape.
 */
function planEdit(base, edit) {
  const { session, nodes, revision, items } = base
  if (!edit || typeof edit !== 'object' || Array.isArray(edit)) throw Error('expected an object')
  if (edit.revision !== revision) throw Error('stale edit (unknown revision)')
  if (session.surface.contentGeneration !== base.generation) throw Error('stale edit (the history was replaced)')
  if (!equal(session.surface.nodes.slice(0, nodes.length), nodes)) throw Error('stale edit (the earlier history changed)')
  if (!Array.isArray(edit.items)) throw Error('expected {"revision": ..., "items": [...]}')
  const originals = new Map(items.map(m => [m.id, m]))
  const pending = []
  const localImage = (block, role) => {
    if (role !== 'user') throw Error('images are allowed only in user messages')
    if (Object.keys(block).some(k => k !== 'type' && k !== 'path') || !Object.hasOwn(block, 'path')) {
      throw Error('image edits accept only {"type":"image","path":"..."}')
    }
    if (typeof block.path !== 'string' || !block.path) throw Error('image path must be a non-empty string')
    const slot = { type: 'pending-image', path: block.path }
    pending.push(slot)
    return slot
  }
  const next = edit.items.map(m => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw Error('expected message objects')
    const unknown = Object.keys(m).find(k => !VIEW_KEYS.includes(k))
    if (unknown) throw Error('protected metadata: ' + unknown)
    if (m.id !== undefined && !originals.has(m.id)) throw Error('Unknown or duplicate message ID. Omit id for new messages. Keep the original id when editing or moving a message. Never reuse an id twice.')
    const old = m.id === undefined ? undefined : originals.get(m.id)
    if (old) {
      originals.delete(m.id)
      const original = view(old)
      const content = Array.isArray(m.content)
        ? m.content.map(b => (b && typeof b === 'object' && !Array.isArray(b) && b.type === 'text' && typeof b.text === 'string' &&
            Object.keys(b).length === 2 ? { type: 'text', text: b.text } : b))
        : m.content
      if (equal({ ...original, content }, original)) return old
      if (!Array.isArray(content) || !content.length) throw Error('expected text edit')
      if (!VIEW_KEYS.every(k => k === 'content' || k === 'id' || equal(m[k] ?? original[k], original[k]))) {
        throw Error('protected metadata')
      }
      // Native images already owned by this user message may stay, move or be removed, but a
      // model-supplied attachment id is never accepted as a new or replacement image.
      const ownImages = old.role === 'user' && Array.isArray(old.content)
        ? old.content.filter(b => b && b.type === 'image' && b.attachment) : []
      const kept = new Set()
      const blocks = content.map(b => {
        if (b && typeof b === 'object' && !Array.isArray(b) && b.type === 'text' && typeof b.text === 'string') {
          if (Object.keys(b).some(k => k !== 'type' && k !== 'text')) throw Error('unexpected fields on a text block')
          return { type: 'text', text: b.text }
        }
        if (b && typeof b === 'object' && !Array.isArray(b) && b.type === 'image') {
          if (Object.hasOwn(b, 'attachment')) {
            if (!old || old.role !== 'user') throw Error('image reference is not an original image of this message')
            const at = ownImages.findIndex((originalImage, i) => !kept.has(i) && equal(originalImage, b))
            if (at < 0) throw Error('image reference is not an original image of this message')
            kept.add(at)
            return ownImages[at]
          }
          return localImage(b, old.role)
        }
        throw Error('expected text edit')
      })
      const source = { ...old.source }
      delete source.replayState
      return { ...old, content: blocks, source }
    }
    if (!ROLES.has(m.role) || !Array.isArray(m.content) || !m.content.length) throw Error('expected text edit')
    const content = m.content.map(b => {
      if (b && typeof b === 'object' && !Array.isArray(b) && b.type === 'text' && typeof b.text === 'string') {
        if (Object.keys(b).some(k => k !== 'type' && k !== 'text')) throw Error('unexpected fields on a text block')
        return { type: 'text', text: b.text }
      }
      if (b && typeof b === 'object' && !Array.isArray(b) && b.type === 'image') return localImage(b, m.role)
      throw Error('expected text edit')
    })
    const source = m.role === 'user' ? { kind: 'user' } : { kind: 'model', provider: 'freehand', model: 'edited' }
    return { id: randomUUID(), role: m.role, content, source }
  })
  checkPairs(next)
  return { next, pending }
}

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(\..*)?$/i

function sniffImage(data) {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
      data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6) {
    const sig = data.subarray(0, 6).toString('latin1')
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'image/gif'
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' &&
      data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return undefined
}

function imagePathSyntax(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) throw Error('invalid image path')
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw Error('invalid image path')
  if (/^[\\/]{2}/.test(raw)) throw Error('network or device image paths are not allowed')
  if (process.platform === 'win32') {
    if (raw.includes(':') && (!/^[A-Za-z]:[\\/]/.test(raw) || raw.slice(2).includes(':'))) throw Error('invalid image path')
    for (const segment of raw.split(/[\\/]+/)) {
      if (WINDOWS_DEVICE.test(segment.replace(/[ .]+$/, ''))) throw Error('device image paths are not allowed')
    }
  }
}

function within(root, target) {
  const rel = path.relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

/**
 * Read one workspace-local regular image without following links out of the workspace. The
 * bytes live only in memory until the attachment service admits them.
 */
async function readWorkspaceImage(raw, root, limits) {
  imagePathSyntax(raw)
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw Error('image edits need a session workspace directory')
  let realRoot
  try {
    realRoot = await fs.promises.realpath(root)
    if (!(await fs.promises.stat(realRoot)).isDirectory()) throw Error('not a directory')
  } catch {
    throw Error('session workspace directory is unavailable')
  }
  const target = path.resolve(realRoot, raw)
  if (!within(realRoot, target)) throw Error('image path is outside the session workspace')
  let realTarget
  try { realTarget = await fs.promises.realpath(target) } catch { throw Error('image file is missing') }
  if (!within(realRoot, realTarget)) throw Error('image link leaves the session workspace')
  let info
  try { info = await fs.promises.stat(realTarget) } catch { throw Error('image file is missing') }
  if (!info.isFile()) throw Error('image path is not a regular file')
  if (info.size <= 0) throw Error('image file is empty')
  if (info.size > limits.maxImageBytes) throw Error('image exceeds the configured byte limit')
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
  let handle
  try { handle = await fs.promises.open(realTarget, flags) } catch { throw Error('image file could not be opened') }
  try {
    const opened = await handle.stat()
    if (!opened.isFile() || (info.ino && opened.ino && info.ino !== opened.ino) ||
        (info.dev && opened.dev && info.dev !== opened.dev)) {
      throw Error('image file changed while it was being checked')
    }
    if (opened.size <= 0) throw Error('image file is empty')
    if (opened.size > limits.maxImageBytes) throw Error('image exceeds the configured byte limit')
    const again = await fs.promises.realpath(target).catch(() => undefined)
    if (again !== realTarget || !within(realRoot, again)) throw Error('image link leaves the session workspace')
    const chunks = []
    let total = 0
    while (total <= limits.maxImageBytes) {
      const want = Math.min(65536, limits.maxImageBytes + 1 - total)
      const buffer = Buffer.allocUnsafe(want)
      const { bytesRead } = await handle.read(buffer, 0, want, null)
      if (!bytesRead) break
      total += bytesRead
      if (total > limits.maxImageBytes) throw Error('image exceeds the configured byte limit')
      chunks.push(buffer.subarray(0, bytesRead))
    }
    if (!total) throw Error('image file is empty')
    const data = Buffer.concat(chunks, total)
    const mediaType = sniffImage(data)
    if (!mediaType) throw Error('unsupported image format (expected PNG, JPEG, GIF or WEBP)')
    if (!Array.isArray(limits.mediaTypes) || !limits.mediaTypes.includes(mediaType)) {
      throw Error(`image type ${mediaType} is not accepted by this deployment`)
    }
    return { realTarget, data, mediaType }
  } finally {
    await handle.close()
  }
}

/** Admit every new local image through the native attachment service before publishing any ref. */
async function resolveImages(next, pending, host) {
  const attachments = typeof host?.attachments === 'function' ? host.attachments() : host?.attachments
  if (!attachments || typeof attachments.validateImage !== 'function' || typeof attachments.saveImage !== 'function') {
    throw Error('image attachments are unavailable in this session')
  }
  const limits = attachments.imageLimits
  if (!limits || !Number.isSafeInteger(limits.maxImageBytes) || limits.maxImageBytes <= 0 ||
      !Number.isSafeInteger(limits.maxImagesPerMessage) || limits.maxImagesPerMessage <= 0 ||
      !Number.isSafeInteger(limits.maxMessageImageBytes) || limits.maxMessageImageBytes <= 0 ||
      !Array.isArray(limits.mediaTypes)) {
    throw Error('image attachments are unavailable in this session')
  }
  const root = typeof host?.workspace === 'function' ? host.workspace() : host?.workspace
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw Error('image edits need a session workspace directory')
  // Count every new occurrence and its message's existing native images before reading any file.
  const budgets = []
  for (const message of next) {
    if (!message.content.some(block => block.type === 'pending-image')) continue
    let count = 0
    let bytes = 0
    for (const block of message.content) {
      if (block.type === 'pending-image') count += 1
      else if (block.type === 'image' && block.attachment) {
        count += 1
        bytes += typeof block.attachment.bytes === 'number' ? block.attachment.bytes : 0
      }
    }
    if (count > limits.maxImagesPerMessage) throw Error('too many images in one message')
    if (bytes > limits.maxMessageImageBytes) throw Error('images in one message exceed the aggregate byte limit')
    budgets.push({ message, bytes, paths: message.content.filter(b => b.type === 'pending-image').map(b => b.path) })
  }
  const uniquePaths = [...new Set(pending.map(slot => slot.path))]
  const digest = data => createHash('sha256').update(data).digest('hex')
  const entries = new Map()
  // First pass: read one file at a time, fully validate it, charge its bytes to every message that
  // uses it, then release the buffer. No image bytes are retained across files.
  for (const raw of uniquePaths) {
    let entry = await readWorkspaceImage(raw, root, limits)
    await attachments.validateImage({ data: entry.data, mediaType: entry.mediaType })
    const bytes = entry.data.byteLength
    for (const budget of budgets) {
      const occurrences = budget.paths.filter(p => p === raw).length
      if (occurrences) budget.bytes += bytes * occurrences
      if (budget.bytes > limits.maxMessageImageBytes) throw Error('images in one message exceed the aggregate byte limit')
    }
    entries.set(raw, { mediaType: entry.mediaType, bytes, sha256: digest(entry.data) })
    entry = undefined
  }
  // Second pass: admit one image at a time and keep only the durable native reference. A file
  // changed after validation is refused instead of publishing bytes that were never checked.
  for (const [raw, expected] of entries) {
    const entry = await readWorkspaceImage(raw, root, limits)
    if (entry.mediaType !== expected.mediaType || entry.data.byteLength !== expected.bytes ||
        digest(entry.data) !== expected.sha256) {
      throw Error('image file changed while it was being checked')
    }
    const ref = await attachments.saveImage({ data: entry.data, mediaType: entry.mediaType })
    if (!ref || typeof ref.attachmentId !== 'string') throw Error('attachment storage returned an invalid image reference')
    expected.ref = JSON.parse(JSON.stringify(ref))
  }
  return next.map(message => ({
    ...message,
    content: message.content.map(block => block.type === 'pending-image'
      ? { type: 'image', attachment: JSON.parse(JSON.stringify(entries.get(block.path).ref)) }
      : block),
  }))
}

async function applyEdit(base, edit, host) {
  const { next, pending } = planEdit(base, edit)
  if (!pending.length) {
    if (equal(base.items, next)) return undefined
    return { seq: replace(base.session, base, next, { instead: base.items }) }
  }
  const resolved = await resolveImages(next, pending, host)
  const { session, nodes } = base
  if (session.surface.contentGeneration !== base.generation) throw Error('stale edit (the history was replaced)')
  if (!equal(session.surface.nodes.slice(0, nodes.length), nodes)) throw Error('stale edit (the earlier history changed)')
  if (typeof host?.current === 'function' && !host.current()) {
    throw Error('stale edit (the transcript or workspace changed while images were being read)')
  }
  if (equal(base.items, resolved)) return undefined
  return { seq: replace(session, base, resolved, { instead: base.items }) }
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
function createSync(store, session, host = {}) {
  const id = session.id
  const state = {
    base: undefined, sha: undefined, pending: false, turns: 0, notice: '', built: undefined,
    // `candidate` is the host's own copy of what the adopted edit replaced; it is the only thing a
    // rollback may restore, and it is never read back from a file the model can write.
    candidate: undefined, startedAt: Number.isFinite(session.header?.createdAt) ? session.header.createdAt : Date.now(),
    eventCursor: 0, eventCount: 0,
  }
  const clone = value => JSON.parse(JSON.stringify(value))
  // Restore accepted-call count from the durable log; failed retries and summaries are not turns.
  const refreshLog = async () => {
    if (typeof session.readEvents !== 'function') return []
    let events
    try {
      events = await session.readEvents(state.eventCursor)
    } catch {
      return []
    }
    for (const event of events) {
      if (event?.type === 'assistant/message' && event.data?.interrupted !== true) state.eventCount += 1
    }
    if (events.length) state.eventCursor = events.at(-1).seq + 1
    state.turns = Math.max(state.turns, state.eventCount)
    return events
  }
  const resolveWorkspace = () => typeof host.workspace === 'function' ? host.workspace(session) : host.workspace
  const editHost = sha => {
    const workspace = resolveWorkspace()
    return {
      attachments: host.attachments,
      workspace,
      // The draft and its workspace must still be the ones these images were admitted for.
      current: () => store.read(id)?.sha === sha && resolveWorkspace() === workspace,
    }
  }
  // Image edits read and validate files asynchronously. Builds for one session run one at a time,
  // so two concurrent requests cannot both adopt the same file or interleave their exports.
  let tail = Promise.resolve()
  // The file names the export it was written from, so an edit is always measured against the
  // history the model actually saw, even when a retry re-exported since.
  const revisions = []

  const sync = {
    get pending() { return state.pending },
    refreshLog,
    serialize(task) {
      const run = tail.then(task, task)
      tail = run.then(() => undefined, () => undefined)
      return run
    },

    /** Adopt what the model changed in transcript.json since the last export. */
    async adopt() {
      if (!state.base) return this.adoptAcrossRestart()
      let raw = store.read(id)
      if (!raw || raw.sha === state.sha) return { changed: false }
      const stableSha = state.sha
      for (let attempt = 0; ; attempt += 1) {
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
          committed = await applyEdit(base, edit, editHost(raw.sha))
        } catch (error) {
          const latest = store.read(id)
          if (latest && latest.sha !== raw.sha) {
            if (attempt < 2) { raw = latest; state.sha = raw.sha; continue }
            // Leave the newer draft unacknowledged so the next build tries to adopt it again
            // instead of exporting the old history over it.
            state.sha = stableSha
            state.notice = 'transcript.json changed while your edit was being checked; the newer draft was kept and the previous history is used for this request'
            return { changed: false, failed: state.notice, superseded: true }
          }
          const count = store.keepRejected(id, raw.text)
          state.notice = `your edited transcript.json was rejected (${error.message}); the previous history is used (kept as .state/rejected-${count}.json)`
          return { changed: false, failed: state.notice }
        }
        if (!committed) {
          // A concurrent writer may have replaced the file with a new valid draft while the
          // no-op comparison ran; do not silently overwrite it with the old export.
          const latest = store.read(id)
          if (latest && latest.sha !== raw.sha) {
            if (attempt < 2) { raw = latest; state.sha = raw.sha; continue }
            state.sha = stableSha
            state.notice = 'transcript.json changed while your edit was being checked; the newer draft was kept and the previous history is used for this request'
            return { changed: false, failed: state.notice, superseded: true }
          }
          return { changed: false }
        }
        state.pending = true
        // What to undo: the replacement node this adoption created, and the history it replaced.
        // Both come from the host's own export, so undo targets exactly the edit — nodes appended
        // after it (a person's message, a tool result) and the turn's own messages are untouched.
        state.candidate = { nodes: [base.nodes[0], committed.seq], items: clone(base.items) }
        state.notice = `loaded your edited transcript.json (${edit.items.length} items); the rest of the turn was kept after them`
        return { changed: true, items: edit.items.length }
      }
    },

    /**
     * The first adopt of a process: the file may hold an edit the previous run never sent. Its
     * version is confirmed against the committed log by message id — no stored revision, no file
     * in `.state/` — and anything that cannot be confirmed keeps a conflict copy instead of
     * standing in for history.
     */
    async adoptAcrossRestart() {
      const head = session.surface.systemNodes[0]
      let raw = store.read(id)
      if (!raw) return { changed: false }
      const stableSha = state.sha
      state.sha = raw.sha
      if (!head || head.isEmpty) return { changed: false }
      const indexed = expandIndexed(session.deriveMessages()).slice(1)
      const items = indexed.map(entry => entry.item)
      for (let attempt = 0; ; attempt += 1) {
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
          committed = await applyEdit(base, { ...parsed, revision: base.revision }, editHost(raw.sha))
        } catch (error) {
          const latest = store.read(id)
          if (latest && latest.sha !== raw.sha) {
            if (attempt < 2) { raw = latest; state.sha = raw.sha; continue }
            state.sha = stableSha
            state.notice = 'transcript.json changed while your edit was being checked; the newer draft was kept and the committed history is used for this request'
            return { changed: false, failed: state.notice, superseded: true }
          }
          const count = store.keepRejected(id, raw.text)
          state.notice = `transcript.json was rejected (${error.message}); the committed history is used `
            + `(kept as .state/rejected-${count}.json)`
          return { changed: false, failed: state.notice }
        }
        if (!committed) {
          const latest = store.read(id)
          if (latest && latest.sha !== raw.sha) {
            if (attempt < 2) { raw = latest; state.sha = raw.sha; continue }
            state.sha = stableSha
            state.notice = 'transcript.json changed while your edit was being checked; the newer draft was kept and the committed history is used for this request'
            return { changed: false, failed: state.notice, superseded: true }
          }
          return { changed: false }
        }
        state.base = base
        revisions.push(base)
        state.pending = true
        state.candidate = { nodes: [base.nodes[0], committed.seq], items: clone(base.items) }
        state.notice = `loaded the edit your previous run left in transcript.json (${parsed.items.length} items); `
          + 'everything that arrived after that export was kept after them'
        return { changed: true, items: parsed.items.length }
      }
    },

    /** Export the history the model may edit, and remember the boundary it can replace. */
    export() {
      const base = snapshot(session)
      const written = store.write(id, { revision: base.revision, items: base.items.map(view) })
      state.base = base
      state.sha = written.sha
      revisions.push(base)
      if (revisions.length > 8) revisions.shift()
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
      const events = await refreshLog()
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

    /**
     * Expanded-context estimate beside the last provider-measured input. Totals mirror DSH's native
     * main-request tokenUsage projection, not a complete bill.
     */
    status(messages, usage, window, measured) {
      const startedAt = Number.isFinite(session.header?.createdAt) ? session.header.createdAt : state.startedAt
      const elapsed = Math.max(0, Date.now() - startedAt)
      const context = [`context ~${estimate(messages)} tokens`]
      if (Number.isFinite(measured) && measured >= 0) context.push(`(last measured ${measured})`)
      if (window) context.push(`/ ${window}`)
      const parts = [`turn ${state.turns + 1}`, context.join(' ')]
      if (usage != null) {
        const uncached = usage.uncachedInputTokens ?? 0
        const cached = usage.cacheReadTokens ?? 0
        const written = usage.cacheWriteTokens ?? 0
        parts.push(`total in ${uncached + cached + written} (uncached ${uncached}, cached ${cached}, `
          + `written ${written}) out ${usage.outputTokens ?? 0}`)
      }
      parts.push(`${(elapsed / 60000).toFixed(1)} min elapsed`, 'cost unknown')
      return `[harness] ${parts.join(' | ')}`
    },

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
  const { isAgentLoopRequest, accept, resolve, sessions, preset, store: provided, status = true, attachments, workspace } = options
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
    const syncs = new WeakMap()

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
      const known = syncs.get(session)
      if (known) return known
      const fresh = createSync(store, session, { attachments, workspace })
      syncs.set(session, fresh)
      return fresh
    }

    const statsOf = session => {
      try {
        const values = ctx.get('sessionProjections')?.getProjections?.(session, ['tokenUsage', 'contextPressure'])?.values
        const usage = values?.tokenUsage
        const measured = values?.contextPressure?.pressureTokens
        const reported = measured !== undefined || (usage != null && (
          usage.uncachedInputTokens || usage.cacheReadTokens || usage.cacheWriteTokens || usage.outputTokens))
        return { usage: reported ? usage : undefined, measured }
      } catch {
        return {}
      }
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
      if (status) {
        const stats = statsOf(session)
        notices.push(sync.status(messages, stats.usage, windowOf(session, request), stats.measured))
      }
      if (!notices.length) return messages
      return [...messages, { id: randomUUID(), role: 'user', source: { kind: 'user' },
        content: text(`<system-reminder>\n${notices.join('\n')}\n</system-reminder>`) }]
    }

    const build = async (request, session, sync) => {
      await sync.refreshLog()
      // After a rollback of an edit nobody accepted, the file still holds that edit: exporting the
      // restored history is the repair, so it is not adopted back.
      const adopted = !sync.rolledBack ? await sync.adopt() : undefined
      // A newer draft that landed while images were checked must not be overwritten by this export.
      if (!adopted?.superseded) sync.export()
      const messages = expand(session.deriveMessages())
      checkPairs(messages.slice(1))
      const outbound = render(messages, sync, session, request)
      return { messages: Object.freeze(outbound), session, sync }
    }

    // `nodes` are sequence numbers. A retried attempt must resend exactly the messages the first
    // attempt sent, so the messages of one build are reused while the surface has not moved —
    // never the request envelope, whose route and signal belong to the attempt being made now.
    const surfaceKey = session =>
      `${session.surface.contentGeneration}:${session.surface.nodes.length}:`
      + `${session.surface.nodes[0]}:${session.surface.nodes.at(-1)}`

    async function* dispatch(entry, outbound) {
      for await (const chunk of ctx.llm.stream(outbound)) {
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
        return dispatch(entry, outbound)
      }
      const prepare = async () => {
        const built = await build(request, session, sync)
        if (!built) return undefined
        // Stored under the surface the build left behind: an edit adoption changed it, and the
        // retried attempt sees that same surface.
        const entry = { key: surfaceKey(session), ...built }
        sync.built = entry
        prepared.set(request, entry)
        return entry
      }
      if (cached) return send(cached)
      // Adoption may have to read the log tail (first request of a process) and decode local
      // images; the returned stream still starts with the same native history.
      return (async function* () {
        const entry = await sync.serialize(async () => {
          const known = prepared.get(request) ?? (sync.built?.key === surfaceKey(session) ? sync.built : undefined)
          if (known) return known
          if (!sync.reconciled) await sync.reconcile()
          return prepare()
        })
        if (!entry) {
          yield* next()
          return
        }
        yield* send(entry)
      })()
    })

    // The loop's own failure seam: only a provider refusing the request is an edit problem, and
    // undoing that edit is the fix. Transport, rate-limit and cancellation
    // failures keep the candidate and let the ordinary retry machinery decide.
    // FreeHand's direct overflow retry does not append llm/retry-started: native tokenUsage keeps
    // counting normal (llm-retry) failed attempts separately, while an overflow retry replaces its
    // failed turn/step buckets with the successful message. Display the native result as-is; do not
    // add the replaced overflow attempt again.
    const attempts = new WeakMap()
    ctx.on('agent/request-error', async ({ agent, failure, signal }, next) => {
      if (signal?.aborted) return next()
      const session = agent?.session
      if (!session || !belongs(session.id)) return next()
      const sync = syncs.get(session)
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

module.exports = { snapshot, applyEdit, planEdit, expand, checkPairs, estimate, classify, createSync, plugin, marker, view }
