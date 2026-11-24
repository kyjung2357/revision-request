import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

function samePath(left: string, right: string): boolean {
  return path.relative(left, right) === '';
}

async function fileIdentity(name: string) {
  const [real, stat] = await Promise.all([
    fs.realpath(name).catch(() => name),
    fs.stat(name, {bigint: true}).catch(() => undefined),
  ]);
  return {real, stat};
}

/** A dirty editor can name a different path to the same on-disk file. */
export async function findDirtyFile(...names: string[]): Promise<vscode.TextDocument | vscode.NotebookDocument | undefined> {
  const unrelated = new Set<vscode.TextDocument | vscode.NotebookDocument>();
  let targets: Awaited<ReturnType<typeof fileIdentity>>[] | undefined;
  for (;;) {
    // Other editors can become dirty while filesystem identities are being read.
    const dirty = [...vscode.workspace.textDocuments, ...(vscode.workspace.notebookDocuments ?? [])].filter(document =>
      document.isDirty && document.uri.scheme === 'file' && !unrelated.has(document));
    const direct = dirty.find(document => names.some(name => samePath(name, document.uri.fsPath)));
    if (direct || !dirty.length) return direct;
    targets ??= await Promise.all(names.map(fileIdentity));
    for (const document of dirty) {
      const {real, stat} = await fileIdentity(document.uri.fsPath);
      if (targets.some(target => samePath(real, target.real) ||
          (stat && stat.ino !== 0n && stat.ino === target.stat?.ino && stat.dev === target.stat.dev))) {
        if (document.isDirty) return document;
      } else {
        unrelated.add(document);
      }
    }
  }
}

export function findRevisionRequests(limit: number | undefined, folder?: vscode.WorkspaceFolder): Thenable<vscode.Uri[]> {
  const include = folder ? new vscode.RelativePattern(folder, '**/*.rr') : '**/*.rr';
  return vscode.workspace.findFiles(include, '**/{node_modules,.git,.codex-*}/**', limit);
}
