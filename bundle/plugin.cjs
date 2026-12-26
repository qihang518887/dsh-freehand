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
const ROOT = Symbol.for('cordis.root')
const HUB = Symbol.for('@local/dsh-freehand-preset/transcript-env')

module.exports = {
  name: 'freehand-context',
  inject: ['llm', 'sessions', 'systemPrompt', 'agentPresets', 'shellEnv'],
  apply(ctx, config = {}) {
    const { isAgentLoopRequest } = dshRequire('@deepseek-ai/dsh-llm')
    const store = create(config.root ?? path.join(home, 'freehand', 'transcripts'))
    const preset = config.preset ?? 'freehand'
    if (config.initialContext === true) require('./initial-context.cjs')(ctx, preset, config.trustedProjects)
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
    // The prompt names a fixed shell variable, so a Session's text never embeds its own path.
    // The native managed environment resolves it for each FreeHand shell execution; the store
    // path is computed without creating anything.
    //
    // A host keeps one managed shell environment but may retain an old preset revision for its
    // live sessions while a reload mounts a new one. Revisions therefore share one contributor:
    // the first live revision registers it, each revision adds its own resolver, and releasing
    // the last revision releases the contributor. Roots are the same across a reload; a resolver
    // only answers for Sessions whose effective preset is still FreeHand.
    const root = ctx[ROOT]
    const hub = root[HUB] ?? (root[HUB] = { entries: [], release: undefined })
    const entry = {
      resolve: id => {
        const session = ctx.sessions.get(id)
        if (session === undefined || ctx.agentPresets.presetForSession(session) !== preset) return undefined
        return path.join(store.path(id), 'transcript.json')
      },
    }
    hub.entries.push(entry)
    ctx.effect(() => () => {
      const index = hub.entries.indexOf(entry)
      if (index !== -1) hub.entries.splice(index, 1)
      if (hub.entries.length === 0 && hub.release !== undefined) {
        const release = hub.release
        hub.release = undefined
        release()
      }
    })
    if (hub.release === undefined) {
      hub.release = root.shellEnv.register({
        name: 'freehand-transcript',
        variables: { DSH_FREEHAND_TRANSCRIPT: { description: 'Editable transcript file of the calling FreeHand session.' } },
        resolve: execution => {
          const agent = execution.agent
          if (agent === undefined) return {}
          for (const candidate of hub.entries) {
            const file = candidate.resolve(agent.session.header.id)
            if (file !== undefined) return { DSH_FREEHAND_TRANSCRIPT: file }
          }
          return {}
        },
      })
    }
    ctx.systemPrompt.variable('transcript_path', () => '$DSH_FREEHAND_TRANSCRIPT')
    // The host uses its native image block once an edited transcript is adopted; the original
    // prompt still names its own provider-neutral image-part shape here.
    ctx.systemPrompt.variable('image_part', () => '{"type":"image","path":"<image path>"}')
  },
}
