/**
 * 发布脚本：创建 GitHub Release 并上传安装包。
 *
 * 用法（token 从 git 凭据里取，不要写进仓库）：
 *   TOKEN=$(printf "protocol=https\nhost=github.com\n\n" | git credential fill | sed -n 's/^password=//p')
 *   GITHUB_TOKEN="$TOKEN" node scripts/publish.mjs
 *
 * 需要 Node 18+（用内置 fetch；本机 curl 访问 GitHub API 受 TLS 证书限制）。
 * Release 正文取自 CHANGELOG.md 中当前版本对应的段落。
 */
import { readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.version
const tag = `v${version}`

const OWNER = 'SunriseOrient'
const REPO = 'lutcurator'
const token = process.env.GITHUB_TOKEN
if (!token) {
  console.error('缺少 GITHUB_TOKEN')
  process.exit(1)
}

const headers = {
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'lutelier-release'
}

/** 从 CHANGELOG 里取当前版本的段落作为 Release 正文 */
function releaseNotes() {
  const text = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => l.startsWith(`## ${tag}`))
  if (start < 0) return `LUTelier ${tag}`
  const body = []
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## v/.test(lines[i])) break
    body.push(lines[i])
  }
  return body.join('\n').trim()
}

async function api(path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, { ...init, headers })
  if (!res.ok && res.status !== 404) {
    const text = await res.text()
    throw new Error(`${init.method ?? 'GET'} ${path} → ${res.status} ${text.slice(0, 300)}`)
  }
  return res
}

function assetName() {
  return `LUTelier-${version}-x64.exe`
}

async function main() {
  const assetPath = join(root, 'release', assetName())
  const size = statSync(assetPath).size
  console.log(`版本 ${version}，安装包 ${(size / 1024 / 1024).toFixed(1)}MB`)

  // 已存在同名 release 就只补传资源
  let release = null
  const existing = await api(`/repos/${OWNER}/${REPO}/releases/tags/${tag}`)
  if (existing.status === 200) {
    release = await existing.json()
    console.log(`Release ${tag} 已存在（id=${release.id}）`)
  } else {
    const created = await api(`/repos/${OWNER}/${REPO}/releases`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tag_name: tag,
        name: `LUTelier ${tag}`,
        body: releaseNotes(),
        draft: false,
        prerelease: false
      })
    })
    if (!created.ok) throw new Error(`创建 Release 失败：${created.status}`)
    release = await created.json()
    console.log(`Release 已创建：${release.html_url}`)
  }

  const assets = await (await api(`/repos/${OWNER}/${REPO}/releases/${release.id}/assets`)).json()
  if (assets.some((a) => a.name === assetName())) {
    console.log(`资源 ${assetName()} 已存在，跳过上传`)
  } else {
    const buf = readFileSync(assetPath)
    const upload = await fetch(
      `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(assetName())}`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': String(buf.length) },
        body: buf
      }
    )
    if (!upload.ok) throw new Error(`上传失败：${upload.status} ${(await upload.text()).slice(0, 300)}`)
    const asset = await upload.json()
    console.log(`已上传：${asset.name}（${(asset.size / 1024 / 1024).toFixed(1)}MB）`)
  }

  console.log(`完成：${release.html_url}`)
}

main().catch((e) => {
  console.error('发布失败：', e.message)
  process.exit(1)
})
