'use strict';

/**
 * envpact git — clone/pull/commit/push the vault repo.
 * Supports gh CLI, SSH, and HTTPS PAT auth (auto-detected).
 */

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function runGit(args, opts = {}) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    ...opts,
  }).trim();
}

function tryRunGit(args, opts = {}) {
  try {
    return { ok: true, stdout: runGit(args, opts) };
  } catch (e) {
    return {
      ok: false,
      stderr: e.stderr ? e.stderr.toString() : String(e),
      stdout: e.stdout ? e.stdout.toString() : '',
    };
  }
}

function ghAvailable() {
  try {
    execFileSync('gh', ['--version'], { stdio: 'ignore' });
    execFileSync('gh', ['auth', 'status'], { stdio: 'ignore' });
    return true;
  } catch (_e) {
    return false;
  }
}

function sshKeyAvailable() {
  const home =
    process.env.USERPROFILE || process.env.HOME || require('os').homedir();
  const ssh = path.join(home, '.ssh');
  try {
    const files = fs.readdirSync(ssh);
    return files.some((f) =>
      /^id_(rsa|ed25519|ecdsa|dsa)$/.test(f)
    );
  } catch (_e) {
    return false;
  }
}

function detectAuthMethod(vaultUrl) {
  if (vaultUrl && vaultUrl.startsWith('git@')) return 'ssh';
  if (process.env.GITHUB_TOKEN) return 'token';
  if (ghAvailable()) return 'gh';
  if (sshKeyAvailable()) return 'ssh';
  return 'https';
}

function buildAuthedHttpsUrl(repoUrl) {
  if (typeof repoUrl !== 'string' || !repoUrl || repoUrl.startsWith('-') || /[\s\\\x00-\x1f\x7f]/.test(repoUrl)) {
    throw new Error('A nonempty repository URL is required.');
  }
  if (/^https?:/i.test(repoUrl)) {
    let url;
    try {
      url = new URL(repoUrl);
    } catch (_e) {
      throw new Error('Invalid repository URL.');
    }
    if (url.username || url.password) {
      throw new Error('Credentials in repository URLs are not supported; use GITHUB_TOKEN or a credential helper.');
    }
    if (/[=?#]/.test(repoUrl)) {
      throw new Error('Repository URLs with query strings, fragments, or equals signs are not supported.');
    }
  }
  return repoUrl;
}

function runRemoteGit(args, repoUrl, repoPath) {
  const cleanUrl = buildAuthedHttpsUrl(repoUrl);
  const token = process.env.GITHUB_TOKEN;
  if (!token || !/^https:\/\/github\.com\//i.test(cleanUrl)) {
    return runGit(args);
  }
  const header = `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`;
  const env = { ...process.env, ENVPACT_GIT_AUTH_HEADER: header, GIT_TERMINAL_PROMPT: '0' };
  // Trace files can otherwise persist authentication data outside captured stderr.
  for (const key of Object.keys(env)) {
    if (/^GIT_TRACE/i.test(key) || key === 'GIT_CURL_VERBOSE') delete env[key];
  }
  const options = { env, stdio: ['ignore', 'pipe', 'pipe'] };
  try {
    // Resolve both fetch and push rewrites in the repository's own config.
    const effectiveUrl = repoPath
      ? runGit(['-C', repoPath, 'remote', 'get-url', '--all',
        ...(args.includes('push') ? ['--push'] : []), 'origin'], options)
      : runGit(['ls-remote', '--get-url', cleanUrl], options);
    if (effectiveUrl !== cleanUrl) {
      throw new Error('Token authentication refuses rewritten repository URLs.');
    }
    const output = runGit([
      '-c', 'credential.helper=',
      '-c', `http.${cleanUrl}.followRedirects=false`,
      '-c', 'submodule.recurse=false',
      '-c', `http.${cleanUrl}.extraHeader=`,
      `--config-env=http.${cleanUrl}.extraHeader=ENVPACT_GIT_AUTH_HEADER`,
      ...args,
    ], options);
    return output.split(token).join('[REDACTED]')
      .split(header.slice('Authorization: Basic '.length)).join('[REDACTED]');
  } catch (_e) {
    // Child-process errors can contain headers, command output, or environment data.
    throw new Error('Authenticated Git operation failed; check repository access and GITHUB_TOKEN.');
  }
}

function tryRemoteGit(args, repoUrl, repoPath) {
  try {
    return { ok: true, stdout: runRemoteGit(args, repoUrl, repoPath) };
  } catch (error) {
    return { ok: false, stderr: error.message, stdout: '' };
  }
}

function clone(vaultUrl, destPath, repoSlug) {
  if (fs.existsSync(destPath)) {
    throw new Error(
      `Vault already cloned at ${destPath}. Use pull() to refresh.`
    );
  }
  let cleanUrl = buildAuthedHttpsUrl(vaultUrl);
  const method = detectAuthMethod(cleanUrl);
  if (method === 'gh' && repoSlug) {
    assertSafeRepoSlug(repoSlug);
    cleanUrl = `https://github.com/${repoSlug}.git`;
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  return runRemoteGit(['clone', '--', cleanUrl, destPath], cleanUrl);
}

function pull(repoPath) {
  return tryRemoteGit(
    ['-C', repoPath, 'pull', '--ff-only', '--quiet', 'origin'],
    getRemoteUrl(repoPath), repoPath
  );
}

function status(repoPath) {
  return runGit(['-C', repoPath, 'status', '--porcelain']);
}

function commitAndPush(repoPath, message) {
  const dirty = status(repoPath);
  if (!dirty) return { committed: false, pushed: false };
  runGit(['-C', repoPath, 'add', '-A']);
  runGit([
    '-C',
    repoPath,
    '-c',
    'user.name=envpact-cli',
    '-c',
    'user.email=envpact@local',
    'commit',
    '-m',
    message,
    '-s',
  ]);
  const push = tryRemoteGit(
    ['-C', repoPath, 'push', '--quiet', 'origin'],
    getRemoteUrl(repoPath), repoPath
  );
  return { committed: true, pushed: push.ok, pushError: push.stderr };
}

function getRemoteUrl(cwd) {
  return tryRunGit(['-C', cwd, 'config', '--get', 'remote.origin.url'])
    .stdout || '';
}

function detectProjectFromGit(cwd) {
  const url = getRemoteUrl(cwd);
  if (url) {
    const m = url.match(/[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
    if (m) return m[2].toLowerCase();
  }
  return path.basename(cwd).toLowerCase();
}

/**
 * Validate a `owner/repo` slug. We refuse anything not matching
 * GitHub's own convention so we can safely pass the slug to
 * `gh` and `git` without shell-string interpolation tricks.
 */
const REPO_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
function assertSafeRepoSlug(slug) {
  if (typeof slug !== 'string' || !REPO_SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid repo slug: ${JSON.stringify(slug)} ` +
        '(expected "owner/repo" with safe characters only).'
    );
  }
}

function ensureRepoExistsViaGh(repoSlug, isPrivate = true) {
  if (!ghAvailable()) {
    throw new Error(
      'gh CLI not authenticated. Run `gh auth login` or pass --vault-url.'
    );
  }
  assertSafeRepoSlug(repoSlug);

  // Check if repo exists. Use spawnSync (array form, no shell)
  // and parse JSON — never substring-match.
  const view = spawnSync(
    'gh',
    ['repo', 'view', repoSlug, '--json', 'visibility,isPrivate,name'],
    { encoding: 'utf8' }
  );

  if (view.status === 0) {
    // Repo exists — verify it is private. If not, refuse to use it.
    let info;
    try {
      info = JSON.parse(view.stdout);
    } catch (_e) {
      throw new Error(
        `gh repo view ${repoSlug} returned malformed JSON: ${view.stdout.slice(0, 200)}`
      );
    }
    if (isPrivate && info.isPrivate !== true) {
      throw new Error(
        `SECURITY: ${repoSlug} exists but is ${info.visibility || 'PUBLIC'}. ` +
          `Refusing to use a non-private vault repo. ` +
          `Make it private at https://github.com/${repoSlug}/settings ` +
          `or pass --vault-url to use a different repo.`
      );
    }
    return false; // already exists, private, OK
  }

  // Repo doesn't exist — create it via array-form arguments
  // (no shell, no interpolation).
  const visibility = isPrivate ? '--private' : '--public';
  execFileSync(
    'gh',
    [
      'repo',
      'create',
      repoSlug,
      visibility,
      '--description',
      'envpact private secrets vault — DO NOT MAKE PUBLIC',
    ],
    { stdio: 'inherit' }
  );
  return true;
}

module.exports = {
  runGit,
  tryRunGit,
  ghAvailable,
  sshKeyAvailable,
  detectAuthMethod,
  buildAuthedHttpsUrl,
  clone,
  pull,
  commitAndPush,
  getRemoteUrl,
  detectProjectFromGit,
  ensureRepoExistsViaGh,
  assertSafeRepoSlug,
};
