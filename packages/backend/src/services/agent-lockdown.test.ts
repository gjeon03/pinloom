import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  backgroundAgentEnv,
  lockedDownOptions,
  resolvedToolGuard,
  scopeRoots,
  scopedToolGuard,
  type ToolScope,
} from './agent-lockdown.js';

const READ_ONLY: ToolScope = {
  tools: ['Read', 'Glob', 'Grep'],
  roots: ['/var/folders/x/proj', '/private/var/folders/x/proj'],
  label: 'the project',
  hint: 'Stay inside.',
};

describe('scopedToolGuard', () => {
  it('allows scoped tools on paths inside any root spelling', () => {
    expect(scopedToolGuard(READ_ONLY, 'Read', { file_path: 'src/a.ts' }).behavior).toBe('allow');
    expect(
      scopedToolGuard(READ_ONLY, 'Read', { file_path: '/private/var/folders/x/proj/a.ts' }).behavior,
    ).toBe('allow');
    expect(scopedToolGuard(READ_ONLY, 'Glob', { pattern: 'src/**/*.ts' }).behavior).toBe('allow');
  });

  it('denies tools outside the scope even when the guard knows them', () => {
    const d = scopedToolGuard(READ_ONLY, 'Write', { file_path: 'a.md', content: 'x' });
    expect(d).toEqual({ behavior: 'deny', message: 'Refused: Write is not available in the project.' });
    expect(scopedToolGuard(READ_ONLY, 'Bash', { command: 'ls' }).behavior).toBe('deny');
    expect(scopedToolGuard(READ_ONLY, 'mcp__x__y', {}).behavior).toBe('deny');
  });

  it('denies paths and globs that leave the scope, with the hint', () => {
    expect(scopedToolGuard(READ_ONLY, 'Read', { file_path: '/Users/me/.ssh/id_rsa' })).toEqual({
      behavior: 'deny',
      message: 'Refused: Read outside the project. Stay inside.',
    });
    expect(scopedToolGuard(READ_ONLY, 'Read', { file_path: '../other/a.ts' }).behavior).toBe('deny');
    expect(scopedToolGuard(READ_ONLY, 'Glob', { pattern: '../**/*' }).behavior).toBe('deny');
    expect(scopedToolGuard(READ_ONLY, 'Glob', { pattern: '/etc/*' }).behavior).toBe('deny');
    expect(scopedToolGuard(READ_ONLY, 'Grep', { pattern: 'x', glob: '~/.aws/*' }).behavior).toBe('deny');
    expect(scopedToolGuard(READ_ONLY, 'Read', { file_path: 42 }).behavior).toBe('deny');
  });
});

describe('resolvedToolGuard (symlinks)', () => {
  let base: string;
  let scope: ToolScope;
  beforeAll(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), 'lockdown-'));
    await mkdir(path.join(base, 'proj', 'pages'), { recursive: true });
    await mkdir(path.join(base, 'outside'));
    await writeFile(path.join(base, 'outside', 'secret.txt'), 'secret');
    await writeFile(path.join(base, 'proj', 'inside.txt'), 'ok');
    await symlink(path.join(base, 'outside', 'secret.txt'), path.join(base, 'proj', 'leak.txt'));
    await symlink('../outside', path.join(base, 'proj', 'linkdir'));
    await symlink('pages', path.join(base, 'proj', 'alias')); // stays inside
    await symlink(path.join(base, 'outside', 'created.md'), path.join(base, 'proj', 'dangling.md'));
    await symlink(path.join(base, 'outside', 'nodir'), path.join(base, 'proj', 'danglingdir'));
    scope = {
      tools: ['Read', 'Write', 'Grep'],
      roots: await scopeRoots(path.join(base, 'proj')),
      label: 'the project',
    };
  });
  afterAll(() => rm(base, { recursive: true, force: true }));

  it('denies symlinks that resolve outside the scope', async () => {
    for (const file_path of ['leak.txt', 'linkdir/secret.txt', path.join(base, 'proj', 'leak.txt')]) {
      expect((await resolvedToolGuard(scope, 'Read', { file_path })).behavior).toBe('deny');
    }
    expect((await resolvedToolGuard(scope, 'Grep', { pattern: 's', path: 'linkdir' })).behavior).toBe(
      'deny',
    );
    expect(
      (await resolvedToolGuard(scope, 'Write', { file_path: 'linkdir/new.md', content: 'x' })).behavior,
    ).toBe('deny');
    // Dangling links: writing through them would create their outside target.
    for (const file_path of ['dangling.md', 'danglingdir/x.md']) {
      expect((await resolvedToolGuard(scope, 'Write', { file_path, content: 'x' })).behavior).toBe(
        'deny',
      );
    }
  });

  it('allows real files, new files and symlinks that stay inside', async () => {
    expect((await resolvedToolGuard(scope, 'Read', { file_path: 'inside.txt' })).behavior).toBe('allow');
    expect(
      (await resolvedToolGuard(scope, 'Write', { file_path: 'pages/new/deep.md', content: 'x' }))
        .behavior,
    ).toBe('allow');
    expect((await resolvedToolGuard(scope, 'Read', { file_path: 'alias/x.md' })).behavior).toBe('allow');
    expect((await resolvedToolGuard(scope, 'Grep', { pattern: 's' })).behavior).toBe('allow');
  });
});

describe('lockedDownOptions', () => {
  it('locks a tool-less run down completely', async () => {
    const o = lockedDownOptions();
    expect(o.tools).toEqual([]);
    expect(o.permissionMode).toBe('default');
    expect(o.settingSources).toEqual([]);
    expect(o.mcpServers).toEqual({});
    expect(o.strictMcpConfig).toBe(true);
    expect(o.persistSession).toBe(false);
    const d = await o.canUseTool!('Bash', { command: 'ls' }, {
      signal: new AbortController().signal,
    } as Parameters<NonNullable<typeof o.canUseTool>>[2]);
    expect(d.behavior).toBe('deny');
  });

  it('offers exactly the scope tools and guards them', async () => {
    const o = lockedDownOptions(READ_ONLY);
    expect(o.tools).toEqual(['Read', 'Glob', 'Grep']);
    const ctx = { signal: new AbortController().signal } as Parameters<
      NonNullable<typeof o.canUseTool>
    >[2];
    expect((await o.canUseTool!('Read', { file_path: '/etc/passwd' }, ctx)).behavior).toBe('deny');
    expect((await o.canUseTool!('Read', { file_path: 'a.ts' }, ctx)).behavior).toBe('allow');
  });

  it('keeps the parent env and turns off session titling', () => {
    const env = backgroundAgentEnv();
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE).toBe('1');
  });
});

// Regression guard: every background agent goes through lockedDownOptions.
// The interactive chat adapter (agents/) runs the user's own sessions and is
// out of scope.
describe('background agent call sites', () => {
  const servicesDir = path.dirname(fileURLToPath(import.meta.url));
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return name === 'agents' ? [] : sources(full);
      return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [full] : [];
    });
  const callers = sources(servicesDir).filter((f) => /\bquery\(\{/.test(readFileSync(f, 'utf8')));

  it('finds the known background agents', () => {
    const names = callers.map((f) => path.relative(servicesDir, f)).sort();
    expect(names).toEqual([
      'recap.ts',
      'session-handover.ts',
      'timeline/distill.ts',
      'wiki-analyzer.ts',
      'wiki-gardener.ts',
      'wiki-sync.ts',
    ]);
  });

  it.each(callers.map((f) => [path.relative(servicesDir, f), f]))(
    '%s is locked down',
    (_name, file) => {
      const src = readFileSync(file, 'utf8');
      expect(src).toContain('...lockedDownOptions(');
      expect(src).not.toMatch(/permissionMode:\s*'bypassPermissions'/);
      expect(src).not.toMatch(/allowedTools:/);
    },
  );
});
