// Read-only Meta sync for the Brutti Hub. Graph API GET requests only:
// nothing here can publish, edit or delete anything on Facebook or Instagram.
// Needs Node 20+. Env: META_PAGE_ACCESS_TOKEN (Page token, or a user token that can read the Page),
// META_PAGE_ID, META_INSTAGRAM_USER_ID (optional), META_GRAPH_VERSION (default v23.0).
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const ROOT = process.cwd()
const VERSION = process.env.META_GRAPH_VERSION || 'v23.0'
const PAGE_ID = process.env.META_PAGE_ID || ''
const IG_ID = process.env.META_INSTAGRAM_USER_ID || ''
const USER_TOKEN = process.env.META_PAGE_ACCESS_TOKEN || ''
const DAY = 86400000
const RECENT_DAYS = 400
const REFRESH_DAYS = Number(process.env.META_REFRESH_DAYS || 45) // re-read metrics of posts this young
const THUMB_DAYS = Number(process.env.META_THUMB_DAYS || 90)
const THUMB_SIZE = 128
const CAPTION_MAX = 220
const MAX_RECENT_PER_PLATFORM = 1500
const SECRETS = [USER_TOKEN]

const redact = (text) => SECRETS.filter(Boolean).reduce((out, s) => out.split(s).join('***'), String(text)).replace(/access_token=[^&\s"]+/g, 'access_token=***')
const log = (...a) => console.log(redact(a.join(' ')))
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

if (!USER_TOKEN || !PAGE_ID) { console.error('META_PAGE_ACCESS_TOKEN and META_PAGE_ID are required.'); process.exit(1) }

let token = USER_TOKEN
async function graph(p, params = {}, useToken = token) {
  const url = new URL(`https://graph.facebook.com/${VERSION}/${p}`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(url, { method: 'GET', headers: { Authorization: `Bearer ${useToken}` } })
      const body = await res.json().catch(() => ({}))
      if (res.ok) return body
      const err = new Error(`Graph ${res.status} code ${body?.error?.code ?? '?'}: ${body?.error?.message ?? 'error'}`)
      err.code = body?.error?.code
      if (res.status < 500 && res.status !== 429 && ![4, 17, 32, 613].includes(err.code)) throw err
      if (attempt === 2) throw err
    } catch (e) {
      if (e.code !== undefined || attempt === 2) throw new Error(redact(e.message))
    }
    await sleep(1500 * 2 ** attempt)
  }
}
async function paged(p, params, stop) {
  const out = []
  let body = await graph(p, params)
  for (let pages = 0; pages < 200; pages += 1) {
    const rows = body.data || []
    out.push(...rows)
    if (!rows.length || stop(rows)) break
    const next = body.paging?.next
    if (!next) break
    const u = new URL(next)
    u.searchParams.delete('access_token')
    body = await graph(u.pathname.replace(/^\/v[\d.]+\//, ''), Object.fromEntries(u.searchParams))
  }
  return out
}
async function pool(items, size, fn) {
  const results = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: size }, async () => { while (i < items.length) { const n = i; i += 1; results[n] = await fn(items[n], n) } }))
  return results
}
const iso = (v) => { const t = new Date(String(v || '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2')); return Number.isFinite(t.getTime()) ? t.toISOString().replace('.000Z', '+00:00').replace('Z', '+00:00') : '' }
const trimCaption = (s) => String(s || '').slice(0, CAPTION_MAX)

async function readJson(file, fallback) { try { return JSON.parse(await fs.readFile(path.join(ROOT, file), 'utf8')) } catch { return fallback } }
async function writeJson(file, data) { await fs.mkdir(path.dirname(path.join(ROOT, file)), { recursive: true }); await fs.writeFile(path.join(ROOT, file), JSON.stringify(data, null, 2) + '\n') }

// --- token health (same check as checkMetaTokenHealth) + Page token if a user token was given ---
let pageName = ''
try {
  const page = await graph(PAGE_ID, { fields: 'id,name' })
  pageName = page.name || ''
  try {
    const t = await graph(PAGE_ID, { fields: 'access_token' })
    if (t.access_token) { token = t.access_token; SECRETS.push(token) }
  } catch { /* already a Page token */ }
} catch (e) {
  console.error('Token check failed:', redact(e.message))
  const status = await readJson('meta/status.json', {})
  if (status && Object.keys(status).length) {
    status.tokenStatus = /expired|invalid|session|oauth|190|210|102/i.test(e.message) ? 'expired_or_invalid' : 'error'
    status.tokenCheckedAt = new Date().toISOString()
    status.note = 'Last sync failed: ' + redact(e.message).slice(0, 160)
    await writeJson('meta/status.json', status)
  }
  process.exit(1)
}
log(`Token OK for Page "${pageName}"`)

const now = Date.now()
const refreshFrom = now - REFRESH_DAYS * DAY
const cutoff = now - RECENT_DAYS * DAY
const syncedAt = new Date().toISOString().replace('Z', '+00:00')
const unavailable = new Set()

// --- Facebook (published_posts + lifetime media-view insights, as in syncMetaInsights) ---
const FB_FIELDS = 'id,message,created_time,permalink_url,full_picture,attachments{media_type,type},reactions.summary(true).limit(0),comments.summary(true).limit(0),shares'
async function syncFacebook() {
  const rows = await paged(`${PAGE_ID}/published_posts`, { fields: FB_FIELDS, limit: '25', since: String(Math.floor(refreshFrom / 1000)) }, () => false)
  return pool(rows, 4, async (post) => {
    let views = null, reach = null
    try {
      const ins = await graph(`${post.id}/insights`, { metric: 'post_media_view,post_total_media_view_unique', period: 'lifetime' })
      for (const d of ins.data || []) { const v = num(d.values?.[0]?.value); if (d.name === 'post_media_view') views = v; if (d.name === 'post_total_media_view_unique') reach = v }
    } catch { unavailable.add('facebook_insights') }
    const reactions = num(post.reactions?.summary?.total_count)
    const comments = num(post.comments?.summary?.total_count)
    const shares = post.shares ? num(post.shares.count) : null
    const parts = [reactions, comments, shares]
    const a = post.attachments?.data?.[0]
    return {
      sourceId: String(post.id), platform: 'facebook', createdTime: iso(post.created_time), message: trimCaption(post.message), permalink: post.permalink_url || '',
      format: a ? (a.media_type || a.type || 'post') : 'post', views, reach, reactions, comments, shares, saves: null,
      engagement: parts.some((v) => v !== null) ? parts.reduce((t, v) => t + (v || 0), 0) : null, syncedAt, _image: post.full_picture || '',
    }
  })
}

// --- Instagram (media + insights views,reach,shares,saved,total_interactions) ---
async function syncInstagram() {
  if (!IG_ID) return []
  const rows = await paged(`${IG_ID}/media`, { fields: 'id,timestamp,caption,permalink,media_type,thumbnail_url,media_url,like_count,comments_count', limit: '25' }, (batch) => batch.some((m) => new Date(iso(m.timestamp)).getTime() < refreshFrom))
  const recent = rows.filter((m) => new Date(iso(m.timestamp)).getTime() >= refreshFrom)
  return pool(recent, 4, async (m) => {
    let met = {}
    try {
      const ins = await graph(`${m.id}/insights`, { metric: 'views,reach,shares,saved,total_interactions' })
      for (const d of ins.data || []) met[d.name] = num(d.values?.[0]?.value ?? d.total_value?.value)
    } catch { unavailable.add('instagram_insights') }
    const reactions = num(m.like_count), comments = num(m.comments_count)
    const parts = [reactions, comments, met.shares ?? null, met.saved ?? null]
    return {
      sourceId: String(m.id), platform: 'instagram', createdTime: iso(m.timestamp), message: trimCaption(m.caption), permalink: m.permalink || '',
      format: String(m.media_type || 'post').toLowerCase(), views: met.views ?? null, reach: met.reach ?? null, reactions, comments, shares: met.shares ?? null, saves: met.saved ?? null,
      engagement: met.total_interactions ?? (parts.some((v) => v !== null) ? parts.reduce((t, v) => t + (v || 0), 0) : null), syncedAt, _image: m.thumbnail_url || m.media_url || '',
    }
  })
}

const fetched = [...(await syncFacebook()), ...(await syncInstagram())].filter((p) => p.sourceId && p.createdTime)
log(`Fetched ${fetched.length} posts from the last ${REFRESH_DAYS} days (FB ${fetched.filter((p) => p.platform === 'facebook').length}, IG ${fetched.filter((p) => p.platform === 'instagram').length})`)
if (!fetched.length) { console.error('No posts returned; leaving files unchanged.'); process.exit(1) }

// --- merge with existing files, keep everything older ---
const existingRecent = (await readJson('meta/posts-recent.json', { posts: [] })).posts || []
const archiveFiles = (await fs.readdir(path.join(ROOT, 'meta'))).filter((f) => /^posts-archive-\d{4}\.json$/.test(f))
const archives = {}
for (const f of archiveFiles) archives[f.match(/\d{4}/)[0]] = (await readJson(`meta/${f}`, { posts: [] })).posts || []
const existingById = new Map([...existingRecent, ...Object.values(archives).flat()].map((p) => [p.sourceId, p]))
const images = new Map()
const merged = new Map(existingRecent.map((p) => [p.sourceId, p]))
let newPosts = 0
for (const p of fetched) {
  const { _image, ...clean } = p
  if (_image) images.set(p.sourceId, _image)
  const old = existingById.get(p.sourceId)
  if (!old) newPosts += 1
  const fresh = { ...clean }
  for (const key of ['views', 'reach', 'reactions', 'comments', 'shares', 'saves', 'engagement']) if (fresh[key] === null && old?.[key] !== null && old?.[key] !== undefined) fresh[key] = old[key]
  if (!fresh.message && old?.message) fresh.message = old.message
  if (old?.thumbnailUrl) fresh.thumbnailUrl = old.thumbnailUrl
  merged.set(p.sourceId, fresh)
}

// --- thumbnails: small square .webp, never fatal ---
let thumbsMade = 0
function toWebp(input, output) {
  const ff = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', input, '-vf', `scale=${THUMB_SIZE}:${THUMB_SIZE}:force_original_aspect_ratio=increase,crop=${THUMB_SIZE}:${THUMB_SIZE}`, '-frames:v', '1', '-quality', '70', output], { timeout: 30000 })
  if (ff.status === 0) return true
  const cw = spawnSync('cwebp', ['-quiet', '-q', '70', '-resize', String(THUMB_SIZE), String(THUMB_SIZE), input, '-o', output], { timeout: 30000 })
  return cw.status === 0
}
await fs.mkdir(path.join(ROOT, 'meta/thumbs'), { recursive: true })
const thumbFrom = now - THUMB_DAYS * DAY
const wanted = [...merged.values()].filter((p) => new Date(p.createdTime).getTime() >= thumbFrom)
await pool(wanted, 4, async (p) => {
  const rel = `meta/thumbs/${p.platform}-${p.sourceId}.webp`
  const abs = path.join(ROOT, rel)
  const exists = await fs.stat(abs).then(() => true, () => false)
  if (exists) { p.thumbnailUrl = rel; return }
  const src = images.get(p.sourceId)
  if (!src) return
  try {
    const res = await fetch(src)
    if (!res.ok) return
    const tmp = abs + '.src'
    await fs.writeFile(tmp, Buffer.from(await res.arrayBuffer()))
    const ok = toWebp(tmp, abs)
    await fs.rm(tmp, { force: true })
    if (ok) { p.thumbnailUrl = rel; thumbsMade += 1 } else await fs.rm(abs, { force: true })
  } catch { /* thumbnail is optional */ }
})
// drop thumbnails older than the window so the repo stays small
for (const f of await fs.readdir(path.join(ROOT, 'meta/thumbs'))) {
  const keep = wanted.some((p) => `${p.platform}-${p.sourceId}.webp` === f)
  if (!keep) await fs.rm(path.join(ROOT, 'meta/thumbs', f), { force: true })
}
for (const p of merged.values()) if (p.thumbnailUrl && !wanted.includes(p)) delete p.thumbnailUrl

// --- split recent / archive, same shape as the original export ---
const created = (p) => new Date(p.createdTime).getTime() || 0
const byPlatform = {}
for (const p of merged.values()) (byPlatform[p.platform] ||= []).push(p)
let recent = []
for (const group of Object.values(byPlatform)) {
  group.sort((a, b) => created(b) - created(a))
  for (const p of group) {
    if (created(p) >= cutoff && recent.filter((r) => r.platform === p.platform).length < MAX_RECENT_PER_PLATFORM) recent.push(p)
    else { const y = String(new Date(created(p)).getUTCFullYear()); const list = (archives[y] ||= []); if (!list.some((x) => x.sourceId === p.sourceId)) list.push(p) }
  }
}
recent.sort((a, b) => created(b) - created(a))
const count = (list) => list.reduce((o, p) => ({ ...o, [p.platform]: (o[p.platform] || 0) + 1 }), {})
const exportedAt = new Date().toISOString()
await writeJson('meta/posts-recent.json', { exportedAt, sourceUpdatedAt: exportedAt, windowDays: RECENT_DAYS, cutoff: new Date(cutoff).toISOString(), maxPerPlatform: MAX_RECENT_PER_PLATFORM, captionMaxChars: CAPTION_MAX, count: recent.length, byPlatform: count(recent), posts: recent })
const archiveCounts = {}
for (const [y, list] of Object.entries(archives)) {
  const ids = new Set(recent.map((p) => p.sourceId))
  const rows = list.filter((p) => !ids.has(p.sourceId)).sort((a, b) => created(a) - created(b))
  if (!rows.length) continue
  archiveCounts[y] = rows.length
  const before = (await readJson(`meta/posts-archive-${y}.json`, { posts: [] })).posts || []
  if (before.length === rows.length && before.every((x, i) => x.sourceId === rows[i].sourceId)) continue // unchanged: leave file alone
  await writeJson(`meta/posts-archive-${y}.json`, { exportedAt, year: Number(y), count: rows.length, byPlatform: count(rows), captionMaxChars: CAPTION_MAX, posts: rows })
}

// --- style library: top 50 captions by engagement ---
const all = [...recent, ...Object.values(archives).flat()].filter((p) => (p.message || '').trim())
const rank = (p) => { for (const k of ['engagement', 'reach', 'reactions', 'views']) if (p[k] !== null && p[k] !== undefined) return p[k]; return 0 }
const signals = (t) => ({
  lineCount: t.split(/\n+/).filter(Boolean).length, question: t.includes('?'),
  firstPerson: /\b(kami|kita|saya|aku)\b/i.test(t), sabahanCasual: /\b(bah|ba|kan|ndak|mau|kasi|bikin|macam|suda|pun)\b/i.test(t),
  reflective: /\b(belajar|ingat|cerita|perjalanan|syukur|bangga|terharu|silap|salah)\b/i.test(t), practical: /\b(tips?|cara|senang|boleh|guna|pilih|ruang|fungsi)\b/i.test(t),
})
const seen = new Set()
const top = all.filter((p) => !seen.has(p.sourceId) && seen.add(p.sourceId)).sort((a, b) => rank(b) - rank(a)).slice(0, 50)
await writeJson('meta/style-library.json', { exportedAt, count: top.length, items: top.map((p, i) => ({ rank: i + 1, platform: p.platform, format: p.format, caption: p.message, reactions: p.reactions, engagement: p.engagement, createdTime: p.createdTime, permalink: p.permalink, styleSignals: signals(p.message) })) })

// --- status (no token details) ---
const total = recent.length + Object.values(archiveCounts).reduce((a, b) => a + b, 0)
await writeJson('meta/status.json', {
  exportedAt, sourceUpdatedAt: exportedAt, syncedPostCount: total, recentPostCount: recent.length, recentOverflowArchived: 0,
  facebook: { count: [...recent, ...Object.values(archives).flat()].filter((p) => p.platform === 'facebook').length },
  instagram: { count: [...recent, ...Object.values(archives).flat()].filter((p) => p.platform === 'instagram').length },
  archiveCounts, tokenStatus: 'valid', tokenCheckedAt: exportedAt, pageName,
  unavailableMetrics: [...unavailable], newPostsThisRun: newPosts, thumbnailsThisRun: thumbsMade,
  note: 'Read-only sync from the Meta Graph API. Token details are never stored.',
})
log(`Done: ${recent.length} recent posts, ${newPosts} new, ${thumbsMade} thumbnails created`)
