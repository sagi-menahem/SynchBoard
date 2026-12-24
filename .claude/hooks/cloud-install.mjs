// cloud-kit: v6 (source: ai-dev-environment, claude/cloud)
// SessionStart hook, Claude Code cloud sessions only: print the owner's cloud rules and install npm
// dependencies.
// Covers the repo root and its direct subfolders that hold a package-lock.json. Skips a folder
// whose lockfile is unchanged since its last successful install, so a resumed session does not
// reinstall. The cloud image starts on an older Node than the repos pin and keeps other versions
// under /opt/node<major>/bin, so the pinned major is put first on PATH, here and for the session.
// Never fails the session: a failed install is reported to Claude (SessionStart
// stdout is added to its context) and retried next time.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';

if (process.env.CLAUDE_CODE_REMOTE !== 'true') process.exit(0);

const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();

/** The repo's own gate: .claude/verify.json, else a package.json script, else none. */
function verifyCommand() {
  const json = (name) => {
    try {
      return JSON.parse(readFileSync(path.join(root, name), 'utf8'));
    } catch {
      return {};
    }
  };
  const { command } = json('.claude/verify.json');
  if (command) return command;
  const script = ['verify', 'check', 'test'].find((name) => json('package.json').scripts?.[name]);
  return script ? `npm run ${script}` : null;
}

const verify = verifyCommand();
console.log(`## Cloud session notes (from the repo's owner, Sagi)

- He writes Hebrew: answer him in Hebrew. Code, identifiers, commands and commit messages stay English.
- End a work turn with this block, in Hebrew: מצב (local / pushed, with the branch) / החלטתי (reversible
  calls you made) / מחכה לך (what only he can do or decide, or כלום) / פתוח אצלי (what is left, or כלום).
- Work only on a \`claude/<topic>\` branch and push that. Never push or merge the default branch: every
  push there deploys production, and he lands the branch from his PC.
- Where AGENTS.md says to commit or push on the default branch, this rule wins.
- ${verify ? `The repo's verify command: \`${verify}\`. Run it once at the end.` : 'This repo has no verify command; say so instead of inventing one.'}
- Tests failing with "Process visibility unavailable for PID 1": run the command through
  \`unshare --fork --pid --mount-proc --kill-child=KILL bash -c '<command>; exit $?'\`.
- \`gh pr\` and \`gh issue\` are blocked here (GraphQL). Open a pull request with
  \`gh api repos/{owner}/{repo}/pulls -f head=claude/<topic> -f base=<default> -f title=... -f body=...\`.
- A preview deployment of your branch may use the production database: read only there.
- Connected services (Vercel, Supabase, mail, calendar, Drive) are for reading here.
- \`~/.claude/...\` paths and skills such as push-gate or end-worktree named in AGENTS.md exist only on
  his PC. For UI work read DESIGN.md and the nearest sibling page first.
- Never add a second repository to this session: the push guard would stop loading.
`);

/** The Node major the repo pins (package.json "volta", else .nvmrc / .node-version), else 24. */
function pinnedMajor() {
  const read = (name) => {
    const file = path.join(root, name);
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  };
  let pin = '';
  try {
    pin = JSON.parse(read('package.json') || '{}').volta?.node ?? '';
  } catch {
    // An unreadable package.json is npm's error to report, below.
  }
  return /^\s*v?(\d+)/.exec(pin || read('.nvmrc') || read('.node-version'))?.[1] ?? '24';
}

const major = pinnedMajor();
let nodeMajor = process.versions.node.split('.')[0];
if (major !== nodeMajor) {
  const bin = `/opt/node${major}/bin`;
  if (existsSync(`${bin}/node`)) {
    nodeMajor = major;
    process.env.PATH = `${bin}:${process.env.PATH}`;
    const line = `export PATH="${bin}:$PATH"\n`;
    const envFile = process.env.CLAUDE_ENV_FILE;
    const known = envFile && existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
    if (envFile && !known.includes(line)) appendFileSync(envFile, line);
    console.log(`Cloud setup: Node ${major}, the version this repo uses, is on PATH.`);
  } else {
    console.log(
      `Cloud setup: this repo uses Node ${major}, but only Node ${nodeMajor} was found. ` +
        'A failing check may come from that.'
    );
  }
}

const subfolders = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !/^(\.|node_modules$)/.test(entry.name))
  .map((entry) => path.join(root, entry.name));

// The hook has 600 s in all. Past that it is cancelled, and the notes above are lost with it.
const deadline = Date.now() + 540_000;

for (const folder of [root, ...subfolders]) {
  const lockfile = path.join(folder, 'package-lock.json');
  if (!existsSync(lockfile)) continue;
  const name = path.relative(root, folder) || 'the repo root';
  const stamp = path.join(folder, 'node_modules', '.cloud-install.sha256');
  // The Node major is part of the stamp: native modules built for another one do not load.
  const hash = createHash('sha256').update(readFileSync(lockfile)).update(nodeMajor).digest('hex');
  if (existsSync(stamp) && readFileSync(stamp, 'utf8') === hash) continue;
  rmSync(stamp, { force: true });

  // npm's own output goes to stderr, to keep it out of Claude's context.
  const result = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], {
    cwd: folder,
    stdio: ['ignore', 2, 2],
    timeout: Math.max(1000, deadline - Date.now()),
  });
  if (result.status === 0) {
    writeFileSync(stamp, hash);
    console.log(`Cloud setup: dependencies installed with npm ci in ${name}.`);
  } else {
    console.log(`Cloud setup: npm ci FAILED in ${name}. Run it yourself and report the error.`);
  }
}
