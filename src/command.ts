import { randomUUID } from 'node:crypto';
import { SandboxAbortError, SandboxError, type CommandResult, type ExecuteCommandOptions } from '@mastra/core/workspace';
import type { Agent37Api } from './api.js';

export function quote(value: string): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new SandboxError('Expected a string without NUL bytes', 'INVALID_ARGUMENT');
  }
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// A private socket lets a second exec ask this supervisor to stop its own child.
// Never signal an unverified PID after a command may have finished.
const runner = String.raw`
import json, os, select, socket, subprocess, sys, time
token = sys.argv[1]
address = '\0mastra-' + token
with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as stop:
    if len(sys.argv) == 2:
        stop.sendto(b'x', address)
        sys.exit(0)
    cmd, cwd, env, timeout = json.loads(sys.argv[2])
    stop.bind(address)
    try:
        proc = subprocess.Popen(['/bin/sh', '-c', cmd], cwd=cwd, env={**os.environ, **env},
                                stdin=subprocess.DEVNULL, start_new_session=True)
    except OSError as err:
        print(err.strerror, file=sys.stderr)
        sys.exit(126)
    deadline = time.monotonic() + timeout / 1000
    while proc.poll() is None:
        remaining = deadline - time.monotonic()
        if remaining > 0:
            if not select.select([stop], [], [], min(0.05, remaining))[0]:
                continue
        else:
            sys.stderr.write(token)
        try:
            os.killpg(proc.pid, 9)
        except ProcessLookupError:
            pass
        proc.wait()
        sys.exit(124)
    sys.exit(proc.returncode if proc.returncode >= 0 else 128 - proc.returncode)
`;

export function prepare(command: string, args: string[], options: ExecuteCommandOptions) {
  const { timeout = 300_000, cwd, env = {}, maxRetainedBytes = Infinity } = options;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 890_000) {
    throw new SandboxError('timeout must be 1–890000 milliseconds', 'INVALID_ARGUMENT');
  }
  if (maxRetainedBytes !== Infinity && (!Number.isSafeInteger(maxRetainedBytes) || maxRetainedBytes < 0)) {
    throw new SandboxError('maxRetainedBytes must be a nonnegative integer or Infinity', 'INVALID_ARGUMENT');
  }
  if (!command.trim() || !cwd) throw new SandboxError('Command and cwd must be nonempty', 'INVALID_ARGUMENT');
  quote(command);
  quote(cwd);
  for (const [key, value] of Object.entries(env)) {
    if (!key || key.includes('=') || key.includes('\0')) throw new SandboxError('Invalid env name', 'INVALID_ARGUMENT');
    if (value !== undefined) quote(value);
  }

  const token = randomUUID();
  const script = [command, ...args.map(quote)].join(' ');
  const spec = JSON.stringify([script, cwd, env, timeout]);
  const supervisor = `python3 -I -c ${quote(runner)} ${token}`;
  const launch = `${supervisor} ${quote(spec)}`;
  // The entire script must also fit in one Linux sh -c argument.
  if (Buffer.byteLength(launch) > 126_000) {
    throw new SandboxError('Command too large. Use writeFiles for larger scripts.', 'INVALID_ARGUMENT');
  }

  return async (api: Agent37Api, id: string): Promise<CommandResult> => {
    const { abortSignal: signal } = options;
    const before = Date.now();
    const request = new AbortController();
    const cancel = async () => {
      // Send the stop request before closing the original connection.
      try {
        await api.exec(id, supervisor, AbortSignal.timeout(3000));
      } catch {
        // The supervisor may already be gone. Never promise a remote kill.
      } finally {
        request.abort();
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const output = await api.exec(id, launch, request.signal).finally(() => {
      signal?.removeEventListener('abort', cancel);
      if (signal?.aborted) throw new SandboxAbortError('Command (it may still be running)', signal.reason);
    });
    const { exit_code: exitCode, stdout } = output;
    const timedOut = exitCode === 124 && output.stderr.endsWith(token);
    const stderr = timedOut ? output.stderr.slice(0, -token.length) : output.stderr;
    if (stdout) await options.onStdout?.(stdout);
    if (stderr) await options.onStderr?.(stderr);
    const out = retain(stdout, maxRetainedBytes);
    const err = retain(stderr, maxRetainedBytes);
    return {
      command, args, exitCode, success: exitCode === 0, executionTimeMs: Date.now() - before,
      stdout: out.text, stderr: err.text,
      ...(timedOut && { timedOut: true }),
      ...(out.dropped && { stdoutTruncated: true, stdoutDroppedBytes: out.dropped }),
      ...(err.dropped && { stderrTruncated: true, stderrDroppedBytes: err.dropped }),
    };
  };
}

function retain(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return { text, dropped: 0 };
  const bytes = Buffer.from(text);
  let dropped = bytes.length - limit;
  while (dropped < bytes.length && (bytes[dropped]! & 0xc0) === 0x80) dropped++;
  return { text: bytes.toString('utf8', dropped), dropped };
}
