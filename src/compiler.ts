import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import type { CompileResult, ErrorType } from './types.js';
import { detectOS, healClangPath, type OS } from './platform.js';
import { sanitizeIR } from './ir-sanitize.js';

const execFileAsync = promisify(execFile);

// POSIX (Linux/macOS) linker flags — passed to clang / the system linker.
const POSIX_LIB_FLAGS: Record<string, string> = {
  libpq: '-lpq',
  libcurl: '-lcurl',
  libpng: '-lpng',
  libjpeg: '-ljpeg',
  libsqlite3: '-lsqlite3',
  libpthread: '-lpthread',
  libssl: '-lssl',
  libcrypto: '-lcrypto',
  zlib: '-lz',
  cJSON: '-lcJSON',
  hiredis: '-lhiredis',
  librdkafka: '-lrdkafka',
  libmysqlclient: '-lmysqlclient',
  libmicrohttpd: '-lmicrohttpd',
};

// Windows linker flags. The C runtime is linked automatically by clang; sockets
// live in ws2_32, which we add for server targets below.
// clang on MSVC resolves `-lfoo` to `foo.lib`; vcpkg / official installers
// generally ship import libs under that short name (no `lib` prefix).
const WINDOWS_LIB_FLAGS: Record<string, string> = {
  libpq: '-lpq',
  libcurl: '-lcurl',
  libpng: '-lpng',
  libjpeg: '-ljpeg',
  libsqlite3: '-lsqlite3',
  libpthread: '',            // no pthread on Windows MSVC; CRT provides threading primitives
  libssl: '-lssl',
  libcrypto: '-lcrypto',
  zlib: '-lz',
  cJSON: '-lcJSON',
  hiredis: '-lhiredis',
  librdkafka: '-lrdkafka',
  libmysqlclient: '-llibmysql',
  libmicrohttpd: '-lmicrohttpd',
};

function isServerTarget(target: string): boolean {
  return target === 'rest-api' || target === 'web-app' || target === 'lambda';
}

// Symbols that are only exported by ws2_32 on Windows. Their presence means the
// module needs `-lws2_32` even if the target was classified as `native` (the
// target heuristic misses plain socket programs, but the IR never lies).
const WINSOCK_MARKERS = [
  'WSAStartup', 'WSACleanup', 'WSAGetLastError', 'closesocket',
  'inet_pton', 'inet_ntop', 'htons', 'htonl', 'ntohs', 'ntohl',
];

function usesWinsock(ir: string): boolean {
  return WINSOCK_MARKERS.some((sym) => new RegExp(`@${sym}\\b`).test(ir));
}

function libFlags(libraries: string[], os: OS, target: string, needsWinsock = false): string[] {
  const map = os === 'windows' ? WINDOWS_LIB_FLAGS : POSIX_LIB_FLAGS;
  const flags: string[] = [];
  for (const lib of libraries) {
    const flag = map[lib];
    if (flag) flags.push(flag);
  }
  // Sockets: Winsock on Windows, libc on POSIX (already covered by clang). Link
  // ws2_32 for server targets OR any module that actually references Winsock.
  if (os === 'windows' && (isServerTarget(target) || needsWinsock)) {
    flags.push('-lws2_32');
  }
  return flags;
}

export async function compileIR(
  irSource: string,
  workDir: string,
  libraries: string[],
  target: string,
): Promise<CompileResult> {
  // Self-heal a stale process PATH so `clang` resolves even when this entrypoint
  // (e.g. `LMVMcli build`/`compile`) bypasses the toolchain pre-flight check.
  healClangPath();

  const os = detectOS();
  const irFile = path.join(workDir, 'output.ll');
  const binName =
    target === 'lambda' ? 'bootstrap' : os === 'windows' ? 'program.exe' : 'program';
  const binFile = path.join(workDir, binName);

  // Deterministically repair mechanical IR mistakes (wrong [N x i8] lengths,
  // `label @x`) before clang sees them, so retries are spent on real logic bugs.
  const { ir: sanitized } = sanitizeIR(irSource);

  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(irFile, sanitized, 'utf-8');

  return os === 'windows'
    ? compileWindows(irFile, binFile, libraries, target, usesWinsock(sanitized))
    : compilePosix(irFile, binFile, workDir, libraries, target);
}

/**
 * Windows path: drive everything through clang, which lowers the .ll and invokes
 * the MSVC/lld linker. Sockets are linked against ws2_32.
 */
async function compileWindows(
  irFile: string,
  binFile: string,
  libraries: string[],
  target: string,
  needsWinsock: boolean,
): Promise<CompileResult> {
  const args = [irFile, ...libFlags(libraries, 'windows', target, needsWinsock), '-o', binFile];
  const result = await runCommand('clang', args);

  if (!result.success) {
    return {
      success: false,
      error: result.stderr,
      errorType: classifyError(result.stderr),
      errorLine: extractErrorLine(result.stderr),
    };
  }

  return { success: true, binaryFile: binFile };
}

/**
 * POSIX path: prefer a single clang invocation (compile + link). Fall back to
 * the classic llc → ld.lld → cc cascade for hosts that only ship those.
 */
async function compilePosix(
  irFile: string,
  binFile: string,
  workDir: string,
  libraries: string[],
  target: string,
): Promise<CompileResult> {
  const flags = libFlags(libraries, detectOS(), target);
  const clangArgs = [irFile, ...flags, '-o', binFile];
  if (target === 'lambda') clangArgs.push('-static');

  const clangFirst = await runCommand('clang', clangArgs);
  if (clangFirst.success) {
    return { success: true, binaryFile: binFile };
  }

  // Fallback cascade: llc to object, then a linker.
  const objFile = path.join(workDir, 'output.o');
  const llcResult = await runCommand('llc', [
    '-filetype=obj',
    '-relocation-model=pic',
    irFile,
    '-o',
    objFile,
  ]);

  if (!llcResult.success) {
    // Report the clang error — it's the more actionable one.
    return {
      success: false,
      error: clangFirst.stderr || llcResult.stderr,
      errorType: classifyError(clangFirst.stderr || llcResult.stderr),
      errorLine: extractErrorLine(clangFirst.stderr || llcResult.stderr),
    };
  }

  const linkArgs = ['-flavor', 'gnu', objFile, '-lc', ...flags, '-o', binFile];
  if (target === 'lambda') linkArgs.push('-static');

  const lldResult = await runCommand('ld.lld', linkArgs);
  if (lldResult.success) return { success: true, objectFile: objFile, binaryFile: binFile };

  const ccArgs = [objFile, ...flags, '-o', binFile];
  if (target === 'lambda') ccArgs.push('-static');

  const ccResult = await runCommand('cc', ccArgs);
  if (ccResult.success) return { success: true, objectFile: objFile, binaryFile: binFile };

  const clangLink = await runCommand('clang', ccArgs);
  if (clangLink.success) return { success: true, objectFile: objFile, binaryFile: binFile };

  return {
    success: false,
    error: clangLink.stderr,
    errorType: 'linker' as ErrorType,
    errorLine: extractErrorLine(clangLink.stderr),
  };
}

export async function runCommand(
  cmd: string,
  args: string[],
  cwd?: string,
): Promise<{ success: boolean; stdout: string; stderr: string; missingTool?: boolean }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd,
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { success: true, stdout, stderr };
  } catch (err: any) {
    const missingTool = err?.code === 'ENOENT';
    return {
      success: false,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? String(err),
      missingTool,
    };
  }
}

function classifyError(stderr: string): ErrorType {
  const lower = (stderr || '').toLowerCase();
  if (lower.includes('undefined reference') || lower.includes('linker') || lower.includes('lld') || lower.includes('unresolved external')) {
    return 'linker';
  }
  return 'compiler';
}

function extractErrorLine(stderr: string): number | undefined {
  const match = stderr.match(/:(\d+):\d+/);
  return match ? parseInt(match[1], 10) : undefined;
}
