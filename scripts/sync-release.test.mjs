import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readPayload, releaseFiles, sync } from './sync-release.mjs'

const sha = text => `sha256:${createHash('sha256').update(text).digest('hex')}`
const REPO = 'owner/releases'

// Every file of v1.2.3 with made-up bytes: installers come from the download site, small files from the payload.
function fixture(tag = 'v1.2.3') {
  const names = releaseFiles(tag)
  const bytes = Object.fromEntries([...names.mac, ...names.windows].map(name => [name, `bytes of ${name}`]))
  const digests = Object.fromEntries(['mac', 'windows'].map(platform => [platform, Object.fromEntries(names[platform].map(name => [name, sha(bytes[name])]))]))
  const files = { ...Object.fromEntries(names.small.map(name => [name, bytes[name]])), notes: '### 修复\n\n- 一条说明\n' }
  return { names, bytes, payload: { release: { tag, daily: true, run: 'https://github.com/owner/source/actions/runs/1' }, digests, files } }
}

// An in-memory GitHub (releases, assets with server-side digests) and download site.
function fakeWorld({ bytes, releases = [], site = bytes }) {
  let nextId = 100
  const calls = []
  const json = (body, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fetch = async (url, { method = 'GET', body } = {}) => {
    const u = new URL(url)
    calls.push(`${method} ${u.host}${u.pathname}`)
    if (u.host === 'desktop.yzsgo.com') {
      const name = decodeURIComponent(u.pathname.replace('/optima-coo/', ''))
      return name in site ? new Response(site[name]) : new Response('missing', { status: 404 })
    }
    const page = Number(u.searchParams.get('page') ?? 1)
    let match
    if (u.host === 'api.github.com' && u.pathname === `/repos/${REPO}/releases` && method === 'GET') return json(page === 1 ? releases : [])
    if (u.host === 'api.github.com' && u.pathname === `/repos/${REPO}/releases` && method === 'POST') {
      const release = { id: nextId++, assets: [], ...JSON.parse(body) }
      releases.push(release)
      return json(release, 201)
    }
    if ((match = /^\/repos\/owner\/releases\/releases\/(\d+)\/assets$/.exec(u.pathname))) {
      const release = releases.find(r => r.id === Number(match[1]))
      if (u.host === 'api.github.com') return json(page === 1 ? release.assets : [])
      const data = Buffer.from(body)
      const asset = { id: nextId++, name: u.searchParams.get('name'), state: 'uploaded', digest: sha(data), size: data.length }
      release.assets.push(asset)
      return json(asset, 201)
    }
    if ((match = /^\/repos\/owner\/releases\/releases\/assets\/(\d+)$/.exec(u.pathname)) && method === 'DELETE') {
      for (const release of releases) release.assets = release.assets.filter(a => a.id !== Number(match[1]))
      return json(null, 204)
    }
    if ((match = /^\/repos\/owner\/releases\/releases\/(\d+)$/.exec(u.pathname)) && method === 'PATCH') {
      const release = releases.find(r => r.id === Number(match[1]))
      Object.assign(release, JSON.parse(body))
      return json(release)
    }
    throw new Error(`Unexpected request ${method} ${url}`)
  }
  return { fetch, calls, releases }
}

const run = (world, payload) => sync({ payload, repo: REPO, token: 'test-token', fetch: world.fetch, log: () => {} })

test('the file names are fixed by the tag: six installer files from the download site, four small files', () => {
  const names = releaseFiles('v0.3.40')
  assert.deepEqual(names.mac, ['Optima-COO-0.3.40-arm64.dmg', 'Optima-COO-0.3.40-arm64.zip', 'Optima-COO-0.3.40-arm64.dmg.blockmap', 'Optima-COO-0.3.40-arm64.zip.blockmap', 'latest-mac.yml', 'SHA256SUMS.txt'])
  assert.deepEqual(names.windows, ['Optima-COO-0.3.40-x64.exe', 'Optima-COO-0.3.40-x64.exe.blockmap', 'latest.yml', 'SHA256SUMS-Windows.txt'])
  assert.deepEqual(names.small, ['latest-mac.yml', 'latest.yml', 'SHA256SUMS.txt', 'SHA256SUMS-Windows.txt'])
  for (const tag of ['0.3.40', 'v0.3', 'v0.3.40-beta', 'v0.3.40/../x', '', undefined]) assert.throws(() => releaseFiles(tag), /vX\.Y\.Z/)
})

test('the payload must name exactly the ten files of its tag, with well-formed digests', () => {
  const { payload } = fixture()
  assert.equal(readPayload(payload).expected.size, 10)
  const bad = [
    { ...payload, extra: 1 },
    { ...payload, release: { ...payload.release, tag: 'v1.2' } },
    { ...payload, release: { ...payload.release, daily: 'true' } },
    { ...payload, digests: { ...payload.digests, linux: {} } },
    { ...payload, digests: { ...payload.digests, mac: { ...payload.digests.mac, '../releases.json': sha('x') } } },
    { ...payload, digests: { ...payload.digests, windows: { ...payload.digests.windows, 'latest.yml': undefined } } },
    { ...payload, digests: { ...payload.digests, windows: { ...payload.digests.windows, 'latest.yml': 'sha256:XYZ' } } },
    { ...payload, files: { ...payload.files, 'index.html': '<html>' } },
    { ...payload, files: { ...payload.files, notes: '' } },
  ]
  for (const value of bad) assert.throws(() => readPayload(JSON.parse(JSON.stringify(value))), /payload/)
})

test('a daily release: creates the draft, uploads all ten files checked against the digests, publishes it as Latest', async () => {
  const { payload, bytes } = fixture()
  const world = fakeWorld({ bytes, releases: [{ id: 1, tag_name: 'v1.2.2', draft: false, prerelease: false, assets: [] }] })
  await run(world, payload)
  const release = world.releases.find(r => r.tag_name === 'v1.2.3')
  assert.equal(release.name, 'Optima COO 1.2.3')
  assert.equal(release.body, payload.files.notes)
  assert.equal(release.draft, false)
  assert.equal(release.make_latest, 'true')
  assert.deepEqual(release.assets.map(a => a.name).sort(), Object.keys(bytes).sort())
  for (const asset of release.assets) assert.equal(asset.digest, sha(bytes[asset.name]))
  // Only the installer files are downloaded; the small files come from the payload.
  assert.equal(world.calls.filter(call => call.startsWith('GET desktop.yzsgo.com')).length, 6)
})

test('an older daily synced late does not take Latest from a newer published release', async () => {
  const { payload, bytes } = fixture('v1.2.3')
  const world = fakeWorld({ bytes, releases: [{ id: 1, tag_name: 'v1.10.0', draft: false, prerelease: false, assets: [] }] })
  await run(world, payload)
  const release = world.releases.find(r => r.tag_name === 'v1.2.3')
  assert.equal(release.draft, false)
  assert.equal(release.make_latest, 'false')
})

test('a hand-pushed tag stops at the checked draft', async () => {
  const { payload, bytes } = fixture()
  payload.release.daily = false
  const world = fakeWorld({ bytes })
  const lines = await run(world, payload)
  const release = world.releases.find(r => r.tag_name === 'v1.2.3')
  assert.equal(release.draft, true)
  assert.equal(world.calls.filter(call => call.startsWith('PATCH')).length, 0)
  assert.match(lines.join('\n'), /gh release edit v1\.2\.3 --repo owner\/releases --draft=false --latest/)
})

test('a rerun skips files already on the draft and replaces only a mismatching or unfinished one', async () => {
  const { payload, bytes } = fixture()
  const names = Object.keys(bytes)
  const assets = names.map((name, i) => ({ id: 10 + i, name, state: 'uploaded', digest: sha(bytes[name]) }))
  assets[0] = { ...assets[0], digest: sha('other bytes') }
  assets[1] = { ...assets[1], state: 'starter', digest: null }
  const world = fakeWorld({ bytes, releases: [{ id: 5, tag_name: 'v1.2.3', draft: true, prerelease: false, assets }] })
  await run(world, payload)
  assert.deepEqual(world.calls.filter(call => call.startsWith('DELETE')), ['DELETE api.github.com/repos/owner/releases/releases/assets/10', 'DELETE api.github.com/repos/owner/releases/releases/assets/11'])
  assert.equal(world.calls.filter(call => call.startsWith('POST uploads.github.com')).length, 2)
  // Both replaced files are installer files, the only ones downloaded.
  assert.equal(world.calls.filter(call => call.startsWith('GET desktop.yzsgo.com')).length, 2)
})

test('a published release is never written', async () => {
  const { payload, bytes } = fixture()
  const world = fakeWorld({ bytes, releases: [{ id: 5, tag_name: 'v1.2.3', draft: false, prerelease: false, assets: [] }] })
  await assert.rejects(run(world, payload), /already published/)
  assert.deepEqual(world.calls.filter(call => !call.startsWith('GET')), [])
})

test('a downloaded file that does not match its digest is not uploaded', async () => {
  const { payload, bytes, names } = fixture()
  const exe = names.windows[0]
  const world = fakeWorld({ bytes, site: { ...bytes, [exe]: 'tampered' } })
  await assert.rejects(run(world, payload), new RegExp(`${exe.replace(/\./g, '\\.')} on the download site does not match`))
  const release = world.releases.find(r => r.tag_name === 'v1.2.3')
  assert.ok(!release.assets.some(a => a.name === exe))
  assert.equal(release.draft, true)
})

test('a small file whose payload copy does not match its digest stops the sync before any upload', async () => {
  const { payload, bytes } = fixture()
  payload.files['latest.yml'] = 'something else'
  const world = fakeWorld({ bytes })
  await assert.rejects(run(world, payload), /latest\.yml does not match/)
  assert.equal(world.calls.filter(call => call.startsWith('POST uploads.github.com')).length, 0)
})

test('a file missing from the download site fails the sync', async () => {
  const { payload, bytes, names } = fixture()
  const site = { ...bytes }
  delete site[names.mac[0]]
  await assert.rejects(run(fakeWorld({ bytes, site }), payload), /HTTP 404/)
})
