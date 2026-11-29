#!/usr/bin/env node
/**
 * ReSo MCP server (stdio, legacy MCP handshake).
 *
 * Mengontrol aplikasi ReSo yang berjalan lewat CDP renderer — agent tidak perlu
 * menulis skrip CDP ad-hoc lagi. Semua aksi memanggil bridge `window.reso`
 * yang sudah ada di aplikasi.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const APP_DIR = resolve(process.env.RESO_APP_DIR ?? join(process.cwd(), 'Reso Desktop'))
const EXE = process.env.RESO_EXE ?? join(APP_DIR, 'release', 'win-unpacked', 'ReSo.exe')
const ENTRY = join(APP_DIR, 'out', 'main', 'index.js')
const ELECTRON = join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe')
const PORT = Number(process.env.RESO_CDP_PORT ?? 9223)
/** Kosong = pakai userData bawaan ReSo, supaya MCP memakai DB rekap yang sama. */
const USER_DATA = process.env.RESO_USER_DATA ?? ''
const BASE = `http://127.0.0.1:${PORT}`
const PLATFORMS = ['facebook', 'instagram', 'tiktok']

let renderer = null // { ws, ev, send }
let child = null

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function cdpAlive() {
  try {
    const r = await fetch(`${BASE}/json/version`)
    return r.ok
  } catch {
    return false
  }
}

async function targets() {
  return (await (await fetch(`${BASE}/json/list`)).json())
}

const REQUEST_TIMEOUT_MS = 30_000

function attach(target) {
  return new Promise((resolveAttach, rejectAttach) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    const timer = setTimeout(() => rejectAttach(new Error('CDP attach timeout')), REQUEST_TIMEOUT_MS)
    ws.onerror = () => {
      clearTimeout(timer)
      rejectAttach(new Error('CDP WebSocket error'))
    }
    ws.onopen = () => {
      clearTimeout(timer)
      let seq = 0
      const pending = new Map()
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data)
        if (m.id && pending.has(m.id)) {
          const { res, timer: t } = pending.get(m.id)
          clearTimeout(t)
          res(m.result)
          pending.delete(m.id)
        }
      }
      ws.onclose = () => {
        for (const { res, timer: t } of pending.values()) {
          clearTimeout(t)
          res({ __resoClosed: true })
        }
        pending.clear()
      }
      const send = (method, params = {}) =>
        new Promise((res) => {
          const id = ++seq
          const timer = setTimeout(() => {
            pending.delete(id)
            res({ __resoTimedOut: true })
          }, REQUEST_TIMEOUT_MS)
          pending.set(id, { res, timer })
          ws.send(JSON.stringify({ id, method, params }))
        })
      const ev = (expression) =>
        send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }).then(
          (r) => {
            if (r?.__resoClosed || r?.__resoTimedOut) {
              throw new Error('Koneksi renderer ReSo terputus — ulangi perintah')
            }
            return r?.result?.value
          }
        )
      resolveAttach({ ws, ev, send })
    }
  })
}

async function ensureApp() {
  if (await cdpAlive()) return 'already-running'
  const exe = existsSync(EXE) ? EXE : ELECTRON
  const profile = USER_DATA ? [`--user-data-dir=${USER_DATA}`] : []
  const args = existsSync(EXE)
    ? [`--remote-debugging-port=${PORT}`, ...profile]
    : [`"${ENTRY}"`, `--remote-debugging-port=${PORT}`, ...profile]
  child = spawn(exe, args, { cwd: APP_DIR, detached: true, stdio: 'ignore' })
  child.unref()
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    if (await cdpAlive()) return 'launched'
  }
  throw new Error('ReSo gagal berjalan dengan CDP — cek RESO_EXE / RESO_CDP_PORT')
}

async function getRenderer() {
  await ensureApp()
  let stale = !renderer || renderer.ws.readyState !== WebSocket.OPEN
  if (!stale) {
    try {
      const list = await targets()
      const found = list.find((x) => x.url.includes('out/renderer') || x.url.includes('index.html'))
      stale = !found || found.id !== renderer.id
    } catch {
      stale = true
    }
  }
  if (stale) {
    if (renderer) {
      try { renderer.ws.close() } catch {}
      renderer = null
    }
    const list = await targets()
    const target = list.find((x) => x.url.includes('out/renderer') || x.url.includes('index.html'))
    if (!target) throw new Error('Renderer ReSo tidak ditemukan')
    renderer = await attach(target)
    renderer.id = target.id
  }
  return renderer
}

function assertPlatform(p) {
  if (!PLATFORMS.includes(p)) throw new Error(`platform harus salah satu: ${PLATFORMS.join(', ')}`)
  return p
}

/** Klik navigasi React dari DOM — lebih andal daripada CDP Input pada WebContentsView. */
function domClick(r, source, label) {
  return r.ev(`(() => {
    const b=[...document.querySelectorAll(${JSON.stringify(source)})].find(x => (x.textContent||'').includes(${JSON.stringify(label)}));
    if(!b) return false;
    b.click();
    return true;
  })()`)
}

function trustedClick(r, source, label) {
  return r.send('Runtime.evaluate', {
    expression: `(() => {
      const b=[...document.querySelectorAll(${JSON.stringify(source)})].find(x => (x.textContent||'').includes(${JSON.stringify(label)}));
      if(!b) return false;
      b.scrollIntoView({block:'center'});
      const rect=b.getBoundingClientRect();
      window.__resoClickPoint={x:Math.round(rect.left+rect.width/2),y:Math.round(rect.top+rect.height/2)};
      return true;
    })()`,
    returnByValue: true,
  }).then(async (result) => {
    if (!result?.result?.value) return false
    const point = await r.send('Runtime.evaluate', {
      expression: 'window.__resoClickPoint',
      returnByValue: true,
    })
    const { x, y } = point.result.value
    await r.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await r.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 })
    await r.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 })
    return true
  })
}

async function openPanel(r) {
  // Klik DOM dulu: React menangani event .click() dengan benar. CDP Input
  // memakai koordinat window dan sering meleset saat jendela tidak fokus.
  if (!(await domClick(r, 'nav[aria-label="Menu utama"] button', 'Rekap Harian'))) {
    await trustedClick(r, 'nav[aria-label="Menu utama"] button', 'Rekap Harian')
  }
  await sleep(500)
  if (!(await domClick(r, 'nav[aria-label="Sub-menu"] button', 'Ambil Nama'))) {
    await trustedClick(r, 'nav[aria-label="Sub-menu"] button', 'Ambil Nama')
  }
  await sleep(1800)
}

/* ------------------------------------------------------------------ */
/* TikTok lewat cloud (mengatasi pembatasan IP lokal)                   */
/* ------------------------------------------------------------------ */

const APIFY_ACTORS = {
  clockworks: 'clockworks/tiktok-comments-scraper',
  apidojo: 'apidojo/tiktok-comments-scraper',
}

function apifyHeaders(token) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
}

async function apifyJson(path, token, init) {
  const res = await fetch(`https://api.apify.com/v2${path}`, {
    ...init,
    headers: { ...apifyHeaders(token), ...(init?.headers ?? {}) },
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(body?.error?.message || `Apify HTTP-${res.status}`)
  }
  return body
}

/** Gabungkan nama ke rekap harian WIB tanpa menimpa yang sudah ada. */
async function mergeNamesIntoDaily(r, platform, names) {
  const iso = await r.ev(`new Date(Date.now()+7*3600*1000).toISOString().slice(0,10)`)
  const daily = await r.ev(`window.reso.data.getDaily(${JSON.stringify(iso)})`)
  const field = `${platform}RawText`
  const raw = String(daily?.[field] ?? '')
  const seen = new Set(raw.split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean))
  const fresh = names.filter((name) => !seen.has(name.toLowerCase()))
  const newRaw = [raw, ...fresh].filter(Boolean).join('\n')
  const unmatched = Array.isArray(daily?.unmatchedNames) ? [...daily.unmatchedNames] : []
  const seenUnmatched = new Set(unmatched.map((u) => `${u.platform}:${u.name}`.toLowerCase()))
  for (const name of fresh) {
    const key = `${platform}:${name}`.toLowerCase()
    if (!seenUnmatched.has(key)) {
      unmatched.push({ name, platform })
      seenUnmatched.add(key)
    }
  }
  await r.ev(
    `window.reso.data.upsertDaily(${JSON.stringify(iso)},${JSON.stringify({
      [field]: newRaw,
      unmatchedNames: unmatched,
    })})`
  )
  return { iso, fresh }
}

function tiktokCloudNames(items, includeReplies) {
  const out = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue
    if (item.errorCode) continue
    const user = item.user && typeof item.user === 'object' ? item.user : {}
    const name =
      item.uniqueId ??
      user.username ??
      user.uniqueId ??
      user.unique_id ??
      user.nickname ??
      item.nickname
    if (typeof name === 'string' && name.trim()) out.push(name.trim())
    if (includeReplies) {
      const replies = item.replies ?? item.reply_comment ?? []
      if (Array.isArray(replies)) {
        for (const reply of replies) {
          const u = reply?.user ?? {}
          const n = reply?.uniqueId ?? u.username ?? u.uniqueId ?? u.nickname
          if (typeof n === 'string' && n.trim()) out.push(n.trim())
        }
      }
    }
  }
  return [...new Set(out)]
}

const tools = [
  {
    name: 'reso_status',
    description: 'Status aplikasi ReSo: state scraping per platform & URL browser internal.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const r = await getRenderer()
      const states = await r.ev(`(async()=>await window.reso.scrape.getAll())()`)
      const urls = {}
      for (const p of PLATFORMS) urls[p] = await r.ev(`window.reso.browser.getUrl(${JSON.stringify(p)})`)
      return { states, urls }
    },
  },
  {
    name: 'reso_open',
    description: 'Buka panel Ambil Nama dan pilih platform (facebook|instagram|tiktok).',
    inputSchema: {
      type: 'object',
      properties: { platform: { type: 'string', enum: PLATFORMS } },
      required: ['platform'],
    },
    run: async ({ platform }) => {
      assertPlatform(platform)
      const r = await getRenderer()
      await openPanel(r)
      const label = platform === 'facebook' ? 'Facebook' : platform === 'instagram' ? 'Instagram' : 'TikTok'
      let clicked = await domClick(r, '[aria-label="Pilih platform"] button', label)
      if (!clicked) clicked = await trustedClick(r, '[aria-label="Pilih platform"] button', label)
      await sleep(2500)
      return { platform, clicked }
    },
  },
  {
    name: 'reso_navigate',
    description: 'Arahkan browser internal ReSo ke URL postingan/platform tertentu.',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: PLATFORMS },
        url: { type: 'string' },
      },
      required: ['platform', 'url'],
    },
    run: async ({ platform, url }) => {
      assertPlatform(platform)
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:') throw new Error('URL harus https')
      const r = await getRenderer()
      await r.ev(`window.reso.browser.navigate(${JSON.stringify(platform)},${JSON.stringify(url)})`)
      await sleep(6000)
      return { platform, url: await r.ev(`window.reso.browser.getUrl(${JSON.stringify(platform)})`) }
    },
  },
  {
    name: 'reso_scrape',
    description: 'Jalankan scraping pada platform dan tunggu hasil akhir (nama masuk rekap otomatis).',
    inputSchema: {
      type: 'object',
      properties: {
        platform: { type: 'string', enum: PLATFORMS },
        includeReplies: { type: 'boolean', default: false },
        timeoutSec: { type: 'number', default: 180 },
      },
      required: ['platform'],
    },
    run: async ({ platform, includeReplies = false, timeoutSec = 180 }) => {
      assertPlatform(platform)
      const r = await getRenderer()
      const runId = `mcp_${platform}_${Date.now()}`
      await r.ev(
        `window.reso.scrape.applyEvent(${JSON.stringify(platform)},{type:'START',runId:${JSON.stringify(runId)},includeReplies:${includeReplies}})`
      )
      let st
      for (let i = 0; i < Math.min(timeoutSec, 600); i++) {
        await sleep(1000)
        st = await r.ev(`(async()=>{const a=await window.reso.scrape.getAll();return a[${JSON.stringify(platform)}]})()`)
        if (st && st.status !== 'running' && st.status !== 'idle') break
      }
      return {
        platform,
        runId,
        status: st?.status,
        count: st?.names?.length ?? st?.count ?? 0,
        message: st?.message,
        names: (st?.names ?? []).slice(0, 30),
      }
    },
  },
  {
    name: 'reso_stop',
    description: 'Hentikan scraping platform yang sedang berjalan.',
    inputSchema: {
      type: 'object',
      properties: { platform: { type: 'string', enum: PLATFORMS } },
      required: ['platform'],
    },
    run: async ({ platform }) => {
      assertPlatform(platform)
      const r = await getRenderer()
      const current = await r.ev(`(async()=>{const a=await window.reso.scrape.getAll();return a[${JSON.stringify(platform)}]})()`)
      if (!current?.runId) return { platform, stopped: false, reason: 'tidak ada run aktif' }
      await r.ev(
        `window.reso.scrape.applyEvent(${JSON.stringify(platform)},{type:'STOP',runId:${JSON.stringify(current.runId)}})`
      )
      return { platform, stopped: true }
    },
  },
  {
    name: 'reso_rekap',
    description: 'Ambil rekap harian (teks mentah, ID engaged, unmatched) untuk tanggal WIB.',
    inputSchema: {
      type: 'object',
      properties: { date: { type: 'string', description: 'YYYY-MM-DD; kosong = hari ini WIB' } },
    },
    run: async ({ date }) => {
      const r = await getRenderer()
      const iso = date || (await r.ev(`new Date(Date.now()+7*3600*1000).toISOString().slice(0,10)`))
      const daily = await r.ev(`window.reso.data.getDaily(${JSON.stringify(iso)})`)
      return { date: iso, daily }
    },
  },
  {
    name: 'reso_employees',
    description: 'Daftar pegawai master dari database lokal ReSo.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => {
      const r = await getRenderer()
      const all = await r.ev(`window.reso.data.exportAll()`)
      return { employees: all?.employees ?? [] }
    },
  },
  {
    name: 'reso_settings',
    description: 'Baca atau ubah preferensi scraper ReSo.',
    inputSchema: {
      type: 'object',
      properties: { patch: { type: 'object', description: 'Patch pengaturan; kosong = hanya baca' } },
    },
    run: async ({ patch }) => {
      const r = await getRenderer()
      if (patch && Object.keys(patch).length) {
        await r.ev(`window.reso.settings.set(${JSON.stringify(patch)})`)
      }
      return { settings: await r.ev(`window.reso.settings.get()`) }
    },
  },
  {
    name: 'reso_tiktok_free',
    description:
      'Ambil komentar TikTok GRATIS lewat reader proxy r.jina.ai (IP cloud, tanpa token), paginasi sampai has_more=0, lalu masukkan ke rekap harian.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL video TikTok' },
        includeReplies: { type: 'boolean', default: true },
        maxPages: { type: 'number', default: 12 },
        delayMs: { type: 'number', default: 1200 },
      },
      required: ['url'],
    },
    run: async ({ url, includeReplies = true, maxPages = 12, delayMs = 1200 }) => {
      const match = String(url).match(/video\/(\d+)/)
      if (!match) throw new Error('URL harus video TikTok: .../video/<id>')
      const awemeId = match[1]
      const names = []
      const seen = new Set()
      const add = (name) => {
        if (typeof name !== 'string' || !name.trim()) return
        const key = name.trim().toLowerCase()
        if (seen.has(key)) return
        seen.add(key)
        names.push(name.trim())
      }
      let cursor = 0
      let pages = 0
      let total = 0
      let hasMore = true
      while (hasMore && pages < Math.min(maxPages, 50)) {
        const target = `https://www.tiktok.com/api/comment/list/?aweme_id=${awemeId}&cursor=${cursor}&count=20&aid=1988`
        let text = ''
        let ok = false
        for (let attempt = 0; attempt < 3 && !ok; attempt++) {
          try {
            const res = await fetch('https://r.jina.ai/' + target)
            text = await res.text()
            if (!res.ok) throw new Error(`HTTP-${res.status}`)
            ok = true
          } catch {
            await sleep(1500 * (attempt + 1))
          }
        }
        if (!ok) break
        // r.jina.ai membungkus JSON dalam "Title/URL Source/Markdown Content".
        const start = text.indexOf('{')
        const end = text.lastIndexOf('}')
        let json = null
        if (start >= 0 && end > start) {
          try { json = JSON.parse(text.slice(start, end + 1)) } catch { json = null }
        }
        if (!json || !Array.isArray(json.comments)) break
        total = Number(json.total) || total
        for (const c of json.comments) {
          if (c?.user?.unique_id) add(c.user.unique_id)
          else if (typeof c?.user?.nickname === 'string') add(c.user.nickname)
          if (includeReplies && Array.isArray(c?.reply_comment)) {
            for (const reply of c.reply_comment) {
              if (reply?.user?.unique_id) add(reply.user.unique_id)
              else if (typeof reply?.user?.nickname === 'string') add(reply.user.nickname)
            }
          }
        }
        hasMore = Boolean(json.has_more) && json.comments.length > 0
        cursor = Number(json.cursor) || cursor + 20
        pages++
        if (hasMore) await sleep(delayMs)
      }
      if (!names.length) {
        return { awemeId, pages, total, count: 0, message: 'Tidak ada komentar yang berhasil diambil' }
      }
      const r = await getRenderer()
      const { iso, fresh } = await mergeNamesIntoDaily(r, 'tiktok', names)
      return { awemeId, pages, total, count: fresh.length, names: fresh.slice(0, 30), date: iso }
    },
  },
  {
    name: 'reso_tiktok_cloud',
    description:
      'Ambil komentar TikTok lewat Apify (IP cloud, mengatasi pembatasan IP lokal) dan masukkan ke rekap harian. Membutuhkan APIFY_API_TOKEN.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL video TikTok' },
        provider: { type: 'string', enum: ['clockworks', 'apidojo'], default: 'clockworks' },
        maxComments: { type: 'number', default: 200 },
        includeReplies: { type: 'boolean', default: false },
        token: { type: 'string', description: 'Opsional; default dari env APIFY_API_TOKEN' },
      },
      required: ['url'],
    },
    run: async ({ url, provider = 'clockworks', maxComments = 200, includeReplies = false, token }) => {
      const apiToken = token || process.env.APIFY_API_TOKEN
      if (!apiToken) {
        throw new Error('APIFY_API_TOKEN belum diisi — set environment atau kirim argumen token')
      }
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' || !/tiktok\.com$/.test(parsed.hostname) || !/video\/\d+/.test(parsed.pathname)) {
        throw new Error('URL harus video TikTok: https://www.tiktok.com/@user/video/<id>')
      }
      const actor = APIFY_ACTORS[provider] ?? APIFY_ACTORS.clockworks
      const input =
        provider === 'apidojo'
          ? { postURLs: [url], maxItems: maxComments, includeReplies }
          : {
              postURLs: [url],
              commentsPerPost: maxComments,
              maxRepliesPerComment: includeReplies ? 2 : 0,
            }
      // Pemberitahuan biaya bukan di sini — agent wajib menyampaikan harga &
      // menunggu persetujuan sebelum memanggil tool ini untuk pertama kalinya.
      const started = await apifyJson(`/acts/${actor}/runs`, apiToken, {
        method: 'POST',
        body: JSON.stringify(input),
      })
      const runId = started?.data?.id
      if (!runId) throw new Error('Apify tidak mengembalikan runId')
      let status = started?.data?.status
      for (let i = 0; i < 120 && !['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(status); i++) {
        await sleep(2000)
        const poll = await apifyJson(`/actor-runs/${runId}`, apiToken)
        status = poll?.data?.status
      }
      if (status !== 'SUCCEEDED') throw new Error(`Apify run ${status}`)
      const datasetId = started?.data?.defaultDatasetId
      if (!datasetId) throw new Error('Apify tidak mengembalikan datasetId')
      const items = await apifyJson(
        `/datasets/${datasetId}/items?limit=${Math.min(maxComments + 100, 5000)}`,
        apiToken
      )
      const names = tiktokCloudNames(items, includeReplies)
      if (!names.length) return { provider, runId, status, count: 0, message: 'Tidak ada nama dari Apify' }

      // Gabungkan ke rekap harian WIB tanpa menimpa nama yang sudah ada.
      const r = await getRenderer()
      const iso = await r.ev(`new Date(Date.now()+7*3600*1000).toISOString().slice(0,10)`)
      const daily = await r.ev(`window.reso.data.getDaily(${JSON.stringify(iso)})`)
      const raw = String(daily?.tiktokRawText ?? '')
      const seen = new Set(raw.split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean))
      const fresh = names.filter((n) => !seen.has(n.toLowerCase()))
      const newRaw = [raw, ...fresh].filter(Boolean).join('\n')
      const unmatched = Array.isArray(daily?.unmatchedNames) ? [...daily.unmatchedNames] : []
      const seenUnmatched = new Set(unmatched.map((u) => `${u.platform}:${u.name}`.toLowerCase()))
      for (const name of fresh) {
        const key = `tiktok:${name}`.toLowerCase()
        if (!seenUnmatched.has(key)) {
          unmatched.push({ name, platform: 'tiktok' })
          seenUnmatched.add(key)
        }
      }
      await r.ev(
        `window.reso.data.upsertDaily(${JSON.stringify(iso)},${JSON.stringify({
          tiktokRawText: newRaw,
          unmatchedNames: unmatched,
        })})`
      )
      return {
        provider,
        runId,
        status,
        count: fresh.length,
        totalNames: names.length,
        date: iso,
        names: fresh.slice(0, 30),
      }
    },
  },
  {
    name: 'reso_error_log',
    description: 'Ambil log error lokal ReSo (baris terakhir).',
    inputSchema: { type: 'object', properties: { lines: { type: 'number', default: 40 } } },
    run: async ({ lines = 40 }) => {
      const r = await getRenderer()
      const text = await r.ev(`window.reso.app.getErrorLog()`)
      return { log: String(text ?? '').split('\n').slice(-lines).join('\n') }
    },
  },
]

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
}

function fail(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n')
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', async (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (msg.method === 'initialize') {
      reply(msg.id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'reso', version: '1.0.0' },
      })
      continue
    }
    if (msg.method === 'notifications/initialized' || msg.method === 'initialized') continue
    if (msg.method === 'ping') {
      reply(msg.id, {})
      continue
    }
    if (msg.method === 'tools/list') {
      reply(msg.id, {
        tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      })
      continue
    }
    if (msg.method === 'tools/call') {
      const tool = tools.find((t) => t.name === msg.params?.name)
      if (!tool) {
        reply(msg.id, { content: [{ type: 'text', text: `tool tidak ditemukan: ${msg.params?.name}` }], isError: true })
        continue
      }
      try {
        const result = await tool.run(msg.params.arguments ?? {})
        reply(msg.id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] })
      } catch (err) {
        reply(msg.id, {
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        })
      }
      continue
    }
    if (msg.id !== undefined) fail(msg.id, -32601, `method not found: ${msg.method}`)
  }
})
