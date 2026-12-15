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
// `DSH_INSTALL_DIR` — published to model shell calls — is the third fallback, and `__dirname`
// covers an unpacked copy. Nothing here reads a development checkout.
module.exports = function dshRequire(name) {
  let missing
  for (const base of [undefined, process.env.DSH_INSTALL_DIR, __dirname]) {
    try {
      return base === undefined ? require(name) : require(require.resolve(name, { paths: [base] }))
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
      missing = error
    }
  }
  throw missing
}
