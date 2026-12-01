'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertSafeRepoSlug, buildAuthedHttpsUrl } = require('../lib/git');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function gitHarness({ url = 'https://github.com/example/vault.git', effective = url, fail = false, token = 'test-token-not-a-credential' } = {}) {
  const calls = [];
  const source = fs.readFileSync(path.join(__dirname, '../lib/git.js'), 'utf8');
  const env = { GITHUB_TOKEN: token, GIT_TRACE: '/unused/trace', GIT_CURL_VERBOSE: '1' };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, exports: module.exports, Buffer, URL, process: { env },
    require(name) {
      if (name === 'fs') return { existsSync: () => false, mkdirSync: () => {} };
      if (name !== 'child_process') return require(name);
      return { execFileSync(command, args, options = {}) {
        calls.push({ command, args: Array.from(args), options });
        if (args.includes('--get-url') || args.includes('get-url')) return effective;
        if (args.includes('--get')) return url;
        if (args.includes('status')) return ' M file';
        if (args.some(arg => arg.startsWith('--config-env='))) {
          const encoded = Buffer.from(`oauth2:${token}`).toString('base64');
          if (fail) throw new Error(`transport error ${token} ${encoded}`);
          return `ok ${token} ${encoded}`;
        }
        return '';
      }, spawnSync: () => { throw new Error('Unexpected spawn'); } };
    },
  });
  return { git: module.exports, calls, env, token };
}

test('repository URL validation never embeds a token', () => {
  assert.equal(buildAuthedHttpsUrl('https://github.com/example/vault.git'), 'https://github.com/example/vault.git');
  assert.equal(buildAuthedHttpsUrl('git@github.com:example/vault.git'), 'git@github.com:example/vault.git');
});

test('repository URL validation rejects credentials and option injection without echoing input', () => {
  for (const url of ['https://user:private-value@github.com/a/b', '--upload-pack=bad', '', null, 'https://github.com/a/b\nextra']) {
    assert.throws(() => buildAuthedHttpsUrl(url), error => !error.message.includes('private-value'));
  }
});

test('repository URL validation rejects query strings, fragments, and equals signs', () => {
  for (const suffix of ['?x=y', '?x', '#fragment', '=value']) {
    const url = `https://github.com/example/vault.git${suffix}`;
    const h = gitHarness({ url });
    assert.throws(() => h.git.clone(url, '/temporary/dest'), /not supported/);
    assert.equal(h.calls.length, 0, 'Unsupported URLs must be rejected before invoking Git');
  }
});

test('real Git honors repository-scoped redirect blocking and header configuration', () => {
  const { execFileSync, spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'envpact-git-config-'));
  try {
    const url = 'https://github.com/example/vault.git';
    const h = gitHarness();
    h.git.clone(url, '/temporary/dest');
    const call = h.calls.find(c => c.args.some(a => a.startsWith('--config-env=')));
    const config = call.args.slice(0, call.args.indexOf('clone'));
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^GIT_/i.test(key)) delete env[key];
    }
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dir, 'absent-config'),
      ENVPACT_GIT_AUTH_HEADER: call.options.env.ENVPACT_GIT_AUTH_HEADER,
    });
    const options = { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
    const redirect = execFileSync('git', [
      '-c', `http.${url}.followRedirects=true`, ...config,
      'config', '--get-urlmatch', 'http.followRedirects', url,
    ], options).trim();
    assert.equal(redirect, 'false', 'Existing URL-specific config must not re-enable redirects');
    const header = execFileSync('git', [
      ...config, 'config', '--get-urlmatch', 'http.extraHeader', url,
    ], options).trim();
    assert.equal(header, env.ENVPACT_GIT_AUTH_HEADER, 'Git must parse the environment-backed header');
    const unrelated = spawnSync('git', [
      ...config, 'config', '--get-urlmatch', 'http.extraHeader', 'https://github.com/other/vault.git',
    ], options);
    assert.equal(unrelated.status, 1, 'Authorization must not match another repository');
    assert.equal(unrelated.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

for (const operation of ['clone', 'pull', 'push']) {
  test(`${operation} passes authentication only through temporary environment configuration`, () => {
    const h = gitHarness();
    let result;
    if (operation === 'clone') result = h.git.clone('https://github.com/example/vault.git', '/temporary/dest');
    if (operation === 'pull') result = h.git.pull('/temporary/repo');
    if (operation === 'push') result = h.git.commitAndPush('/temporary/repo', 'test commit');
    const remote = h.calls.find(c => c.args.some(a => a.startsWith('--config-env=')));
    assert.ok(remote, 'Remote operation must use environment-backed authentication');
    assert.equal(remote.args.includes('credential.helper='), true);
    assert.equal(remote.args.includes('http.https://github.com/example/vault.git.followRedirects=false'), true);
    assert.equal(remote.args.includes('submodule.recurse=false'), true);
    assert.ok(remote.args.includes('--config-env=http.https://github.com/example/vault.git.extraHeader=ENVPACT_GIT_AUTH_HEADER'));
    assert.equal(remote.options.env.ENVPACT_GIT_AUTH_HEADER, `Authorization: Basic ${Buffer.from(`oauth2:${h.token}`).toString('base64')}`);
    assert.equal(remote.options.env.GIT_TRACE, undefined);
    assert.equal(remote.options.env.GIT_CURL_VERBOSE, undefined);
    assert.equal(h.env.GIT_TRACE, '/unused/trace', 'Parent environment must remain unchanged');
    assert.equal(h.calls.some(c => JSON.stringify(c.args).includes(h.token)), false);
    assert.equal(JSON.stringify(result).includes(h.token), false);
    if (operation === 'push') assert.equal(result.pushed, true);
    if (operation === 'pull') assert.equal(result.ok, true);
  });

  test(`${operation} refuses rewritten destinations before authenticating`, () => {
    const h = gitHarness({ effective: 'https://other.example/vault.git' });
    if (operation === 'clone') assert.throws(() => h.git.clone('https://github.com/example/vault.git', '/temporary/dest'), /Authenticated Git operation failed/);
    if (operation === 'pull') assert.equal(h.git.pull('/temporary/repo').ok, false);
    if (operation === 'push') assert.equal(h.git.commitAndPush('/temporary/repo', 'test').pushed, false);
    assert.equal(h.calls.some(c => c.args.some(a => a.startsWith('--config-env='))), false);
  });
}

test('authenticated transport failures do not expose raw or encoded credentials', () => {
  const h = gitHarness({ fail: true });
  const result = h.git.pull('/temporary/repo');
  assert.equal(result.ok, false);
  assert.equal(result.stderr, 'Authenticated Git operation failed; check repository access and GITHUB_TOKEN.');
  assert.throws(() => h.git.clone('https://github.com/example/vault.git', '/temporary/dest'), { message: result.stderr });
});

test('lookalike hosts and SSH never receive the GitHub authentication header', () => {
  for (const url of ['https://github.com.example/a/b', 'https://example.com/a/b', 'git@github.com:a/b']) {
    const h = gitHarness({ url });
    h.git.clone(url, '/temporary/dest');
    assert.equal(h.calls.some(c => c.options.env?.ENVPACT_GIT_AUTH_HEADER), false);
  }
});

test('assertSafeRepoSlug accepts plain owner/repo', () => {
  assertSafeRepoSlug('chirag127/envpact-secrets');
  assertSafeRepoSlug('a/b');
  assertSafeRepoSlug('user.name/repo.name');
  assertSafeRepoSlug('with-dash/under_score');
});

test('assertSafeRepoSlug rejects shell metacharacters', () => {
  assert.throws(() => assertSafeRepoSlug('foo;rm -rf /'));
  assert.throws(() => assertSafeRepoSlug('foo/bar; cat /etc/passwd'));
  assert.throws(() => assertSafeRepoSlug('foo/bar`whoami`'));
  assert.throws(() => assertSafeRepoSlug('foo/$(echo bad)'));
  assert.throws(() => assertSafeRepoSlug('foo/bar\nbaz'));
});

test('assertSafeRepoSlug rejects path traversal', () => {
  assert.throws(() => assertSafeRepoSlug('../etc/passwd'));
  assert.throws(() => assertSafeRepoSlug('foo/../bar'));
  assert.throws(() => assertSafeRepoSlug('/foo/bar'));
});

test('assertSafeRepoSlug rejects malformed', () => {
  assert.throws(() => assertSafeRepoSlug(''));
  assert.throws(() => assertSafeRepoSlug('justone'));
  assert.throws(() => assertSafeRepoSlug('foo/bar/baz'));
  assert.throws(() => assertSafeRepoSlug('foo/'));
  assert.throws(() => assertSafeRepoSlug('/bar'));
  assert.throws(() => assertSafeRepoSlug(null));
  assert.throws(() => assertSafeRepoSlug(undefined));
});

test('assertSafeRepoSlug rejects spaces and unicode tricks', () => {
  assert.throws(() => assertSafeRepoSlug('foo bar/baz'));
  assert.throws(() => assertSafeRepoSlug('foo/bar baz'));
  assert.throws(() => assertSafeRepoSlug(' foo/bar'));
  assert.throws(() => assertSafeRepoSlug('foo/bar '));
});
