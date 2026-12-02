// Cutout Studio: cuts parts out of photos with their REAL pixels. Runs offline on this PC (SlimSAM through Transformers.js + sharp).
// - Never edits, moves or redraws an original photo. The mask is only used as transparency.
// - Files: sorted/studio.json + sorted/_studio/. Every render has its own files and starts unapproved.
// - A cutout is only shown when that exact render is approved AND the photo is unchanged (same SHA-256).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const STUDIO_DIR = '_studio';
export const PIXEL_CHECK_NOTE = 'This does not check for missing parts or cutout quality.';
const MODEL = 'Xenova/slimsam-77-uniform';
const WORK_MAX = 2048;       // longest side of the image you click and paint on
const MAX_EMBEDDINGS = 2;    // photos kept in memory for fast clicks
const CANVAS = 1000;
const MASK_RGB = [34, 197, 94];

/** True for "_studio" in any form Windows or the app could turn into that folder. */
export function isReservedCategory(name) {
  const clean = String(name ?? '').trim().replace(/^\.+/, '').replace(/[. ]+$/, '');
  return clean.toLowerCase() === STUDIO_DIR;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const newId = () => `${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// ---------- pure image helpers (exported for tests) ----------

/** Removes separate pieces smaller than maxPx (never the biggest one). Never fills a hole. */
export function removeLooseSpecks(mask, w, h, maxPx) {
  const n = w * h;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  const sizes = [0];
  for (let i = 0; i < n; i++) {
    if (mask[i] < 128 || labels[i]) continue;
    const label = sizes.length;
    let head = 0, tail = 0;
    queue[tail++] = i;
    labels[i] = label;
    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % w, cy = (cur - cx) / w;
      for (let y = Math.max(0, cy - 1); y <= Math.min(h - 1, cy + 1); y++) {
        for (let x = Math.max(0, cx - 1); x <= Math.min(w - 1, cx + 1); x++) {
          const k = y * w + x;
          if (mask[k] >= 128 && !labels[k]) { labels[k] = label; queue[tail++] = k; }
        }
      }
    }
    sizes.push(tail);
  }
  let biggest = 0;
  for (let l = 1; l < sizes.length; l++) if (sizes[l] > (sizes[biggest] || 0)) biggest = l;
  const drop = sizes.map((size, l) => l > 0 && l !== biggest && size < maxPx);
  const out = Uint8Array.from(mask, (v, i) => (drop[labels[i]] ? 0 : v));
  return { mask: out, removed: drop.filter(Boolean).length };
}

/** Smallest box that holds every pixel with alpha > 0 (never uses sharp.trim(), which can cut into the part). */
export function alphaBox(rgba, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0, i = 3; y < h; y++) {
    for (let x = 0; x < w; x++, i += 4) {
      if (!rgba[i]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? null : { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

export async function rotateAndCrop(sharp, rgba, w, h, deg) {
  let img = sharp(rgba, { raw: { width: w, height: h, channels: 4 } });
  if (deg) img = img.rotate(deg, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const box = alphaBox(data, info.width, info.height);
  if (!box) throw new HttpError(400, 'The mask is empty. Choose a mask or paint the part first.');
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).extract(box).png().toBuffer();
}

/** Decodes the photo bytes and the saved cutout again and compares every fully opaque pixel. */
export async function checkPixels(sharp, sourceBytes, cutoutFile) {
  const a = await sharp(sourceBytes).rotate().toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const b = await sharp(cutoutFile).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const sameSize = a.info.width === b.info.width && a.info.height === b.info.height;
  let opaque = 0, mismatches = 0;
  if (sameSize) {
    for (let i = 0, n = a.info.width * a.info.height; i < n; i++) {
      if (b.data[i * 4 + 3] !== 255) continue;
      opaque++;
      if (a.data[i * 3] !== b.data[i * 4] || a.data[i * 3 + 1] !== b.data[i * 4 + 1] || a.data[i * 3 + 2] !== b.data[i * 4 + 2]) mismatches++;
    }
  }
  return { ok: sameSize && opaque > 0 && mismatches === 0, opaque, mismatches, note: PIXEL_CHECK_NOTE };
}

// ---------- studio ----------

export function createStudio({ outDir, modelsDir, port, readResults }) {
  const stateFile = path.join(outDir, 'studio.json');
  const studioDir = path.join(outDir, STUDIO_DIR);
  const checksDir = path.join(os.tmpdir(), 'mechatronics-studio-checks', String(port));
  const clearDir = path.join(os.tmpdir(), 'mechatronics-clear-cutouts'); // only a cache, safe to delete
  let clearQueue = Promise.resolve();     // one at a time, because full-size photos use a lot of memory
  let renderBusy = false;
  let activeRender = null;                // { id, key, renderId } while render() is running
  const openSessions = new Map();         // sessionId -> { id, renderId } for open editor windows
  let sharpLib = null;
  let sam = null;
  let samQueue = Promise.resolve();       // one model job at a time, so a photo in use is never freed
  const embeddings = new Map();
  const workImages = new Map();

  const getSharp = async () => (sharpLib ??= (await import('sharp')).default);

  // Reading for display: a broken file means "show originals". Reading to save: stop, so approvals are never wiped.
  function readState({ forSave = false } = {}) {
    let raw;
    try { raw = fs.readFileSync(stateFile, 'utf8'); }
    catch (err) {
      if (err.code === 'ENOENT' || !forSave) return {};
      throw new HttpError(500, `studio.json can't be read (${err.code}), so nothing was saved.`);
    }
    try {
      const data = JSON.parse(raw);
      if (isObj(data)) return data;
    } catch { /* handled below */ }
    if (forSave) throw new HttpError(500, 'studio.json is damaged, so nothing was saved. Fix or rename that file first.');
    return {};
  }
  function writeAtomic(file, data) {
    const tmp = `${file}.${newId()}.tmp`;
    try {
      fs.writeFileSync(tmp, data);
      fs.renameSync(tmp, file);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
  }
  /** Reads studio.json again, changes one photo's entry and saves it. No awaits, so requests can't overlap here. */
  function updateEntry(id, change) {
    const state = readState({ forSave: true });
    const entry = isObj(state[id]) ? state[id] : {};
    const result = change(entry);
    entry.updatedAt = new Date().toISOString();
    Object.defineProperty(state, id, { value: entry, enumerable: true, configurable: true, writable: true });
    writeAtomic(stateFile, JSON.stringify(state, null, 2));
    return result;
  }
  const entryOf = (state, id) => (Object.hasOwn(state, id) && isObj(state[id]) ? state[id] : {});

  const keyOf = (id) => sha256(id).slice(0, 12);
  const inStudio = (name) => path.join(studioDir, path.basename(String(name)));
  const removeStudioFiles = (...names) => {
    for (const n of names) if (n) { try { fs.rmSync(inStudio(n), { force: true }); } catch { /* try again next time */ } }
  };

  /** The photo is always results[id].placed inside outDir. Ids and browser input are never used as file paths. */
  function placedPath(id, results = readResults()) {
    const r = typeof id === 'string' && Object.hasOwn(results, id) ? results[id] : null;
    if (!r?.placed) throw new HttpError(404, 'Photo not found');
    const abs = path.resolve(outDir, r.placed);
    const parts = path.relative(outDir, abs).split(path.sep);
    if (!abs.startsWith(path.resolve(outDir) + path.sep) || isReservedCategory(parts[0])) throw new HttpError(403, 'Photo path is not allowed');
    if (!fs.existsSync(abs)) throw new HttpError(404, 'The photo file is missing');
    return abs;
  }
  function readSource(id) {
    const abs = placedPath(id);
    const bytes = fs.readFileSync(abs);
    return { abs, bytes, hash: sha256(bytes) };
  }

  // Decoding a 12 MP photo is slow, so the last few are kept. The key is the photo's own SHA-256.
  function workImage(src) {
    let item = workImages.get(src.hash);
    if (!item) {
      item = (async () => {
        const sharp = await getSharp();
        const { autoOrient } = await sharp(src.bytes).metadata();
        const { data, info } = await sharp(src.bytes).rotate().toColourspace('srgb').removeAlpha()
          .resize(WORK_MAX, WORK_MAX, { fit: 'inside', withoutEnlargement: true })
          .png({ compressionLevel: 3 }).toBuffer({ resolveWithObject: true });
        return { data, W: autoOrient.width, H: autoOrient.height, w: info.width, h: info.height };
      })();
      item.catch(() => workImages.delete(src.hash));
      if (workImages.size >= MAX_EMBEDDINGS) workImages.delete(workImages.keys().next().value);
      workImages.set(src.hash, item);
    }
    return item;
  }
  async function workSize(src) {
    const { W, H, w, h } = await workImage(src);
    return { W, H, w, h };
  }

  // Masks travel as PNGs where alpha = part. This also checks that the size is right.
  async function decodeMask(base64, size) {
    if (typeof base64 !== 'string' || !base64) throw new HttpError(400, 'Mask is missing');
    const sharp = await getSharp();
    let data, info;
    try {
      const img = sharp(Buffer.from(base64, 'base64'), { limitInputPixels: WORK_MAX * WORK_MAX });
      const meta = await img.metadata();
      if (meta.format !== 'png' || !meta.hasAlpha) throw new Error('not a PNG with transparency');
      ({ data, info } = await img.extractChannel(3).raw().toBuffer({ resolveWithObject: true }));
    } catch { throw new HttpError(400, 'The mask is not a valid PNG'); }
    if (size && (info.width !== size.w || info.height !== size.h)) throw new HttpError(400, 'The mask has the wrong size');
    return { mask: Uint8Array.from(data, (v) => (v >= 128 ? 255 : 0)), w: info.width, h: info.height };
  }
  async function encodeMask(mask, w, h) {
    const rgba = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      if (mask[i] < 128) continue;
      rgba.set(MASK_RGB, i * 4);
      rgba[i * 4 + 3] = 255;
    }
    return (await getSharp())(rgba, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  }

  // ---------- model ----------
  async function loadSam() {
    if (sam) return sam;
    const tf = await import('@huggingface/transformers');
    tf.env.cacheDir = modelsDir;
    tf.env.allowRemoteModels = false; // never download
    try {
      const model = await tf.SamModel.from_pretrained(MODEL, { dtype: 'fp32', local_files_only: true });
      const processor = await tf.AutoProcessor.from_pretrained(MODEL, { local_files_only: true });
      return (sam = { model, processor, RawImage: tf.RawImage });
    } catch (err) {
      throw new HttpError(500, `The cutout model isn't installed yet. Run "npm run get-cutout-model" once, then try again. (${err.message})`);
    }
  }
  const disposeAll = (obj) => { for (const t of Object.values(obj || {})) t?.dispose?.(); };

  async function segmentNow(src, points) {
    const { model, processor, RawImage } = await loadSam();
    const cacheKey = `${src.abs.toLowerCase()}\0${src.hash}`;
    let item = embeddings.get(cacheKey);
    embeddings.delete(cacheKey);
    if (!item) {
      while (embeddings.size >= MAX_EMBEDDINGS) {
        const oldest = embeddings.keys().next().value;
        disposeAll(embeddings.get(oldest).embed);
        embeddings.delete(oldest);
      }
      const { data } = await workImage(src);
      const image = await RawImage.fromBlob(new Blob([data], { type: 'image/png' }));
      item = { image, embed: await model.get_image_embeddings(await processor(image)) };
    }
    embeddings.set(cacheKey, item); // newest last
    const inputs = await processor(item.image, {
      input_points: [[points.map((p) => [p.x, p.y])]],
      input_labels: [[points.map((p) => p.label)]],
    });
    const out = await model({ ...item.embed, input_points: inputs.input_points, input_labels: inputs.input_labels });
    try {
      const [m] = await processor.post_process_masks(out.pred_masks, inputs.original_sizes, inputs.reshaped_input_sizes);
      const [h, w] = m.dims.slice(-2);
      const masks = [];
      for (let k = 0; k < out.iou_scores.data.length; k++) {
        const mask = Uint8Array.from(m.data.subarray(k * w * h, (k + 1) * w * h), (v) => (v ? 255 : 0));
        masks.push({ index: k, score: Number(out.iou_scores.data[k]), png: (await encodeMask(mask, w, h)).toString('base64') });
      }
      return masks;
    } finally { disposeAll(out); }
  }
  function segment(src, points) {
    const job = samQueue.then(() => segmentNow(src, points));
    samQueue = job.catch(() => {});
    return job;
  }
  function cleanPoints(points, size) {
    if (!Array.isArray(points) || points.length > 200) throw new HttpError(400, 'Points are not valid');
    return points.map((p) => {
      const x = Math.round(Number(p?.x)), y = Math.round(Number(p?.y));
      if (!(x >= 0 && y >= 0 && x < size.w && y < size.h)) throw new HttpError(400, 'A point is outside the photo');
      return { x, y, label: p.label ? 1 : 0 };
    });
  }
  function cleanTransform(t) {
    const num = (v, min, max, def) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : def);
    return { rotate: num(t?.rotate, -360, 360, 0), scale: num(t?.scale, 40, 130, 100) };
  }

  // ---------- render ----------
  async function fullAlpha(mask, w, h, W, H) {
    const sharp = await getSharp();
    const raw = { width: W, height: H, channels: 1 };
    const up = await sharp(mask, { raw: { width: w, height: h, channels: 1 } })
      .resize(W, H, { fit: 'fill', kernel: 'cubic' }).toColourspace('b-w').raw().toBuffer();
    for (let i = 0; i < up.length; i++) up[i] = up[i] >= 128 ? 255 : 0;
    const soft = await sharp(up, { raw }).blur(0.9).toColourspace('b-w').raw().toBuffer();
    for (let i = 0; i < soft.length; i++) soft[i] = soft[i] >= 250 ? 255 : soft[i] <= 5 ? 0 : soft[i];
    return soft;
  }

  async function studioImage(rgba, W, H, transform) {
    const sharp = await getSharp();
    const box = Math.round(CANVAS * 0.72 * (transform.scale / 100));
    const part = await sharp(await rotateAndCrop(sharp, rgba, W, H, transform.rotate))
      .resize(box, box, { fit: 'inside', kernel: 'lanczos3' }).png().toBuffer({ resolveWithObject: true });
    const left = Math.round((CANVAS - part.info.width) / 2), top = Math.round((CANVAS - part.info.height) / 2);
    const layer = await sharp({ create: { width: CANVAS, height: CANVAS, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: part.data, left, top }]).png().toBuffer();
    // Shadow = the part's own shape, moved and blurred.
    const alpha = await sharp(layer).extractChannel(3).raw().toBuffer();
    const moved = Buffer.alloc(CANVAS * CANVAS);
    for (let y = 22; y < CANVAS; y++) alpha.copy(moved, y * CANVAS + 10, (y - 22) * CANVAS, (y - 21) * CANVAS - 10);
    const blurred = await sharp(moved, { raw: { width: CANVAS, height: CANVAS, channels: 1 } }).blur(18).toColourspace('b-w').raw().toBuffer();
    const shadow = Buffer.alloc(CANVAS * CANVAS * 4);
    for (let i = 0; i < blurred.length; i++) { shadow.set([20, 24, 32], i * 4); shadow[i * 4 + 3] = Math.round(blurred[i] * 0.28); }
    const bg = Buffer.from(`<svg width="${CANVAS}" height="${CANVAS}" xmlns="http://www.w3.org/2000/svg"><defs><radialGradient id="g" cx="50%" cy="46%" r="65%"><stop offset="0%" stop-color="#eceef2"/><stop offset="100%" stop-color="#d2d6de"/></radialGradient></defs><rect width="100%" height="100%" fill="url(#g)"/></svg>`);
    return sharp(bg).composite([{ input: shadow, raw: { width: CANVAS, height: CANVAS, channels: 4 } }, { input: layer }])
      .jpeg({ quality: 94, chromaSubsampling: '4:4:4' }).toBuffer();
  }

  async function render(id, draftRev, session = '') {
    const draft = entryOf(readState(), id).draft;
    if (!draft || draft.rev !== draftRev) throw new HttpError(409, 'This cutout has changed. Open it again, then render.');
    if (!draft.current) throw new HttpError(400, 'The mask is empty. Choose a mask or paint the part first.');
    const src = readSource(id); // these exact bytes are hashed AND rendered
    if (src.hash !== draft.sourceHash) throw new HttpError(409, 'The photo has changed. Open it again and start a new cutout.');

    // Read both mask files synchronously BEFORE the first await so a concurrent draft save can't delete them mid-render.
    let currentPng, beforePng = null;
    try {
      currentPng = fs.readFileSync(inStudio(draft.current));
      if (draft.before) beforePng = fs.readFileSync(inStudio(draft.before));
    } catch (err) {
      if (err.code === 'ENOENT') {
        const latest = entryOf(readState(), id).draft;
        if (!latest || latest.rev !== draftRev) throw new HttpError(409, 'This cutout has changed. Open it again, then render.');
        throw new HttpError(409, 'The saved mask file is missing. Choose a mask again.');
      }
      throw err;
    }

    const renderId = newId();
    const key = keyOf(id);
    const prefix = `${key}_${renderId}`;
    const check = (name) => path.join(checksDir, `${prefix}_${name}.png`);
    const image = `${prefix}.jpg`, mask = `${prefix}_mask.png`;
    let saved = false;
    activeRender = { id, key, renderId };
    try {
      const sharp = await getSharp();
      const { W, H, ...size } = await workSize(src);
      const current = (await decodeMask(currentPng.toString('base64'), size)).mask;
      const before = beforePng ? (await decodeMask(beforePng.toString('base64'), size)).mask : null;

      const { data: rgb } = await sharp(src.bytes).rotate().toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const alpha = await fullAlpha(current, size.w, size.h, W, H);
      const rgba = Buffer.alloc(W * H * 4);
      for (let i = 0; i < W * H; i++) {
        rgba[i * 4] = rgb[i * 3]; rgba[i * 4 + 1] = rgb[i * 3 + 1]; rgba[i * 4 + 2] = rgb[i * 3 + 2];
        rgba[i * 4 + 3] = alpha[i];
      }
      const jpg = await studioImage(rgba, W, H, draft.transform);

      fs.mkdirSync(checksDir, { recursive: true });
      const cutoutFile = check('cutout');
      await sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png({ compressionLevel: 3 }).toFile(cutoutFile);
      const pixelCheck = await checkPixels(sharp, src.bytes, cutoutFile);
      fs.rmSync(cutoutFile, { force: true });

      // Full-photo views: nothing is cropped, so a cut-off lead can still be seen.
      const onGrey = async (a, name) => {
        const out = Buffer.alloc(W * H * 3);
        for (let i = 0; i < W * H; i++) {
          const f = a[i] / 255;
          out[i * 3] = rgb[i * 3] * f + 226 * (1 - f);
          out[i * 3 + 1] = rgb[i * 3 + 1] * f + 229 * (1 - f);
          out[i * 3 + 2] = rgb[i * 3 + 2] * f + 234 * (1 - f);
        }
        await sharp(out, { raw: { width: W, height: H, channels: 3 } }).png({ compressionLevel: 3 }).toFile(check(name));
      };
      await onGrey(alpha, 'after');
      if (before) await onGrey(await fullAlpha(before, size.w, size.h, W, H), 'before');
      const over = Buffer.alloc(W * H * 3);
      for (let i = 0; i < W * H; i++) {
        const keep = alpha[i] >= 128;
        over[i * 3] = keep ? rgb[i * 3] * 0.65 : Math.min(255, rgb[i * 3] * 0.45 + 65);
        over[i * 3 + 1] = keep ? Math.min(255, rgb[i * 3 + 1] * 0.65 + 95) : rgb[i * 3 + 1] * 0.35;
        over[i * 3 + 2] = rgb[i * 3 + 2] * (keep ? 0.65 : 0.35);
      }
      await sharp(over, { raw: { width: W, height: H, channels: 3 } }).png({ compressionLevel: 3 }).toFile(check('overlay'));

      fs.mkdirSync(studioDir, { recursive: true });
      writeAtomic(inStudio(image), jpg);
      writeAtomic(inStudio(mask), currentPng);
      const info = {
        renderId, sourceHash: src.hash, draftRev, image, imageHash: sha256(jpg), mask,
        transform: draft.transform, pixelCheck, box: alphaBox(rgba, W, H), createdAt: new Date().toISOString(),
      };
      updateEntry(id, (e) => {
        if (e.draft?.rev !== draftRev) throw new HttpError(409, 'The cutout changed while it was rendering. Render it again.');
        e.render = info;
        e.status = 'unapproved'; // a new render is never approved
      });
      if (session && openSessions.has(session)) openSessions.get(session).renderId = renderId;
      saved = true;
      return { ...info, fullW: W, fullH: H, hasBefore: Boolean(before) };
    } finally {
      if (activeRender?.renderId === renderId) activeRender = null;
      if (!saved) {
        removeStudioFiles(image, mask);
        for (const n of ['cutout', 'after', 'before', 'overlay']) fs.rmSync(check(n), { force: true });
      }
    }
  }

  // ---------- see-through copies (styles choose the background) ----------
  /** Same mask, photo pixels and position as the approved cutout, without the background and shadow. Nothing is recoloured. */
  async function makeClear(id, r, file) {
    const sharp = await getSharp();
    const src = readSource(id);
    if (src.hash !== r.sourceHash) throw new HttpError(409, 'The photo has changed');
    const { data: rgb, info: { width: W, height: H } } = await sharp(src.bytes).rotate().toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const m = await sharp(fs.readFileSync(inStudio(r.mask))).toColourspace('b-w').extractChannel(0).raw().toBuffer({ resolveWithObject: true });
    const alpha = await fullAlpha(m.data, m.info.width, m.info.height, W, H);
    const rgba = Buffer.alloc(W * H * 4);
    for (let i = 0; i < alpha.length; i++) {
      if (!alpha[i]) continue;
      rgba[i * 4] = rgb[i * 3]; rgba[i * 4 + 1] = rgb[i * 3 + 1]; rgba[i * 4 + 2] = rgb[i * 3 + 2]; rgba[i * 4 + 3] = alpha[i];
    }
    const t = cleanTransform(r.transform);
    const box = Math.round(CANVAS * 0.72 * (t.scale / 100));
    const part = await sharp(await rotateAndCrop(sharp, rgba, W, H, t.rotate))
      .resize(box, box, { fit: 'inside', kernel: 'lanczos3' }).png().toBuffer({ resolveWithObject: true });
    const layer = await sharp({ create: { width: CANVAS, height: CANVAS, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: part.data, left: Math.round((CANVAS - part.info.width) / 2), top: Math.round((CANVAS - part.info.height) / 2) }])
      .png().toBuffer();
    const webp = await sharp(layer).resize(700, 700).webp({ quality: 92, alphaQuality: 100 }).toBuffer();
    fs.mkdirSync(clearDir, { recursive: true });
    writeAtomic(file, webp);
  }
  /** Checks the approval before and after making the copy, so an old or unapproved cutout is never sent. */
  async function clearImage(id, renderId) {
    const check = () => {
      const entry = entryOf(readState(), id);
      const ok = approvedImage(id, entry, readResults());
      if (!ok || ok.renderId !== renderId) throw new HttpError(404, 'No approved cutout');
      return entry.render;
    };
    const r = check();
    const file = path.join(clearDir, `${sha256(`${id}|${r.renderId}|${r.sourceHash}|${r.imageHash}`).slice(0, 32)}.webp`);
    if (!fs.existsSync(file)) {
      const job = clearQueue.then(async () => { if (!fs.existsSync(file)) await makeClear(id, r, file); });
      clearQueue = job.catch(() => {});
      await job;
    }
    check();
    return file;
  }

  // ---------- showing cutouts ----------
  /** Returns the cutout file only if this render is approved and the photo (and cutout) are unchanged. */
  function approvedImage(id, entry, results) {
    const r = entry?.render;
    if (entry?.status !== 'approved' || !r || entry.approved?.renderId !== r.renderId || entry.approved?.sourceHash !== r.sourceHash) return null;
    try {
      const file = inStudio(r.image);
      if (sha256(fs.readFileSync(file)) !== r.imageHash) return null;
      if (sha256(fs.readFileSync(placedPath(id, results))) !== r.sourceHash) return null;
      return { file, renderId: r.renderId };
    } catch { return null; }
  }
  /** Extra fields for each photo in /api/state. Leave studioMap out and the photo simply has no cutout. */
  function photoFields(id, studioMap, results) {
    const entry = studioMap ? entryOf(studioMap, id) : {};
    const ok = approvedImage(id, entry, results);
    let status = entry.status || 'none';
    if (status === 'approved' && !ok) status = 'changed';
    return {
      studioStatus: status,
      studioUrl: ok ? `/api/studio/image?id=${encodeURIComponent(id)}&render=${ok.renderId}` : '',
    };
  }

  function sendFile(res, file, type) {
    const data = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(data);
  }

  async function route(req, res, url, { readBody, sendJson, getState }) {
    const action = `${req.method} ${url.pathname.slice('/api/studio/'.length)}`;
    const q = (k) => url.searchParams.get(k) || '';

    if (action === 'GET image') {
      const id = q('id');
      const ok = approvedImage(id, entryOf(readState(), id), readResults());
      if (!ok || ok.renderId !== q('render')) throw new HttpError(404, 'No approved cutout');
      return sendFile(res, ok.file, 'image/jpeg');
    }
    if (action === 'GET clear') { // see-through copy of the approved cutout
      return sendFile(res, await clearImage(q('id'), q('render')), 'image/webp');
    }
    if (action === 'GET preview') { // the newest render, for the editor only
      const r = entryOf(readState(), q('id')).render;
      if (!r || r.renderId !== q('render')) throw new HttpError(404, 'Render not found');
      return sendFile(res, inStudio(r.image), 'image/jpeg');
    }
    if (action === 'GET check') {
      const name = q('name');
      const r = entryOf(readState(), q('id')).render;
      if (!r || r.renderId !== q('render') || !['after', 'before', 'overlay'].includes(name)) throw new HttpError(404, 'Not found');
      const file = path.join(checksDir, `${keyOf(q('id'))}_${r.renderId}_${name}.png`);
      if (!fs.existsSync(file)) throw new HttpError(404, 'Render it again to see the 100% check');
      return sendFile(res, file, 'image/png');
    }
    if (action === 'GET photo' || action === 'GET work-image') { // the exact version that was opened
      const src = readSource(q('id'));
      if (src.hash !== q('hash')) throw new HttpError(409, 'The photo has changed');
      const sharp = await getSharp();
      const png = action === 'GET photo'
        ? await sharp(src.bytes).rotate().toColourspace('srgb').removeAlpha().png({ compressionLevel: 3 }).toBuffer()
        : (await workImage(src)).data;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      return res.end(png);
    }
    if (action === 'GET work') {
      const id = q('id');
      const session = q('session');
      const src = readSource(id);
      const { W, H, w, h } = await workSize(src);
      const e = entryOf(readState(), id);
      const d = e.draft?.sourceHash === src.hash ? e.draft : null; // never reuse a mask from another version of the photo
      const load = (f) => { try { return f ? fs.readFileSync(inStudio(f)).toString('base64') : null; } catch { return null; } };
      const current = load(d?.current);
      const renderInfo = d && e.render?.sourceHash === src.hash && e.render.draftRev === d.rev ? e.render : null;
      if (session) openSessions.set(session, { id, renderId: renderInfo?.renderId || e.render?.renderId || null });
      return sendJson(res, 200, {
        id, sourceHash: src.hash, width: w, height: h, fullW: W, fullH: H,
        baseRev: e.draft?.rev ?? null,
        draft: d && {
          points: d.points, selectedMask: d.selectedMask, transform: d.transform,
          current, before: load(d.before), lost: Boolean(d.current && !current),
        },
        render: renderInfo,
        status: photoFields(id, readState(), readResults()).studioStatus, notes: e.notes || '',
      });
    }

    if (req.method !== 'POST') throw new HttpError(404, 'Not found');
    const body = await readBody(req);
    if (!isObj(body)) throw new HttpError(400, 'Invalid request');
    const { id } = body;

    if (action === 'POST close') {
      const session = typeof body.session === 'string' ? body.session : '';
      if (session) openSessions.delete(session);
      const r = typeof id === 'string' ? keyOf(id) : null;
      if (r && fs.existsSync(checksDir)) {
        const keepRenders = new Set();
        if (activeRender?.id === id) keepRenders.add(activeRender.renderId);
        let otherOpen = false;
        for (const s of openSessions.values()) {
          if (s.id === id) {
            otherOpen = true;
            if (s.renderId) keepRenders.add(s.renderId);
          }
        }
        if (otherOpen) {
          const curRenderId = entryOf(readState(), id).render?.renderId;
          if (curRenderId) keepRenders.add(curRenderId);
        }
        for (const f of fs.readdirSync(checksDir)) {
          if (!f.startsWith(`${r}_`)) continue;
          const rest = f.slice(r.length + 1);
          const rid = rest.slice(0, rest.lastIndexOf('_'));
          if (keepRenders.has(rid)) continue;
          fs.rmSync(path.join(checksDir, f), { force: true });
        }
      }
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'POST render') {
      if (renderBusy) throw new HttpError(409, 'Another cutout is being rendered. Wait for it to finish.');
      renderBusy = true;
      try {
        const session = typeof body.session === 'string' ? body.session : '';
        return sendJson(res, 200, { ok: true, render: await render(id, body.rev, session), state: getState() });
      }
      finally { renderBusy = false; }
    }

    const src = readSource(id);
    if (body.sourceHash !== src.hash) throw new HttpError(409, 'The photo has changed. Close this and open it again.');

    if (action === 'POST segment') {
      const points = cleanPoints(body.points, await workSize(src));
      if (!points.some((p) => p.label)) throw new HttpError(400, 'Click on the part first');
      return sendJson(res, 200, { masks: await segment(src, points) });
    }
    if (action === 'POST clean-specks') {
      const { mask, w, h } = await decodeMask(body.mask, await workSize(src));
      const maxPx = Math.min(20000, Math.max(1, Math.round(Number(body.maxPx)) || 400));
      const cleaned = removeLooseSpecks(mask, w, h, maxPx);
      return sendJson(res, 200, { removed: cleaned.removed, png: (await encodeMask(cleaned.mask, w, h)).toString('base64') });
    }
    if (action === 'POST draft') {
      const size = await workSize(src);
      const points = cleanPoints(body.points ?? [], size);
      const transform = cleanTransform(body.transform);
      const toPng = async (b64) => { const m = await decodeMask(b64, size); return encodeMask(m.mask, m.w, m.h); };
      const current = body.current ? await toPng(body.current) : null;
      const before = body.before ? await toPng(body.before) : null;
      if (sha256(fs.readFileSync(placedPath(id))) !== src.hash) throw new HttpError(409, 'The photo has changed. Close this and open it again.');
      const rev = newId();
      const files = { current: current && `${keyOf(id)}_draft_${rev}.png`, before: before && `${keyOf(id)}_draft_${rev}_before.png` };
      fs.mkdirSync(studioDir, { recursive: true });
      let old = null;
      try {
        if (current) writeAtomic(inStudio(files.current), current);
        if (before) writeAtomic(inStudio(files.before), before);
        updateEntry(id, (e) => {
          if ((e.draft?.rev ?? null) !== (body.baseRev ?? null)) throw new HttpError(409, 'This cutout was changed in another window. Close this one and open it again.');
          old = e.draft;
          e.draft = {
            rev, sourceHash: src.hash, points, transform, ...files,
            selectedMask: Number.isInteger(body.selectedMask) ? body.selectedMask : null,
          };
        });
      } catch (err) {
        removeStudioFiles(files.current, files.before);
        throw err;
      }
      removeStudioFiles(old?.current, old?.before); // only the replaced draft masks; renders keep their own copy
      return sendJson(res, 200, { ok: true, rev });
    }
    if (action === 'POST approve') {
      if (renderBusy) throw new HttpError(409, 'Wait until rendering has finished.');
      updateEntry(id, (e) => {
        const r = e.render;
        if (!r || r.renderId !== body.renderId || r.sourceHash !== src.hash || e.draft?.rev !== r.draftRev) {
          throw new HttpError(409, 'This is not the newest version of the cutout. Render and check it again.');
        }
        if (!r.pixelCheck?.ok) throw new HttpError(409, 'The pixel check failed, so this cutout can\'t be approved.');
        if (!fs.existsSync(inStudio(r.image)) || sha256(fs.readFileSync(inStudio(r.image))) !== r.imageHash) {
          throw new HttpError(409, 'The cutout file has changed or is missing. Render it again.');
        }
        e.status = 'approved';
        e.approved = { renderId: r.renderId, sourceHash: r.sourceHash, at: new Date().toISOString() };
      });
      return sendJson(res, 200, { ok: true, state: getState() });
    }
    if (action === 'POST status') {
      if (!['unapproved', 'retake'].includes(body.status)) throw new HttpError(400, 'Status is not valid');
      updateEntry(id, (e) => {
        e.status = body.status;
        if (body.notes !== undefined) e.notes = String(body.notes).slice(0, 2000);
      });
      return sendJson(res, 200, { ok: true, state: getState() });
    }
    throw new HttpError(404, 'Not found');
  }

  return {
    readState,
    photoFields,
    /** Call only once this server owns the port, so a second launch can't delete the running app's files. */
    clearChecks() { try { fs.rmSync(checksDir, { recursive: true, force: true }); } catch { /* not important */ } },
    async handle(req, res, url, helpers) {
      try { await route(req, res, url, helpers); }
      catch (err) {
        if (!err.status) console.error(err);
        helpers.sendJson(res, err.status || 500, { error: String(err.message ?? err) });
      }
    },
  };
}
