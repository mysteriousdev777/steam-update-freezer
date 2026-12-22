import { execFile } from 'node:child_process';
import { chmod, rename, stat, statfs } from 'node:fs/promises';
import { promisify } from 'node:util';

import type { AcfErrorKind } from '@/shared/types';

const execFileAsync = promisify(execFile);

// Windows maps chmod to the read-only attribute: no write bits = read-only, write bits = writable.
export const READONLY_MODE = 0o444;
export const WRITABLE_MODE = 0o644;

// pkexec's own exit codes: 126 = prompt dismissed, 127 = not authorized / no polkit agent.
const PKEXEC_DISMISSED = 126;
const PKEXEC_NOT_AUTHORIZED = 127;

// Our own exit code for "Steam is running", clear of the ones chattr/mv/pkexec use.
const STEAM_RUNNING = 10;

// statfs magics of the kernel's two NTFS drivers. ntfs3 may accept `chattr +i` but keep it in memory
// only, so the lock would silently vanish on remount. (ntfs-3g is FUSE, where chattr just fails.)
const NTFS_MAGICS = [0x7366746e, 0x5346544e];

// Prepended to every elevated script: the prompt can stay open for minutes, so Steam may have
// started since the caller's check. pgrep exits 1 for "no match"; anything else counts as running.
const STEAM_GUARD = `
pgrep -x steam >/dev/null
[ $? -eq 1 ] || exit ${STEAM_RUNNING}
`;

const LOCK_SCRIPT = 'chattr +i "$1"';
const UNLOCK_SCRIPT = 'chattr -i "$1"';

// Swap $1 (staged) over the immutable $2 in one privileged step, so there's a single prompt and a
// declined one changes nothing. $3 = "lock" makes the result immutable. A failed swap re-locks.
const SWAP_SCRIPT = `
chattr -i "$2" || exit 1
if mv -fT "$1" "$2"; then
  if [ "$3" = lock ]; then chattr +i "$2"; fi
else
  chattr +i "$2"
  exit 1
fi
`;

/** A lock/unlock failure whose message is ready to show to the user. */
export class LockError extends Error {
  readonly kind: AcfErrorKind;

  constructor(message: string, kind: AcfErrorKind = 'permission') {
    super(message);
    this.kind = kind;
  }
}

/**
 * True when the manifest is locked against Steam. Steam saves by renaming a temp file over the
 * `.acf`. Windows refuses that for a read-only file; Linux checks only the directory, so there the
 * lock is the immutable attribute and read-only mode alone does NOT count.
 */
export async function isLocked(file: string): Promise<boolean> {
  const isReadonly = ((await stat(file)).mode & 0o200) === 0;

  if (!isReadonly || process.platform !== 'linux') return isReadonly;

  return isImmutable(file);
}

/** Locks the file in place. On Linux this prompts for elevation; a failure leaves it unlocked. */
export async function lockFile(file: string): Promise<void> {
  await assertCanLock(file);
  await chmod(file, READONLY_MODE);

  if (process.platform !== 'linux') return;

  try {
    await runElevated(LOCK_SCRIPT, file);
  } catch (err) {
    await chmod(file, WRITABLE_MODE).catch(() => {});

    throw err;
  }
}

/** Unlocks the file in place, leaving it writable. */
export async function unlockFile(file: string): Promise<void> {
  if (process.platform === 'linux' && (await isLocked(file))) {
    await runElevated(UNLOCK_SCRIPT, file);
  }

  await chmod(file, WRITABLE_MODE);
}

/**
 * Renames `staged` over `file`, whether or not `file` is locked, and leaves the result locked when
 * `shouldLock`. The caller sets the staged file's mode, so on Windows it lands already read-only.
 */
export async function swapFile(staged: string, file: string, shouldLock: boolean): Promise<void> {
  if (process.platform === 'linux') {
    if (shouldLock) await assertCanLock(staged);

    // A missing target counts as unlocked.
    const isTargetLocked = await isLocked(file).catch(() => false);

    if (isTargetLocked || shouldLock) {
      await runElevated(SWAP_SCRIPT, staged, file, shouldLock ? 'lock' : '');

      return;
    }
  }

  // Best-effort: the target may not exist yet. Windows can't rename over a read-only file.
  await chmod(file, WRITABLE_MODE).catch(() => {});
  await rename(staged, file);
}

// Refuses filesystems where the lock would look fine but not last.
async function assertCanLock(file: string): Promise<void> {
  if (process.platform !== 'linux') return;

  if (NTFS_MAGICS.includes((await statfs(file)).type)) {
    throw new LockError(
      "This game is on an NTFS drive, where Linux can't lock files reliably. Move it to a library on a Linux filesystem such as ext4 or btrfs.",
    );
  }
}

async function isImmutable(file: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('lsattr', ['-d', file]);

    // "----i---------e------- /path" → flags are the first column.
    return stdout.split(' ', 1)[0].includes('i');
  } catch {
    // Unsupported filesystem or no lsattr: the attribute can't be set there either.
    return false;
  }
}

// Runs a script as root through the desktop's polkit password prompt, once Steam is confirmed closed.
async function runElevated(script: string, ...args: string[]): Promise<void> {
  try {
    await execFileAsync('pkexec', ['sh', '-c', STEAM_GUARD + script, 'sh', ...args]);
  } catch (err) {
    const { code, stderr } = err as { code?: unknown; stderr?: string };

    if (code === 'ENOENT') {
      throw new LockError('pkexec (polkit) was not found. It is needed to lock files on Linux.');
    }

    if (code === STEAM_RUNNING) {
      throw new LockError(
        'Steam was started in the meantime — nothing was changed. Close Steam fully and try again.',
        'steam-running',
      );
    }

    if (code === PKEXEC_DISMISSED) {
      throw new LockError('Administrator approval was cancelled — nothing was changed.');
    }

    if (code === PKEXEC_NOT_AUTHORIZED) {
      throw new LockError(
        'Could not get administrator approval. Run the app in a desktop session with a polkit agent.',
      );
    }

    throw new LockError(
      `Could not change the manifest lock. The drive's filesystem may not support it (exFAT doesn't, for example). ${stderr?.trim() ?? ''}`.trim(),
    );
  }
}
