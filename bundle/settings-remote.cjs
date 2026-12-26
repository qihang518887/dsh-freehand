'use strict'

const { Service } = require('./dsh-require.cjs')('@deepseek-ai/cordis')
const namespace = 'freehandBashSettings'
const pkg = '@local/dsh-freehand-preset'

function parse(path) {
  if (typeof path !== 'string') throw new TypeError('Expected a Bash path string')
  return path
}

module.exports = function register(ctx, api) {
  // Gateway rebinds this.ctx on each invocation. Never trust a role supplied in args.
  class BashSettings extends Service {
    typertRemote = { service: this, serviceKey: namespace, namespace }

    owner() {
      if (this.ctx.invocation?.peer?.principal?.kind !== 'owner') throw new Error('Owner access required')
      return api
    }

    status() { return this.owner().status() }
    save(path) { return this.owner().save(parse(path)) }
    rescan() { return this.owner().rescan() }
  }

  new BashSettings(ctx, namespace)
  ctx.typert.register({
    package: pkg, face: 'host', schemas: [], model: { services: [], events: [], objects: [] },
    invocations: ['status', 'save', 'rescan'].map(method => ({
      id: `${pkg}#${namespace}/${method}`, namespace, service: namespace, method,
      invocation: { kind: 'direct' },
      parameters: method === 'save' ? [{
        name: 'path', wire: 'path', source: 'json',
        codec: { mode: 'strict', typeSymbol: 'string', create: () => ({ parse }) },
      }] : [],
      result: { mode: 'src-json' },
    })),
  })
}
