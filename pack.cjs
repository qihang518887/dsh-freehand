'use strict'
// Build the distributable archive from bundle/, offline and without a package manager.
//
// `pnpm pack`/`npm pack` would need a registry-free install step and a working npm on PATH; the
// archive is a plain npm-compatible tarball, so it is written directly: every file under
// `package/`, in a stable order, with fixed metadata so two builds of the same tree are
// byte-identical and the SHA256 identifies the content rather than the clock.
//
// Usage: node pack.cjs [--out <directory>]
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const here = __dirname
const bundle = path.join(here, 'bundle')
const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'package.json'), 'utf8'))
const outIndex = process.argv.indexOf('--out')
const outDir = outIndex === -1 ? path.join(here, 'dist') : path.resolve(process.argv[outIndex + 1])
const archiveName = `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`

/** Every shipped file, in the order the manifest's `files` lists them. */
function collect() {
  const files = []
  const add = (relative) => {
    const full = path.join(bundle, relative)
    if (!fs.existsSync(full)) throw Error(`package.json files names a missing path: ${relative}`)
    const stat = fs.statSync(full)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) add(path.posix.join(relative, name))
      return
    }
    files.push(relative)
  }
  for (const entry of manifest.files) {
    // npm treats a `files` entry as a glob; the patterns here are literal or a single `*.json`.
    if (entry.includes('*')) {
      const dir = path.dirname(entry)
      const suffix = entry.slice(entry.indexOf('*') + 1)
      for (const name of fs.readdirSync(path.join(bundle, dir)).sort()) {
        if (name.endsWith(suffix)) add(path.posix.join(dir, name))
      }
      continue
    }
    add(entry)
  }
  // `package.json` is always in an npm archive and is not listed in `files`.
  files.unshift('package.json')
  const unique = [...new Set(files)]
  for (const required of ['package.json', 'cordis.patch.yml']) {
    if (!unique.includes(required)) throw Error(`the archive would omit ${required}`)
  }
  return unique
}

/** One POSIX ustar header; the same fields npm writes, with a fixed mtime and mode. */
function header(name, size) {
  const block = Buffer.alloc(512)
  const put = (value, offset, length) => block.write(value, offset, length, 'utf8')
  const octal = (value, length) => value.toString(8).padStart(length - 1, '0') + '\0'
  const ascii = Buffer.byteLength(name, 'utf8')
  if (ascii > 100) throw Error(`path too long for the archive format: ${name}`)
  put(name, 0, 100)
  put(octal(0o644, 8), 100, 8)
  put(octal(0, 8), 108, 8)
  put(octal(0, 8), 116, 8)
  put(octal(size, 12), 124, 12)
  put(octal(0, 12), 136, 12)
  block.fill(' ', 148, 156)
  put('0', 156, 1)
  put('ustar\0', 257, 6)
  put('00', 263, 2)
  put('root', 265, 32)
  put('root', 297, 32)
  let sum = 0
  for (const byte of block) sum += byte
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return block
}

function tar(entries) {
  const parts = []
  for (const entry of entries) {
    const data = entry.data
    parts.push(header(`package/${entry.name}`, data.length))
    parts.push(data)
    const pad = (512 - (data.length % 512)) % 512
    if (pad) parts.push(Buffer.alloc(pad))
  }
  // Two zero blocks end an archive.
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

const files = collect()
const entries = files.map(name => ({ name, data: fs.readFileSync(path.join(bundle, name)) }))
fs.mkdirSync(outDir, { recursive: true })
const target = path.join(outDir, archiveName)
// `zlib` with a fixed level and no filename in the gzip header keeps the bytes reproducible.
fs.writeFileSync(target, zlib.gzipSync(tar(entries), { level: 9 }))
console.log(target)
console.log(`files: ${files.length}`)
for (const file of files) console.log(`  package/${file}`)
