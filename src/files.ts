import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { SandboxAbortError, SandboxError, validateSandboxFileMode, type SandboxFileInput } from '@mastra/core/workspace';
import type { Output } from './api.js';
import { quote } from './command.js';

/** One exec, already bound to the instance and user. */
export type Run = (command: string, signal?: AbortSignal) => Promise<Output>;

/**
 * Raw bytes per upload request. Base64 makes it about 598 KiB, inside Agent37's
 * 1 MB request body. Exec takes the command as a request body, not as one
 * process argument, so the 128 KiB argument limit doesn't apply here.
 */
export const UPLOAD_CHUNK_BYTES = 448 * 1024;

export function checkFile(file: SandboxFileInput): void {
  if (file.mode !== undefined) validateSandboxFileMode(file.mode);
  if (!file.path || file.path.endsWith('/') || ['.', '..'].includes(posix.basename(file.path))) {
    throw new SandboxError('Expected a file path', 'INVALID_ARGUMENT');
  }
  quote(file.path);
  if (typeof file.content !== 'string' && !Buffer.isBuffer(file.content)) {
    throw new SandboxError('File content must be a string or Buffer', 'INVALID_ARGUMENT');
  }
}

export interface StageOptions {
  /** Shell checks run before anything is written, joined with `&&` (e.g. `{ [ -d dir ] || exit 23; }`). */
  guard?: string;
  /** `mkdir -p` the destination's folder first. Default `true`. */
  createParent?: boolean;
  /** Shell that moves the staged file (its quoted path is `tmp`) into place; runs with the last chunk. */
  publish: (tmp: string) => string;
}

/**
 * Write `bytes` to a hidden file beside `path`, one request per chunk, then
 * publish it with the last chunk. A failed chunk never replaces a good file,
 * and the staged file is removed on any failure. Returns the last command's
 * output, so a caller can map the publish step's exit codes.
 */
export async function stageThenPublish(run: Run, path: string, bytes: Buffer, options: StageOptions,
  signal?: AbortSignal): Promise<Output> {
  const parent = posix.dirname(path);
  const tmp = quote(posix.join(parent, `.mastra-${randomUUID()}`));
  const cleanup = () => run(`rm -f -- ${tmp}`, AbortSignal.timeout(5000)).catch(() => {});
  try {
    for (let offset = 0; ; offset += UPLOAD_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const chunk = bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES).toString('base64');
      const last = offset + UPLOAD_CHUNK_BYTES >= bytes.length;
      const commands: string[] = [];
      if (!offset) {
        if (options.guard) commands.push(options.guard);
        if (options.createParent !== false) commands.push(`mkdir -p -- ${quote(parent)}`);
        commands.push(`(umask 077 && set -C && : > ${tmp})`);
      }
      if (chunk) commands.push(`printf %s '${chunk}' | base64 -d >> ${tmp}`);
      if (last) commands.push(options.publish(tmp));
      const result = await run(commands.join(' && '), signal);
      if (result.exit_code !== 0) {
        await cleanup();
        return result;
      }
      if (last) return result;
    }
  } catch (error) {
    await cleanup();
    if (signal?.aborted) throw new SandboxAbortError('File upload', signal.reason);
    throw error;
  }
}

/** `writeFiles`: replace each destination whole, with the requested mode (default 0600). */
export async function upload(run: Run, dir: string, file: SandboxFileInput, signal?: AbortSignal) {
  const path = posix.resolve(dir, file.path);
  const bytes = typeof file.content === 'string' ? Buffer.from(file.content) : file.content;
  const mode = (file.mode ?? 0o600).toString(8);
  const result = await stageThenPublish(run, path, bytes, {
    publish: tmp => `chmod ${mode} -- ${tmp} && mv -fT -- ${tmp} ${quote(path)}`,
  }, signal);
  if (result.exit_code !== 0) throw new SandboxError(`Could not write ${path} (exit ${result.exit_code})`, 'WRITE_FAILED');
}
