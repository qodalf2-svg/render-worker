import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import capcut from './capcut.mjs';

const WORKDIR = '/tmp/job';
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv', '.m4v']);

function ensureEven(n, fallback) {
  const v = Math.round(Number(n) || fallback);
  return v > 16 ? (v % 2 === 0 ? v : v - 1) : fallback;
}

function fitWithinMaxDim(w, h, maxSide = 1920) {
  let nw = Number(w) || 0;
  let nh = Number(h) || 0;
  if (!nw || !nh) return { w: 0, h: 0 };
  const scale = Math.min(1, maxSide / Math.max(nw, nh));
  nw = ensureEven(nw * scale, 1080);
  nh = ensureEven(nh * scale, 1920);
  return { w: nw, h: nh };
}

function probeVideoSimple(file) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration',
      '-of', 'json',
      file,
    ], { encoding: 'utf8' });
    const parsed = JSON.parse(out);
    const width = Number(parsed.streams?.[0]?.width) || 0;
    const height = Number(parsed.streams?.[0]?.height) || 0;
    const duration = Number(parsed.format?.duration) || 0;
    return { width, height, duration };
  } catch {
    return { width: 0, height: 0, duration: 0 };
  }
}

function buildSlotSpecs(draft, entries, absMedia, fallbackW, fallbackH) {
  const specs = new Map();
  try {
    const plan = capcut.planMediaSlots(draft, entries, absMedia);
    const videoById = new Map((draft.materials?.videos ?? []).map((v) => [v.id, v]));
    for (const { segment, media } of plan) {
      const mat = videoById.get(segment.material_id);
      let rawW = Number(mat?.width) || fallbackW;
      let rawH = Number(mat?.height) || fallbackH;
      const crop = mat?.crop;
      if (crop && typeof crop === 'object') {
        const cw = Math.abs((crop.lower_right_x ?? 1) - (crop.lower_left_x ?? 0));
        const ch = Math.abs((crop.lower_left_y ?? 1) - (crop.upper_left_y ?? 0));
        if (cw > 0.05 && cw <= 1.001 && ch > 0.05 && ch <= 1.001) {
          rawW *= cw;
          rawH *= ch;
        }
      }
      const { w, h } = fitWithinMaxDim(rawW, rawH, 1920);
      const neededSec = Math.max(
        0,
        ((segment.source_timerange?.duration ?? segment.target_timerange?.duration ?? 0) / 1e6),
      );
      const prev = specs.get(media);
      if (!prev) {
        specs.set(media, { w: w || fallbackW, h: h || fallbackH, maxNeededSec: neededSec });
      } else {
        prev.maxNeededSec = Math.max(prev.maxNeededSec, neededSec);
      }
    }
  } catch (e) {
    console.log(`[capcut-worker] Slot spec inspect skipped: ${e.message}`);
  }
  return specs;
}

function autoCropMediaForSlots(files, slotSpecs, fallbackW, fallbackH) {
  const fbW = ensureEven(fallbackW, 0);
  const fbH = ensureEven(fallbackH, 0);
  const outFiles = [];
  let croppedAny = false;

  for (let i = 0; i < files.length; i += 1) {
    const src = files[i];
    const ext = path.extname(src).toLowerCase();
    const spec = slotSpecs.get(src) || { w: fbW, h: fbH, maxNeededSec: 0 };
    const w = ensureEven(spec.w || fbW, 0);
    const h = ensureEven(spec.h || fbH, 0);

    if (!w || !h) {
      outFiles.push(src);
      continue;
    }

    if (IMAGE_EXTS.has(ext)) {
      const dst = path.join(WORKDIR, `cropped_${i}.jpg`);
      // Portrait-safe crop: center horizontally, slightly upper-center vertically (0.35) to preserve faces
      const vf = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}:(iw-ow)/2:(ih-oh)*0.35,setsar=1`;
      const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', src, '-vf', vf, '-frames:v', '1', '-q:v', '2', dst], {
        stdio: 'inherit',
      });
      if (r.status === 0 && fs.existsSync(dst) && fs.statSync(dst).size > 0) {
        console.log(`[capcut-worker] Auto-cropped image ${path.basename(src)} -> ${w}x${h}`);
        outFiles.push(dst);
        croppedAny = true;
      } else {
        console.log(`[capcut-worker] Auto-crop skipped for ${path.basename(src)}, using original`);
        outFiles.push(src);
      }
      continue;
    }

    if (VIDEO_EXTS.has(ext)) {
      const info = probeVideoSimple(src);
      const srcRatio = (info.width && info.height) ? info.width / info.height : 0;
      const dstRatio = w / h;
      const ratioMismatch = srcRatio > 0 && Math.abs(srcRatio - dstRatio) / dstRatio > 0.03;
      const tooShort = spec.maxNeededSec > 0 && info.duration > 0 && info.duration + 0.1 < spec.maxNeededSec;

      if (!ratioMismatch && !tooShort) {
        outFiles.push(src);
        continue;
      }

      const dst = path.join(WORKDIR, `cropped_${i}.mp4`);
      const ffArgs = ['-y', '-v', 'error'];
      if (tooShort) ffArgs.push('-stream_loop', '-1');
      ffArgs.push('-i', src);
      if (tooShort) ffArgs.push('-t', (spec.maxNeededSec + 0.5).toFixed(3));
      const vf = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}:(iw-ow)/2:(ih-oh)*0.35,setsar=1`;
      ffArgs.push('-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', dst);
      const r = spawnSync('ffmpeg', ffArgs, { stdio: 'inherit' });
      if (r.status === 0 && fs.existsSync(dst) && fs.statSync(dst).size > 0) {
        console.log(`[capcut-worker] Auto-fitted video ${path.basename(src)} -> ${w}x${h}${tooShort ? ` (looped to ${(spec.maxNeededSec + 0.5).toFixed(1)}s)` : ''}`);
        outFiles.push(dst);
        croppedAny = true;
      } else {
        console.log(`[capcut-worker] Video fit skipped for ${path.basename(src)}, using original`);
        outFiles.push(src);
      }
      continue;
    }

    outFiles.push(src);
  }

  return { files: outFiles, croppedAny };
}

async function resolveSession(needSession, cfgUid) {
  const envSession = (process.env.CAPCUT_SESSION || '').trim();
  if (envSession) {
    try {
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
  let absMedia = mediaFiles.map((f) => (path.isAbsolute(f) ? f : path.join(WORKDIR, f)));
  if (!absMedia.length) throw new Error('Tidak ada file media untuk dirender');
  for (const f of absMedia) {
    if (!fs.existsSync(f)) throw new Error(`File media tidak ditemukan di runner: ${f}`);
  }

  console.log(`[capcut-worker] templateId=${templateId} engine=${engine} mediaCount=${absMedia.length} out=${outputName}`);

  const { session, uid } = await resolveSession(engine === 'cloud', cfg.uid || null);

  let targetW = Number(cfg.canvasWidth) || 0;
  let targetH = Number(cfg.canvasHeight) || 0;
  let autoCropped = false;

  if (cfg.autoCrop !== false) {
    let slotSpecs = new Map();
    try {
      const parsed = await capcut.getTemplateDraft(templateId, { session });
      const entries = capcut.unzip(parsed.zip);
      if (!targetW) targetW = Number(parsed.draft?.canvas_config?.width) || 0;
      if (!targetH) targetH = Number(parsed.draft?.canvas_config?.height) || 0;
      slotSpecs = buildSlotSpecs(parsed.draft, entries, absMedia, targetW, targetH);
    } catch (e) {
      console.log(`[capcut-worker] Could not inspect draft before crop: ${e.message}`);
    }
    const fitted = autoCropMediaForSlots(absMedia, slotSpecs, targetW, targetH);
    absMedia = fitted.files;
    autoCropped = fitted.croppedAny;
  }

  let meta = {};

  if (engine === 'cloud') {
    const opts = {
      session,
      uid: uid || undefined,
      output: outputPath,
      definition: cfg.definition ?? null,
      exportWidth: Number(cfg.exportWidth) || 0,
      exportHeight: Number(cfg.exportHeight) || 0,
      cleanupWorkspace: cfg.cleanupWorkspace !== false,
      fillFrame: cfg.fillFrame !== false,
      muxAudio: cfg.muxAudio !== false,
      removeWatermark: Boolean(cfg.removeWatermark),
      timeoutMs: Number(cfg.timeoutMs) || 12 * 60 * 1000,
    };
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
      workspaceCleanup: res.workspaceCleanup ?? null,
      configSource: res.configSource ?? null,
      autoCropped,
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
      canvas: res.canvas || (targetW && targetH ? { width: targetW, height: targetH } : null),
      segmentCount: res.segmentCount,
      audioMuxed: Boolean(res.audioMuxed ?? true),
      autoCropped,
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
