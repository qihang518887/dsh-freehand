'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const win = process.platform === 'win32'
const localBash = p => /^[a-z]:[\\/]/i.test(p) && path.basename(p).toLowerCase() === 'bash.exe'
const file = p => {
  try { const s = fs.statSync(p); return s.isFile() && s.size > 0 } catch { return false }
}

// Inspect layout only. Never run a candidate (even --version) during discovery.
// Git's bin launcher and usr/bin runtime refer to one installation.
function candidate(input) {
  if (!input || !path.isAbsolute(input)) return
  if (win && !localBash(input)) return
  try {
    const p = fs.realpathSync.native(input)
    if (!file(p)) return
    if (!win) {
      fs.accessSync(p, fs.constants.X_OK)
      return { path: p, key: p }
    }
    if (!localBash(p)) return
    const dir = path.dirname(p)
    if (path.basename(dir).toLowerCase() !== 'bin') return
    const root = path.dirname(dir)
    const launcher = path.basename(root).toLowerCase() !== 'usr'
    const runtime = launcher ? path.join(root, 'usr', 'bin') : dir
    if (!file(path.join(runtime, 'msys-2.0.dll'))) return
    if (launcher && (!file(path.join(root, 'cmd', 'git.exe')) || !file(path.join(runtime, 'bash.exe')))) return
    return { path: p, key: runtime.toLowerCase(), launcher }
  } catch { return undefined }
}

function fromPath() {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const root = dir.replace(/^"(.*)"$/, '$1')
    if (!path.isAbsolute(root)) continue
    const found = candidate(path.join(root, win ? 'bash.exe' : 'bash'))
    if (found) return found
  }
}

// Only system-installed Git is eligible for unattended selection from the entire disk.
// A matching name and an MSYS DLL in a downloaded project do not establish trust.
function standardInstall(item) {
  if (!win) return false
  return [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    .some(dir => dir && item.key === path.join(dir, 'Git', 'usr', 'bin').toLowerCase())
}

async function scanWindows() {
  const pwsh = path.join(process.env.ProgramW6432 || process.env.ProgramFiles, 'PowerShell/7/pwsh.exe')
  const powershell = file(pwsh) ? pwsh : path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const env = { ...process.env }
  delete env.PSModulePath
  const { stdout } = await promisify(execFile)(powershell,
    ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, 'scan-ntfs.ps1')],
    { env, windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 })
  return JSON.parse(stdout.replace(/^\uFEFF/, ''))
}

function selector(table, { find = fromPath, inspect = candidate, auto = standardInstall, scan = scanWindows, windows = win } = {}) {
  let pending
  const record = () => table.get('scan') ?? { status: 'never', paths: [], error: '' }
  const manual = () => table.get('manual')?.path ?? ''
  function select(forExecution = false) {
    const saved = record()
    const override = manual()
    const selected = override ? inspect(override) : find()
    const source = override ? 'manual' : 'path'
    if (forExecution && selected) return { path: selected.path, source }
    const options = saved.paths.map(inspect).filter(Boolean)
    const current = selected ?? (override ? undefined : options.find(auto))
    const scanStatus = saved.status === 'running' && !pending ? 'interrupted' : saved.status
    const error = override && !selected ? '指定的 Bash 不可用，请修改路径或恢复自动检测。'
      : !current && options.length ? '请从候选中选择可信的 Bash。'
        : !current && !['never', 'running'].includes(scanStatus) ? '未找到可自动使用的 Bash，请指定路径或重新扫描。' : ''
    return { windows, manual: override, path: current?.path ?? '', source: !current ? 'none' : selected ? source : 'ntfs',
      candidates: options.map(v => v.path), scanStatus, error: [error, saved.error].filter(Boolean).join(' ') }
  }
  const status = () => select()
  async function enumerate() {
    // Commit BEFORE opening any volume. A crash or permission error must not start a retry loop.
    await table.put('scan', { status: 'running', paths: [], error: '' })
    let result
    try {
      const { paths, errors } = await scan()
      const byRoot = new Map()
      for (const p of paths) {
        const item = inspect(p)
        // Git's launcher makes Unix utilities available when PATH lacks Git entirely.
        if (item && (item.launcher || !byRoot.has(item.key))) byRoot.set(item.key, item.path)
      }
      result = { paths: [...byRoot.values()], status: errors.length ? (byRoot.size ? 'partial' : 'failed') :
        byRoot.size ? 'found' : 'not_found', error: errors.join('; ') }
    } catch (err) {
      result = { paths: [], status: 'failed', error: `NTFS 扫描失败 (${err.code ?? 'error'})，请手动指定 Bash。` }
    }
    await table.put('scan', result)
  }
  async function rescan() {
    if (windows) {
      pending ??= enumerate().finally(() => { pending = undefined })
      await pending
    }
    return status()
  }
  async function resolve() {
    const selected = select(true)
    if (windows && !selected.path && !selected.manual && (pending || selected.scanStatus === 'never')) return rescan()
    return selected
  }
  async function save(value) {
    if (!windows) throw Error('Bash 路径设置仅用于 Windows。')
    const input = value.trim()
    const item = input && inspect(input)
    if (input && !item) throw Error('请选择有效的本机 Git Bash / MSYS2 bash.exe 绝对路径，不支持 WSL 或 WindowsApps 别名。')
    await table.put('manual', { path: item?.path ?? '' })
    return status()
  }
  return { status, resolve, save, rescan, drain: () => pending }
}
module.exports = { selector, candidate, fromPath, standardInstall }
