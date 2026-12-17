import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('codexAdapter with MCP servers', () => {
  let root: string;

  beforeEach(() => {
    // Resolved, because macOS's tmpdir is itself behind a symlink.
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pinloom-codex-adapter-')));
    // Stand-in CLI: records the CODEX_HOME it was given and where its auth.json
    // points, then reports a finished turn.
    const bin = path.join(root, 'codex');
    writeFileSync(
      bin,
      [
        '#!/bin/sh',
        'cat > /dev/null',
        `printf '%s' "$CODEX_HOME" > '${root}/seen-home'`,
        `readlink -n "$CODEX_HOME/auth.json" > '${root}/seen-link'`,
        `echo '{"type":"turn.completed"}'`,
      ].join('\n'),
      { mode: 0o755 },
    );
    vi.stubEnv('PINLOOM_CODEX_BIN', bin);
    vi.stubEnv('CODEX_HOME', path.join(root, '.codex'));
    vi.resetModules(); // the binary path is read once, at import
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('links the run to the original auth.json, which outlives the temp home', async () => {
    const original = path.join(root, '.codex', 'auth.json');
    mkdirSync(path.dirname(original));
    writeFileSync(original, 'login');

    const { codexAdapter } = await import('./codex-adapter.js');
    const run = codexAdapter.run({
      cwd: root,
      systemPrompt: '',
      abortController: new AbortController(),
      initialPrompt: { text: 'hi' },
      mcpServers: { pinloom: { command: '/usr/bin/true' } },
    });
    for await (const event of run.events) {
      if (event.type === 'turn_complete') run.close();
    }

    expect(readFileSync(path.join(root, 'seen-link'), 'utf8')).toBe(original);
    expect(existsSync(readFileSync(path.join(root, 'seen-home'), 'utf8'))).toBe(false);
    expect(readFileSync(original, 'utf8')).toBe('login');
  });
});
