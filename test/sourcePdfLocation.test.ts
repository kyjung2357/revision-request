import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {promisify} from 'node:util';
import {locateSourcePdf} from '../src/sourcePdfLocation';

const article = '\\documentclass{article}\n\\begin{document}\nFirst page.\n\\newpage\n\\input{chapters/part}\n\\end{document}\n';
async function fixture() {
  const base = path.resolve('.codex-source-pdf');
  await fs.mkdir(base, {recursive: true});
  const workspaceRoot = await fs.mkdtemp(path.join(base, 'locator-'));
  const targetPath = path.join(workspaceRoot, 'paper.tex');
  await fs.mkdir(path.join(workspaceRoot, 'chapters'));
  await fs.writeFile(targetPath, article);
  return {workspaceRoot, targetPath, source: article, line: 3};
}

test('locates the original in a configured directory, respecting an explicit subfile root and jobname', async () => {
  const item = await fixture();
  const targetPath = path.join(item.workspaceRoot, 'chapters', 'part.tex');
  const source = '% !TEX root = "../paper.tex"\n\\documentclass[../paper.tex]{subfiles}\n';
  await fs.writeFile(targetPath, source);
  const out = path.join(item.workspaceRoot, 'out paper');
  const pdfPath = path.join(out, 'paper final.pdf');
  await fs.mkdir(out);
  await fs.writeFile(pdfPath, '%PDF-1.4');
  await fs.writeFile(path.join(item.workspaceRoot, 'paper.pdf'), '%PDF-1.4 stale');
  const result = await locateSourcePdf({...item, targetPath, source, outDir: '%DIR%/out %DOCFILE%', jobname: '%DOCFILE% final'});
  assert.equal(result.pdfPath, pdfPath);
  assert.equal(result.location, undefined);
  assert.match(result.notice!, /SyncTeX/);
});

test('discovers the root through a literal include and does not use a review PDF as the original', async () => {
  const item = await fixture();
  const targetPath = path.join(item.workspaceRoot, 'chapters', 'part.tex');
  const source = 'Second page.\n';
  await fs.writeFile(targetPath, source);
  await fs.writeFile(item.targetPath + '.rr.pdf', '%PDF-1.4');
  await assert.rejects(locateSourcePdf({...item, targetPath, source}), /Original PDF not found/);
  await assert.rejects(locateSourcePdf({...item, jobname:'paper.tex.rr'}), /original PDF job name/);
  const pdfPath = path.join(item.workspaceRoot, 'paper.pdf');
  await fs.writeFile(pdfPath, '%PDF-1.4');
  assert.equal((await locateSourcePdf({...item, targetPath, source})).pdfPath, pdfPath);
});

test('rejects path escapes and non-PDF output before any lookup', async () => {
  const item = await fixture();
  await assert.rejects(locateSourcePdf({...item, outDir: '..'}), /workspace/);
  await assert.rejects(locateSourcePdf({...item, jobname: '../other'}), /job name/);
  await assert.rejects(locateSourcePdf({...item, source:'% !TeX root = ../other.tex'}), /workspace/);
  await fs.writeFile(path.join(item.workspaceRoot, 'paper.pdf'), 'not a PDF');
  await assert.rejects(locateSourcePdf(item), /not a PDF/);
});

test('never executes workspace tools or lets SyncTeX prune duplicate sidecars', async t => {
  const item = await fixture();
  const pdfPath = path.join(item.workspaceRoot, 'paper.pdf');
  const record = path.join(item.workspaceRoot, 'paper.synctex');
  await fs.writeFile(pdfPath, '%PDF-1.4');
  await fs.writeFile(record, 'test record');
  const previous = process.env.PATH;
  t.after(() => { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; });
  process.env.PATH = item.workspaceRoot;
  await fs.writeFile(path.join(item.workspaceRoot, process.platform==='win32' ? 'synctex.exe' : 'synctex'), '', {mode:0o755});
  assert.match((await locateSourcePdf(item)).notice!, /unavailable on PATH/);
  await fs.writeFile(record + '.gz', 'second record');
  assert.match((await locateSourcePdf(item)).notice!, /Multiple SyncTeX/);
  assert.equal(await fs.readFile(record, 'utf8'), 'test record');
  assert.equal(await fs.readFile(record + '.gz', 'utf8'), 'second record');
});

test('real SyncTeX locates page two from an included file and a separate auxiliary directory',
  {skip: process.env.RR_TEST_LATEX !== '1'}, async () => {
    const item = await fixture();
    const targetPath = path.join(item.workspaceRoot, 'chapters', 'part.tex');
    const source = '% !TEX root = ../paper.tex\nSecond page.\n\\par\nText on line four.\n';
    await fs.writeFile(targetPath, source);
    const outDir = 'pdf files', auxDir = 'build files', jobname = 'custom';
    for (const dir of [outDir, auxDir]) await fs.mkdir(path.join(item.workspaceRoot, dir));
    await promisify(execFile)('pdflatex', [
      '-no-shell-escape', '-synctex=1', '-interaction=nonstopmode', '-halt-on-error',
      '-output-directory=' + auxDir, '-jobname=' + jobname, 'paper.tex'
    ], {cwd: item.workspaceRoot, windowsHide: true, timeout: 30000});
    const pdfPath = path.join(item.workspaceRoot, outDir, jobname + '.pdf');
    await fs.copyFile(path.join(item.workspaceRoot, auxDir, jobname + '.pdf'), pdfPath);
    const result = await locateSourcePdf({...item, targetPath, source, line: 4, outDir, auxDir, jobname});
    assert.equal(result.pdfPath, pdfPath);
    assert.equal(result.location?.page, 2, result.notice);
    assert.ok(result.location!.x > 0 && result.location!.y > 0);
    assert.equal(result.location!.stalePhrase, undefined);
    assert.equal(await fs.readFile(targetPath,'utf8'), source);
    const changed = source.replace('Text on line four.', 'Since $x_i$ remains bounded and $y_i$ converges, we conclude. % private');
    await fs.writeFile(targetPath, changed);
    const newer = new Date(Date.now() + 5000);
    await fs.utimes(targetPath, newer, newer);
    const stale = await locateSourcePdf({...item, targetPath, source:changed, line:4, outDir, auxDir, jobname});
    assert.deepEqual(stale.location, {...result.location, stalePhrase:'Since remains bounded and converges'});
    assert.equal(await fs.readFile(targetPath,'utf8'), changed);
  });
