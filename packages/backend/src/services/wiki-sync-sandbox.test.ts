import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Point the wiki at a throwaway HOME before wiki-sync computes its paths, and
// replace the SDK agent with a scripted fake.
type Options = Record<string, unknown> & { cwd: string };
type Script = (options: Options) => AsyncGenerator<Record<string, unknown>>;
const H = vi.hoisted(() => {
  const home = `${process.env.TMPDIR ?? '/tmp/'}/pinloom-sandbox-test-${process.pid}-${Date.now()}`;
  process.env.HOME = home;
  return {
    home,
    calls: [] as Array<{ prompt: string; options: Options }>,
    script: { run: null as Script | null },
  };
});
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: (args: { prompt: string; options: Options }) => {
    H.calls.push(args);
    return H.script.run!(args.options);
  },
}));

const { getDb } = await import('../db/connection.js');
const { runSandboxedSync } = await import('./wiki-sync.js');

const PAGES = path.join(H.home, '.pinloom', 'wiki', 'pages');
const db = getDb();
const clean = { type: 'result', subtype: 'success', is_error: false, result: 'done' };

beforeEach(async () => {
  H.calls.length = 0;
  db.exec('DELETE FROM messages; DELETE FROM sessions; DELETE FROM projects;');
  db.prepare('INSERT INTO projects (id,name,cwd,created_at,updated_at) VALUES (?,?,?,?,?)').run(
    'p1', 'demo', '/tmp/demo', 't', 't',
  );
  db.prepare('INSERT INTO sessions (id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)').run(
    's1', 'p1', 'S', 't', 't',
  );
  db.prepare('INSERT INTO messages (id,session_id,role,content,created_at) VALUES (?,?,?,?,?)').run(
    'm1', 's1', 'user', 'The billing cutoff is the 25th.', '2026-01-01T00:00:00.000Z',
  );
  await rm(path.join(H.home, '.pinloom'), { recursive: true, force: true });
  await mkdir(PAGES, { recursive: true });
  await writeFile(
    path.join(PAGES, 'billing-demo.md'),
    '---\napplies_to: [demo]\ntopic: [billing]\nrelated: []\nsummary: "Billing rules"\n---\n# Billing\n\nSECRET_PAGE_BODY\n',
  );
});

afterAll(async () => {
  await rm(H.home, { recursive: true, force: true });
});

async function* writesThenEnds(options: Options, end: Record<string, unknown>, thenThrow?: string) {
  await writeFile(path.join(options.cwd, 'pages', 'new-demo.md'), '# New\n');
  yield end;
  if (thenThrow) throw new Error(thenThrow);
}

describe('runSandboxedSync — agent setup', () => {
  it('runs the agent locked down to five tools, no user settings / MCP, guard enforced', async () => {
    H.script.run = (o) => writesThenEnds(o, clean);
    await runSandboxedSync({ sessionId: 's1' });

    const { options } = H.calls[0];
    expect(options.tools).toEqual(['Read', 'Edit', 'Write', 'Glob', 'Grep']);
    expect(options.permissionMode).not.toBe('bypassPermissions');
    expect(options.allowedTools ?? []).not.toContain('Write');
    expect(options.allowedTools ?? []).not.toContain('Edit');
    expect(options.settingSources).toEqual([]);
    expect(options.mcpServers).toEqual({});
    expect(options.strictMcpConfig).toBe(true);
    expect(options.persistSession).toBe(false);

    const guard = options.canUseTool as (
      tool: string,
      input: Record<string, unknown>,
    ) => Promise<{ behavior: string }>;
    const real = path.join(H.home, '.pinloom', 'wiki', 'pages', 'x.md');
    expect((await guard('Write', { file_path: path.join(options.cwd, 'pages/x.md') })).behavior).toBe('allow');
    expect((await guard('Write', { file_path: real })).behavior).toBe('deny');
    expect((await guard('Read', { file_path: '/etc/hosts' })).behavior).toBe('deny');
    expect((await guard('Bash', { command: 'ls' })).behavior).toBe('deny');
  });

  it('feeds the wiki as a catalog — page bodies and the real wiki path stay out of the prompt', async () => {
    H.script.run = (o) => writesThenEnds(o, clean);
    await runSandboxedSync({ sessionId: 's1' });

    const { prompt, options } = H.calls[0];
    expect(prompt).toContain('`pages/billing-demo.md` [demo] (billing) — Billing rules');
    expect(prompt).toContain('The billing cutoff is the 25th.');
    expect(prompt).not.toContain('SECRET_PAGE_BODY');
    expect(options.systemPrompt).not.toContain('.pinloom/wiki');
  });
});

describe('runSandboxedSync — outcomes', () => {
  it('returns the changeset of a clean run', async () => {
    H.script.run = (o) => writesThenEnds(o, clean);
    const r = await runSandboxedSync({ sessionId: 's1' });
    expect(r.changeset.map((c) => c.relPath)).toEqual(['new-demo.md']);
    expect(r.syncedThroughMessageId).toBe('m1');
  });

  it('throws on an error result (e.g. Prompt is too long), even though the SDK throws after it', async () => {
    H.script.run = (o) =>
      writesThenEnds(
        o,
        { type: 'result', subtype: 'success', is_error: true, result: 'Prompt is too long' },
        'Claude Code returned an error result: Prompt is too long',
      );
    await expect(runSandboxedSync({ sessionId: 's1' })).rejects.toThrow(/Prompt is too long/);
  });

  it('keeps what an agent wrote before running out of turns', async () => {
    H.script.run = (o) =>
      writesThenEnds(
        o,
        { type: 'result', subtype: 'error_max_turns', is_error: true, errors: [] },
        'Claude Code returned an error result: ',
      );
    const r = await runSandboxedSync({ sessionId: 's1' });
    expect(r.changeset.map((c) => c.relPath)).toEqual(['new-demo.md']);
  });

  it('treats running out of turns with nothing written as a failure', async () => {
    H.script.run = async function* () {
      yield { type: 'result', subtype: 'error_max_turns', is_error: true, errors: [] };
      throw new Error('Claude Code returned an error result: ');
    };
    await expect(runSandboxedSync({ sessionId: 's1' })).rejects.toThrow(/error_max_turns/);
  });

  it('rethrows a crash that produced no result', async () => {
    H.script.run = async function* () {
      throw new Error('spawn claude ENOENT');
    };
    await expect(runSandboxedSync({ sessionId: 's1' })).rejects.toThrow(/ENOENT/);
  });
});
