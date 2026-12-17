import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MastraSandbox, SandboxAbortError, SandboxError, SandboxUnsupportedFeatureError,
  type CommandResult, type ExecuteCommandOptions, type MastraSandboxOptions,
  type ProviderStatus, type SandboxFileInput, type SandboxInfo, type SandboxStartOptions,
  type SandboxStartResult, type WriteFilesOptions,
} from '@mastra/core/workspace';
import { Agent37Api, validateId } from './api.js';
import { prepare } from './command.js';
import { checkFile, upload } from './files.js';

export interface Agent37SandboxOptions extends Omit<MastraSandboxOptions, 'processes'> {
  /** Defaults to AGENT37_API_KEY. */
  apiKey?: string;
  /** Reconnect to exactly this instance. Destroying the workspace will delete it. */
  instanceId?: string;
  /** New instances only. */
  type?: 'default' | 'vm';
  metadata?: Record<string, string>;
  autoSleep?: boolean;
  idleTimeoutSeconds?: number;
  autoDeleteSeconds?: number;
  network?: 'allow-all' | 'deny-all';
}

function checkRange(name: string, value: number | undefined, min: number, max: number) {
  if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
    throw new SandboxError(`${name} must be an integer from ${min} to ${max}`, 'INVALID_ARGUMENT');
  }
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new SandboxAbortError('Agent37 operation', signal.reason);
}

export class Agent37Sandbox extends MastraSandbox {
  readonly id: string;
  readonly name = 'Agent37Sandbox';
  readonly provider = 'agent37';
  status: ProviderStatus = 'pending';
  readonly #api: Agent37Api;
  readonly #create: { key: string; body: object };
  #instanceId?: string;
  #createdAt = new Date();

  constructor(options: Agent37SandboxOptions = {}) {
    const { apiKey, instanceId, type, metadata, autoSleep, idleTimeoutSeconds, autoDeleteSeconds, network,
      workingDirectory = '/home/node', ...base } = options;
    super({ ...base, workingDirectory, name: 'Agent37Sandbox' });
    if (!posix.isAbsolute(workingDirectory) || workingDirectory.includes('\0')) {
      throw new SandboxError('workingDirectory must be an absolute Linux path', 'INVALID_ARGUMENT');
    }
    if (instanceId !== undefined) {
      validateId(instanceId);
      if ([type, metadata, autoSleep, idleTimeoutSeconds, autoDeleteSeconds, network].some(v => v !== undefined)) {
        throw new SandboxError('Cannot apply create options to an existing instance', 'INVALID_ARGUMENT');
      }
    }
    checkRange('idleTimeoutSeconds', idleTimeoutSeconds, 300, 259200);
    checkRange('autoDeleteSeconds', autoDeleteSeconds, 3600, 31536000);
    if (autoSleep === false && idleTimeoutSeconds !== undefined) {
      throw new SandboxError('idleTimeoutSeconds requires autoSleep', 'INVALID_ARGUMENT');
    }
    this.#api = new Agent37Api(apiKey ?? process.env.AGENT37_API_KEY);
    this.#instanceId = instanceId;
    this.id = instanceId ?? `mastra-${randomUUID()}`;
    this.#create = {
      key: randomUUID(),
      body: {
        template: 'agent37-base', type, metadata: metadata && { ...metadata }, network,
        auto_sleep: autoSleep ?? true, idle_timeout_seconds: idleTimeoutSeconds, auto_delete_seconds: autoDeleteSeconds,
      },
    };
  }

  /** Save this ID after start() to reconnect from another process. */
  get instanceId(): string | undefined {
    return this.#instanceId;
  }

  override async start({ abortSignal }: SandboxStartOptions = {}): Promise<SandboxStartResult> {
    checkAbort(abortSignal);
    const previous = this.#instanceId;
    // Finish the create even if cancelled so destroy() always has the returned ID.
    const instance = await this.#api.instance(previous ?? this.#create);
    this.#instanceId = instance.id;
    if (typeof instance.created === 'number') this.#createdAt = new Date(instance.created * 1000);
    checkAbort(abortSignal);

    let state = instance.status;
    if (state === 'sleeping' || state === 'stopped') state = await this.#api.transition(instance.id, 'start');
    for (let i = 0; i < 120 && ['provisioning', 'starting', 'waking', 'restarting', 'updating'].includes(state); i++) {
      await delay(1000, undefined, { signal: abortSignal });
      state = (await this.#api.instance(instance.id)).status;
    }
    if (state !== 'running') throw new SandboxError(`Agent37 instance ${instance.id} is ${state}`, 'START_FAILED');
    checkAbort(abortSignal);
    return { outcome: previous ? 'connected' : 'created' };
  }

  // Route direct calls through Mastra's hooks. Workspace invokes the wrappers itself.
  override async stop(): Promise<void> {
    if (this.status === 'destroyed') return;
    if (this.status !== 'stopping') return this._stop();
    if (this.#instanceId && await this.#api.transition(this.#instanceId, 'stop') !== 'stopped') {
      throw new SandboxError('Agent37 did not confirm stop', 'STOP_FAILED');
    }
  }

  override async destroy(): Promise<void> {
    if (this.status !== 'destroying') return this._destroy();
    if (this.#instanceId) await this.#api.delete(this.#instanceId);
  }

  override async executeCommand(command: string, args: string[] = [], options: ExecuteCommandOptions = {}): Promise<CommandResult> {
    checkAbort(options.abortSignal);
    const run = prepare(command, args, {
      ...options, cwd: options.cwd ?? this.workingDirectory, env: { ...this.getEnv(), ...options.env },
    });
    await this.ensureRunning();
    checkAbort(options.abortSignal);
    return run(this.#api, this.#instanceId!);
  }

  override async writeFiles(files: SandboxFileInput[], options: WriteFilesOptions = {}): Promise<void> {
    checkAbort(options.abortSignal);
    files.forEach(checkFile);
    if (!files.length) return;
    await this.ensureRunning();
    for (const file of files) {
      checkAbort(options.abortSignal);
      await upload(this.#api, this.#instanceId!, this.workingDirectory!, file, options.abortSignal);
    }
  }

  override async snapshot(): Promise<void> {
    throw new SandboxUnsupportedFeatureError('The Agent37 provider does not implement Mastra checkpoints');
  }

  override async getInfo(): Promise<SandboxInfo> {
    return {
      id: this.id, name: this.name, provider: this.provider, status: this.status,
      createdAt: this.#createdAt, metadata: { instanceId: this.#instanceId },
    };
  }

  override getInstructions(): string {
    return `Run shell commands in a persistent Agent37 Linux sandbox. Default directory: ${this.workingDirectory}. Save large outputs in files.`;
  }
}
