#!/usr/bin/env node
// GitHub Actions Alight Motion Preset Worker
// Modes (via PAYLOAD_B64 JSON):
//   action: "inspect" -> inspects preset slots/audio/canvas, writes /tmp/job/render_meta.json
//   action: "render"  -> renders preset to /tmp/job/<outputName>, writes /tmp/job/render_meta.json

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)

const WORKDIR = '/tmp/job'
const AM_PRESET_URL = 'https://am.zervida.my.id/runtime/preset.html?mode=simple'
const AM_PRESETS_API = 'https://am.zervida.my.id/api/presets'
const BROWSER_TIMEOUT = 25 * 60 * 1000

function resolveTimeoutPolicy(cfg = {}) {
  const rawTimeout = cfg?.timeoutMs
  const parsedTimeout = rawTimeout === null || rawTimeout === undefined || rawTimeout === ''
    ? 0
    : Number(rawTimeout)
  const hasPositiveTimeout = Number.isFinite(parsedTimeout) && parsedTimeout > 0
  const noTimeout = cfg?.noTimeout === true || parsedTimeout === 0 || !hasPositiveTimeout
  return {
    noTimeout,
    timeoutMs: noTimeout ? 0 : Math.floor(parsedTimeout)
  }
}

function parseDefinitionToRes(definition) {
  const raw = String(definition || '').trim().toLowerCase()
  if (!raw) return 0
  if (raw === '4k' || raw === 'uhd') return 2160
  if (raw === '2k' || raw === 'qhd') return 1440
  if (raw === 'fhd' || raw === 'fullhd') return 1080
  if (raw === 'hd') return 720
  const m = raw.match(/(\d{3,4})p?\b/)
  return m ? Number(m[1]) || 0 : 0
}

function resolveRequestedQuality(cfg = {}) {
  const rawRes = Number(cfg?.resolution || 0)
  const defRes = parseDefinitionToRes(cfg?.definition)
  const requestedResolution = (Number.isFinite(rawRes) && rawRes > 0)
    ? Math.round(rawRes)
    : (defRes > 0 ? defRes : 720)
  const requestedDefinition = String(cfg?.definition || '').trim() || `${requestedResolution}p`
  return {
    requestedResolution,
    requestedDefinition
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function whichBin(name) {
  try {
    return execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    return null
  }
}

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    whichBin('google-chrome'),
    whichBin('chromium'),
    whichBin('chromium-browser')
  ].filter(Boolean)
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  return null
}

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_DIR ? path.join(process.env.PLAYWRIGHT_DIR, 'node_modules', 'playwright-core') : '',
    '/tmp/pw-am/node_modules/playwright-core',
    'playwright-core'
  ].filter(Boolean)
  for (const modPath of candidates) {
    try {
      return require(modPath)
    } catch {
      // try next
    }
  }
  throw new Error('playwright-core tidak ditemukan di runner.')
}

function probeMedia(filePath) {
  const ffprobe = whichBin('ffprobe')
  if (!ffprobe || !fs.existsSync(filePath)) return null
  try {
    const out = execFileSync(ffprobe, [
      '-v', 'error',
      '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,width,height',
      '-of', 'json',
      filePath
    ], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
    const parsed = JSON.parse(out)
    const streams = Array.isArray(parsed.streams) ? parsed.streams : []
    const vStream = streams.find((s) => s.codec_type === 'video') || null
    const aStream = streams.find((s) => s.codec_type === 'audio') || null
    return {
      formatName: String(parsed?.format?.format_name || ''),
      durationSec: Number(parsed?.format?.duration || 0) || 0,
      hasVideo: Boolean(vStream),
      videoCodec: vStream?.codec_name || '',
      width: Number(vStream?.width || 0) || 0,
      height: Number(vStream?.height || 0) || 0,
      hasAudio: Boolean(aStream),
      audioCodec: aStream?.codec_name || ''
    }
  } catch {
    return null
  }
}

// FIX black bars: crop photo to the preset canvas aspect (cover, center)
// BEFORE: photo was passed as-is, AM fitted it with "contain" -> black bars
// (letterbox) when photo aspect != slot/canvas aspect, e.g. landscape photo
// in a 9:16 vertical slot. Now we centre-crop to canvas aspect first, so
// the photo fully fills the frame, same as rendercc auto-crop.
function coverCropToCanvas(srcPath, idx, canvasW, canvasH) {
  const ffmpeg = whichBin('ffmpeg')
  if (!ffmpeg || !canvasW || !canvasH) return { filePath: srcPath, cropped: false }
  const ar = canvasW / canvasH
  const outPath = path.join(WORKDIR, `cover_photo_${idx}.jpg`)
  try {
    execFileSync(ffmpeg, [
      '-y', '-i', srcPath,
      '-vf', `crop='if(gt(iw/ih,${ar}),ih*${ar},iw)':'if(gt(iw/ih,${ar}),ih,iw/${ar})'`,
      '-q:v', '3',
      outPath
    ], { stdio: 'pipe', maxBuffer: 4 * 1024 * 1024 })
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 512) {
      return { filePath: outPath, cropped: true }
    }
  } catch {
    // fallback to original (no crop)
  }
  return { filePath: srcPath, cropped: false }
}

function normalizeImageForWebGL(srcPath, idx) {
  const ffmpeg = whichBin('ffmpeg')
  const ext = path.extname(srcPath).toLowerCase()
  const stat = fs.statSync(srcPath)
  const needsConvert = ext === '.webp' || ext === '.heic' || ext === '.avif' || stat.size > 2.5 * 1024 * 1024
  if (!ffmpeg || !needsConvert) {
    return { filePath: srcPath, mime: ext === '.png' ? 'image/png' : 'image/jpeg' }
  }
  const outPath = path.join(WORKDIR, `norm_photo_${idx}.jpg`)
  try {
    execFileSync(ffmpeg, [
      '-y', '-i', srcPath,
      '-vf', "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease",
      '-q:v', '3',
      outPath
    ], { stdio: 'pipe', maxBuffer: 4 * 1024 * 1024 })
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 512) {
      return { filePath: outPath, mime: 'image/jpeg' }
    }
  } catch {
    // fallback to original
  }
  return { filePath: srcPath, mime: ext === '.png' ? 'image/png' : 'image/jpeg' }
}

async function resolvePresetInput(rawInput, presetFile = null) {
  if (presetFile) {
    const absFile = path.isAbsolute(presetFile) ? presetFile : path.join(WORKDIR, presetFile)
    if (!fs.existsSync(absFile)) throw new Error(`File XML preset tidak ditemukan: ${presetFile}`)
    const rawBuf = await fsp.readFile(absFile)
    if (!rawBuf.length) throw new Error('File XML preset kosong.')
    if (rawBuf.length >= 4 && rawBuf[0] === 0x50 && rawBuf[1] === 0x4b && rawBuf[2] === 0x03 && rawBuf[3] === 0x04) {
      throw new Error('File preset masih berupa arsip ZIP/AMPROJ biner, bukan XML.')
    }
    const sampleLen = Math.min(rawBuf.length, 2048)
    for (let i = 0; i < sampleLen; i++) {
      if (rawBuf[i] === 0x00) throw new Error('File preset berupa file biner, bukan XML Alight Motion.')
    }
    const xmlText = rawBuf.toString('utf8').replace(/^\uFEFF/, '').trimStart()
    if (/^(?:<!doctype\s+html|<html[\s>])/i.test(xmlText)) {
      throw new Error('File preset berisi halaman HTML, bukan XML Alight Motion.')
    }
    if (!/<scene[\s>]/i.test(xmlText)) {
      throw new Error('File XML bukan preset Alight Motion yang valid (tag <scene> tidak ditemukan).')
    }
    return { resolved: xmlText, matchedName: path.basename(presetFile) }
  }

  const input = String(rawInput || '').trim()
  if (!input) throw new Error('Preset tidak boleh kosong.')

  if (
    /^https?:\/\//i.test(input) ||
    input.startsWith('/') ||
    input.startsWith('<?xml') ||
    input.startsWith('<scene')
  ) {
    return { resolved: input, matchedName: null }
  }

  try {
    const res = await fetch(AM_PRESETS_API, { signal: AbortSignal.timeout(15000) })
    if (res.ok) {
      const data = await res.json().catch(() => null)
      const list = Array.isArray(data?.presets) ? data.presets.map((p) => p?.name).filter(Boolean) : []
      if (list.length) {
        const lower = input.toLowerCase()
        const lowerNoExt = lower.replace(/\.xml$/i, '')

        const exact = list.find((n) => n.toLowerCase() === lower || n.toLowerCase() === `${lowerNoExt}.xml`)
        if (exact) return { resolved: `/preset/${encodeURIComponent(exact)}`, matchedName: exact }

        const stripped = (s) => s.toLowerCase().replace(/\.xml$/i, '').replace(/[^a-z0-9]+/g, ' ').trim()
        const targetNorm = stripped(input)
        if (targetNorm) {
          const normExact = list.find((n) => stripped(n) === targetNorm)
          if (normExact) return { resolved: `/preset/${encodeURIComponent(normExact)}`, matchedName: normExact }

          const partial = list.find((n) => n.toLowerCase().includes(lowerNoExt) || stripped(n).includes(targetNorm))
          if (partial) return { resolved: `/preset/${encodeURIComponent(partial)}`, matchedName: partial }
        }
      }
    }
  } catch {
    // fallback below
  }

  if (/\.xml$/i.test(input)) {
    return { resolved: `/preset/${encodeURIComponent(input)}`, matchedName: input }
  }
  return { resolved: input, matchedName: null }
}


const FAKE_AAC_INIT = `(() => {
  const Native = window.AudioEncoder
  const SIL = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c])
  const SR = { 96000: 0, 88200: 1, 64000: 2, 48000: 3, 44100: 4, 32000: 5, 24000: 6, 22050: 7, 16000: 8, 12000: 9, 11025: 10, 8000: 11 }
  const isAac = (c) => /^mp4a/i.test(String((c && c.codec) || ''))
  class FakeAac {
    constructor(init) { this._o = init.output; this._e = init.error; this.state = 'unconfigured'; this.encodeQueueSize = 0; this._acc = 0; this._pos = 0; this._sent = false }
    configure(c) {
      this._c = c; this.state = 'configured'
      const idx = SR[c.sampleRate] ?? 3
      const v = (2 << 11) | (idx << 7) | ((c.numberOfChannels || 2) << 3)
      this._asc = new Uint8Array([(v >> 8) & 255, v & 255])
    }
    encode(d) {
      const sr = this._c.sampleRate || d.sampleRate
      this._acc += d.numberOfFrames
      try { d.close() } catch {}
      while (this._acc >= 1024) {
        this._acc -= 1024
        const chunk = new EncodedAudioChunk({ type: 'key', timestamp: Math.round(this._pos * 1e6 / sr), duration: Math.round(1024 * 1e6 / sr), data: SIL })
        this._pos += 1024
        const meta = this._sent ? {} : { decoderConfig: { codec: this._c.codec, sampleRate: sr, numberOfChannels: this._c.numberOfChannels || 2, description: this._asc } }
        this._sent = true
        this._o(chunk, meta)
      }
      window.__fakeAacUsed = true
    }
    async flush() {}
    reset() { this.state = 'unconfigured' }
    close() { this.state = 'closed' }
    addEventListener() {}
    removeEventListener() {}
  }
  class Wrap {
    constructor(init) { this._init = init; this._impl = null; this._pending = null }
    _use(fake) { this._impl = fake ? new FakeAac(this._init) : new Native(this._init) }
    configure(c) { this._use(isAac(c)); this._impl.configure(c) }
    encode(d) { return this._impl.encode(d) }
    flush() { return this._impl.flush() }
    reset() { return this._impl && this._impl.reset() }
    close() { return this._impl && this._impl.close() }
    get state() { return this._impl ? this._impl.state : 'unconfigured' }
    get encodeQueueSize() { return this._impl ? this._impl.encodeQueueSize : 0 }
    addEventListener(...a) { this._impl && this._impl.addEventListener(...a) }
    removeEventListener(...a) { this._impl && this._impl.removeEventListener(...a) }
    static async isConfigSupported(c) {
      if (isAac(c)) return { supported: true, config: c }
      return Native.isConfigSupported(c)
    }
  }
  if (Native) window.AudioEncoder = Wrap
})()`

async function launchBrowser(timeoutPolicy = { noTimeout: true, timeoutMs: 0 }) {
  const { chromium } = loadPlaywright()
  const executablePath = findChromeExecutable()
  console.log(`[AM] Launching Chromium (${executablePath || 'playwright-bundled'})`)
  const launchTimeout = timeoutPolicy.noTimeout ? 0 : (timeoutPolicy.timeoutMs || BROWSER_TIMEOUT)
  const launchOpts = {
    headless: true,
    timeout: launchTimeout,
    ignoreDefaultArgs: ['--mute-audio'],
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-features=Translate,BackForwardCache',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--disable-frame-rate-limit',
      '--autoplay-policy=no-user-gesture-required'
    ]
  }
  if (executablePath) launchOpts.executablePath = executablePath
  return chromium.launch(launchOpts)
}

async function openAMPage(browser, { captureAudioPath = null, inspectOnly = false, targetPreset = '', timeoutPolicy = { noTimeout: true, timeoutMs: 0 } } = {}) {
  const page = await browser.newPage({
    viewport: inspectOnly ? { width: 640, height: 640 } : { width: 720, height: 1280 }
  })
  const pageTimeoutMs = timeoutPolicy.noTimeout ? 0 : (timeoutPolicy.timeoutMs || BROWSER_TIMEOUT)
  page.setDefaultTimeout(pageTimeoutMs)
  page.setDefaultNavigationTimeout(pageTimeoutMs)
  if (!inspectOnly) await page.addInitScript(FAKE_AAC_INIT)

  const capturedAudio = { path: null, url: null, contentType: null, armed: false }
  const isTargetBeraksi = /beraksi/i.test(String(targetPreset || ''))

  page.on('console', (m) => {
    const t = m.type()
    if (t === 'error' || t === 'warning') console.log(`[PAGE ${t}] ${String(m.text()).slice(0, 300)}`)
  })
  page.on('pageerror', (e) => console.log(`[PAGE pageerror] ${String(e?.message || e).slice(0, 300)}`))
  page.on('crash', () => console.log('[PAGE crash] tab crashed'))

  page.on('response', async (res) => {
    try {
      if (!capturedAudio.armed) return
      const url = res.url()
      if (!isTargetBeraksi && /\/preset\/beraksi\.(mp3|m4a|wav|ogg|aac)/i.test(url)) return
      const ct = String(res.headers()['content-type'] || '').toLowerCase()
      const looksAudio = ct.startsWith('audio/') || /\.(mp3|m4a|wav|ogg|aac)(\?|$)/i.test(url)
      if (!looksAudio || res.status() < 200 || res.status() >= 300) return
      capturedAudio.url = url
      capturedAudio.contentType = ct
      if (captureAudioPath) {
        const body = await res.body().catch(() => null)
        if (body && body.length > 512) {
          await fsp.writeFile(captureAudioPath, body)
          capturedAudio.path = captureAudioPath
          console.log(`[AM] Captured preset audio (${body.length} bytes) from ${url}`)
        }
      }
    } catch {
      // ignore response capture error
    }
  })

  await page.goto(AM_PRESET_URL, {
    waitUntil: 'domcontentloaded',
    timeout: pageTimeoutMs
  })

  await page.waitForFunction(() => typeof window.AM !== 'undefined', null, {
    timeout: timeoutPolicy.noTimeout ? 0 : Math.min(60000, pageTimeoutMs)
  })

  await page.evaluate((isInspect) => {
    try {
      if (typeof window.AM?.stopDefaultLoad === 'function') {
        window.AM.stopDefaultLoad()
      }
      const aq = document.getElementById('autoQuality')
      if (aq) {
        aq.checked = false
        aq.dispatchEvent(new Event('change', { bubbles: true }))
      }
      const q = document.getElementById('quality')
      if (q) {
        q.value = '96'
        q.dispatchEvent(new Event('change', { bubbles: true }))
      }
      if (isInspect && typeof window.AM?.setEffectsEnabled === 'function') {
        window.AM.setEffectsEnabled(false)
      }
    } catch {}
  }, inspectOnly)

  capturedAudio.armed = true

  await page.exposeFunction('__amNodeLog', (line) => {
    const s = String(line || '')
    if (/\[(IMPORT|SCENE|AUDIO|EXPORT)\]/i.test(s)) {
      console.log(s)
    }
  })

  await page.evaluate(() => {
    try {
      window.AM?.onLog?.((msg) => {
        window.__amNodeLog?.(typeof msg === 'string' ? msg : JSON.stringify(msg))
      })
    } catch {}
  })

  return { page, capturedAudio }
}

async function loadAndInspect(page, resolvedPreset, capturedAudio) {
  await page.evaluate(async (presetVal) => {
    const AM = window.AM
    if (typeof AM.loadPreset === 'function') {
      return await AM.loadPreset(presetVal)
    }
    if (typeof AM.load === 'function') {
      return await AM.load(presetVal)
    }
    throw new Error('API loadPreset tidak ditemukan.')
  }, resolvedPreset)

  await sleep(1800)

  const info = await page.evaluate(() => {
    const AM = window.AM
    const state = typeof AM.getState === 'function' ? AM.getState() : {}

    let slots = []
    try {
      if (typeof AM.getMediaSlots === 'function') slots = AM.getMediaSlots()
      else if (typeof AM.getSlots === 'function') slots = AM.getSlots()
      else if (Array.isArray(AM.mediaSlots)) slots = AM.mediaSlots
    } catch {}

    const actualSlots = Array.isArray(slots)
      ? slots
      : Array.isArray(slots?.slots)
        ? slots.slots
        : []

    let audioTracks = []
    try {
      if (typeof AM.getAudioTracks === 'function') {
        const t = AM.getAudioTracks()
        if (Array.isArray(t)) audioTracks = t
      }
    } catch {}

    let layerCount = 0
    try {
      if (typeof AM.getLayers === 'function') {
        const layers = AM.getLayers()
        if (Array.isArray(layers)) layerCount = layers.length
      }
    } catch {}

    const stateHasAudio = Boolean(
      state?.hasAudio ||
      AM.audio ||
      AM.audioUrl ||
      AM.bgm ||
      AM.preset?.audio ||
      AM.preset?.bgm ||
      (typeof AM.hasAudio === 'function' && AM.hasAudio())
    )

    return {
      title: String(state?.title || ''),
      width: Number(state?.width || 0) || 0,
      height: Number(state?.height || 0) || 0,
      durationMs: Number(state?.durationMs || 0) || 0,
      fps: Number(state?.fps || 30) || 30,
      layerCount,
      totalSlots: actualSlots.length,
      slots: actualSlots.map((s, idx) => ({
        index: typeof s?.index === 'number' ? s.index : idx,
        id: String(s?.id || ''),
        name: String(s?.name || `slot_${idx + 1}`),
        type: String(s?.type || 'image')
      })),
      stateHasAudio,
      audioTracksCount: audioTracks.length
    }
  })

  const hasAudio = Boolean(info.stateHasAudio || capturedAudio.url)
  return {
    ...info,
    hasAudio,
    capturedAudioUrl: capturedAudio.url || null
  }
}

function finalizeVideoWithFfmpeg({ rawVideoPath, outPath, customAudioPath, capturedAudioPath, dropEmbeddedAudio = false }) {
  const ffmpeg = whichBin('ffmpeg')
  const probe = probeMedia(rawVideoPath)
  if (!ffmpeg || !probe) {
    fs.copyFileSync(rawVideoPath, outPath)
    return { audioFixApplied: false, probe }
  }

  const hasCustomAudio = Boolean(customAudioPath && fs.existsSync(customAudioPath))
  const audioSource = hasCustomAudio
    ? customAudioPath
    : ((!probe.hasAudio || dropEmbeddedAudio) && capturedAudioPath && fs.existsSync(capturedAudioPath)
      ? capturedAudioPath
      : null)

  const needsVideoTranscode = probe.videoCodec && probe.videoCodec !== 'h264'

  if (dropEmbeddedAudio && !audioSource) {
    console.log('[AM] Audio placeholder dibuang (tidak ada sumber audio asli)')
    const args = ['-y', '-i', rawVideoPath, '-map', '0:v:0', '-c:v', needsVideoTranscode ? 'libx264' : 'copy', ...(needsVideoTranscode ? ['-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p'] : []), '-an', '-movflags', '+faststart', outPath]
    execFileSync(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 })
    return { audioFixApplied: false, probe: probeMedia(outPath) }
  }

  if (audioSource) {
    console.log(`[AM] Muxing audio via ffmpeg (${path.basename(audioSource)}, custom=${hasCustomAudio})`)
    const args = [
      '-y',
      '-i', rawVideoPath,
      '-i', audioSource,
      '-map', '0:v:0',
      '-map', '1:a:0',
      ...(needsVideoTranscode
        ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2']
        : ['-c:v', 'copy']),
      '-c:a', 'aac',
      '-b:a', '192k',
      '-shortest',
      '-movflags', '+faststart',
      outPath
    ]
    execFileSync(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 })
    return { audioFixApplied: true, probe: probeMedia(outPath) }
  }

  if (needsVideoTranscode || !probe.formatName.includes('mp4')) {
    console.log(`[AM] Normalizing output to WhatsApp MP4 (${probe.videoCodec}/${probe.formatName})`)
    const args = [
      '-y',
      '-i', rawVideoPath,
      '-c:v', needsVideoTranscode ? 'libx264' : 'copy',
      ...(needsVideoTranscode ? ['-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2'] : []),
      ...(probe.hasAudio ? ['-c:a', probe.audioCodec === 'aac' ? 'copy' : 'aac', '-b:a', '192k'] : ['-an']),
      '-movflags', '+faststart',
      outPath
    ]
    execFileSync(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 })
    return { audioFixApplied: false, probe: probeMedia(outPath) }
  }

  try {
    execFileSync(ffmpeg, [
      '-y',
      '-i', rawVideoPath,
      '-c', 'copy',
      '-movflags', '+faststart',
      outPath
    ], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 })
    return { audioFixApplied: false, probe: probeMedia(outPath) }
  } catch {
    fs.copyFileSync(rawVideoPath, outPath)
    return { audioFixApplied: false, probe }
  }
}

// ---------- FAST XML INSPECT (no browser) ----------
// FIX inspect hang: the browser path loads every preset in the full AM
// runtime (Playwright + SwiftShader WebGL). On heavy presets (e.g. 60fps,
// 24s, 314 effects) that hangs >15 min on a CPU-only runner. But the
// preset XML itself already carries everything inspect needs, so try a
// pure-Node parse first and only fall back to the browser when it fails.
// Verified against a real AM 5.0 XML (scene 1080x1080, 60fps, 24s):
//   <scene title width height totalTime fps>           -> canvas/duration/fps
//   <media type="image/jpeg" ...>                     -> one photo slot each
//   <media type="video/mp4" ...>                      -> NOT a slot: embedded/
//   background video, never filled by the user (in the Febry preset the
//   video is a built-in clip, the 3 visible clips are the 3 images).
//   <media type="audio/mpeg" ...> / <audio src=...>    -> preset has audio
//   top-level <shape> elements                          -> layerCount proxy
//   (AM XML has no <layer> tags; shapes are the layer-like elements.)
const FAST_XML_MAX_BYTES = 20 * 1024 * 1024

function parseXmlAttrs(tagStr) {
  const attrs = {}
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let m
  while ((m = re.exec(tagStr))) attrs[m[1]] = m[2] ?? m[3] ?? ''
  return attrs
}

// Parse preset XML into the SAME info shape loadAndInspect() returns.
// Throws when the XML is missing, invalid, or yields no usable data —
// the caller treats that as "fall back to the browser path".
function parsePresetXmlFast(xmlText) {
  const text = String(xmlText || '').replace(/^\uFEFF/, '').trimStart()
  if (!/<scene[\s>]/i.test(text)) throw new Error('Tag <scene> tidak ditemukan.')
  const sceneMatch = text.match(/<scene\b[^>]*>/i)
  if (!sceneMatch) throw new Error('Tag <scene> tidak ditemukan.')
  const scene = parseXmlAttrs(sceneMatch[0])
  const width = Number(scene.width || 0) || 0
  const height = Number(scene.height || 0) || 0
  const durationMs = Number(scene.totalTime || 0) || 0
  if (!width || !height) throw new Error('Dimensi scene tidak valid.')
  if (!durationMs) throw new Error('Durasi scene tidak valid.')

  const slots = []
  let hasAudio = false
  for (const m of text.matchAll(/<media\b[^>]*\/?>/gi)) {
    const a = parseXmlAttrs(m[0])
    const type = String(a.type || '').toLowerCase()
    if (type.startsWith('audio/')) { hasAudio = true; continue }
    // Video media is NOT a fillable slot — it stays as-is in the preset.
    if (!type.startsWith('image/')) continue
    const uri = String(a.uri || a.filename || '')
    const name = String(a.filename || a.title || uri.split(':').pop() || '').trim()
    slots.push({
      index: slots.length,
      id: uri,
      name: name || `slot_${slots.length + 1}`,
      type: 'image'
    })
  }
  if (!slots.length) throw new Error('Tidak ada slot foto (image) di XML.')
  if (/<audio\b/i.test(text)) hasAudio = true

  // Layer proxy: top-level <shape> elements (2-space indented children of
  // <scene>). Used by the plugin's heavy-preset cap (layerCount >= 30).
  let layerCount = 0
  for (const m of text.matchAll(/\n  <shape\b/gi)) layerCount++
  if (!layerCount) layerCount = (text.match(/<shape\b/gi) || []).length

  return {
    title: String(scene.title || ''),
    width,
    height,
    durationMs,
    fps: Number(scene.fps || 30) || 30,
    layerCount,
    totalSlots: slots.length,
    slots,
    stateHasAudio: hasAudio,
    audioTracksCount: hasAudio ? 1 : 0,
    hasAudio,
    capturedAudioUrl: null
  }
}

// Obtain the preset XML text in Node, without a browser.
// Returns null when the XML cannot be obtained (caller falls back).
async function resolvePresetXmlText(resolved) {
  const input = String(resolved || '').trim()
  if (!input) return null
  // Already raw XML (preset file case: resolvePresetInput returns the text).
  if (input.startsWith('<?xml') || input.startsWith('<scene')) return input
  if (!/^https?:\/\//i.test(input) && !input.startsWith('/preset/')) return null

  const fetchText = async (url, fetchTimeoutMs = 30000) => {
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' },
      signal: AbortSignal.timeout(fetchTimeoutMs)
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const len = Number(res.headers.get('content-length') || 0)
    if (len > FAST_XML_MAX_BYTES) throw new Error('XML preset terlalu besar.')
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > FAST_XML_MAX_BYTES) throw new Error('XML preset terlalu besar.')
    return buf.toString('utf8').replace(/^\uFEFF/, '').trimStart()
  }
  const xmlFromJsonOrText = (body) => {
    if (!body) return null
    if (body.startsWith('{')) {
      try {
        const j = JSON.parse(body)
        if (typeof j?.xml === 'string' && j.xml.trim()) return j.xml
      } catch {}
      return null
    }
    return /<scene[\s>]/i.test(body) ? body : null
  }

  const host = (() => { try { return new URL(input).hostname.toLowerCase() } catch { return '' } })()
  // Alight share links: resolved by the zervida API (same endpoint the
  // plugin uses for /api/project-xml).
  if (host === 'alightcreative.com' || host.endsWith('.alightcreative.com') || host === 'alight.link' || host.endsWith('.alight.link')) {
    const body = await fetchText(`${AM_PRESETS_API.replace('/api/presets', '')}/api/project-xml?url=${encodeURIComponent(input)}`)
    return xmlFromJsonOrText(body)
  }
  // Google Drive XML links: zervida drive-xml endpoint.
  if (host === 'drive.google.com' || host === 'docs.google.com' || host.endsWith('.drive.google.com')) {
    const body = await fetchText(`${AM_PRESETS_API.replace('/api/presets', '')}/api/drive-xml?url=${encodeURIComponent(input)}`)
    return xmlFromJsonOrText(body)
  }
  // Zervida preset path (/preset/<name>): fetch it from the zervida host.
  if (input.startsWith('/preset/')) {
    const body = await fetchText(`https://am.zervida.my.id${input}`)
    return xmlFromJsonOrText(body)
  }
  // Direct XML URL: fetch it as-is.
  if (/^https?:\/\//i.test(input)) {
    const body = await fetchText(input)
    return xmlFromJsonOrText(body)
  }
  return null
}

async function runInspect(cfg) {
  const timeoutPolicy = resolveTimeoutPolicy(cfg)
  const { resolved, matchedName } = await resolvePresetInput(cfg.preset, cfg.presetFile)
  // FAST PATH: parse the preset XML directly in Node — no browser launch,
  // so heavy presets (60fps / hundreds of effects) inspect in seconds
  // instead of hanging >15 min in the runtime. Any failure falls through
  // to the browser path below, unchanged.
  try {
    const xmlText = await resolvePresetXmlText(resolved)
    if (xmlText) {
      const info = parsePresetXmlFast(xmlText)
      const meta = {
        ok: true,
        action: 'inspect',
        preset: cfg.preset || matchedName || '',
        resolvedPreset: cfg.presetFile ? null : resolved,
        matchedName,
        noTimeout: timeoutPolicy.noTimeout,
        timeoutMs: timeoutPolicy.timeoutMs,
        ...info
      }
      await fsp.writeFile(path.join(WORKDIR, 'render_meta.json'), JSON.stringify(meta, null, 2))
      console.log('AM_INSPECT_OK (fast xml):', JSON.stringify({ title: meta.title, totalSlots: meta.totalSlots, hasAudio: meta.hasAudio, width: meta.width, height: meta.height, durationMs: meta.durationMs }))
      return
    }
  } catch (e) {
    console.log('[AM] Fast XML inspect gagal, fallback ke browser:', e.message)
  }
  let browser = null
  try {
    browser = await launchBrowser(timeoutPolicy)
    const { page, capturedAudio } = await openAMPage(browser, {
      inspectOnly: true,
      targetPreset: matchedName || cfg.preset || '',
      timeoutPolicy
    })
    const info = await loadAndInspect(page, resolved, capturedAudio)
    const meta = {
      ok: true,
      action: 'inspect',
      preset: cfg.preset || matchedName || '',
      resolvedPreset: cfg.presetFile ? null : resolved,
      matchedName,
      noTimeout: timeoutPolicy.noTimeout,
      timeoutMs: timeoutPolicy.timeoutMs,
      ...info
    }
    await fsp.writeFile(path.join(WORKDIR, 'render_meta.json'), JSON.stringify(meta, null, 2))
    console.log('AM_INSPECT_OK:', JSON.stringify({ title: meta.title, totalSlots: meta.totalSlots, hasAudio: meta.hasAudio, width: meta.width, height: meta.height, durationMs: meta.durationMs }))
  } finally {
    if (browser) await browser.close().catch(() => {})
  }
}

const LADDER = [{ res: 720, fps: 30 }, { res: 480, fps: 24 }, { res: 360, fps: 15 }]
// 720p renders of heavy presets legitimately take 30-60 min on the free
// CPU runner; the old 540s budget downgraded them to 360p every time.
// 3600s effectively disables the slow-downgrade — the workflow timeout
// (120 min) is the real bound now.
const SLOW_BUDGET_S = 3600
// FIX 1080p stuck: 5 attempts x full re-render easily exceeds the 60-min
// GitHub Actions timeout (a real 1080p run was cancelled at 60:00 on 2026-12-11).
// 3 attempts is enough; the downgrade ladder still applies on RENDER_SLOW.
const MAX_RENDER_ATTEMPTS = 3

async function runRender(cfg, level = 0) {
  const startedAt = Date.now()
  const timeoutPolicy = resolveTimeoutPolicy(cfg)
  const { requestedResolution, requestedDefinition } = resolveRequestedQuality(cfg)
  const outName = process.env.OUTPUT_NAME || cfg.outputName || 'output.mp4'
  const outPath = path.join(WORKDIR, outName)
  const rawVideoPath = path.join(WORKDIR, 'raw_output.mp4')
  const capturedAudioPath = path.join(WORKDIR, 'preset_audio_captured.bin')

  const lad = LADDER[Math.min(level, LADDER.length - 1)]
  const fps = Math.max(15, Math.min(60, Number(cfg.fps || 30) || 30, level ? lad.fps : 60))
  // Honor requested resolution and definition as-is (including heavy 1080p).
  // Do not pre-cap or post-inspect downgrade 1080p to 720p.
  let resolution = level ? Math.min(requestedResolution, lad.res) : requestedResolution
  let downgradedFrom = 0
  let downgradeReason = null
  if (level && resolution < requestedResolution) {
    downgradedFrom = requestedResolution
    downgradeReason = 'runner_slow_ladder'
  }
  if (level) console.log(`[AM] Mode hemat level ${level}: ${resolution}p @ ${fps}fps`)

  const { resolved: resolvedPreset, matchedName } = cfg.presetFile
    ? await resolvePresetInput(cfg.preset, cfg.presetFile)
    : cfg.resolvedPreset
      ? { resolved: cfg.resolvedPreset, matchedName: cfg.preset || null }
      : await resolvePresetInput(cfg.preset, null)

  let browser = null
  try {
    browser = await launchBrowser(timeoutPolicy)
    const { page, capturedAudio } = await openAMPage(browser, {
      captureAudioPath: capturedAudioPath,
      inspectOnly: false,
      targetPreset: matchedName || cfg.preset || resolvedPreset,
      timeoutPolicy
    })

    console.log(`[AM] Loading preset (${cfg.presetFile ? `XML file: ${cfg.presetFile}` : resolvedPreset})`)
    const info = await loadAndInspect(page, resolvedPreset, capturedAudio)
    console.log(`[AM] Loaded: title="${info.title}" slots=${info.totalSlots} ${info.width}x${info.height} hasAudio=${info.hasAudio}`)

    const inputPhotos = Array.isArray(cfg.photos) ? cfg.photos : []
    if (!inputPhotos.length && info.totalSlots > 0) {
      throw new Error('Minimal 1 foto wajib diisi.')
    }

    const slotCount = info.totalSlots > 0 ? info.totalSlots : inputPhotos.length
    const photoBySlot = new Map()
    for (let i = 0; i < inputPhotos.length; i++) {
      const p = inputPhotos[i]
      const slotIdx = typeof p.index === 'number' ? p.index : i
      photoBySlot.set(slotIdx, p)
    }

    const normalizedCache = new Map()
    for (let i = 0; i < slotCount; i++) {
      const slotMeta = info.slots?.[i]
      const slotIdx = typeof slotMeta?.index === 'number' ? slotMeta.index : i
      const photo = photoBySlot.get(slotIdx) || photoBySlot.get(i) || inputPhotos[i % inputPhotos.length]
      const rawPhotoPath = path.isAbsolute(photo.file) ? photo.file : path.join(WORKDIR, photo.file)

      let norm = normalizedCache.get(rawPhotoPath)
      if (!norm) {
        norm = normalizeImageForWebGL(rawPhotoPath, i)
        // FIX black bars: crop to preset canvas aspect (cover, centre) so
        // the photo fully fills the slot frame instead of letterboxing.
        const canvasW = Number(info.width || 0) || 720
        const canvasH = Number(info.height || 0) || 1280
        const cover = coverCropToCanvas(norm.filePath, i, canvasW, canvasH)
        if (cover.cropped) {
          console.log(`[AM] Foto slot ${slotIdx} di-crop ke aspek kanvas ${canvasW}x${canvasH} (cover, biar full frame, no black bar)`)
          norm = { ...norm, filePath: cover.filePath }
        }
        normalizedCache.set(rawPhotoPath, norm)
      }
      const buf = await fsp.readFile(norm.filePath)
      const mime = norm.mime || photo.mime || 'image/jpeg'
      const dataUrl = `data:${mime};base64,${buf.toString('base64')}`
      const ext = mime.includes('png') ? 'png' : 'jpg'
      const uploadFileName = `user_slot_${slotIdx}_${Date.now()}_${i}.${ext}`

      console.log(`[AM] Apply photo ${i + 1}/${slotCount} (slot ${slotIdx}, id=${slotMeta?.id || '-'}, file=${uploadFileName})`)
      const applied = await page.evaluate(async ({ idx, slotId, url, mimeType, fileName }) => {
        const AM = window.AM
        const fn = typeof AM.applyMedia === 'function' ? AM.applyMedia.bind(AM) : (typeof AM.setMedia === 'function' ? AM.setMedia.bind(AM) : null)
        if (!fn) throw new Error('API applyMedia/setMedia tidak ditemukan.')

        const getSlot = () => {
          const list = AM.getMediaSlots?.() || []
          return list.find((s) => s?.index === idx) || list[idx] || (slotId ? list.find((s) => s?.id === slotId) : null) || null
        }

        const isGenuinelyReplaced = (after) => {
          if (!after) return false
          const name = String(after.name || '')
          const source = String(after.sourceUrl || '')
          const preview = String(after.previewUrl || '')
          if (/^sample:/i.test(name)) return false
          if (/\/samplemedia\//i.test(source) || /\/samplemedia\//i.test(preview)) return false
          if (name === fileName) return true
          if (source.startsWith('blob:') || preview.startsWith('blob:')) return true
          return false
        }

        const makeFile = async () => {
          const resp = await fetch(url)
          const blob = await resp.blob()
          return new File([blob], fileName, { type: mimeType || blob.type || 'image/jpeg' })
        }

        // Always pass a File with a non-sample filename: passing a dataUrl string makes
        // AM.applyMedia reuse slot.name ("sample:alps1"), which Xr() always resolves back
        // to /samplemedia/*.webp instead of the user's photo.
        const attempts = [
          { label: 'idx+File', run: async () => fn(idx, await makeFile()) },
          ...(slotId ? [{ label: 'id+File', run: async () => fn(slotId, await makeFile()) }] : [])
        ]

        let lastRet = null
        for (const a of attempts) {
          try {
            lastRet = await a.run()
            const after = getSlot()
            if (isGenuinelyReplaced(after)) {
              return {
                ok: true,
                method: a.label,
                ret: lastRet,
                name: after?.name || '',
                source: String(after?.sourceUrl || '').slice(0, 80)
              }
            }
          } catch (err) {
            lastRet = { error: String(err?.message || err) }
          }
        }
        const finalSlot = getSlot()
        return {
          ok: false,
          method: 'failed',
          ret: lastRet,
          name: finalSlot?.name || '',
          source: String(finalSlot?.sourceUrl || '').slice(0, 80)
        }
      }, { idx: slotIdx, slotId: slotMeta?.id || '', url: dataUrl, mimeType: mime, fileName: uploadFileName })

      console.log(`[AM] Slot ${slotIdx} apply result:`, JSON.stringify(applied))
      if (!applied?.ok) {
        throw new Error(`Foto slot ${i + 1} gagal mengganti sample media (terpasang: ${applied?.name || 'unknown'}).`)
      }
      await sleep(500)
    }

    let customAudioPath = null
    if (cfg.audio?.file) {
      customAudioPath = path.isAbsolute(cfg.audio.file)
        ? cfg.audio.file
        : path.join(WORKDIR, cfg.audio.file)
      const audioBuf = await fsp.readFile(customAudioPath)
      const audioMime = cfg.audio.mime || 'audio/mpeg'
      const audioDataUrl = `data:${audioMime};base64,${audioBuf.toString('base64')}`

      console.log(`[AM] Applying custom audio (${audioBuf.length} bytes, ${audioMime})`)
      await page.evaluate(async (url) => {
        const AM = window.AM
        if (typeof AM.setAudio !== 'function') {
          throw new Error('API setAudio tidak ditemukan.')
        }
        await AM.setAudio(url)
      }, audioDataUrl)
      await sleep(1000)
    }

    await sleep(800)

    if (fs.existsSync(rawVideoPath)) fs.unlinkSync(rawVideoPath)
    let writtenBytes = 0
    await page.exposeFunction('__amWriteVideoChunk', (b64) => {
      const chunk = Buffer.from(b64, 'base64')
      fs.appendFileSync(rawVideoPath, chunk)
      writtenBytes += chunk.length
    })

    await page.evaluate((targetRes) => {
      try {
        const sel = document.getElementById('expRes')
        if (sel) {
          const targetStr = String(targetRes)
          const hasOpt = Array.from(sel.options || []).some((o) => String(o.value) === targetStr)
          if (!hasOpt) {
            const opt = document.createElement('option')
            opt.value = targetStr
            opt.textContent = `${targetStr}p`
            sel.appendChild(opt)
          }
          sel.value = targetStr
          sel.dispatchEvent(new Event('change', { bubbles: true }))
        }
        const en = document.getElementById('exp-enabled')
        if (en) {
          en.checked = true
          en.dispatchEvent(new Event('change', { bubbles: true }))
        }
        const fp = document.getElementById('exp-fragPrecision')
        if (fp) {
          // FIX 360p jelek: mediump degrades glow/blur/shadow, very visible
          // at low res. highp keeps the preset look; cost is small vs render.
          fp.value = 'highp'
          fp.dispatchEvent(new Event('change', { bubbles: true }))
        }
      } catch {}
    }, resolution)

    console.log(`[AM] Starting renderVideo at ${resolution}p (definition=${requestedDefinition}) ${fps} FPS... noTimeout=${timeoutPolicy.noTimeout} timeoutMs=${timeoutPolicy.timeoutMs}`)
    // When noTimeout is active (noTimeout: true or timeoutMs: 0), do not arm
    // any internal deadline, stall-kill, finalize-kill, or slow-downgrade timer.
    const STALL_MS = 120000
    const FINALIZE_MS = 180000
    let stalled = false
    let slow = false
    let finalizeStuck = false
    let timedOut = false
    let finalizeSince = 0
    let lastTotal = 0
    const renderT0 = Date.now()
    let lastFrame = -1
    let lastMoveAt = Date.now()
    const deadlineTimer = (!timeoutPolicy.noTimeout && timeoutPolicy.timeoutMs > 0)
      ? setTimeout(() => {
        timedOut = true
        console.error(`[AM] Render melewati batas waktu internal ${timeoutPolicy.timeoutMs}ms, menghentikan browser.`)
        browser.close().catch(() => {})
        try { process.kill(browser.process?.()?.pid, 'SIGKILL') } catch {}
      }, timeoutPolicy.timeoutMs)
      : null
    const progressTimer = setInterval(async () => {
      const atFull = lastTotal > 0 && lastFrame >= lastTotal
      if (!timeoutPolicy.noTimeout && Date.now() - lastMoveAt > STALL_MS) {
        if (atFull) {
          // Sudah 100%: bukan stall, tapi finalize yang tidak balik.
          // Jangan bunuh browser untuk stall; beri waktu finalize, lalu
          // batalkan tanpa retry kalau tetap tidak selesai.
          if (!finalizeSince) finalizeSince = Date.now()
          if (Date.now() - finalizeSince > FINALIZE_MS && !finalizeStuck) {
            finalizeStuck = true
            console.error(`[AM] Render 100% (frame ${lastFrame}/${lastTotal}) tapi finalize tidak selesai > ${FINALIZE_MS / 1000}s, batalkan (tidak di-retry).`)
            browser.close().catch(() => {})
            try { process.kill(browser.process?.()?.pid, 'SIGKILL') } catch {}
          }
          return
        }
        if (!stalled) {
          stalled = true
          console.error(`[AM] Render macet di frame ${lastFrame} > ${STALL_MS / 1000}s, restart browser.`)
          browser.close().catch(() => {})
          try { process.kill(browser.process?.()?.pid, 'SIGKILL') } catch {}
        }
        return
      }
      try {
        const prog = await Promise.race([
          page.evaluate(() => window.AM?.getRenderProgress?.()),
          new Promise((resolve) => setTimeout(() => resolve(null), 8000))
        ])
        if (prog) {
          const cur = prog.currentFrame || 0
          if (cur !== lastFrame) { lastFrame = cur; lastMoveAt = Date.now(); finalizeSince = 0 }
          const el = (Date.now() - renderT0) / 1000
          const total = prog.totalFrames || 0
          if (total > 0) lastTotal = total
          // 100% tercapai: mulai hitung waktu finalize, jangan anggap stall.
          if (total > 0 && cur >= total && !finalizeSince) {
            finalizeSince = Date.now()
            console.error(`[AM] Render sudah 100% (frame ${cur}/${total}), menunggu finalize...`)
          }
          // Jangan turun level (bunuh browser + retry) saat noTimeout aktif atau sudah 100%.
          if (!timeoutPolicy.noTimeout && !slow && cur < total && level < LADDER.length - 1 && el > 100 && cur > 0 && total > 0 && (el / cur) * total > SLOW_BUDGET_S) {
            slow = true
            console.error(`[AM] Render terlalu lambat (${cur}/${total} dalam ${Math.round(el)}s, proyeksi ${Math.round((el / cur) * total)}s), turun ke mode hemat.`)
            browser.close().catch(() => {})
            try { process.kill(browser.process?.()?.pid, 'SIGKILL') } catch {}
          }
          console.log(`[AM] Progress: frame ${cur}/${prog.totalFrames || 0} (${prog.progressPct || 0}%) t+${Math.round((Date.now() - startedAt) / 1000)}s`)
          // Realtime progress: tulis progress.json + upload ke release job,
          // biar bot bisa nampilin frame X/Y secara live. Throttle ikut timer
          // 10 detik ini; upload gagal di-ignore, jangan bikin render gagal.
          try {
            const jobId = process.env.JOB_ID
            const repo = process.env.GITHUB_REPOSITORY
            if (jobId && repo) {
              const progJson = { frame: cur, total, pct: prog.progressPct || 0, elapsed: Math.round(el) }
              fs.writeFileSync(path.join(WORKDIR, 'progress.json'), JSON.stringify(progJson))
              execFileSync('gh', ['release', 'upload', `job-${jobId}`, path.join(WORKDIR, 'progress.json'), '-R', repo, '--clobber'], { stdio: 'ignore', timeout: 15000 })
            }
          } catch {}
          try {
            const heap = await Promise.race([page.evaluate(() => Math.round((performance.memory?.usedJSHeapSize || 0) / 1048576)), new Promise((r) => setTimeout(() => r(-1), 3000))])
            const top = execFileSync('bash', ['-c', 'ps -eo pcpu,rss,comm --sort=-pcpu | head -5 | tr "\\n" ";"; echo; uptime'], { encoding: 'utf8' }).trim().replace(/\n/g, ' | ')
            console.log(`[DIAG] jsHeap=${heap}MB ${top}`)
          } catch {}
        }
      } catch {}
    }, 10000)

    let renderMeta = null
    try {
      renderMeta = await page.evaluate(async ({ targetFps, targetRes }) => {
        const AM = window.AM
        const config = { fps: targetFps, resolution: targetRes }
        let result
        if (typeof AM.renderVideo === 'function') {
          result = await AM.renderVideo(config)
        } else if (typeof AM.render === 'function') {
          result = await AM.render(config)
        } else {
          throw new Error('API renderVideo tidak ditemukan.')
        }
        if (!result) throw new Error('Renderer tidak mengembalikan video.')

        async function writeUint8(u8) {
          const CHUNK = 512 * 1024
          for (let offset = 0; offset < u8.length; offset += CHUNK) {
            const slice = u8.subarray(offset, Math.min(offset + CHUNK, u8.length))
            let bin = ''
            const SUB = 0x8000
            for (let i = 0; i < slice.length; i += SUB) {
              bin += String.fromCharCode.apply(null, slice.subarray(i, i + SUB))
            }
            await window.__amWriteVideoChunk(btoa(bin))
          }
          return u8.length
        }

        async function extractAndWrite(val) {
          if (!val) return 0
          if (val instanceof Blob) {
            const ab = await val.arrayBuffer()
            return await writeUint8(new Uint8Array(ab))
          }
          if (val instanceof ArrayBuffer) {
            return await writeUint8(new Uint8Array(val))
          }
          if (val instanceof Uint8Array) {
            return await writeUint8(val)
          }
          if (typeof val === 'string') {
            if (val.startsWith('blob:') || val.startsWith('http://') || val.startsWith('https://')) {
              const resp = await fetch(val)
              const ab = await resp.arrayBuffer()
              return await writeUint8(new Uint8Array(ab))
            }
            const clean = val.includes(',') ? val.split(',').pop() : val
            const CHUNK = 768 * 1024
            for (let i = 0; i < clean.length; i += CHUNK) {
              await window.__amWriteVideoChunk(clean.slice(i, i + CHUNK))
            }
            return Math.floor((clean.length * 3) / 4)
          }
          if (Array.isArray(val)) {
            return await writeUint8(new Uint8Array(val))
          }
          if (typeof val === 'object') {
            for (const c of [val.blob, val.file, val.base64, val.data, val.video, val.buffer, val.output, val.bytes, val.url, val.objectUrl]) {
              if (c) {
                const n = await extractAndWrite(c)
                if (n > 0) return n
              }
            }
          }
          return 0
        }

        const total = await extractAndWrite(result)
        return {
          total,
          keys: typeof result === 'object' ? Object.keys(result) : []
        }
      }, { targetFps: fps, targetRes: resolution })
    } catch (e) {
      if (timedOut) throw new Error(`RENDER_TIMEOUT: Render melewati batas waktu internal ${timeoutPolicy.timeoutMs}ms.`)
      if (finalizeStuck) throw new Error(`RENDER_FINALIZE_TIMEOUT: Render sudah 100% (frame ${lastFrame}/${lastTotal}) tapi finalize tidak selesai dalam ${FINALIZE_MS / 1000} detik — video tidak kembali dari renderer.`)
      if (slow) throw new Error('RENDER_SLOW')
      if (stalled) throw new Error('RENDER_STALLED')
      throw e
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer)
      clearInterval(progressTimer)
    }

    if (!fs.existsSync(rawVideoPath) || writtenBytes < 1024) {
      throw new Error(`Video hasil render kosong (${writtenBytes} bytes, keys=${JSON.stringify(renderMeta?.keys || [])}).`)
    }

    const dropEmbeddedAudio = await page.evaluate(() => Boolean(window.__fakeAacUsed)).catch(() => false)
    console.log(`[AM] Raw video written: ${writtenBytes} bytes. Running ffmpeg finalize...`)
    const { audioFixApplied, probe } = finalizeVideoWithFfmpeg({
      rawVideoPath,
      outPath,
      customAudioPath,
      capturedAudioPath: capturedAudio.path,
      dropEmbeddedAudio
    })

    const finalStat = await fsp.stat(outPath)
    const probedW = Number(probe?.width || 0) || 0
    const probedH = Number(probe?.height || 0) || 0
    const probedShortEdge = (probedW > 0 && probedH > 0) ? Math.min(probedW, probedH) : 0
    let actualResolution = resolution
    if (!downgradedFrom && probedShortEdge > 0 && requestedResolution > 0 && probedShortEdge < requestedResolution - 16) {
      downgradedFrom = requestedResolution
      actualResolution = probedShortEdge
      downgradeReason = 'renderer_output_lower_than_requested'
    }
    const meta = {
      ok: true,
      action: 'render',
      bytes: finalStat.size,
      fps,
      resolution: actualResolution,
      definition: `${actualResolution}p`,
      requestedResolution,
      requestedDefinition,
      downgradedFrom: downgradedFrom || 0,
      downgradeReason,
      noTimeout: timeoutPolicy.noTimeout,
      timeoutMs: timeoutPolicy.timeoutMs,
      title: info.title || cfg.preset || '',
      hasAudio: Boolean(probe?.hasAudio),
      audioFixApplied,
      durationSec: probe?.durationSec || 0,
      width: probedW || info.width || 0,
      height: probedH || info.height || 0,
      totalSlots: slotCount,
      elapsedMs: Date.now() - startedAt
    }

    await fsp.writeFile(path.join(WORKDIR, 'render_meta.json'), JSON.stringify(meta, null, 2))
    console.log('AM_RENDER_OK:', JSON.stringify(meta))
  } finally {
    if (browser) await browser.close().catch(() => {})
  }
}

async function main() {
  const b64 = process.env.PAYLOAD_B64 || ''
  if (!b64) throw new Error('PAYLOAD_B64 kosong.')
  const cfg = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))
  const action = String(cfg.action || 'render').toLowerCase()
  if (action === 'inspect') {
    await runInspect(cfg)
  } else {
    const MAX = MAX_RENDER_ATTEMPTS
    let level = 0
    for (let attempt = 1; attempt <= MAX; attempt++) {
      try {
        console.log(`[AM] Render attempt ${attempt}/${MAX}`)
        await runRender(cfg, level)
        return
      } catch (e) {
        // RENDER_TIMEOUT / RENDER_FINALIZE_TIMEOUT tidak di-retry.
        if (typeof e?.message === 'string' && (e.message.startsWith('RENDER_FINALIZE_TIMEOUT') || e.message.startsWith('RENDER_TIMEOUT'))) throw e
        if (e?.message === 'RENDER_SLOW') level++
        else if (e?.message !== 'RENDER_STALLED' || attempt === MAX) throw e
        console.error('[AM] Stall, mengulang render dari awal...')
      }
    }
  }
}

main().catch((err) => {
  console.error('[AM_WORKER_ERROR]', err?.stack || err?.message || String(err))
  process.exit(1)
})
