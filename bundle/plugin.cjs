'use strict'
// Host side of the FreeHand preset: one editable transcript per Session and the two prompt
// variables the original prompt names. Delete the bundle and nothing else changes.
const os = require('node:os')
const path = require('node:path')

// The two runtime modules sit beside this file in the installed package.
const dshRequire = require('./dsh-require.cjs')
const { plugin } = require('./context.cjs')
const { create } = require('./transcript.cjs')

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

module.exports = {
  name: 'freehand-context',
  inject: ['llm', 'sessions', 'systemPrompt', 'agentPresets'],
  apply(ctx, config = {}) {
    const { isAgentLoopRequest } = dshRequire('@deepseek-ai/dsh-llm')
    const store = create(config.root ?? path.join(home, 'freehand', 'transcripts'))
    const preset = config.preset ?? 'freehand'
    // Bound to this preset's own Sessions by the preset they currently run, not the creation
    // header: a blank session created as another preset can be switched here with the native
    // `select`, and one switched away must stop being ours. Disposing the bundle disposes the
    // listener.
    ctx.plugin(plugin({
      isAgentLoopRequest,
      store,
      preset,
      status: config.status !== false,
      accept: id => {
        const session = ctx.sessions.get(id)
        return session !== undefined && ctx.agentPresets.presetForSession(session) === preset
      },
      resolve: id => ctx.sessions.get(id),
      // Optional native services: only this session's own attachments and its current workspace
      // directory are used to admit local images. Text edits work when neither is mounted.
      attachments: () => ctx.get('attachments'),
      workspace: session => {
        const directories = ctx.get('workingDirectory')
        if (!directories || typeof directories.get !== 'function') return undefined
        // A remote execution host has its own filesystem; a local header path is not that workspace.
        if (typeof directories.host === 'function' && directories.host(session)) return undefined
        return directories.get(session)
      },
    }))
    // `{{transcript_path}}` in the preset prompt resolves to this Session's own file.
    // Naming a path creates nothing, so prompt assembly never writes to disk.
    ctx.systemPrompt.variable('transcript_path', ({ session }) =>
      session ? path.join(store.path(session.id), 'transcript.json') : undefined)
    // The host uses its native image block once an edited transcript is adopted; the original
    // prompt still names its own provider-neutral image-part shape here.
    ctx.systemPrompt.variable('image_part', () => '{"type":"image","path":"<image path>"}')
  },
}
