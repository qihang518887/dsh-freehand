'use strict'
// Keep this preset's model-facing tool surface to the single tool the original exposes.
//
// A preset cannot un-inherit a Host registration: DSH's base composition mounts the fallback shell
// tool at the root (`tool-pwsh` on win32, `tool-bash` elsewhere) for sessions that run no preset, so
// a preset declaring only `tool-bash` still sees the Host's `pwsh`. `tools.restrict()` is
// scope-bound and masks inherited names only, which is the split wanted here: denying the names the
// unscoped view offers leaves this preset's own `bash` visible and leaves every other preset
// untouched.
const BASH = 'bash'

module.exports = {
  name: 'freehand-tools-only',
  inject: ['tools'],
  apply(ctx) {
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
