import { randomUUID } from 'node:crypto';
import { SandboxAbortError, SandboxError, type CommandResult, type ExecuteCommandOptions } from '@mastra/core/workspace';
import { MAX_EXEC_BODY_BYTES, type Agent37Api, type ExecUser } from './api.js';

/**
 * What a command inherits from the instance's environment.
 * - `inherit`: everything, including the variables Agent37 adds to every
 *   instance (`AGENT37_*`, `OPENCLAW_*`). Some of them are tokens: the
 *   managed-model token works on Agent37's LLM proxy, so code that reads it
 *   can spend the workspace's model credit.
 * - `strip`: everything except those variables. Use it when the sandbox runs
 *   code you didn't write.
 */
export type PlatformEnv = 'inherit' | 'strip';

/** Prefixes of the variables Agent37 puts in every instance's environment. */
export const PLATFORM_ENV_PREFIXES = ['AGENT37_', 'OPENCLAW_'] as const;

export function quote(value: string): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new SandboxError('Expected a string without NUL bytes', 'INVALID_ARGUMENT');
  }
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// A private socket lets a second exec ask this supervisor to stop its own child.
// Never signal an unverified PID after a command may have finished.
// The command arrives on stdin, not as an argument: Linux caps one argument at
// 128 KiB, while Agent37 takes a request body up to 1 MB. For the same reason a
// command over 100 KB runs from a private temp file instead of `sh -c`.
const runner = String.raw`
import atexit, json, os, select, socket, subprocess, sys, tempfile, time
token = sys.argv[1]
address = '\0mastra-' + token
with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as stop:
    if len(sys.argv) == 2:
        stop.sendto(b'x', address)
        sys.exit(0)
    cmd, cwd, env, timeout, hidden = json.loads(sys.stdin.read())
    base = {k: v for k, v in os.environ.items() if not k.startswith(tuple(hidden))}
    argv = ['/bin/sh', '-c', cmd]
    if len(cmd.encode()) > 100000:
        fd, script = tempfile.mkstemp(prefix='mastra-command-')
        atexit.register(os.unlink, script)
        with os.fdopen(fd, 'w') as f:
            f.write(cmd)
        argv = ['/bin/sh', script]
    stop.bind(address)
    try:
        proc = subprocess.Popen(argv, cwd=cwd, env={**base, **env},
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

export interface RunAs {
  user?: ExecUser;
  platformEnv?: PlatformEnv;
}

export function prepare(command: string, args: string[], options: ExecuteCommandOptions, runAs: RunAs = {}) {
  const { user = 'default', platformEnv = 'inherit' } = runAs;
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
  const hidden = platformEnv === 'strip' ? PLATFORM_ENV_PREFIXES : [];
  // JSON.stringify escapes every newline, so the spec is one line and can't end the heredoc early.
  const spec = JSON.stringify([script, cwd, env, timeout, hidden]);
  const supervisor = `python3 -I -c ${quote(runner)} ${token}`;
  const delimiter = `MASTRA_SPEC_${token.replaceAll('-', '')}`;
  // The `-` argument selects run mode (read the spec from stdin); without it the runner sends a stop.
  const launch = `${supervisor} - <<'${delimiter}'\n${spec}\n${delimiter}`;
  // The request body (command plus JSON escaping) must fit Agent37's 1 MB cap.
  if (Buffer.byteLength(JSON.stringify({ command: launch, name: token, user })) > MAX_EXEC_BODY_BYTES) {
    throw new SandboxError('Command too large for one Agent37 request (1 MB). Upload large data with writeFiles.', 'INVALID_ARGUMENT');
  }

  return async (api: Agent37Api, id: string): Promise<CommandResult> => {
    const { abortSignal: signal } = options;
    const before = Date.now();
    const request = new AbortController();
    const cancel = async () => {
      // Send the stop request before closing the original connection.
      try {
        await api.exec(id, supervisor, AbortSignal.timeout(3000), user);
      } catch {
        // The supervisor may already be gone. Never promise a remote kill.
      } finally {
        request.abort();
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const output = await api.exec(id, launch, request.signal, user).finally(() => {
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
