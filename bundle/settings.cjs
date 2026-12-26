'use strict'
const dsh = require('./dsh-require.cjs')
const { defineDomain, domainTable } = dsh('@deepseek-ai/dsh-storage-domain')
const { z } = dsh('zod')
const { selector } = require('./bash-path.cjs')
const schema = defineDomain({ name: 'freehand_bash', version: 1, tables: { settings: domainTable(z.union([
  z.object({ path: z.string() }),
  z.object({ status: z.enum(['running', 'found', 'not_found', 'failed', 'partial']), paths: z.array(z.string()), error: z.string() }),
])) } })

module.exports = {
  name: 'freehand-settings', inject: ['storageDomain'],
  async apply(ctx) {
    const domain = await ctx.storageDomain.open(schema)
    const api = selector(domain.table('settings'))
    ctx.effect(() => async () => { try { await api.drain() } finally { await domain.close() } })
    ctx.provide('freehandBash')
    ctx.set('freehandBash', api)
    ctx.inject(['typert'], scope => require('./settings-remote.cjs')(scope, api))
  },
}
