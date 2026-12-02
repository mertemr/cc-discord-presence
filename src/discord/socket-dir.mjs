// @ts-check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Unix socket paths must fit sun_path (104-108 bytes); the engine asks for ~100 at most. */
export const MAX_SOCKET_PATH_BYTES = 100;
/** Length of the longest socket file name the bridge creates (`bridge-<pid>.sock`). */
const SOCKET_NAME_BYTES = Buffer.byteLength('bridge-4294967295.sock');

/**
 * Candidate directories for the control socket, most private first. The shared /tmp
 * fallback is per-user so it can be checked for ownership.
 * @param {NodeJS.ProcessEnv} env
 */
export function socketDirCandidates(env = process.env) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  /** @type {string[]} */
  const dirs = [];
  if (env.XDG_RUNTIME_DIR) dirs.push(path.join(env.XDG_RUNTIME_DIR, 'cc-discord-presence'));
  dirs.push(path.join(os.tmpdir(), `cc-discord-presence-${uid}`));
  dirs.push(path.join('/tmp', `cc-discord-presence-${uid}`));
  return [...new Set(dirs)];
}

/** @param {string} dir */
export function fitsSocketPath(dir) {
  return Buffer.byteLength(dir) + 1 + SOCKET_NAME_BYTES <= MAX_SOCKET_PATH_BYTES;
}

/**
 * Creates (or verifies) a private 0700 directory owned by the current user. Refuses
 * symlinks and foreign-owned directories so a shared /tmp cannot be used against us.
 * @param {string} dir
 */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} is not a directory`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${dir} is owned by another user`);
  }
  fs.chmodSync(dir, 0o700);
  return dir;
}

/**
 * Picks the first candidate whose socket path fits and that can be made private.
 * @param {string | undefined} override
 * @param {NodeJS.ProcessEnv} [env]
 */
export function resolveSocketDir(override, env = process.env) {
  const candidates = override ? [override] : socketDirCandidates(env);
  /** @type {string[]} */
  const problems = [];
  for (const dir of candidates) {
    if (!fitsSocketPath(dir)) {
      problems.push(`${dir}: path too long for a Unix socket`);
      continue;
    }
    try {
      return ensurePrivateDir(dir);
    } catch (error) {
      problems.push(`${dir}: ${/** @type {Error} */ (error).message}`);
    }
  }
  throw new Error(`No usable socket directory (${problems.join('; ')})`);
}
