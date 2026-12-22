import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  FileExistsError, FileNotFoundError, MastraSandbox, StaleFileError, UnsupportedGrepPatternError, Workspace,
} from '@mastra/core/workspace';
import { Agent37Sandbox } from '../dist/index.js';

const apiKey = 'unit-test-only';
const id = 'ab12cd34ef';
const control = 'https://api.agent37.com/v1/instances';
const exec = `https://sandbox.agent37.app/v1/instances/${id}/exec`;
const instance = { id, status: 'running', created: 1234567890 };
const deleted = { id, deleted: true };
const output = { exit_code: 0, stdout: '', stderr: '', truncated: false };
const missing = [404, { error: { code: 'not_found' } }];

function mock(t, ...replies) {
  const calls = [];
  t.mock.method(https, 'request', (url, options, respond) => {
    const req = new EventEmitter();
    req.end = data => {
      calls.push({ url, ...options, body: data && JSON.parse(data) });
      const next = replies.shift();
      assert.ok(next, 'unexpected HTTP request');
      if (next instanceof Error) return req.emit('error', next);
      const [status, body] = Array.isArray(next) ? next : [200, next];
      const res = Readable.from([typeof body === 'string' ? body : JSON.stringify(body)]);
      res.statusCode = status;
      respond(res);
    };
    return req;
  });
  t.after(() => assert.equal(replies.length, 0, 'unused HTTP replies'));
  return calls;
}

function sandbox(options) {
  return new Agent37Sandbox({ apiKey, ...options });
}

test('validates configuration without provisioning', async t => {
  const calls = mock(t);
  for (const opts of [
    { apiKey: ' ' }, { instanceId: '../x' }, { instanceId: id, type: 'vm' },
    { instanceId: id, network: 'deny-all' }, { instanceId: id, metadata: {} },
    { idleTimeoutSeconds: 299 }, { idleTimeoutSeconds: 259201 }, { idleTimeoutSeconds: 300.5 },
    { autoSleep: false, idleTimeoutSeconds: 300 }, { autoDeleteSeconds: 3599 },
    { autoDeleteSeconds: 31536001 }, { workingDirectory: 'relative' },
  ]) assert.throws(() => sandbox(opts), { code: 'INVALID_ARGUMENT' });
  assert.equal(calls.length, 0);
});

test('coalesces lazy starts, reports creation and keeps secrets out of getInfo', async t => {
  const calls = mock(t, [201, instance], output, output);
  const starts = [];
  const sb = sandbox({ onStart: ({ outcome }) => starts.push(outcome) });
  assert.ok(sb instanceof MastraSandbox);
  assert.equal(sb.instanceId, undefined);
  await Promise.all([sb.executeCommand('true'), sb.executeCommand('true')]);
  assert.deepEqual(starts, ['created']);
  assert.equal((await sb.start()).outcome, 'connected');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, control);
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, { template: 'agent37-base', auto_sleep: true });
  assert.equal(calls[0].headers.Authorization, 'Bearer ' + apiKey);
  assert.ok(calls[0].headers['Idempotency-Key']);
  assert.equal(calls[0].headers['X-Agent37-Key'], undefined);
  assert.equal(calls[1].url, exec);
  assert.equal(calls[1].headers['X-Agent37-Key'], apiKey);
  assert.equal(calls[1].headers.Authorization, undefined);
  assert.notEqual(calls[1].body.name, calls[2].body.name);
  assert.deepEqual(Object.keys(calls[1].body).sort(), ['command', 'name']);
  const info = await sb.getInfo();
  assert.equal(info.status, 'running');
  assert.equal(info.provider, 'agent37');
  assert.equal(info.metadata.instanceId, id);
  assert.equal(info.createdAt.getTime(), instance.created * 1000);
  assert.ok(!JSON.stringify([info, sb]).includes(apiKey));
});

test('maps create options and reuses the same idempotency key after a dropped response', async t => {
  const calls = mock(t, new Error(apiKey), instance);
  const sb = sandbox({ type: 'vm', network: 'deny-all', metadata: { purpose: 'mastra-test' },
    idleTimeoutSeconds: 300, autoDeleteSeconds: 3600 });
  await assert.rejects(sb.start(), { code: 'CONNECTION_FAILED' });
  await sb.start();
  assert.deepEqual(calls[0].body, { template: 'agent37-base', type: 'vm', network: 'deny-all',
    metadata: { purpose: 'mastra-test' }, auto_sleep: true, idle_timeout_seconds: 300, auto_delete_seconds: 3600 });
  assert.deepEqual(calls[1].headers, calls[0].headers);
  assert.deepEqual(calls[1].body, calls[0].body);
});

test('Mastra workspace hooks run on stop, restart and destroy', async t => {
  const calls = mock(t, instance, { id, status: 'stopped' }, { id, status: 'stopped' }, instance, deleted);
  const hooks = [];
  const sb = sandbox({
    onStart: ({ outcome }) => hooks.push(outcome),
    onStop: () => hooks.push('stop'), onDestroy: () => hooks.push('destroy'),
  });
  const ws = new Workspace({ sandbox: sb });
  await ws.init();
  await ws.stop();
  assert.equal(sb.status, 'stopped');
  await sb.start();
  await ws.destroy();
  await sb.destroy();
  assert.equal(sb.status, 'destroyed');
  assert.deepEqual(hooks, ['created', 'stop', 'connected', 'destroy']);
  assert.deepEqual(calls.map(c => c.method + ' ' + c.url.slice(control.length)), [
    'POST ', `POST /${id}/stop`, `GET /${id}`, `POST /${id}/start`, `DELETE /${id}`,
  ]);
  await assert.rejects(sb.executeCommand('true'));
});

test('attaches to a sleeper, waits for asynchronous start, never creates a replacement', async t => {
  const calls = mock(t, { id, status: 'sleeping' }, [202, { id, status: 'starting' }], instance, missing);
  const sb = sandbox({ instanceId: id });
  assert.equal((await sb.start()).outcome, 'connected');
  assert.deepEqual(calls.map(c => c.url), [control + '/' + id, control + '/' + id + '/start', control + '/' + id]);
  await assert.rejects(sandbox({ instanceId: id }).start(), /404, not_found/);
  assert.equal(calls[3].method, 'GET');
});

test('a failed onStart leaves an ID available for cleanup', async t => {
  const calls = mock(t, instance, deleted);
  const sb = sandbox({ onStart: () => { throw new Error('setup failed'); } });
  await assert.rejects(sb.start(), /setup failed/);
  assert.equal(sb.instanceId, id);
  await sb.destroy();
  assert.equal(calls.at(-1).url, control + '/' + id);
});

test('checks lifecycle acknowledgements and treats a confirmed missing instance as deleted', async t => {
  mock(t, instance, { id, status: 'running' }, { id, deleted: false }, missing);
  const sb = sandbox();
  await sb.start();
  await assert.rejects(sb.stop(), { code: 'STOP_FAILED' });
  await assert.rejects(sb.destroy(), { code: 'INVALID_RESPONSE' });
  await sb.destroy();
  assert.equal(sb.status, 'destroyed');
});

test('rejects invalid or mismatched instance responses and failed instances', async t => {
  mock(t, { id: '../unsafe', status: 'running' }, { ...instance, id: 'zz12cd34ef' }, { id, status: 'failed' });
  for (let n = 0; n < 3; n++) await assert.rejects(sandbox({ instanceId: id }).start());
});

test('unsupported capabilities are absent, and snapshot() does nothing as Mastra specifies', async t => {
  const calls = mock(t);
  const sb = sandbox();
  assert.equal(sb.supportsCheckpoints, false);
  for (const key of ['processes', 'mount', 'computer']) assert.equal(sb[key], undefined);
  await sb.snapshot();
  assert.equal(calls.length, 0);
});

test('rejects invalid commands, env and limits before lazy provisioning', async t => {
  const calls = mock(t);
  const sb = sandbox();
  for (const command of [' ', 'echo \0', 'é'.repeat(600000)]) {
    await assert.rejects(sb.executeCommand(command), { code: 'INVALID_ARGUMENT' });
  }
  for (const opts of [{ timeout: 0 }, { timeout: 900000 }, { maxRetainedBytes: -1 },
    { maxRetainedBytes: 1.5 }, { cwd: 'x\0' }, { env: { 'a=b': 'value' } }, { env: { a: 'x\0' } }]) {
    await assert.rejects(sb.executeCommand('true', [], opts), { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(calls.length, 0);
});

test('pre-aborted operations and an empty batch do no work', async t => {
  const calls = mock(t);
  const sb = sandbox();
  const options = { abortSignal: AbortSignal.abort() };
  await sb.writeFiles([]);
  await assert.rejects(sb.executeCommand('true', [], options), { code: 'ABORTED' });
  await assert.rejects(sb.writeFiles([{ path: 'a', content: 'test' }], options), { code: 'ABORTED' });
  await assert.rejects(sb.start(options), { code: 'ABORTED' });
  await sb.destroy();
  assert.equal(calls.length, 0);
});

test('delivers complete callbacks before limiting each retained UTF-8 tail', async t => {
  mock(t, instance, { ...output, stdout: 'ab✓ok', stderr: 'abcdef', exit_code: 5 }, { ...output, stdout: 'x' });
  const chunks = [];
  const sb = sandbox();
  const result = await sb.executeCommand('run', ['a'], {
    maxRetainedBytes: 3, onStdout: s => chunks.push(s), onStderr: s => chunks.push(s),
  });
  assert.deepEqual(chunks, ['ab✓ok', 'abcdef']);
  assert.equal(result.success, false);
  assert.equal(result.exitCode, 5);
  assert.equal(result.stdout, 'ok');
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stdoutDroppedBytes, 5);
  assert.equal(result.stderr, 'def');
  assert.equal(result.stderrTruncated, true);
  assert.equal(result.stderrDroppedBytes, 3);
  const none = await sb.executeCommand('run', [], { maxRetainedBytes: 0 });
  assert.equal(none.stdout, '');
  assert.equal(none.stdoutDroppedBytes, 1);
});

test('an API truncation or malformed reply is never returned as a successful command', async t => {
  mock(t, instance, { ...output, truncated: true }, { ...output, exit_code: null }, 'not json', { pid: 10 });
  const sb = sandbox();
  await assert.rejects(sb.executeCommand('run'), { code: 'OUTPUT_TRUNCATED' });
  for (let i = 0; i < 3; i++) await assert.rejects(sb.executeCommand('run'), { code: 'INVALID_RESPONSE' });
});

test('handles flat and nested API errors, never echoes sensitive data or follows a redirect', async t => {
  const calls = mock(t, instance, [401, { error: 'invalid_key' }],
    [402, { error: { code: 'instance_suspended', message: apiKey } }], [302, 'redirect'], new Error(apiKey));
  const sb = sandbox();
  for (const match of [/401, invalid_key/, /402, instance_suspended/, /302, unknown/, /connection failed/]) {
    await assert.rejects(sb.executeCommand('echo private'), error => {
      assert.match(error.message, match);
      assert.doesNotMatch(error.message, /private|unit-test-only/);
      return true;
    });
  }
  assert.equal(calls.length, 5);
});

test('retries a pre-exec refusal with the same name and never repeats a 504', async t => {
  const calls = mock(t, instance, [409, { error: 'try_again' }], output, [504, { error: 'try_again' }]);
  const sb = sandbox();
  await sb.executeCommand('true');
  assert.deepEqual(calls[1].body, calls[2].body);
  await assert.rejects(sb.executeCommand('touch once'), /may still be running/);
  assert.equal(calls.length, 4);
});

test('checks the entire batch before uploading anything', async t => {
  const calls = mock(t);
  const sb = sandbox();
  for (const file of [{ mode: 0 }, { mode: 0o1000 }, { mode: 1.2 }, { path: '' }, { path: 'bad\0name' },
    { path: '/etc/' }, { path: '..' }, { content: 1 }]) {
    await assert.rejects(sb.writeFiles([{ path: 'first', content: '' }, { path: 'b', content: '', ...file }]),
      { code: 'INVALID_ARGUMENT' });
  }
  assert.equal(calls.length, 0);
});

test('publishes only the last chunk and cleans up a failed write', async t => {
  const calls = mock(t, instance, output, { ...output, exit_code: 1 }, output);
  await assert.rejects(sandbox().writeFiles([{ path: 'dir/file', content: Buffer.alloc(600000) }]),
    { code: 'WRITE_FAILED' });
  assert.ok(Buffer.byteLength(JSON.stringify(calls[1].body)) < 1_000_000);
  assert.doesNotMatch(calls[1].body.command, /mv -fT/);
  assert.match(calls[2].body.command, /chmod 600 .*mv -fT .*'\/home\/node\/dir\/file'/);
  assert.match(calls[3].body.command, /^rm -f -- '\/home\/node\/dir\/\.mastra-/);
  assert.ok(calls[1].body.command.includes(calls[3].body.command.slice('rm -f -- '.length)));
});

test('logs no key from an environment-based client and preserves file modes', async t => {
  const calls = mock(t, instance, output);
  const original = process.env.AGENT37_API_KEY;
  try {
    process.env.AGENT37_API_KEY = apiKey;
    const sb = new Agent37Sandbox({ workingDirectory: '/tmp', autoSleep: false });
    await sb.writeFiles([{ path: 'a', content: '', mode: 0o711 }]);
    assert.equal(calls[0].headers.Authorization, 'Bearer ' + apiKey);
    assert.equal(calls[0].body.auto_sleep, false);
    assert.match(calls[1].body.command, /chmod 711 .*'\/tmp\/a'/);
    assert.ok(!calls[1].body.command.includes(apiKey));
  } finally {
    if (original === undefined) delete process.env.AGENT37_API_KEY;
    else process.env.AGENT37_API_KEY = original;
  }
});

test('maps template, shape, region, name and instance env, and refuses them for an existing instance', async t => {
  const calls = mock(t, [201, instance]);
  await sandbox({
    template: 'my-coder@3', type: 'vm', region: 'eu', resources: { cpu: 4, memory: 8, disk: 12 },
    instanceName: 'project', instanceEnv: { APP_ENV: 'dev' },
  }).start();
  assert.deepEqual(calls[0].body, {
    template: 'my-coder@3', type: 'vm', region: 'eu', resources: { cpu: 4, memory: 8, disk: 12 },
    name: 'project', env: { APP_ENV: 'dev' }, auto_sleep: true,
  });
  for (const opts of [{ template: 'x' }, { region: 'us' }, { resources: { cpu: 2 } }, { instanceName: 'x' },
    { instanceEnv: {} }]) {
    assert.throws(() => sandbox({ instanceId: id, ...opts }), { code: 'INVALID_ARGUMENT' });
  }
  for (const opts of [{ template: 'bad name' }, { region: 'mars' }, { resources: { gpu: 1 } }, { resources: { cpu: 0 } },
    { instanceEnv: { lower: 'x' } }, { user: 'node' }, { platformEnv: 'none' }, { preview: { mode: 'x' } },
    { preview: { ttlSeconds: 59 } }, { preview: { prefix: 'app' } }, { preview: { mode: 'public', prefix: '-app' } }]) {
    assert.throws(() => sandbox(opts), { code: 'INVALID_ARGUMENT' });
  }
});

test('runs commands and file operations as root only when asked', async t => {
  const calls = mock(t, instance, output, output, instance, output, output, output);
  const plain = sandbox();
  await plain.executeCommand('true');
  await plain.writeFiles([{ path: 'a', content: 'x' }]);
  assert.equal(calls[1].body.user, undefined);
  assert.equal(calls[2].body.user, undefined);
  const root = sandbox({ user: 'root' });
  await root.executeCommand('true');
  await root.writeFiles([{ path: 'a', content: 'x' }]);
  await root.filesystem.exists('a');
  assert.deepEqual([calls[4], calls[5], calls[6]].map(c => c.body.user), ['root', 'root', 'root']);
});

test('sends the command on stdin, so a large one fits, and hides platform variables when asked', async t => {
  const calls = mock(t, instance, output, instance, output);
  const big = 'x'.repeat(300_000);
  await sandbox({ platformEnv: 'strip' }).executeCommand(`printf %s ${big} | wc -c`);
  const lines = calls[1].body.command.split('\n');
  const [launch, spec, end] = lines.slice(-3);
  assert.match(lines[0], /^python3 -I -c '/);
  assert.match(launch, /' [0-9a-f-]{36} - <<'(MASTRA_SPEC_[0-9a-f]{32})'$/);
  assert.equal(end, launch.match(/<<'(.*)'$/)[1]);
  const [script, , , , hidden] = JSON.parse(spec);
  assert.ok(script.includes(big));
  assert.deepEqual(hidden, ['AGENT37_', 'OPENCLAW_']);
  await sandbox().executeCommand('true');
  assert.deepEqual(JSON.parse(calls[3].body.command.split('\n').at(-2))[4], []);
});

test('getPortUrl returns embed links by default, reuses them until near expiry, and needs a started sandbox', async t => {
  const later = Math.floor(Date.now() / 1000) + 3600;
  const soon = Math.floor(Date.now() / 1000) + 30;
  const embed = `https://${id}-3000-abc.agent37.app/`;
  const calls = mock(t, instance, output, { url: embed, expires_at: later },
    { url: 'https://first.agent37.app/', expires_at: soon }, { url: 'https://second.agent37.app/', expires_at: later });
  const sb = sandbox();
  assert.equal(await sb.networking.getPortUrl(3000), null);
  await sb.executeCommand('true');
  assert.equal(await sb.networking.getPortUrl(3000), embed);
  assert.equal(await sb.networking.getPortUrl(3000), embed);
  assert.equal(calls[2].url, `${control}/${id}/signed-url`);
  assert.deepEqual(calls[2].body, { port: 3000, ttl_seconds: 3600, embed: true });
  assert.equal(await sb.networking.getPortUrl(4000), 'https://first.agent37.app/');
  assert.equal(await sb.networking.getPortUrl(4000), 'https://second.agent37.app/');
  for (const port of [0, 22022, 65536, 1.5]) assert.equal(await sb.networking.getPortUrl(port), null);
  assert.equal(calls.length, 5);
});

test('public preview mode reuses an existing entry and reports a refusal as null', async t => {
  const calls = mock(t, instance, output, [409, { error: { code: 'public_port_exists' } }],
    { data: [{ port: 3000, url: 'https://app-ab12cd34ef.agent37.app' }] }, [500, { error: 'internal' }]);
  const sb = sandbox({ preview: { mode: 'public', prefix: 'app' } });
  await sb.executeCommand('true');
  assert.equal(await sb.networking.getPortUrl(3000), 'https://app-ab12cd34ef.agent37.app');
  assert.deepEqual(calls[2].body, { port: 3000, prefix: 'app' });
  assert.equal(calls[3].method, 'GET');
  assert.equal(await sb.networking.getPortUrl(3000), 'https://app-ab12cd34ef.agent37.app');
  assert.equal(await sb.networking.getPortUrl(3001), null);
});

test('filesystem reads large files in chunks and maps exit codes to Mastra errors', async t => {
  const chunk = 360 * 1024;
  const big = Buffer.alloc(400 * 1024, 7);
  const listing = 'f\tf\t5\t\ta.txt\0d\td\t4096\t\tsrc\0f\tl\t9\ta.txt\tlink\0N\tl\t0\tgone\tbroken\0';
  const calls = mock(t, instance,
    { ...output, stdout: `${big.length}\n${big.subarray(0, chunk).toString('base64')}` },
    { ...output, stdout: big.subarray(chunk).toString('base64') },
    { ...output, exit_code: 20 },
    { ...output, exit_code: 22 }, output,
    { ...output, exit_code: 25, stdout: '1700000001.250' }, output,
    { ...output, stdout: 'regular file|12|1700000000.500|0\n' },
    { ...output, stdout: gzipSync(listing).toString('base64') });
  const fs = sandbox().filesystem;
  assert.ok((await fs.readFile('big.bin')).equals(big));
  assert.match(calls[2].body.command, /^dd if='\/home\/node\/big\.bin' bs=368640 skip=1 count=1/);
  await assert.rejects(fs.readFile('/nope'), FileNotFoundError);
  await assert.rejects(fs.writeFile('a', 'x', { overwrite: false }), FileExistsError);
  assert.match(calls[5].body.command, /^rm -f -- '\/home\/node\/\.mastra-/);
  await assert.rejects(fs.writeFile('a', 'x', { expectedMtime: new Date(1700000000500) }), error => {
    assert.ok(error instanceof StaleFileError);
    return true;
  });
  assert.match(calls[6].body.command, /!= 1700000000\.500/);
  const stat = await fs.stat('a.txt');
  assert.deepEqual([stat.type, stat.size, stat.path, stat.modifiedAt.getTime(), stat.mimeType],
    ['file', 12, '/home/node/a.txt', 1700000000500, 'text/plain']);
  assert.deepEqual(await fs.readdir('.'), [
    { name: 'a.txt', type: 'file', size: 5 },
    { name: 'src', type: 'directory' },
    { name: 'link', type: 'file', isSymlink: true, symlinkTarget: 'a.txt' },
  ]);
});

test('filesystem walk prunes inside the instance and returns paths relative to the root', async t => {
  const listing = 'd\td\t4096\t\tsrc\0f\tf\t3\t\tsrc/a.ts\0d\td\t4096\t\t.git\0f\tf\t9\t\t.gitignore\0';
  const calls = mock(t, instance, { ...output, stdout: gzipSync(listing).toString('base64') });
  const entries = await sandbox().filesystem.walk('app', {
    maxDepth: 3, includeGitignoreFiles: true, skipDirectoryNames: ['node_modules'],
  });
  assert.deepEqual(entries, [
    { path: 'src', name: 'src', type: 'directory' },
    { path: 'src/a.ts', name: 'a.ts', type: 'file', size: 3 },
    { path: '.git', name: '.git', type: 'directory' },
    { path: '.gitignore', name: '.gitignore', type: 'file', size: 9 },
  ]);
  const find = calls[1].body.command.split('\n').at(-1);
  assert.match(find, /^find '\/home\/node\/app'\/ -mindepth 1 -maxdepth 3 /);
  assert.match(find, /-name '\.\*' ! \\\( -type f -name \.gitignore \\\) \\\) -prune -o/);
  assert.match(find, /-name 'node_modules' \\\) \\\) -prune -o/);
  assert.match(find, /\| gzip -c \| base64 -w0$/);
});

test('filesystem grep parses ripgrep JSON and defers to Mastra when ripgrep is missing', async t => {
  const file = '/home/node/src/a.ts';
  const events = [
    { type: 'begin', data: { path: { text: file } } },
    { type: 'context', data: { path: { text: file }, line_number: 1, lines: { text: 'before\n' } } },
    { type: 'match', data: { path: { text: file }, line_number: 2, lines: { text: 'é foo bar\n' }, submatches: [{ start: 3 }] } },
  ].map(e => JSON.stringify(e)).join('\n');
  const calls = mock(t, instance, { ...output, stdout: events, stderr: 'rg-exit=0\n' },
    { ...output, stderr: 'sh: 1: rg: not found\nrg-exit=127\n' });
  const fs = sandbox().filesystem;
  const options = { pattern: 'foo', path: 'src', caseSensitive: true, includeHidden: false, contextLines: 1 };
  assert.deepEqual(await fs.grep(options), [
    { path: 'a.ts', matches: [{ line: 2, column: 2, text: 'é foo bar', before: ['before'], after: [] }] },
  ]);
  assert.match(calls[1].body.command, /rg --json .* -s -C 1 -e 'foo' -- '\/home\/node\/src'/);
  await assert.rejects(fs.grep(options), UnsupportedGrepPatternError);
});
