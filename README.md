# @agent37/mastra

Give a [Mastra](https://mastra.ai/docs/sandbox/overview) agent a persistent [Agent37](https://www.agent37.com/docs) Linux sandbox. The agent can run commands, install packages and leave files for its next session. Your app talks to Agent37 over HTTPS.

## Install

Use Node.js 22.13+ and `@mastra/core` 1.80 or later in the 1.x series.

```sh
npm install @agent37/mastra @mastra/core@^1.80.0 zod
```

Set `AGENT37_API_KEY` on your server using an [Agent37 API key](https://www.agent37.com/dashboard/cloud/api-keys). The example below uses `OPENAI_API_KEY` for the model. To use the same Agent37 key for both, follow the [Mastra guide](./agent37-mastra-guide.md).

## Run a workspace command

```ts
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { Agent37Sandbox } from '@agent37/mastra';

const sandbox = new Agent37Sandbox();
const workspace = new Workspace({ sandbox });
const agent = new Agent({
  id: 'analyst',
  name: 'Analyst',
  instructions: 'Use the workspace command tool to calculate answers from local files.',
  model: 'openai/gpt-4.1-mini',
  workspace,
});

try {
  await sandbox.writeFiles([{ path: 'values.txt', content: '21\n34\n55\n' }]);
  const answer = await agent.generate('Use Python to sum the numbers in values.txt.');
  console.log(answer.text);
} finally {
  await workspace.destroy();
}
```

**`destroy()` permanently deletes the instance and its files**, including an instance you reconnected to. Use `stop()` to keep your work.

## Resume a project

```ts
import { Agent37Sandbox } from '@agent37/mastra';

const first = new Agent37Sandbox();
await first.start();
const instanceId = first.instanceId!; // Store this ID with your project.
await first.writeFiles([{ path: 'message.txt', content: 'ready' }]);
await first.stop();

const resumed = new Agent37Sandbox({ instanceId });
try {
  const result = await resumed.executeCommand('cat', ['message.txt']);
  console.log(result.stdout); // ready
} finally {
  await resumed.destroy();
}
```

`start()` reports `created` or `connected`. Commands and uploads start the sandbox on demand. A missing instance ID on the server raises an error. Use `instanceId` for reconnection. The Mastra `id` identifies the local sandbox object. `getInfo()` reports the local lifecycle state and the remote ID in `metadata.instanceId`.

## Options

| Option | Default | Behavior |
| --- | --- | --- |
| `apiKey` | `AGENT37_API_KEY` | Server-side Agent37 credential. |
| `instanceId` | New instance | Start or wake this exact instance. Use an ID from your own trusted storage. |
| `workingDirectory` | `/home/node` | Absolute Linux directory for commands and relative uploads. Commands require it to exist. |
| `env` | Empty | Per-command environment overlay. Change it with Mastra's `setEnv()`. |

New instances use [`agent37-base`](https://www.agent37.com/docs/agents-api/templates). The following options apply only when creating one.

| Option | Default | Behavior |
| --- | --- | --- |
| `type` | `'default'` | Choose `'vm'` for a [full Linux VM](https://www.agent37.com/docs/agents-api/vm-instances). |
| `autoSleep` | `true` | [Sleep when idle](https://www.agent37.com/docs/agents-api/instance-auto-sleep). The next command wakes the instance. |
| `idleTimeoutSeconds` | `900` | 300–259200 seconds. Requires auto-sleep. |
| `autoDeleteSeconds` | Off | [Delete after 3600–31536000 seconds asleep or stopped](https://www.agent37.com/docs/agents-api/instance-auto-delete). |
| `network` | `'allow-all'` | Set `'deny-all'` to disable outbound network access. |
| `metadata` | Empty | String labels for the instance. |

## Commands and files

- `executeCommand(command, args, options)` runs shell code as `node`. Keep the command trusted and pass data in `args` for literal quoting. Options include `cwd`, `env` and `timeout` in milliseconds. Nonzero exits return `success: false`, `exitCode`, `stdout` and `stderr`.
- A Python supervisor enforces the command timeout (default 300000 ms, range 1–890000) on the remote process group. A timeout sets `timedOut` and exit code 124. Cancellation via `abortSignal` is best effort. A disconnected request or a detached process can leave work running. Check before repeating a command with side effects.
- [Exec](https://www.agent37.com/docs/agents-api/exec) buffers output. Each callback receives its nonempty stream once at completion. `maxRetainedBytes` limits each returned UTF-8 tail. If Agent37 cuts either stream at 512 KB, the provider throws `OUTPUT_TRUNCATED`. Redirect large results to files.
- `writeFiles()` uploads strings or Buffers in chunks, creates parents and replaces each destination separately. Modes range from `0o001` to `0o777`, default `0o600`. Aborting a batch can leave earlier files in place. Upload large scripts as files when the wrapped command exceeds 126000 bytes.
- This provider supplies the workspace command tool. It has no Mastra filesystem, process manager, port forwarding, mounts, computer tools or checkpoints. `snapshot()` throws `UNSUPPORTED_FEATURE`.

## Development

```sh
npm ci --ignore-scripts
npm test
npm pack --dry-run
```

CI tests Node 22 and 24, the minimum Mastra version and the newest 1.x on pushes, pull requests and a weekly schedule.

With a dedicated test workspace, set `AGENT37_API_KEY` and run `npm run test:live` or `npm run test:model`. These commands create disposable instances and use workspace credit. The model test uses Agent37's [model endpoint](https://www.agent37.com/docs/agents-api/managed-services). Each run logs IDs to `test-instances.log` and verifies deletion. GitHub runs these tests only on a manual CI run from main with the secret configured.

Maintained by Agent37. [MIT](./LICENSE).
