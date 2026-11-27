// Tests for the png-squeeze entry (TDD). Run: node --test tests/test.mjs
// Uses the kit's own decoder (scorer/checker/png.mjs) as the independent oracle.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';

const KIT = '/home/hatch/workspace/makefun/bounties/png-squeeze-01-run-20261127/png-squeeze-01-run-20261127-kit';
const REPO = '/home/hatch/workspace/makefun/bounties/png-squeeze-01-run-20261127/repo';
const WORK = '/tmp/squeeze-work/test';
const { decodePng } = await import(KIT + '/program/scorer/checker/png.mjs');
const main = await import(REPO + '/main.ts');

const sha256 = (b) => createHash('sha256').update(b).digest('hex');

function runMain(inDir, outDir) {
  rmSync(outDir, { recursive: true, force: true });
  const t0 = Date.now();
  const r = spawnSync('node', [join(REPO, 'main.ts')], {
    env: { ...process.env, MAKEFUN_INPUT_DIR: inDir, MAKEFUN_OUTPUT_DIR: outDir },
    encoding: 'utf8',
  });
  const ms = Date.now() - t0;
  assert.equal(r.status, 0, 'main.ts exit 0, stderr: ' + r.stderr);
  return ms;
}

// Small synthetic RGBA images, including fully transparent pixels with nonzero colour.
function synthImage(w, h, fn) {
  const rgba = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b, a] = fn(x, y);
    const o = (y * w + x) * 4;
    rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
  }
  return rgba;
}

test('decode: stored RGBA practice input reads 1280x720', () => {
  const bytes = new Uint8Array(readFileSync(join(KIT, 'practice/input/i001/image.png')));
  const mine = main.decodePng(bytes);
  assert.equal(mine.ok, true, mine.why ?? '');
  assert.equal(mine.width, 1280);
  assert.equal(mine.height, 720);
  assert.equal(mine.rgba.length, 1280 * 720 * 4);
  const kit = decodePng(bytes);
  assert.deepEqual(Buffer.from(mine.rgba), Buffer.from(kit.rgba));
});

test('round-trip: synthetic images decode exactly via the kit decoder (incl. alpha 0 with colour)', () => {
  const cases = [
    synthImage(8, 4, (x, y) => [x * 30 % 256, y * 60 % 256, (x + y) * 17 % 256, 255]),
    synthImage(16, 8, (x, y) => [200, 30, 90, 0]), // fully transparent, nonzero colour
    synthImage(16, 8, (x, y) => (x < 8 ? [10, 20, 30, 0] : [10, 20, 30, 255])), // tRNS-key case
    synthImage(32, 16, (x, y) => [x % 4 * 64, x % 4 * 64, x % 4 * 64, 255]), // grey, <=256 colours
    synthImage(32, 16, (x, y) => [128, 128, 128, (x * 7 + y) % 256]), // grey+alpha
    synthImage(64, 32, (x, y) => [(x * 13 + y * 7) % 256, (x * 5 + y * 11) % 256, (x * 3 + y * 17) % 256, 255]),
  ];
  for (const rgba of cases) {
    const png = main.encodePng(rgba, rgba.length === 8 * 4 * 4 ? 8 : rgba.length === 16 * 8 * 4 ? 16 : rgba.length === 32 * 16 * 4 ? 32 : 64,
      rgba.length === 8 * 4 * 4 ? 4 : rgba.length === 16 * 8 * 4 ? 8 : rgba.length === 32 * 16 * 4 ? 16 : 32);
    const back = decodePng(png);
    assert.equal(back.ok, true, back.why ?? '');
    assert.deepEqual(Buffer.from(back.rgba), Buffer.from(rgba));
  }
});

test('deflate: optimal encoder round-trips through node zlib (runs, matches, literals)', () => {
  const bufs = [
    Buffer.alloc(100000, 0),
    Buffer.from(Array.from({ length: 50000 }, (_, i) => (i * 7 + (i >> 8)) % 256)),
    Buffer.concat([Buffer.from('hello world '.repeat(5000)), Buffer.alloc(20000, 65)]),
  ];
  for (const b of bufs) {
    const z = main.deflateOptimal(new Uint8Array(b));
    assert.equal(Buffer.from(inflateSync(z)).equals(b), true, 'inflate mismatch len ' + b.length);
  }
});

test('deflate: optimal beats zlib level 9 on repetitive data', () => {
  const b = new Uint8Array(200000);
  for (let i = 0; i < b.length; i++) b[i] = (i % 997 < 500 ? (i * 3) % 251 : 0);
  const mine = main.deflateOptimal(b).length;
  const zlib9 = deflateSync(b, { level: 9 }).length;
  assert.ok(mine <= zlib9, `optimal ${mine} should beat zlib9 ${zlib9}`);
});

test('practice: run main.ts, outputs exact + <= 4 MiB + deterministic + fast', () => {
  const out1 = join(WORK, 'out1');
  const out2 = join(WORK, 'out2');
  const ms1 = runMain(join(KIT, 'practice/input'), out1);
  const ms2 = runMain(join(KIT, 'practice/input'), out2);
  assert.ok(ms1 < 60000, `run took ${ms1} ms, must be < 60 s`);
  const manifest = JSON.parse(readFileSync(join(KIT, 'practice/reference/manifest.json'), 'utf8'));
  for (const inst of manifest.instances) {
    const p1 = join(out1, inst.id, 'image.png');
    const p2 = join(out2, inst.id, 'image.png');
    assert.ok(existsSync(p1), 'missing ' + p1);
    assert.ok(statSync(p1).size <= 4194304, inst.id + ' over 4 MiB');
    assert.equal(sha256(readFileSync(p1)), sha256(readFileSync(p2)), inst.id + ' not deterministic');
    const ref = decodePng(new Uint8Array(readFileSync(join(KIT, 'practice/reference', inst.id, 'image.png'))));
    const got = decodePng(new Uint8Array(readFileSync(p1)));
    assert.equal(got.ok, true, inst.id + ': ' + (got.why ?? ''));
    assert.deepEqual(Buffer.from(got.rgba), Buffer.from(ref.rgba), inst.id + ' pixels differ');
  }
  // score with the kit scorer
  const scoresDir = join(WORK, 'scores');
  mkdirSync(scoresDir, { recursive: true });
  const r = spawnSync('node', [join(KIT, 'program/scorer/score.ts')], {
    env: { ...process.env, MAKEFUN_OUTPUT_DIR: out1, MAKEFUN_REFERENCE_DIR: join(KIT, 'practice/reference'), MAKEFUN_SCORES_DIR: scoresDir },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, 'scorer failed: ' + r.stderr);
  const scores = JSON.parse(readFileSync(join(scoresDir, 'scores.json'), 'utf8'));
  assert.equal(scores.passed, 1, 'not all instances answered');
  assert.ok(scores.score >= 750000, `practice score ${scores.score} below 750000 target`);
  console.log('practice scores:', JSON.stringify(scores), `run1 ${ms1} ms run2 ${ms2} ms`);
});
