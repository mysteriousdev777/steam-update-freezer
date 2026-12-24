import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { AcfError, AcfResult, AppManifest, InstalledDepot } from '@/shared/types';

import { isLocked } from '@/main/services/manifestLock';
import { parseVdf } from '@/main/services/vdf';

export const manifestFileName = (appId: string) => `appmanifest_${appId}.acf`;

// Inverse of manifestFileName: pulls the App ID out of an `appmanifest_<digits>.acf`
// filename, or null if it doesn't match (used when enumerating a library folder).
export const parseManifestAppId = (fileName: string): string | null =>
  /^appmanifest_(\d+)\.acf$/.exec(fileName)?.[1] ?? null;

// VDF values arrive as strings; coerce defensively and default missing keys to ''.
const str = (value: unknown): string => (value == null ? '' : String(value));

// Shorthand for the failed-read result shape.
const fail = (kind: AcfError['kind'], message: string): AcfResult => ({
  ok: false,
  error: { kind, message },
});

// Non-empty string or undefined — for optional VDF fields.
const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

// BetaKey out of the MountedConfig sub-block, if present.
const betaKeyOf = (block: unknown): string | undefined =>
  block && typeof block === 'object'
    ? nonEmpty((block as Record<string, unknown>).BetaKey)
    : undefined;

/**
 * The active Steam branch for an AppState, read from MountedConfig.BetaKey — the branch actually
 * mounted on disk, which is what a freeze/update must match. Verified against real manifests: a beta
 * install carries BetaKey here; a default-branch install has none (MountedConfig holds only
 * `language`), so absent ⇒ the default branch, which the steamcmd API names 'public'. We deliberately
 * ignore UserConfig.BetaKey (the user's *selected* branch): it diverges from the mounted branch only
 * while a switch is selected-but-not-yet-downloaded, and there it names a branch whose files aren't on
 * disk yet — applying it would desync the manifest.
 */
export const readBranch = (appState: Record<string, unknown>): string =>
  betaKeyOf(appState.MountedConfig) ?? 'public';

/**
 * Reads and parses `appmanifest_<appId>.acf` under `steamappsPath`, returning its key
 * fields or a mapped error. Pure read — never writes, so it's safe on live Steam files.
 */
export const readManifest = async (steamappsPath: string, appId: string): Promise<AcfResult> => {
  const file = join(steamappsPath, manifestFileName(appId));

  let text: string;
  let isReadonly: boolean;

  try {
    text = await readFile(file, 'utf8');
    isReadonly = await isLocked(file);
  } catch (err) {
    const isMissing = (err as NodeJS.ErrnoException).code === 'ENOENT';

    return isMissing
      ? fail('not-found', `No manifest at ${file}. Check the Steam folder and App ID.`)
      : fail('read', `Could not read ${file}: ${String(err)}`);
  }

  let appState: unknown;

  try {
    appState = (parseVdf(text) as { AppState?: unknown }).AppState;
  } catch (err) {
    return fail('parse', `Could not parse ${file}: ${String(err)}`);
  }

  if (!appState || typeof appState !== 'object') {
    return fail('invalid', `${file} has no "AppState" block.`);
  }

  // A locked manifest is frozen, so its backup is in use by definition.
  const backupState = isReadonly ? 'none' : await readBackupState(file, text);

  return {
    ok: true,
    isReadonly,
    hasBrokenFreeze: backupState === 'matching',
    hasStaleBackup: backupState === 'stale',
    manifest: toManifest(appState as Record<string, unknown>),
  };
};

/**
 * What the `.acf.bak` next to an *unlocked* manifest is worth:
 * - `none` — missing, or corrupt and can't restore anything;
 * - `matching` — the original of this very install, so the lock was lost;
 * - `stale` — Steam has reinstalled or updated the game since, so it must not be restored.
 */
export type BackupState = 'none' | 'matching' | 'stale';

/**
 * Compares `LastUpdated`: Steam changes it only when an install or update finishes (not when it
 * re-saves the manifest or finds a patch), and our rewrite leaves it alone. With the field missing
 * the backup counts as matching.
 */
export const getBackupState = (manifestText: string, backupText: string): BackupState => {
  if (!isParseableManifest(backupText)) return 'none';

  const current = readLastUpdated(manifestText);
  const saved = readLastUpdated(backupText);

  return current && saved && current !== saved ? 'stale' : 'matching';
};

/**
 * Reads the backup and rates it. An unreadable one counts as matching, so Block and Update refuse
 * instead of overwriting it. Don't use this to decide on a restore, where matching means "go ahead":
 * read the backup once and pass that text to getBackupState.
 */
export const readBackupState = async (file: string, manifestText: string): Promise<BackupState> => {
  let backupText: string;

  try {
    backupText = await readFile(`${file}.bak`, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'matching';
  }

  return getBackupState(manifestText, backupText);
};

const readLastUpdated = (text: string): string | undefined => {
  try {
    const root = parseVdf(text) as { AppState?: Record<string, unknown> };

    return nonEmpty(root.AppState?.LastUpdated);
  } catch {
    return undefined;
  }
};

// True when text parses as VDF with an AppState block — guards against restoring a corrupt backup.
export function isParseableManifest(text: string): boolean {
  if (text.trim().length === 0) return false;

  try {
    const root = parseVdf(text) as { AppState?: unknown };

    return Boolean(root.AppState) && typeof root.AppState === 'object';
  } catch {
    return false;
  }
}

// Maps the raw AppState object to our DTO.
const toManifest = (appState: Record<string, unknown>): AppManifest => ({
  appId: str(appState.appid),
  name: str(appState.name),
  installDir: str(appState.installdir),
  buildId: str(appState.buildid),
  branch: readBranch(appState),
  stateFlags: str(appState.StateFlags),
  installedDepots: toDepots(appState.InstalledDepots),
});

// InstalledDepots is a map of depotId -> { manifest, size }; flatten it to a list.
const toDepots = (raw: unknown): InstalledDepot[] => {
  if (!raw || typeof raw !== 'object') return [];

  return Object.entries(raw as Record<string, unknown>).map(([depotId, value]) => ({
    depotId,
    manifest: str((value as Record<string, unknown> | null)?.manifest),
  }));
};
