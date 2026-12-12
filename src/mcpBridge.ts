import * as net from 'node:net';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  BRIDGE_MAX_BYTES, BRIDGE_METHODS, BRIDGE_PROTOCOL, McpBridgeError,
  type BridgeManifest, type BridgeMethod, type BridgeRequest, type BridgeResponse,
  type McpHandler, type McpWorkspace
} from './mcpTypes';
import {workspaceKey} from './mcpWorkspaces';

const MAX_WAIT_MS = 30_000;
const MAX_PROBE_MS = 2_500;
const MAX_REGISTRY_FILES = 2_048;
const BATCH_SIZE = 8;
const cancelled = () => new McpBridgeError('REQUEST_CANCELLED', 'The local MCP request was cancelled.');
const timedOut = () => new McpBridgeError('BRIDGE_TIMEOUT', 'VS Code did not respond within the local MCP deadline.');
const incomplete = () => new McpBridgeError('DISCOVERY_INCOMPLETE', 'Could not verify every matching VS Code window. Check the local bridge registry and try again.');

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function sameSecret(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
function errorResult(error: unknown): {code: string; message: string} {
  return {code: error instanceof McpBridgeError ? error.code : 'REQUEST_FAILED',
    message: error instanceof Error ? error.message : 'The request failed.'};
}
function receiveFrame(socket: net.Socket, callback: (frame: Buffer) => void, reject: (error: Error) => void) {
  let chunks: Buffer[] = [], length = 0, done = false;
  const data = (chunk: Buffer) => {
    if (done) return;
    length += chunk.length;
    if (length > BRIDGE_MAX_BYTES) {
      done = true; chunks = []; socket.removeListener('data', data);
      reject(new McpBridgeError('MESSAGE_TOO_LARGE', 'The local MCP message exceeds its size limit.')); return;
    }
    const end = chunk.indexOf(10);
    if (end === -1) { chunks.push(chunk); return; }
    done = true;
    socket.removeListener('data', data);
    if (chunk.subarray(end + 1).toString('utf8').trim()) {
      chunks = []; reject(new McpBridgeError('INVALID_MESSAGE', 'Send one message per local connection.')); return;
    }
    chunks.push(chunk.subarray(0, end));
    const frame = Buffer.concat(chunks);
    chunks = [];
    callback(frame);
  };
  socket.on('data', data);
  socket.once('end', () => { if (!done) { done = true; reject(new McpBridgeError('CONNECTION_CLOSED', 'The local bridge closed before responding.')); } });
}

export interface McpBridge {
  instanceId: string;
  registryDir: string;
  publish(): Promise<void>;
  dispose(): Promise<void>;
}

// Only the VS Code host that owns this private registry performs maintenance.
// In particular, a sandboxed stdio client may not be able to see host PIDs.
// A slow bridge, a reused PID or a permission failure is not proof of exit.
function ownerExited(pid: number): boolean {
  if (pid === process.pid || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function pruneExitedInstances(directory: string): Promise<void> {
  const names = (await fs.readdir(directory)).filter(name =>
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/.test(name));
  const inspect = async (name: string) => {
    const filename = path.join(directory, name);
    try {
      const before = await fs.lstat(filename, {bigint: true});
      if (!before.isFile() || before.nlink !== 1n || before.size > 65536n) return;
      const manifest: unknown = JSON.parse(await fs.readFile(filename, 'utf8'));
      if (!validManifest(manifest) || name !== manifest.instanceId + '.json' || !ownerExited(manifest.pid)) return;
      // A different host might have republished this record while it was read.
      const after = await fs.lstat(filename, {bigint: true});
      if (!after.isFile() || after.nlink !== 1n || before.dev !== after.dev || before.ino !== after.ino ||
          before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size) return;
      await fs.unlink(filename);
    } catch { /* Concurrent cleanup, unreadable or unrelated files must not prevent startup. */ }
  };
  for (let i = 0; i < Math.min(names.length, MAX_REGISTRY_FILES); i += BATCH_SIZE) {
    await Promise.all(names.slice(i, i + BATCH_SIZE).map(inspect));
  }
}

/** Local authenticated dispatcher; it exposes only the fixed method allowlist. */
export async function startMcpBridge(options: {
  registryDir: string; workspaces: () => McpWorkspace[]; handler: McpHandler;
}): Promise<McpBridge> {
  const instanceId = randomUUID(), token = randomBytes(32).toString('base64url');
  const registryDir = path.resolve(options.registryDir);
  await fs.mkdir(registryDir, {recursive: true, mode: 0o700});
  // Clear crash leftovers before publication so older adapters that stop at
  // 128 filenames can discover the new host without changing their settings.
  await pruneExitedInstances(registryDir).catch(() => undefined);
  const manifestPath = path.join(registryDir, instanceId + '.json');
  const sockets = new Map<net.Socket, AbortController>();
  let disposed = false, port = 0, publications: Promise<void> = Promise.resolve();
  const server = net.createServer(socket => {
    if (sockets.size >= 32 || disposed) { socket.destroy(); return; }
    const controller = new AbortController();
    sockets.set(socket, controller);
    let replied = false;
    const disconnect = () => { if (!replied) controller.abort(cancelled()); };
    socket.setTimeout(MAX_WAIT_MS, () => { disconnect(); socket.destroy(); });
    socket.on('error', () => { disconnect(); socket.destroy(); });
    socket.once('end', disconnect);
    socket.once('close', () => { disconnect(); sockets.delete(socket); });
    const reply = (response: BridgeResponse) => {
      if (replied || socket.destroyed) return;
      const text = JSON.stringify(response) + '\n';
      replied = true;
      socket.setTimeout(MAX_WAIT_MS);
      if (Buffer.byteLength(text) > BRIDGE_MAX_BYTES) {
        socket.end(JSON.stringify({id: response.id, error: {code: 'MESSAGE_TOO_LARGE', message: 'The local response exceeds its size limit.'}}) + '\n');
      } else socket.end(text);
    };
    receiveFrame(socket, frame => {
      void (async () => {
        let id = '';
        let expiry: ReturnType<typeof setTimeout> | undefined;
        try {
          const request: unknown = JSON.parse(frame.toString('utf8'));
          if (!record(request)) throw new McpBridgeError('INVALID_MESSAGE', 'Invalid local request.');
          if (typeof request.id === 'string' && request.id.length <= 128) id = request.id;
          if (!sameSecret(request.token, token) || request.instanceId !== instanceId) {
            throw new McpBridgeError('UNAUTHORIZED', 'The local MCP connection is not authorized.');
          }
          if (!id || request.version !== BRIDGE_PROTOCOL || !record(request.args) ||
              !BRIDGE_METHODS.includes(request.method as BridgeMethod)) {
            throw new McpBridgeError('INVALID_MESSAGE', 'Unsupported local MCP request.');
          }
          if (typeof request.workspaceUri !== 'string' ||
              !options.workspaces().some(workspace => workspace.uri === request.workspaceUri)) {
            throw new McpBridgeError('WORKSPACE_UNAVAILABLE', 'Open the configured local workspace in a trusted VS Code window.');
          }
          // Older adapters omit the absolute deadline. Apply the same local ceiling
          // in either case, even if the socket continues to receive data.
          if (request.deadlineMs !== undefined && !Number.isSafeInteger(request.deadlineMs)) {
            throw new McpBridgeError('INVALID_MESSAGE', 'Invalid local MCP deadline.');
          }
          const deadline = Math.min(Date.now() + MAX_WAIT_MS, (request.deadlineMs as number | undefined) ?? Infinity);
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw timedOut();
          socket.setTimeout(0);
          expiry = setTimeout(() => {
            const error = timedOut();
            controller.abort(error);
            reply({id, error: errorResult(error)});
          }, remaining).unref();
          controller.signal.throwIfAborted();
          const result = await options.handler(request.method as BridgeMethod, request.args, request.workspaceUri, controller.signal);
          reply({id, result});
        } catch (error) { reply({id, error: errorResult(error)}); }
        finally { clearTimeout(expiry); }
      })();
    }, error => reply({id: '', error: errorResult(error)}));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  server.on('error', () => { /* Client receives a connection error; do not leak credentials into logs. */ });
  const address = server.address();
  if (!address || typeof address === 'string') { server.close(); throw new Error('Could not start the local bridge.'); }
  port = address.port;
  const publish = () => {
    publications = publications.catch(() => undefined).then(async () => {
      if (disposed) return;
      await fs.mkdir(registryDir, {recursive: true, mode: 0o700});
      if (disposed) return;
      const manifest: BridgeManifest = {version: 1, instanceId, pid: process.pid, port, token, workspaces: options.workspaces()};
      const temporary = manifestPath + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temporary, JSON.stringify(manifest), {encoding: 'utf8', flag: 'wx', mode: 0o600});
        if (!disposed) await fs.rename(temporary, manifestPath);
      } finally { await fs.rm(temporary, {force: true}).catch(() => undefined); }
    });
    return publications;
  };
  let shutdown: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (shutdown) return shutdown;
    disposed = true;
    shutdown = publications.catch(() => undefined).then(() => fs.rm(manifestPath, {force: true}).catch(() => undefined));
    for (const [socket, controller] of sockets) { controller.abort(cancelled()); socket.destroy(); }
    server.close();
    return shutdown;
  };
  try { await publish(); } catch (error) { await dispose(); throw error; }
  return {instanceId, registryDir, publish, dispose};
}

function validManifest(value: unknown): value is BridgeManifest {
  if (!record(value) || value.version !== 1 || typeof value.instanceId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(value.instanceId) || !Number.isInteger(value.pid) || (value.pid as number) <= 0 ||
      !Number.isInteger(value.port) || (value.port as number) < 1 || (value.port as number) > 65535 ||
      typeof value.token !== 'string' || value.token.length < 32 || value.token.length > 128 ||
      !Array.isArray(value.workspaces) || value.workspaces.length > 128) return false;
  return value.workspaces.every(item => record(item) && typeof item.uri === 'string' &&
    item.uri.startsWith('file:') && typeof item.name === 'string');
}

export function callBridge(
  manifest: BridgeManifest, workspaceUri: string, method: BridgeMethod, args: Record<string, unknown> = {},
  timeoutMs = MAX_WAIT_MS, signal?: AbortSignal
): Promise<unknown> {
  if (signal?.aborted) return Promise.reject(cancelled());
  if (timeoutMs <= 0) return Promise.reject(timedOut());
  if (!validManifest(manifest)) return Promise.reject(new McpBridgeError('INVALID_INSTANCE', 'Invalid local bridge instance.'));
  const id = randomUUID(), deadlineMs = Date.now() + Math.min(MAX_WAIT_MS, timeoutMs);
  const request: BridgeRequest = {id, version: BRIDGE_PROTOCOL, instanceId: manifest.instanceId, token: manifest.token, workspaceUri, method, args, deadlineMs};
  const serialized = JSON.stringify(request) + '\n';
  if (Buffer.byteLength(serialized) > BRIDGE_MAX_BYTES) return Promise.reject(new McpBridgeError('MESSAGE_TOO_LARGE', 'The local request exceeds its size limit.'));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({host: '127.0.0.1', port: manifest.port});
    let finished = false;
    const finish = (error?: Error, result?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(expiry);
      signal?.removeEventListener('abort', cancel);
      socket.destroy();
      if (error) reject(error); else resolve(result);
    };
    const cancel = () => finish(cancelled());
    const expiry = setTimeout(() => finish(timedOut()), deadlineMs - Date.now());
    signal?.addEventListener('abort', cancel, {once: true});
    socket.once('error', error => finish(new McpBridgeError((error as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'CONNECTION_FAILED' : 'CONNECTION_CLOSED',
      'The VS Code window is not reachable. Reopen the configured workspace.')));
    socket.once('connect', () => socket.write(serialized));
    receiveFrame(socket, frame => {
      try {
        const response: unknown = JSON.parse(frame.toString('utf8'));
        if (!record(response) || response.id !== id) throw new McpBridgeError('INVALID_RESPONSE', 'Invalid response from the local bridge.');
        if (record(response.error)) throw new McpBridgeError(String(response.error.code || 'REQUEST_FAILED'), String(response.error.message || 'The request failed.'));
        finish(undefined, response.result);
      } catch (error) { finish(error instanceof Error ? error : new Error('Invalid bridge response.')); }
    }, error => finish(error));
  });
}

interface Candidate {manifest: BridgeManifest; workspaceUri: string}

/** Resolve the explicitly configured workspace, never the focused/latest window. */
export class BridgeClient {
  constructor(readonly options: {registryDir: string; workspaceUri: string; instanceId?: string}) {}
  private async candidates(check: () => void): Promise<Candidate[]> {
    let names: string[];
    try { names = await fs.readdir(this.options.registryDir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw incomplete(); }
    names = names.filter(name => /^[a-f0-9-]{36}\.json$/.test(name) &&
      (!this.options.instanceId || name === this.options.instanceId + '.json'));
    // Never infer a unique window from the first N results of a partial scan.
    if (names.length > MAX_REGISTRY_FILES) throw incomplete();
    const key = workspaceKey(this.options.workspaceUri);
    const results: Candidate[] = [];
    const inspect = async (name: string) => {
      try {
        const filename = path.join(this.options.registryDir, name);
        if ((await fs.stat(filename)).size > 64 * 1024) throw incomplete();
        const candidate: unknown = JSON.parse(await fs.readFile(filename, 'utf8'));
        if (!validManifest(candidate) || name !== candidate.instanceId + '.json') return;
        const workspace = candidate.workspaces.find(item => {
          try { return workspaceKey(item.uri) === key; } catch { return false; }
        });
        if (workspace) results.push({manifest: candidate, workspaceUri: workspace.uri});
      } catch (error) {
        // A removed or malformed record cannot identify a live bridge. An
        // unreadable record might be another matching window, so fail closed.
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw incomplete();
      }
    };
    for (let i = 0; i < names.length; i += BATCH_SIZE) {
      check();
      await Promise.all(names.slice(i, i + BATCH_SIZE).map(inspect));
    }
    return results;
  }
  async call(method: BridgeMethod, args: Record<string, unknown> = {}, timeoutMs = MAX_WAIT_MS, signal?: AbortSignal): Promise<unknown> {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (signal?.aborted) throw cancelled();
      if (Date.now() >= deadline) throw timedOut();
    };
    check();
    const candidates = await this.candidates(check);
    const live: (Candidate & {capabilities: unknown})[] = [];
    const probe = async ({manifest, workspaceUri}: Candidate) => {
      try {
        const capabilities = await callBridge(manifest, workspaceUri, 'capabilities', {}, Math.min(MAX_PROBE_MS, deadline - Date.now()), signal);
        if (!record(capabilities) || capabilities.workspaceUri !== workspaceUri) throw incomplete();
        live.push({manifest, workspaceUri, capabilities: {...capabilities, workspaceUri: this.options.workspaceUri}});
      } catch (error) {
        // Closed windows may leave old manifests. A busy or slow window can
        // still own this workspace: never dispatch elsewhere on a timeout.
        if (error instanceof McpBridgeError && ['CONNECTION_FAILED', 'WORKSPACE_UNAVAILABLE', 'UNAUTHORIZED'].includes(error.code)) return;
        throw error;
      }
    };
    for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
      check();
      await Promise.all(candidates.slice(i, i + BATCH_SIZE).map(probe));
      if (live.length > 1) throw new McpBridgeError('AMBIGUOUS_WORKSPACE', 'This workspace is open in multiple VS Code windows. Close the duplicate window or configure --instance-id explicitly.');
    }
    check();
    if (!live.length) throw new McpBridgeError('WORKSPACE_UNAVAILABLE', 'Open the configured local workspace in VS Code with Revision Request enabled and trusted.');
    if (method === 'capabilities') return live[0].capabilities;
    return callBridge(live[0].manifest, live[0].workspaceUri, method, args, deadline - Date.now(), signal);
  }
}
