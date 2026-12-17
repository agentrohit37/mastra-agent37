import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { SandboxAbortError, SandboxError, validateSandboxFileMode, type SandboxFileInput } from '@mastra/core/workspace';
import type { Agent37Api } from './api.js';
import { quote } from './command.js';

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

// Stage beside the destination. A failed chunk must not replace a good file.
export async function upload(api: Agent37Api, id: string, dir: string, file: SandboxFileInput, signal?: AbortSignal) {
  const path = posix.resolve(dir, file.path);
  const parent = posix.dirname(path);
  const tmp = quote(posix.join(parent, `.mastra-${randomUUID()}`));
  const bytes = typeof file.content === 'string' ? Buffer.from(file.content) : file.content;
  const size = 72 * 1024;
  try {
    for (let offset = 0; offset < bytes.length || offset === 0; offset += size) {
      signal?.throwIfAborted();
      const chunk = bytes.subarray(offset, offset + size).toString('base64');
      const commands = [`printf %s '${chunk}' | base64 -d >> ${tmp}`];
      if (!offset) commands.unshift(`mkdir -p -- ${quote(parent)}`, `(umask 077 && set -C && : > ${tmp})`);
      if (offset + size >= bytes.length) {
        commands.push(`chmod ${(file.mode ?? 0o600).toString(8)} -- ${tmp}`, `mv -fT -- ${tmp} ${quote(path)}`);
      }
      const result = await api.exec(id, commands.join(' && '), signal);
      if (result.exit_code !== 0) throw new SandboxError(`Could not write ${path} (exit ${result.exit_code})`, 'WRITE_FAILED');
    }
  } catch (error) {
    await api.exec(id, `rm -f -- ${tmp}`, AbortSignal.timeout(5000)).catch(() => {});
    if (signal?.aborted) throw new SandboxAbortError('File upload', signal.reason);
    throw error;
  }
}
