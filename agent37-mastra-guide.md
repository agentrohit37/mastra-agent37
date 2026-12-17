---
title: "Mastra"
description: "Run Mastra workspace commands on a persistent Agent37 instance and keep files between sessions."
---

# Mastra

Give a [Mastra agent](https://mastra.ai/docs/sandbox/overview) a Linux sandbox. Your application runs the agent loop. Agent37 runs its shell commands and keeps the files. This example uses one Agent37 API key for the sandbox and the [model](https://www.agent37.com/docs/agents-api/managed-services).

## Install

Use Node.js 22.13 or newer, an [API key](https://www.agent37.com/dashboard/cloud/api-keys) and a funded [workspace wallet](https://www.agent37.com/docs/agents-api/billing). Set `AGENT37_API_KEY` in your server environment.

```bash
npm install @agent37/mastra @mastra/core@^1.80.0 @ai-sdk/openai@^3 zod
```

## Run the agent

Save this as `analyst.mjs`. The agent reads a file you upload and writes the result back to the instance.

```js
import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { Agent37Sandbox } from '@agent37/mastra';

const router = createOpenAI({
  apiKey: process.env.AGENT37_API_KEY,
  baseURL: 'https://api.agent37.com/llm/v1',
});
const sandbox = new Agent37Sandbox();
const agent = new Agent({
  id: 'analyst',
  name: 'Analyst',
  instructions: 'Use the workspace command tool and report the command output.',
  model: router.chat('openai/gpt-4.1-mini'),
  workspace: new Workspace({ sandbox }),
});

try {
  await sandbox.start();
  console.log('Instance ID', sandbox.instanceId);
  await sandbox.writeFiles([{ path: 'values.txt', content: '21\n34\n55\n' }]);
  const result = await agent.generate(
    "Run awk '{s+=$1} END {print s}' values.txt | tee total.txt and return the sum.",
    { maxSteps: 3, abortSignal: AbortSignal.timeout(90_000) },
  );
  console.log(result.text);
} finally {
  await sandbox.stop();
}
```

Run `node analyst.mjs`. Save the instance ID. The sum is `110`. The script [stops the instance](https://www.agent37.com/docs/agents-api/instances/stop) and keeps both files.

## Read the result in another session

Save this as `resume.mjs` and run `node resume.mjs YOUR_INSTANCE_ID`. This example deletes the instance after reading the result.

```js
import { Agent37Sandbox } from '@agent37/mastra';

const instanceId = process.argv[2];
if (!instanceId) throw new Error('Pass the instance ID printed by analyst.mjs');
const sandbox = new Agent37Sandbox({ instanceId });
const result = await sandbox.executeCommand('cat', ['total.txt']);
if (!result.success) throw new Error(result.stderr);
console.log(result.stdout); // 110
await sandbox.destroy();
```

To keep working, call `stop()` in place of `destroy()`. If you leave an instance running, the provider enables [auto-sleep](https://www.agent37.com/docs/agents-api/instance-auto-sleep) after 15 idle minutes by default. The next command wakes it. For a [full Linux VM](https://www.agent37.com/docs/agents-api/vm-instances), create the sandbox with `{ type: 'vm' }`.

Commands run as `node` in `/home/node` by default. [Exec](https://www.agent37.com/docs/agents-api/exec) returns the output when the command finishes. Redirect large outputs to a file. The provider raises an error when stdout or stderr exceeds 512 KB.
