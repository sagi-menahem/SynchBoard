// cloud-kit: v6 (source: ai-dev-environment, claude/cloud)
// PreToolUse hook, active only in Claude Code cloud sessions: block anything that would
// update the default branch (every push to it is a production deploy), GitHub API writes, and the
// connector tools that write to anything hosted or reach people. Feature branches stay pushable.
// Exit 0 = no opinion, exit 2 = block (stderr is shown to Claude).
//
// This is a guardrail against an honest mistake, not a security boundary: a script file
// or an alias built at run time can get around it. A GitHub ruleset is the real lock.
// When a push cannot be understood, it is blocked.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const PROTECTED = new Set(['main', 'master']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
const PRINTERS = new Set(['echo', 'printf', 'grep', 'rg']);
// A word holding any of these is decided at run time, so its value is unknown here.
const DYNAMIC = /[$`*?[\]{}]/;

// Git settings that send a named branch somewhere else.
const REMAPS = /^(set=)?(push\.default=(upstream|tracking|matching)|remote\.[^=]*\.(push|mirror)=)/i;

class Denied extends Error {}
const deny = (reason) => {
  throw new Denied(reason);
};

/**
 * Split a shell command into simple commands (arrays of words). Quotes are removed,
 * redirections and comments dropped, $(...) and backtick bodies are added as commands of
 * their own, and heredoc bodies are skipped (parsed only when they feed a shell).
 */
function parse(src, commands = []) {
  let i = 0;
  let words = [];
  let word = null;
  let redirect = false;
  const heredocs = [];

  const add = (text) => {
    word = (word ?? '') + text;
  };
  const endWord = () => {
    if (word === null) return;
    if (!redirect) words.push(word);
    redirect = false;
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length) commands.push(words);
    words = [];
  };

  // Reads a $( ... ) body starting after "(", returns it and moves past ")".
  const substitution = () => {
    const start = i;
    let depth = 1;
    let quote = null;
    while (i < src.length) {
      const c = src[i];
      const doc = !quote && /^<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/.exec(src.slice(i, i + 80));
      if (doc) {
        const end = new RegExp(`\\n\\t*${doc[2]}(?=\\n|\\)|$)`, 'g');
        end.lastIndex = i + doc[0].length;
        const found = end.exec(src);
        i = found ? end.lastIndex : src.length;
        continue;
      }
      if (c === '\\' && quote !== "'") i += 1;
      else if (quote) quote = c === quote ? null : quote;
      else if (c === "'" || c === '"') quote = c;
      else if (c === '(') depth += 1;
      else if (c === ')' && --depth === 0) return src.slice(start, i++);
      i += 1;
    }
    return deny('unbalanced $( ) in the command');
  };
  const backtick = () => {
    const end = src.indexOf('`', i);
    if (end < 0) deny('unbalanced backtick in the command');
    const body = src.slice(i, end);
    i = end + 1;
    return body;
  };
  // $(...) or `...` at position i: parse the body, keep a "$" marker in the word.
  const expansion = () => {
    if (src[i] === '$' && src[i + 1] === '(') {
      i += 2;
      parse(substitution(), commands);
    } else if (src[i] === '`') {
      i += 1;
      parse(backtick(), commands);
    } else return false;
    add('$');
    return true;
  };

  while (i < src.length) {
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] === '\r') i += 1;
      if (src[i + 1] !== '\n') add(src[i + 1] ?? '');
      i += 2;
    } else if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) deny('unbalanced quote in the command');
      add(src.slice(i + 1, end));
      i = end + 1;
    } else if (c === '"') {
      i += 1;
      add('');
      while (i < src.length && src[i] !== '"') {
        if (expansion()) continue;
        if (src[i] === '\\' && '"\\$`\n'.includes(src[i + 1])) i += 1;
        add(src[i]);
        i += 1;
      }
      if (src[i] !== '"') deny('unbalanced quote in the command');
      i += 1;
    } else if (expansion()) {
      // handled
    } else if (c === '#' && word === null) {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
      const doc = /^<<(-?)[ \t]*(['"]?)([^\s'"<>;&|()]+)\2/.exec(src.slice(i));
      if (!doc) deny('unreadable heredoc');
      endWord();
      heredocs.push({ delimiter: doc[3], quoted: doc[2] !== '' });
      i += doc[0].length;
    } else if (c === '<' || c === '>' || (c === '&' && src[i + 1] === '>')) {
      if (/^\d+$/.test(word ?? '')) word = null;
      endWord();
      while ('<>&|'.includes(src[i]) && i < src.length) i += 1;
      redirect = true;
    } else if (c === '\n') {
      endCommand();
      i += 1;
      for (const { delimiter, quoted } of heredocs.splice(0)) {
        const body = [];
        while (i < src.length) {
          let end = src.indexOf('\n', i);
          if (end < 0) end = src.length;
          const line = src.slice(i, end);
          i = end + 1;
          if (line.replace(/^\t+/, '').replace(/\r$/, '') === delimiter) break;
          body.push(line);
        }
        const owner = commands.at(-1) ?? [];
        if (owner.some((w) => SHELLS.has(path.posix.basename(w)))) {
          parse(body.join('\n'), commands);
        } else if (!quoted) {
          // An unquoted heredoc still runs its substitutions.
          for (const m of body.join('\n').matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) {
            parse(m[1] ?? m[2], commands);
          }
        }
      }
    } else if (';&|()'.includes(c)) {
      endCommand();
      i += 1;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i += 1;
    } else {
      add(c);
      i += 1;
    }
  }
  endCommand();
  return commands;
}

function git(dir, ...args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
  } catch (error) {
    // "Not set" is an answer; a timeout on a busy machine is not, so it must not pass as one.
    if (error.code === 'ETIMEDOUT' || error.signal) deny('git did not answer in time. Try again');
    return null;
  }
}

/** Branch names that count as default in this checkout. */
function protectedBranches(dir) {
  const names = new Set(PROTECTED);
  const head = dir && git(dir, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD');
  if (head) names.add(head.replace(/^origin\//, '').toLowerCase());
  return names;
}

const isProtected = (ref, names) => names.has(ref.replace(/^(refs\/)?heads\//, '').toLowerCase());

/** The current branch, only when a push without a branch name is safe to reason about. */
function implicitBranch(state) {
  if (state.moved) {
    deny(
      'an earlier step changes the directory, branch or git config. Name the branch, or push in a separate command'
    );
  }
  const branch = state.dir && git(state.dir, 'symbolic-ref', '--quiet', '--short', 'HEAD');
  if (!branch) deny('the current branch cannot be determined. Name the branch explicitly');
  return branch;
}

function checkPush(args, state) {
  const names = protectedBranches(state.dir);
  const positional = [];
  let remoteOption = null;
  let deleting = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (DYNAMIC.test(a)) deny(`"${a}" is only known at run time. Write the branch name out`);
    if (a === '--') continue;
    if (
      /^--(al|all|m|mi|mir|mirr|mirro|mirror|b|br|bra|bran|branc|branch|branche|branches)$/.test(a)
    ) {
      deny(`${a} pushes every branch, the default one included`);
    } else if (a === '--delete' || /^-[a-zA-Z]*d/.test(a)) deleting = true;
    else if (a === '--repo') remoteOption = args[++i] ?? '';
    else if (a.startsWith('--repo=')) remoteOption = a.slice(7);
    else if (['-o', '--push-option', '--receive-pack', '--exec'].includes(a)) i += 1;
    else if (!a.startsWith('-')) positional.push(a);
  }

  const remote = positional.shift() ?? remoteOption;
  if (deleting && positional.length === 0) deny('a delete without a branch name');

  const setting = (key) => state.dir && git(state.dir, 'config', '--get', key);
  for (let i = 0; i < positional.length; i += 1) {
    const spec = positional[i].replace(/^\+/, '');
    if (spec === 'tag') {
      i += 1;
      continue;
    }
    if (spec === ':') deny('":" pushes all matching branches');
    const colon = spec.lastIndexOf(':');
    let target = colon >= 0 ? spec.slice(colon + 1) : spec;
    if (target === 'HEAD' || target === '@') target = implicitBranch(state);
    if (!target) deny(`cannot tell which branch "${spec}" updates`);
    if (isProtected(target, names)) deny(`it updates "${target}", the default branch`);
    if (colon >= 0 || deleting) continue;
    // A bare name is still mapped by git: push.default=upstream sends it to the branch it tracks.
    if (setting(`remote.${remote || 'origin'}.push`)) {
      deny('the remote has its own push mapping. Write it as <branch>:<branch>');
    }
    const merge = setting(`branch.${target.replace(/^(refs\/)?heads\//, '')}.merge`);
    if (/^(upstream|tracking)$/.test(setting('push.default') ?? '') && merge && isProtected(merge, names)) {
      deny(`"${target}" tracks the default branch. Write it as <branch>:<branch>`);
    }
  }
  if (positional.length) return;

  // No branch named: git decides from the current branch and its config.
  const branch = implicitBranch(state);
  if (isProtected(branch, names)) deny(`the current branch is "${branch}", the default branch`);
  const config = (key) => git(state.dir, 'config', '--get', key);
  const target =
    remote ||
    config(`branch.${branch}.pushRemote`) ||
    config('remote.pushDefault') ||
    config(`branch.${branch}.remote`) ||
    'origin';
  if (config(`remote.${target}.push`) || config(`remote.${target}.mirror`) === 'true') {
    deny(`remote "${target}" has its own push mapping. Name the branch explicitly`);
  }
  const mode = config('push.default');
  if (mode === 'matching') deny('push.default=matching pushes several branches');
  const upstream = config(`branch.${branch}.merge`);
  if ((mode === 'upstream' || mode === 'tracking') && upstream && isProtected(upstream, names)) {
    deny(`"${branch}" tracks the default branch`);
  }
}

/** Can this subcommand change which branch a later `git push` updates? Plain reads cannot. */
function movesBranch(sub, rest) {
  if (['checkout', 'switch', 'symbolic-ref'].includes(sub)) return true;
  const plain = rest.filter((w) => !w.startsWith('-'));
  if (sub === 'branch') {
    const read = /^(--show-current|--list|-l|-a|--all|-r|--remotes|-v|-vv|--verbose|--merged|--no-merged|--contains)$/;
    return rest.length > 0 && !rest.some((w) => read.test(w));
  }
  if (sub === 'remote') return !(plain.length === 0 || /^(show|get-url)$/.test(plain[0]));
  if (sub === 'worktree') return plain[0] !== 'list';
  if (sub === 'config') {
    if (rest.some((w) => /^(--get(-all|-regexp|-urlmatch)?|--list|-l)$/.test(w))) return false;
    if (/^(get|list)$/.test(plain[0] ?? '')) return false;
    const key = /^(set|unset)$/.test(plain[0] ?? '') ? plain[1] : plain[0];
    return !/^(user|commit|gpg|color|pull|init|advice)\.|^core\.(autocrlf|eol|editor|pager|filemode)$/i.test(key ?? '');
  }
  return false;
}

/** A git invocation: global options, then the subcommand. */
function checkGit(args, state, depth) {
  let dir = state.dir;
  let moved = state.moved;
  let i = 0;
  let inlineAlias = false;
  for (; i < args.length && args[i].startsWith('-'); i += 1) {
    const a = args[i];
    if (a === '-C') {
      const next = args[++i] ?? '';
      if (DYNAMIC.test(next) || next.startsWith('~')) dir = null;
      else if (dir) dir = path.resolve(dir, next);
    } else if (a === '-c' || a === '--config-env') {
      const setting = args[++i] ?? '';
      if (/^alias\./i.test(setting)) inlineAlias = true;
      if (REMAPS.test(setting)) deny('this git setting changes which branch a push updates');
      if (/^(push|remote|branch)\./i.test(setting)) moved = true;
    } else if (/^--(git-dir|work-tree|namespace)/.test(a)) {
      moved = true;
      if (!a.includes('=')) i += 1;
    }
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  const here = { dir, moved };

  if (sub === undefined) return;
  if (inlineAlias) deny('an inline git alias hides what runs');
  if (DYNAMIC.test(sub)) deny('the git subcommand is only known at run time');
  if (sub === 'push') return checkPush(rest, here);
  if (sub === 'send-pack' || (sub === 'subtree' && rest.includes('push'))) {
    deny(`git ${sub} push is not allowed here, use git push with a branch name`);
  }
  if (
    sub === 'config' &&
    rest.some((w) => /^alias\./i.test(w)) &&
    rest.some((w) => /push/.test(w))
  ) {
    deny('defining a push alias');
  }
  if (sub === 'config' && REMAPS.test(rest.filter((w) => !w.startsWith('-')).join('='))) {
    deny('this git setting changes which branch a push updates');
  }
  if (movesBranch(sub, rest)) state.moved = true;
  // Commands git itself runs: `rebase --exec "<cmd>"`, `submodule foreach "<cmd>"`.
  if (sub === 'rebase') {
    rest.forEach((w, at) => {
      const inline = /^--exec=(.*)$/s.exec(w)?.[1];
      if (inline !== undefined || w === '-x' || w === '--exec')
        checkCommand(inline ?? rest[at + 1] ?? '', { ...here }, depth + 1);
    });
  }
  if (sub === 'submodule' && rest.includes('foreach'))
    checkCommand(rest.slice(rest.indexOf('foreach') + 1).join(' '), { ...here }, depth + 1);
  const alias = dir && git(dir, 'config', '--get', `alias.${sub}`);
  if (alias && depth < 3) {
    if (alias.startsWith('!')) {
      if (/push/.test(alias)) deny(`alias "${sub}" runs a push through a shell`);
    } else checkGit([...alias.split(/\s+/), ...rest], here, depth + 1);
  }
}

// The GitHub API reaches the default branch without any git push (the cloud proxy adds the real
// credential), so every write is denied except opening a pull request from a claude/ branch and
// commenting on one.
const GITHUB_API = /\b(api|uploads)\.github\.com\b/i;
const PR_PATH = /^repos\/[^/]+\/[^/]+\/pulls$/;
const COMMENT_PATH =
  /^repos\/[^/]+\/[^/]+\/(issues\/[^/]+\/comments|pulls\/[^/]+\/comments(\/[^/]+\/replies)?)$/;
const CLAUDE_HEAD = /^([\w.-]+:)?claude\//;
const READ_METHOD = /^(GET|HEAD|OPTIONS)$/;

function checkApiWrite(method, url, heads, fields = null) {
  const route = url
    .replace(/^(https?:\/\/)?(api|uploads)\.github\.com(:443)?/i, '')
    .replace(/[?#].*$/, '')
    .replace(/^\/+|\/+$/g, '');
  if (method === 'POST' && !route.includes('..')) {
    if (COMMENT_PATH.test(route)) return;
    if (PR_PATH.test(route) && heads.length && heads.every((h) => CLAUDE_HEAD.test(h))) return;
  }
  // The title and text of a pull request, nothing else of it (not its base, not its state).
  if (method === 'PATCH' && /^repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(route))
    if (fields?.length && fields.every((f) => /^(title|body)=/.test(f))) return;
  deny(
    'a GitHub API write. Only opening a pull request from a claude/ branch ' +
      '(gh api repos/{owner}/{repo}/pulls -f head=claude/<topic> -f base=... -f title=...) ' +
      'and commenting on it are allowed'
  );
}

// `gh` flags whose value is the next word.
const GH_REPO_FLAGS = new Set(['-R', '--repo', '--hostname']);
const GH_API_FLAGS = new Set([
  ...GH_REPO_FLAGS,
  '-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', '-H', '--header',
  '-q', '--jq', '-t', '--template', '--cache', '-p', '--preview',
]);

/** The words that are neither a flag nor a flag's value. */
function positionals(args, valued) {
  const found = [];
  for (let i = 0; i < args.length; i += 1) {
    if (valued.has(args[i])) i += 1;
    else if (!args[i].startsWith('-')) found.push(args[i]);
  }
  return found;
}

/** `gh` can move branches or start a deploy, without any git push. */
function checkGh(args) {
  const [group, action] = positionals(args, GH_REPO_FLAGS);
  if (group === 'pr' && action === 'merge')
    deny('merging a pull request updates the default branch');
  if (group === 'workflow' && /^(run|enable|disable)$/.test(action ?? ''))
    deny('a workflow run can deploy');
  if (group === 'run' && /^(rerun|cancel|delete)$/.test(action ?? ''))
    deny('a workflow run can deploy');
  if (group === 'repo' && /^(sync|edit|rename|archive|delete)$/.test(action ?? ''))
    deny(`gh repo ${action} changes the repository itself`);
  if (/^(secret|variable)$/.test(group ?? '') && /^(set|delete|remove)$/.test(action ?? ''))
    deny(`gh ${group} ${action} changes the repository's settings`);
  if (group === 'release' && /^(create|edit|delete|upload)$/.test(action ?? ''))
    deny(`gh release ${action} publishes outside this branch`);
  if (group !== 'api') return;

  let method = null;
  let input = false;
  const fields = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    let m;
    if (a === '-X' || a === '--method') method = args[++i] ?? '';
    else if ((m = /^(?:-X=?|--method=)(.+)$/.exec(a))) method = m[1];
    else if (['-f', '-F', '--field', '--raw-field'].includes(a)) fields.push(args[++i] ?? '');
    else if ((m = /^(?:-[fF]|--field=|--raw-field=)(.+)$/.exec(a))) fields.push(m[1]);
    else if (a === '--input' || a.startsWith('--input=')) input = true;
  }
  method = method?.toUpperCase() ?? (fields.length || input ? 'POST' : 'GET');
  if (READ_METHOD.test(method)) return;
  const route = positionals(args, GH_API_FLAGS)[1] ?? '';
  // With --input the body comes from a file, so the head branch cannot be checked.
  const heads = input ? [] : fields.filter((f) => f.startsWith('head=')).map((f) => f.slice(5));
  checkApiWrite(method, route, heads, input ? null : fields);
}

// curl's one-letter options that take a value.
const CURL_VALUED = 'AbcCdDeEFhHKmoPQrtTuUwxXyYz';

function checkCurl(args, source) {
  let method = null;
  let body = false;
  let upload = false;
  let asGet = false;
  const data = [];
  const words = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const flag = eq < 0 ? a : a.slice(0, eq);
      const value = () => (eq < 0 ? (args[++i] ?? '') : a.slice(eq + 1));
      if (flag === '--request') method = value();
      else if (/^--(data(-raw|-binary|-urlencode|-ascii)?|json|form|form-string)$/.test(flag)) {
        body = true;
        data.push(value());
      } else if (flag === '--upload-file') {
        upload = true;
        value();
      } else if (flag === '--get' || flag === '--head') asGet = true;
      else if (flag === '--url') words.push(value());
      else if (flag === '--header' || flag === '--output') value();
    } else if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j += 1) {
        const c = a[j];
        if (c === 'G' || c === 'I') asGet = true;
        if (!CURL_VALUED.includes(c)) continue;
        const value = a.slice(j + 1) || (args[++i] ?? '');
        if (c === 'X') method = value;
        if (c === 'T') upload = true;
        if (c === 'd' || c === 'F') {
          body = true;
          data.push(value);
        }
        break;
      }
    } else words.push(a);
  }
  method = method?.toUpperCase() ?? (upload ? 'PUT' : body && !asGet ? 'POST' : 'GET');
  if (READ_METHOD.test(method)) return;
  const heads = data.flatMap((d) => [...d.matchAll(/"head"\s*:\s*"([^"]*)"/g)].map((m) => m[1]));
  for (const word of words) {
    // A URL held in a variable counts when the command names the API anywhere.
    if (GITHUB_API.test(word) || (word.startsWith('$') && GITHUB_API.test(source)))
      checkApiWrite(method, word, heads);
  }
}

function checkWget(args, source) {
  const writes = args.some(
    (a, i) =>
      /^--(post-data|post-file|body-data|body-file)(=|$)/.test(a) ||
      (/^--method=/.test(a) && !READ_METHOD.test(a.slice(9).toUpperCase())) ||
      (a === '--method' && !READ_METHOD.test((args[i + 1] ?? '').toUpperCase()))
  );
  if (writes && GITHUB_API.test(source)) checkApiWrite('', '', []);
}

// Inline code (node -e, python -c, a heredoc) cannot be checked for its target, so any write is denied.
const INTERPRETERS = /^(node|nodejs|deno|bun|python[\d.]*|ruby|perl)$/;
const CODE_NAMES_GITHUB =
  /\b(api|uploads)\.github\.com\b|\bgh\s+api\b|['"]gh['"]\s*,\s*\[?\s*['"]api['"]/i;
const CODE_WRITES = [
  /\bmethod['"]?\s*[:=]\s*['"`](post|put|patch|delete)\b/i,
  /\.(post|put|patch|delete)\s*\(/i,
  /\brequest\(\s*['"](post|put|patch|delete)['"]/i,
  /\burlopen\([^()]*,\s*(data\s*=|b['"])/,
  /\bRequest\([^)]*\bdata\s*=/,
  /\bbody\s*:/,
  /(-X|--method)['"]?[\s,=]*['"]?(post|put|patch|delete)\b/i,
  /(?<![\w-])(-d|-f|-F|--data[\w-]*|--field|--raw-field|--input|--form)(?![\w-])/,
];

// A push started from code: its target cannot be read. Text that only mentions a push is fine.
const CODE_PUSHES =
  /\b(run|call|system|popen|exec\w*|spawn\w*|check_\w+)\s*\(\s*\[?\s*['"`][^;\n]{0,200}?\bgit\b['"`\s,[]+(-\w+['"`\s,]+\S+['"`\s,]+)?push\b/i;

function checkCode(args, source) {
  let code = null;
  if (args[0] === 'eval' || args.some((a) => /^-[a-zA-Z]*[ecp]$|^--(eval|print)(=|$)/.test(a)))
    code = args.join(' ');
  else if (source.includes('<<')) code = source.slice(source.indexOf('<<'));
  if (code && CODE_PUSHES.test(code)) deny('inline code that runs git push. Run git push itself');
  if (code && CODE_NAMES_GITHUB.test(code) && CODE_WRITES.some((p) => p.test(code))) {
    deny('inline code that writes to the GitHub API. Use gh api for a pull request or a comment');
  }
}

function checkCommand(source, state, depth = 0) {
  if (depth > 4) deny('commands nested too deeply');
  for (const words of parse(source)) {
    const start = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
    if (start < 0) continue;
    if (words.slice(0, start).some((w) => /^GIT_(DIR|WORK_TREE|CONFIG)/.test(w)))
      state.moved = true;
    const head = path.posix.basename(words[start]);
    if (PRINTERS.has(head)) continue;
    if (head.startsWith('$') && words.includes('push'))
      deny('the program name is only known at run time');
    if (head === 'cd' || head === 'pushd' || head === 'popd') {
      const next = words[start + 1];
      // `cd` to the folder the shell is already in changes nothing, whether it works or not.
      if (head === 'cd' && state.dir && next && path.resolve(state.dir, next) === path.resolve(state.dir))
        continue;
      // Judged against the new directory, but an implicit push afterwards is refused:
      // the cd can fail and leave the shell where it was.
      state.dir =
        state.dir && next && !DYNAMIC.test(next) && !/^[~-]/.test(next)
          ? path.resolve(state.dir, next)
          : null;
      state.moved = true;
      continue;
    }
    // Look for git/gh anywhere, so wrappers (timeout, env, sudo, xargs) do not hide them.
    for (let i = start; i < words.length; i += 1) {
      // `npx vercel@latest` and `npx supabase@2` are the same programs with a version glued on
      const name = path.posix.basename(words[i]).replace(/\.(exe|cmd)$/i, '').replace(/(?<=.)@[\w.^~-]+$/, '');
      const rest = words.slice(i + 1);
      if (name === 'git') {
        if (words.slice(start, i).some((w) => path.posix.basename(w) === 'xargs')) {
          if (rest.includes('push')) deny('xargs supplies the push arguments at run time');
        }
        checkGit(rest, state, depth);
        break;
      }
      if (name === 'gh') {
        checkGh(rest);
        break;
      }
      if (name === 'curl') {
        checkCurl(rest, source);
        break;
      }
      if (name === 'wget') {
        checkWget(rest, source);
        break;
      }
      if (INTERPRETERS.test(name)) checkCode(rest, source);
      if (name === 'vercel' || name === 'vc') {
        const target = rest.findIndex((w) => w === '--target');
        if (
          rest.some((w) =>
            /^(--prod(=.*)?|--target=(production|prod)|promote|rollback|redeploy|alias|rolling-release|rr)$/.test(w)
          ) ||
          (target >= 0 && /^(production|prod|\$.*)$/.test(rest[target + 1] ?? ''))
        )
          deny('it changes what production serves');
        break;
      }
      if (name === 'supabase') {
        // A cloud session works against its own local database; `--local` is the only database it may write.
        const [group, action] = rest.filter((w) => !w.startsWith('-'));
        const hosted = !rest.includes('--local');
        if (
          (hosted && group === 'db' && /^(push|reset)$/.test(action ?? '') && (action === 'push' || rest.some((w) => /^--(linked|db-url)/.test(w)))) ||
          (group === 'migration' && /^(up|down|repair)$/.test(action ?? '') && rest.some((w) => /^--(linked|db-url)/.test(w))) ||
          (group === 'functions' && /^(deploy|delete)$/.test(action ?? '')) ||
          (group === 'config' && action === 'push') ||
          (group === 'secrets' && /^(set|unset)$/.test(action ?? '')) ||
          (/^(projects|branches|domains|storage|postgres-config|backups)$/.test(group ?? '') && /^(delete|reset|rm|restore|create|update)$/.test(action ?? ''))
        )
          deny('it changes a hosted Supabase project');
        break;
      }
      if (SHELLS.has(name)) {
        const flag = rest.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w));
        if (flag >= 0 && rest[flag + 1] !== undefined) {
          checkCommand(rest[flag + 1], { ...state }, depth + 1);
          break;
        }
      }
      if (name === 'eval') {
        checkCommand(rest.join(' '), state, depth + 1);
        break;
      }
    }
  }
}

// Connector tools a cloud session can call without asking, by the name after the last "__" (a
// connector's own prefix changes between accounts).
const CONNECTOR_DENY = [
  [/^(create_deployment|request_promote|request_rollback|assign_alias)$/, 'it changes what production serves'],
  [/^(approve_rolling_release_stage|complete_rolling_release)$/, 'it changes what production serves'],
  [/^(apply_migration|deploy_edge_function|merge_branch|reset_branch)$/, 'it writes to a live database'],
  [/^(send_message|send_draft|reply|forward)$/, 'it sends a message in the owner’s name'],
  [/^(delete|remove)_(project|deployment|domain|project_domain|branch|record)$/, 'it deletes something hosted'],
];
const READ_SQL = /^\s*(select|with|explain|show|table|values)\b/i;
const WRITE_SQL =
  /\b(insert|update|delete|merge|truncate|drop|alter|create|grant|revoke|call|do|copy|refresh|reindex|vacuum|into)\b|\bcron\s*\.\s*(un)?schedule|\bnet\s*\.\s*http_/i;

// In these connector families only a tool that reads, by its verb, passes, so a new or oddly named
// write (`stage_routes`, `issue_cert`) is denied without a list. A connector added in claude.ai can
// show up as a bare id, so an id is treated as one of them. Other servers only get the list above.
const FAMILIES = /vercel|supabase|github|gmail|calendar|drive|aftertech/i;
const OPAQUE_SERVER = /^[0-9a-f]{4,}-/i;
const READ_VERBS =
  /^(get|list|search|find|read|fetch|query|count|aggregate|describe|download|suggest|check|view|preview|analyze|explain|whoami|wait|validate|web_fetch|dry_run|git_namespaces|artifact_query|open_deployments|generate_typescript_types)([_-]|$)|_read$/;
// Reads whose answer is a secret value.
const SECRET_READS = /(^|_)(envs?|env_vars?|env_variables?|tokens?|sdk_keys?|api_keys?|secrets?)$/;
// What a cloud session needs: a draft (nothing is sent), a pull request and comments on it.
const ALLOWED_WRITES =
  /^(create_draft|update_draft|create_pull_request|add_\w*comment\w*|pull_request_review_write)$/;
// GitHub's own file and branch tools; the branch is checked separately.
const BRANCH_WRITES = /^(push_files|create_or_update_file|delete_file|update_ref)$/;
const SQL_TOOL = /^(execute|run|query)_\w*(sql|query|transaction|statement)\w*$/;

function sqlOf(input) {
  const keys = ['query', 'sql', 'statement', 'queries', 'statements'];
  return keys
    .flatMap((k) => input[k] ?? [])
    .map((part) => (typeof part === 'string' ? part : (part?.query ?? part?.sql ?? 'unreadable')))
    .join(';\n');
}

function checkMcp(tool, input, cwd) {
  const cut = tool.lastIndexOf('__');
  const server = tool.slice('mcp__'.length, cut);
  const action = tool.slice(cut + 2).toLowerCase();
  for (const [pattern, reason] of CONNECTOR_DENY) if (pattern.test(action)) deny(reason);
  if (SQL_TOOL.test(action)) {
    const sql = sqlOf(input)
      .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
      .replace(/'(?:[^']|'')*'/g, "''");
    if (!READ_SQL.test(sql) || WRITE_SQL.test(sql)) deny('it writes to a live database');
    return;
  }
  const github = /github/i.test(server);
  if (github) {
    if (/merge_pull_request|auto_merge/.test(action))
      deny('merging a pull request updates the default branch');
    if (/run_workflow|run_trigger|dispatch/.test(action)) deny('a workflow run can deploy');
    if (BRANCH_WRITES.test(action)) {
      const branch = String(input.branch ?? input.ref ?? '');
      if (!branch || isProtected(branch, protectedBranches(cwd)))
        deny('this writes to the default branch. Use a feature branch');
      return;
    }
    if (action === 'create_branch') return;
  }
  const opaque = OPAQUE_SERVER.test(server);
  if (!opaque && !FAMILIES.test(server)) return;
  if (ALLOWED_WRITES.test(action)) return;
  if (SECRET_READS.test(action)) deny(`the connector tool ${action} returns secret values`);
  // A one-word tool ("create", "update") on an unknown id is a docs tool, not one of the families.
  if (opaque && !/[_-]/.test(action)) return;
  if (!READ_VERBS.test(action) || /_write$/.test(action))
    deny(`the connector tool ${action} changes something outside this repository`);
}

if (process.env.CLAUDE_CODE_REMOTE === 'true') {
  try {
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    const tool = String(payload.tool_name ?? '');
    const input = payload.tool_input ?? {};
    const cwd = payload.cwd || process.cwd();
    if (tool.startsWith('mcp__')) checkMcp(tool, input, cwd);
    else checkCommand(String(input.command ?? ''), { dir: cwd, moved: false });
  } catch (error) {
    const reason = error instanceof Denied ? error.message : `guard error: ${error.message}`;
    process.stderr.write(
      `Blocked in cloud sessions: ${reason}. ` +
        'Push a claude/<topic> branch and open a pull request; the owner does the rest from his PC.\n'
    );
    process.exit(2);
  }
}
