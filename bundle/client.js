window.__ModuleLoader__.load({
  id: '@local/dsh-freehand-preset',
  factory(require) {
    const { createElement: h, useState, useEffect } = require('react')
    const namespace = 'freehandBashSettings'
    const pkg = '@local/dsh-freehand-preset'
    const dictionaries = {
      zh: {
        native: '此系统使用原生 PATH 查找 Bash，无需设置 Windows 路径。',
        hint: '仅接受本机 Git Bash 或 MSYS2 的 bash.exe 绝对路径，不支持 WSL。请只选择可信的候选路径，选中后点击保存。',
        manual: '手动指定', path: '系统 PATH', ntfs: 'NTFS 扫描', none: '未找到 Bash',
        field: '手动路径', save: '保存路径', reset: '恢复自动', rescan: '重新扫描', retry: '重试', saved: '已保存',
        never: '尚未扫描', running: '正在扫描…', found: '已找到候选路径', not_found: '未找到候选路径',
        failed: '扫描失败', interrupted: '扫描中断', partial: '扫描仅部分完成', candidates: '候选路径',
      },
      en: {
        native: 'This system uses the native PATH to locate Bash. Windows paths are not needed.',
        hint: 'Enter the absolute path to bash.exe from Git Bash or MSYS2. WSL is not supported. Choose only trusted candidates, then save.',
        manual: 'Manual', path: 'System PATH', ntfs: 'NTFS scan', none: 'Bash not found',
        field: 'Manual path', save: 'Save path', reset: 'Use automatic detection', rescan: 'Rescan', retry: 'Retry', saved: 'Saved',
        never: 'Not scanned yet', running: 'Scanning…', found: 'Candidates found', not_found: 'No candidates found',
        failed: 'Scan failed', interrupted: 'Scan interrupted', partial: 'Partial scan', candidates: 'Candidates',
      },
    }

    function Panel({ remote, t }) {
      const [state, setState] = useState(null)
      const [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [saved, setSaved] = useState(false)
      async function run(method, ...args) {
        setBusy(method)
        setError('')
        setSaved(false)
        try {
          const result = await remote[method](...args)
          if (!result.ok) throw result.error
          setState(result.value)
          if (method === 'save') {
            setDraft(null)
            setSaved(true)
          }
        } catch (e) {
          setError(e.message || String(e))
        } finally {
          setBusy('')
        }
      }
      useEffect(() => { run('status') }, [])
      useEffect(() => {
        if (state?.scanStatus !== 'running' || busy || error) return
        const timer = setTimeout(() => run('status'), 1500)
        return () => clearTimeout(timer)
      }, [state, busy, error])

      const alert = error && h('div', { role: 'alert' }, error, ' ', h('button', { onClick: () => run('status') }, t('retry')))
      if (!state) return alert || h('progress', { 'aria-label': 'Bash' })
      if (!state.windows) return h('p', null, t('native'))
      const scanning = state.scanStatus === 'running' || busy === 'rescan'
      const value = draft ?? state.manual
      const edit = path => { setDraft(path); setSaved(false) }
      const button = (label, onClick, disabled = false) => h('button', {
        type: 'button', onClick, disabled: !!busy || scanning || disabled,
      }, t(label))
      return h('section', { className: 'freehand-bash' },
        h('style', null, `
          .freehand-bash {display:grid;gap:10px;min-width:0;overflow-wrap:anywhere;font-size:14px}
          .freehand-bash :is(input,button) {font:inherit;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 25%,transparent);border-radius:8px;padding:6px 10px}
          .freehand-bash input {display:block;width:100%;box-sizing:border-box;margin-top:5px}
          .freehand-bash button {cursor:pointer;text-align:start;overflow-wrap:anywhere;min-width:0}
          .freehand-bash button:disabled {opacity:.5;cursor:default}
          .freehand-bash button:enabled:hover {background:color-mix(in srgb,currentColor 8%,transparent)}
        `),
        h('strong', null, 'Bash · ', t(state.source)),
        state.path && h('code', null, state.path),
        h('small', null, t('hint')),
        h('label', null, t('field'), h('input', {
          value, disabled: busy === 'save', spellCheck: false, placeholder: 'C:\\Program Files\\Git\\bin\\bash.exe',
          onChange: event => edit(event.target.value),
        })),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
          button('save', () => run('save', value.trim()), !value.trim()),
          button('reset', () => run('save', '')),
          button('rescan', () => run('rescan'))),
        h('div', { role: 'status' }, saved && `${t('saved')} · `, t(scanning ? 'running' : state.scanStatus)),
        scanning && h('progress', { 'aria-label': t('running') }),
        alert || (state.error && h('div', { role: 'alert' }, state.error)),
        !!state.candidates.length && h('strong', null, t('candidates')),
        state.candidates.map(path => h('button', {
          type: 'button', key: path, onClick: () => edit(path), disabled: busy === 'save',
        }, path)))
    }

    return {
      inject: ['slots', 'locale', 'remote'],
      async apply(ctx) {
        await ctx.remote.$mount({
          package: pkg,
          descriptors: ['status', 'save', 'rescan'].map(method => ({
            id: `${pkg}#${namespace}/${method}`, namespace, service: namespace, method,
            invocation: { kind: 'direct' },
            parameters: method === 'save' ? [{
              name: 'path', wire: 'path', source: 'json',
              codec: { mode: 'strict', typeSymbol: 'string', create: () => ({ parse: String }) },
            }] : [],
            result: { mode: 'src-json' },
          })),
        })
        ctx.locale.register(namespace, dictionaries)
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: pkg, locale: namespace,
        }, ({ t, useRemoteAccess }) => useRemoteAccess('freehandBashSettings/status')
          ? h(Panel, { t, remote: ctx.remote.freehandBashSettings }) : null))
      },
    }
  },
})
