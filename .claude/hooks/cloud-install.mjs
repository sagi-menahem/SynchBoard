// cloud-kit: v2 (source: ai-dev-environment, claude/cloud)
// SessionStart hook: install npm dependencies in Claude Code cloud sessions only.
// Covers the repo root and its direct subfolders that hold a package-lock.json. Skips a folder
// whose lockfile is unchanged since its last successful install, so a resumed session does not
// reinstall. Never fails the session: a failed install is reported to Claude (SessionStart
// stdout is added to its context) and retried next time.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

if (process.env.CLAUDE_CODE_REMOTE !== 'true') process.exit(0);

const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const subfolders = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !/^(\.|node_modules$)/.test(entry.name))
  .map((entry) => path.join(root, entry.name));

for (const folder of [root, ...subfolders]) {
  const lockfile = path.join(folder, 'package-lock.json');
  if (!existsSync(lockfile)) continue;
  const name = path.relative(root, folder) || 'the repo root';
  const stamp = path.join(folder, 'node_modules', '.cloud-install.sha256');
  const hash = createHash('sha256').update(readFileSync(lockfile)).digest('hex');
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === hash) continue;
  rmSync(stamp, { force: true });

  // npm's own output goes to stderr, to keep it out of Claude's context.
  const result = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], {
    cwd: folder,
    stdio: ['ignore', 2, 2],
  });
  if (result.status === 0) {
    writeFileSync(stamp, hash);
    console.log(`Cloud setup: dependencies installed with npm ci in ${name}.`);
  } else {
    console.log(`Cloud setup: npm ci FAILED in ${name}. Run it yourself and report the error.`);
  }
}
