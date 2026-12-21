// Bump the version, commit it and create an annotated `v<version>` tag. Pushing the tag
// (`git push --follow-tags`) triggers the release workflow (.github/workflows/release.yml).
// Usage: pnpm bump <patch|minor|major>  (defaults to patch)
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const type = process.argv[2] ?? 'patch';

if (!['patch', 'minor', 'major'].includes(type)) {
  console.error(`Invalid bump type "${type}". Usage: pnpm bump <patch|minor|major>`);
  process.exit(1);
}

execSync(`pnpm version ${type} --no-git-tag-version`, { stdio: 'inherit' });

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
execSync('git add package.json', { stdio: 'inherit' });
execSync(`git commit -m "chore(release): v${version}"`, { stdio: 'inherit' });
// Annotated, so `git push --follow-tags` pushes it along with the commit.
execSync(`git tag -a v${version} -m "v${version}"`, { stdio: 'inherit' });
