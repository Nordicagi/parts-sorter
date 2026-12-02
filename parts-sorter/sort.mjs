// Parts sorter: looks at photos of Arduino / electronics parts and sorts them into folders.
// Uses CLIP (Xenova/clip-vit-large-patch14, 8-bit quantized) through Transformers.js. Runs on CPU, offline after first download.
//
//   node parts-sorter/sort.mjs [photoFolder] [--out sorted] [--move] [--threshold 0.25] [--redo]
//
// Defaults: photoFolder = ./photos-inbox, out = ./sorted. Photos are COPIED unless --move is given.
// Output: sorted/<category>/<photo>, sorted/results.csv, sorted/report.html (open in a browser).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import convertHeic from 'heic-convert';
import {
  env, AutoTokenizer, AutoProcessor, RawImage,
  CLIPTextModelWithProjection, CLIPVisionModelWithProjection,
} from '@huggingface/transformers';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const HEIC_EXT = new Set(['.heic', '.heif']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.heic', '.heif']);
const UNSURE = '_unsure';

env.cacheDir = path.join(ROOT, 'models'); // keep the model inside the project (git-ignored)

// ---------- args ----------
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const flag = (name) => args.includes(name);
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--out', '--threshold', '--labels', '--model'].includes(args[i - 1])));
const inputDir = path.resolve(positional[0] ?? path.join(ROOT, 'photos-inbox'));
const outDir = path.resolve(opt('--out', path.join(ROOT, 'sorted')));
const labelsFile = path.resolve(opt('--labels', path.join(HERE, 'labels.txt')));
const MODEL = opt('--model', 'Xenova/clip-vit-large-patch14'); // best on tests; use --model Xenova/clip-vit-base-patch32 for a ~4x faster, less accurate run
const threshold = parseFloat(opt('--threshold', '0.25'));
const MOVE = flag('--move');
const REDO = flag('--redo');

if (!fs.existsSync(inputDir)) { console.error(`Photo folder not found: ${inputDir}`); process.exit(1); }

// ---------- labels ----------
function readLabels(file) {
  const cats = [];
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [name, desc] = line.split('=').map((s) => s?.trim());
    if (!name || !desc) continue;
    cats.push({ name, descriptions: desc.split(';').map((s) => s.trim()).filter(Boolean) });
  }
  return cats;
}
const categories = readLabels(labelsFile);
console.log(`${categories.length} categories from ${path.relative(ROOT, labelsFile)}`);

// ---------- find photos ----------
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (path.resolve(p) !== outDir) walk(p, out); }
    else out.push(p);
  }
  return out;
}
const allFiles = walk(inputDir);
const photos = allFiles.filter((f) => IMAGE_EXT.has(path.extname(f).toLowerCase()));
const heicCount = photos.filter((f) => HEIC_EXT.has(path.extname(f).toLowerCase())).length;
if (heicCount) console.log(`Found ${heicCount} .HEIC photo(s) - will convert to .jpg automatically.`);

async function heicToJpgBuffer(filePath) {
  const out = await convertHeic({ buffer: fs.readFileSync(filePath), format: 'JPEG', quality: 0.9 });
  return Buffer.from(out);
}
const heicJpgCache = new Map();

// ---------- previous results (so re-runs only do new photos, and --redo keeps track of placed files) ----------
fs.mkdirSync(outDir, { recursive: true });
const resultsJson = path.join(outDir, 'results.json');
const results = fs.existsSync(resultsJson) ? JSON.parse(fs.readFileSync(resultsJson, 'utf8')) : {};
const normPath = (p) => path.resolve(p).toLowerCase();
const knownKeys = new Set(Object.keys(results).map(normPath));
const knownDrive = new Set(Object.values(results).map((r) => r.drivePath ? normPath(r.drivePath) : null).filter(Boolean));
const photoSet = new Set(photos.map(normPath));
const movedExisting = Object.keys(results).filter(
  (p) => !photoSet.has(normPath(p)) && results[p]?.placed && fs.existsSync(path.join(outDir, results[p].placed))
);
const freshPhotos = photos.filter((p) => {
  const np = normPath(p);
  if (REDO) return knownKeys.has(np) || !knownDrive.has(np);
  return !knownKeys.has(np) && !knownDrive.has(np);
});
const todo = REDO ? [...freshPhotos, ...movedExisting] : freshPhotos;
console.log(`${photos.length} photo(s) found, ${todo.length} ${REDO ? 'to re-classify' : 'new to classify'}.`);

// ---------- model ----------
const l2 = (v) => { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return v.map((x) => x / s); };
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

if (todo.length) {
  console.log(`Loading ${MODEL} (first run downloads it into ./models) ...`);
  const dtype = 'q8';
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL);
  const processor = await AutoProcessor.from_pretrained(MODEL);
  const textModel = await CLIPTextModelWithProjection.from_pretrained(MODEL, { dtype });
  const visionModel = await CLIPVisionModelWithProjection.from_pretrained(MODEL, { dtype });

  // One averaged text embedding per category (several prompts each).
  const templates = (d) => [`a photo of ${d}`, `a close-up photo of ${d}, electronics part`];
  const prompts = [], owner = [];
  categories.forEach((c, ci) => c.descriptions.forEach((d) => templates(d).forEach((t) => { prompts.push(t); owner.push(ci); })));
  const tok = tokenizer(prompts, { padding: true, truncation: true });
  const { text_embeds } = await textModel(tok);
  const dim = text_embeds.dims[1];
  const flat = text_embeds.data;
  const catEmb = categories.map(() => new Float32Array(dim));
  prompts.forEach((_, i) => { const v = l2(Array.from(flat.slice(i * dim, (i + 1) * dim))); for (let k = 0; k < dim; k++) catEmb[owner[i]][k] += v[k]; });
  const catVecs = catEmb.map((v) => l2(Array.from(v)));

  let n = 0; const t0 = Date.now();
  for (const p of todo) {
    n++;
    const prevPlaced = results[p]?.placed;
    const prevManual = results[p]?.manual;
    const prevFolder = results[p]?.folder;
    const prevDrivePath = results[p]?.drivePath;
    try {
      const readPath = fs.existsSync(p)
        ? p
        : (prevPlaced && fs.existsSync(path.join(outDir, prevPlaced)) ? path.join(outDir, prevPlaced) : prevDrivePath);
      let image;
      if (HEIC_EXT.has(path.extname(readPath).toLowerCase())) {
        const jpgBuf = await heicToJpgBuffer(readPath);
        if (!prevPlaced) heicJpgCache.set(p, jpgBuf);
        image = await RawImage.fromBlob(new Blob([jpgBuf], { type: 'image/jpeg' }));
      } else {
        image = await RawImage.read(readPath);
      }
      const { image_embeds } = await visionModel(await processor(image));
      const iv = l2(Array.from(image_embeds.data));
      const logits = catVecs.map((cv) => 100 * dot(iv, cv));
      const m = Math.max(...logits);
      const ex = logits.map((x) => Math.exp(x - m));
      const sum = ex.reduce((a, b) => a + b, 0);
      const ranked = ex.map((e, i) => ({ category: categories[i].name, score: e / sum })).sort((a, b) => b.score - a.score);
      results[p] = {
        ...(prevPlaced ? { placed: prevPlaced } : {}),
        ...(prevDrivePath ? { drivePath: prevDrivePath } : {}),
        ...(prevManual && !REDO ? { manual: true, folder: prevFolder } : {}),
        top3: ranked.slice(0, 3),
      };
      const t = ranked[0];
      process.stdout.write(`[${n}/${todo.length}] ${path.basename(p)} -> ${t.category} (${(t.score * 100).toFixed(0)}%)\n`);
    } catch (err) {
      results[p] = {
        ...(prevPlaced ? { placed: prevPlaced } : {}),
        ...(prevDrivePath ? { drivePath: prevDrivePath } : {}),
        error: String(err.message ?? err),
      };
      console.warn(`[${n}/${todo.length}] ${path.basename(p)} -> ERROR ${results[p].error}`);
    }
    if (n % 25 === 0) fs.writeFileSync(resultsJson, JSON.stringify(results, null, 1));
  }
  console.log(`Classified ${todo.length} photo(s) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

// ---------- place files ----------
function moveFile(from, dest) {
  try { fs.renameSync(from, dest); }
  catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, dest);
    fs.unlinkSync(from);
  }
}

const emptyCheckDirs = new Set();
for (const [src, r] of Object.entries(results)) {
  if (!r.top3) continue;
  const cat = (r.manual && r.folder && !REDO)
    ? r.folder
    : (r.top3[0].score >= threshold ? r.top3[0].category : UNSURE);
  r.folder = cat;
  const placedAbs = r.placed ? path.join(outDir, r.placed) : null;
  const hasPlaced = Boolean(placedAbs && fs.existsSync(placedAbs));
  if (hasPlaced && path.dirname(r.placed) === cat) { heicJpgCache.delete(src); continue; }
  const from = hasPlaced ? placedAbs : (fs.existsSync(src) ? src : null);
  if (!from) { delete r.placed; heicJpgCache.delete(src); continue; }
  const isHeic = !hasPlaced && HEIC_EXT.has(path.extname(from).toLowerCase());
  const dir = path.join(outDir, cat);
  fs.mkdirSync(dir, { recursive: true });
  const name = isHeic ? `${path.parse(src).name}.jpg` : path.basename(from);
  let dest = path.join(dir, name), k = 1;
  while (fs.existsSync(dest) && path.resolve(dest) !== path.resolve(from)) {
    dest = path.join(dir, `${path.parse(name).name}_${k++}${path.extname(name)}`);
  }
  if (path.resolve(dest) !== path.resolve(from)) {
    if (isHeic) {
      const jpgBuf = heicJpgCache.get(src) ?? await heicToJpgBuffer(from);
      fs.writeFileSync(dest, jpgBuf);
      if (MOVE) fs.unlinkSync(from);
    } else if (hasPlaced || MOVE) {
      moveFile(from, dest);
    } else {
      fs.copyFileSync(from, dest);
    }
    if (hasPlaced) emptyCheckDirs.add(path.dirname(placedAbs));
  }
  heicJpgCache.delete(src);
  r.placed = path.relative(outDir, dest);
}
for (const d of emptyCheckDirs) {
  if (fs.existsSync(d) && path.resolve(d) !== outDir && fs.readdirSync(d).length === 0) {
    fs.rmdirSync(d);
  }
}
fs.writeFileSync(resultsJson, JSON.stringify(results, null, 1));

// ---------- CSV ----------
const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
const rows = [['file', 'folder', 'guess1', 'score1', 'guess2', 'score2', 'guess3', 'score3', 'original_path'].join(',')];
for (const [src, r] of Object.entries(results)) {
  if (!r.top3 || !r.placed) continue;
  rows.push([esc(r.placed), esc(r.folder), ...r.top3.flatMap((g) => [esc(g.category), g.score.toFixed(3)]), esc(src)].join(','));
}
fs.writeFileSync(path.join(outDir, 'results.csv'), rows.join('\n'));

// ---------- HTML report ----------
const groups = {};
for (const r of Object.values(results)) if (r.placed && r.top3) (groups[r.folder] ??= []).push(r);
const order = Object.keys(groups).sort((a, b) => (a === UNSURE) - (b === UNSURE) || groups[b].length - groups[a].length);
const h = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const url = (rel) => rel.split(path.sep).map(encodeURIComponent).join('/');
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Parts sorter report</title><style>
:root{--bg:#f6f6f4;--card:#fff;--fg:#1d1d1b;--mut:#6b6b66;--line:#e2e2dd;--acc:#0b7a75;--warn:#b5560b}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--card:#21211f;--fg:#ececea;--mut:#9a9a94;--line:#34342f;--acc:#3cc7bf;--warn:#f0a050}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 system-ui,sans-serif}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:12px 16px;z-index:1}
h1{font-size:18px;margin:0 0 8px}input{width:100%;max-width:420px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg)}
nav{margin-top:8px;display:flex;flex-wrap:wrap;gap:6px}nav a{font-size:13px;color:var(--acc);text-decoration:none;border:1px solid var(--line);border-radius:99px;padding:2px 9px}
main{padding:8px 16px 40px}h2{font-size:16px;margin:24px 0 8px}h2 small{color:var(--mut);font-weight:400}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}
.c{background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
.c img{width:100%;aspect-ratio:1;object-fit:cover;display:block;background:var(--line)}
.c div{padding:6px 8px;font-size:12px;color:var(--mut)}.c b{color:var(--fg);font-weight:600}.u{color:var(--warn)}
</style></head><body><header><h1>Parts sorter &middot; ${Object.values(groups).flat().length} photos &middot; ${order.length} groups</h1>
<input id="q" placeholder="Filter by category or file name..." oninput="f()"><nav>${order.map((g) => `<a href="#${h(g)}">${h(g)} (${groups[g].length})</a>`).join('')}</nav></header><main>
${order.map((g) => `<section data-g="${h(g)}"><h2 id="${h(g)}">${h(g)} <small>${groups[g].length}</small></h2><div class="grid">${groups[g].sort((a, b) => b.top3[0].score - a.top3[0].score).map((r) => `<a class="c" href="${url(r.placed)}" target="_blank" data-s="${h((r.placed + ' ' + r.top3.map((t) => t.category).join(' ')).toLowerCase())}"><img loading="lazy" src="${url(r.placed)}" alt=""><div><b>${h(path.basename(r.placed))}</b><br>${r.top3.map((t, i) => `<span class="${i === 0 && g === UNSURE ? 'u' : ''}">${h(t.category)} ${(t.score * 100).toFixed(0)}%</span>`).join('<br>')}</div></a>`).join('')}</div></section>`).join('\n')}
</main><script>function f(){const q=document.getElementById('q').value.toLowerCase();document.querySelectorAll('section').forEach(s=>{let n=0;s.querySelectorAll('.c').forEach(c=>{const ok=!q||c.dataset.s.includes(q)||s.dataset.g.includes(q);c.style.display=ok?'':'none';n+=ok});s.style.display=n?'':'none'})}</script></body></html>`;
fs.writeFileSync(path.join(outDir, 'report.html'), html);

console.log(`\nDone. ${order.map((g) => `${g}: ${groups[g].length}`).join(', ')}`);
console.log(`Open the report: ${path.join(outDir, 'report.html')}`);
