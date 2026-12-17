import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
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
