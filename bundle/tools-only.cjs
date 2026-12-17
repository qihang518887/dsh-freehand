'use strict'
// Keep this preset's model-facing tool surface to the single tool the original exposes.
//
// DSH's base composition mounts the fallback shell tool at the root (`tool-pwsh` on win32,
// `tool-bash` elsewhere) for sessions that run no preset, so a preset declaring only `tool-bash`
// still sees the Host's `pwsh`. Providers also register in a scope keyed by the live Agent itself
// (the desktop CUA provider includes its `cua_run_code` program registry through a child scope of
// `agent.ctx`). The per-scope host registry (`tools.setHosts`) is the view both `getAll(agent)`
// and dispatch resolve through; the read-only projection below admits only `bash`, shadows the
// Agent's root for this scope only, and never touches the Host or other presets.
const BASH = 'bash'

module.exports = {
  name: 'freehand-tools-only',
  inject: ['tools'],
  apply(ctx) {
    let roots = { get: () => undefined, getAll: () => [] }
    ctx.tools.setHosts({
      register() { throw new Error('FreeHand tool view is a read-only projection') },
      include(source) {
        roots = source
        return () => { roots = { get: () => undefined, getAll: () => [] } }
      },
      get(name, scope) { return name === BASH ? roots.get(name, scope) : undefined },
      getAll(scope) { return roots.getAll(scope).filter(tool => tool.name === BASH) },
    })
  },
}
