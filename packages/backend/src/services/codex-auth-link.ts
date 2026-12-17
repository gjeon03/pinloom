// Sharing the user's codex login with the CODEX_HOMEs pinloom generates.
//
// A refresh token is single-use: refreshing rotates it and the server rejects
// the old one. Copying auth.json per session therefore logs every other holder
// out as soon as one of them refreshes. Linking keeps a single login on disk.
// codex follows the link when it saves (it replaces the link's target, and takes
// its lock next to that target), so the link survives a refresh.

import { realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';

function sameFile(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false; // either side missing, or a dangling link
  }
}

/**
 * Point `targetHome`'s auth files at the originals in `sourceHome`, replacing
 * any copy already there. Without an original the target is left untouched: a
 * copy in it may be the only login left.
 */
export function linkCodexAuth(sourceHome: string, targetHome: string): void {
  for (const filename of ['auth.json', 'auth.json.bak']) {
    const source = path.resolve(sourceHome, filename);
    const target = path.join(targetHome, filename);
    const staged = `${target}.link-${process.pid}`;
    try {
      realpathSync(source); // throws when there is no original
      // Already linked, or both homes are the same directory (pinloom started
      // from inside a codex session), where replacing would destroy the login.
      if (sameFile(source, target)) continue;
      // Rename over the target so a running codex never sees it missing.
      rmSync(staged, { force: true });
      symlinkSync(source, staged);
      renameSync(staged, target);
    } catch {
      // best-effort — codex surfaces its own auth errors if missing
    }
  }
}
