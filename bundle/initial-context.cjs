'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const dsh = require('./dsh-require.cjs')

async function stat(file) {
  try { return await fs.lstat(file) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function instructionName(cwd) {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const info = await stat(path.join(cwd, name))
    if (info) return info.isFile() ? [name] : []
  }
  return []
}

// Native discovery follows links. Skip a project skill root with a linked entry rather
// than let an otherwise trusted checkout redirect discovery to an unrelated directory.
async function safeRoot(dir) {
  try {
    if (await fs.realpath(dir) !== dir) return false
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        // Native discovery only reads directories and .md files. Never follow a
        // linked directory or markdown file into discovery.
        if (entry.name.endsWith('.md') || !(await fs.stat(path.join(dir, entry.name))).isFile()) return false
        continue
      }
      if (!entry.isDirectory()) continue
      const file = path.join(dir, entry.name, 'SKILL.md')
      if ((await stat(file))?.isSymbolicLink()) return false
    }
    return true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

module.exports = function initialContext(ctx, preset, trustedProjects = []) {
  const { loadBaselineInstructions } = dsh('@deepseek-ai/dsh-agent-instructions')
  const { createUserMessage } = dsh('@deepseek-ai/dsh-llm')
  const { resolveDshHome, resolveAgentsHome } = dsh('@deepseek-ai/dsh-home-paths')
  const provider = dsh('@deepseek-ai/dsh-skill-filesystem')
  const homes = [resolveDshHome(), resolveAgentsHome()].map(home => path.join(home, 'skills'))
  // Never infer trust from a Git marker or permission mode, or extend it to descendants.
  const trusted = new Set(trustedProjects.filter(p => path.isAbsolute(p)).map(p => path.resolve(p)))

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const decision = await next()
    if (turn !== 1 || step !== 1 || decision.kind !== 'enter') return decision
    const session = agent.session
    if (ctx.agentPresets.presetForSession(session) !== preset || session.surface.nodes.length ||
        !decision.messages.some(m => m.source.kind === 'user') ||
        decision.messages.some(m => m.source.kind === 'agent-instructions')) return decision
    const dirs = ctx.get('workingDirectory')
    const files = ctx.get('fs')
    const catalog = ctx.get('skills')
    if (!dirs || dirs.host(session) || !files || !catalog) return decision
    const cwd = await fs.realpath(dirs.get(session))
    const project = trusted.has(cwd)
    const baseline = await loadBaselineInstructions({
      cwd, projectRoot: cwd, signal, maxBytes: 65536,
      instructionFileCandidates: project ? await instructionName(cwd) : [],
      localInstructionFileCandidates: [],
    }, files)
    const roots = []
    if (project) {
      for (const folder of ['.dsh', '.agents']) {
        const dir = path.join(cwd, folder, 'skills')
        if (await safeRoot(dir)) roots.push(dir)
      }
    }
    roots.push(...homes)
    // Only exact roots for this Agent. No ancestor lookup, shared provider or lasting watcher.
    const fiber = agent.ctx.plugin(provider, { watch: false, providerName: 'freehand-local',
      includeDefaultRoots: false, customSkillDirs: roots })
    let skills
    try {
      await fiber
      skills = await catalog.list({ scope: agent, signal })
    } finally { await fiber.dispose() }
    const rows = []
    for (const skill of skills) {
      if (skill.provider !== 'freehand-local' || !skill.invocation.modelInvocable ||
          !skill.path || skill.resourceBase?.host) continue
      if (!roots.some(root => skill.path.startsWith(root + path.sep)) ||
          skill.path.startsWith(path.join(homes[0], '.system') + path.sep)) continue
      rows.push(`- ${skill.name}: ${skill.description} (${skill.path.split(path.sep).join('/')})`)
    }
    signal.throwIfAborted()
    const content = [baseline?.text, rows.length ? `Read matching skills with bash:\n${rows.join('\n')}` : ''].filter(Boolean)
    if (!content.length) return decision
    // Persist separately from the direct prompt, so the model can drop the context independently.
    const message = createUserMessage({ source: { kind: 'freehand-initial-context' },
      content: [{ type: 'text', text: content.join('\n\n') }] })
    return { ...decision, messages: [message, ...decision.messages] }
  })
}
