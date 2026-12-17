import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Workspace } from '@mastra/core/workspace';
import { Agent37Sandbox } from '../dist/index.js';

const key = process.env.AGENT37_API_KEY;
const metadata = { purpose: 'mastra-test' };

function log(action, id) {
  const entry = `${new Date().toISOString()} ${action} ${id}`;
  appendFileSync('test-instances.log', entry + '\n');
  console.log(entry);
}

// No enumeration or name matching. Only a new ID returned to this test is eligible.
async function inspect(id) {
  assert.match(id, /^[a-z0-9]{10}$/);
  const res = await fetch(`https://api.agent37.com/v1/instances/${id}`, {
    headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json();
  if (res.status === 404 && body.error?.code === 'not_found') return null;
  assert.equal(res.status, 200, 'get test instance');
  assert.equal(body.id, id);
  assert.deepEqual(body.metadata, metadata);
  return body;
}

export async function withInstance(type, run) {
  assert.ok(key, 'Set AGENT37_API_KEY to run live tests');
  appendFileSync('test-instances.log', '');
  let created;
  const sandbox = new Agent37Sandbox({
    type, metadata, idleTimeoutSeconds: 300, autoDeleteSeconds: 3600, network: 'deny-all',
    onStart({ sandbox }) {
      if (!created) {
        created = sandbox.instanceId;
        log('created', created);
      }
      assert.equal(sandbox.instanceId, created);
    },
  });
  const workspace = new Workspace({ sandbox });
  try {
    assert.equal((await sandbox.start()).outcome, 'created');
    const info = await inspect(created);
    assert.equal(info.template, 'agent37-base');
    assert.equal(info.type, type);
    assert.equal(info.auto_sleep, true);
    assert.equal(info.idle_timeout_seconds, 300);
    assert.equal(info.auto_delete_seconds, 3600);
    await run({ sandbox, workspace, inspect: () => inspect(created) });
  } finally {
    const id = sandbox.instanceId;
    if (id) {
      if (!created) log('created', id);
      for (let attempt = 1; ; attempt++) {
        try {
          if (await inspect(id)) {
            if (attempt === 1) await workspace.destroy();
            await sandbox.destroy();
          }
          assert.equal(await inspect(id), null, 'expected 404 not_found after delete');
          log('deleted', id);
          break;
        } catch (error) {
          if (attempt >= 4) throw error;
          await delay(1000 * attempt);
        }
      }
    }
  }
}
