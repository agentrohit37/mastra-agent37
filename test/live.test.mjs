import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  FileExistsError, FileNotFoundError, StaleFileError, Workspace, createWorkspaceTools,
} from '@mastra/core/workspace';
import { Agent37Sandbox } from '../dist/index.js';
import { withInstance } from './instance.mjs';

test('Agent37 integration', async t => {
  await withInstance('default', async ({ sandbox, inspect }) => {
    await t.test('runs as node, keeps arguments literal and separates streams', async () => {
      const arg = "x' $(touch unexpected)\n🚲";
      const result = await sandbox.executeCommand('id -un; pwd; printf %s', [arg]);
      assert.equal(result.stdout, 'node\n/home/node\n' + arg);
      assert.equal((await sandbox.executeCommand('test ! -e unexpected')).exitCode, 0);
      const failure = await sandbox.executeCommand('printf out; printf err >&2; exit 42');
      assert.equal(failure.success, false);
      assert.equal(failure.exitCode, 42);
      assert.equal(failure.stdout, 'out');
      assert.equal(failure.stderr, 'err');
    });

    await t.test('writes empty, text, executable and multi-chunk binary files', async () => {
      const bytes = randomBytes(185_000);
      await sandbox.writeFiles([
        { path: "dir ' a/empty", content: '' },
        { path: "dir ' a/message", content: 'saved ✓' },
        { path: '/home/node/go', content: '#!/bin/sh\nprintf ok\n', mode: 0o751 },
        { path: 'data.bin', content: bytes },
      ]);
      const result = await sandbox.executeCommand('test -f "dir \' a/empty" && test ! -s "dir \' a/empty" && ./go && stat -c %a go && sha256sum data.bin');
      assert.equal(result.stdout, 'ok751\n' + createHash('sha256').update(bytes).digest('hex') + '  data.bin\n');
    });

    await t.test('applies cwd and per-command env without modifying later commands', async () => {
      sandbox.setEnv(() => ({ WORD: 'overlay' }));
      const result = await sandbox.executeCommand('cat message; printf %s "$WORD"', [], {
        cwd: "/home/node/dir ' a", env: { WORD: "'$HOME" },
      });
      assert.equal(result.stdout, "saved ✓'$HOME");
      assert.equal((await sandbox.executeCommand('printf %s "$WORD"')).stdout, 'overlay');
    });

    await t.test('kills a timed out process group and distinguishes an ordinary exit 124', async () => {
      const result = await sandbox.executeCommand('sleep 1; touch late', [], { timeout: 150 });
      assert.equal(result.timedOut, true);
      assert.equal(result.exitCode, 124);
      assert.equal(result.stderr, '');
      assert.equal((await sandbox.executeCommand('exit 124')).timedOut, undefined);
      await delay(1100);
      assert.equal((await sandbox.executeCommand('test ! -e late')).exitCode, 0);
    });

    await t.test('cancels three concurrent commands without leaving late writes', async () => {
      const controller = new AbortController();
      const running = [1, 2, 3].map(n => assert.rejects(
        sandbox.executeCommand(`touch started${n}; sleep 7; touch finished${n}`, [], { abortSignal: controller.signal }),
        { code: 'ABORTED' },
      ));
      const ready = 'test -f started1 && test -f started2 && test -f started3';
      try {
        for (let i = 0; i < 10; i++) {
          if ((await sandbox.executeCommand(ready)).success) break;
          await delay(100);
        }
        assert.equal((await sandbox.executeCommand(ready)).success, true);
      } finally {
        controller.abort();
        await Promise.all(running);
      }
      await delay(7100);
      assert.equal((await sandbox.executeCommand('test ! -e finished1 && test ! -e finished2 && test ! -e finished3')).success, true);
    });

    await t.test('rejects incomplete output on either stream', async () => {
      for (const redirect of ['', ' >&2']) {
        await assert.rejects(sandbox.executeCommand(`yes x | head -c 600000${redirect}`), { code: 'OUTPUT_TRUNCATED' });
      }
    });

    await t.test('runs a command larger than one process argument', async () => {
      const result = await sandbox.executeCommand(`printf %s ${'x'.repeat(300_000)} | wc -c`);
      assert.equal(result.stdout.trim(), '300000');
    });

    const attach = options => new Agent37Sandbox({ instanceId: sandbox.instanceId, ...options });

    await t.test('runs as root when asked', async () => {
      assert.equal((await attach({ user: 'root' }).executeCommand('id -un')).stdout, 'root\n');
    });

    await t.test('hides the platform variables from commands when asked', async () => {
      const names = async sb => (await sb.executeCommand('env')).stdout.split('\n')
        .map(line => line.split('=')[0]).filter(name => /^(AGENT37|OPENCLAW)_/.test(name));
      assert.ok((await names(sandbox)).includes('AGENT37_MANAGED_TOKEN'));
      assert.deepEqual(await names(attach({ platformEnv: 'strip' })), []);
      assert.equal((await attach({ platformEnv: 'strip' }).executeCommand('printf %s "$HOME"')).stdout, '/home/node');
    });

    await t.test('filesystem round-trips large binary files and lands writes whole', async () => {
      const fs = sandbox.filesystem;
      const bytes = randomBytes(1_100_000);
      await fs.writeFile('fs/big.bin', bytes);
      assert.ok((await fs.readFile('fs/big.bin')).equals(bytes));
      const sum = await sandbox.executeCommand('sha256sum fs/big.bin');
      assert.equal(sum.stdout.split(' ')[0], createHash('sha256').update(bytes).digest('hex'));
      assert.equal((await sandbox.executeCommand('ls -A fs')).stdout, 'big.bin\n');
    });

    await t.test('filesystem keeps modes, refuses clobbering and stale writes, follows links', async () => {
      const fs = sandbox.filesystem;
      await fs.writeFile('fs/run.sh', '#!/bin/sh\necho one\n');
      await sandbox.executeCommand('chmod 755 fs/run.sh');
      await fs.writeFile('fs/run.sh', '#!/bin/sh\necho two\n');
      assert.equal((await sandbox.executeCommand('./fs/run.sh')).stdout, 'two\n');
      await assert.rejects(fs.writeFile('fs/run.sh', 'x', { overwrite: false }), FileExistsError);
      const { modifiedAt } = await fs.stat('fs/run.sh');
      await sandbox.executeCommand('sleep 0.01; echo changed >> fs/run.sh');
      await assert.rejects(fs.writeFile('fs/run.sh', 'x', { expectedMtime: modifiedAt }), StaleFileError);
      const fresh = await fs.stat('fs/run.sh');
      await fs.writeFile('fs/run.sh', '#!/bin/sh\necho three\n', { expectedMtime: fresh.modifiedAt });
      await sandbox.executeCommand('ln -s run.sh fs/link.sh');
      await fs.writeFile('fs/link.sh', '#!/bin/sh\necho four\n');
      assert.equal((await sandbox.executeCommand('test -L fs/link.sh && ./fs/run.sh')).stdout, 'four\n');
    });

    await t.test('filesystem lists, copies, moves, appends, deletes and searches', async () => {
      const fs = sandbox.filesystem;
      await fs.mkdir('fs/src/lib');
      await fs.writeFile('fs/src/lib/a.ts', 'export const answer = 42;\n');
      await fs.appendFile('fs/src/lib/a.ts', 'export const other = 1;\n');
      await fs.copyFile('fs/src', 'fs/copy', { recursive: true });
      await fs.moveFile('fs/copy/lib/a.ts', 'fs/copy/b.ts');
      const listing = await fs.readdir('fs/copy', { recursive: true });
      assert.deepEqual(listing.map(e => `${e.type}:${e.name}`).sort(), ['directory:lib', 'file:b.ts']);
      const hits = await fs.grep({ pattern: 'answer\\s*=', path: 'fs', caseSensitive: true, includeHidden: false });
      assert.deepEqual(hits.map(h => h.path).sort(), ['copy/b.ts', 'src/lib/a.ts']);
      assert.equal(hits[0].matches[0].column, 13);
      await fs.deleteFile('fs/copy/b.ts');
      await assert.rejects(fs.deleteFile('fs/copy/b.ts'), FileNotFoundError);
      await fs.rmdir('fs/copy', { recursive: true });
      assert.equal(await fs.exists('fs/copy'), false);
    });

    await t.test('filesystem lists a large tree in one request and prunes skipped folders', async () => {
      await sandbox.executeCommand(
        'mkdir -p tree/src && echo "export {}" > tree/src/a.ts && cd tree && for p in $(seq 1 50); do ' +
        'mkdir -p node_modules/pkg$p/lib && for f in $(seq 1 100); do : > node_modules/pkg$p/lib/file$f.js; done; done');
      const all = await sandbox.filesystem.readdir('tree', { recursive: true });
      assert.equal(all.filter(e => e.type === 'file').length, 5001);
      const pruned = await sandbox.filesystem.walk('tree', { skipDirectoryNames: ['node_modules'] });
      assert.deepEqual(pruned.map(e => e.path).sort(), ['src', 'src/a.ts']);
    });

    await t.test("Mastra's own file tools work through the filesystem", async () => {
      // Not destroyed here: destroying a workspace deletes its instance.
      const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
      await workspace.init();
      const tools = await createWorkspaceTools(workspace);
      await tools.mastra_workspace_write_file.execute({ path: 'fs/tool.txt', content: 'hello world\n' }, {});
      await tools.mastra_workspace_edit_file.execute(
        { path: 'fs/tool.txt', old_string: 'world', new_string: 'agent37' }, {});
      assert.equal((await sandbox.executeCommand('cat fs/tool.txt')).stdout, 'hello agent37\n');
    });

    await t.test('exposes a port as embed, signed and public URLs', async () => {
      await sandbox.executeCommand('mkdir -p site/assets && echo page > site/index.html && echo asset > site/assets/a.txt');
      await sandbox.executeCommand('cd site && nohup python3 -m http.server 3005 >/dev/null 2>&1 &');
      await delay(1500);
      const embed = await sandbox.networking.getPortUrl(3005);
      assert.equal(await sandbox.networking.getPortUrl(3005), embed);
      // Every path on the embed host reaches the app, with no cookie.
      assert.equal(await (await fetch(new URL('/assets/a.txt', embed))).text(), 'asset\n');
      const signed = await attach({ preview: { mode: 'signed' } }).networking.getPortUrl(3005);
      assert.match(signed, /a37_token=/);
      assert.equal((await fetch(signed)).status, 200);
      const open = await attach({ preview: { mode: 'public' } }).networking.getPortUrl(3005);
      assert.equal(await (await fetch(new URL('/assets/a.txt', open))).text(), 'asset\n');
      assert.equal(await attach({ preview: { mode: 'public' } }).networking.getPortUrl(3005), open);
    });

    await t.test('exec wakes a sleeping instance with its files intact', async () => {
      const { id } = await inspect();
      const res = await fetch(`https://api.agent37.com/v1/instances/${id}/sleep`, {
        method: 'POST', headers: { Authorization: `Bearer ${process.env.AGENT37_API_KEY}` },
        redirect: 'error', signal: AbortSignal.timeout(90_000),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).status, 'sleeping');
      assert.equal((await sandbox.executeCommand('./go')).stdout, 'ok');
    });

    await t.test('stops and reconnects by the same ID with files intact', async () => {
      await sandbox.stop();
      assert.equal((await inspect()).status, 'stopped');
      const resumed = new Agent37Sandbox({ instanceId: sandbox.instanceId, workingDirectory: "/home/node/dir ' a" });
      assert.equal((await resumed.start()).outcome, 'connected');
      assert.equal((await resumed.executeCommand('cat message')).stdout, 'saved ✓');
      assert.equal((await inspect()).status, 'running');
    });
  });
});
