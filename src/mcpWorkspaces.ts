import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {BridgeClient} from './mcpBridge';
import {McpBridgeError} from './mcpTypes';

export const MAX_MCP_WORKSPACES = 16;
export interface WorkspaceRoute {workspaceUri?: string; bridge: Pick<BridgeClient, 'call'>}

/** Match equivalent local URIs while retaining the registry's exact configured URI. */
export function workspaceKey(uri: string): string {
  try {
    if (typeof uri !== 'string' || uri.length > 4096 || !/^file:\/\/\//i.test(uri) || /[?#\\\u0000-\u0020]/.test(uri)) throw new Error();
    const value = new URL(uri);
    if (value.protocol !== 'file:' || value.host || value.username || value.password || value.search || value.hash) throw new Error();
    const local = fileURLToPath(value);
    if (!path.isAbsolute(local) || local.includes('\0') || (process.platform === 'win32' && /^[\\/]{2}/.test(local))) throw new Error();
    const resolved = path.resolve(local);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch { throw new McpBridgeError('INVALID_WORKSPACE', 'Use a local file URI from rr_list_workspaces or Copy MCP Configuration.'); }
}

export function uniqueWorkspaceUris(uris: string[]): string[] {
  const unique = new Map<string, string>();
  for (const uri of uris) {const key = workspaceKey(uri); if (!unique.has(key)) unique.set(key, uri);}
  if (!unique.size || unique.size > MAX_MCP_WORKSPACES) throw new McpBridgeError('INVALID_WORKSPACE', 'Configure between 1 and 16 local workspaces.');
  return [...unique.values()];
}

/** Selection is per call: shared MCP clients never change each other's current folder. */
export class WorkspaceRouter {
  readonly routes: readonly WorkspaceRoute[];
  private readonly byKey = new Map<string, WorkspaceRoute>();
  constructor(bridge: Pick<BridgeClient, 'call'>, options: {workspaceUri?: string; workspaces?: readonly WorkspaceRoute[]} = {}) {
    const entries = options.workspaces ?? [{workspaceUri: options.workspaceUri, bridge}];
    if (!entries.length || entries.length > MAX_MCP_WORKSPACES) throw new Error('Configure between 1 and 16 local workspaces.');
    this.routes = entries.map(route => ({...route}));
    for (const route of this.routes) {
      if (!route.workspaceUri) {if (this.routes.length > 1) throw new Error('Each configured workspace needs a URI.'); continue;}
      const key = workspaceKey(route.workspaceUri);
      if (this.byKey.has(key)) throw new Error('Duplicate configured workspace.');
      this.byKey.set(key, route);
    }
  }
  select(uri?: string): WorkspaceRoute {
    if (uri === undefined) {
      if (this.routes.length === 1) return this.routes[0]!;
      throw new McpBridgeError('WORKSPACE_REQUIRED', 'Multiple workspaces are registered. Call rr_list_workspaces and pass the intended workspaceUri on every workspace tool call.');
    }
    const route = this.byKey.get(workspaceKey(uri));
    if (!route) throw new McpBridgeError('WORKSPACE_NOT_CONFIGURED', 'This workspace is not registered. Use rr_list_workspaces; add its generated configuration with configure.cjs --add, then reconnect.');
    return route;
  }
}
