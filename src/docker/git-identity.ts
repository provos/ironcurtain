/**
 * Host git identity forwarded into Docker agent containers (issue #554).
 *
 * Agent containers do not receive the host's `~/.gitconfig`, so the first
 * `git commit` fails with "Author identity unknown". Resolve only the host's
 * `user.name` / `user.email` (never credentials, signing keys, or other git
 * configuration), fall back to a stable agent identity, and stage the result
 * as a read-only `gitconfig` file in the orientation mount. The shared
 * container entrypoint copies it to `$HOME/.gitconfig` before the agent runs,
 * so repo-local git config still takes precedence and `git config --global`
 * remains writable inside the container.
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}

/** Identity used when the host has no usable `user.name` / `user.email`. */
export const DEFAULT_GIT_IDENTITY: GitIdentity = {
  name: 'IronCurtain Agent',
  email: 'agent@ironcurtain.local',
};

/** Filename staged in the orientation mount and installed as `~/.gitconfig`. */
export const CONTAINER_GITCONFIG_FILENAME = 'gitconfig';

const MAX_IDENTITY_VALUE_LENGTH = 256;
const GIT_CONFIG_TIMEOUT_MS = 5000;

/**
 * Resolve the host's effective git identity for `workspaceDir`.
 *
 * Running `git config --get` in the workspace honors repo-local config and
 * `includeIf` rules for that repo; a non-repo workspace falls back to the
 * host's global config. If the workspace lookup fails (for example, git is
 * unavailable or the repo has dubious ownership), retry with `--global`.
 * Values containing control characters are rejected so they cannot inject
 * additional gitconfig sections.
 */
export function resolveHostGitIdentity(workspaceDir?: string): GitIdentity {
  const cwd =
    workspaceDir !== undefined && statSync(workspaceDir, { throwIfNoEntry: false })?.isDirectory() === true
      ? workspaceDir
      : homedir();
  return {
    name: readHostGitConfigValue('user.name', cwd) ?? DEFAULT_GIT_IDENTITY.name,
    email: readHostGitConfigValue('user.email', cwd) ?? DEFAULT_GIT_IDENTITY.email,
  };
}

/** Render a gitconfig file containing only the `[user]` identity section. */
export function renderGitConfig(identity: GitIdentity): string {
  return [
    '[user]',
    `\tname = ${quoteGitConfigValue(identity.name, 'name')}`,
    `\temail = ${quoteGitConfigValue(identity.email, 'email')}`,
    '',
  ].join('\n');
}

/** Atomically stage the rendered gitconfig in the read-only orientation mount. */
export function stageGitIdentity(orientationDir: string, identity: GitIdentity): void {
  if (!lstatSync(orientationDir).isDirectory()) {
    throw new Error('git identity mount root must be a real directory');
  }
  chmodSync(orientationDir, 0o755);
  writePublicFileAtomic(orientationDir, CONTAINER_GITCONFIG_FILENAME, renderGitConfig(identity));
}

function readHostGitConfigValue(key: string, cwd: string): string | undefined {
  for (const args of [
    ['config', '--get', key],
    ['config', '--global', '--get', key],
  ]) {
    const value = sanitizeIdentityValue(runGitConfig(args, cwd));
    if (value !== undefined) return value;
  }
  return undefined;
}

function runGitConfig(args: readonly string[], cwd: string): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_CONFIG_TIMEOUT_MS,
    });
  } catch {
    return undefined;
  }
}

function sanitizeIdentityValue(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IDENTITY_VALUE_LENGTH) return undefined;
  if (hasControlCharacters(trimmed)) return undefined;
  return trimmed;
}

function quoteGitConfigValue(value: string, field: string): string {
  if (value.length === 0 || value.length > MAX_IDENTITY_VALUE_LENGTH || hasControlCharacters(value)) {
    throw new Error(`invalid git identity ${field}`);
  }
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f)) return true;
  }
  return false;
}

function writePublicFileAtomic(directory: string, filename: string, content: string): void {
  const target = resolve(directory, filename);
  if (resolve(directory, basename(target)) !== target) throw new Error(`invalid git identity filename: ${filename}`);
  try {
    if (lstatSync(target).isSymbolicLink()) throw new Error(`refusing git identity symlink: ${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temporary = resolve(directory, `.${filename}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    chmodSync(temporary, 0o444);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}
