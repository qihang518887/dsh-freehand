'use strict'
// FreeHand runs the original's `bash -lc` instead of DSH's `bash -c`.
//
// The original starts every command as `[bash, '-lc', command]` (FreeHand
// `runtime/agent.py:1529`); DSH's executors hardcode `-c` in two places — the local
// executor's own argv and the sandbox executor's confined argv. Neither takes a flag, so this
// subclass changes only that flag and reuses everything else unchanged:
//
//   * `confine()` — the confined path. The sandbox provider still builds the runner argv,
//     enforcement, denial signatures and runner-failure rules; only the inner shell flag differs.
//   * `executeArgv()` — the `danger-full-access` path, where the executor spawns `bash` directly.
//     It rewrites exactly the `[executable, '-c', command]` shape, so a confined argv (which has
//     the runner prefix) passes through untouched.
//
// The command stays a single argv element handed straight to bash: no second shell, no string
// concatenation, no PATH editing, no emulated login environment. Permission policy, deadlines,
// cancellation, working directory, output caps and the tool contract are all inherited.
const dshRequire = require('./dsh-require.cjs')
const { SandboxBashExecutor } = dshRequire('@deepseek-ai/dsh-bash-sandbox')

module.exports = class LoginBashExecutor extends SandboxBashExecutor {
  /** Confine the same command with a login shell, keeping the provider's own argv construction. */
  confine(command, policy, signal) {
    return this.ctx.sandbox.confine([this.program.executable, '-lc', command], policy, signal)
  }

  /**
   * Rewrite the direct `-c` argv to `-lc`. A prepared (confined) argv already carries `-lc`
   * from {@link confine} and is returned as the provider built it.
   */
  async executeArgv(spec, argvOrPrepare, onStarted) {
    if (Array.isArray(argvOrPrepare) && argvOrPrepare.length === 3 &&
        argvOrPrepare[0] === this.program.executable && argvOrPrepare[1] === '-c') {
      return super.executeArgv(spec, [argvOrPrepare[0], '-lc', argvOrPrepare[2]], onStarted)
    }
    return super.executeArgv(spec, argvOrPrepare, onStarted)
  }
}
