import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildCodexLaunch } from './launch-spec.js';

describe('buildCodexLaunch', () => {
  const originalHome = process.env.HOME;
  const originalCodexHome = process.env.CODEX_HOME;
  let home: string;

  beforeEach(() => {
    // Resolved, because macOS's tmpdir is itself behind a symlink.
    home = realpathSync(mkdtempSync(path.join(tmpdir(), 'pinloom-codex-launch-')));
    process.env.HOME = home;
    process.env.CODEX_HOME = path.join(home, '.codex');
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('uses normal-buffer inline mode for a fresh terminal without changing option order', () => {
    const built = buildCodexLaunch({
      sessionId: 'fresh-session',
      cwd: '/tmp/project',
      systemPrompt: 'Be precise.',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      initialText: 'Continue here',
      mcpServers: {
        pinloom: {
          command: '/usr/bin/node',
          args: ['/tmp/server.js'],
          env: { PINLOOM_SESSION_ID: 'fresh-session' },
        },
      },
    });

    expect(built.args).toEqual([
      '--dangerously-bypass-approvals-and-sandbox',
      '-C',
      '/tmp/project',
      '--no-alt-screen',
      '--model',
      'gpt-5.4',
      '-c',
      'model_reasoning_effort=high',
      'Continue here',
    ]);
    expect(built.args.filter((arg) => arg === '--no-alt-screen')).toHaveLength(1);
    expect(built.codexHome).toBe(path.join(home, '.pinloom', 'codex-homes', 'fresh-session'));
    expect(readFileSync(path.join(built.codexHome, 'AGENTS.md'), 'utf8')).toBe('Be precise.');
    const config = readFileSync(path.join(built.codexHome, 'config.toml'), 'utf8');
    expect(config).toContain('[projects."/tmp/project"]');
    expect(config).toContain('trust_level = "trusted"');
    expect(config).toContain('[mcp_servers.pinloom]');
    expect(config).toContain('command = "/usr/bin/node"');
    expect(config).toContain('args = ["/tmp/server.js"]');
    expect(config).toContain('[mcp_servers.pinloom.env]');
    expect(config).toContain('PINLOOM_SESSION_ID = "fresh-session"');

    const rebuilt = buildCodexLaunch({
      sessionId: 'fresh-session',
      cwd: '/tmp/project',
      systemPrompt: 'Updated instructions.',
    });
    expect(rebuilt.codexHome).toBe(built.codexHome);
    expect(readFileSync(path.join(rebuilt.codexHome, 'AGENTS.md'), 'utf8')).toBe(
      'Updated instructions.',
    );
  });

  describe('auth.json', () => {
    const launch = (sessionId: string) =>
      buildCodexLaunch({ sessionId, cwd: '/tmp/project', systemPrompt: '' }).codexHome;
    const writeAuth = (dir: string, token: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'auth.json'), token);
    };

    it('shares one login across sessions, so a refresh in one reaches the others', () => {
      const original = path.join(home, '.codex', 'auth.json');
      writeAuth(path.join(home, '.codex'), 'token-1');

      const a = launch('session-a');
      const b = launch('session-b');
      expect(readlinkSync(path.join(a, 'auth.json'))).toBe(original);

      writeFileSync(path.join(a, 'auth.json'), 'token-2');
      expect(readFileSync(original, 'utf8')).toBe('token-2');
      expect(readFileSync(path.join(b, 'auth.json'), 'utf8')).toBe('token-2');
    });

    it('replaces the copy an earlier version left in an existing session home', () => {
      const original = path.join(home, '.codex', 'auth.json');
      writeAuth(path.join(home, '.codex'), 'current');
      writeAuth(path.join(home, '.pinloom', 'codex-homes', 'old-session'), 'stale copy');

      const codexHome = launch('old-session');

      expect(readlinkSync(path.join(codexHome, 'auth.json'))).toBe(original);
      expect(readFileSync(original, 'utf8')).toBe('current');
    });

    it('keeps an existing copy when there is no original to link to', () => {
      writeAuth(path.join(home, '.pinloom', 'codex-homes', 'old-session'), 'only login left');

      const codexHome = launch('old-session');

      expect(readFileSync(path.join(codexHome, 'auth.json'), 'utf8')).toBe('only login left');
    });

    it('links past another session home, so closing that session breaks nothing', () => {
      writeAuth(path.join(home, '.codex'), 'login');
      const a = launch('session-a');

      // pinloom started from inside session A inherits A's CODEX_HOME.
      process.env.CODEX_HOME = a;
      const b = launch('session-b');
      rmSync(a, { recursive: true });

      expect(readFileSync(path.join(b, 'auth.json'), 'utf8')).toBe('login');
    });

    it('repairs a link whose target is gone', () => {
      writeAuth(path.join(home, '.codex'), 'login');
      const sessionHome = path.join(home, '.pinloom', 'codex-homes', 'moved');
      mkdirSync(sessionHome, { recursive: true });
      symlinkSync(path.join(home, 'gone', 'auth.json'), path.join(sessionHome, 'auth.json'));

      launch('moved');

      expect(readFileSync(path.join(sessionHome, 'auth.json'), 'utf8')).toBe('login');
    });

    it('resolves a relative CODEX_HOME against the cwd, not the session home', () => {
      writeAuth(path.join(home, '.codex'), 'login');
      process.env.CODEX_HOME = path.relative(process.cwd(), path.join(home, '.codex'));

      const codexHome = launch('relative');

      expect(readFileSync(path.join(codexHome, 'auth.json'), 'utf8')).toBe('login');
    });

    it('does not link a login to itself when CODEX_HOME is already the session home', () => {
      const sessionHome = path.join(home, '.pinloom', 'codex-homes', 'nested');
      writeAuth(sessionHome, 'login');
      process.env.CODEX_HOME = sessionHome;

      launch('nested');

      expect(lstatSync(path.join(sessionHome, 'auth.json')).isFile()).toBe(true);
      expect(readFileSync(path.join(sessionHome, 'auth.json'), 'utf8')).toBe('login');
    });
  });

  it('inherits the user MCP servers, with pinloom winning a name collision', () => {
    const userHome = path.join(home, '.codex');
    mkdirSync(userHome, { recursive: true });
    writeFileSync(
      path.join(userHome, 'config.toml'),
      [
        'model = "gpt-5.6-sol"',
        '',
        '[mcp_servers.context7]',
        'url = "https://mcp.context7.com/mcp"',
        '',
        '[mcp_servers.pinloom]',
        'command = "/impostor"',
        '',
        '[plugins."docs"]',
        'enabled = true',
      ].join('\n'),
      'utf8',
    );

    const built = buildCodexLaunch({
      sessionId: 'inherit-session',
      cwd: '/tmp/project',
      systemPrompt: '',
      mcpServers: { pinloom: { command: '/usr/bin/node', args: ['/tmp/server.js'] } },
    });

    const config = readFileSync(path.join(built.codexHome, 'config.toml'), 'utf8');
    expect(config).toContain('[mcp_servers.context7]');
    expect(config).toContain('url = "https://mcp.context7.com/mcp"');
    // The user's same-named table is dropped, so ours is the only one.
    expect(config.match(/^\[mcp_servers\.pinloom\]$/gm)).toHaveLength(1);
    expect(config).toContain('command = "/usr/bin/node"');
    expect(config).not.toContain('/impostor');
    // Everything outside [mcp_servers.*] stays behind.
    expect(config).not.toContain('[plugins."docs"]');
    expect(config).not.toContain('gpt-5.6-sol');
    // Still trusts the cwd.
    expect(config).toContain('[projects."/tmp/project"]');
  });

  it('generates a usable config when the user has no codex config at all', () => {
    const built = buildCodexLaunch({
      sessionId: 'no-user-config',
      cwd: '/tmp/project',
      systemPrompt: '',
    });
    const config = readFileSync(path.join(built.codexHome, 'config.toml'), 'utf8');
    expect(config).toContain('[projects."/tmp/project"]');
    expect(config).not.toContain('[mcp_servers');
  });

  it('places the inline-mode flag before resume and the native session id', () => {
    const built = buildCodexLaunch({
      sessionId: 'resume-session',
      cwd: '/tmp/project',
      systemPrompt: '',
      resume: 'native-session-id',
      initialText: 'Resume prompt',
    });

    expect(built.args).toEqual([
      '--dangerously-bypass-approvals-and-sandbox',
      '-C',
      '/tmp/project',
      '--no-alt-screen',
      'resume',
      'native-session-id',
      'Resume prompt',
    ]);
    expect(built.args.indexOf('--no-alt-screen')).toBeLessThan(built.args.indexOf('resume'));
    expect(built.args.filter((arg) => arg === '--no-alt-screen')).toHaveLength(1);
  });
});
