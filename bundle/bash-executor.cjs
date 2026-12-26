'use strict'
const { SandboxBashExecutor } = require('./dsh-require.cjs')('@deepseek-ai/dsh-bash-sandbox')

// Only change argv[0] for the isolated FreeHand executor. Never reparse a user's command,
// rewrite PATH or replace a confinement runner. Other platforms retain the native executor.
class FreeHandBash extends SandboxBashExecutor {
  async executeArgv(spec, argv, onStarted) {
    if (spec.sandboxPolicy?.mode !== 'danger-full-access' || !Array.isArray(argv))
      throw Error('FreeHand Git Bash 仅支持 Windows 完全访问模式，不会自动提权。')
    return super.executeArgv(spec, async signal => {
      const service = this.ctx.get('freehandBash')
      if (!service) throw Error('FreeHand Bash settings service is unavailable')
      const state = await service.resolve()
      signal.throwIfAborted()
      if (!state.path) throw Error(state.error || '请在 FreeHand 插件页指定 Bash 路径。')
      return [state.path, ...argv.slice(1)]
    }, onStarted)
  }
}
module.exports = process.platform === 'win32' ? FreeHandBash : SandboxBashExecutor
