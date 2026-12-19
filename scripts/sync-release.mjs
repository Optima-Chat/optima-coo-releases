// Copies one Optima COO release to its GitHub Release in this repository. The release workflow sends a
// repository_dispatch (event type coo-release) once both platforms' installers are on the download site. This script
// downloads the six installer files from the download site, writes the four small files from the payload, checks all
// ten against the SHA-256 digests the build jobs computed from the files they built, and uploads them to the draft.
// A daily release is then published; a hand-pushed tag stays a checked draft until the owner publishes it.
//
//   node scripts/sync-release.mjs      (in Actions: reads GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_TOKEN)
import { createHash } from 'node:crypto'
import { appendFile, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

export const SITE = 'https://desktop.yzsgo.com/optima-coo/'
const DIGEST = /^sha256:[a-f0-9]{64}$/
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sameKeys = (object, names) => [...Object.keys(object)].sort().join('\n') === [...names].sort().join('\n')

// The ten file names of a release, built from its tag alone: nothing in the payload can point at another path.
export function releaseFiles(tag) {
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error('The payload tag must look like vX.Y.Z')
  const version = tag.slice(1)
  const dmg = `Optima-COO-${version}-arm64.dmg`, zip = `Optima-COO-${version}-arm64.zip`, exe = `Optima-COO-${version}-x64.exe`
  return {
    version,
    mac: [dmg, zip, `${dmg}.blockmap`, `${zip}.blockmap`, 'latest-mac.yml', 'SHA256SUMS.txt'],
    windows: [exe, `${exe}.blockmap`, 'latest.yml', 'SHA256SUMS-Windows.txt'],
    small: ['latest-mac.yml', 'latest.yml', 'SHA256SUMS.txt', 'SHA256SUMS-Windows.txt'],
  }
}

// payload: { release: { tag, daily, run }, digests: { mac: { name: 'sha256:…' }, windows: {…} }, files: { <small file>: text, notes } }
export function readPayload(payload) {
  if (!isObject(payload) || !sameKeys(payload, ['release', 'digests', 'files'])) throw new Error('The payload must have exactly release, digests and files')
  const { release, digests, files } = payload
  if (!isObject(release)) throw new Error('The payload has no release')
  const names = releaseFiles(release.tag)
  if (typeof release.daily !== 'boolean') throw new Error('The payload release.daily must be true or false')
  if (typeof release.run !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(release.run)) throw new Error('The payload release.run must be an Actions run link')
  if (!isObject(digests) || !sameKeys(digests, ['mac', 'windows'])) throw new Error('The payload digests must have exactly mac and windows')
  const expected = new Map()
  for (const platform of ['mac', 'windows']) {
    const list = digests[platform]
    if (!isObject(list) || !sameKeys(list, names[platform])) throw new Error(`The payload digests.${platform} must name exactly ${names[platform].join(', ')}`)
    for (const name of names[platform]) {
      if (typeof list[name] !== 'string' || !DIGEST.test(list[name])) throw new Error(`The payload digest of ${name} is not sha256:<hex>`)
      expected.set(name, list[name])
    }
  }
  if (!isObject(files) || !sameKeys(files, [...names.small, 'notes'])) throw new Error(`The payload files must be exactly ${[...names.small, 'notes'].join(', ')}`)
  for (const [name, text] of Object.entries(files)) if (typeof text !== 'string' || !text) throw new Error(`The payload file ${name} is empty`)
  return { tag: release.tag, version: names.version, daily: release.daily, run: release.run, names, expected, files }
}

const compareVersions = (a, b) => {
  const [x, y] = [a, b].map(tag => tag.slice(1).split('.').map(Number))
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

export async function sync({ payload, repo, token, fetch = globalThis.fetch, log = console.log }) {
  const { tag, version, daily, run, names, expected, files } = readPayload(payload)
  const request = async (method, url, { body, type = 'application/json' } = {}) => {
    const response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(body !== undefined && { 'content-type': type }) },
      body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`${method} ${new URL(url).pathname}: HTTP ${response.status} ${await response.text()}`)
    return response.status === 204 ? null : response.json()
  }
  const api = (method, path, options) => request(method, `https://api.github.com/repos/${repo}/${path}`, options)
  const all = async path => {
    const items = []
    for (let page = 1; ; page++) {
      const batch = await api('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
      items.push(...batch)
      if (batch.length < 100) return items
    }
  }
  const sha256 = data => `sha256:${createHash('sha256').update(data).digest('hex')}`

  // The small files come from the payload: check them all before touching the Release.
  for (const name of names.small) if (sha256(files[name]) !== expected.get(name)) throw new Error(`${name} does not match its digest`)

  const releases = await all('releases')
  let release = releases.find(r => r.tag_name === tag)
  if (release && !release.draft) throw new Error(`${tag} is already published; a published Release is never written`)
  if (!release) {
    release = await api('POST', 'releases', { body: { tag_name: tag, name: `Optima COO ${version}`, body: files.notes, draft: true } })
    log(`Created the draft ${tag}`)
  }
  const assets = () => all(`releases/${release.id}/assets`)
  const stored = await assets()
  for (const [name, digest] of expected) {
    const asset = stored.find(a => a.name === name)
    if (asset?.state === 'uploaded' && asset.digest === digest) {
      log(`Already on the draft: ${name}`)
      continue
    }
    let data
    if (names.small.includes(name)) data = Buffer.from(files[name])
    else {
      const response = await fetch(`${SITE}${encodeURIComponent(name)}`)
      if (!response.ok) throw new Error(`Downloading ${name} from the download site: HTTP ${response.status}`)
      // At most about 500 MB, held in memory on the hosted runner.
      data = Buffer.from(await response.arrayBuffer())
      if (sha256(data) !== digest) throw new Error(`${name} on the download site does not match its digest`)
    }
    // A failed upload can leave a starter asset, and a mismatching file must go: replace only this file.
    if (asset) await api('DELETE', `releases/assets/${asset.id}`)
    log(`Uploading ${name} (${data.length} bytes)`)
    await request('POST', `https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`, { body: data, type: 'application/octet-stream' })
  }

  // GitHub's own SHA-256 of every stored file must equal the build jobs' digests.
  const final = await assets()
  for (const [name, digest] of expected) {
    const asset = final.find(a => a.name === name)
    if (asset?.state !== 'uploaded' || asset.digest !== digest) throw new Error(`${name} on the draft does not match its digest`)
  }
  const lines = [`## ${tag}`, '', `All ${expected.size} files on the draft match the build jobs' SHA-256 digests (source run ${run}).`]
  if (daily) {
    // A late sync of an older version must not take Latest from a newer published one.
    const newer = releases.some(r => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name) && compareVersions(r.tag_name, tag) > 0)
    await api('PATCH', `releases/${release.id}`, { body: { draft: false, make_latest: newer ? 'false' : 'true' } })
    lines.push(`Published ${tag}${newer ? ' (a newer version stays Latest)' : ' as Latest'}.`)
  } else {
    lines.push(`${tag} is a checked draft. After the owner confirms: gh release edit ${tag} --repo ${repo} --draft=false --latest`)
  }
  for (const line of lines) log(line)
  return lines
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_STEP_SUMMARY } = process.env
  try {
    const event = JSON.parse(await readFile(GITHUB_EVENT_PATH, 'utf8'))
    const lines = await sync({ payload: event.client_payload, repo: GITHUB_REPOSITORY, token: GITHUB_TOKEN })
    if (GITHUB_STEP_SUMMARY) await appendFile(GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
