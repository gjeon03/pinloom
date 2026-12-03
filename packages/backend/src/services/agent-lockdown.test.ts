import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  INTERNAL_PATH_DENY_RULES,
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

  it('expands a leading ~ the way the CLI does (Glob/Grep paths)', () => {
    // Without expansion `~/.aws` resolves to <root>/~/.aws and looks inside.
    for (const p of ['~', '~/.aws/credentials', '~/']) {
      expect(scopedToolGuard(READ_ONLY, 'Grep', { pattern: '.', path: p }).behavior).toBe('deny');
      expect(scopedToolGuard(READ_ONLY, 'Glob', { pattern: '*', path: p }).behavior).toBe('deny');
    }
    // Only a leading "~" or "~/" means home, as in the CLI.
    expect(scopedToolGuard(READ_ONLY, 'Read', { file_path: 'src/~backup.ts' }).behavior).toBe('allow');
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
    expect(o.disallowedTools).toEqual(INTERNAL_PATH_DENY_RULES);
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

  it("denies the CLI's auto-allowed internal paths for reads and writes", () => {
    // The CLI allows these before asking canUseTool; only deny rules stop it.
    for (const p of ['~/.claude/**', '//tmp/claude-*/**', '//private/tmp/claude-*/**']) {
      expect(INTERNAL_PATH_DENY_RULES).toContain(`Read(${p})`);
      expect(INTERNAL_PATH_DENY_RULES).toContain(`Edit(${p})`);
    }
    expect(lockedDownOptions(READ_ONLY).disallowedTools).toEqual(INTERNAL_PATH_DENY_RULES);
  });

  it('keeps the parent env and turns off session titling', () => {
    const env = backgroundAgentEnv();
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE).toBe('1');
  });
});

// Regression guard: every background agent goes through lockedDownOptions,
// and nothing in its options can override the lockdown. Checked per query()
// call, on the options object literal itself. The interactive chat adapter
// (services/agents/) runs the user's own sessions and is out of scope.
const LOCKDOWN_KEYS =
  /\b(tools|allowedTools|disallowedTools|permissionMode|canUseTool|settingSources|mcpServers|strictMcpConfig|persistSession|env|pathToClaudeCodeExecutable|executable|extraArgs|settings|additionalDirectories)\s*:|bypassPermissions|allowDangerouslySkipPermissions/;

// Text from `open` (an opening bracket at `from`) to its matching close.
function balanced(src: string, from: number): string {
  const open = src[from];
  const close = open === '{' ? '}' : ')';
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close && --depth === 0) return src.slice(from, i + 1);
  }
  throw new Error(`unbalanced ${open} at ${from}`);
}

describe('background agent call sites', () => {
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) {
        return full === path.join(srcDir, 'services', 'agents') ? [] : sources(full);
      }
      return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [full] : [];
    });
  const sdkUsers = sources(srcDir).filter((f) =>
    readFileSync(f, 'utf8').includes('@anthropic-ai/claude-agent-sdk'),
  );
  const rel = (f: string) => path.relative(srcDir, f);

  it('finds the known background agents', () => {
    const callers = sdkUsers.filter((f) => /\bquery\(/.test(readFileSync(f, 'utf8')));
    expect(callers.map(rel).sort()).toEqual([
      'services/recap.ts',
      'services/session-handover.ts',
      'services/timeline/distill.ts',
      'services/wiki-analyzer.ts',
      'services/wiki-gardener.ts',
      'services/wiki-sync.ts',
    ]);
  });

  it.each(sdkUsers.map((f) => [rel(f), f]))('%s locks down every query() call', (_name, file) => {
    const src = readFileSync(file, 'utf8');
    // Only the plain named import, so every call is spelled `query(`.
    expect(src).not.toMatch(/\bquery\s+as\b|import\s+\*\s+as\b|unstable_v2/);
    const calls = [...src.matchAll(/\bquery\(/g)];
    for (const call of calls) {
      const args = balanced(src, call.index! + 'query'.length);
      const optsAt = args.search(/\boptions:\s*\{/);
      expect(optsAt, 'options must be an inline object literal').toBeGreaterThan(-1);
      const opts = balanced(args, args.indexOf('{', optsAt));
      const spreads = [...opts.matchAll(/\.\.\.lockedDownOptions\(/g)];
      expect(spreads).toHaveLength(1);
      const spreadCall = balanced(opts, spreads[0].index! + '...lockedDownOptions'.length);
      expect(opts.replace(spreadCall, '()')).not.toMatch(LOCKDOWN_KEYS);
    }
  });
});
