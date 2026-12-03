import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../db/connection.js';
import {
  _internal,
  buildTranscriptWindow,
  buildWikiCatalog,
  estimateTokens,
  syncRunError,
  type SyncMessageRow,
} from './wiki-sync.js';

const page = (fm: { appliesTo?: string[]; topic?: string[]; summary?: string }, body: string) =>
  [
    '---',
    `applies_to: [${(fm.appliesTo ?? []).join(', ')}]`,
    `topic: [${(fm.topic ?? []).join(', ')}]`,
    'related: []',
    `summary: ${JSON.stringify(fm.summary ?? '')}`,
    '---',
    '',
    body,
  ].join('\n');

describe('estimateTokens', () => {
  it('counts Hangul at ~1 token per char and ASCII at ~1 per 3.5 chars', () => {
    expect(estimateTokens('가나다라마')).toBe(5);
    expect(estimateTokens('a'.repeat(35))).toBe(10);
    expect(estimateTokens('')).toBe(0);
  });
});

describe('buildWikiCatalog', () => {
  const pages = new Map<string, string>([
    ['deploy-kbt.md', page({ appliesTo: ['kbt'], topic: ['deploy'], summary: 'How kbt ships' }, 'SECRET_BODY_1')],
    ['react-hooks.md', page({ appliesTo: ['global'], topic: ['react'], summary: 'Hook patterns' }, 'SECRET_BODY_2')],
    ['other-proj.md', page({ appliesTo: ['zzz'], summary: 'Another project' }, 'SECRET_BODY_3')],
    ['conventions-kbt.md', page({ appliesTo: ['kbt'], summary: 'Conventions' }, 'SECRET_BODY_4')],
    ['no-fm.md', '# Title\n\nFirst real line of a legacy page.'],
  ]);

  it('lists pages by metadata only — never their bodies', () => {
    const out = buildWikiCatalog({ schema: '# Schema rules', pages, activeSlug: 'kbt' });
    expect(out).toContain('# Schema rules');
    expect(out).toContain('`pages/deploy-kbt.md` [kbt] (deploy) — How kbt ships');
    expect(out).toContain('`pages/react-hooks.md` [global] (react) — Hook patterns');
    expect(out).not.toMatch(/SECRET_BODY/);
  });

  it('omits conventions-*.md (owned by the conventions auto-wiki)', () => {
    const out = buildWikiCatalog({ schema: null, pages, activeSlug: 'kbt' });
    expect(out).not.toContain('conventions-kbt.md');
  });

  it('falls back to the first body line when a page has no summary', () => {
    const out = buildWikiCatalog({ schema: null, pages, activeSlug: 'kbt' });
    expect(out).toContain('`pages/no-fm.md` [global] — First real line of a legacy page.');
  });

  it('lists active-project and global pages before other projects', () => {
    const out = buildWikiCatalog({ schema: null, pages, activeSlug: 'kbt' });
    expect(out.indexOf('deploy-kbt.md')).toBeLessThan(out.indexOf('other-proj.md'));
    expect(out.indexOf('react-hooks.md')).toBeLessThan(out.indexOf('other-proj.md'));
  });

  it('stays within the token budget and says how many pages it left out', () => {
    const many = new Map<string, string>();
    for (let i = 0; i < 500; i++) {
      many.set(`page-${String(i).padStart(3, '0')}.md`, page({ appliesTo: ['kbt'], summary: '요약 '.repeat(20) }, 'x'));
    }
    const out = buildWikiCatalog({ schema: null, pages: many, activeSlug: 'kbt', tokenBudget: 2_000 });
    expect(estimateTokens(out)).toBeLessThanOrEqual(2_000);
    expect(out).toMatch(/… \d+ more pages not listed/);
  });

  it('handles an empty wiki', () => {
    expect(buildWikiCatalog({ schema: null, pages: new Map(), activeSlug: 'kbt' })).toContain('no pages yet');
  });
});

let seq = 0;
const row = (role: string, content: string, extra: Partial<SyncMessageRow> = {}): SyncMessageRow => ({
  id: `m${seq++}`,
  role,
  content,
  tool_use: null,
  created_at: '2026-01-01T00:00:00.000Z',
  ...extra,
});

describe('buildTranscriptWindow', () => {
  beforeEach(() => {
    seq = 0;
  });

  it('takes every row when the backlog fits the budget', () => {
    const rows = [row('user', 'hi'), row('assistant', 'hello')];
    const w = buildTranscriptWindow(rows, 1_000);
    expect(w.throughMessageId).toBe('m1');
    expect(w.rowCount).toBe(2);
    expect(w.hasMore).toBe(false);
    expect(w.messages.map((m) => m.content)).toEqual(['hi', 'hello']);
  });

  it('cuts at the budget, oldest first, and points the cursor at the last row it took', () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(i % 2 ? 'assistant' : 'user', '가'.repeat(100)));
    const w = buildTranscriptWindow(rows, 350);
    expect(w.rowCount).toBe(3);
    expect(w.throughMessageId).toBe('m2');
    expect(w.hasMore).toBe(true);
  });

  it('always takes the first row, clipping a single message larger than the budget', () => {
    const rows = [row('user', '가'.repeat(5_000)), row('assistant', 'ok')];
    const w = buildTranscriptWindow(rows, 1_000);
    expect(w.rowCount).toBe(1);
    expect(w.throughMessageId).toBe('m0');
    expect(w.hasMore).toBe(true);
    expect(estimateTokens(w.messages[0].content)).toBeLessThanOrEqual(1_000);
    expect(w.messages[0].content).toContain('[… message truncated]');
  });

  it('still advances past a window with nothing syncable in it', () => {
    const rows = [row('system', 'boot'), row('system', 'boot again')];
    const w = buildTranscriptWindow(rows, 1_000);
    expect(w.messages).toEqual([]);
    expect(w.throughMessageId).toBe('m1');
  });
});

describe('syncRunError', () => {
  const ok = { type: 'result', subtype: 'success', is_error: false, result: 'done' };

  it('is null for a clean run', () => {
    expect(syncRunError(ok as never, false)).toBeNull();
  });
  it('reports an API error surfaced as an error result (e.g. Prompt is too long)', () => {
    expect(syncRunError({ ...ok, is_error: true, result: 'Prompt is too long' } as never, false)).toMatch(
      /Prompt is too long/,
    );
  });
  it('reports a non-success subtype with its errors', () => {
    const r = { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] };
    expect(syncRunError(r as never, false)).toMatch(/error_during_execution: boom/);
  });
  it('reports a missing result and a timeout', () => {
    expect(syncRunError(null, false)).toMatch(/without a result/);
    expect(syncRunError(ok as never, true)).toMatch(/timed out/);
  });
});

describe('loadMessagesSinceSync (cursor)', () => {
  const db = getDb();
  const reset = () =>
    db.exec('DELETE FROM messages; DELETE FROM sessions; DELETE FROM projects;');
  beforeEach(() => {
    reset();
    db.prepare('INSERT INTO projects (id,name,cwd,created_at,updated_at) VALUES (?,?,?,?,?)').run(
      'p1',
      'p1',
      '/tmp/p1',
      't',
      't',
    );
    db.prepare('INSERT INTO sessions (id,project_id,title,created_at,updated_at) VALUES (?,?,?,?,?)').run(
      's1',
      'p1',
      'S',
      't',
      't',
    );
  });
  afterEach(reset);

  it('resumes after the cursor even when the next messages share its timestamp', () => {
    const ins = db.prepare(
      'INSERT INTO messages (id,session_id,role,content,created_at) VALUES (?,?,?,?,?)',
    );
    const same = '2026-01-01T00:00:00.000Z';
    ins.run('a', 's1', 'user', 'one', same);
    ins.run('b', 's1', 'assistant', 'two', same);
    ins.run('c', 's1', 'user', 'three', same);
    ins.run('d', 's1', 'assistant', 'four', '2026-01-01T00:00:01.000Z');

    const { messages } = _internal.loadMessagesSinceSync('s1', 'b');
    expect(messages.map((m) => m.id)).toEqual(['c', 'd']);
  });
});
