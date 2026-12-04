const { spawnSync } = require('child_process')
const fs = require('fs')
const path = require('path')

/**
 * better-sqlite3 を Electron の ABI 向けに再ビルドする。
 *
 *   npm run rebuild:native
 *
 * npm install / npm ci 時のビルドは Node の ABI 向けなので、Electron から読み込むと
 * 「NODE_MODULE_VERSION ... was compiled against a different Node.js version」で失敗する。
 * Electron のバージョンと実行中のアーキテクチャを node-gyp に渡してビルドし直す。
 *
 * CL / _CL_ は MSVC の環境変数で、設定されたまま node-gyp を動かすと
 * コンパイラのパスとして解釈されてビルドが壊れるため、この子プロセスからだけ外す。
 */

const root = path.resolve(__dirname, '..')
const moduleDir = path.join(root, 'node_modules', 'better-sqlite3')

function fail(message) {
  console.error(`\n[rebuild:native] ${message}`)
  process.exit(1)
}

if (!fs.existsSync(moduleDir)) {
  fail('node_modules/better-sqlite3 がありません。先に npm install を実行してください。')
}

let electronVersion
try {
  electronVersion = require(path.join(root, 'node_modules', 'electron', 'package.json')).version
} catch {
  fail('node_modules/electron が見つかりません。先に npm install を実行してください。')
}

let nodeGyp
try {
  nodeGyp = require.resolve('node-gyp/bin/node-gyp.js', { paths: [root] })
} catch {
  fail('node-gyp が見つかりません。先に npm install を実行してください。')
}

const arch = process.env.npm_config_arch || process.arch

const env = { ...process.env }
const stripped = []
for (const key of Object.keys(env)) {
  const upper = key.toUpperCase()
  if (upper === 'CL' || upper === '_CL_') {
    stripped.push(key)
    delete env[key]
  }
}

console.log(`better-sqlite3 を Electron ${electronVersion} (${arch}) 向けに再ビルドします`)
if (stripped.length > 0) {
  console.log(`  環境変数 ${stripped.join(', ')} を無視します (node-gyp のビルドを壊すため)`)
}

// 起動中の Electron は better_sqlite3.node を読み込んだままなので、Windows では
// 上書きできず node-gyp が EPERM で落ちる。先に検出して案内する。
const binary = path.join(moduleDir, 'build', 'Release', 'better_sqlite3.node')
if (fs.existsSync(binary)) {
  try {
    fs.closeSync(fs.openSync(binary, 'r+'))
  } catch (e) {
    if (e.code === 'EBUSY' || e.code === 'EPERM') {
      fail(
        `${binary} が使用中です。アプリ (npm run dev) を終了してから再実行してください。`
      )
    }
  }
}

const res = spawnSync(
  process.execPath,
  [
    nodeGyp,
    'rebuild',
    '--release',
    '--runtime=electron',
    `--target=${electronVersion}`,
    '--dist-url=https://electronjs.org/headers',
    `--arch=${arch}`
  ],
  { cwd: moduleDir, env, stdio: 'inherit' }
)

if (res.error) fail(`node-gyp を起動できませんでした: ${res.error.message}`)
if (res.status !== 0) {
  fail(
    `node-gyp が終了コード ${res.status} で失敗しました。アプリが起動中のままなら終了してから再実行し、それでも失敗する場合は Visual Studio Build Tools (C++ ワークロード) と Python が入っているか確認してください。`
  )
}

console.log(`\n完了: ${path.join('node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')}`)
console.log('npm run dev で起動を確認してください。')
