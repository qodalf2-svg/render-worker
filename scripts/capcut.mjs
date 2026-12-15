import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CAPCUT_WEB = 'https://www.capcut.com';
const FEED_API = 'https://feed-api.capcutapi.com';
const MAILTM = 'https://api.mail.tm';
const SDK_VERSION_RENDER = '21.8.0';
const SDK_VERSION_APP = '197.0.0';

// Fallback config (panel lama). Discovery live dari editor CapCut resmi
// menimpa nilai ini; kalau discovery gagal, fallback ini tetap dipakai.
const FALLBACK_CONFIG = {
  origin: CAPCUT_WEB,
  editorUrl: `${CAPCUT_WEB}/editor`,
  editApi: 'https://edit-api-sg.capcut.com',
  aid: '348188',
  appVersion: '20.7.0',
  sdkVersion: '180.0.0',
  channel: 'sg',
  region: '',
  sign: { prefix: '9e2c', suffix: '11ac', slice: 7, pf: '7', tdid: 'web' },
  definitions: { 720: '720p', 1080: '1080p', 1440: '2k', 2160: '4k' },
  endpoints: {},
  source: 'fallback',
};
let CONFIG = structuredClone(FALLBACK_CONFIG);
let liveConfigPromise = null;
let liveConfigAt = 0;
let liveConfigFailedAt = 0;
const LIVE_CONFIG_TTL_MS = 10 * 60 * 1000;
const LIVE_CONFIG_RETRY_MS = 2 * 60 * 1000;
const EDIT_API = () => CONFIG.editApi;
const AID = () => CONFIG.aid;
const APPVR = () => CONFIG.appVersion;
const SDK_VERSION_WEB = () => CONFIG.sdkVersion;
const TIMEOUT_MS = 20000;
const XOR_KEY = 0x05;
const DEFAULT_REGION = 'ID';
const DEFAULT_PASSWORD = 'CapcutTemp123!';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export class CapcutError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'CapcutError';
    this.code = options.code ?? null;
    this.status = options.status ?? null;
    this.url = options.url ?? null;
    this.body = options.body ?? null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function xor5hex(input) {
  if (typeof input !== 'string') {
    throw new CapcutError('Nilai harus berupa string', { code: 'INVALID_INPUT' });
  }
  return Buffer.from([...Buffer.from(input, 'utf8')].map((b) => b ^ XOR_KEY)).toString('hex');
}

export function webSign(pathname, { ts = Math.floor(Date.now() / 1000), pf = CONFIG.sign.pf, tdid = CONFIG.sign.tdid } = {}) {
  const signPf = String(pf) === '0' ? 0 : pf;
  return crypto
    .createHash('md5')
    .update(`${CONFIG.sign.prefix}|${pathname.slice(-CONFIG.sign.slice)}|${signPf}|${APPVR()}|${ts}|${tdid}|${CONFIG.sign.suffix}`)
    .digest('hex');
}

function apiHeaders(pathname, { pf = CONFIG.sign.pf, session = null } = {}) {
  const ts = Math.floor(Date.now() / 1000);
  const headers = {
    'content-type': 'application/json',
    loc: CONFIG.channel || 'sg',
    'app-sdk-version': String(pf) === '0' ? SDK_VERSION_APP : SDK_VERSION_WEB(),
    lan: 'en',
    pf,
    appvr: APPVR(),
    tdid: CONFIG.sign.tdid,
    'sign-ver': '1',
    sign: webSign(pathname, { ts, pf }),
    'device-time': String(ts),
    origin: CONFIG.origin,
    referer: CONFIG.editorUrl || `${CAPCUT_WEB}/`,
    'user-agent': UA,
  };
  if (session) headers.cookie = session.startsWith('sessionid=') ? session : `sessionid=${session}`;
  return headers;
}

// ============================================================
// LIVE CONFIG DISCOVERY (porting dari zapo-bot src/capcut.js)
// Origin dikunci ke CapCut resmi, cookie session tidak pernah
// dikirim saat discovery, halaman/script dibatasi jumlah+ukuran.
// ============================================================
const ENDPOINT_LEAFS = {
  multiGetTemplates: 'multi_get_templates',
  addUsage: 'add_usage_amount',
  getTemplateDetail: 'get_template_detail',
  uploadSign: 'upload_sign',
  prepareUploadCloud: 'prepare_upload_cloud',
  createCloudAsset: 'create_cloud_asset',
  deleteAssets: 'asset/delete',
  saveVideoDraft: 'video_draft/save',
  getUserWorkspaces: 'get_user_workspaces',
  getUserInfo: 'web/user_info',
  createRenderTask: 'render_task/create',
  getRenderTask: 'render_task/batch_get',
};
const KNOWN_PATH_LEAFS = [
  ['multi_get_templates', 'multiGetTemplates'],
  ['add_usage_amount', 'addUsage'],
  ['prepare_upload_cloud', 'prepareUploadCloud'],
  ['create_cloud_asset', 'createCloudAsset'],
  ['asset/delete', 'deleteAssets'],
  ['video_draft/save', 'saveVideoDraft'],
  ['get_user_workspaces', 'getUserWorkspaces'],
  ['render_task/create', 'createRenderTask'],
  ['render_task/batch_get', 'getRenderTask'],
];

function isAllowedCapcutHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'capcut.com' || h.endsWith('.capcut.com') || h.endsWith('.capcutapi.com');
}

export function parseConfigHtml(html) {
  const found = {};
  const wanted = { apihost: 'apiHost', appversion: 'appVersion', sdkversion: 'sdkVersion', appid: 'appId', aid: 'appId', channel: 'channel', region: 'region' };
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      const name = wanted[key.toLowerCase().replace(/[^a-z]/g, '')];
      if (name && (typeof value === 'string' || typeof value === 'number')) {
        if (name === 'apiHost') {
          if (String(value).includes('edit')) found[name] = value;
          else found[name] ??= value;
        } else if (found[name] === undefined) found[name] = value;
      }
      visit(value);
    }
  };
  for (const match of String(html).matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(match[1].trim())); } catch {}
  }
  for (const match of String(html).matchAll(/([A-Z][A-Z0-9_]*):([^;<]+);/g)) {
    const name = wanted[match[1].toLowerCase().replace(/[^a-z]/g, '').replace(/^gtw/, '')];
    if (name && found[name] === undefined) found[name] = match[2].trim();
  }
  return found;
}

function pageLinks(html, base) {
  const links = [];
  for (const match of String(html).matchAll(/href="([^"]+)"/gi)) {
    try {
      const url = new URL(match[1].replace(/&amp;/g, '&'), base);
      if (url.origin === new URL(base).origin) links.push(url);
    } catch {}
  }
  return links;
}

function scriptUrls(html, base) {
  const urls = [];
  for (const match of String(html).matchAll(/<script[^>]+src="([^"]+)"/gi)) {
    try {
      const url = new URL(match[1], base);
      if (url.protocol === 'https:' && isAllowedCapcutHost(url.hostname)) urls.push(url.href);
    } catch {}
  }
  return [...new Set(urls)].slice(0, 24);
}

export function scanBundle(text, config) {
  for (const match of String(text).matchAll(/["'`](\/[a-z0-9_][a-z0-9_\/-]*)["'`]/gi)) {
    const path = match[1];
    for (const [name, leaf] of Object.entries(ENDPOINT_LEAFS)) {
      if (!config.endpoints[name] && (path === `/${leaf}` || path.endsWith(`/${leaf}`))) config.endpoints[name] = path;
    }
  }
  const sign = String(text).match(/([0-9a-f]{4})\|[^`]*?slice\(-(\d+)\)[^`]*?\|([0-9a-f]{4})`/);
  if (sign && !config.sign) config.sign = { prefix: sign[1], suffix: sign[3], slice: Number(sign[2]) };
  if (config.sign) {
    config.sign.pf ??= String(text).match(/pf:"([^"]+)"/)?.[1];
    config.sign.tdid ??= String(text).match(/tdid:"([^"]+)"/)?.[1];
  }
  for (const match of String(text).matchAll(/\{(\d{3,4}:"(?:[0-9]+p|2k|4k)"(?:,\d{3,4}:"(?:[0-9]+p|2k|4k)")+)\}/g)) {
    const entries = [...match[1].matchAll(/(\d{3,4}):"([0-9]+p|2k|4k)"/g)];
    if (entries.length > Object.keys(config.definitions).length) {
      config.definitions = Object.fromEntries(entries.map((entry) => [entry[1], entry[2]]));
    }
  }
  if (!Object.keys(config.definitions).length) {
    for (const match of String(text).matchAll(/(\d{3,4})\s*:\s*"([0-9]+p|2k|4k)"/g)) {
      config.definitions[match[1]] = match[2];
    }
  }
  config.apiHosts ??= [];
  for (const match of String(text).matchAll(/https:\/\/[a-z0-9.-]*edit[a-z0-9.-]*\.[a-z]+/gi)) {
    try {
      const url = new URL(match[0]);
      if (isAllowedCapcutHost(url.hostname) && !config.apiHosts.includes(match[0])) config.apiHosts.push(match[0]);
    } catch {}
  }
  if (!config.apiHost) config.apiHost = config.apiHosts[0];
  return config;
}

async function fetchTextCapped(url, fetchImpl, maxBytes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetchImpl(url, {
      headers: { accept: 'text/html,application/javascript,*/*;q=0.8', 'user-agent': UA },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`CapCut page ${url} failed with status ${response.status}`);
    const finalUrl = response.url || url;
    if (!isAllowedCapcutHost(new URL(finalUrl).hostname)) throw new Error('CapCut discovery redirect keluar domain resmi');
    const buf = Buffer.from(await response.arrayBuffer());
    return { text: buf.subarray(0, maxBytes).toString('utf8'), url: finalUrl };
  } finally {
    clearTimeout(timer);
  }
}

async function findEditorPage(origin, fetchImpl) {
  const queue = [origin, `${origin}/editor`];
  const visited = new Set();
  while (queue.length && visited.size < 8) {
    const url = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);
    const page = await fetchTextCapped(url, fetchImpl, 2 * 1024 * 1024);
    const segments = new URL(page.url).pathname.split('/').filter(Boolean);
    if (segments.includes('editor') && parseConfigHtml(page.text).appVersion) return page;
    for (const link of pageLinks(page.text, page.url)) {
      const parts = link.pathname.split('/').filter(Boolean);
      if (parts.includes('editor')) queue.unshift(link.href);
      else if (parts.some((part) => part.includes('editor'))) queue.push(link.href);
    }
  }
  throw new Error('CapCut editor page not found from site links');
}

export async function discoverCapcutConfig({ origin = CAPCUT_WEB, fetchImpl = fetch } = {}) {
  const base = new URL(origin).origin;
  if (base !== CAPCUT_WEB) throw new Error('Discovery hanya dari origin CapCut resmi');
  const page = await findEditorPage(base, fetchImpl);
  const raw = { origin: base, editorUrl: page.url, endpoints: {}, definitions: {}, apiHosts: [], ...parseConfigHtml(page.text) };
  const urls = scriptUrls(page.text, page.url);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(6, urls.length) }, async () => {
    while (cursor < urls.length) {
      const url = urls[cursor++];
      try { scanBundle((await fetchTextCapped(url, fetchImpl, 3 * 1024 * 1024)).text, raw); } catch {}
    }
  });
  await Promise.all(workers);
  const prefixes = Object.values(raw.endpoints)
    .map((path) => path.match(/^\/[a-z]+\/v\d+/)?.[0]).filter(Boolean);
  const modal = prefixes.sort((a, b) =>
    prefixes.filter((item) => item === b).length - prefixes.filter((item) => item === a).length)[0];
  if (modal) {
    for (const [name, path] of Object.entries(raw.endpoints)) {
      if (!/^\/[a-z]+\/v\d+\//.test(path)) raw.endpoints[name] = modal + path;
    }
  }
  let editApi = null;
  try {
    const candidate = new URL(String(raw.apiHost || '').startsWith('http') ? raw.apiHost : `https://${raw.apiHost}`);
    if (candidate.protocol === 'https:' && isAllowedCapcutHost(candidate.hostname)) editApi = candidate.origin;
  } catch {}
  const definitions = {};
  for (const [value, label] of Object.entries(raw.definitions || {})) {
    const n = Number(value);
    if (n >= 360 && n <= 2160 && /^(?:[0-9]+p|2k|4k)$/.test(String(label))) definitions[n] = String(label);
  }
  const config = {
    origin: base,
    editorUrl: page.url,
    editApi,
    aid: /^\d+$/.test(String(raw.appId || '')) ? String(raw.appId) : null,
    appVersion: raw.appVersion ? String(raw.appVersion) : null,
    sdkVersion: raw.sdkVersion ? String(raw.sdkVersion) : null,
    channel: /^[a-z]{2}$/i.test(String(raw.channel || '')) ? String(raw.channel).toLowerCase() : null,
    region: raw.region ? String(raw.region) : '',
    sign: raw.sign?.prefix && raw.sign?.suffix && raw.sign?.pf && raw.sign?.tdid
      ? { prefix: raw.sign.prefix, suffix: raw.sign.suffix, slice: Math.min(32, Math.max(1, Number(raw.sign.slice) || 7)), pf: String(raw.sign.pf), tdid: String(raw.sign.tdid) }
      : null,
    definitions,
    endpoints: raw.endpoints,
    source: 'live',
  };
  if (!config.editApi || !config.appVersion || !config.sdkVersion || !config.sign || Object.keys(config.definitions).length < 2) {
    throw new Error(`CapCut live config incomplete: editApi=${Boolean(config.editApi)} appVersion=${Boolean(config.appVersion)} sdkVersion=${Boolean(config.sdkVersion)} sign=${Boolean(config.sign)} definitions=${Object.keys(config.definitions).length}`);
  }
  return config;
}

export async function ensureLiveConfig({ fetchImpl = fetch, force = false } = {}) {
  const now = Date.now();
  if (!force && CONFIG.source === 'live' && now - liveConfigAt < LIVE_CONFIG_TTL_MS) return CONFIG;
  if (!force && liveConfigFailedAt && now - liveConfigFailedAt < LIVE_CONFIG_RETRY_MS) return CONFIG;
  if (liveConfigPromise) return liveConfigPromise;
  liveConfigPromise = (async () => {
    try {
      const discovered = await discoverCapcutConfig({ fetchImpl });
      CONFIG = {
        ...structuredClone(FALLBACK_CONFIG),
        ...discovered,
        aid: discovered.aid || FALLBACK_CONFIG.aid,
        channel: discovered.channel || FALLBACK_CONFIG.channel,
      };
      liveConfigAt = Date.now();
      liveConfigFailedAt = 0;
    } catch {
      liveConfigFailedAt = Date.now();
      // CONFIG tetap fallback / live terakhir yang bagus.
    } finally {
      liveConfigPromise = null;
    }
    return CONFIG;
  })();
  return liveConfigPromise;
}

export function getCurrentConfig() {
  return structuredClone(CONFIG);
}

function endpointFor(pathname) {
  for (const [leaf, name] of KNOWN_PATH_LEAFS) {
    if (pathname === `/${leaf}` || pathname.endsWith(`/${leaf}`)) {
      return CONFIG.endpoints?.[name] || pathname;
    }
  }
  return pathname;
}

export function normalizeDefinitions(definitions = CONFIG.definitions) {
  return Object.entries(definitions || {})
    .map(([value, label]) => ({ value: Number(value), label: String(label) }))
    .filter((item) => item.value >= 360 && item.value <= 2160 && /^(?:[0-9]+p|2k|4k)$/.test(item.label))
    .sort((a, b) => a.value - b.value);
}

export function definitionFor(width, height, definitions = CONFIG.definitions) {
  const list = normalizeDefinitions(definitions);
  if (!list.length) return '720p';
  const shorter = Math.min(Number(width) || 0, Number(height) || 0) || list[0].value;
  const picked = list.filter((item) => item.value <= shorter).pop() ?? list[0];
  return picked.label;
}

export function exportSettings(width, height, definitions = CONFIG.definitions) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const list = normalizeDefinitions(definitions);
  if (!w || !h || !list.length) return list.map((item) => ({ id: item.label, label: item.label, definition: item.label, value: item.value }));
  const shorter = Math.min(w, h);
  const even = (value) => Math.max(2, Math.round(value / 2) * 2);
  return list
    .map((item) => {
      const scaledWidth = even(w * item.value / shorter);
      const scaledHeight = even(h * item.value / shorter);
      return {
        id: item.label,
        label: `${item.label} (${scaledWidth}x${scaledHeight})`,
        definition: item.label,
        value: item.value,
        width: scaledWidth,
        height: scaledHeight,
      };
    })
    .filter((item) => item.width * item.height <= 2160 * 3840);
}

export function resolveDefinition(input, width, height, definitions = CONFIG.definitions) {
  const settings = exportSettings(width, height, definitions);
  if (!input) {
    const label = definitionFor(width, height, definitions);
    return settings.find((item) => item.definition === label) || settings[0] || null;
  }
  const wanted = String(input).toLowerCase();
  return settings.find((item) => item.definition === wanted) || null;
}

export async function getExportSettings(width, height, options = {}) {
  await ensureLiveConfig(options);
  return { settings: exportSettings(width, height), definitions: structuredClone(CONFIG.definitions), source: CONFIG.source };
}

export function parseCapcutSessionCookie(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 1024 * 1024) throw new CapcutError('File session kosong / terlalu besar', { code: 'INVALID_INPUT' });
  const pairs = new Map();
  const addPair = (name, value, domain = '') => {
    const n = String(name || '').trim();
    const v = String(value || '').trim();
    if (!n || !v) return;
    if (domain && !isAllowedCapcutHost(String(domain).replace(/^\./, ''))) return;
    if (/^[A-Za-z0-9_-]+$/.test(n)) pairs.set(n, v);
  };
  if (raw.startsWith('{') || raw.startsWith('[')) {
    const data = JSON.parse(raw);
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.name && node.value) addPair(node.name, node.value, node.domain || '');
      if (node.cookie && typeof node.cookie === 'string') {
        for (const part of node.cookie.split(';')) {
          const idx = part.indexOf('=');
          if (idx > 0) addPair(part.slice(0, idx), part.slice(idx + 1));
        }
      }
      if (node.cookies && typeof node.cookies === 'object' && !Array.isArray(node.cookies)) {
        for (const [name, value] of Object.entries(node.cookies)) addPair(name, value);
      }
      for (const child of Object.values(node)) walk(child);
    };
    walk(data);
  } else {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const cols = trimmed.split('\t');
      if (cols.length >= 7) addPair(cols[5], cols[6], cols[0]);
      else {
        for (const part of trimmed.split(';')) {
          const idx = part.indexOf('=');
          if (idx > 0) addPair(part.slice(0, idx), part.slice(idx + 1));
        }
      }
    }
  }
  if (!pairs.has('sessionid')) throw new CapcutError('Cookie sessionid CapCut tidak ditemukan di file itu', { code: 'INVALID_INPUT' });
  return [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function request(url, { method = 'GET', headers = {}, body, retries = 2, json = true, fetchImpl = fetch } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetchImpl(url, { method, headers, body, signal: controller.signal });
      const text = await response.text();
      if (!json) return { payload: text, response, text };
      let payload;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        throw new CapcutError('Respons bukan JSON', {
          code: 'INVALID_RESPONSE',
          status: response.status,
          url,
          body: text.slice(0, 300),
        });
      }
      if (!response.ok && !payload?.ret) {
        throw new CapcutError(payload?.message || payload?.data?.description || `HTTP ${response.status}`, {
          code: payload?.error_code ?? response.status,
          status: response.status,
          url,
          body: payload,
        });
      }
      return { payload, response, text };
    } catch (error) {
      lastError = error;
      if (error instanceof CapcutError && error.code !== 'NETWORK_ERROR') throw error;
      if (attempt === retries) break;
      await sleep(400 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  if (lastError instanceof CapcutError) throw lastError;
  throw new CapcutError(lastError?.message ?? 'Permintaan gagal', {
    code: 'NETWORK_ERROR',
    url,
    body: lastError?.cause ?? null,
  });
}

function cookiesFrom(response) {
  const raw = response.headers.getSetCookie?.() ?? [];
  return raw.map((line) => line.split(';')[0]).filter((cookie) => cookie.includes('='));
}

function sessionFrom(cookies) {
  return cookies.find((cookie) => cookie.startsWith('sessionid=')) ?? null;
}

function passportQuery({ language = 'en', checkRegion = 1 } = {}) {
  return new URLSearchParams({
    aid: AID(),
    account_sdk_source: 'web',
    language,
    check_region: String(checkRegion),
  }).toString();
}

function assertSuccess(payload, url) {
  if (!payload || typeof payload !== 'object') {
    throw new CapcutError('Respons kosong', { code: 'EMPTY_RESPONSE', url });
  }
  if (payload.message && payload.message !== 'success') {
    throw new CapcutError(payload.message, { code: payload.error_code ?? null, url, body: payload });
  }
  if (payload.ret !== undefined && payload.ret !== 0 && payload.ret !== '0') {
    throw new CapcutError(payload.errmsg || `ret ${payload.ret}`, { code: payload.ret, url, body: payload });
  }
  return payload;
}

export function normalizeUser(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    userId: raw.user_id_str ?? String(raw.user_id ?? ''),
    name: raw.screen_name ?? raw.name ?? '',
    avatar: raw.avatar_url ?? '',
    email: raw.email ?? null,
    isBlocked: Boolean(raw.is_blocked),
    raw,
  };
}

export function normalizeTemplate(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: String(raw.web_id ?? raw.template_id ?? raw.id ?? ''),
    title: raw.title ?? raw.template_name ?? '',
    shortTitle: raw.short_title ?? '',
    author: raw.author
      ? {
          uid: String(raw.author.uid ?? raw.author.web_uid ?? ''),
          name: raw.author.nickname ?? raw.author.name ?? raw.author.unique_id ?? '',
          avatar: raw.author.avatar ?? raw.author.avatar_url ?? '',
          secUid: raw.author.sec_uid ?? raw.author.secUid ?? null,
        }
      : null,
    cover: raw.cover_url ?? raw.cover ?? '',
    video: raw.video_url ?? raw.videoUrl ?? '',
    templateUrl: raw.template_url ?? raw.templateURL ?? '',
    draftUrl: raw.draft_url ?? raw.draftUrl ?? raw.draft_package_url ?? '',
    duration: raw.duration ?? null,
    usageAmount: raw.usage_amount ?? raw.useCount ?? 0,
    playAmount: raw.play_amount ?? 0,
    likeCount: raw.like_count ?? raw.likeCount ?? 0,
    shareCount: raw.share_count ?? 0,
    createTime: raw.create_time ?? null,
    ratio: raw.video_ratio ?? null,
    width: raw.cover_width ?? null,
    height: raw.cover_height ?? null,
    raw,
  };
}

export async function sendCode(email, { password = DEFAULT_PASSWORD, language = 'en' } = {}) {
  await ensureLiveConfig();
  if (!email || typeof email !== 'string') {
    throw new CapcutError('Email wajib diisi', { code: 'INVALID_INPUT' });
  }
  const query = passportQuery({ language });
  const body = new URLSearchParams({
    mix_mode: '1',
    email: xor5hex(email),
    password: xor5hex(password),
    type: '34',
    fixed_mix_mode: '1',
  }).toString();
  const url = `${CAPCUT_WEB}/passport/web/email/send_code/?${query}`;
  const { payload } = await request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      appid: AID(),
      origin: CAPCUT_WEB,
      referer: `${CAPCUT_WEB}/`,
      'user-agent': UA,
    },
    body,
  });
  assertSuccess(payload, url);
  return {
    email: payload.data?.email ?? email,
    ticket: payload.data?.email_ticket ?? null,
    raw: payload,
  };
}

export async function register(email, code, options = {}) {
  await ensureLiveConfig();
  const password = options.password ?? DEFAULT_PASSWORD;
  const region = options.region ?? DEFAULT_REGION;
  const language = options.language ?? 'en';
  const birthday = options.birthday ?? '2000-01-01';
  if (!email || !code) {
    throw new CapcutError('Email dan kode verifikasi wajib diisi', { code: 'INVALID_INPUT' });
  }
  const query = passportQuery({ language });
  const body = new URLSearchParams({
    mix_mode: '1',
    email: xor5hex(email),
    code: xor5hex(String(code)),
    password: xor5hex(password),
    type: '34',
    birthday,
    force_user_region: region,
    biz_param: '{}',
    check_region: '1',
    fixed_mix_mode: '1',
  }).toString();
  const url = `${CAPCUT_WEB}/passport/web/email/register_verify_login/?${query}`;
  const { payload, response } = await request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      appid: AID(),
      origin: CAPCUT_WEB,
      referer: `${CAPCUT_WEB}/`,
      'user-agent': UA,
    },
    body,
  });
  assertSuccess(payload, url);
  const cookies = cookiesFrom(response);
  return {
    user: normalizeUser(payload.data),
    session: sessionFrom(cookies),
    cookies,
    raw: payload,
  };
}

export async function login(email, password, { language = 'en' } = {}) {
  await ensureLiveConfig();
  if (!email || !password) {
    throw new CapcutError('Email dan password wajib diisi', { code: 'INVALID_INPUT' });
  }
  const query = passportQuery({ language });
  const body = new URLSearchParams({
    mix_mode: '1',
    email: xor5hex(email),
    password: xor5hex(password),
    type: '34',
    fixed_mix_mode: '1',
  }).toString();
  const url = `${CAPCUT_WEB}/passport/web/email/login/?${query}`;
  const { payload, response } = await request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      appid: AID(),
      origin: CAPCUT_WEB,
      referer: `${CAPCUT_WEB}/`,
      'user-agent': UA,
    },
    body,
  });
  assertSuccess(payload, url);
  const cookies = cookiesFrom(response);
  return {
    user: normalizeUser(payload.data),
    session: sessionFrom(cookies),
    cookies,
    raw: payload,
  };
}

export async function accountInfo(session, { language = 'en' } = {}) {
  await ensureLiveConfig();
  if (!session || typeof session !== 'string') {
    throw new CapcutError('Sesi wajib diisi', { code: 'INVALID_INPUT' });
  }
  const url = `${CAPCUT_WEB}/passport/web/account/info/?${passportQuery({ language })}`;
  const { payload } = await request(url, {
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      appid: AID(),
      origin: CAPCUT_WEB,
      referer: `${CAPCUT_WEB}/`,
      'user-agent': UA,
      cookie: session.startsWith('sessionid=') ? session : `sessionid=${session}`,
    },
  });
  assertSuccess(payload, url);
  return normalizeUser(payload.data);
}

export async function createTempInbox(options = {}) {
  const prefix = options.prefix ?? 'lucif';
  const domain = options.domain ?? null;
  const password = options.password ?? DEFAULT_PASSWORD;
  let host = domain;
  if (!host) {
    const { payload } = await request(`${MAILTM}/domains`);
    const list = payload?.['hydra:member'] ?? [];
    host = list[0]?.domain;
    if (!host) throw new CapcutError('Tidak ada domain mail.tm tersedia', { code: 'NO_DOMAIN', url: `${MAILTM}/domains` });
  }
  const random = Math.random().toString(36).slice(2, 10);
  const address = `${prefix}${random}@${host}`;
  const body = JSON.stringify({ address, password });
  const { payload, response } = await request(`${MAILTM}/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  if (!response.ok) {
    throw new CapcutError('Gagal membuat inbox', { code: 'INBOX_ERROR', url: `${MAILTM}/accounts`, body: payload });
  }
  const tokenPayload = await request(`${MAILTM}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  const token = tokenPayload.payload?.token;
  if (!token) {
    throw new CapcutError('Gagal mendapatkan token mail.tm', { code: 'INBOX_TOKEN_ERROR', url: `${MAILTM}/token` });
  }
  return {
    address,
    password,
    id: payload.id ?? null,
    token,
    raw: payload,
  };
}

export async function waitForCode(inbox, options = {}) {
  const timeoutMs = options.timeoutMs ?? 90000;
  const intervalMs = options.intervalMs ?? 4000;
  const sender = options.sender ?? 'capcut.com';
  if (!inbox?.token) {
    throw new CapcutError('Inbox tidak valid, butuh token mail.tm', { code: 'INVALID_INPUT' });
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    const { payload } = await request(`${MAILTM}/messages`, {
      headers: { authorization: `Bearer ${inbox.token}` },
    });
    for (const message of payload?.['hydra:member'] ?? []) {
      const from = message?.from?.address ?? '';
      const subject = message?.subject ?? '';
      if (sender && !from.includes(sender)) continue;
      const match = subject.match(/\b(\d{6})\b/);
      if (match) return { code: match[1], message, subject };
    }
  }
  throw new CapcutError('Kode verifikasi tidak diterima sebelum timeout', { code: 'CODE_TIMEOUT' });
}

export async function registerWithTempMail(options = {}) {
  const region = options.region ?? DEFAULT_REGION;
  const password = options.password ?? DEFAULT_PASSWORD;
  const inbox = await createTempInbox({ prefix: options.prefix, domain: options.domain, password });
  await sendCode(inbox.address, { password, region });
  const { code } = await waitForCode(inbox, { timeoutMs: options.timeoutMs, intervalMs: options.intervalMs });
  const result = await register(inbox.address, code, { password, region });
  return { inbox, code, ...result };
}

export async function searchTemplates(keyword, { count = 20, cursor = 0, session = null } = {}) {
  await ensureLiveConfig();
  if (!keyword || typeof keyword !== 'string') {
    throw new CapcutError('Keyword wajib diisi', { code: 'INVALID_INPUT' });
  }
  const path = '/lv/v1/search/templates';
  const { payload } = await request(`${FEED_API}${path}`, {
    method: 'POST',
    headers: apiHeaders(path, { pf: '0', session }),
    body: JSON.stringify({ keyword, count, cursor, sdk_version: SDK_VERSION_APP }),
  });
  assertSuccess(payload, `${FEED_API}${path}`);
  const list = payload.data?.template_list ?? [];
  return {
    items: list.map(normalizeTemplate),
    nextCursor: payload.data?.next_cursor ?? null,
    hasMore: Boolean(payload.data?.has_more),
    searchId: payload.data?.search_id ?? null,
    raw: payload,
  };
}

export async function getTemplate(templateId, { session = null } = {}) {
  await ensureLiveConfig();
  const id = String(templateId ?? '').trim();
  if (!id) throw new CapcutError('templateId wajib diisi', { code: 'INVALID_INPUT' });
  const path = '/lv/v1/cc_web/replicate/multi_get_templates';
  const { payload } = await request(`${EDIT_API()}${path}`, {
    method: 'POST',
    headers: apiHeaders(path, { session }),
    body: JSON.stringify({
      biz_id: null,
      id: [id],
      enter_from: 'template_editor',
      sdk_version: SDK_VERSION_WEB(),
      cc_web_version: 0,
    }),
  });
  assertSuccess(payload, `${EDIT_API()}${path}`);
  const raw = payload.data?.templates?.[0] ?? null;
  if (!raw) throw new CapcutError('Template tidak ditemukan', { code: 'NOT_FOUND', url: `${EDIT_API()}${path}` });
  return { template: normalizeTemplate(raw), raw };
}

export async function fetchTemplateDetail(templateId, { session = null } = {}) {
  return getTemplate(templateId, { session });
}

export async function downloadTemplate(input, { session = null } = {}) {
  let url = input;
  if (!/^https?:\/\//.test(String(input))) {
    const { template } = await getTemplate(input, { session });
    url = template.templateUrl || template.draftUrl;
    if (!url) throw new CapcutError('Template tidak punya URL unduhan', { code: 'NO_DOWNLOAD_URL' });
  }
  const response = await fetch(url, { headers: { 'user-agent': UA } });
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!response.ok || buffer.slice(0, 4).toString('hex') !== '504b0304') {
    throw new CapcutError('Gagal mengunduh template ZIP', {
      code: 'DOWNLOAD_ERROR',
      status: response.status,
      url,
      body: `bytes ${buffer.length}`,
    });
  }
  return { buffer, url, size: buffer.length };
}

export function unzip(buffer) {
  if (buffer.slice(0, 4).toString('hex') !== '504b0304') {
    throw new CapcutError('Bukan file ZIP valid', { code: 'INVALID_ZIP' });
  }
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new CapcutError('Central directory ZIP tidak ditemukan', { code: 'INVALID_ZIP' });
  const total = buffer.readUInt16LE(eocd + 10);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  const files = [];
  let pointer = directoryOffset;
  for (let index = 0; index < total; index += 1) {
    if (pointer + 46 > buffer.length || buffer.readUInt32LE(pointer) !== 0x02014b50) break;
    const flags = buffer.readUInt16LE(pointer + 8);
    const method = buffer.readUInt16LE(pointer + 10);
    const compressedSize = buffer.readUInt32LE(pointer + 20);
    const uncompressedSize = buffer.readUInt32LE(pointer + 24);
    const nameLength = buffer.readUInt16LE(pointer + 28);
    const extraLength = buffer.readUInt16LE(pointer + 30);
    const commentLength = buffer.readUInt16LE(pointer + 32);
    const localOffset = buffer.readUInt32LE(pointer + 42);
    const name = buffer.slice(pointer + 46, pointer + 46 + nameLength).toString('utf8');
    pointer += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) {
      files.push({ name, size: 0, data: Buffer.alloc(0) });
      continue;
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (compressedSize === 0 && (flags & 8)) {
      throw new CapcutError('Ukuran entri ZIP tidak tersedia', { code: 'INVALID_ZIP' });
    }
    const data = buffer.slice(dataStart, dataStart + compressedSize);
    let content;
    if (method === 0) content = data;
    else if (method === 8) content = zlib.inflateRawSync(data);
    else throw new CapcutError(`Metode kompresi ZIP tidak didukung: ${method}`, { code: 'UNSUPPORTED_METHOD' });
    files.push({ name, size: uncompressedSize, data: content });
  }
  return files;
}

export function parseTemplateZip(buffer) {
  const files = unzip(buffer);
  const entry = files.find((f) => f.name === 'template.json' || f.name.endsWith('/template.json'))
    ?? files.find((f) => f.name.endsWith('.json'));
  if (!entry) throw new CapcutError('template.json tidak ditemukan di dalam ZIP', { code: 'NO_TEMPLATE_JSON' });
  let draft;
  try {
    draft = JSON.parse(entry.data.toString('utf8'));
  } catch {
    throw new CapcutError('template.json bukan JSON valid', { code: 'INVALID_DRAFT' });
  }
  const videos = files.filter((f) => /^\/?videos\//.test(f.name) && !f.name.endsWith('/'));
  const audios = files.filter((f) => /^\/?audios\//.test(f.name) && !f.name.endsWith('/'));
  const covers = files.filter((f) => /^\/?videos\/covers\//.test(f.name));
  return {
    draft,
    draftJson: entry.data.toString('utf8'),
    files: files.map((f) => ({ name: f.name, size: f.size })),
    assets: {
      videos: videos.map((f) => ({ name: f.name, size: f.size })),
      audios: audios.map((f) => ({ name: f.name, size: f.size })),
      covers: covers.map((f) => ({ name: f.name, size: f.size })),
    },
    hasWatermark: false,
  };
}

export async function getTemplateDraft(templateId, { session = null } = {}) {
  const { buffer } = await downloadTemplate(templateId, { session });
  return { ...parseTemplateZip(buffer), zip: buffer };
}

export async function useTemplate(templateId, { session = null, reportUsage = true } = {}) {
  const id = String(templateId ?? '').trim();
  if (!id) throw new CapcutError('templateId wajib diisi', { code: 'INVALID_INPUT' });
  const { template } = await getTemplate(id, { session });
  const { buffer } = await downloadTemplate(template.templateUrl || template.draftUrl || id, { session });
  const parsed = parseTemplateZip(buffer);
  let usageReported = false;
  if (reportUsage) {
    try {
      const path = '/lv/v1/cc_web/replicate/add_usage_amount';
      const { payload } = await request(`${EDIT_API()}${path}`, {
        method: 'POST',
        headers: apiHeaders(path, { session }),
        body: JSON.stringify({
          biz_id: null,
          id,
          usage_amount: 1,
          enter_from: 'template_editor',
          sdk_version: SDK_VERSION_WEB(),
        }),
      });
      usageReported = payload?.ret === 0 || payload?.ret === '0';
    } catch {
      usageReported = false;
    }
  }
  return {
    template,
    draft: parsed.draft,
    assets: parsed.assets,
    fileCount: parsed.files.length,
    hasWatermark: parsed.hasWatermark,
    usageReported,
    zip: buffer,
  };
}

function runFfmpeg(args, timeoutMs = 600000) {
  if (process.env.CAPCUT_DEBUG) {
    try { fs.writeFileSync(process.env.CAPCUT_DEBUG, JSON.stringify(args, null, 1)); } catch {}
  }
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new CapcutError('ffmpeg timeout', { code: 'FFMPEG_TIMEOUT' }));
    }, timeoutMs);
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 40000) stderr = stderr.slice(-20000);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new CapcutError('ffmpeg tidak ditemukan', { code: 'FFMPEG_MISSING', body: error.message }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new CapcutError(`ffmpeg exit ${code}`, { code: 'FFMPEG_ERROR', body: stderr.slice(-8000) }));
    });
  });
}

export function applyMediaToDraft(draft, mediaFiles) {
  if (!draft || !Array.isArray(draft.tracks)) {
    throw new CapcutError('Draft tidak valid', { code: 'INVALID_DRAFT' });
  }
  if (!Array.isArray(mediaFiles) || mediaFiles.length === 0) {
    throw new CapcutError('Minimal satu file media wajib diisi', { code: 'INVALID_INPUT' });
  }
  const videoTrack = draft.tracks.find((t) => t.type === 'video' && (t.segments?.length ?? 0) > 0);
  const segments = videoTrack?.segments ?? [];
  if (segments.length === 0) {
    throw new CapcutError('Template tidak punya segmen video', { code: 'NO_VIDEO_SEGMENTS' });
  }
  const materials = draft.materials ?? {};
  const videos = materials.videos ?? [];
  const byId = new Map(videos.map((v) => [v.id, v]));
  const updated = JSON.parse(JSON.stringify(draft));
  const mapping = [];
  segments.forEach((segment, index) => {
    const media = mediaFiles[index % mediaFiles.length];
    const material = byId.get(segment.material_id);
    const durationUs = segment.target_timerange?.duration ?? segment.source_timerange?.duration ?? 0;
    if (material) material.path = media;
    else videos.push({ id: segment.material_id, path: media, type: 'video', width: 0, height: 0, duration: durationUs, has_audio: false });
    segment.source_timerange = { start: 0, duration: durationUs };
    mapping.push({ segmentId: segment.id, media, durationUs });
  });
  return { draft: updated, mapping, segmentCount: segments.length };
}

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
];

function findFont() {
  return FONT_CANDIDATES.find((f) => fs.existsSync(f)) ?? null;
}

function drawtextEscape(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:').replace(/%/g, '\\%').replace(/,/g, '\\,');
}

function transitionToFfmpeg(name) {
  const n = String(name ?? '').toLowerCase();
  if (/fade|pudar|tilt/.test(n)) return 'fade';
  if (/mix|campur|dissolve/.test(n)) return 'dissolve';
  if (/pull/.test(n)) return 'smoothup';
  if (/comic|wipe|slide/.test(n)) return 'wipeleft';
  return 'fade';
}

function colorFilterToFfmpeg(name, value) {
  const n = String(name ?? '').toLowerCase();
  const v = Math.max(0, Math.min(1, Number(value) || 0.5));
  if (/bw|black.?white|mono|monokrom/.test(n)) {
    return 'hue=s=0';
  }
  if (/4k|clarity|jernih|hd/.test(n)) {
    return `unsharp=5:5:${(0.8 * v).toFixed(2)},eq=contrast=${(1 + 0.05 * v).toFixed(3)}:saturation=${(1 + 0.1 * v).toFixed(3)}`;
  }
  return `eq=contrast=${(1 + 0.04 * v).toFixed(3)}:saturation=${(1 + 0.08 * v).toFixed(3)}:brightness=${(0.02 * v).toFixed(3)}`;
}

function videoEffectToFfmpeg(name) {
  const n = String(name ?? '').toLowerCase();
  if (/flash|kilat/.test(n)) {
    return { filter: "eq=brightness='0.25*abs(sin(2*PI*t*6))':enable='between(t,PLACE_START,PLACE_END)'" };
  }
  if (/blur|halo/.test(n)) {
    return { filter: "boxblur=2:1:enable='between(t,PLACE_START,PLACE_END)'" };
  }
  return null;
}

function parseTextMaterial(textMaterial) {
  let content = null;
  try {
    content = JSON.parse(textMaterial.content);
  } catch {
    return null;
  }
  const text = content?.text ?? '';
  if (!text) return null;
  const style = content?.styles?.[0] ?? {};
  const rgb = style?.fill?.content?.solid?.color ?? [255, 255, 255];
  const hex = rgb.slice(0, 3).map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('');
  return {
    text,
    color: `0x${hex}`,
    size: style?.size ?? textMaterial.font_size ?? 24,
    shadow: style?.shadows?.[0] ?? null,
  };
}

export async function renderTemplate(templateId, mediaFiles, options = {}) {
  if (!Array.isArray(mediaFiles) || mediaFiles.length === 0) {
    throw new CapcutError('Minimal satu file media wajib diisi', { code: 'INVALID_INPUT' });
  }
  for (const file of mediaFiles) {
    if (!fs.existsSync(file)) throw new CapcutError(`File tidak ditemukan: ${file}`, { code: 'FILE_NOT_FOUND' });
  }
  const output = options.output ?? path.join(os.tmpdir(), `capcut-${Date.now()}.mp4`);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-render-'));
  const { zip, draft } = await getTemplateDraft(templateId, { session: options.session });
  const { draft: updatedDraft, mapping, segmentCount } = applyMediaToDraft(draft, mediaFiles);
  fs.writeFileSync(path.join(workDir, 'template.json'), JSON.stringify(updatedDraft));

  const entries = unzip(zip);
  const audioEntries = entries.filter((f) => /^\/?(audios|audio)\//.test(f.name) && !f.name.endsWith('/'));
  const audioByPath = new Map();
  audioEntries.forEach((entry, index) => {
    const file = path.join(workDir, `audio_${index}${path.extname(entry.name) || '.m4a'}`);
    fs.writeFileSync(file, entry.data);
    audioByPath.set(entry.name.replace(/^\//, ''), file);
    audioByPath.set('audios/' + entry.name.replace(/^\/?(audios|audio)\//, ''), file);
  });

  const canvas = updatedDraft.canvas_config ?? { width: 720, height: 1280 };
  const totalUs = updatedDraft.duration ?? mapping.reduce((sum, m) => sum + m.durationUs, 0);
  const totalSec = totalUs / 1e6;
  const materials = updatedDraft.materials ?? {};
  const videoTrack = updatedDraft.tracks.find((t) => t.type === 'video' && (t.segments?.length ?? 0) > 0);
  const segments = videoTrack.segments;
  const transitionById = new Map((materials.transitions ?? []).map((t) => [t.id, t]));
  const effectById = new Map((materials.effects ?? []).map((e) => [e.id, e]));
  const videoEffectById = new Map((materials.video_effects ?? []).map((e) => [e.id, e]));
  const textById = new Map((materials.texts ?? []).map((t) => [t.id, t]));
  const audioById = new Map((materials.audios ?? []).map((a) => [a.id, a]));

  const args = [];
  const filters = [];
  const imageExts = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];

  segments.forEach((segment, index) => {
    const file = mediaFiles[index % mediaFiles.length];
    const ext = path.extname(file).toLowerCase();
    if (imageExts.includes(ext)) {
      const srcDur = (segment.source_timerange?.duration ?? segment.target_timerange.duration) / 1e6;
      args.push('-loop', '1', '-t', String(srcDur.toFixed(3)), '-i', file);
    } else {
      args.push('-i', file);
    }
  });

  const audioInputs = [];
  const localSpeedsById = new Map((materials.speeds ?? []).map((s) => [s.id, s]));
  const localFadesById = new Map((materials.audio_fades ?? []).map((f) => [f.id, f]));
  updatedDraft.tracks
    .filter((t) => t.type === 'audio' && Number(t.attribute) !== 1)
    .forEach((track) => {
      for (const segment of track.segments ?? []) {
        const material = audioById.get(segment.material_id);
        if (!material) continue;
        const vol = Number(segment.volume ?? material.volume ?? 1);
        if (!Number.isFinite(vol) || vol <= 0) continue;
        const file = audioByPath.get(material.path) ?? audioByPath.get(String(material.path).replace(/^\//, ''));
        if (!file) continue;
        const speedRef = (segment.extra_material_refs ?? []).map((id) => localSpeedsById.get(id)).find(Boolean);
        const speed = Number(speedRef?.speed ?? segment.speed ?? 1) || 1;
        const fadeRef = (segment.extra_material_refs ?? []).map((id) => localFadesById.get(id)).find(Boolean);
        audioInputs.push({
          file,
          startUs: segment.target_timerange?.start ?? 0,
          durationUs: segment.target_timerange?.duration ?? material.duration ?? totalUs,
          srcStartUs: segment.source_timerange?.start ?? 0,
          srcDurationUs: segment.source_timerange?.duration ?? 0,
          speed,
          fadeInUs: fadeRef?.fade_in_duration ?? 0,
          fadeOutUs: fadeRef?.fade_out_duration ?? 0,
          volume: vol,
        });
      }
    });
  audioInputs.forEach((audio) => args.push('-i', audio.file));

  segments.forEach((segment, index) => {
    const targetSec = segment.target_timerange.duration / 1e6;
    const speed = segment.speed && segment.speed > 0 ? segment.speed : 1;
    const srcStart = (segment.source_timerange?.start ?? 0) / 1e6;
    const srcSec = segment.source_timerange?.duration
      ? segment.source_timerange.duration / 1e6
      : targetSec * speed;
    let chain = `[${index}:v]trim=start=${srcStart.toFixed(3)}:duration=${srcSec.toFixed(3)},setpts=PTS-STARTPTS,settb=1/30`;
    if (Math.abs(speed - 1) > 0.001) chain += `,setpts=PTS/${speed}`;
    chain += `,scale=${canvas.width}:${canvas.height}:force_original_aspect_ratio=increase,` +
      `crop=${canvas.width}:${canvas.height}:(iw-ow)/2:(ih-oh)*0.35,setsar=1`;
    const refs = segment.extra_material_refs ?? [];
    for (const refId of refs) {
      const colorEffect = effectById.get(refId);
      if (colorEffect?.type === 'filter') {
        chain += `,${colorFilterToFfmpeg(colorEffect.name, colorEffect.value)}`;
        break;
      }
    }
    chain += `,format=yuv420p[v${index}]`;
    filters.push(chain);
  });

  let current = 'v0';
  let cumSec = segments[0].target_timerange.duration / 1e6;
  for (let i = 1; i < segments.length; i += 1) {
    const prev = segments[i - 1];
    const transId = (prev.extra_material_refs ?? []).find((id) => transitionById.has(id));
    const trans = transId ? transitionById.get(transId) : null;
    const segSec = segments[i].target_timerange.duration / 1e6;
    if (trans?.duration) {
      const dur = Math.min(trans.duration / 1e6, cumSec * 0.8, segSec * 0.8);
      const offset = Math.max(0, cumSec - dur);
      const out = `x${i}`;
      filters.push(`[${current}][v${i}]xfade=transition=${transitionToFfmpeg(trans.name)}:duration=${dur.toFixed(3)}:offset=${offset.toFixed(3)},settb=1/30[${out}]`);
      current = out;
      cumSec = offset + dur + (segSec - dur);
    } else {
      const out = `c${i}`;
      filters.push(`[${current}][v${i}]concat=n=2:v=1:a=0,settb=1/30[${out}]`);
      current = out;
      cumSec += segSec;
    }
  }

  const effectTrack = updatedDraft.tracks.filter((t) => t.type === 'effect');
  for (const track of effectTrack) {
    for (const segment of track.segments ?? []) {
      const material = videoEffectById.get(segment.material_id);
      if (!material) continue;
      const approx = videoEffectToFfmpeg(material.name);
      if (!approx) continue;
      const start = (segment.target_timerange?.start ?? 0) / 1e6;
      const end = start + (segment.target_timerange?.duration ?? 0) / 1e6;
      const out = `e${current}`;
      filters.push(`[${current}]${approx.filter.replaceAll('PLACE_START', start.toFixed(2)).replaceAll('PLACE_END', end.toFixed(2))}[${out}]`);
      current = out;
    }
  }

  const font = findFont();
  const textSegments = [];
  updatedDraft.tracks
    .filter((t) => t.type === 'sticker')
    .forEach((track) => {
      for (const segment of track.segments ?? []) {
        const material = textById.get(segment.material_id);
        if (!material) continue;
        const parsed = parseTextMaterial(material);
        if (!parsed) continue;
        textSegments.push({ segment, parsed });
      }
    });
  for (const { segment, parsed } of textSegments) {
    const start = (segment.target_timerange?.start ?? 0) / 1e6;
    const end = start + (segment.target_timerange?.duration ?? 0) / 1e6;
    const y = segment.clip?.transform?.y ?? 0.5;
    const scale = segment.clip?.scale?.x ?? 1;
    const fontSize = Math.max(8, Math.round(parsed.size * (segment.clip?.scale?.x ?? 1) || parsed.size * scale));
    const parts = [
      `text='${drawtextEscape(parsed.text)}'`,
      `fontcolor=0x${parsed.color.replace('0x', '')}`,
      `fontsize=${fontSize}`,
      'x=(w-tw)/2',
      `y=(h-th)*${y.toFixed(3)}`,
      `enable='between(t,${start.toFixed(2)},${end.toFixed(2)})'`,
    ];
    if (font) parts.unshift(`fontfile=${font}`);
    if (parsed.shadow) {
      parts.push(`shadowx=${Math.round(parsed.shadow.distance ?? 2)}`, `shadowy=${Math.round(parsed.shadow.distance ?? 2)}`, `shadowcolor=black@${parsed.shadow.alpha ?? 0.5}`);
    }
    const out = `t${current}`;
    filters.push(`[${current}]drawtext=${parts.join(':')}[${out}]`);
    current = out;
  }
  filters.push(`[${current}]null[vout]`);

  const audioFilters = [];
  audioInputs.forEach((audio, index) => {
    const inputIndex = segments.length + index;
    const startMs = Math.max(0, Math.round(audio.startUs / 1000));
    const targetDurSec = Math.max(0, audio.durationUs / 1e6);
    const srcStartSec = Math.max(0, (audio.srcStartUs || 0) / 1e6);
    const speed = Number(audio.speed) > 0 ? Number(audio.speed) : 1;
    const srcDurSec = audio.srcDurationUs > 0 ? audio.srcDurationUs / 1e6 : targetDurSec * speed;
    const chain = [];
    if (srcStartSec > 0 || srcDurSec > 0) {
      const parts = [];
      if (srcStartSec > 0) parts.push(`start=${srcStartSec.toFixed(6)}`);
      if (srcDurSec > 0) parts.push(`duration=${srcDurSec.toFixed(6)}`);
      chain.push(`atrim=${parts.join(':')}`, 'asetpts=PTS-STARTPTS');
    }
    if (Math.abs(speed - 1) > 0.001) {
      let rem = speed;
      while (rem > 2.0) { chain.push('atempo=2.0'); rem /= 2.0; }
      while (rem < 0.5) { chain.push('atempo=0.5'); rem /= 0.5; }
      if (Math.abs(rem - 1) > 0.001) chain.push(`atempo=${rem.toFixed(4)}`);
    }
    if (targetDurSec > 0) chain.push(`atrim=duration=${targetDurSec.toFixed(6)}`, 'asetpts=PTS-STARTPTS');
    const fadeInSec = Math.max(0, (audio.fadeInUs || 0) / 1e6);
    const fadeOutSec = Math.max(0, (audio.fadeOutUs || 0) / 1e6);
    if (fadeInSec > 0.005) chain.push(`afade=t=in:st=0:d=${Math.min(fadeInSec, targetDurSec || fadeInSec).toFixed(4)}`);
    if (fadeOutSec > 0.005 && targetDurSec > 0) {
      const dOut = Math.min(fadeOutSec, targetDurSec);
      chain.push(`afade=t=out:st=${Math.max(0, targetDurSec - dOut).toFixed(4)}:d=${dOut.toFixed(4)}`);
    }
    if (Math.abs(audio.volume - 1) > 0.001) chain.push(`volume=${Number(audio.volume).toFixed(4)}`);
    if (startMs > 0) chain.push(`adelay=${startMs}:all=1`);
    audioFilters.push(`[${inputIndex}:a]${chain.length ? chain.join(',') : 'anull'}[a${index}]`);
  });
  if (audioInputs.length > 0) {
    const labels = audioInputs.map((_, i) => `[a${i}]`).join('');
    audioFilters.push(`${labels}amix=inputs=${audioInputs.length}:duration=longest:normalize=0,alimiter=limit=0.95,apad,atrim=duration=${totalSec.toFixed(4)}[aout]`);
  }

  args.push('-filter_complex', [...filters, ...audioFilters].join(';'), '-map', '[vout]');
  if (audioInputs.length > 0) args.push('-map', '[aout]');
  args.push('-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', '30');
  if (audioInputs.length > 0) args.push('-c:a', 'aac', '-b:a', '192k');
  args.push(output);

  await runFfmpeg(args, options.timeoutMs ?? 600000);

  return {
    output,
    templateId: String(templateId),
    segmentCount,
    mapping,
    durationSec: totalSec,
    canvas,
    transitions: (materials.transitions ?? []).length,
    texts: textSegments.length,
    audioClips: audioInputs.length,
    draft: updatedDraft,
    draftJsonPath: path.join(workDir, 'template.json'),
    workDir,
  };
}

function crc32(buffer) {
  let table = crc32.table;
  if (!table) {
    table = crc32.table = new Int32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let j = 0; j < 8; j += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) crc = table[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (~crc) >>> 0;
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function signVod(sts, host, params, body, method = 'GET') {
  const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  const query = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
  const canonicalQuery = Object.entries(params)
    .map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(String(v))])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const headers = { 'x-amz-date': amzDate, 'x-amz-security-token': sts.session_token };
  const bodyStr = body ? JSON.stringify(body) : '';
  const payloadHash = sha256Hex(bodyStr);
  if (body) headers['x-amz-content-sha256'] = payloadHash;
  const signedHeaders = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaders.map((k) => `${k}:${headers[k]}\n`).join('');
  const canonicalRequest = [method.toUpperCase(), '/', canonicalQuery, canonicalHeaders, signedHeaders.join(';'), payloadHash].join('\n');
  const scope = `${dateStamp}/ap-singapore-1/vod/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  let key = hmacSha256(`AWS4${sts.secret_access_key}`, dateStamp);
  key = hmacSha256(key, 'ap-singapore-1');
  key = hmacSha256(key, 'vod');
  key = hmacSha256(key, 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${sts.access_key_id}/${scope}, SignedHeaders=${signedHeaders.join(';')}, Signature=${signature}`;
  return { headers, url: `https://${host}/?${query}`, bodyStr };
}

async function editApi(pathname, body, session, { fetchImpl = fetch } = {}) {
  const resolvedPath = endpointFor(pathname);
  const { payload } = await request(`${EDIT_API()}${resolvedPath}`, {
    method: 'POST',
    headers: apiHeaders(resolvedPath, { session }),
    body: JSON.stringify(body),
    fetchImpl,
  });
  assertSuccess(payload, `${EDIT_API()}${resolvedPath}`);
  return payload;
}

export async function deleteWorkspaceAssets(session, workspaceId, assetIds, options = {}) {
  const ids = [...new Set((assetIds || []).filter(Boolean).map(String))];
  if (!session || !workspaceId || !ids.length) return null;
  await ensureLiveConfig(options);
  return editApi('/lv/v1/asset/delete', { workspace_id: String(workspaceId), asset_ids: ids }, session, options);
}

export async function getWorkspace(session) {
  await ensureLiveConfig();
  const load = async () => {
    const payload = await editApi('/cc/v1/workspace/get_user_workspaces', { count: 20, cursor: '' }, session);
    return payload.data?.workspace_infos?.[0] ?? null;
  };
  let info = await load();
  if (!info) {
    try {
      const response = await fetch(`${CAPCUT_WEB}/my-edit`, {
        headers: { cookie: session, 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow',
      });
      const html = await response.text();
      const match = /<script id="__GTW_USER_WORKSPACES__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
      if (match) {
        const outer = JSON.parse(match[1]);
        const inner = JSON.parse(outer.__userWorkspaces);
        info = inner?.data?.workspace_infos?.[0] ?? null;
      }
    } catch {}
  }
  if (!info) {
    await sleep(1500);
    info = await load();
  }
  if (!info) throw new CapcutError('Akun tidak punya workspace', { code: 'NO_WORKSPACE' });
  return { workspaceId: String(info.workspace_id), spaceId: String(info.space_id ?? '0'), raw: info };
}

function probeMedia(file) {
  const ext = path.extname(file).toLowerCase();
  const image = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp'].includes(ext);
  let width = 0;
  let height = 0;
  let durationUs = image ? 10800000000 : 0;
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration',
      '-of', 'json', file,
    ], { encoding: 'utf8' });
    const probe = JSON.parse(out);
    width = probe.streams?.[0]?.width ?? 0;
    height = probe.streams?.[0]?.height ?? 0;
    if (!image) {
      const duration = Number(probe.format?.duration);
      if (Number.isFinite(duration) && duration > 0) durationUs = Math.round(duration * 1e6);
    }
  } catch {}
  return { image, width, height, durationUs, size: fs.statSync(file).size };
}

export async function uploadAsset(file, { session, workspaceId, fileType, vodType } = {}) {
  if (!session) throw new CapcutError('Sesi wajib diisi', { code: 'INVALID_INPUT' });
  if (!workspaceId) throw new CapcutError('workspaceId wajib diisi', { code: 'INVALID_INPUT' });
  if (!fs.existsSync(file)) throw new CapcutError(`File tidak ditemukan: ${file}`, { code: 'FILE_NOT_FOUND' });
  const buffer = fs.readFileSync(file);
  const md5 = crypto.createHash('md5').update(buffer).digest('hex');
  const crc = crc32(buffer).toString(16).toLowerCase().padStart(8, '0');
  const ext = path.extname(file).toLowerCase() || (fileType === 'image' ? '.jpg' : '.mp4');
  const type = fileType ?? (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) ? 'image' : 'video');
  const name = path.basename(file);

  const prepare = await editApi('/lv/v1/asset/prepare_upload_cloud', {
    space_id: '0',
    workspace_id: workspaceId,
    md5,
    size: buffer.length,
    file_type: type,
    flags: 0,
    is_web_user: true,
  }, session);
  const data = prepare.data;
  const sts = data.security_token;
  const applyQuery = {
    Action: 'ApplyUploadInner',
    Version: '2020-11-19',
    SpaceName: data.service_id,
    FileSize: buffer.length,
    FileType: vodType ?? type,
    FileName: name,
  };
  const applied = await (await fetch(signVod(sts, data.upload_domain, applyQuery).url, {
    headers: signVod(sts, data.upload_domain, applyQuery).headers,
  })).json();
  const node = applied?.Result?.InnerUploadAddress?.UploadNodes?.[0];
  if (!node) throw new CapcutError('ApplyUploadInner gagal', { code: 'UPLOAD_ERROR', body: applied });
  const store = node.StoreInfos[0];
  const tos = `https://${node.UploadHost}`;
  const encodedUser = encodeURIComponent(String(data.everphoto_user_id));
  const evercloud = {
    'X-Evercloud-Upload-Id': data.upload_id,
    'X-Evercloud-Upload-Md5': md5,
    'X-Evercloud-Upload-Space': data.service_id,
  };
  let response = await fetch(`${tos}/upload/v1/${store.StoreUri}?uploadmode=part&phase=init`, {
    method: 'POST',
    headers: { Authorization: store.Auth, 'X-Storage-U': encodedUser, ...evercloud },
  });
  const uploadId = (await response.json())?.data?.uploadid;
  if (!uploadId) throw new CapcutError('Inisialisasi upload gagal', { code: 'UPLOAD_ERROR' });
  response = await fetch(`${tos}/upload/v1/${store.StoreUri}?uploadid=${uploadId}&part_number=1&phase=transfer`, {
    method: 'POST',
    headers: {
      Authorization: store.Auth,
      'X-Storage-U': encodedUser,
      'Content-CRC32': crc,
      'content-type': 'application/octet-stream',
      'X-Evercloud-Part-Num': '1',
      'X-Evercloud-Part-Size': String(buffer.length),
      'X-Evercloud-Part-Offset': '0',
      ...evercloud,
    },
    body: buffer,
  });
  if (response.status !== 200) throw new CapcutError('Transfer part gagal', { code: 'UPLOAD_ERROR', status: response.status, body: await response.text() });
  response = await fetch(`${tos}/upload/v1/${store.StoreUri}?uploadmode=part&phase=finish&uploadid=${uploadId}&size=${buffer.length}`, {
    method: 'POST',
    headers: { Authorization: store.Auth, 'X-Storage-U': encodedUser, 'content-type': 'application/json', ...evercloud },
    body: `1:${crc}`,
  });
  if (response.status !== 200) throw new CapcutError('Finalisasi upload gagal', { code: 'UPLOAD_ERROR', status: response.status, body: await response.text() });

  const commitBody = { SessionKey: node.SessionKey, Functions: [] };
  const commitSigned = signVod(sts, data.upload_domain, {
    Action: 'CommitUploadInner',
    Version: '2020-11-19',
    SpaceName: data.service_id,
  }, commitBody, 'POST');
  const committed = await (await fetch(commitSigned.url, {
    method: 'POST',
    headers: { ...commitSigned.headers, 'content-type': 'application/json' },
    body: commitSigned.bodyStr,
  })).json();
  const result = committed?.Result?.Results?.[0];
  if (!result) throw new CapcutError('CommitUploadInner gagal', { code: 'UPLOAD_ERROR', body: committed });

  const media = probeMedia(file);
  const vm = result.VideoMeta ?? {};
  const im = result.ImageMeta ?? {};
  const meta = {
    vid: result.Vid ?? null,
    md5,
    size: buffer.length,
    width: vm.Width ?? im.Width ?? media.width,
    height: vm.Height ?? im.Height ?? media.height,
    duration: type === 'image' ? 0 : Math.max(1, Math.round(vm.Duration ?? (media.durationUs / 1e6) ?? 0)),
    bitrate: vm.Bitrate ?? 0,
    format: vm.Format ?? type,
    uri: vm.Uri ?? im.Uri ?? result.Uri,
    file_type: type,
  };
  const asset = {
    size: buffer.length,
    workspace_id: String(workspaceId),
    filename: name,
    upload_id: data.upload_id,
    if_image_async_resize: true,
    file_type: type,
    folder_id: '-1',
    space_id: '0',
    meta: JSON.stringify(meta),
    md5,
    uri: meta.uri,
    width: meta.width,
    height: meta.height,
    duration: meta.duration,
  };
  const created = await editApi('/lv/v1/asset/create_cloud_asset', {
    everphoto_id: data.everphoto_user_id,
    asset,
    is_web_user: true,
  }, session);
  const cloudAsset = created.data?.cloud_asset;
  if (!cloudAsset?.asset_id) throw new CapcutError('create_cloud_asset gagal', { code: 'ASSET_ERROR', body: created });
  return {
    file,
    name,
    md5,
    size: buffer.length,
    ext,
    type,
    path: `/${md5}${ext}`,
    width: meta.width,
    height: meta.height,
    durationUs: media.durationUs,
    assetId: String(cloudAsset.asset_id),
    uri: cloudAsset.uri ?? meta.uri,
    vid: result.Vid ?? cloudAsset.vid ?? null,
    cloudAsset,
  };
}

function buildTemplateMeta(draft, owner) {
  const now = Date.now();
  const canvas = draft.canvas_config ?? { width: 1080, height: 1920 };
  const main = draft.tracks?.find((t) => t.type === 'video' && (t.segments?.length ?? 0) > 0);
  return {
    draft: {
      id: draft.id,
      name: draft.name ?? 'template',
      type: 0,
      duration: draft.duration,
      updateTime: now,
      size: JSON.stringify(draft).length,
      segmentCount: main?.segments?.length ?? 0,
      version: SDK_VERSION_WEB(),
      platformSupport: 'browser',
      isMainTrackEmpty: false,
      isScriptTemplate: false,
      renderIndexTrackMode: false,
      canvasInfo: {
        width: canvas.width,
        height: canvas.height,
        sizeUnit: 'px',
        pageInfoList: [{ width: canvas.width, height: canvas.height, sizeUnit: 'px' }],
      },
      coverUrl: 'cover.jpg',
      cover: 'cover.jpg',
      graphicInfo: { isUseInCn: false, isBatch: false },
    },
    uploadSource: { owner, platform: 'browser', systemVersion: 'node', appVersion: APPVR(), createTime: now },
    createSource: { owner, platform: 'browser', systemVersion: 'node', appVersion: APPVR(), createTime: now },
  };
}

async function saveDraft(draft, assets, workspaceId, session, owner) {
  const packageKey = draft.id;
  const meta = buildTemplateMeta(draft, owner);
  const packageAssets = assets.map((asset) => ({
    md5: asset.md5,
    size: asset.size,
    source_path: asset.path,
    meta: '{"visible":true}',
  }));
  const deviceId = `${Date.now()}${Math.floor(1e5 * Math.random())}`;
  const payload = await editApi('/lv/v1/editor/video_draft/save', {
    workspace_id: workspaceId,
    package_type: 2,
    package_key: packageKey,
    base_package_id: '0',
    template_data: JSON.stringify(draft),
    template_meta: JSON.stringify(meta),
    is_cover_change: false,
    cover_image_content: '',
    package_assets: packageAssets,
    render_mutable_list: [],
    render_segment_list: [],
    device_id: deviceId,
  }, session);
  const packageId = payload.data?.package_id;
  if (!packageId) throw new CapcutError('Gagal menyimpan draft', { code: 'SAVE_ERROR', body: payload });
  return { packageId: String(packageId), draftId: draft.id, packageKey, meta, packageAssets };
}

function cencDecrypt(buffer, keyBase64) {
  const key = Buffer.from(keyBase64, 'base64');
  const u32 = (o) => buffer.readUInt32BE(o);
  const boxAt = (o) => {
    const size = u32(o);
    return { size, type: buffer.toString('latin1', o + 4, o + 8), body: o + 8, end: o + size };
  };
  const children = (o, e) => {
    const list = [];
    let p = o;
    while (p + 8 <= e) {
      const box = boxAt(p);
      if (box.size < 8) break;
      list.push(box);
      p = box.end;
    }
    return list;
  };
  const findBox = (o, e, type) => children(o, e).find((box) => box.type === type);
  const findPath = (o, e, types) => {
    let cursor = { body: o, end: e };
    for (const type of types) {
      const box = findBox(cursor.body, cursor.end, type);
      if (!box) return null;
      cursor = box;
    }
    return cursor;
  };
  const out = Buffer.from(buffer);
  const moov = findBox(0, buffer.length, 'moov');
  if (!moov) return out;
  for (const trak of children(moov.body, moov.end).filter((box) => box.type === 'trak')) {
    const stbl = findPath(trak.body, trak.end, ['mdia', 'minf', 'stbl']);
    if (!stbl) continue;
    const stsd = findBox(stbl.body, stbl.end, 'stsd');
    if (!stsd) continue;
    const entry = boxAt(stsd.body + 8);
    if (!['encv', 'enca'].includes(entry.type)) continue;
    const childStart = entry.body + (entry.type === 'encv' ? 78 : 28);
    const schi = findPath(childStart, entry.end, ['sinf', 'schi']);
    const tenc = schi ? findBox(schi.body, schi.end, 'tenc') : null;
    if (!tenc) continue;
    const version = buffer[tenc.body];
    const base = tenc.body + 4 + (version > 0 ? 3 : 2);
    const ivSize = buffer[base + 1];
    const senc = findBox(stbl.body, stbl.end, 'senc');
    if (!senc) continue;
    const flags = buffer.readUIntBE(senc.body + 1, 3);
    const count = u32(senc.body + 4);
    let cursor = senc.body + 8;
    const infos = [];
    for (let i = 0; i < count; i += 1) {
      const iv = Buffer.from(buffer.subarray(cursor, cursor + ivSize));
      cursor += ivSize;
      let subs = null;
      if (flags & 2) {
        const total = buffer.readUInt16BE(cursor);
        cursor += 2;
        subs = [];
        for (let j = 0; j < total; j += 1) {
          subs.push({ clear: buffer.readUInt16BE(cursor), enc: buffer.readUInt32BE(cursor + 2) });
          cursor += 6;
        }
      }
      infos.push({ iv, subs });
    }
    const stsz = findBox(stbl.body, stbl.end, 'stsz');
    const fixedSize = u32(stsz.body + 4);
    const sampleCount = u32(stsz.body + 8);
    const sizes = [];
    for (let i = 0; i < sampleCount; i += 1) sizes.push(fixedSize === 0 ? u32(stsz.body + 12 + 4 * i) : fixedSize);
    const stco = findBox(stbl.body, stbl.end, 'stco');
    const chunkCount = u32(stco.body + 4);
    const chunkOffsets = [];
    for (let i = 0; i < chunkCount; i += 1) chunkOffsets.push(u32(stco.body + 8 + 4 * i));
    const stsc = findBox(stbl.body, stbl.end, 'stsc');
    const runCount = u32(stsc.body + 4);
    const runs = [];
    for (let i = 0; i < runCount; i += 1) {
      const o = stsc.body + 8 + 12 * i;
      runs.push({ first: u32(o), per: u32(o + 4) });
    }
    const offsets = [];
    let sample = 0;
    for (let chunk = 0; chunk < chunkCount; chunk += 1) {
      let per = runs[0].per;
      for (const run of runs) if (chunk + 1 >= run.first) per = run.per;
      let offset = chunkOffsets[chunk];
      for (let k = 0; k < per && sample < sampleCount; k += 1) {
        offsets[sample] = offset;
        offset += sizes[sample];
        sample += 1;
      }
    }
    for (let i = 0; i < sampleCount; i += 1) {
      const info = infos[i];
      if (!info) continue;
      let decipher;
      try {
        decipher = crypto.createDecipheriv('aes-256-ctr', key, Buffer.concat([info.iv, Buffer.alloc(16 - info.iv.length)]));
      } catch {
        continue;
      }
      const offset = offsets[i];
      if (info.subs?.length) {
        let position = offset;
        for (const sub of info.subs) {
          position += sub.clear;
          if (sub.enc > 0) {
            const decrypted = decipher.update(out.subarray(position, position + sub.enc));
            decrypted.copy(out, position);
            position += sub.enc;
          }
        }
      } else {
        const decrypted = decipher.update(out.subarray(offset, offset + sizes[i]));
        decrypted.copy(out, offset);
      }
    }
  }
  let index = out.indexOf(Buffer.from('encv'));
  if (index >= 0) out.write('avc1', index, 'latin1');
  index = out.indexOf(Buffer.from('enca'));
  if (index >= 0) out.write('mp4a', index, 'latin1');
  return out;
}

async function audioPeak(file) {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', () => resolve(-Infinity));
    child.on('close', () => {
      const match = /max_volume:\s*(-?[\d.]+)\s*dB/.exec(stderr);
      resolve(match ? Number(match[1]) : -Infinity);
    });
  });
}

function templateAudioFiles(draft, entries) {
  const files = new Map();
  const pool = entries.filter((entry) => /^\/?(audio|audios)\//.test(entry.name) && !entry.name.endsWith('/'));
  const used = new Set();
  const audios = draft.materials?.audios ?? [];
  for (const material of audios) {
    const wanted = String(material.path ?? '').replace(/^\/+/, '');
    let match = pool.find((entry) => entry.name.replace(/^\/+/, '') === wanted);
    if (!match) {
      const base = path.basename(wanted);
      match = pool.find((entry) => path.basename(entry.name) === base);
    }
    if (match) {
      files.set(material.id, match);
      used.add(match.name);
    }
  }
  const rest = pool.filter((entry) => !used.has(entry.name));
  for (const material of audios) {
    if (files.has(material.id) || rest.length === 0) continue;
    files.set(material.id, rest.shift());
  }
  return files;
}

function buildAtempoChain(speed) {
  const s = Number(speed);
  if (!Number.isFinite(s) || s <= 0 || Math.abs(s - 1) <= 0.001) return [];
  const out = [];
  let rem = Math.min(16, Math.max(0.125, s));
  while (rem > 2.0) { out.push('atempo=2.0'); rem /= 2.0; }
  while (rem < 0.5) { out.push('atempo=0.5'); rem /= 0.5; }
  if (Math.abs(rem - 1) > 0.001) out.push(`atempo=${rem.toFixed(4)}`);
  return out;
}

async function postProcessCloud(videoFile, draft, entries, output, workDir, options = {}) {
  const fileById = options.needAudio === false ? new Map() : templateAudioFiles(draft, entries);
  const speedsById = new Map((draft.materials?.speeds ?? []).map((item) => [item.id, item]));
  const fadesById = new Map((draft.materials?.audio_fades ?? []).map((item) => [item.id, item]));
  const clips = [];
  for (const track of draft.tracks ?? []) {
    if (track.type !== 'audio') continue;
    if (Number(track.attribute) === 1) continue;
    for (const segment of track.segments ?? []) {
      const entry = fileById.get(segment.material_id);
      if (!entry || !segment.target_timerange) continue;
      const volume = Number(segment.volume ?? 1);
      if (!Number.isFinite(volume) || volume <= 0) continue;
      const file = path.join(workDir, `audio-${clips.length}${path.extname(entry.name) || '.m4a'}`);
      fs.writeFileSync(file, entry.data);
      const refs = Array.isArray(segment.extra_material_refs) ? segment.extra_material_refs : [];
      const speedRef = refs.map((id) => speedsById.get(id)).find(Boolean)
        ?? speedsById.get(segment.speed);
      const speed = Number(speedRef?.speed ?? (typeof segment.speed === 'number' ? segment.speed : 1)) || 1;
      const fadeRef = refs.map((id) => fadesById.get(id)).find(Boolean);
      const targetDurSec = Math.max(0, (segment.target_timerange.duration ?? 0) / 1e6);
      const srcStartSec = Math.max(0, (segment.source_timerange?.start ?? 0) / 1e6);
      const srcDurSec = segment.source_timerange?.duration
        ? Math.max(0, segment.source_timerange.duration / 1e6)
        : (targetDurSec > 0 ? targetDurSec * speed : 0);
      clips.push({
        file,
        startMs: Math.max(0, Math.round((segment.target_timerange.start ?? 0) / 1000)),
        targetDurSec,
        srcStartSec,
        srcDurSec,
        fadeInSec: Math.max(0, (fadeRef?.fade_in_duration ?? 0) / 1e6),
        fadeOutSec: Math.max(0, (fadeRef?.fade_out_duration ?? 0) / 1e6),
        volume,
        speed,
      });
    }
  }
  const videoFilter = options.removeWatermark
    ? `delogo=x=${Math.max(2, Math.round(options.width * 0.003))}:y=${Math.round(options.height * 0.895)}:w=${Math.round(options.width * 0.19)}:h=${Math.round(options.height * 0.05)}`
    : null;
  if (clips.length === 0 && !videoFilter) return { muxed: false, clips: 0, cleaned: false };

  const probed = probeMedia(videoFile);
  const videoDurSec = probed.durationUs > 0
    ? probed.durationUs / 1e6
    : (Number(options.durationUs) > 0 ? Number(options.durationUs) / 1e6 : 0);

  const args = ['-i', videoFile];
  for (const clip of clips) args.push('-i', clip.file);
  const filters = [];
  const labels = [];
  if (options.mixOriginalAudio && clips.length > 0) {
    filters.push('[0:a]anull[aorig]');
    labels.push('[aorig]');
  }
  clips.forEach((clip, index) => {
    const chain = [];
    if (clip.srcStartSec > 0 || clip.srcDurSec > 0) {
      const trimParts = [];
      if (clip.srcStartSec > 0) trimParts.push(`start=${clip.srcStartSec.toFixed(6)}`);
      if (clip.srcDurSec > 0) trimParts.push(`duration=${clip.srcDurSec.toFixed(6)}`);
      chain.push(`atrim=${trimParts.join(':')}`, 'asetpts=PTS-STARTPTS');
    }
    const tempoFilters = buildAtempoChain(clip.speed);
    if (tempoFilters.length) chain.push(...tempoFilters);
    if (clip.targetDurSec > 0) {
      chain.push(`atrim=duration=${clip.targetDurSec.toFixed(6)}`, 'asetpts=PTS-STARTPTS');
    }
    if (clip.fadeInSec > 0.005) {
      const dIn = clip.targetDurSec > 0 ? Math.min(clip.fadeInSec, clip.targetDurSec) : clip.fadeInSec;
      chain.push(`afade=t=in:st=0:d=${dIn.toFixed(4)}`);
    }
    if (clip.fadeOutSec > 0.005 && clip.targetDurSec > 0) {
      const dOut = Math.min(clip.fadeOutSec, clip.targetDurSec);
      const stOut = Math.max(0, clip.targetDurSec - dOut);
      chain.push(`afade=t=out:st=${stOut.toFixed(4)}:d=${dOut.toFixed(4)}`);
    }
    if (Number.isFinite(clip.volume) && Math.abs(clip.volume - 1) > 0.001) {
      chain.push(`volume=${clip.volume.toFixed(4)}`);
    }
    if (clip.startMs > 0) chain.push(`adelay=${clip.startMs}:all=1`);
    filters.push(`[${index + 1}:a]${chain.length ? chain.join(',') : 'anull'}[a${index}]`);
    labels.push(`[a${index}]`);
  });
  if (clips.length > 0) {
    const mixExpr = labels.length > 1
      ? `${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0,alimiter=limit=0.95`
      : `${labels[0]}alimiter=limit=0.95`;
    const padTrim = videoDurSec > 0 ? `,apad,atrim=duration=${videoDurSec.toFixed(4)}` : '';
    filters.push(`${mixExpr}${padTrim}[aout]`);
  }
  if (videoFilter) filters.push(`[0:v]${videoFilter}[vout]`);
  args.push('-filter_complex', filters.join(';'));
  args.push('-map', videoFilter ? '[vout]' : '0:v:0');
  if (clips.length > 0) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '192k');
  else args.push('-map', '0:a?', '-c:a', 'copy');
  if (videoFilter) {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-maxrate', '6M', '-bufsize', '12M', '-pix_fmt', 'yuv420p');
  } else {
    const rawBytes = fs.existsSync(videoFile) ? fs.statSync(videoFile).size : 0;
    if (rawBytes > 14 * 1024 * 1024) {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-maxrate', '6M', '-bufsize', '12M', '-pix_fmt', 'yuv420p');
    } else {
      args.push('-c:v', 'copy');
    }
  }
  args.push('-movflags', '+faststart', output);
  await runFfmpeg(args);
  return { muxed: clips.length > 0, clips: clips.length, cleaned: Boolean(videoFilter) };
}

export function planMediaSlots(draft, entries, mediaFiles) {
  if (!draft || !Array.isArray(draft.tracks)) {
    throw new CapcutError('Draft tidak valid', { code: 'INVALID_DRAFT' });
  }
  if (!Array.isArray(mediaFiles) || mediaFiles.length === 0) {
    throw new CapcutError('Minimal satu file media wajib diisi', { code: 'INVALID_INPUT' });
  }
  const mainTrack = draft.tracks.find((t) => t.type === 'video' && (t.segments?.length ?? 0) > 0);
  if (!mainTrack) throw new CapcutError('Template tidak punya segmen video', { code: 'NO_VIDEO_SEGMENTS' });
  const videoById = new Map((draft.materials?.videos ?? []).map((v) => [v.id, v]));
  const mutableList = Array.isArray(draft.mutable_config?.mutable_materials)
    ? draft.mutable_config.mutable_materials
    : [];
  const mutableById = new Map(mutableList.filter((m) => m?.id).map((m) => [m.id, m]));
  const coverByMaterial = new Map();
  const coverByPath = new Map();
  const zipPaths = new Set();
  const zipNames = new Set();
  for (const entry of entries ?? []) {
    const clean = entry.name.replace(/^\/+/, '');
    const isCover = /(?:^|\/)covers\/([^/]+)\.(?:jpe?g|png|webp)$/i.exec(clean);
    if (isCover) {
      coverByMaterial.set(isCover[1], entry);
      coverByPath.set(clean, entry);
      continue;
    }
    zipPaths.add(clean);
    zipNames.add(path.basename(clean));
  }
  const groups = new Map();
  for (const track of draft.tracks) {
    if (track.type !== 'video') continue;
    for (const segment of track.segments ?? []) {
      const material = videoById.get(segment.material_id);
      const rawPath = String(material?.path ?? '');
      const local = rawPath.startsWith('/');
      const wanted = rawPath.replace(/^\/+/, '');
      const mut = mutableById.get(segment.material_id) || null;
      const packaged = wanted !== '' && (zipPaths.has(wanted) || zipNames.has(path.basename(wanted)));
      if (!mut && !local && packaged) continue;
      const mutCoverPath = String(mut?.cover_path ?? '').replace(/^\/+/, '');
      const cover = (mutCoverPath && coverByPath.get(mutCoverPath))
        || coverByMaterial.get(segment.material_id)
        || null;
      let key;
      if (mut?.relation_video_group) {
        key = `rel:${mut.relation_video_group}`;
      } else if (cover) {
        key = `cover:${crypto.createHash('md5').update(cover.data).digest('hex')}`;
      } else {
        key = `slot:${segment.material_id}`;
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(segment);
    }
  }
  const ordered = [...groups.values()]
    .map((segments) => ({
      segments,
      start: Math.min(...segments.map((segment) => segment.target_timerange?.start ?? 0)),
    }))
    .sort((a, b) => a.start - b.start);
  const plan = [];
  ordered.forEach((group, index) => {
    const media = mediaFiles[index % mediaFiles.length];
    for (const segment of group.segments) plan.push({ segment, media, groupIndex: index });
  });
  return plan;
}

export async function renderCloudTemplate(templateId, mediaFiles, options = {}) {
  await ensureLiveConfig(options);
  const cleanupIds = [];
  let cleanupWorkspaceId = null;
  let result = null;
  let failure = null;
  try {
    result = await renderCloudTemplateInner(templateId, mediaFiles, {
      ...options,
      _registerCleanup: (workspaceId, assetId) => {
        if (workspaceId) cleanupWorkspaceId = String(workspaceId);
        if (assetId) cleanupIds.push(String(assetId));
      },
    });
  } catch (error) {
    failure = error;
  }
  let workspaceCleanup = { attempted: false, deleted: 0, error: null };
  if (options.cleanupWorkspace !== false && cleanupWorkspaceId && cleanupIds.length) {
    workspaceCleanup.attempted = true;
    try {
      await deleteWorkspaceAssets(options.session, cleanupWorkspaceId, cleanupIds, options);
      workspaceCleanup.deleted = [...new Set(cleanupIds)].length;
    } catch (error) {
      workspaceCleanup.error = String(error?.message || error).slice(0, 300);
    }
  }
  if (failure) throw failure;
  return { ...result, workspaceCleanup, configSource: CONFIG.source };
}

async function renderCloudTemplateInner(templateId, mediaFiles, options = {}) {
  const session = options.session;
  if (!session) throw new CapcutError('Sesi wajib diisi untuk cloud render', { code: 'INVALID_INPUT' });
  if (!Array.isArray(mediaFiles) || mediaFiles.length === 0) {
    throw new CapcutError('Minimal satu file media wajib diisi', { code: 'INVALID_INPUT' });
  }
  for (const file of mediaFiles) {
    if (!fs.existsSync(file)) throw new CapcutError(`File tidak ditemukan: ${file}`, { code: 'FILE_NOT_FOUND' });
  }
  const output = options.output ?? path.join(os.tmpdir(), `capcut-cloud-${Date.now()}.mp4`);
  const { workspaceId, spaceId } = await getWorkspace(session);
  options._registerCleanup?.(workspaceId, null);
  const { draft, zip } = await getTemplateDraft(templateId, { session });
  const entries = unzip(zip);
  const updated = JSON.parse(JSON.stringify(draft));
  const audioSource = {
    tracks: updated.tracks.filter((t) => t.type === 'audio'),
    materials: {
      audios: JSON.parse(JSON.stringify(updated.materials?.audios ?? [])),
      speeds: JSON.parse(JSON.stringify(updated.materials?.speeds ?? [])),
      audio_fades: JSON.parse(JSON.stringify(updated.materials?.audio_fades ?? [])),
      audio_effects: JSON.parse(JSON.stringify(updated.materials?.audio_effects ?? [])),
    },
  };
  const videoById = new Map((updated.materials?.videos ?? []).map((v) => [v.id, v]));
  const plan = planMediaSlots(updated, entries, mediaFiles);

  const uploads = [];
  const uploadedByMd5 = new Map();
  for (const file of mediaFiles) {
    const buffer = fs.readFileSync(file);
    const md5 = crypto.createHash('md5').update(buffer).digest('hex');
    if (uploadedByMd5.has(md5)) continue;
    const asset = await uploadAsset(file, { session, workspaceId });
    options._registerCleanup?.(workspaceId, asset.assetId);
    uploadedByMd5.set(md5, asset);
    uploads.push(asset);
  }

  const usedSegments = new Set(plan.map((item) => item.segment.id));
  const attached = new Set();
  for (const track of updated.tracks) {
    if (track.type !== 'video') continue;
    for (const segment of track.segments ?? []) {
      if (usedSegments.has(segment.id)) continue;
      const material = videoById.get(segment.material_id);
      if (!material || attached.has(material.id)) continue;
      const wanted = String(material.path ?? '').replace(/^\/+/, '');
      if (!wanted) continue;
      const entry = entries.find((item) => item.name.replace(/^\/+/, '') === wanted)
        ?? entries.find((item) => path.basename(item.name) === path.basename(wanted));
      if (!entry) continue;
      const md5 = crypto.createHash('md5').update(entry.data).digest('hex');
      let asset = uploadedByMd5.get(md5);
      if (!asset) {
        const ext = path.extname(entry.name) || (material.type === 'photo' ? '.jpg' : '.mp4');
        const tempFile = path.join(os.tmpdir(), `capcut-media-${md5}${ext}`);
        fs.writeFileSync(tempFile, entry.data);
        try {
          asset = await uploadAsset(tempFile, { session, workspaceId });
        } finally {
          fs.rmSync(tempFile, { force: true });
        }
        options._registerCleanup?.(workspaceId, asset.assetId);
        uploadedByMd5.set(md5, asset);
        uploads.push(asset);
      }
      attached.add(material.id);
      material.path = asset.path;
      material.md5 = asset.md5;
      material.size = asset.size;
      material.type = asset.type === 'image' ? 'photo' : 'video';
      material.duration = material.duration || asset.durationUs;
      material.extra_info = JSON.stringify({ md5: asset.md5, size: asset.size });
    }
  }

  const mapping = [];
  for (const { segment, media } of plan) {
    const md5 = crypto.createHash('md5').update(fs.readFileSync(media)).digest('hex');
    const asset = uploadedByMd5.get(md5);
    const material = videoById.get(segment.material_id);
    const origW = Number(material?.width) || 0;
    const origH = Number(material?.height) || 0;
    const targetDurUs = segment.target_timerange?.duration ?? segment.source_timerange?.duration ?? asset.durationUs;
    const origSrcDurUs = segment.source_timerange?.duration || targetDurUs;
    if (material) {
      material.path = asset.path;
      material.md5 = asset.md5;
      material.size = asset.size;
      material.type = asset.type === 'image' ? 'photo' : 'video';
      material.duration = asset.type === 'image' ? 10800000000 : (asset.durationUs || origSrcDurUs);
      material.width = asset.width || material.width;
      material.height = asset.height || material.height;
      material.crop = {
        lower_left_x: 0,
        lower_left_y: 1,
        lower_right_x: 1,
        lower_right_y: 1,
        upper_left_x: 0,
        upper_left_y: 0,
        upper_right_x: 1,
        upper_right_y: 0,
      };
      material.crop_ratio = 'free';
      material.crop_scale = 1;
      material.extra_info = JSON.stringify({ md5: asset.md5, size: asset.size });
    }
    const safeSourceDur = asset.type === 'video' && asset.durationUs > 0
      ? Math.min(origSrcDurUs, asset.durationUs)
      : origSrcDurUs;
    segment.source_timerange = { start: 0, duration: safeSourceDur };
    if (options.fillFrame !== false && asset.type === 'image' && segment.clip?.scale) {
      const box = updated.canvas_config ?? { width: 1080, height: 1920 };
      const imageRatio = (material?.width || asset.width) / (material?.height || asset.height);
      const targetRatio = (origW > 0 && origH > 0) ? (origW / origH) : (box.width / box.height);
      const offset = segment.clip.transform ?? { x: 0, y: 0 };
      if (imageRatio > 0 && targetRatio > 0 && Math.abs(offset.x ?? 0) < 1e-6 && Math.abs(offset.y ?? 0) < 1e-6) {
        const factor = Math.max(imageRatio / targetRatio, targetRatio / imageRatio);
        if (factor > 1.01) {
          segment.clip.scale.x = Number((segment.clip.scale.x * factor).toFixed(4));
          segment.clip.scale.y = Number((segment.clip.scale.y * factor).toFixed(4));
        }
      }
    }
    mapping.push({ segmentId: segment.id, media, assetId: asset.assetId, durationUs: targetDurUs });
  }

  if (options.keepTemplateAudio !== true) {
    updated.tracks = updated.tracks.filter((t) => t.type !== 'audio');
    for (const key of ['audios', 'audio_effects', 'audio_fades', 'audio_balances', 'beats']) {
      if (Array.isArray(updated.materials?.[key])) updated.materials[key] = [];
    }
  }
  if (options.stripExtras === true) {
    updated.tracks = updated.tracks.filter((t) => t.type === 'video');
    const keep = new Set(['videos']);
    for (const key of Object.keys(updated.materials ?? {})) {
      if (!keep.has(key)) updated.materials[key] = [];
    }
  }
  for (const [key, list] of Object.entries(updated.materials ?? {})) {
    if (key === 'videos' || !Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item.path === 'string' && item.path.startsWith('/')) item.path = '';
    }
  }
  updated.id = crypto.randomUUID();
  const uid = options.uid ?? (await accountInfo(session)).userId;
  const saved = await saveDraft(updated, uploads, workspaceId, session, String(uid));
  options._registerCleanup?.(workspaceId, saved.packageId);
  const canvas = updated.canvas_config ?? { width: 720, height: 1280 };
  const durationSec = Math.max(1, Math.round(updated.duration / 1e6));
  const resolvedDefinition = resolveDefinition(options.definition, canvas.width, canvas.height);
  if (!resolvedDefinition) {
    throw new CapcutError(
      `Definisi export ${options.definition} tidak tersedia. Pilihan: ${exportSettings(canvas.width, canvas.height).map((item) => item.label).join(', ')}`,
      { code: 'INVALID_DEFINITION' }
    );
  }
  const definition = resolvedDefinition.definition;
  const exportWidth = Number(options.exportWidth) || resolvedDefinition.width || canvas.width;
  const exportHeight = Number(options.exportHeight) || resolvedDefinition.height || canvas.height;
  const body = {
    app_version: APPVR(),
    sdk_version: SDK_VERSION_RENDER,
    type: 0,
    region: options.region ?? 'DE',
    app_id: Number(AID()),
    width: exportWidth,
    height: exportHeight,
    fps: updated.fps ?? 30,
    format: 'mp4',
    quality: 1,
    definition,
    duration: durationSec,
    video_name: options.videoName ?? `capcut_${Date.now()}`,
    draft_id: updated.id,
    package_id: saved.packageId,
    video_id: crypto.randomUUID(),
    uid,
    submit_id: `${Date.now()}_${Math.random()}`,
    extra: JSON.stringify({
      filmGeneratedBy: updated.id,
      uploadSource: { owner: uid, platform: 'browser', systemVersion: 'node', appVersion: APPVR(), createTime: Date.now() },
      packageType: 0,
      packageTransferedFrom: 0,
      packageScriptInfo: {},
      packageSmartToolsInfo: {},
      templateId: '',
      videoTypeList: '',
    }),
    is_unify_task: false,
    custom_info: JSON.stringify({ user: { user_unique_id: String(uid), user_id: String(uid), user_is_login: true }, header: { app_id: Number(AID()), app_version: APPVR(), platform: 'web', language: 'en-US', region: options.region ?? 'DE' } }),
    from_workspace_id: workspaceId,
    to_workspace_id: workspaceId,
    force_export: false,
    local_path_to_md5: {},
    extra_render_config: JSON.stringify({
      global_setting: { enable_rtl_text_render: true, directionLevel: 0, effectAbBoolConfig: {}, effectAbIntConfig: {}, effectAbFloatConfig: {}, effectAbStringConfig: {} },
    }),
    cc_web_version: 1,
    enable_cover: false,
    cover_image_file_id: '',
    cover_draft_file_id: '',
  };
  let created = null;
  let taskId = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    created = await editApi('/lv/v1/render_task/create', body, session);
    taskId = created.data?.task_id;
    if (taskId && String(taskId) !== '0') break;
    if (!created.data?.miss_materials) break;
    await sleep(5000);
  }
  if (!taskId || String(taskId) === '0') {
    throw new CapcutError('Gagal membuat render task', { code: 'RENDER_CREATE_ERROR', body: created });
  }

  const deadline = Date.now() + (options.timeoutMs ?? 600000);
  let task = null;
  while (Date.now() < deadline) {
    await sleep(options.intervalMs ?? 3500);
    const polled = await editApi('/lv/v1/render_task/batch_get', {
      task_ids: [String(taskId)],
      need_task_info: true,
      need_media_info: true,
    }, session);
    task = polled.data?.render_task?.[String(taskId)] ?? null;
    if (task && Number(task.status) !== 0) break;
  }
  if (!task) throw new CapcutError('Render task tidak ditemukan', { code: 'RENDER_TIMEOUT' });
  if (Number(task.status) !== 1) {
    throw new CapcutError(`Render gagal: ${task.render_ret_code ?? task.task_err_code ?? task.status}`, {
      code: 'RENDER_ERROR',
      body: task,
    });
  }
  const videoMeta = task.render_task_media_meta?.VideoMeta;
  const downloadUrl = videoMeta?.Asset?.AssetMeta?.DownLoadUrl
    ?? videoMeta?.VideoInfo?.find((v) => v.Type === 'origin')?.PrimaryUrl
    ?? videoMeta?.VideoInfo?.find((v) => v.PrimaryUrl)?.PrimaryUrl
    ?? task.video_url;
  if (!downloadUrl) throw new CapcutError('URL hasil render tidak ditemukan', { code: 'NO_RENDER_URL', body: task });
  const response = await fetch(downloadUrl, { headers: { 'user-agent': UA } });
  if (!response.ok) throw new CapcutError('Gagal mengunduh hasil render', { code: 'DOWNLOAD_ERROR', status: response.status, url: downloadUrl });
  let buffer = Buffer.from(await response.arrayBuffer());
  let decrypted = false;
  const key = videoMeta?.Asset?.AssetMeta?.Key;
  if (key && buffer.includes(Buffer.from('encv'))) {
    buffer = cencDecrypt(buffer, key);
    decrypted = true;
  }
  fs.writeFileSync(output, buffer);
  let audioMuxed = false;
  let audioClips = 0;
  let watermarkRemoved = false;
  const videoMute = Boolean(updated.config?.video_mute);
  const hasTemplateAudio = options.keepTemplateAudio !== true
    && audioSource.tracks.some((t) => Number(t.attribute) !== 1 && (t.segments ?? []).length > 0);
  if (!decrypted) {
    const peak = await audioPeak(output);
    const cloudHasAudio = Number.isFinite(peak) && peak >= -50;
    const needAudio = options.muxAudio !== false && (hasTemplateAudio || !cloudHasAudio);
    const mixOriginalAudio = cloudHasAudio && !videoMute && hasTemplateAudio;
    const removeWatermark = options.removeWatermark === true;
    if (needAudio || removeWatermark) {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-post-'));
      const merged = path.join(workDir, 'merged.mp4');
      try {
        const result = await postProcessCloud(output, audioSource, entries, merged, workDir, {
          needAudio,
          mixOriginalAudio,
          removeWatermark,
          width: canvas.width,
          height: canvas.height,
          durationUs: updated.duration,
        });
        if (fs.existsSync(merged) && fs.statSync(merged).size > 0) {
          fs.copyFileSync(merged, output);
          audioMuxed = result.muxed;
          audioClips = result.clips;
          watermarkRemoved = result.cleaned;
        }
      } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
      }
    }
  } else if (options.removeWatermark === true) {
    // CENC-decrypted downloads skip the post-processing above, so run a
    // delogo-only pass to remove the bottom-left CapCut watermark.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-post-'));
    const merged = path.join(workDir, 'merged.mp4');
    try {
      const result = await postProcessCloud(output, audioSource, entries, merged, workDir, {
        needAudio: false,
        mixOriginalAudio: false,
        removeWatermark: true,
        width: canvas.width,
        height: canvas.height,
        durationUs: updated.duration,
      });
      if (fs.existsSync(merged) && fs.statSync(merged).size > 0) {
        fs.copyFileSync(merged, output);
        watermarkRemoved = result.cleaned;
      }
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
  }
  return {
    output,
    audioMuxed,
    audioClips,
    watermarkRemoved,
    templateId: String(templateId),
    taskId: String(taskId),
    fileId: String(task.file_id ?? ''),
    size: buffer.length,
    durationSec,
    canvas,
    definition,
    decrypted,
    segmentCount: mapping.length,
    mapping,
    uploads: uploads.map((a) => ({ name: a.name, md5: a.md5, size: a.size, type: a.type, assetId: a.assetId, path: a.path })),
    workspace: { workspaceId, spaceId },
    packageId: saved.packageId,
    task,
  };
}

export default {
  CapcutError,
  xor5hex,
  webSign,
  parseConfigHtml,
  scanBundle,
  discoverCapcutConfig,
  ensureLiveConfig,
  getCurrentConfig,
  normalizeDefinitions,
  definitionFor,
  exportSettings,
  resolveDefinition,
  getExportSettings,
  parseCapcutSessionCookie,
  deleteWorkspaceAssets,
  sendCode,
  register,
  login,
  accountInfo,
  createTempInbox,
  waitForCode,
  registerWithTempMail,
  normalizeUser,
  normalizeTemplate,
  searchTemplates,
  getTemplate,
  fetchTemplateDetail,
  downloadTemplate,
  unzip,
  parseTemplateZip,
  getTemplateDraft,
  useTemplate,
  applyMediaToDraft,
  renderTemplate,
  getWorkspace,
  uploadAsset,
  planMediaSlots,
  renderCloudTemplate,
};
