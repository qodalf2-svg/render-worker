import fs from 'node:fs';
import path from 'node:path';
import capcut from './capcut.mjs';

const WORKDIR = '/tmp/job';

async function resolveSession(needSession, cfgUid) {
  const envSession = (process.env.CAPCUT_SESSION || '').trim();
  if (envSession) {
    try {
      // Validate directly against edit-api-sg (works from US GitHub runners without hitting US-routed www.capcut.com)
      const ws = await capcut.getWorkspace(envSession);
      const resolvedUid = cfgUid || ws.raw?.owner_id || ws.raw?.creator_id || ws.workspaceId;
      console.log(`[capcut-worker] Using secret SG session (workspaceId=${ws.workspaceId}, uid=${resolvedUid})`);
      return { session: envSession, uid: String(resolvedUid) };
    } catch (e) {
      console.log(`[capcut-worker] Secret session invalid/expired (${e.message}), falling back to temp mail...`);
    }
  }
  if (!needSession) return { session: null, uid: cfgUid || null };

  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      console.log(`[capcut-worker] Registering fresh temp-mail CapCut account (attempt ${attempt})...`);
      const reg = await capcut.registerWithTempMail();
      if (!reg?.session) throw new Error('Registration returned empty session');
      console.log(`[capcut-worker] Temp account ready (userId=${reg.user?.userId || 'unknown'})`);
      return { session: reg.session, uid: String(reg.user?.userId || '') };
    } catch (e) {
      lastErr = e;
      console.error(`[capcut-worker] Temp register attempt ${attempt} failed: ${e.message}`);
      if (attempt < 2) await new Promise((r) => setTimeout(r, 3000));
    }
  }
  throw lastErr || new Error('Gagal membuat akun sementara CapCut');
}

async function main() {
  const startedAt = Date.now();
  const payloadB64 = process.env.PAYLOAD_B64 || '';
  if (!payloadB64) throw new Error('PAYLOAD_B64 kosong');
  const cfg = JSON.parse(Buffer.from(payloadB64, 'base64').toString('utf8'));

  const templateId = String(cfg.templateId || '').trim();
  if (!templateId) throw new Error('templateId wajib diisi');

  const engine = (cfg.engine || 'cloud').toLowerCase() === 'local' ? 'local' : 'cloud';
  const outputName = path.basename(process.env.OUTPUT_NAME || cfg.outputName || 'output.mp4');
  const outputPath = path.join(WORKDIR, outputName);

  let mediaFiles = Array.isArray(cfg.mediaFiles) ? cfg.mediaFiles : [];
  if (!mediaFiles.length) {
    mediaFiles = fs.readdirSync(WORKDIR)
      .filter((f) => /^media_\d+\./i.test(f))
      .sort((a, b) => {
        const na = Number(a.match(/^media_(\d+)/i)?.[1] || 0);
        const nb = Number(b.match(/^media_(\d+)/i)?.[1] || 0);
        return na - nb;
      });
  }
  const absMedia = mediaFiles.map((f) => (path.isAbsolute(f) ? f : path.join(WORKDIR, f)));
  if (!absMedia.length) throw new Error('Tidak ada file media untuk dirender');
  for (const f of absMedia) {
    if (!fs.existsSync(f)) throw new Error(`File media tidak ditemukan di runner: ${f}`);
  }

  console.log(`[capcut-worker] templateId=${templateId} engine=${engine} mediaCount=${absMedia.length} out=${outputName}`);

  const { session, uid } = await resolveSession(engine === 'cloud', cfg.uid || null);
  let meta = {};

  if (engine === 'cloud') {
    const opts = {
      session,
      uid: uid || undefined,
      output: outputPath,
      fillFrame: cfg.fillFrame !== false,
      muxAudio: cfg.muxAudio !== false,
      removeWatermark: Boolean(cfg.removeWatermark),
      timeoutMs: Number(cfg.timeoutMs) || 12 * 60 * 1000,
    };
    if (cfg.definition) opts.definition = cfg.definition;
    if (cfg.region) opts.region = cfg.region;

    const res = await capcut.renderCloudTemplate(templateId, absMedia, opts);
    meta = {
      ok: true,
      engine: 'cloud',
      templateId: res.templateId,
      taskId: res.taskId,
      durationSec: res.durationSec,
      canvas: res.canvas,
      definition: res.definition,
      segmentCount: res.segmentCount,
      audioMuxed: res.audioMuxed,
      audioClips: res.audioClips,
      watermarkRemoved: res.watermarkRemoved,
      size: fs.statSync(outputPath).size,
      elapsedMs: Date.now() - startedAt,
    };
  } else {
    const res = await capcut.renderTemplate(templateId, absMedia, {
      session,
      output: outputPath,
      timeoutMs: Number(cfg.timeoutMs) || 12 * 60 * 1000,
    });
    meta = {
      ok: true,
      engine: 'local',
      templateId: String(templateId),
      durationSec: res.durationSec,
      canvas: res.canvas || null,
      segmentCount: res.segmentCount,
      audioMuxed: Boolean(res.audioMuxed ?? true),
      size: fs.statSync(outputPath).size,
      elapsedMs: Date.now() - startedAt,
    };
  }

  fs.writeFileSync(path.join(WORKDIR, 'render_meta.json'), JSON.stringify(meta, null, 2));
  console.log(`__CAPCUT_RESULT__=${JSON.stringify(meta)}`);
}

main().catch((err) => {
  console.error('[capcut-worker] FAILED:', err?.code ? `[${err.code}] ${err.message}` : (err?.message || err));
  if (err?.body) {
    try {
      const s = typeof err.body === 'string' ? err.body : JSON.stringify(err.body);
      console.error('[capcut-worker] body:', s.slice(0, 600));
    } catch {}
  }
  process.exit(1);
});
