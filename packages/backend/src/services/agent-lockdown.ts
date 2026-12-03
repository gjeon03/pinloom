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
import { realpath } from 'node:fs/promises';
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

// HARD containment, run as the agent's canUseTool. Only the scope's tools are
// allowed, and only on paths inside one of its roots — reads included, so
// injected text can't pull other files into the agent's output.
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
  const inside = scope.roots.some((root) => {
    const rel = path.relative(root, path.resolve(root, target));
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  return inside
    ? { behavior: 'allow', updatedInput: input }
    : {
        behavior: 'deny',
        message: `Refused: ${toolName} outside ${label}.${scope.hint ? ` ${scope.hint}` : ''}`,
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

export type LockedDownOptions = Pick<
  Options,
  | 'tools'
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
 * user's settings, hooks or MCP servers, leaves no transcript behind, and every
 * call the CLI doesn't auto-allow is decided by the guard.
 */
export function lockedDownOptions(scope?: ToolScope): LockedDownOptions {
  return {
    tools: scope ? [...scope.tools] : [],
    permissionMode: 'default',
    canUseTool: async (toolName, input): Promise<PermissionResult> =>
      scope
        ? scopedToolGuard(scope, toolName, input)
        : { behavior: 'deny', message: `Refused: ${toolName} — this task has no tools.` },
    settingSources: [],
    mcpServers: {},
    strictMcpConfig: true,
    persistSession: false,
    env: backgroundAgentEnv(),
  };
}
