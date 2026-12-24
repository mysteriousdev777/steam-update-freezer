import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, normalize } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Where the Steam client records its install path on Windows.
const STEAM_REGISTRY_KEY = 'HKCU\\Software\\Valve\\Steam';
const STEAM_PATH_VALUE = 'SteamPath';

/**
 * Steam install root from the registry (`SteamPath`), normalized, or null if Steam isn't
 * installed / the value can't be read. The base for locating each library's `steamapps`
 * folder and `libraryfolders.vdf` (see steamLibraries).
 */
export const getSteamRootPath = async (): Promise<string | null> => {
  if (process.platform === 'linux') return getLinuxSteamRootPath();

  try {
    const { stdout } = await execFileAsync('reg', [
      'query',
      STEAM_REGISTRY_KEY,
      '/v',
      STEAM_PATH_VALUE,
    ]);

    const steamPath = parseRegSz(stdout, STEAM_PATH_VALUE);

    // Registry path uses forward slashes; normalize to native separators.
    return steamPath ? normalize(steamPath) : null;
  } catch {
    // `reg` exits non-zero when the key/value is missing (Steam not installed).
    return null;
  }
};

// Parses a `reg query` line ("  SteamPath  REG_SZ  c:/...steam") → the value after REG_SZ.
const parseRegSz = (stdout: string, valueName: string): string | null => {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (!line.startsWith(valueName)) continue;

    const match = line.match(/REG_SZ\s+(.+)$/);

    if (match) return match[1].trim();
  }

  return null;
};

// Known Steam roots on Linux, in priority order: native (also Bazzite), legacy symlink, Flatpak.
const getLinuxSteamRootCandidates = (): string[] => {
  const home = homedir();

  return [
    join(home, '.local', 'share', 'Steam'),
    join(home, '.steam', 'steam'),
    join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
  ];
};

// First candidate that has a `steamapps` folder, or null if Steam isn't installed.
const getLinuxSteamRootPath = async (): Promise<string | null> => {
  for (const candidate of getLinuxSteamRootCandidates()) {
    try {
      await access(join(candidate, 'steamapps'));

      return candidate;
    } catch {
      // Not here; try the next candidate.
    }
  }

  return null;
};
