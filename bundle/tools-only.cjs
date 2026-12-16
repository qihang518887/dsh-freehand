'use strict'
// Keep this preset's model-facing tool surface to the single tool the original exposes.
//
// A preset cannot un-inherit a Host registration: DSH's base composition mounts the fallback shell
// tool at the root (`tool-pwsh` on win32, `tool-bash` elsewhere) for sessions that run no preset, so
// a preset declaring only `tool-bash` still sees the Host's `pwsh`. `tools.restrict()` is
// scope-bound and masks inherited names only, which covers those Host rows while leaving every
// other preset untouched.
//
// Some providers register in a scope keyed by the live Agent itself (the desktop CUA provider
// includes its `cua_run_code` program registry through a child scope of `agent.ctx`). Those
// registrations are in the Agent's own layer, so `restrict()` deliberately does not remove them.
// A per-scope host registry (`tools.setHosts`) is the view both `getAll(agent)` and dispatch
// resolve through, so FreeHand installs one read-only projection that admits only `bash`; it
// shadows the Agent's root for this scope only and never touches the Host or other presets.
const BASH = 'bash'

module.exports = {
  name: 'freehand-tools-only',
  inject: ['tools'],
  apply(ctx) {
    // `restrict()` masks inherited registrations only: a provider that registers in a scope keyed
    // by the live Agent (the desktop CUA provider's `cua_run_code`) stays in that Agent's own
    // layer. A per-scope host registry is the view `getAll(agent)` and dispatch resolve through,
    // so project the model-facing view onto the one allowed tool without touching other scopes.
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
    let applied
    let dispose
    const sync = () => {
      // The no-argument view is the Host's own registrations, unaffected by this scope's mask.
      const foreign = ctx.tools.getAll().map(tool => tool.name).filter(name => name !== BASH).sort()
      const next = foreign.join('\0')
      if (next === applied) return
      applied = next
      dispose?.()
      dispose = foreign.length === 0 ? undefined : ctx.tools.restrict({ deny: foreign })
    }
    sync()
    // A Host bundle may register a tool after this preset mounted, so re-apply on every change.
    // `restrict()` itself emits the same event; the `applied` guard stops the re-entry.
    ctx.on('tools/change', sync)
  },
}
