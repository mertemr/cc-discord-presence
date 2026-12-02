// @ts-check
import path from 'node:path';

/** sun_path is 108 bytes on Linux (104 on macOS) including the terminating NUL. */
const MAX_UNIX_SOCKET_PATH = process.platform === 'darwin' ? 103 : 107;

/**
 * Candidate Discord IPC socket paths, in the order the official clients probe them.
 * Covers native, Flatpak and Snap installs on Linux/macOS and named pipes on Windows.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {NodeJS.Platform} [platform]
 * @returns {string[]}
 */
export function discoverEndpoints(env = process.env, platform = process.platform) {
  /** @type {string[]} */
  const endpoints = [];
  if (platform === 'win32') {
    for (let i = 0; i < 10; i += 1) endpoints.push(`\\\\?\\pipe\\discord-ipc-${i}`);
    return endpoints;
  }

  /** @type {string[]} */
  const bases = [];
  for (const key of ['XDG_RUNTIME_DIR', 'TMPDIR', 'TMP', 'TEMP']) {
    const value = env[key];
    if (value) bases.push(value);
  }
  bases.push('/tmp');

  /** @type {string[]} */
  const dirs = [];
  for (const base of bases) {
    dirs.push(base);
    if (platform === 'linux') {
      dirs.push(path.join(base, 'app', 'com.discordapp.Discord'));
      dirs.push(path.join(base, 'app', 'com.discordapp.DiscordCanary'));
      dirs.push(path.join(base, 'snap.discord'));
    }
  }

  const unique = [...new Set(dirs)];
  for (let i = 0; i < 10; i += 1) {
    for (const dir of unique) {
      const candidate = path.join(dir, `discord-ipc-${i}`);
      // A path longer than sun_path cannot be a reachable socket; connecting would truncate it.
      if (Buffer.byteLength(candidate) <= MAX_UNIX_SOCKET_PATH) endpoints.push(candidate);
    }
  }
  return endpoints;
}
