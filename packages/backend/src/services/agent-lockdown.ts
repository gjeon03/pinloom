// Locked-down Agent SDK options shared by pinloom's background agents: wiki
// sync, wiki gardener, conventions analyzer, recap, session handover and the
// timeline distill. Their prompts carry text pinloom doesn't control
// (transcripts, codebases, wiki pages), so an injected instruction must not
// reach any tool beyond the few each job needs, or any path outside its scope.
//
// Never use permissionMode 'bypassPermissions', and never put a tool in
// allowedTools: both approve calls before canUseTool runs, and allowedTools
// approves without restricting. That combination once gave every background
// agent Bash, WebFetch and all of the user's MCP tools.
import { lstat, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Options, PermissionResult } from '@anthropic-ai/claude-agent-sdk';

// The tools a background agent may get, and the input key holding each one's
// path. Anything else (Bash, WebFetch, MCP, …) is never offered.
const TOOL_PATH_KEY = {
  Read: 'file_path',
  Edit: 'file_path',
  Write: 'file_path',
  Glob: 'path',
  Grep: 'path',
} as const;
export type ScopedTool = keyof typeof TOOL_PATH_KEY;

export type ToolDecision =
  | { behavior: 'allow'; updatedInput: Record<string, unknown> }
  | { behavior: 'deny'; message: string };

export interface ToolScope {
  /** The only tools offered to the agent. */
  tools: readonly ScopedTool[];
  /** Every spelling of the one directory the tools may touch (see scopeRoots). */
  roots: readonly string[];
  /** How the deny messages name the scope, e.g. "the wiki sandbox". */
  label: string;
  /** Appended to the out-of-scope deny message to steer the agent back. */
  hint?: string;
}

// HARD containment by path (lexical). Only the scope's tools are allowed, and
// only on paths inside one of its roots — reads included, so injected text
// can't pull other files into the agent's output. The agent's canUseTool is
// resolvedToolGuard, which adds the symlink check on top.
export function scopedToolGuard(
  scope: ToolScope,
  toolName: string,
  input: Record<string, unknown>,
): ToolDecision {
  const { label } = scope;
  if (!(scope.tools as readonly string[]).includes(toolName)) {
    return { behavior: 'deny', message: `Refused: ${toolName} is not available in ${label}.` };
  }
  // A glob can point outside the search root on its own (absolute, ~, ..).
  const glob = toolName === 'Glob' ? input.pattern : toolName === 'Grep' ? input.glob : undefined;
  if (
    typeof glob === 'string' &&
    (path.isAbsolute(glob) || glob.startsWith('~') || glob.split(/[\\/]/).includes('..'))
  ) {
    return {
      behavior: 'deny',
      message: `Refused: ${toolName} pattern must stay inside ${label} (relative, no "..").`,
    };
  }
  const target = input[TOOL_PATH_KEY[toolName as ScopedTool]];
  if (target === undefined) return { behavior: 'allow', updatedInput: input }; // defaults to cwd
  if (typeof target !== 'string') {
    return { behavior: 'deny', message: `Refused: ${toolName} needs a path inside ${label}.` };
  }
  const inside = scope.roots.some((root) => isInside(root, path.resolve(root, expandHome(target))));
  return inside
    ? { behavior: 'allow', updatedInput: input }
    : {
        behavior: 'deny',
        message: `Refused: ${toolName} outside ${label}.${scope.hint ? ` ${scope.hint}` : ''}`,
      };
}

// The CLI expands a leading ~ in Glob/Grep paths before using them (Read,
// Edit and Write get file_path made absolute before canUseTool), so the guard
// must too — otherwise `~/.aws` resolves to <root>/~/.aws and passes.
function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Real path of `target`, or — for a file about to be created — of its deepest
// existing ancestor with the missing tail re-appended. null when it can't be
// resolved for any reason other than not existing yet (loop, permissions, …),
// including a dangling symlink: writing through one would create its outside
// target.
async function realTarget(target: string): Promise<string | null> {
  const tail: string[] = [];
  let probe = target;
  for (;;) {
    try {
      return path.join(await realpath(probe), ...tail);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      // realpath says ENOENT for a dangling link too; lstat tells them apart.
      if (await lstat(probe).then(() => true, () => false)) return null;
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
  }
}

// The full guard behind lockedDownOptions: scopedToolGuard, plus the real path
// must stay inside the scope too. The lexical check alone misses symlinks —
// for a symlink inside the scope that points outside it, the CLI resolves the
// link, sees an outside path, asks canUseTool, and the lexical check approves
// it (a codebase can commit such a link: `docs/x -> ~/.ssh/id_rsa`).
export async function resolvedToolGuard(
  scope: ToolScope,
  toolName: string,
  input: Record<string, unknown>,
): Promise<ToolDecision> {
  const lexical = scopedToolGuard(scope, toolName, input);
  if (lexical.behavior === 'deny') return lexical;
  const target = input[TOOL_PATH_KEY[toolName as ScopedTool]];
  if (typeof target !== 'string') return lexical; // no path: defaults to cwd
  const [real, realRoots] = await Promise.all([
    realTarget(path.resolve(scope.roots[0], expandHome(target))),
    Promise.all(scope.roots.map((r) => realpath(r).catch(() => r))),
  ]);
  return real !== null && realRoots.some((root) => isInside(root, real))
    ? lexical
    : {
        behavior: 'deny',
        message: `Refused: ${toolName} target resolves outside ${scope.label}.${scope.hint ? ` ${scope.hint}` : ''}`,
      };
}

/**
 * Every spelling of `dir` a tool path may use. On macOS the tempdir is reachable
 * as both /var/... and /private/var/..., and the agent sees the real path; the
 * second entry is that real path, to pass as the agent's cwd.
 */
export async function scopeRoots(dir: string): Promise<[string, string]> {
  const real = await realpath(dir).catch(() => dir);
  return [dir, real];
}

// The CLI titles every new session with an extra model call over the whole
// prompt, and writes that title under ~/.claude/projects even with
// persistSession: false — one stray folder per background run.
export function backgroundAgentEnv(): Record<string, string | undefined> {
  return { ...process.env, CLAUDE_CODE_DISABLE_TERMINAL_TITLE: '1' };
}

// The CLI auto-allows its own internal paths without ever asking canUseTool:
// reads under ~/.claude (the cwd's transcripts and auto-memory, tasks, teams,
// agent-memory) and /tmp/claude-<uid>/<cwd slug>, and writes under
// ~/.claude/agent-memory. Deny rules are checked before that auto-allow, so
// they are the only thing that keeps those paths out of reach. Read rules also
// cover Glob/Grep; Edit rules also cover Write.
const INTERNAL_PATHS = ['~/.claude/**', '//tmp/claude-*/**', '//private/tmp/claude-*/**'];
export const INTERNAL_PATH_DENY_RULES: readonly string[] = INTERNAL_PATHS.flatMap((p) => [
  `Read(${p})`,
  `Edit(${p})`,
]);

export type LockedDownOptions = Pick<
  Options,
  | 'tools'
  | 'disallowedTools'
  | 'permissionMode'
  | 'canUseTool'
  | 'settingSources'
  | 'mcpServers'
  | 'strictMcpConfig'
  | 'persistSession'
  | 'env'
>;

/**
 * Spread into a background agent's query options. With no scope the agent gets
 * no tools at all (pure text generation); with one it gets exactly
 * `scope.tools`, guarded to `scope.roots`. Either way it loads none of the
 * user's settings, hooks or MCP servers, leaves no transcript behind, can't
 * reach the CLI's internal paths, and every call the CLI doesn't auto-allow is
 * decided by the guard.
 */
export function lockedDownOptions(scope?: ToolScope): LockedDownOptions {
  return {
    tools: scope ? [...scope.tools] : [],
    disallowedTools: [...INTERNAL_PATH_DENY_RULES],
    permissionMode: 'default',
    canUseTool: async (toolName, input): Promise<PermissionResult> =>
      scope
        ? resolvedToolGuard(scope, toolName, input)
        : { behavior: 'deny', message: `Refused: ${toolName} — this task has no tools.` },
    settingSources: [],
    mcpServers: {},
    strictMcpConfig: true,
    persistSession: false,
    env: backgroundAgentEnv(),
  };
}
