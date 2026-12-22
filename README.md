# mastra-agent37

Give a [Mastra](https://mastra.ai/docs/sandbox/overview) agent a persistent [Agent37](https://www.agent37.com/docs) Linux sandbox. The agent can run commands, install packages and leave files for its next session. Your app talks to Agent37 over HTTPS.

## Install

Use Node.js 22.13+ and `@mastra/core` 1.80 or later in the 1.x series.

```sh
npm install mastra-agent37 @mastra/core@^1.80.0 zod
```

Set `AGENT37_API_KEY` on your server using an [Agent37 API key](https://www.agent37.com/dashboard/cloud/api-keys). The example below uses `OPENAI_API_KEY` for the model. To use the same Agent37 key for both, follow the [Mastra guide](./agent37-mastra-guide.md).

## Run a workspace command

```ts
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { Agent37Sandbox } from 'mastra-agent37';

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
import { Agent37Sandbox } from 'mastra-agent37';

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

## Give the agent file tools

A workspace with only a sandbox gives the agent one tool, the command tool. Pass the instance's disk as the workspace filesystem to add Mastra's file tools (`read_file`, `write_file`, `edit_file`, `list_files`, `grep` and the rest) on the same files the commands see:

```ts
const sandbox = new Agent37Sandbox();
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
```

`sandbox.filesystem` works on every template, including `agent37-base` and your own, because it runs each operation as an exec command: one request per operation, more only for files over about 360 KiB.

- Absolute paths are sandbox paths, the same paths commands use. Relative paths resolve against `workingDirectory`. Paths are not confined to that folder.
- A write lands whole or not at all: the content is staged beside the target and renamed over it. An existing file keeps its mode, and a write through a symlink updates its target.
- `overwrite: false` and Mastra's stale-write check (`expectedMtime`, used with `requireReadBeforeWrite`) are enforced inside the instance, at millisecond precision.
- `list_files` gets the whole tree in one request (`walk`), with `node_modules`, `.git` and hidden folders pruned inside the instance. Listings are gzipped, so a tree of about 12,000 entries fits one response.
- `grep` runs ripgrep in the instance in one request, respecting `.gitignore` and skipping `node_modules` unless you search inside it. Without ripgrep in the image, Mastra falls back to reading files one by one.
- Measured on a Next.js project with its dependencies installed (10,899 files): Mastra's `list_files` in 1.2 s and `grep` in 2.3 s.
- File operations run as the same user as commands (`user`). The image needs GNU coreutils, `find` and `gzip`, which Agent37's system templates have.

## Preview a port

`sandbox.networking.getPortUrl(port)` returns a browser URL for a port, after the sandbox has started. Mastra uses it for previews and deploys. Choose how the port is exposed with `preview.mode`:

| Mode | URL | Use it for |
| --- | --- | --- |
| `embed` (default) | [Signed URL](https://www.agent37.com/docs/agents-api/urls) with the token in the hostname | An `<iframe>` in your app, or a tab. Every request the page makes is authorized. A new URL has a new hostname. |
| `signed` | Signed URL whose token becomes a cookie | Opening in its own tab. Inside an `<iframe>` on another site the cookie is not sent, so only the first page loads. |
| `public` | [Public port](https://www.agent37.com/docs/agents-api/public-ports), no credential | Webhooks and anything that needs a permanent URL. Anyone with the URL can open it. Set `preview.prefix` for a readable hostname. |

Signed URLs live `preview.ttlSeconds` (default 3600, up to 604800) and are reused until a minute before they expire. `getPortUrl()` returns `null` for an invalid or reserved port, before the sandbox has started, or when Agent37 refuses, and never starts a sandbox just to make a URL.

## Untrusted code

Agent37 adds its own variables to every instance (`AGENT37_*`, `OPENCLAW_*`). Some are tokens: `AGENT37_MANAGED_TOKEN` is accepted by Agent37's LLM proxy, so code that reads it can spend your workspace's model credit. It is not accepted by the instance, exec or billing APIs.

`platformEnv: 'strip'` starts commands without those variables. It stops code that reads its own environment (an SDK, a log of `env`) from seeing them. It does not stop code that looks for them: the instance's first process runs as the same user, and its environment is readable at `/proc/1/environ`. To keep a token away from code you don't trust, run that code as a different Linux user, for example with `user: 'root'` and `setpriv` or `runuser` inside the command.

## Options

| Option | Default | Behavior |
| --- | --- | --- |
| `apiKey` | `AGENT37_API_KEY` | Server-side Agent37 credential. |
| `instanceId` | New instance | Start or wake this exact instance. Use an ID from your own trusted storage. |
| `workingDirectory` | `/home/node` | Absolute Linux directory for commands and relative uploads. Commands require it to exist. |
| `env` | Empty | Per-command environment overlay. Change it with Mastra's `setEnv()`. |
| `user` | `'default'` | `'root'` runs commands and file operations as root instead of the image's default user. |
| `platformEnv` | `'inherit'` | `'strip'` starts commands without Agent37's own variables. See [Untrusted code](#untrusted-code). |
| `preview` | `{ mode: 'embed' }` | How `getPortUrl()` exposes ports: `mode`, `ttlSeconds`, `prefix`. See [Preview a port](#preview-a-port). |

The following options apply only when creating an instance.

| Option | Default | Behavior |
| --- | --- | --- |
| `template` | `'agent37-base'` | A [system or workspace template](https://www.agent37.com/docs/agents-api/templates). Add `@version` to pin a release, e.g. `my-coder@3`. |
| `type` | `'default'` | `'vm'` for a [full Linux VM](https://www.agent37.com/docs/agents-api/vm-instances), `'performance'` for dedicated cores. |
| `region` | `'us'` | `'eu'` or `'ap-south'`. Outside `us`, use `type: 'vm'` or `'performance'`. |
| `resources` | 2 vCPU / 4 GB | `{ cpu, memory, disk }`, memory and disk in GB. See [instance sizing](https://www.agent37.com/docs/agents-api/instance-sizing). |
| `instanceName` | None | A label shown in the Agent37 dashboard. |
| `instanceEnv` | Empty | Variables for the instance itself, kept across restarts and wakes. Names are uppercase letters, digits and underscores. |
| `autoSleep` | `true` | [Sleep when idle](https://www.agent37.com/docs/agents-api/instance-auto-sleep). The next command wakes the instance. Only requests and exec count as activity: a background job (a build, a dev server) is paused while the instance sleeps and resumes on wake. Set `false` while long background work must keep running. |
| `idleTimeoutSeconds` | `900` | 300–259200 seconds. Requires auto-sleep. |
| `autoDeleteSeconds` | Off | [Delete after 3600–31536000 seconds asleep or stopped](https://www.agent37.com/docs/agents-api/instance-auto-delete). |
| `network` | `'allow-all'` | Set `'deny-all'` to disable outbound network access. |
| `metadata` | Empty | String labels for the instance. |

## Commands and files

- `executeCommand(command, args, options)` runs shell code as the image's default user (`node` on system templates), or as root with `user: 'root'`. Keep the command trusted and pass data in `args` for literal quoting. Options include `cwd`, `env` and `timeout` in milliseconds. Nonzero exits return `success: false`, `exitCode`, `stdout` and `stderr`.
- A Python supervisor enforces the command timeout (default 300000 ms, range 1–890000) on the remote process group. A timeout sets `timedOut` and exit code 124. Cancellation via `abortSignal` is best effort. A disconnected request or a detached process can leave work running. Check before repeating a command with side effects.
- [Exec](https://www.agent37.com/docs/agents-api/exec) buffers output. Each callback receives its nonempty stream once at completion. `maxRetainedBytes` limits each returned UTF-8 tail. If Agent37 cuts either stream at 512 KB, the provider throws `OUTPUT_TRUNCATED`. Redirect large results to files.
- A command, with its wrapper, must fit Agent37's 1 MB request body. Commands over 100 KB run from a private temp file, so Linux's 128 KiB argument limit doesn't apply.
- `writeFiles()` uploads strings or Buffers in chunks of 448 KiB, creates parents and replaces each destination separately. Modes range from `0o001` to `0o777`, default `0o600`. Aborting a batch can leave earlier files in place.
- This provider supplies the command tool, a filesystem (`sandbox.filesystem`) and port URLs (`networking`). It has no process manager, mounts, computer tools or checkpoints; `snapshot()` does nothing.

## Development

```sh
npm ci --ignore-scripts
npm test
npm pack --dry-run
```

CI tests Node 22 and 24, the minimum Mastra version and the newest 1.x on pushes, pull requests and a weekly schedule.

With a dedicated test workspace, set `AGENT37_API_KEY` and run `npm run test:live` or `npm run test:model`. These commands create disposable instances and use workspace credit. The model test uses Agent37's [model endpoint](https://www.agent37.com/docs/agents-api/managed-services). Each run logs IDs to `test-instances.log` and verifies deletion. GitHub runs these tests only on a manual CI run from main with the secret configured.

Maintained by Agent37. [MIT](./LICENSE).
