'use strict'
// Resolve one DSH package from the Host that is running this bundle.
//
// A bundle installed from a package lives inside the profile tree, where the Host's runtime
// resolution routes a bare `@deepseek-ai/dsh-*` request to the running installation, so the bare
// request is normally the only attempt and needs no path at all.
//
// A bundle installed from a local directory is a link, and the Host treats it as a "linked root"
// it does not route: there a bare request only resolves when this package declares the DSH
// package in `peerDependencies`, because that is the manifest field the linked-root route reads
// (`readPeerNames` in `dsh-app-boot`). The peers are declared in `package.json` for that reason.
// Offline tests mount unpacked rows without the Host router. Only resolve misses fall back;
// a missing transitive dependency during initialization must surface unchanged.
module.exports = function dshRequire(name) {
  let entry
  try { entry = require.resolve(name) } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' || !process.env.DSH_INSTALL_DIR) throw error
    entry = require.resolve(name, { paths: [process.env.DSH_INSTALL_DIR] })
  }
  return require(entry)
}
