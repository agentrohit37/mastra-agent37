# Changelog

## Unreleased

- `sandbox.filesystem`: the instance's disk as a Mastra filesystem, so `new Workspace({ sandbox, filesystem: sandbox.filesystem })` gives the agent file tools. Works on every template over exec; writes land whole; `overwrite: false` and stale-write checks run in the instance; `walk` lists a whole tree in one request with `node_modules` pruned; `grep` uses ripgrep in one request.
- `networking.getPortUrl()`: browser URLs for ports as embed links (default, work in iframes), signed links or public ports (`preview` option).
- New create options: `template`, `region`, `resources`, `instanceName`, `instanceEnv`, and `type: 'performance'`.
- `user: 'root'` runs commands and file operations as root.
- `platformEnv: 'strip'` starts commands without Agent37's own variables (`AGENT37_*`, `OPENCLAW_*`).
- Commands up to Agent37's 1 MB request body: the supervisor reads the command from stdin instead of an argument, and runs commands over 100 KB from a temp file. The 126,000-byte limit is gone.
- `writeFiles()` sends 448 KiB per request instead of 72 KiB.
- `snapshot()` resolves without work, as Mastra's sandbox contract specifies, instead of throwing.

## 0.1.0

Initial release of `Agent37Sandbox` for Mastra workspaces. Run commands, upload files and reconnect to a persistent Agent37 instance by ID.
