import * as vscode from 'vscode';
import type {ReviewService} from './extension';
import {McpBridgeError, type PendingEntry} from './mcpTypes';
import {onlyKeys, message} from './mcpProposals';
import {DEFAULT_TAG_TYPES, tagBase, validateTagType} from './reviewTags';
import type {RevisionRequest} from './request';

const storageKey = (folder: string) => 'mcp.reviewTagTypes.v1.' + folder;

function names(input: unknown): string[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || !input.length || input.length > 16 || new Set(input).size !== input.length) {
    throw new McpBridgeError('INVALID_ARGUMENT', 'Provide 1 to 16 different tag types per list.');
  }
  try { return input.map(name => validateTagType(name)); }
  catch (error) { throw new McpBridgeError('INVALID_ARGUMENT', message(error)); }
}

/** Only the local reviewer can change the catalog. A .rr file can carry
 * existing assignments between workspaces but cannot grant new tag types. */
export class McpTagTypes {
  private readonly prompting = new Set<string>();

  constructor(private readonly state: vscode.Memento, private readonly service: ReviewService) {}

  list(folder: string) {
    const active = this.state.get<string[]>(storageKey(folder), [...DEFAULT_TAG_TYPES]);
    const defaults = new Set<string>(DEFAULT_TAG_TYPES);
    return {builtIn: DEFAULT_TAG_TYPES.filter(name => active.includes(name)), custom: active.filter(name => !defaults.has(name))};
  }

  // Include the entire saved request, even when the agent asks for one page.
  // A hidden number can become active again on Undo and must not be suggested.
  nextNumbers(folder: string, request: RevisionRequest): Record<string, number> {
    const {builtIn, custom} = this.list(folder);
    const used = new Set(request.request.flatMap(entry => entry.undoTags ?? entry.tags ?? []));
    return Object.fromEntries([...builtIn, ...custom].map(type => {
      let number = 1;
      while (used.has(type + '-' + number)) number++;
      return [type, number];
    }));
  }

  check(folder: string, entries: PendingEntry[], previous?: RevisionRequest) {
    const {builtIn, custom} = this.list(folder);
    const allowed = new Set([...builtIn, ...custom]);
    for (const entry of entries) {
      if (!entry.tags?.length) continue;
      const prior = entry.entryIndex === undefined ? undefined : previous?.request[entry.entryIndex]?.tags;
      for (const tag of entry.tags) {
        const type = tagBase(tag);
        if (!allowed.has(type) && !prior?.includes(tag)) {
          throw new McpBridgeError('UNKNOWN_TAG_TYPE', 'Unknown tag type "' + type +
            '". List registered types with rr_list_tag_types or request approval with rr_update_tag_types.');
        }
      }
    }
  }

  async update(folder: vscode.WorkspaceFolder, args: Record<string, unknown>, signal?: AbortSignal) {
    onlyKeys(args, ['add', 'remove']);
    const key = folder.uri.toString();
    const add = names(args.add), remove = names(args.remove);
    if (!(add.length || remove.length) || add.some(name => remove.includes(name))) {
      throw new McpBridgeError('INVALID_ARGUMENT', 'Supply add or remove. Each tag type may appear only once.');
    }
    const current = this.list(key);
    const active = new Set<string>([...current.builtIn, ...current.custom]);
    const additions = add.filter(name => !active.has(name));
    const removals = remove.filter(name => active.has(name));
    if (!additions.length && !removals.length) return current;
    if (this.prompting.has(key)) throw new McpBridgeError('BUSY', 'A tag type change is awaiting approval in this folder.');
    this.prompting.add(key);
    try {
      const detail = [folder.uri.fsPath, additions.length && 'Add: ' + additions.join(', '),
        removals.length && 'Remove: ' + removals.join(', '),
        'Agents can use registered types and their numbered variants without further prompts. Existing tags and review decisions stay unchanged.']
        .filter(Boolean).join('\n\n');
      const choice = await vscode.window.showWarningMessage('Allow this agent to change review tag types?', {modal: true, detail}, 'Allow');
      signal?.throwIfAborted();
      if (choice !== 'Allow') throw new McpBridgeError('TAG_TYPES_DENIED', 'The tag type change was not approved. Keep the current types.');
      // Queue only the write, never the dialog. Proposal writes validate their
      // tag assignments in this same queue so revoked types cannot slip through.
      return await this.service.runExclusive(async () => {
        signal?.throwIfAborted();
        if (!vscode.workspace.isTrusted || !vscode.workspace.workspaceFolders?.some(f => f.uri.toString() === key)) {
          throw new McpBridgeError('UNTRUSTED_WORKSPACE', 'Tag changes require the same trusted folder.');
        }
        for (const name of removals) active.delete(name);
        for (const name of additions) active.add(name);
        await this.state.update(storageKey(key), [...active].sort());
        return this.list(key);
      }, signal);
    } finally { this.prompting.delete(key); }
  }
}
