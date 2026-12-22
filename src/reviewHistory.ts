import type * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {gzip, gunzip} from 'node:zlib';

const compress = promisify(gzip), decompress = promisify(gunzip);
const limit = 128 * 1024 * 1024;
const digest = (key: string, bytes: Buffer) => createHash('sha256').update(key).update('\0').update(bytes).digest('hex');
type Reference = {archive: string};
function reference(value: unknown): value is Reference {
  return !!value && typeof value === 'object' && 'archive' in value && typeof value.archive === 'string';
}
function directory(context: vscode.ExtensionContext, prefix: string) {
  const root = context.storageUri;
  if (!root || !['file', 'vscode-userdata'].includes(root.scheme) || !path.isAbsolute(root.fsPath)) return;
  return path.join(root.fsPath, 'review-history', prefix.split('.')[1]!);
}

async function readArchive(dir: string, key: string, ref: Reference) {
  if (!/^[a-f0-9]{64}$/.test(ref.archive)) throw new Error('Invalid review history reference.');
  const file = path.join(dir, ref.archive + '.gz');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid review history file.');
  const packed = await fs.readFile(file);
  if (digest(key, packed) !== ref.archive) throw new Error('Review history integrity check failed.');
  return JSON.parse((await decompress(packed, {maxOutputLength: limit})).toString('utf8'));
}

async function archive(dir: string, key: string, value: unknown): Promise<Reference> {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > limit) throw new Error('Review snapshot too large to archive.');
  const packed = await compress(json, {level: 1});
  const ref = {archive: digest(key, packed)};
  const file = path.join(dir, ref.archive + '.gz');
  const handle = await fs.open(file, 'wx', 0o600).catch(error => {
    if (error.code !== 'EEXIST') throw error;
    return undefined;
  });
  if (handle) {
    try { await handle.writeFile(packed); await handle.sync(); }
    finally { await handle.close(); }
  }
  // Retain the original in the memento unless a durable, identical copy exists.
  if (!(await fs.readFile(file)).equals(packed)) throw new Error('Review history write failed.');
  return ref;
}

// A dry run can inspect an inactive review without moving any snapshots.
export async function readReviewValue<T>(context: vscode.ExtensionContext, prefix: string, key: string): Promise<T | undefined> {
  const value = context.workspaceState.get<T | Reference>(key);
  if (!reference(value)) return value;
  const dir = directory(context, prefix);
  if (!dir) throw new Error('Open the original workspace to load its archived review.');
  return readArchive(dir, key, value);
}

// VS Code serializes the entire extension workspace memento on each write.
// Keep just the active pair inline. Move old pairs to workspace-private storage,
// preserving their exact keys for requests reopened after an edit or restart.
// Called only under the per-request tracking lock and outside journal recovery.
export async function selectReviewHistory(context: vscode.ExtensionContext, prefix: string, baseline: string, source: string) {
  const state = context.workspaceState, dir = directory(context, prefix);
  const writes = new Map<string, unknown>();
  for (const key of [baseline, source]) {
    const value = state.get(key);
    if (!reference(value)) continue;
    if (!dir) throw new Error('Open the original workspace to load its archived review.');
    try { writes.set(key, await readArchive(dir, key, value)); }
    catch { throw new Error('The archived review could not be verified. The source and request were kept unchanged.'); }
  }
  if (dir) {
    let ready = false;
    for (const key of state.keys()) {
      if (key === baseline || key === source || !key.startsWith(prefix) ||
          !/^(?:baseline|source)\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(key.slice(prefix.length))) continue;
      const value = state.get(key);
      if (value === undefined || reference(value)) continue;
      try {
        if (!ready) { await fs.mkdir(dir, {recursive: true, mode: 0o700}); ready = true; }
        writes.set(key, await archive(dir, key, value));
      } catch { break; } // No local storage or no free space. Keep remaining records inline.
    }
  }
  // Same tick, so VS Code coalesces the migration into a single memento update.
  if (writes.size) await Promise.all([...writes].map(([key, value]) => state.update(key, value)));
}

// Called only after explicit request deletion. Never traverse or remove unrelated files.
export async function clearReviewHistory(context: vscode.ExtensionContext, prefix: string) {
  const dir = directory(context, prefix);
  if (!dir) return;
  const info = await fs.lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (!info?.isDirectory() || info.isSymbolicLink()) return;
  for (const file of await fs.readdir(dir, {withFileTypes: true})) {
    if (file.isFile() && /^[a-f0-9]{64}\.gz$/.test(file.name)) await fs.unlink(path.join(dir, file.name));
  }
}
