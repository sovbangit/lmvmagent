import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export type OS = 'windows' | 'macos' | 'linux';

/** Detect the host operating system. */
export function detectOS(): OS {
  switch (process.platform) {
    case 'win32':
      return 'windows';
    case 'darwin':
      return 'macos';
    default:
      return 'linux';
  }
}

/** LLVM target triple for the host. clang infers the data layout from this. */
export function getTargetTriple(os: OS = detectOS()): string {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  switch (os) {
    case 'windows':
      return `${arch === 'aarch64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`;
    case 'macos':
      return `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-darwin`;
    case 'linux':
    default:
      return `${arch}-unknown-linux-gnu`;
  }
}

/** Sockets API the generated IR should use for this OS. */
export function getSocketDialect(os: OS = detectOS()): 'winsock' | 'posix' {
  return os === 'windows' ? 'winsock' : 'posix';
}

/** Human-readable description of the platform's socket conventions for the LLM. */
export function getPlatformGuidance(os: OS = detectOS()): string {
  if (os === 'windows') {
    return [
      'PLATFORM: Windows (MSVC ABI).',
      `- Use the triple "${getTargetTriple(os)}".`,
      '- Use the Winsock2 API, not POSIX: call WSAStartup before any socket call, use SOCKET (i64) handles, closesocket (not close), and check against INVALID_SOCKET.',
      '- Declared functions live in ws2_32 (socket, bind, listen, accept, recv, send, closesocket, htons, htonl, WSAStartup).',
      '- NEVER call InetPtonA/InetPtonW/InetNtopA/InetNtopW: those are inline wrappers in ws2tcpip.h with NO exported symbol, so IR fails to link ("undefined symbol: InetPtonA"). For an IPv4 address string use the exported lowercase inet_pton (i32 @inet_pton(i32, i8*, i8*)) or inet_addr. For binding to all interfaces (0.0.0.0 / INADDR_ANY), do NOT convert any string — just store the 32-bit integer 0 into sin_addr.',
      '- Declare external WinAPI functions as plain `declare` (no dllimport) — the ws2_32 import library resolves them directly.',
      '- Width-correct byte-order calls: htons/ntohs are 16-bit (declare i16 @htons(i16); store its result directly into the 2-byte sin_port), htonl/ntohl are 32-bit (declare i32 @htonl(i32) for the 4-byte sin_addr). Never declare htons as i32 then store it into an i16 field.',
      '- Do NOT emit any explicit "target datalayout" line; clang infers it from the triple.',
    ].join('\n');
  }
  if (os === 'macos') {
    return [
      'PLATFORM: macOS (Darwin).',
      `- Use the triple "${getTargetTriple(os)}".`,
      '- Use the POSIX sockets API (socket, bind, listen, accept, recv, send, close) from libc.',
      '- Do NOT emit any explicit "target datalayout" line; clang infers it from the triple.',
    ].join('\n');
  }
  return [
    'PLATFORM: Linux (glibc).',
    `- Use the triple "${getTargetTriple(os)}".`,
    '- Use the POSIX sockets API (socket, bind, listen, accept, recv, send, close) from libc.',
    '- Do NOT emit any explicit "target datalayout" line; clang infers it from the triple.',
  ].join('\n');
}

/**
 * Well-known directories where clang lands per platform but which the installer
 * does NOT always add to PATH (notably the LLVM winget package on Windows and
 * keg-only Homebrew on macOS). Used to self-heal a stale process PATH.
 */
function knownClangBinDirs(): string[] {
  const dirs: string[] = [];
  if (detectOS() === 'windows') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const pfx86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] ?? '';
    dirs.push(
      path.join(pf, 'LLVM', 'bin'),
      path.join(pfx86, 'LLVM', 'bin'),
      local && path.join(local, 'Programs', 'LLVM', 'bin'),
    );
  } else if (detectOS() === 'macos') {
    // Homebrew llvm is keg-only; cover both Apple-silicon and Intel prefixes.
    dirs.push('/opt/homebrew/opt/llvm/bin', '/usr/local/opt/llvm/bin', '/usr/bin');
  } else {
    dirs.push('/usr/bin', '/usr/local/bin');
  }
  return dirs.filter(Boolean) as string[];
}

/**
 * If clang isn't resolvable on the current process PATH but exists in a known
 * install location, prepend that dir to process.env.PATH. This recovers a
 * process that was started before clang's installer updated the persisted PATH,
 * so the user doesn't have to open a fresh terminal. Returns true if it healed.
 */
export function healClangPath(): boolean {
  const exe = detectOS() === 'windows' ? 'clang.exe' : 'clang';
  const sep = detectOS() === 'windows' ? ';' : ':';
  const currentPath = process.env.PATH ?? '';
  const onPath = new Set(currentPath.split(sep).filter(Boolean));

  for (const dir of knownClangBinDirs()) {
    if (onPath.has(dir)) continue;
    try {
      if (fs.existsSync(path.join(dir, exe))) {
        process.env.PATH = dir + sep + currentPath;
        return true;
      }
    } catch {
      // ignore unreadable dirs
    }
  }
  return false;
}

/** Check whether an executable is resolvable on PATH. */
export async function checkTool(name: string): Promise<boolean> {
  const probe = detectOS() === 'windows' ? 'where' : 'which';
  try {
    await execFileAsync(probe, [name], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine the package manager available on this host.
 * On Linux we probe for the common managers in preference order.
 */
export async function detectPackageManager(os: OS = detectOS()): Promise<string | null> {
  if (os === 'windows') {
    if (await checkTool('winget')) return 'winget';
    if (await checkTool('choco')) return 'choco';
    if (await checkTool('scoop')) return 'scoop';
    return null;
  }
  if (os === 'macos') {
    return (await checkTool('brew')) ? 'brew' : null;
  }
  // linux
  for (const pm of ['apt-get', 'apt', 'dnf', 'pacman', 'apk', 'zypper']) {
    if (await checkTool(pm)) return pm;
  }
  return null;
}

/**
 * Tools the compile pipeline needs. We drive compilation and linking through
 * `clang` on every platform (it can lower .ll directly and invoke the right
 * linker), which keeps the host requirements minimal and portable.
 */
export function requiredToolchain(): string[] {
  return ['clang'];
}

/**
 * Functionally verify the *whole* compile+link chain by building a trivial
 * program. On Windows this is what catches a clang install that has no MSVC
 * linker / Windows SDK behind it (clang finds those via the registry at
 * compile time). Returns the linker stderr when it fails so callers can show it.
 */
export async function verifyCanLink(): Promise<{ ok: boolean; error?: string }> {
  let dir: string;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmvm-toolchain-'));
  } catch (err: any) {
    return { ok: false, error: err?.message ?? String(err) };
  }

  const src = path.join(dir, 'tc_probe.c');
  const out = path.join(dir, detectOS() === 'windows' ? 'tc_probe.exe' : 'tc_probe');

  try {
    fs.writeFileSync(src, 'int main(void){return 0;}\n', 'utf-8');
    await execFileAsync('clang', [src, '-o', out], { timeout: 60_000 });
    const ok = fs.existsSync(out);
    return ok ? { ok: true } : { ok: false, error: 'clang produced no output binary' };
  } catch (err: any) {
    return { ok: false, error: err?.stderr ?? err?.message ?? String(err) };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
}
