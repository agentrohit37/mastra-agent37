import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createOpenAI } from '@ai-sdk/openai';
import { Agent } from '@mastra/core/agent';
import { WORKSPACE_TOOLS } from '@mastra/core/workspace';
import { withInstance } from './instance.mjs';

test('a real Mastra agent reads an unseen value and writes a receipt on a full Linux VM', async () => {
  await withInstance('vm', async ({ sandbox, workspace }) => {
    const challenge = randomBytes(16).toString('hex');
    await sandbox.writeFiles([{ path: 'challenge.txt', content: challenge }]);
    const router = createOpenAI({
      apiKey: process.env.AGENT37_API_KEY,
      baseURL: 'https://api.agent37.com/llm/v1',
      fetch: (url, options) => fetch(url, { ...options, redirect: 'error' }),
    });
    const model = 'openai/gpt-4.1-mini';
    const agent = new Agent({
      id: 'receipt', name: 'Receipt', model: router.chat(model), workspace,
      instructions: 'Use the workspace command tool once. Reply with the exact command output, no formatting.',
    });
    const result = await agent.generate('Run cat challenge.txt | tee receipt.txt and return its output.', {
      maxSteps: 3, abortSignal: AbortSignal.timeout(90_000),
    });
    const calls = result.steps.flatMap(step => step.toolCalls);
    const call = calls.find(call => call.payload.toolName === WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND);
    assert.ok(call, 'expected the workspace command tool');
    const receipt = result.steps.flatMap(step => step.toolResults)
      .find(item => item.payload.toolCallId === call.payload.toolCallId);
    assert.ok(JSON.stringify(receipt?.payload.result)?.includes(challenge), 'tool returned the challenge');
    assert.deepEqual(result.text.match(/\b[a-f0-9]{32}\b/g), [challenge]);
    assert.equal((await sandbox.executeCommand('cat receipt.txt')).stdout, challenge);
    console.log(`model=${model} tool=${WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND} calls=${calls.length} answer=matched receipt=matched`);
  });
});
