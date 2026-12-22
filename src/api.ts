import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { SandboxError } from '@mastra/core/workspace';

const control = 'https://api.agent37.com/v1/instances';
const execution = 'https://sandbox.agent37.app/v1/instances';

export function validateId(id: string): void {
  if (typeof id !== 'string' || !/^[a-z0-9]{10}$/.test(id)) {
    throw new SandboxError('Expected a 10-character Agent37 instance ID', 'INVALID_ARGUMENT');
  }
}

type Instance = { id: string; status: string; created?: number };
export type Output = { exit_code: number; stdout: string; stderr: string; truncated: boolean };
type Reply = { status: number; body: Record<string, unknown> };

/** Who runs an exec: the image's default user, or root. Agent37 accepts nothing else. */
export type ExecUser = 'default' | 'root';

/** The 1 MB cap Agent37 puts on a whole exec request body, with room for the JSON around the command. */
export const MAX_EXEC_BODY_BYTES = 1_000_000;

export type PortUrl = { url: string; expiresAt?: Date };

function invalidReply(): never {
  throw new SandboxError('Invalid Agent37 response', 'INVALID_RESPONSE');
}

// Never include raw response bodies, request headers or command text in platform errors.
function errorCode(body: Record<string, unknown>): string {
  const error = body.error;
  const code = typeof error === 'object' && error && 'code' in error ? error.code : error;
  return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : 'unknown';
}

export class Agent37Api {
  readonly #key: string;

  constructor(apiKey?: string) {
    if (!apiKey?.trim()) throw new SandboxError('Set AGENT37_API_KEY or pass apiKey', 'INVALID_ARGUMENT');
    this.#key = apiKey.trim();
  }

  // Node fetch stops waiting for headers after five minutes. Exec can take fifteen.
  async #request(method: string, path: string, data?: object, signal?: AbortSignal, createKey?: string): Promise<Reply> {
    const exec = path.endsWith('/exec');
    const url = (exec ? execution : control) + path;
    const headers: Record<string, string> = exec
      ? { 'X-Agent37-Key': this.#key }
      : { Authorization: `Bearer ${this.#key}` };
    if (data) headers['Content-Type'] = 'application/json';
    if (createKey) headers['Idempotency-Key'] = createKey;

    const deadline = AbortSignal.timeout(exec ? 915_000 : 180_000);
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
    for (let attempt = 0; ; attempt++) {
      bounded.throwIfAborted();
      const reply = await new Promise<Reply>((resolve, reject) => {
        const req = https.request(url, { method, headers, signal: bounded }, res => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { raw += chunk; });
          res.on('error', reject);
          res.on('end', () => {
            const status = res.statusCode!;
            let body;
            try { body = JSON.parse(raw); } catch { /* A proxy may return a non-JSON error. */ }
            resolve({ status, body: body && typeof body === 'object' ? body : {} });
          });
        });
        req.on('error', reject);
        req.on('socket', socket => socket.setKeepAlive(true, 15_000));
        req.end(data && JSON.stringify(data));
      }).catch(() => {
        signal?.throwIfAborted();
        throw new SandboxError(
          `Agent37 ${method} ${path || '/instances'} connection failed` +
          (exec ? '. The command may still be running.' : ''), 'CONNECTION_FAILED',
        );
      });

      const { status, body } = reply;
      if (status >= 200 && status < 300) return reply;
      const code = errorCode(body);
      // Only retry refusals before execution. A 504 can leave a command running.
      if ((status === 409 || status === 503) && code === 'try_again' && attempt < 5) {
        await delay(500 * 2 ** attempt, undefined, { signal: bounded });
        continue;
      }
      throw new SandboxError(
        `Agent37 ${method} ${path || '/instances'} failed (HTTP ${status}, ${code})` +
        (exec && status === 504 ? '. The command may still be running.' : ''),
        'API_ERROR', { status, code },
      );
    }
  }

  async instance(target: string | { key: string; body: object }): Promise<Instance> {
    const { body } = typeof target === 'string'
      ? await this.#request('GET', `/${target}`)
      : await this.#request('POST', '', target.body, undefined, target.key);
    if (typeof body.id !== 'string' || typeof body.status !== 'string') invalidReply();
    if (typeof target === 'string' && body.id !== target) invalidReply();
    validateId(body.id);
    return { id: body.id, status: body.status, created: typeof body.created === 'number' ? body.created : undefined };
  }

  async transition(id: string, action: 'start' | 'stop'): Promise<string> {
    const { body } = await this.#request('POST', `/${id}/${action}`);
    if (body.id !== id || typeof body.status !== 'string') invalidReply();
    return body.status;
  }

  async delete(id: string): Promise<void> {
    try {
      const { body } = await this.#request('DELETE', `/${id}`);
      if (body.id !== id || body.deleted !== true) invalidReply();
    } catch (error) {
      if (error instanceof SandboxError && error.details?.status === 404 && error.details.code === 'not_found') return;
      throw error;
    }
  }

  async exec(id: string, command: string, signal?: AbortSignal, user: ExecUser = 'default'): Promise<Output> {
    const request = { command, name: randomUUID(), ...(user === 'root' && { user: 'root' }) };
    const { body } = await this.#request('POST', `/${id}/exec`, request, signal);
    if (!Number.isInteger(body.exit_code) || typeof body.stdout !== 'string' ||
        typeof body.stderr !== 'string' || typeof body.truncated !== 'boolean') invalidReply();
    if (body.truncated) {
      throw new SandboxError('Agent37 truncated stdout or stderr at 512 KB. Redirect large output to a file.', 'OUTPUT_TRUNCATED');
    }
    return body as Output;
  }

  /**
   * A browser URL for a port. With `embed` the token is part of the hostname,
   * so every request a framed page makes carries it; without it the first
   * request turns the token into a `SameSite=Lax` cookie, which a page framed
   * by another site never sends.
   */
  async signedUrl(id: string, port: number, ttlSeconds: number, embed: boolean): Promise<PortUrl> {
    const { body } = await this.#request('POST', `/${id}/signed-url`,
      { port, ttl_seconds: ttlSeconds, ...(embed && { embed: true }) });
    if (typeof body.url !== 'string' || !body.url.startsWith('https://')) invalidReply();
    const expires = typeof body.expires_at === 'number' ? new Date(body.expires_at * 1000) : undefined;
    return { url: body.url, ...(expires && { expiresAt: expires }) };
  }

  /** The unauthenticated URL of a public port, creating the port's entry if it has none. */
  async publicPort(id: string, port: number, prefix?: string): Promise<PortUrl> {
    try {
      const { body } = await this.#request('POST', `/${id}/public-ports`, { port, ...(prefix && { prefix }) });
      if (typeof body.url !== 'string') invalidReply();
      return { url: body.url };
    } catch (error) {
      // One URL per port: an existing entry (made by an earlier process) is reused as it is.
      if (!(error instanceof SandboxError) || error.details?.code !== 'public_port_exists') throw error;
      const { body } = await this.#request('GET', `/${id}/public-ports`);
      const list = Array.isArray(body.data) ? body.data : Array.isArray(body.public_ports) ? body.public_ports : [];
      const entry = list.find((p: { port?: unknown }) => p?.port === port) as { url?: unknown } | undefined;
      if (typeof entry?.url !== 'string') invalidReply();
      return { url: entry.url };
    }
  }
}
