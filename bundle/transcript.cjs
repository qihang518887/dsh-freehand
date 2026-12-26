'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

// One directory per Session: transcript.json is the file the model edits with bash,
// .state/ is host-private (last accepted history, counters, rejected files).
const FILE = 'transcript.json'
const STATE = '.state'
const OWNER = 'owner.json'

const sha = text => createHash('sha256').update(text, 'utf8').digest('hex')

// One message per line, in a still-valid JSON document: a model editing this with bash can
// count lines, delete one, or replace one with sed without rewriting the whole file.
function serialize(payload) {
  const items = (payload.items ?? []).map(m => '  ' + JSON.stringify(m)).join(',\n')
  return `{\n "revision": ${JSON.stringify(payload.revision)},\n "items": [\n${items}${
    payload.items?.length ? '\n' : ''} ]\n}\n`
}

// A session id may contain separators, dots or nothing printable; hex keeps one session in
// exactly one directory and makes traversal impossible.
const dirName = id => Buffer.from(String(id), 'utf8').toString('hex') || 'empty'

// Write beside the destination and rename over it, so a reader never sees a partial file
// and a crash leaves either the old or the new content.
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

function readJson(file, missing) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') return missing
    throw error
  }
}

function create(root) {
  if (typeof root !== 'string' || !root) throw Error('transcript root is required')
  const ensured = new Map()

  const dir = id => {
    const key = String(id)
    const known = ensured.get(key)
    if (known) return known
    const target = path.join(root, dirName(key))
    fs.mkdirSync(path.join(target, STATE), { recursive: true })
    const owner = readJson(path.join(target, OWNER))
    if (owner !== undefined && owner?.sessionId !== key) {
      throw Error(`transcript directory ${target} belongs to another session`)
    }
    if (!owner) writeAtomic(path.join(target, OWNER), JSON.stringify({ sessionId: key }))
    ensured.set(key, target)
    return target
  }

  const file = id => path.join(dir(id), FILE)
  const stateFile = (id, name) => path.join(dir(id), STATE, name)

  return {
    root,
    dir,
    file,
    /** The directory a session owns, computed without creating anything. */
    path(id) {
      return path.join(root, dirName(String(id)))
    },
    /** Write the editable history. Returns the digest of the exact bytes on disk. */
    write(id, payload) {
      const text = serialize(payload)
      const target = file(id)
      writeAtomic(target, text)
      return { file: target, sha: sha(text), bytes: Buffer.byteLength(text) }
    },
    /** Current file text and digest, or undefined when it is missing. */
    read(id) {
      try {
        const text = fs.readFileSync(file(id), 'utf8')
        return { file: file(id), text, sha: sha(text) }
      } catch (error) {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    },
    // No last-good file: the model can write everything under its own directory, so a rollback
    // target read back from disk would let it inject history. The host keeps that in memory and
    // rebuilds it from the session log.
    /** Keep a rejected edit for diagnosis instead of letting the next export erase it. */
    keepRejected(id, text) {
      const meta = readJson(stateFile(id, 'meta.json'), { rejected: 0 })
      if (!Number.isSafeInteger(meta?.rejected) || meta.rejected < 0) throw Error('invalid rejected edit count')
      let count = meta.rejected
      // A previous run may have saved the draft but not advanced the counter.
      for (;;) {
        if (!Number.isSafeInteger(++count)) throw Error('rejected edit count exhausted')
        try {
          fs.writeFileSync(stateFile(id, `rejected-${count}.json`), text, { flag: 'wx' })
          break
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
        }
      }
      writeAtomic(stateFile(id, 'meta.json'), JSON.stringify({ ...meta, rejected: count }))
      return count
    },
  }
}

module.exports = { create, writeAtomic, dirName, sha, serialize }
