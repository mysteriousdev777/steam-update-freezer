import { execFile } from 'node:child_process';
import { chmod, rename, stat } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Windows maps chmod to the read-only attribute: no write bits = read-only, write bits = writable.
export const READONLY_MODE = 0o444;
export const WRITABLE_MODE = 0o644;

// pkexec's own exit codes: 126 = prompt dismissed, 127 = not authorized / no polkit agent.
const PKEXEC_DISMISSED = 126;
const PKEXEC_NOT_AUTHORIZED = 127;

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
export class LockError extends Error {}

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
  await chmod(file, READONLY_MODE);

  if (process.platform !== 'linux') return;

  try {
    await runElevated(['chattr', '+i', file]);
  } catch (err) {
    await chmod(file, WRITABLE_MODE).catch(() => {});

    throw err;
  }
}

/** Unlocks the file in place, leaving it writable. */
export async function unlockFile(file: string): Promise<void> {
  if (process.platform === 'linux' && (await isLocked(file))) {
    await runElevated(['chattr', '-i', file]);
  }

  await chmod(file, WRITABLE_MODE);
}

/**
 * Renames `staged` over `file`, whether or not `file` is locked, and leaves the result locked when
 * `shouldLock`. The caller sets the staged file's mode, so on Windows it lands already read-only.
 */
export async function swapFile(staged: string, file: string, shouldLock: boolean): Promise<void> {
  if (process.platform === 'linux') {
    // A missing target counts as unlocked.
    const isTargetLocked = await isLocked(file).catch(() => false);

    if (isTargetLocked || shouldLock) {
      await runElevated(['sh', '-c', SWAP_SCRIPT, 'sh', staged, file, shouldLock ? 'lock' : '']);

      return;
    }
  }

  // Best-effort: the target may not exist yet. Windows can't rename over a read-only file.
  await chmod(file, WRITABLE_MODE).catch(() => {});
  await rename(staged, file);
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

// Runs one command as root through the desktop's polkit password prompt.
async function runElevated(command: string[]): Promise<void> {
  try {
    await execFileAsync('pkexec', command);
  } catch (err) {
    const { code, stderr } = err as { code?: unknown; stderr?: string };

    if (code === 'ENOENT') {
      throw new LockError('pkexec (polkit) was not found. It is needed to lock files on Linux.');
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
      `Could not change the manifest lock. The drive's filesystem may not support it (NTFS and exFAT don't). ${stderr?.trim() ?? ''}`.trim(),
    );
  }
}
