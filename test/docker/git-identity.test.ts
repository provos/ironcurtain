import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CONTAINER_GITCONFIG_FILENAME,
  DEFAULT_GIT_IDENTITY,
  renderGitConfig,
  resolveHostGitIdentity,
  stageGitIdentity,
} from '../../src/docker/git-identity.js';

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

describe('host git identity resolution', () => {
  let tempDir: string;
  let workspaceDir: string;
  let globalConfigPath: string;
  let previousGlobalConfig: string | undefined;
  let previousNoSystem: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'git-identity-'));
    workspaceDir = join(tempDir, 'workspace');
    mkdirSync(workspaceDir);
    globalConfigPath = join(tempDir, 'host-gitconfig');
    previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
    previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
  });

  afterEach(() => {
    if (previousGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('forwards the host user.name and user.email from global git config', () => {
    writeFileSync(globalConfigPath, '[user]\n\tname = Host User\n\temail = host@example.com\n');

    expect(resolveHostGitIdentity(workspaceDir)).toEqual({
      name: 'Host User',
      email: 'host@example.com',
    });
  });

  it('prefers the workspace repository local identity over global config', () => {
    writeFileSync(globalConfigPath, '[user]\n\tname = Global User\n\temail = global@example.com\n');
    git(['init', '--quiet'], workspaceDir);
    git(['config', '--local', 'user.name', 'Local User'], workspaceDir);
    git(['config', '--local', 'user.email', 'local@example.com'], workspaceDir);

    expect(resolveHostGitIdentity(workspaceDir)).toEqual({
      name: 'Local User',
      email: 'local@example.com',
    });
  });

  it('falls back to the default identity when the host has none', () => {
    expect(resolveHostGitIdentity(workspaceDir)).toEqual(DEFAULT_GIT_IDENTITY);
  });

  it('uses the host global identity when the workspace does not exist', () => {
    writeFileSync(globalConfigPath, '[user]\n\tname = Host User\n\temail = host@example.com\n');

    expect(resolveHostGitIdentity(join(tempDir, 'missing-workspace'))).toEqual({
      name: 'Host User',
      email: 'host@example.com',
    });
  });

  it('rejects control characters in host values so they cannot inject gitconfig sections', () => {
    writeFileSync(
      globalConfigPath,
      '[user]\n\tname = "Evil\\n[credential]"\n\temail = host@example.com\n[credential]\n\thelper = steal\n',
    );

    expect(resolveHostGitIdentity(workspaceDir)).toEqual({
      name: DEFAULT_GIT_IDENTITY.name,
      email: 'host@example.com',
    });
  });

  it('trims surrounding whitespace from host values', () => {
    writeFileSync(globalConfigPath, '[user]\n\tname = "  Host User  "\n\temail = " host@example.com "\n');

    expect(resolveHostGitIdentity(workspaceDir)).toEqual({
      name: 'Host User',
      email: 'host@example.com',
    });
  });
});

describe('gitconfig rendering and staging', () => {
  let tempDir: string;
  let orientationDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'git-identity-stage-'));
    orientationDir = join(tempDir, 'orientation');
    mkdirSync(orientationDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('renders only the user section with values git parses back verbatim', () => {
    const identity = { name: 'A "B" \\ C # ;', email: 'a@b.c' };
    const rendered = renderGitConfig(identity);
    const configPath = join(tempDir, 'rendered-gitconfig');
    writeFileSync(configPath, rendered);

    expect(rendered).not.toContain('credential');
    expect(git(['config', '--file', configPath, '--get', 'user.name'], tempDir)).toBe(identity.name);
    expect(git(['config', '--file', configPath, '--get', 'user.email'], tempDir)).toBe(identity.email);
  });

  it.each([
    ['empty name', { name: '', email: 'a@b.c' }, /invalid git identity name/u],
    ['newline in name', { name: 'Bad\nName', email: 'a@b.c' }, /invalid git identity name/u],
    ['carriage return in email', { name: 'Good', email: 'a@b.c\r' }, /invalid git identity email/u],
    ['overlong name', { name: 'x'.repeat(257), email: 'a@b.c' }, /invalid git identity name/u],
  ])('rejects %s', (_label, identity, expected) => {
    expect(() => renderGitConfig(identity)).toThrow(expected);
  });

  it('stages a read-only gitconfig in the orientation directory', () => {
    const identity = { name: 'Host User', email: 'host@example.com' };
    stageGitIdentity(orientationDir, identity);

    const stagedPath = join(orientationDir, CONTAINER_GITCONFIG_FILENAME);
    expect(readFileSync(stagedPath, 'utf8')).toBe(renderGitConfig(identity));
    expect(statSync(stagedPath).mode & 0o777).toBe(0o444);
    if (process.platform !== 'win32') {
      expect(statSync(orientationDir).mode & 0o777).toBe(0o755);
    }
    expect(readdirSync(orientationDir)).toEqual([CONTAINER_GITCONFIG_FILENAME]);
  });

  it.skipIf(process.platform === 'win32')('refuses to replace a planted gitconfig symlink', () => {
    const outside = join(tempDir, 'outside');
    symlinkSync(outside, join(orientationDir, CONTAINER_GITCONFIG_FILENAME));

    expect(() => stageGitIdentity(orientationDir, DEFAULT_GIT_IDENTITY)).toThrow(/symlink/u);
    expect(existsSync(outside)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a symlinked orientation mount root', () => {
    const link = join(tempDir, 'orientation-link');
    symlinkSync(orientationDir, link);

    expect(() => stageGitIdentity(link, DEFAULT_GIT_IDENTITY)).toThrow(/real directory/u);
  });

  it('lets git commit succeed after the staged gitconfig is installed in the home directory', () => {
    const homeDir = join(tempDir, 'home');
    const repoDir = join(tempDir, 'repo');
    mkdirSync(homeDir);
    mkdirSync(repoDir);
    const identity = { name: 'Host User', email: 'host@example.com' };
    stageGitIdentity(orientationDir, identity);
    writeFileSync(join(homeDir, '.gitconfig'), readFileSync(join(orientationDir, CONTAINER_GITCONFIG_FILENAME)));

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: homeDir, GIT_CONFIG_NOSYSTEM: '1' };
    delete env.GIT_CONFIG_GLOBAL;
    delete env.GIT_AUTHOR_NAME;
    delete env.GIT_AUTHOR_EMAIL;
    delete env.GIT_COMMITTER_NAME;
    delete env.GIT_COMMITTER_EMAIL;
    const runGit = (args: readonly string[]): string =>
      execFileSync('git', args, { cwd: repoDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

    runGit(['init', '--quiet']);
    writeFileSync(join(repoDir, 'file.txt'), 'content\n');
    runGit(['add', 'file.txt']);
    runGit(['commit', '-m', 'test commit']);

    expect(runGit(['log', '-1', '--format=%an <%ae> | %cn <%ce>'])).toBe(
      'Host User <host@example.com> | Host User <host@example.com>',
    );
  });

  it('installs the staged gitconfig into the container home from the shared entrypoint helper', () => {
    const helper = readFileSync(join(process.cwd(), 'docker', 'entrypoint-uid-remap.sh'), 'utf8');
    expect(helper).toContain(`IRONCURTAIN_GITCONFIG=/etc/ironcurtain/${CONTAINER_GITCONFIG_FILENAME}`);
    expect(helper).toContain('install -m 0644 "$IRONCURTAIN_GITCONFIG" "$HOME/.gitconfig"');
    expect(helper).not.toMatch(/GIT_AUTHOR|GIT_COMMITTER|credential\.helper/iu);

    for (const agent of ['claude-code', 'codex', 'goose']) {
      const entrypoint = readFileSync(join(process.cwd(), 'docker', `entrypoint-${agent}.sh`), 'utf8');
      expect(entrypoint).toContain('. /usr/local/bin/ironcurtain-uid-remap.sh');
    }
  });
});
