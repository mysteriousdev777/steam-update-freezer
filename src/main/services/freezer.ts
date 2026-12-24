import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type {
  AcfError,
  AcfRestoreResult,
  AcfResult,
  AcfUpdateResult,
  AcfWriteResult,
} from '@/shared/types';

import {
  getBackupState,
  isParseableManifest,
  manifestFileName,
  readBackupState,
  readBranch,
  readManifest,
} from '@/main/services/acf';
import {
  isLocked,
  LockError,
  lockFile,
  READONLY_MODE,
  swapFile,
  unlockFile,
  WRITABLE_MODE,
} from '@/main/services/manifestLock';
import { fetchBuildInfo } from '@/main/services/steamApi';
import { isSteamRunning } from '@/main/services/steamWatch';
import { parseVdf, stringifyVdf } from '@/main/services/vdf';

/**
 * Atomic write: stage the bytes in a sibling `.tmp` then `rename` over the target. Rename is
 * atomic on the same volume, so a crash mid-write leaves the original intact rather than a
 * truncated `.acf` — the recovery is then a clean restore from `.acf.bak`, not a corrupt file.
 * The staging write and swap share one `try`, so a failure at either step removes the `.tmp`
 * instead of orphaning it.
 *
 * `shouldLock` makes the *staged* file read-only before the swap, so on Windows lock and content
 * land together: a power loss can't leave a writable fake manifest (which Steam could then patch
 * over). On Linux swapFile adds the immutable attribute in the same privileged step.
 */
async function writeFileAtomic(file: string, data: string, shouldLock = false): Promise<void> {
  const tmp = `${file}.tmp`;

  try {
    await writeFile(tmp, data, 'utf8');
    await chmod(tmp, shouldLock ? READONLY_MODE : WRITABLE_MODE);
    await swapFile(tmp, file, shouldLock);
  } catch (err) {
    // Clear read-only (we may have locked the staged copy) so the stray .tmp can be removed.
    await chmod(tmp, WRITABLE_MODE).catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});

    throw err;
  }
}

/**
 * Freeze (Block): snapshot the genuine manifest to `.acf.bak`, then lock the `.acf` read-only.
 * Self-guards first: if the `.acf` is already locked it bails idempotently — re-snapshotting a
 * frozen (possibly faked) manifest would clobber the genuine `.acf.bak`, the only base for unfreeze
 * (rule 3); the UI's Block gate is just the first line. On an unfrozen manifest the snapshot is the
 * true on-disk version, so "frozen ⇒ a backup exists" holds for *both* freeze paths (Block and
 * Update) — which lets updateManifest tell a genuine freeze from a fake one. Backup before lock: if
 * it fails, the manifest is NOT locked (no backup → no freeze). Steam must be closed so the snapshot
 * is stable and the lock sticks.
 */
export async function freezeManifest(
  steamappsPath: string,
  appId: string,
): Promise<AcfWriteResult> {
  if (await isSteamRunning()) {
    return {
      ok: false,
      error: { kind: 'steam-running', message: 'Close Steam fully before blocking updates.' },
    };
  }

  const file = join(steamappsPath, manifestFileName(appId));
  const backup = `${file}.bak`;

  let text: string;

  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    const isMissing = (err as NodeJS.ErrnoException).code === 'ENOENT';

    return {
      ok: false,
      error: {
        kind: isMissing ? 'not-found' : 'read',
        message: isMissing
          ? `No manifest at ${file}. Check the Steam folder and App ID.`
          : `Could not read ${file}: ${String(err)}`,
      },
    };
  }

  // Already frozen: re-snapshotting would copy the (possibly faked) `.acf` over the genuine
  // `.acf.bak` and lose the only recovery base for unfreeze (rule 3). Bail idempotently — the UI
  // gate is just the first line; this is the service-level seatbelt for stale state / future callers.
  let isAlreadyLocked = false;

  try {
    isAlreadyLocked = await isLocked(file);
  } catch {
    // This shouldn't fail right after a successful read; treat as not-frozen if it does.
  }

  if (isAlreadyLocked) return { ok: true, isReadonly: true };

  // Don't snapshot a corrupt manifest as the "genuine" original.
  if (!isParseableManifest(text)) {
    return {
      ok: false,
      error: { kind: 'invalid', message: `${file} is unreadable — cannot freeze.` },
    };
  }

  // A stale backup is fine: it's from an earlier install, and the snapshot below replaces it.
  if ((await readBackupState(file, text)) === 'matching') return brokenFreeze();

  // Snapshot the genuine original before locking — no backup, no freeze.
  try {
    await writeFileAtomic(backup, text);
  } catch (err) {
    return {
      ok: false,
      error: { kind: 'write', message: `Backup failed — not freezing. ${String(err)}` },
    };
  }

  try {
    await lockFile(file);
  } catch (err) {
    // Not frozen after all — drop the fresh snapshot, or it would read as a broken freeze.
    await rm(backup, { force: true }).catch(() => {});

    return { ok: false, error: mapError(file, err) };
  }

  return { ok: true, isReadonly: true };
}

// An unlocked `.acf` that still has its backup: the lock was lost, so its contents may be a fake.
// Snapshotting it would destroy the only genuine copy.
function brokenFreeze(): { ok: false; error: AcfError } {
  return {
    ok: false,
    error: {
      kind: 'invalid',
      message:
        'This game was frozen before, but its lock was lost. Unblock it first to restore the original manifest.',
    },
  };
}

function mapError(file: string, err: unknown): AcfError {
  if (err instanceof LockError) return { kind: err.kind, message: err.message };

  const code = (err as NodeJS.ErrnoException).code;

  if (code === 'ENOENT') {
    return {
      kind: 'not-found',
      message: `No manifest at ${file}. Check the Steam folder and App ID.`,
    };
  }

  if (code === 'EPERM' || code === 'EACCES') {
    const hint =
      process.platform === 'linux'
        ? 'Check that your user owns the file and its folder.'
        : 'Run as Administrator.';

    return { kind: 'permission', message: `Permission denied for ${file}. ${hint}` };
  }

  return { kind: 'write', message: `Could not update ${file}: ${String(err)}` };
}

/**
 * Rewrites `appmanifest_<appId>.acf` so Steam treats the install as up to date at the current build
 * of the *installed branch* (buildid/TargetBuildID, each installed depot's manifest, StateFlags=4,
 * AutoUpdateBehavior=1). The branch is read from the manifest's BetaKey — 'public' by default; a beta
 * resolves to its own build/manifests, so a beta install is never re-stamped with public data and
 * desynced. Safety: refuses while Steam runs; on a still-genuine (writable) manifest
 * snapshots it to `.acf.bak` first, while on a frozen one preserves the existing `.bak` (and aborts
 * if it's missing or corrupt — see below); writes atomically (temp + rename, the new manifest
 * landing read-only); and re-locks read-only afterwards. Returns the fresh on-disk manifest, or a
 * mapped error.
 */
export async function updateManifest(
  steamappsPath: string,
  appId: string,
): Promise<AcfUpdateResult> {
  // Steam holds the .acf in memory and rewrites it on exit — it must be fully closed.
  if (await isSteamRunning()) {
    return {
      ok: false,
      error: { kind: 'steam-running', message: 'Close Steam fully before updating the manifest.' },
    };
  }

  const file = join(steamappsPath, manifestFileName(appId));

  let text: string;

  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    const isMissing = (err as NodeJS.ErrnoException).code === 'ENOENT';

    return {
      ok: false,
      error: {
        kind: isMissing ? 'not-found' : 'read',
        message: isMissing
          ? `No manifest at ${file}. Check the Steam folder and App ID.`
          : `Could not read ${file}: ${String(err)}`,
      },
    };
  }

  // A locked .acf is one we already froze, so its contents are a fake — backing it up would
  // overwrite the genuine original. An unlocked .acf with no backup (or a stale one) is safe to
  // snapshot.
  let isAlreadyFrozen = false;

  try {
    isAlreadyFrozen = await isLocked(file);
  } catch {
    // This shouldn't fail right after a successful read; treat as not-frozen if it does.
  }

  if (!isAlreadyFrozen && (await readBackupState(file, text)) === 'matching') return brokenFreeze();

  let root: { AppState?: Record<string, unknown> };

  try {
    root = parseVdf(text) as { AppState?: Record<string, unknown> };
  } catch (err) {
    return {
      ok: false,
      error: { kind: 'parse', message: `Could not parse ${file}: ${String(err)}` },
    };
  }

  const appState = root.AppState;

  if (!appState || typeof appState !== 'object') {
    return {
      ok: false,
      error: { kind: 'invalid', message: `${file} has no "AppState" block.` },
    };
  }

  // The installed branch ('public' by default) decides which build we fetch and apply — matching a
  // beta install to beta, never to public. fetchBuildInfo refuses an unresolvable branch.
  const branch = readBranch(appState);

  const remote = await fetchBuildInfo(appId, branch);

  if (!remote.ok) return remote;

  const { buildId, depotManifests } = remote.info;

  // Skip the rewrite (and its backup) when the manifest already claims the branch's current build —
  // there's nothing to change. Re-read so the result still reflects on-disk state.
  if (isAtBuild(appState, buildId, depotManifests)) {
    return withChanged(await readManifest(steamappsPath, appId), false);
  }

  applyBuild(appState, buildId, depotManifests);

  const backup = `${file}.bak`;

  if (!isAlreadyFrozen) {
    // Live manifest is still genuine — snapshot it (create or refresh) before the first rewrite.
    try {
      await writeFileAtomic(backup, text);
    } catch (err) {
      return {
        ok: false,
        error: { kind: 'write', message: `Backup failed — not writing. ${String(err)}` },
      };
    }
  } else {
    // Frozen: the genuine original must already be in .bak. Require it present AND parseable before
    // re-faking — a missing or corrupted backup leaves no recovery source, so refuse rather than
    // pile another fake on top (which would only surface later when unfreeze fails). Both freeze
    // paths write a valid .bak, so this is only reachable after external deletion/corruption.
    let backupText: string | null = null;

    try {
      backupText = await readFile(backup, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return {
          ok: false,
          error: { kind: 'read', message: `Could not read ${backup}: ${String(err)}` },
        };
      }
    }

    if (backupText === null || !isParseableManifest(backupText)) {
      return {
        ok: false,
        error: {
          kind: 'invalid',
          message: `Backup ${backup} is missing or unreadable for a frozen manifest. Unblock the game (then verify its files in Steam if needed) before updating.`,
        },
      };
    }
    // else: frozen + valid .bak → preserve the genuine original, skip the snapshot.
  }

  // Swap in the new manifest atomically and read-only (temp + rename, the staged copy locked first
  // so on Windows the fake never lands writable, even on a power loss).
  try {
    await writeFileAtomic(file, stringifyVdf(root), true);
  } catch (err) {
    if (isAlreadyFrozen) {
      // The swap may have cleared read-only before failing (Windows) — keep the old fake locked.
      await chmod(file, READONLY_MODE).catch(() => {});
    } else if (!(await isLocked(file).catch(() => false))) {
      await dropUnusedBackup(file, backup, text);
    }

    return { ok: false, error: mapError(file, err) };
  }

  // Return the fresh on-disk state so the UI reflects exactly what was written.
  return withChanged(await readManifest(steamappsPath, appId), true);
}

// After a failed first freeze: if the genuine manifest is still in place, its snapshot is redundant
// and would read as a broken freeze. If the fake did land, the snapshot is the only genuine copy.
async function dropUnusedBackup(file: string, backup: string, genuine: string): Promise<void> {
  const current = await readFile(file, 'utf8').catch(() => null);

  if (current === genuine) await rm(backup, { force: true }).catch(() => {});
}

/**
 * Unfreeze: restore the genuine manifest from `.acf.bak`, clear read-only, then drop the backup.
 * Restoring the *true* installed version is what lets SteamPipe compute a correct delta on the
 * next update — leaving the faked manifest in place patches new chunks over old files and corrupts
 * the install. Writes content, so Steam must be closed. The backup is removed afterwards so the
 * next freeze re-snapshots a fresh original. With no backup, or a stale one, it just unblocks
 * (nothing to restore); a corrupt/empty backup aborts rather than overwriting the live manifest with
 * garbage. A missing or unreadable live manifest aborts too: the game may have been uninstalled.
 */
export async function restoreManifest(
  steamappsPath: string,
  appId: string,
): Promise<AcfRestoreResult> {
  if (await isSteamRunning()) {
    return {
      ok: false,
      error: { kind: 'steam-running', message: 'Close Steam fully before unblocking the game.' },
    };
  }

  const file = join(steamappsPath, manifestFileName(appId));
  const backup = `${file}.bak`;

  // The UI may be outdated: since its last read, Steam could have updated, reinstalled or removed the
  // game. Without seeing the live manifest there's no telling whether the backup is still its own.
  let text: string;
  let isFileLocked: boolean;

  try {
    text = await readFile(file, 'utf8');
    isFileLocked = await isLocked(file);
  } catch (err) {
    return { ok: false, error: mapError(file, err) };
  }

  let backupText: string | null = null;

  try {
    backupText = await readFile(backup, 'utf8');
  } catch (err) {
    // No backup is fine — fall through to a plain unblock. Any other read error is fatal.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        ok: false,
        error: { kind: 'read', message: `Could not read ${backup}: ${String(err)}` },
      };
    }
  }

  // Judge the very text we'd write, not a second read of the file. A locked manifest's backup is
  // always its own.
  const isStale =
    backupText !== null && !isFileLocked && getBackupState(text, backupText) === 'stale';
  const isRestorable = backupText !== null && !isStale;

  if (backupText !== null && isRestorable) {
    // Never restore a truncated/garbage backup over a possibly-good manifest.
    if (!isParseableManifest(backupText)) {
      return {
        ok: false,
        error: {
          kind: 'invalid',
          message: `Backup ${backup} is empty or unreadable — not restoring. Verify the game in Steam instead.`,
        },
      };
    }

    try {
      // writeFileAtomic replaces a locked or truncated .acf; the restored manifest stays writable
      // (unfrozen).
      await writeFileAtomic(file, backupText);
    } catch (err) {
      // writeFileAtomic may have cleared read-only before failing at rename — re-lock so a failed
      // unfreeze never leaves a *writable fake* manifest (Steam could then patch over the old
      // files). Failure-only (not `finally`): a successful restore must stay writable. The `.bak`
      // is dropped below only on success, so a retry still has the genuine original.
      await chmod(file, READONLY_MODE).catch(() => {});

      return { ok: false, error: mapError(file, err) };
    }

    // Genuine manifest is live again; drop the backup so the next freeze snapshots afresh.
    await rm(backup, { force: true }).catch(() => {});
  } else {
    // Nothing to restore — just clear the freeze lock.
    try {
      await unlockFile(file);
    } catch (err) {
      return { ok: false, error: mapError(file, err) };
    }
  }

  // Return the fresh on-disk state (genuine + writable) so the UI reflects the unfreeze.
  const read = await readManifest(steamappsPath, appId);

  return read.ok ? { ...read, isRestored: isRestorable } : read;
}

// Tags a manifest read with whether the update actually rewrote the file (false = already current).
function withChanged(read: AcfResult, isChanged: boolean): AcfUpdateResult {
  return read.ok
    ? { ok: true, isChanged, manifest: read.manifest, isReadonly: read.isReadonly }
    : read;
}

// True when the manifest already claims the branch's current build: every field applyBuild would
// set already matches, so the rewrite is a no-op and can be skipped. Mirrors applyBuild. Values
// arrive from the VDF parser as strings (incl. big depot gids, kept lossless — see vdf.ts); coerce
// defensively before comparing so a missing field reads as "not current".
function isAtBuild(
  appState: Record<string, unknown>,
  buildId: string,
  depotManifests: Record<string, string>,
): boolean {
  if (String(appState.buildid) !== buildId) return false;

  if (String(appState.TargetBuildID) !== buildId) return false;

  if (String(appState.StateFlags) !== '4') return false;

  if (String(appState.AutoUpdateBehavior) !== '1') return false;

  const installed = appState.InstalledDepots;

  if (installed && typeof installed === 'object') {
    for (const [depotId, depot] of Object.entries(installed as Record<string, unknown>)) {
      const gid = depotManifests[depotId];

      if (gid && depot && typeof depot === 'object') {
        if (String((depot as Record<string, unknown>).manifest) !== gid) return false;
      }
    }
  }

  return true;
}

// Rewrites the AppState fields that make Steam treat the install as current at the branch's
// build: build ids, each installed depot's manifest, StateFlags, AutoUpdateBehavior.
function applyBuild(
  appState: Record<string, unknown>,
  buildId: string,
  depotManifests: Record<string, string>,
): void {
  appState.buildid = buildId;
  appState.TargetBuildID = buildId;
  appState.StateFlags = '4';
  appState.AutoUpdateBehavior = '1';

  const installed = appState.InstalledDepots;

  if (!installed || typeof installed !== 'object') return;

  for (const [depotId, depot] of Object.entries(installed as Record<string, unknown>)) {
    const gid = depotManifests[depotId];

    if (gid && depot && typeof depot === 'object') {
      (depot as Record<string, unknown>).manifest = gid;
    }
  }
}
