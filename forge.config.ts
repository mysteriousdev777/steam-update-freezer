import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';

import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerZIP } from '@electron-forge/maker-zip';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import type { ForgeConfig } from '@electron-forge/shared-types';
import { FuseV1Options, FuseVersion } from '@electron/fuses';

import { version } from './package.json';
import { mainConfig } from './webpack.main.config';
import { rendererConfig } from './webpack.renderer.config';

// Releases are built and published by GitHub Actions (.github/workflows/release.yml).
const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    icon: './assets/favicon',
    // Names the Linux folder, binary and zip. Without it they get productName, whose spaces break
    // Electron's SUID sandbox helper (electron/electron#44414). Windows keeps productName.
    ...(process.platform === 'linux' && { name: 'SteamUpdateFreezer' }),
  },
  rebuildConfig: {},
  hooks: {
    // The Linux binary carries no icon. The window (main/index.ts) and the README's launcher entry
    // use this file.
    postPackage: async (_config, { platform, outputPaths }) => {
      if (platform !== 'linux') return;

      for (const outputPath of outputPaths) {
        await copyFile(
          './assets/metal_gamer_snowflake.png',
          join(outputPath, 'resources', 'icon.png'),
        );
      }
    },
  },
  makers: [
    new MakerSquirrel({
      setupIcon: './assets/favicon.ico',
      setupExe: `SteamUpdateFreezer-Setup-${version}.exe`,
      // "Installed apps" entry icon; without it Squirrel falls back to the
      // default Electron icon. HEAD tracks the default branch across renames.
      iconUrl:
        'https://raw.githubusercontent.com/mysteriousdev777/steam-update-freezer/HEAD/assets/favicon.ico',
    }),
    // Linux (incl. Bazzite/SteamOS): a plain zip, no extra system tools (dpkg/rpmbuild) needed.
    new MakerZIP({}, ['darwin', 'linux']),
  ],
  plugins: [
    new AutoUnpackNativesPlugin({}),
    new WebpackPlugin({
      mainConfig,
      // Disable Forge's default dev CSP header so <meta> is the sole CSP source; else it AND-combines
      // and its `default-src 'self'` blocks whatever <meta> adds. '' respected via `??`.
      devContentSecurityPolicy: '',
      renderer: {
        config: rendererConfig,
        entryPoints: [
          {
            html: './src/renderer/index.html',
            js: './src/renderer/index.tsx',
            name: 'main_window',
            preload: {
              js: './src/preload/index.ts',
            },
          },
        ],
      },
    }),
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
