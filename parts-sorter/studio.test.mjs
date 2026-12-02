// Tests for Cutout Studio. Run: node parts-sorter/studio.test.mjs
// Uses only made-up images, a temporary --out folder, a fake --drive folder and its own port.
// Never touches sorted/, photos-inbox/ or Google Drive.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { PIXEL_CHECK_NOTE, checkPixels, isReservedCategory, removeLooseSpecks, rotateAndCrop } from './studio.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-test-'));
const OUT = path.join(TMP, 'sorted'), DRIVE = path.join(TMP, 'drive');
const PORT = 3400 + Math.floor(Math.random() * 50);
const BASE = `http://127.0.0.1:${PORT}`;
const CHECKS = path.join(os.tmpdir(), 'mechatronics-studio-checks', String(PORT));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('PASS', name); }

const W = 800, H = 900;
const isPart = (x, y) => (x >= 300 && x < 500 && y >= 200 && y < 450) || (x >= 394 && x < 406 && y >= 450 && y < 800); // body + long lead
async function photo(file, colour = [30, 60, 150]) {
  const rgb = Buffer.alloc(W * H * 3, 235);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (isPart(x, y)) rgb.set(colour, (y * W + x) * 3);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, await sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer());
}
async function maskPng(keep, w = W, h = H) {
  const rgba = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (keep(x, y)) rgba[(y * w + x) * 4 + 3] = 255;
  return (await sharp(rgba, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer()).toString('base64');
}
async function call(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, cache: res.headers.get('cache-control'), data: type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}
const post = (url, body) => call('POST', url, body);
const work = async (id) => (await call('GET', `/api/studio/work?id=${encodeURIComponent(id)}`)).data;
const photoOf = (state, id) => state.parts.flatMap((p) => p.photos).find((ph) => ph.id === id);
const getState = async () => (await call('GET', '/api/state')).data;
async function saveDraft(id, current, extra = {}) {
  const w = await work(id);
  const r = await post('/api/studio/draft', { id, sourceHash: w.sourceHash, baseRev: w.baseRev, points: [{ x: 400, y: 300, label: 1 }], selectedMask: 0, transform: { rotate: 0, scale: 100 }, current, ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { rev: r.data.rev, sourceHash: w.sourceHash };
}

let server;
async function start() {
  server = spawn(process.execPath, [path.join(HERE, 'app.mjs'), '--port', String(PORT), '--out', OUT, '--drive', DRIVE, '--no-open'], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((ok, fail) => {
    let text = '';
    server.stdout.on('data', (d) => {
      text += d;
      if (text.includes('already running')) fail(new Error('Test port is in use. Run the test again.'));
      if (text.includes('Press Ctrl+C')) ok();
    });
    server.on('exit', () => fail(new Error('Server stopped')));
  });
}
async function stop() {
  if (!server || server.exitCode !== null) return;
  server.removeAllListeners('exit');
  const done = new Promise((r) => server.once('exit', r));
  server.kill();
  await done;
}

try {
  await test('speck cleanup keeps the biggest piece and never fills holes', () => {
    const m = new Uint8Array(100 * 100);
    for (let y = 20; y < 80; y++) for (let x = 20; x < 80; x++) m[y * 100 + x] = x > 45 && x < 55 && y > 45 && y < 55 ? 0 : 255;
    m[5 * 100 + 5] = 255;
    const r = removeLooseSpecks(m, 100, 100, 50);
    assert.equal(r.removed, 1);
    assert.equal(r.mask[505], 0);
    assert.equal(r.mask[50 * 100 + 50], 0, 'hole is still a hole');
    assert.equal(r.mask[30 * 100 + 30], 255);
  });

  await test('rotation never cuts off a part in the corner', async () => {
    const w = 200, h = 140, rgba = Buffer.alloc(w * h * 4);
    let count = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if ((x < 80 && y < 50) || (x < 30 && y < 110)) { rgba.set([x < 40 ? 0 : 40, 0, 0, 255], (y * w + x) * 4); count++; }
    for (const deg of [0, 90, 180, 270]) {
      const { data, info } = await sharp(await rotateAndCrop(sharp, rgba, w, h, deg)).raw().toBuffer({ resolveWithObject: true });
      assert.deepEqual([info.width, info.height], deg % 180 ? [110, 80] : [80, 110]);
      let n = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] === 255) n++;
      assert.equal(n, count);
    }
  });

  await test('pixel check fails for changed pixels and for an empty cutout', async () => {
    const src = path.join(TMP, 'check.png'), cut = path.join(TMP, 'cut.png');
    await photo(src);
    const bytes = fs.readFileSync(src);
    const rgba = await sharp(bytes).ensureAlpha().raw().toBuffer();
    const save = (b) => sharp(b, { raw: { width: W, height: H, channels: 4 } }).png().toFile(cut);
    await save(rgba);
    assert.equal((await checkPixels(sharp, bytes, cut)).ok, true);
    rgba[0] ^= 1;
    await save(rgba);
    assert.equal((await checkPixels(sharp, bytes, cut)).mismatches, 1);
    assert.equal((await checkPixels(sharp, bytes, cut)).ok, false);
    await save(Buffer.alloc(W * H * 4));
    const empty = await checkPixels(sharp, bytes, cut);
    assert.equal(empty.ok, false);
    assert.equal(empty.note, PIXEL_CHECK_NOTE);
  });

  await test('_studio is reserved in every form', () => {
    for (const n of ['_studio', '_STUDIO', ' _studio ', '._studio', '_studio.', '_studio. .']) assert.equal(isReservedCategory(n), true, n);
    for (const n of ['studio', '_unsure', 'capacitors', undefined]) assert.equal(isReservedCategory(n), false);
  });

  // ---------- server ----------
  const A = 'Z:\\gone\\a.png', B = 'Z:\\gone\\b.png'; // like most real ids, these paths don't exist
  const fileA = path.join(OUT, 'capacitors', 'a.png'), fileB = path.join(OUT, 'capacitors', 'b.png');
  await photo(fileA);
  await photo(fileB, [150, 40, 40]);
  await photo(path.join(OUT, '_studio', 'fake.png'));
  fs.writeFileSync(path.join(TMP, 'secret.png'), 'secret');
  const item = (placed) => ({ placed, folder: 'capacitors', top3: [{ category: 'capacitors', score: 1 }] });
  fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({
    [A]: item('capacitors\\a.png'), [B]: item('capacitors\\b.png'),
    bad1: item('..\\secret.png'), bad2: item('_studio\\fake.png'),
  }));
  const originalA = sha(fileA);
  fs.mkdirSync(CHECKS, { recursive: true });
  fs.writeFileSync(path.join(CHECKS, 'old.png'), 'old');
  await start();

  await test('old 100% check files are deleted when the app starts', () => assert.equal(fs.existsSync(path.join(CHECKS, 'old.png')), false));

  await test('a second launch does not delete files the running app is using', async () => {
    fs.mkdirSync(CHECKS, { recursive: true });
    fs.writeFileSync(path.join(CHECKS, 'in-use.png'), 'x');
    const second = spawn(process.execPath, [path.join(HERE, 'app.mjs'), '--port', String(PORT), '--out', OUT, '--drive', DRIVE, '--no-open'], { stdio: 'ignore' });
    await new Promise((r) => second.once('exit', r));
    assert.equal(fs.existsSync(path.join(CHECKS, 'in-use.png')), true);
    fs.rmSync(path.join(CHECKS, 'in-use.png'));
  });

  await test('photos only come from results[id].placed inside the sorted folder', async () => {
    const w = await work(A);
    assert.deepEqual([w.width, w.height, w.fullW, w.fullH], [W, H, W, H]);
    for (const [id, status] of [['bad1', 403], ['bad2', 403], [fileA, 404], ['__proto__', 404], ['constructor', 404]]) {
      assert.equal((await call('GET', `/api/studio/work?id=${encodeURIComponent(id)}`)).status, status, id);
    }
    assert.equal((await call('GET', '/img/_studio/fake.png')).status, 404);
    assert.equal((await call('GET', '/img/_STUDIO/fake.png')).status, 404);
  });

  await test('Sync adds 1 normal photo and no files from _studio', async () => {
    await photo(path.join(OUT, 'diodes', 'new.png'), [0, 0, 0]);
    const r = await post('/api/sync', {});
    assert.equal(r.status, 200);
    assert.equal(r.data.summary.added, 1);
    const all = r.data.state.parts.map((p) => p.file);
    assert.ok(all.includes('diodes\\new.png'));
    assert.equal(r.data.state.categories.includes('_studio'), false);
  });

  await test('category _studio is rejected (400) and the photo is not moved', async () => {
    for (const category of ['_studio', '_STUDIO', '_studio.']) {
      assert.equal((await call('PATCH', '/api/parts', { id: A, category })).status, 400);
      assert.equal((await post('/api/parts/bulk', { ids: [A], category })).status, 400);
      assert.equal((await post('/api/parts', { name: 'x', category })).status, 400);
    }
    assert.equal(fs.existsSync(fileA), true);
    assert.equal((await getState()).parts.find((p) => p.id === A).category, 'capacitors');
  });

  const full = await maskPng(isPart);
  const cut = await maskPng((x, y) => isPart(x, y) && y < 650);
  let first;

  await test('drafts: old versions, wrong sizes and empty masks are rejected; saved work is restored', async () => {
    const w = await work(A);
    const base = { id: A, sourceHash: w.sourceHash, baseRev: w.baseRev, points: [], transform: {} };
    assert.equal((await post('/api/studio/draft', { ...base, current: await maskPng(() => true, 10, 10) })).status, 400);
    assert.equal((await post('/api/studio/draft', { ...base, sourceHash: 'x', current: full })).status, 409);
    assert.equal((await post('/api/studio/draft', { ...base, baseRev: 'old', current: full })).status, 409);
    assert.equal((await post('/api/studio/draft', { ...base, points: [{ x: 9999, y: 1, label: 1 }] })).status, 400);
    const e = await saveDraft(A, await maskPng(() => false));
    assert.equal((await post('/api/studio/render', { id: A, rev: e.rev })).status, 400);
    first = await saveDraft(A, cut, { before: full });
    const again = await work(A);
    assert.equal(again.draft.selectedMask, 0);
    assert.deepEqual(again.draft.points, [{ x: 400, y: 300, label: 1 }]);
    assert.ok(again.draft.current && again.draft.before);
    assert.equal(fs.readdirSync(path.join(OUT, '_studio')).filter((f) => f.includes('_draft_')).length, 2, 'old draft files are cleaned up');
  });

  let r1;
  await test('only one render at a time; the result is unapproved and the original is still shown', async () => {
    const both = await Promise.all([post('/api/studio/render', { id: A, rev: first.rev }), post('/api/studio/render', { id: A, rev: first.rev })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    r1 = both.find((r) => r.status === 200).data.render;
    assert.equal(r1.pixelCheck.ok, true);
    const ph = photoOf(await getState(), A);
    assert.equal(ph.studioStatus, 'unapproved');
    assert.equal(ph.studioUrl, '');
    assert.equal((await call('GET', `/api/studio/image?id=${encodeURIComponent(A)}&render=${r1.renderId}`)).status, 404);
    assert.equal((await call('GET', `/img/_studio/${r1.image}`)).status, 404);
    const img = await call('GET', `/api/studio/preview?id=${encodeURIComponent(A)}&render=${r1.renderId}`);
    assert.equal(img.cache, 'no-store');
    const meta = await sharp(img.data).metadata();
    assert.deepEqual([meta.width, meta.height], [1000, 1000]);
  });

  await test('the 100% check shows the full photo, so a cut-off lead can be seen', async () => {
    const pixel = async (url) => {
      const r = await call('GET', url);
      assert.equal(r.status, 200, url);
      const { data, info } = await sharp(r.data).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      assert.deepEqual([info.width, info.height], [W, H]);
      return [...data.subarray((780 * W + 400) * 3, (780 * W + 400) * 3 + 3)]; // on the lead, below where the mask ends
    };
    const q = `id=${encodeURIComponent(A)}&render=${r1.renderId}`;
    assert.deepEqual(await pixel(`/api/studio/photo?id=${encodeURIComponent(A)}&hash=${first.sourceHash}`), [30, 60, 150]);
    assert.deepEqual(await pixel(`/api/studio/check?${q}&name=before`), [30, 60, 150]);
    assert.deepEqual(await pixel(`/api/studio/check?${q}&name=after`), [226, 229, 234]);
    const over = await pixel(`/api/studio/check?${q}&name=overlay`);
    assert.ok(over[0] > over[1], 'removed pixels are red');
  });

  const approve = (renderId, sourceHash, id = A) => post('/api/studio/approve', { id, renderId, sourceHash });
  let r2;
  await test('old approvals are rejected; each render keeps its own files', async () => {
    const maskFile = path.join(OUT, '_studio', r1.mask), before = sha(maskFile);
    const d = await saveDraft(A, full);
    assert.equal((await approve(r1.renderId, first.sourceHash)).status, 409, 'the mask changed after this render');
    r2 = (await post('/api/studio/render', { id: A, rev: d.rev })).data.render;
    assert.notEqual(r1.renderId, r2.renderId);
    assert.equal(sha(maskFile), before);
    assert.equal((await approve(r1.renderId, first.sourceHash)).status, 409);
    assert.equal((await approve(r2.renderId, 'wrong')).status, 409);
    assert.equal((await post('/api/studio/status', { id: A, sourceHash: first.sourceHash, status: 'approved' })).status, 400);
  });

  await test('an approved cutout is shown, also after moving and merging; a new render is unapproved', async () => {
    const ok = await approve(r2.renderId, first.sourceHash);
    assert.equal(ok.status, 200);
    let ph = photoOf(ok.data.state, A);
    assert.ok(ph.studioUrl.includes(r2.renderId));
    assert.equal(ph.imgUrl, '/img/capacitors/a.png', 'the original is still available');
    const img = await call('GET', ph.studioUrl);
    assert.equal(img.status, 200);
    assert.equal(img.cache, 'no-store');
    assert.equal((await call('PATCH', '/api/parts', { id: A, category: 'diodes' })).status, 200);
    assert.ok(photoOf(await getState(), A).studioUrl);
    const merged = await post('/api/parts/merge', { primaryId: B, mergeIds: [A] });
    assert.equal(merged.status, 200);
    assert.ok(photoOf(merged.data.state, A).studioUrl);
    assert.equal(photoOf(merged.data.state, B).studioUrl, '');
    assert.equal((await post('/api/parts/split', { id: A })).status, 200);
    const d = await saveDraft(A, full);
    assert.ok(photoOf(await getState(), A).studioUrl, 'editing a draft keeps the approved cutout');
    r2 = (await post('/api/studio/render', { id: A, rev: d.rev })).data.render;
    assert.equal(photoOf(await getState(), A).studioUrl, '');
    assert.equal((await approve(r2.renderId, first.sourceHash)).status, 200);
  });

  await test('a changed cutout file, "retake" or a replaced photo shows the original', async () => {
    const placed = path.join(OUT, 'capacitors', 'a.png'); // merging moved it back with B
    assert.equal(sha(placed), originalA, 'the original was never changed');
    const img = path.join(OUT, '_studio', r2.image), good = fs.readFileSync(img);
    fs.writeFileSync(img, 'damaged');
    assert.equal(photoOf(await getState(), A).studioStatus, 'changed');
    fs.writeFileSync(img, good);
    assert.ok(photoOf(await getState(), A).studioUrl);

    const retake = await post('/api/studio/status', { id: A, sourceHash: first.sourceHash, status: 'retake', notes: 'lead hidden' });
    assert.equal(photoOf(retake.data.state, A).studioUrl, '');
    assert.equal((await work(A)).notes, 'lead hidden');
    assert.equal((await approve(r2.renderId, first.sourceHash)).status, 200);

    const url = photoOf(await getState(), A).studioUrl;
    await photo(placed, [1, 2, 3]);
    assert.equal(photoOf(await getState(), A).studioUrl, '');
    assert.equal((await call('GET', url)).status, 404, 'an open page also stops getting the old cutout');
    assert.equal((await approve(r2.renderId, first.sourceHash)).status, 409);
    const w = await work(A);
    assert.equal(w.draft, null, 'the old mask is not used for the new photo');
    assert.equal(w.render, null);
  });

  await test('a photo or draft changed during a render can\'t leave a wrong approved cutout', async () => {
    const d = await saveDraft(B, full);
    const p = post('/api/studio/render', { id: B, rev: d.rev });
    const save = await saveDraft(B, cut).then(() => true);
    const r = await p;
    assert.equal(save, true);
    assert.ok([200, 409].includes(r.status));
    if (r.status === 200) assert.equal((await approve(r.data.render.renderId, d.sourceHash, B)).status, 409);
    assert.equal(photoOf(await getState(), B).studioUrl, '');
  });

  await test('closing the editor deletes its 100% check files', async () => {
    await saveDraft(B, full).then((d) => post('/api/studio/render', { id: B, rev: d.rev }));
    const key = crypto.createHash('sha256').update(B).digest('hex').slice(0, 12);
    const mine = () => fs.readdirSync(CHECKS).filter((f) => f.startsWith(key)).length;
    assert.ok(mine() > 0);
    await post('/api/studio/close', { id: B });
    assert.equal(mine(), 0);
  });

  await test('render with null current mask returns 400 (never 500); missing draft file returns 409', async () => {
    const nullDraft = await saveDraft(B, null);
    assert.equal((await post('/api/studio/render', { id: B, rev: nullDraft.rev })).status, 400);
    const validDraft = await saveDraft(B, full);
    const st = JSON.parse(fs.readFileSync(path.join(OUT, 'studio.json'), 'utf8'));
    fs.rmSync(path.join(OUT, '_studio', st[B].draft.current), { force: true });
    assert.equal((await post('/api/studio/render', { id: B, rev: validDraft.rev })).status, 409);
  });

  await test('close during an active render or from a second window does not delete in-use check files', async () => {
    const d = await saveDraft(B, full);
    // Open two editor windows on the same photo
    assert.equal((await call('GET', `/api/studio/work?id=${encodeURIComponent(B)}&session=win1`)).status, 200);
    assert.equal((await call('GET', `/api/studio/work?id=${encodeURIComponent(B)}&session=win2`)).status, 200);
    // Start render in win1 and fire close from win2 while rendering
    const renderPromise = post('/api/studio/render', { id: B, rev: d.rev, session: 'win1' });
    await post('/api/studio/close', { id: B, session: 'win2' });
    const ren = await renderPromise;
    assert.equal(ren.status, 200, JSON.stringify(ren.data));
    assert.equal(ren.data.render.pixelCheck.ok, true);
    const rid = ren.data.render.renderId;
    // win1 is still open, so its 100% check files must still exist
    assert.equal((await call('GET', `/api/studio/check?id=${encodeURIComponent(B)}&render=${rid}&name=after`)).status, 200);
    assert.equal((await call('GET', `/api/studio/check?id=${encodeURIComponent(B)}&render=${rid}&name=overlay`)).status, 200);
    // Closing win2 again still keeps win1's files
    await post('/api/studio/close', { id: B, session: 'win2' });
    assert.equal((await call('GET', `/api/studio/check?id=${encodeURIComponent(B)}&render=${rid}&name=after`)).status, 200);
    // Once win1 also closes, the check files are deleted
    await post('/api/studio/close', { id: B, session: 'win1' });
    assert.equal((await call('GET', `/api/studio/check?id=${encodeURIComponent(B)}&render=${rid}&name=after`)).status, 404);
  });

  await test('app.html inline JavaScript parses without syntax errors', () => {
    const html = fs.readFileSync(path.join(HERE, 'app.html'), 'utf8');
    const m = html.match(/<script>([\s\S]*)<\/script>/);
    assert.ok(m, 'inline script block exists');
    new Function(m[1]);
  });

  await test('the offline model finds a part (and handles several requests at once)', async () => {
    const ids = [A, B, path.join(OUT, 'diodes', 'new.png')];
    const jobs = [];
    for (const id of [...ids, ...ids]) {
      const w = await work(id);
      jobs.push(post('/api/studio/segment', { id, sourceHash: w.sourceHash, points: [{ x: 400, y: 300, label: 1 }, { x: 50, y: 50, label: 0 }] }));
    }
    for (const r of await Promise.all(jobs)) {
      assert.equal(r.status, 200, JSON.stringify(r.data).slice(0, 300));
      assert.equal(r.data.masks.length, 3);
    }
    const w = await work(B);
    assert.equal((await post('/api/studio/segment', { id: B, sourceHash: w.sourceHash, points: [{ x: 1, y: 1, label: 0 }] })).status, 400);
  });

  await test('a damaged studio.json shows originals and is never overwritten', async () => {
    const file = path.join(OUT, 'studio.json');
    const w = await work(B);
    fs.writeFileSync(file, '{ damaged');
    const s = await getState();
    assert.equal(s.stats.studioCount, 0);
    const r = await post('/api/studio/draft', { id: B, sourceHash: w.sourceHash, baseRev: w.baseRev, points: [], current: full });
    assert.equal(r.status, 500);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ damaged');
  });

  assert.equal(fs.existsSync(DRIVE), false, 'the fake Drive folder was never created');
  console.log(`\nAll ${passed} tests passed.`);
} finally {
  await stop();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(CHECKS, { recursive: true, force: true });
}
