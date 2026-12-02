// Local Parts, Boxes & Projects Manager: lightweight zero-framework browser UI for sorted parts.
// Run: npm run app  (or: node parts-sorter/app.mjs [--port 3456] [--out sorted] [--no-open])
// Reads/writes plain files in sorted/: results.json, inventory.json, boxes.json, projects.json, pairs.json, studio.json, results.csv, inventory.csv.

import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStudio, isReservedCategory } from './studio.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const flag = (name) => args.includes(name);

const PORT = parseInt(opt('--port', '3456'), 10);
const outDir = path.resolve(opt('--out', path.join(ROOT, 'sorted')));
const labelsFile = path.resolve(opt('--labels', path.join(HERE, 'labels.txt')));
const inboxDir = path.join(ROOT, 'photos-inbox');
// Optional Google Drive sync: off unless you start the app with --drive "<your Drive folder>".
// When on, the app renames and moves photos inside that folder to match your boxes and part names.
const driveArg = opt('--drive', null);
const gdriveDir = driveArg ? path.resolve(driveArg) : path.join(ROOT, '.drive-sync-off');
const NO_OPEN = flag('--no-open');
const UNSURE = '_unsure';

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif', '.tif', '.tiff', '.heic', '.heif']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

fs.mkdirSync(outDir, { recursive: true });
const resultsJson = path.join(outDir, 'results.json');
const inventoryJson = path.join(outDir, 'inventory.json');
const boxesJson = path.join(outDir, 'boxes.json');
const projectsJson = path.join(outDir, 'projects.json');
const pairsJson = path.join(outDir, 'pairs.json');
const resultsCsv = path.join(outDir, 'results.csv');
const inventoryCsv = path.join(outDir, 'inventory.csv');

let sortRunning = false;

// Cutout Studio (real-pixel cutouts in sorted/_studio + studio.json)
const studio = createStudio({
  outDir,
  modelsDir: path.join(ROOT, 'models'),
  port: PORT,
  readResults: () => readJson(resultsJson, {}),
});
const RESERVED_MSG = 'The name "_studio" is used for cutouts. Choose another category.';

// ---------- helpers ----------
function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}
function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}
function moveFile(from, dest) {
  try { fs.renameSync(from, dest); }
  catch (err) {
    if (err.code !== 'EXDEV') throw err;
    fs.copyFileSync(from, dest);
    fs.unlinkSync(from);
  }
}
function cleanEmptyDir(dir) {
  if (fs.existsSync(dir) && path.resolve(dir) !== outDir && path.resolve(dir).startsWith(outDir + path.sep)) {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  }
}
function sanitizeCategory(name) {
  const clean = String(name ?? '').trim().replace(/[<>:"/\\|?*]+/g, '-').replace(/^\.+/, '');
  return clean || UNSURE;
}
function sanitizeFilename(name, maxLen = 90) {
  const clean = String(name ?? '')
    .replace(/[<>:"/\\|?*]+/g, ' - ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  return (clean || 'part').slice(0, maxLen).replace(/[\s.]+$/g, '') || 'part';
}
function cleanEmptyDirUnder(dir, rootDir) {
  const rAbs = path.resolve(rootDir);
  const dAbs = path.resolve(dir);
  if (fs.existsSync(dAbs) && dAbs.toLowerCase() !== rAbs.toLowerCase() && dAbs.toLowerCase().startsWith((rAbs + path.sep).toLowerCase())) {
    if (fs.readdirSync(dAbs).length === 0) fs.rmdirSync(dAbs);
  }
}
function nextBatchBoxName(boxes, inventory) {
  let maxN = 0;
  for (const b of boxes) {
    if (/^\d+$/.test(b.name.trim())) maxN = Math.max(maxN, parseInt(b.name.trim(), 10));
  }
  for (const inv of Object.values(inventory)) {
    if (inv?.box && /^\d+$/.test(inv.box.trim())) maxN = Math.max(maxN, parseInt(inv.box.trim(), 10));
  }
  return String(maxN + 1);
}
function syncDriveFiles(results, inventory) {
  if (!fs.existsSync(gdriveDir)) return { linked: 0, moved: 0, errors: 0 };
  const normDrive = (path.resolve(gdriveDir) + path.sep).toLowerCase();
  let linked = 0;
  let moved = 0;
  let errors = 0;
  let resultsChanged = false;

  // Step 1: link any existing Drive files not yet tracked via r.drivePath
  const claimedDrive = new Set(
    Object.values(results).map((r) => r.drivePath ? path.resolve(r.drivePath).toLowerCase() : null).filter(Boolean)
  );
  // Index unclaimed image files in gdriveDir by lowercase stem (for batch 1 originally imported from photos-inbox)
  const driveByStem = new Map();
  const walkDrive = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walkDrive(full);
      else if (IMAGE_EXT.has(path.extname(e.name).toLowerCase())) {
        const low = path.resolve(full).toLowerCase();
        if (!claimedDrive.has(low)) {
          const stem = path.parse(e.name).name.toLowerCase();
          const arr = driveByStem.get(stem) ?? [];
          arr.push(full);
          driveByStem.set(stem, arr);
        }
      }
    }
  };
  try { walkDrive(gdriveDir); } catch { return { linked: 0, moved: 0, errors: 1 }; }

  for (const [id, r] of Object.entries(results)) {
    if (r.drivePath && fs.existsSync(r.drivePath)) continue;
    const absId = path.resolve(id);
    if (absId.toLowerCase().startsWith(normDrive) && fs.existsSync(absId)) {
      r.drivePath = absId;
      claimedDrive.add(absId.toLowerCase());
      linked++;
      resultsChanged = true;
      continue;
    }
    const stem = path.parse(r.placed || id).name.toLowerCase();
    const cands = (driveByStem.get(stem) || []).filter((fp) => !claimedDrive.has(path.resolve(fp).toLowerCase()));
    if (cands.length === 1) {
      r.drivePath = cands[0];
      claimedDrive.add(path.resolve(cands[0]).toLowerCase());
      linked++;
      resultsChanged = true;
    }
  }

  // Step 2: move/rename each Drive file into <Drive folder>\<box>\<Name>[ (i)][ [unverified]].<ext>
  const parts = buildPartsList(results, inventory);
  const dirsToCheck = new Set();

  for (const p of parts) {
    if (p.isManual || !p.photos?.length) continue;
    const targetDir = p.box ? path.join(gdriveDir, sanitizeFilename(p.box, 60)) : gdriveDir;
    const orderTag = Number.isFinite(p.boxOrder) && p.boxOrder > 0 ? `${String(p.boxOrder).padStart(2, '0')} - ` : '';
    const baseName = sanitizeFilename(p.name || p.category || UNSURE, 85);
    const verTag = p.verified ? '' : ' [unverified]';

    p.photos.forEach((ph, idx) => {
      const r = results[ph.id];
      if (!r?.drivePath || !fs.existsSync(r.drivePath)) return;
      const curAbs = path.resolve(r.drivePath);
      const ext = path.extname(curAbs);
      const multiTag = p.photos.length > 1 ? ` (${idx + 1})` : '';
      const desiredStem = `${orderTag}${baseName}${multiTag}${verTag}`;
      let dest = path.join(targetDir, desiredStem + ext);

      if (path.resolve(dest).toLowerCase() === curAbs.toLowerCase()) return;

      let k = 2;
      while (fs.existsSync(dest) && path.resolve(dest).toLowerCase() !== curAbs.toLowerCase()) {
        dest = path.join(targetDir, `${desiredStem} (${k++})${ext}`);
      }
      if (path.resolve(dest).toLowerCase() === curAbs.toLowerCase()) return;

      try {
        fs.mkdirSync(targetDir, { recursive: true });
        moveFile(curAbs, dest);
        dirsToCheck.add(path.dirname(curAbs));
        r.drivePath = dest;
        moved++;
        resultsChanged = true;
      } catch (err) {
        console.warn('Drive sync rename failed for', curAbs, '->', dest, err.message);
        errors++;
      }
    });
  }

  for (const d of dirsToCheck) {
    try { cleanEmptyDirUnder(d, gdriveDir); } catch { /* ignore */ }
  }
  if (resultsChanged) writeJson(resultsJson, results);
  return { linked, moved, errors };
}
function pairKey(a, b) {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}
function ensureBoxRecord(boxes, boxName) {
  const clean = String(boxName ?? '').trim();
  if (!clean) return false;
  if (boxes.some((b) => b.name.toLowerCase() === clean.toLowerCase())) return false;
  boxes.push({
    id: `box_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: clean,
    location: '',
    notes: '',
    createdAt: new Date().toISOString(),
  });
  return true;
}
function readCategories(results, inventory) {
  const names = new Set();
  if (fs.existsSync(labelsFile)) {
    for (const raw of fs.readFileSync(labelsFile, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const name = line.split('=')[0]?.trim();
      if (name) names.add(name);
    }
  }
  for (const r of Object.values(results)) if (r.folder) names.add(r.folder);
  for (const inv of Object.values(inventory)) if (inv.category) names.add(inv.category);
  names.add(UNSURE);
  return Array.from(names).sort((a, b) => (a === UNSURE ? -1 : b === UNSURE ? 1 : a.localeCompare(b)));
}
function countImages(dir) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (path.resolve(p) !== outDir) walk(p); }
      else if (IMAGE_EXT.has(path.extname(e.name).toLowerCase())) n++;
    }
  };
  try { walk(dir); } catch { return 0; }
  return n;
}
function listRepoProjects() {
  const dir = path.join(ROOT, 'projects');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => `projects/${e.name}`);
}

const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;

function moveSinglePhotoCategory(results, id, nextCat) {
  const r = results[id];
  if (!r || r.folder === nextCat) return;
  const oldAbs = r.placed ? path.join(outDir, r.placed) : null;
  if (oldAbs && fs.existsSync(oldAbs)) {
    const dir = path.join(outDir, nextCat);
    fs.mkdirSync(dir, { recursive: true });
    const name = path.basename(oldAbs);
    let dest = path.join(dir, name), k = 1;
    while (fs.existsSync(dest) && path.resolve(dest) !== path.resolve(oldAbs)) {
      dest = path.join(dir, `${path.parse(name).name}_${k++}${path.extname(name)}`);
    }
    if (path.resolve(dest) !== path.resolve(oldAbs)) {
      moveFile(oldAbs, dest);
      cleanEmptyDir(path.dirname(oldAbs));
    }
    r.placed = path.relative(outDir, dest);
  }
  r.folder = nextCat;
  r.manual = true;
}

// Moves a part AND all photos merged into it to the target category folder
function movePartWithMerged(results, inventory, id, nextCat) {
  moveSinglePhotoCategory(results, id, nextCat);
  for (const [childId, inv] of Object.entries(inventory)) {
    if (inv?.mergedInto === id && results[childId]) {
      moveSinglePhotoCategory(results, childId, nextCat);
    }
  }
}

function writeCsvFiles(results, inventory, projects) {
  const resRows = [['file', 'folder', 'guess1', 'score1', 'guess2', 'score2', 'guess3', 'score3', 'original_path'].join(',')];
  for (const [src, r] of Object.entries(results)) {
    if (!r.top3 || !r.placed) continue;
    resRows.push([esc(r.placed), esc(r.folder), ...r.top3.flatMap((g) => [esc(g.category), Number(g.score).toFixed(3)]), esc(src)].join(','));
  }
  fs.writeFileSync(resultsCsv, resRows.join('\n'));

  const projByPart = new Map();
  for (const proj of projects) {
    for (const lp of proj.parts || []) {
      const arr = projByPart.get(lp.partId) ?? [];
      arr.push(`${proj.name} (x${lp.needed ?? 1})`);
      projByPart.set(lp.partId, arr);
    }
  }
  const parts = buildPartsList(results, inventory);
  const invRows = [['box', 'category', 'name', 'qty', 'verified', 'projects', 'files', 'notes'].join(',')];
  for (const p of parts) {
    const files = p.photos.map((ph) => ph.file).filter(Boolean).join('; ');
    invRows.push([
      esc(p.box),
      esc(p.category),
      esc(p.name || p.filename),
      p.qty,
      p.verified ? 'yes' : 'no',
      esc((projByPart.get(p.id) || []).join('; ')),
      esc(files),
      esc(p.notes),
    ].join(','));
  }
  fs.writeFileSync(inventoryCsv, invRows.join('\n'));
}

function makePhotoObj(id, r, isPrimary, results, studioMap = null) {
  const placedAbs = r.placed ? path.join(outDir, r.placed) : null;
  const exists = Boolean(placedAbs && fs.existsSync(placedAbs));
  return {
    id,
    file: r.placed || '',
    imgUrl: (r.placed && exists) ? '/img/' + r.placed.split(path.sep).map(encodeURIComponent).join('/') : '',
    filename: path.basename(r.placed || id),
    missingFile: !exists,
    isPrimary,
    ...studio.photoFields(id, studioMap, results), // studioUrl is empty unless this exact cutout is approved
  };
}

function buildPartsList(results, inventory, studioMap = null) {
  // Collect merged children per primaryId (only if primary exists in results)
  const mergedMap = new Map();
  const mergedIds = new Set();
  for (const [id, inv] of Object.entries(inventory)) {
    const target = inv?.mergedInto;
    if (target && target !== id && results[target] && results[id]) {
      mergedIds.add(id);
      const arr = mergedMap.get(target) ?? [];
      arr.push(id);
      mergedMap.set(target, arr);
    }
  }

  const parts = [];
  const seen = new Set();

  for (const [id, r] of Object.entries(results)) {
    if (mergedIds.has(id)) continue;
    if (!r.placed && !r.top3) continue;
    seen.add(id);
    const inv = inventory[id] || {};
    const primaryPhoto = makePhotoObj(id, r, true, results, studioMap);
    const childPhotos = (mergedMap.get(id) || [])
      .sort()
      .map((cid) => makePhotoObj(cid, results[cid], false, results, studioMap));
    const photos = [primaryPhoto, ...childPhotos];

    parts.push({
      id,
      isManual: false,
      file: primaryPhoto.file,
      imgUrl: primaryPhoto.imgUrl,
      studioUrl: primaryPhoto.studioUrl,
      filename: primaryPhoto.filename,
      photos,
      category: r.folder || UNSURE,
      top3: r.top3 || [],
      manual: Boolean(r.manual),
      missingFile: primaryPhoto.missingFile,
      name: inv.name ?? '',
      qty: Number.isFinite(inv.qty) ? inv.qty : 1,
      multiple: Boolean(inv.multiple),
      isInfo: Boolean(inv.isInfo),
      box: inv.box ?? '',
      boxOrder: Number.isFinite(inv.boxOrder) ? inv.boxOrder : null,
      notes: inv.notes ?? '',
      verified: Boolean(inv.verified),
      updatedAt: inv.updatedAt || null,
    });
  }

  for (const [id, inv] of Object.entries(inventory)) {
    if (seen.has(id) || mergedIds.has(id) || !inv.isManual) continue;
    parts.push({
      id,
      isManual: true,
      file: '',
      imgUrl: '',
      filename: inv.name || 'Manual part',
      photos: [],
      category: inv.category || 'other',
      top3: [],
      manual: true,
      missingFile: false,
      name: inv.name ?? '',
      qty: Number.isFinite(inv.qty) ? inv.qty : 1,
      multiple: Boolean(inv.multiple),
      isInfo: Boolean(inv.isInfo),
      box: inv.box ?? '',
      boxOrder: Number.isFinite(inv.boxOrder) ? inv.boxOrder : null,
      notes: inv.notes ?? '',
      verified: Boolean(inv.verified),
      updatedAt: inv.updatedAt || null,
    });
  }

  // Compute cross-box matches ("Also in Box ...") by normalized part name
  const boxesByPartName = new Map();
  for (const p of parts) {
    if (p.isInfo || !p.box) continue;
    const key = (p.name || '').trim().toLowerCase();
    if (!key) continue;
    const set = boxesByPartName.get(key) ?? new Set();
    set.add(p.box);
    boxesByPartName.set(key, set);
  }
  for (const p of parts) {
    const key = (p.name || '').trim().toLowerCase();
    const set = (!p.isInfo && key) ? boxesByPartName.get(key) : null;
    p.alsoInBoxes = set ? Array.from(set).filter((b) => b !== p.box).sort() : [];
  }

  parts.sort((a, b) => {
    const au = a.category === UNSURE ? 0 : 1;
    const bu = b.category === UNSURE ? 0 : 1;
    if (au !== bu) return au - bu;
    return a.category.localeCompare(b.category) || (a.name || a.filename).localeCompare(b.name || b.filename);
  });
  return parts;
}

function parseSeqName(filename) {
  const m = path.parse(filename).name.match(/^(.*?)(\d+)$/);
  if (!m) return null;
  return { prefix: m[1].toLowerCase(), num: parseInt(m[2], 10) };
}

function findPossiblePairs(parts, pairsData) {
  const dismissed = new Set((pairsData.dismissed || []).map(([a, b]) => pairKey(a, b)));
  const partById = new Map(parts.map((p) => [p.id, p]));
  const out = [];
  const seenKeys = new Set();

  // 1. Explicitly flagged / suggested pairs (e.g. from AI visual review)
  for (const item of pairsData.suggested || []) {
    const idA = item.idA ?? item[0];
    const idB = item.idB ?? item[1];
    if (!idA || !idB || idA === idB) continue;
    if (!partById.has(idA) || !partById.has(idB)) continue;
    const k = pairKey(idA, idB);
    if (dismissed.has(k) || seenKeys.has(k)) continue;
    seenKeys.add(k);
    out.push({ idA, idB, reason: item.reason || 'Flagged as possibly the same part (flipped)' });
  }

  // 2. Auto-detect consecutive shots in the same category or _unsure
  const photoParts = parts.filter((p) => !p.isManual && p.imgUrl);
  const byPrefix = new Map();
  for (const p of photoParts) {
    const seq = parseSeqName(p.filename);
    if (!seq) continue;
    const arr = byPrefix.get(seq.prefix) ?? [];
    arr.push({ part: p, num: seq.num });
    byPrefix.set(seq.prefix, arr);
  }
  for (const arr of byPrefix.values()) {
    arr.sort((a, b) => a.num - b.num);
    for (let i = 0; i < arr.length - 1; i++) {
      if (arr[i + 1].num !== arr[i].num + 1) continue;
      const a = arr[i].part;
      const b = arr[i + 1].part;
      const k = pairKey(a.id, b.id);
      if (dismissed.has(k) || seenKeys.has(k)) continue;
      const sameCat = a.category === b.category;
      const bothUnsure = a.category === UNSURE && b.category === UNSURE;
      if (!sameCat && !bothUnsure) continue;
      // Don't bother the user if both are already verified with distinct names
      if (a.verified && b.verified && a.name && b.name && a.name.toLowerCase() !== b.name.toLowerCase()) continue;
      seenKeys.add(k);
      out.push({
        idA: a.id,
        idB: b.id,
        reason: bothUnsure
          ? 'Consecutive _unsure photos — same part flipped?'
          : `Consecutive photos in ${a.category} — same part flipped?`,
      });
    }
  }
  return out;
}

function buildState() {
  const results = readJson(resultsJson, {});
  const inventory = readJson(inventoryJson, {});
  const boxes = readJson(boxesJson, []);
  const projects = readJson(projectsJson, []);
  const pairsData = readJson(pairsJson, { dismissed: [], suggested: [] });
  const parts = buildPartsList(results, inventory, studio.readState());
  const categories = readCategories(results, inventory);
  const possiblePairs = findPossiblePairs(parts, pairsData);

  const boxesList = [...boxes];
  for (const p of parts) {
    if (p.box && !boxesList.some((b) => b.name.toLowerCase() === p.box.toLowerCase())) {
      boxesList.push({ id: `adhoc_${p.box}`, name: p.box, location: '', notes: '', adhoc: true });
    }
  }
  boxesList.sort((a, b) => a.name.localeCompare(b.name));

  const realParts = parts.filter((p) => !p.isInfo);
  const gdriveAvailable = fs.existsSync(gdriveDir);
  return {
    categories,
    parts,
    boxes: boxesList.map((b) => b.name),
    boxesList,
    projects,
    possiblePairs,
    repoProjects: listRepoProjects(),
    sortRunning,
    inboxCount: countImages(inboxDir),
    gdriveAvailable,
    gdriveCount: gdriveAvailable ? countImages(gdriveDir) : 0,
    outDir,
    stats: {
      totalParts: realParts.length,
      infoCount: parts.length - realParts.length,
      totalQty: realParts.reduce((s, p) => s + (p.qty || 0), 0),
      unsureCount: realParts.filter((p) => p.category === UNSURE).length,
      possiblePairsCount: possiblePairs.length,
      studioCount: parts.reduce((s, p) => s + p.photos.filter((ph) => ph.studioUrl).length, 0),
      verifiedCount: realParts.filter((p) => p.verified).length,
      boxCount: boxesList.length,
      unboxedCount: realParts.filter((p) => !p.box).length,
      projectCount: projects.length,
    },
  };
}

function syncFolders() {
  const results = readJson(resultsJson, {});
  const inventory = readJson(inventoryJson, {});
  const projects = readJson(projectsJson, []);

  const diskByRel = new Map();
  const diskByName = new Map();
  for (const e of fs.readdirSync(outDir, { withFileTypes: true })) {
    if (!e.isDirectory() || isReservedCategory(e.name)) continue; // cutouts are not parts
    const cat = e.name;
    const dir = path.join(outDir, cat);
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile()) continue;
      if (!IMAGE_EXT.has(path.extname(f.name).toLowerCase())) continue;
      const rel = path.join(cat, f.name);
      diskByRel.set(rel, cat);
      const arr = diskByName.get(f.name) ?? [];
      arr.push(rel);
      diskByName.set(f.name, arr);
    }
  }

  let moved = 0;
  let added = 0;
  const claimed = new Set();

  for (const r of Object.values(results)) {
    if (r.placed && diskByRel.has(r.placed)) {
      claimed.add(r.placed);
      const cat = diskByRel.get(r.placed);
      if (r.folder !== cat) { r.folder = cat; r.manual = true; moved++; }
    }
  }
  for (const [src, r] of Object.entries(results)) {
    if (r.placed && claimed.has(r.placed)) continue;
    const base = path.basename(r.placed || src);
    const candidates = (diskByName.get(base) || []).filter((rel) => !claimed.has(rel));
    if (candidates.length === 1) {
      const rel = candidates[0];
      r.placed = rel;
      r.folder = diskByRel.get(rel);
      r.manual = true;
      claimed.add(rel);
      moved++;
    }
  }
  for (const [rel, cat] of diskByRel.entries()) {
    if (claimed.has(rel)) continue;
    const key = path.join(outDir, rel);
    results[key] = {
      placed: rel,
      folder: cat,
      manual: true,
      top3: [{ category: cat, score: 1 }],
    };
    added++;
  }

  writeJson(resultsJson, results);
  writeCsvFiles(results, inventory, projects);
  return { moved, added, total: diskByRel.size };
}

function autoTagBoxesFromSubfolders(targetDir, newIds = null) {
  const results = readJson(resultsJson, {});
  const inventory = readJson(inventoryJson, {});
  const boxes = readJson(boxesJson, []);
  const normTarget = path.resolve(targetDir) + path.sep;
  const targetIds = newIds ? Array.from(newIds) : Object.keys(results);
  let tagged = 0;
  let boxesChanged = false;
  let batchBoxName = null;

  for (const src of targetIds) {
    if (!results[src]) continue;
    const abs = path.resolve(src);
    if (!abs.toLowerCase().startsWith(normTarget.toLowerCase())) continue;
    const rel = abs.slice(normTarget.length);
    const segs = rel.split(path.sep);
    const inv = inventory[src] ?? {};
    if (inv.box) continue;

    let boxName = null;
    if (segs.length >= 2) {
      boxName = segs[0].trim();
    } else if (newIds) {
      // Uploaded loose into root of <Drive folder> -> auto-create next numbered box (1, 2, 3...)
      if (!batchBoxName) batchBoxName = nextBatchBoxName(boxes, inventory);
      boxName = batchBoxName;
    }
    if (!boxName) continue;
    inv.box = boxName;
    inv.updatedAt = new Date().toISOString();
    inventory[src] = inv;
    tagged++;
    if (ensureBoxRecord(boxes, boxName)) boxesChanged = true;
  }

  if (tagged > 0) writeJson(inventoryJson, inventory);
  if (boxesChanged) writeJson(boxesJson, boxes);
  return { tagged, batchBoxName };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

// ---------- Pictures ----------
// Background pictures come from one shared folder outside this repo (--pictures <folder>). They are only read.
const picturesDir = path.resolve(opt('--pictures', path.join(os.homedir(), 'Pictures', 'Pinterest')));
function listPictures() {
  try {
    return fs.readdirSync(picturesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(jpe?g|png|webp)$/i.test(e.name)).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  } catch { return []; }
}

// ---------- Styles ----------
// Every themes/<id>.css is a style the user can choose. "/* Name: ... */" at the top is its name in the menu.
const themesDir = path.join(HERE, 'themes');
const THEME_FILE = /^[a-z0-9-]+\.css$/;
function listThemes() {
  if (!fs.existsSync(themesDir)) return [];
  return fs.readdirSync(themesDir, { withFileTypes: true })
    .filter((e) => e.isFile() && THEME_FILE.test(e.name))
    .map((e) => {
      const id = e.name.slice(0, -4);
      const css = fs.readFileSync(path.join(themesDir, e.name), 'utf8');
      return { id, name: /^\uFEFF?\s*\/\*\s*Name:\s*(.+?)\s*\*\//.exec(css)?.[1] ?? id };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- Small photos for lists ----------
// /img/<photo>?w=480 gives a small copy. Originals are never changed. The cache is in the temp folder and safe to delete.
const THUMB_W = 480;
const thumbDir = path.join(os.tmpdir(), 'mechatronics-thumbs');
const thumbJobs = new Map(); // the same photo is only made once at a time

async function getThumb(abs) {
  const st = fs.statSync(abs);
  const key = crypto.createHash('sha256').update(`${abs}|${st.size}|${st.mtimeMs}|${THUMB_W}`).digest('hex').slice(0, 32);
  const file = path.join(thumbDir, `${key}.jpg`);
  if (!fs.existsSync(file)) {
    if (!thumbJobs.has(key)) {
      thumbJobs.set(key, (async () => {
        const sharp = (await import('sharp')).default;
        fs.mkdirSync(thumbDir, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        await sharp(abs).rotate().resize({ width: THUMB_W, height: THUMB_W * 2, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' }).jpeg({ quality: 80 }).toFile(tmp);
        fs.renameSync(tmp, file);
      })().finally(() => thumbJobs.delete(key)));
    }
    await thumbJobs.get(key);
  }
  return fs.readFileSync(file);
}

// ---------- HTTP server ----------
const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const p = u.pathname;

    if (req.method === 'GET' && p === '/') {
      const html = fs.readFileSync(path.join(HERE, 'app.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (req.method === 'GET' && p === '/api/pictures') {
      return sendJson(res, 200, listPictures());
    }

    if (req.method === 'GET' && p.startsWith('/pictures/')) {
      let name = '';
      try { name = decodeURIComponent(p.slice('/pictures/'.length)); } catch { /* not a valid name */ }
      if (!listPictures().includes(name)) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const picture = fs.readFileSync(path.join(picturesDir, name));
      res.writeHead(200, { 'Content-Type': MIME[path.extname(name).toLowerCase()], 'Cache-Control': 'max-age=60' });
      return res.end(picture);
    }

    if (req.method === 'GET' && p === '/api/themes') {
      return sendJson(res, 200, listThemes());
    }

    if (req.method === 'GET' && p.startsWith('/themes/')) {
      const id = p.slice('/themes/'.length);
      if (!listThemes().some((t) => `${t.id}.css` === id)) {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(path.join(themesDir, id)));
    }

    if (p.startsWith('/api/studio/')) {
      return await studio.handle(req, res, u, { readBody, sendJson, getState: buildState });
    }

    if (req.method === 'GET' && p.startsWith('/img/')) {
      const rel = p.slice(5).split('/').map(decodeURIComponent).join(path.sep);
      const abs = path.resolve(outDir, rel);
      const isCutout = isReservedCategory(path.relative(outDir, abs).split(path.sep)[0]); // only /api/studio may show these
      if (isCutout || !abs.startsWith(outDir + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const ext = path.extname(abs).toLowerCase();
      if (u.searchParams.get('w') === String(THUMB_W) && IMAGE_EXT.has(ext)) {
        let small = null;
        try { small = await getThumb(abs); } catch { /* can't make a small copy: send the original below */ }
        if (small) {
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=60' });
          return res.end(small);
        }
      }
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'max-age=60' });
      return fs.createReadStream(abs).pipe(res);
    }

    if (req.method === 'GET' && p === '/api/state') {
      return sendJson(res, 200, buildState());
    }

    // PATCH single part
    if (req.method === 'PATCH' && p === '/api/parts') {
      const body = await readBody(req);
      const { id } = body;
      if (!id) return sendJson(res, 400, { error: 'Missing id' });
      if (body.category !== undefined && isReservedCategory(body.category)) return sendJson(res, 400, { error: RESERVED_MSG });

      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const boxes = readJson(boxesJson, []);
      const projects = readJson(projectsJson, []);

      const isPhotoPart = Boolean(results[id]);
      const isManualPart = Boolean(inventory[id]?.isManual);
      if (!isPhotoPart && !isManualPart) return sendJson(res, 404, { error: 'Part not found' });

      const inv = inventory[id] ?? (isManualPart ? { isManual: true } : {});
      if (body.name !== undefined) inv.name = String(body.name).trim();
      if (body.qty !== undefined) inv.qty = Math.max(0, parseInt(body.qty, 10) || 0);
      if (body.multiple !== undefined) inv.multiple = Boolean(body.multiple);
      if (body.isInfo !== undefined) inv.isInfo = Boolean(body.isInfo);
      if (body.box !== undefined) {
        inv.box = String(body.box).trim();
        if (inv.box && ensureBoxRecord(boxes, inv.box)) writeJson(boxesJson, boxes);
      }
      if (body.boxOrder !== undefined) {
        const n = parseInt(body.boxOrder, 10);
        inv.boxOrder = (body.boxOrder === null || body.boxOrder === '' || !Number.isFinite(n) || n < 1) ? null : n;
      }
      if (body.notes !== undefined) inv.notes = String(body.notes).trim();
      if (body.verified !== undefined) inv.verified = Boolean(body.verified);
      inv.updatedAt = new Date().toISOString();

      if (body.category !== undefined) {
        const nextCat = sanitizeCategory(body.category);
        if (isPhotoPart) movePartWithMerged(results, inventory, id, nextCat);
        else inv.category = nextCat;
      }

      inventory[id] = inv;
      if (isPhotoPart) writeJson(resultsJson, results);
      writeJson(inventoryJson, inventory);
      syncDriveFiles(results, inventory);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    // POST bulk update parts
    if (req.method === 'POST' && p === '/api/parts/bulk') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids : [];
      if (!ids.length) return sendJson(res, 400, { error: 'No parts selected' });
      if (body.category !== undefined && isReservedCategory(body.category)) return sendJson(res, 400, { error: RESERVED_MSG });

      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const boxes = readJson(boxesJson, []);
      const projects = readJson(projectsJson, []);
      let boxesChanged = false;
      let resultsChanged = false;

      for (const id of ids) {
        const isPhotoPart = Boolean(results[id]);
        const isManualPart = Boolean(inventory[id]?.isManual);
        if (!isPhotoPart && !isManualPart) continue;
        const inv = inventory[id] ?? (isManualPart ? { isManual: true } : {});
        if (body.box !== undefined) {
          inv.box = String(body.box).trim();
          if (inv.box && ensureBoxRecord(boxes, inv.box)) boxesChanged = true;
        }
        if (body.verified !== undefined) inv.verified = Boolean(body.verified);
        if (body.category !== undefined && String(body.category).trim()) {
          const nextCat = sanitizeCategory(body.category);
          if (isPhotoPart) { movePartWithMerged(results, inventory, id, nextCat); resultsChanged = true; }
          else inv.category = nextCat;
        }
        inv.updatedAt = new Date().toISOString();
        inventory[id] = inv;
      }

      if (resultsChanged) writeJson(resultsJson, results);
      if (boxesChanged) writeJson(boxesJson, boxes);
      writeJson(inventoryJson, inventory);
      syncDriveFiles(results, inventory);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, updated: ids.length, state: buildState() });
    }

    // POST merge multiple photos into one physical part (e.g. front & back)
    if (req.method === 'POST' && p === '/api/parts/merge') {
      const body = await readBody(req);
      const primaryId = body.primaryId;
      const mergeIds = (Array.isArray(body.mergeIds) ? body.mergeIds : []).filter((x) => x && x !== primaryId);
      if (!primaryId || !mergeIds.length) return sendJson(res, 400, { error: 'Need primaryId and at least one mergeId' });

      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []);
      if (!results[primaryId]) return sendJson(res, 404, { error: 'Primary photo part not found' });

      const primaryCat = results[primaryId].folder || UNSURE;
      const pInv = inventory[primaryId] ?? {};
      delete pInv.mergedInto;

      for (const sid of mergeIds) {
        if (!results[sid]) continue;
        const sInv = inventory[sid] ?? {};
        // Inherit metadata if primary was blank
        if (!pInv.name && sInv.name) pInv.name = sInv.name;
        if (!pInv.box && sInv.box) pInv.box = sInv.box;
        if (!pInv.notes && sInv.notes) pInv.notes = sInv.notes;
        // Reparent any photos already merged into sid
        for (const [cid, cinv] of Object.entries(inventory)) {
          if (cinv?.mergedInto === sid) cinv.mergedInto = primaryId;
        }
        sInv.mergedInto = primaryId;
        sInv.updatedAt = new Date().toISOString();
        inventory[sid] = sInv;
        moveSinglePhotoCategory(results, sid, primaryCat);
        // Reparent any project links pointing to sid -> primaryId
        for (const proj of projects) {
          const hasPrimary = (proj.parts || []).some((lp) => lp.partId === primaryId);
          proj.parts = (proj.parts || [])
            .map((lp) => (lp.partId === sid ? (hasPrimary ? null : { ...lp, partId: primaryId }) : lp))
            .filter(Boolean);
        }
      }

      if (body.name !== undefined) pInv.name = String(body.name).trim();
      if (body.notes !== undefined) pInv.notes = String(body.notes).trim();
      pInv.updatedAt = new Date().toISOString();
      inventory[primaryId] = pInv;

      writeJson(resultsJson, results);
      writeJson(inventoryJson, inventory);
      writeJson(projectsJson, projects);
      syncDriveFiles(results, inventory);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    // POST split a merged photo back into its own part
    if (req.method === 'POST' && p === '/api/parts/split') {
      const body = await readBody(req);
      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []);

      if (body.id && inventory[body.id]?.mergedInto) {
        delete inventory[body.id].mergedInto;
        inventory[body.id].updatedAt = new Date().toISOString();
      } else if (body.primaryId) {
        for (const inv of Object.values(inventory)) {
          if (inv?.mergedInto === body.primaryId) delete inv.mergedInto;
        }
      } else {
        return sendJson(res, 400, { error: 'Nothing to split' });
      }

      writeJson(inventoryJson, inventory);
      syncDriveFiles(results, inventory);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    // POST set another merged photo as the cover (primary) photo
    if (req.method === 'POST' && p === '/api/parts/set-cover') {
      const body = await readBody(req);
      const { primaryId, newCoverId } = body;
      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []);

      if (!results[primaryId] || !results[newCoverId] || inventory[newCoverId]?.mergedInto !== primaryId) {
        return sendJson(res, 400, { error: 'Invalid primaryId / newCoverId pair' });
      }
      const oldPrimaryInv = { ...(inventory[primaryId] || {}) };
      delete oldPrimaryInv.mergedInto;
      // Transfer part metadata onto newCoverId
      inventory[newCoverId] = { ...oldPrimaryInv, updatedAt: new Date().toISOString() };
      inventory[primaryId] = { mergedInto: newCoverId, updatedAt: new Date().toISOString() };
      for (const [cid, cinv] of Object.entries(inventory)) {
        if (cid !== newCoverId && cinv?.mergedInto === primaryId) cinv.mergedInto = newCoverId;
      }
      for (const proj of projects) {
        proj.parts = (proj.parts || []).map((lp) => (lp.partId === primaryId ? { ...lp, partId: newCoverId } : lp));
      }
      writeJson(inventoryJson, inventory);
      writeJson(projectsJson, projects);
      syncDriveFiles(results, inventory);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, newPrimaryId: newCoverId, state: buildState() });
    }

    // ---------- Possible-same-part pairs ----------
    if (req.method === 'POST' && p === '/api/pairs/dismiss') {
      const body = await readBody(req);
      const { idA, idB } = body;
      if (!idA || !idB) return sendJson(res, 400, { error: 'Need idA and idB' });
      const pairsData = readJson(pairsJson, { dismissed: [], suggested: [] });
      const k = pairKey(idA, idB);
      if (!(pairsData.dismissed || []).some(([a, b]) => pairKey(a, b) === k)) {
        (pairsData.dismissed ??= []).push([idA, idB]);
      }
      pairsData.suggested = (pairsData.suggested || []).filter((item) => pairKey(item.idA ?? item[0], item.idB ?? item[1]) !== k);
      writeJson(pairsJson, pairsData);
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    if (req.method === 'POST' && p === '/api/pairs/suggest') {
      const body = await readBody(req);
      const { idA, idB, reason } = body;
      if (!idA || !idB || idA === idB) return sendJson(res, 400, { error: 'Need distinct idA and idB' });
      const pairsData = readJson(pairsJson, { dismissed: [], suggested: [] });
      const k = pairKey(idA, idB);
      pairsData.dismissed = (pairsData.dismissed || []).filter(([a, b]) => pairKey(a, b) !== k);
      if (!(pairsData.suggested || []).some((item) => pairKey(item.idA ?? item[0], item.idB ?? item[1]) === k)) {
        (pairsData.suggested ??= []).push({ idA, idB, reason: String(reason ?? 'Possible same part (flipped)') });
      }
      writeJson(pairsJson, pairsData);
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    // POST manual part
    if (req.method === 'POST' && p === '/api/parts') {
      const body = await readBody(req);
      const name = String(body.name ?? '').trim();
      if (!name) return sendJson(res, 400, { error: 'Part name is required' });
      if (isReservedCategory(body.category)) return sendJson(res, 400, { error: RESERVED_MSG });

      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const boxes = readJson(boxesJson, []);
      const projects = readJson(projectsJson, []);

      const box = String(body.box ?? '').trim();
      if (box && ensureBoxRecord(boxes, box)) writeJson(boxesJson, boxes);

      const id = `manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      inventory[id] = {
        isManual: true,
        name,
        category: sanitizeCategory(body.category || 'other'),
        qty: Math.max(0, parseInt(body.qty, 10) || 1),
        box,
        notes: String(body.notes ?? '').trim(),
        verified: body.verified !== false,
        updatedAt: new Date().toISOString(),
      };
      writeJson(inventoryJson, inventory);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 201, { ok: true, id, state: buildState() });
    }

    // DELETE manual part only
    if (req.method === 'DELETE' && p === '/api/parts') {
      const body = await readBody(req);
      const { id } = body;
      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []);

      if (results[id] || !inventory[id]?.isManual) {
        return sendJson(res, 400, { error: 'Only manual (no-photo) parts can be deleted here. Photos are never deleted.' });
      }
      delete inventory[id];
      for (const proj of projects) {
        proj.parts = (proj.parts || []).filter((lp) => lp.partId !== id);
      }
      writeJson(inventoryJson, inventory);
      writeJson(projectsJson, projects);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    // ---------- Boxes CRUD ----------
    if (req.method === 'POST' && p === '/api/boxes') {
      const body = await readBody(req);
      const name = String(body.name ?? '').trim();
      if (!name) return sendJson(res, 400, { error: 'Box name is required' });
      const boxes = readJson(boxesJson, []);
      if (boxes.some((b) => b.name.toLowerCase() === name.toLowerCase())) {
        return sendJson(res, 409, { error: `Box "${name}" already exists` });
      }
      const box = {
        id: `box_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        location: String(body.location ?? '').trim(),
        notes: String(body.notes ?? '').trim(),
        createdAt: new Date().toISOString(),
      };
      boxes.push(box);
      writeJson(boxesJson, boxes);
      return sendJson(res, 201, { ok: true, box, state: buildState() });
    }

    if (req.method === 'PATCH' && p === '/api/boxes') {
      const body = await readBody(req);
      const boxes = readJson(boxesJson, []);
      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []);

      let box = boxes.find((b) => b.id === body.id);
      const oldName = box ? box.name : String(body.oldName ?? '').trim();
      const nextName = body.name !== undefined ? String(body.name).trim() : oldName;
      if (!nextName) return sendJson(res, 400, { error: 'Box name cannot be empty' });

      if (!box) {
        box = {
          id: `box_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: nextName,
          location: String(body.location ?? '').trim(),
          notes: String(body.notes ?? '').trim(),
          createdAt: new Date().toISOString(),
        };
        boxes.push(box);
      } else {
        box.name = nextName;
        if (body.location !== undefined) box.location = String(body.location).trim();
        if (body.notes !== undefined) box.notes = String(body.notes).trim();
        box.updatedAt = new Date().toISOString();
      }

      if (oldName && oldName !== nextName) {
        for (const inv of Object.values(inventory)) {
          if (inv.box && inv.box.toLowerCase() === oldName.toLowerCase()) inv.box = nextName;
        }
        writeJson(inventoryJson, inventory);
        syncDriveFiles(results, inventory);
        writeCsvFiles(results, inventory, projects);
      }

      writeJson(boxesJson, boxes);
      return sendJson(res, 200, { ok: true, box, state: buildState() });
    }

    if (req.method === 'DELETE' && p === '/api/boxes') {
      const body = await readBody(req);
      const boxes = readJson(boxesJson, []);
      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []);

      const target = boxes.find((b) => b.id === body.id);
      const targetName = target ? target.name : String(body.name ?? '').trim();
      const nextBoxes = boxes.filter((b) => b.id !== body.id);
      if (targetName) {
        for (const inv of Object.values(inventory)) {
          if (inv.box && inv.box.toLowerCase() === targetName.toLowerCase()) inv.box = '';
        }
      }
      writeJson(boxesJson, nextBoxes);
      writeJson(inventoryJson, inventory);
      syncDriveFiles(results, inventory);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    // ---------- Projects CRUD ----------
    if (req.method === 'POST' && p === '/api/projects') {
      const body = await readBody(req);
      const name = String(body.name ?? '').trim();
      if (!name) return sendJson(res, 400, { error: 'Project name is required' });

      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []);

      const proj = {
        id: `proj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        status: ['idea', 'building', 'done'].includes(body.status) ? body.status : 'idea',
        folder: String(body.folder ?? '').trim(),
        notes: String(body.notes ?? '').trim(),
        parts: Array.isArray(body.parts)
          ? body.parts.map((lp) => ({
            partId: String(lp.partId),
            needed: Math.max(1, parseInt(lp.needed, 10) || 1),
            note: String(lp.note ?? '').trim(),
          }))
          : [],
        missingParts: Array.isArray(body.missingParts)
          ? body.missingParts.map((s) => String(s).trim()).filter(Boolean)
          : [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      projects.push(proj);
      writeJson(projectsJson, projects);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 201, { ok: true, project: proj, state: buildState() });
    }

    if (req.method === 'PATCH' && p === '/api/projects') {
      const body = await readBody(req);
      const { id } = body;
      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []);
      const proj = projects.find((x) => x.id === id);
      if (!proj) return sendJson(res, 404, { error: 'Project not found' });

      if (body.name !== undefined) proj.name = String(body.name).trim() || proj.name;
      if (body.status !== undefined && ['idea', 'building', 'done'].includes(body.status)) proj.status = body.status;
      if (body.folder !== undefined) proj.folder = String(body.folder).trim();
      if (body.notes !== undefined) proj.notes = String(body.notes).trim();
      if (Array.isArray(body.parts)) {
        proj.parts = body.parts.map((lp) => ({
          partId: String(lp.partId),
          needed: Math.max(1, parseInt(lp.needed, 10) || 1),
          note: String(lp.note ?? '').trim(),
        }));
      }
      if (Array.isArray(body.missingParts)) {
        proj.missingParts = body.missingParts.map((s) => String(s).trim()).filter(Boolean);
      }
      proj.updatedAt = new Date().toISOString();

      writeJson(projectsJson, projects);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, project: proj, state: buildState() });
    }

    if (req.method === 'DELETE' && p === '/api/projects') {
      const body = await readBody(req);
      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const projects = readJson(projectsJson, []).filter((x) => x.id !== body.id);
      writeJson(projectsJson, projects);
      writeCsvFiles(results, inventory, projects);
      return sendJson(res, 200, { ok: true, state: buildState() });
    }

    if (req.method === 'POST' && p === '/api/sync') {
      const summary = syncFolders();
      return sendJson(res, 200, { ok: true, summary, state: buildState() });
    }

    if (req.method === 'POST' && p === '/api/drive/sync') {
      const results = readJson(resultsJson, {});
      const inventory = readJson(inventoryJson, {});
      const summary = syncDriveFiles(results, inventory);
      return sendJson(res, 200, { ok: true, summary, state: buildState() });
    }

    if (req.method === 'POST' && p === '/api/sort') {
      if (sortRunning) return sendJson(res, 409, { error: 'Sort is already running' });
      const body = await readBody(req);
      const targetDir = body.source === 'gdrive' ? gdriveDir : inboxDir;
      if (!fs.existsSync(targetDir)) return sendJson(res, 400, { error: `Folder not found: ${targetDir}` });

      // Ensure existing Drive files are linked before sorting so renamed files are never re-imported
      if (body.source === 'gdrive') {
        syncDriveFiles(readJson(resultsJson, {}), readJson(inventoryJson, {}));
      }
      const beforeIds = new Set(Object.keys(readJson(resultsJson, {})));

      sortRunning = true;
      const sortArgs = [path.join(HERE, 'sort.mjs'), targetDir, '--out', outDir, '--labels', labelsFile];
      if (body.redo) sortArgs.push('--redo');

      const output = await new Promise((resolve) => {
        const child = spawn(process.execPath, sortArgs, { cwd: ROOT });
        let out = '';
        child.stdout.on('data', (d) => { out += d.toString(); });
        child.stderr.on('data', (d) => { out += d.toString(); });
        child.on('close', (code) => { sortRunning = false; resolve({ code, out }); });
        child.on('error', (err) => { sortRunning = false; resolve({ code: 1, out: String(err.message ?? err) }); });
      });

      const results = readJson(resultsJson, {});
      const newIds = new Set(Object.keys(results).filter((id) => !beforeIds.has(id)));
      const boxInfo = output.code === 0 ? autoTagBoxesFromSubfolders(targetDir, newIds) : { tagged: 0, batchBoxName: null };
      const inventory = readJson(inventoryJson, {});
      const driveInfo = output.code === 0 ? syncDriveFiles(results, inventory) : { moved: 0, linked: 0 };
      const projects = readJson(projectsJson, []);
      writeCsvFiles(results, inventory, projects);

      let extraNote = '';
      if (boxInfo.tagged) {
        extraNote += `\nAssigned ${boxInfo.tagged} new photo(s) to Box${boxInfo.batchBoxName ? ` "${boxInfo.batchBoxName}"` : 'es'}.`;
      }
      if (driveInfo.moved) {
        extraNote += `\nOrganized & renamed ${driveInfo.moved} file(s) in Google Drive.`;
      }
      return sendJson(res, output.code === 0 ? 200 : 500, {
        ok: output.code === 0,
        output: output.out + extraNote,
        autoTagged: boxInfo.tagged,
        driveMoved: driveInfo.moved,
        state: buildState(),
      });
    }

    res.writeHead(404);
    res.end('Not found');
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: String(err.message ?? err) });
  }
});

writeCsvFiles(readJson(resultsJson, {}), readJson(inventoryJson, {}), readJson(projectsJson, []));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    const url = `http://127.0.0.1:${PORT}`;
    console.log(`Mechatronics Parts & Projects is already running at ${url}`);
    if (!NO_OPEN && process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    }
    process.exit(0);
  }
  throw err;
});

server.listen(PORT, '127.0.0.1', () => {
  studio.clearChecks();
  const url = `http://127.0.0.1:${PORT}`;
  console.log(`Mechatronics Parts & Projects running at ${url}`);
  console.log(`Data folder: ${outDir}`);
  console.log('Press Ctrl+C to stop.');
  if (!NO_OPEN && process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  }
});
