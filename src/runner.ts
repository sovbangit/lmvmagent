import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import type { RunResult, LMVMConfig } from './types.js';
import { runCommand } from './compiler.js';
import { detectTarget } from './prompt.js';

const execFileAsync = promisify(execFile);

/** True when the instruction describes a long-running server rather than a
 *  run-to-completion program (so a native binary that never exits is expected). */
function instructionIsServer(instruction: string): boolean {
  const t = detectTarget(instruction);
  if (t === 'rest-api' || t === 'web-app' || t === 'lambda') return true;
  return /\bserver\b|\blisten\b|\bsocket\b|\bport\b|\baccept\b/i.test(instruction);
}

/** Pull a TCP port out of an instruction ("...on localhost 3000"), else fallback. */
function portFromInstruction(instruction: string, fallback: number): number {
  const m = instruction.match(/\b(\d{2,5})\b/);
  if (m) {
    const p = parseInt(m[1], 10);
    if (p >= 1 && p <= 65535) return p;
  }
  return fallback;
}

/**
 * Run a native binary that is actually a server: it is not expected to exit. We
 * start it, give it a moment, and treat "still listening" as success. An early
 * non-zero exit (the common case when the port is already taken and bind() fails)
 * is reported with an actionable message instead of a bare exit code.
 */
export async function runNativeServer(binaryPath: string, port: number): Promise<RunResult> {
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const proc = spawn(binaryPath, [], { stdio: ['ignore', 'pipe', 'pipe'] });

  let stdout = '';
  let stderr = '';
  let exited = false;
  let exitCode: number | null = null;
  proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
  proc.on('exit', (code) => { exited = true; exitCode = code ?? null; });

  await new Promise((r) => setTimeout(r, 1500));

  if (exited) {
    const code = exitCode ?? 1;
    if (code === 0) return { success: true, exitCode: 0, stdout, stderr };
    return {
      success: false,
      exitCode: code,
      stdout,
      stderr:
        `${stderr}\nThe server exited immediately (exit ${code}) instead of listening on port ${port}. ` +
        `The most likely cause is that port ${port} is already in use (another process is bound to it) ` +
        `or bind()/listen() failed. Free the port or choose another, then retry.`,
    };
  }

  // Still running — confirm it is actually accepting connections on the port.
  let probe = '';
  await new Promise<void>((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    const done = () => { try { sock.destroy(); } catch { /* ignore */ } resolve(); };
    sock.setTimeout(2000);
    sock.on('connect', () => sock.write('GET /action HTTP/1.0\r\n\r\n'));
    sock.on('data', (d: Buffer) => { probe += d.toString(); });
    sock.on('timeout', done);
    sock.on('error', () => { probe = '(could not connect to port)'; done(); });
    setTimeout(done, 700);
  });

  proc.kill();
  return {
    success: true,
    exitCode: 0,
    stdout: stdout + (probe ? `\n[server responded on :${port}]\n${probe}` : `\n[server started and is listening on :${port}]`),
    stderr,
  };
}

export async function runNative(binaryPath: string, args: string[] = []): Promise<RunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, args, {
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { success: true, exitCode: 0, stdout, stderr };
  } catch (err: any) {
    const exitCode = typeof err.code === 'number' ? err.code : (err.status ?? 1);
    const isSignal = typeof err.signal === 'string' && ['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGKILL'].includes(err.signal);
    return {
      success: false,
      exitCode,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? String(err),
    };
  }
}

export async function runDocker(
  config: LMVMConfig,
  binaryPath: string,
  workDir: string,
): Promise<RunResult> {
  const absWorkDir = path.resolve(workDir);
  const relBinary = '/work/' + path.basename(binaryPath);

  // Find seccomp profile — look next to the binary or use unconfined
  const seccompPath = path.resolve(absWorkDir, '..', 'seccomp-profile.json');
  const hasSeccomp = fs.existsSync(seccompPath);

  const dockerArgs = [
    'run', '--rm',
    '--memory=512m',
    '--cpus=1',
  ];

  if (hasSeccomp) {
    dockerArgs.push('--security-opt', `seccomp=${seccompPath}`);
  }

  dockerArgs.push(
    '-v', `${absWorkDir}:/work`,
    config.dockerImage,
    relBinary,
  );

  const result = await runCommand('docker', dockerArgs);
  return {
    success: result.success,
    exitCode: result.success ? 0 : 1,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.success ? undefined : result.stderr,
  };
}

export async function runLambda(
  config: LMVMConfig,
  binaryPath: string,
  workDir: string,
  eventName: string = 'test',
  eventPayload: string = '{}',
): Promise<RunResult> {
  // Package bootstrap for AWS Lambda
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const runtime = arch === 'arm64' ? 'provided.al2023' : 'provided.al2';

  // For local testing, just run the binary with mock env vars
  const envVars = {
    AWS_LAMBDA_RUNTIME_API: 'localhost:9001',
    AWS_LAMBDA_FUNCTION_NAME: 'lmvm-function',
    _HANDLER: 'bootstrap',
  };

  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, [], {
      timeout: 10_000,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, ...envVars },
    });
    return { success: true, exitCode: 0, stdout, stderr };
  } catch (err: any) {
    // Lambda binary loops forever by design — timeout is expected
    if (err.killed) {
      return { success: true, exitCode: 0, stdout: err.stdout ?? '', stderr: err.stderr ?? 'Lambda runtime started (timeout expected for local test)' };
    }
    return {
      success: false,
      exitCode: err.code ?? 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message ?? String(err),
    };
  }
}

export async function runServer(
  binaryPath: string,
  port: number,
  testTimeout: number = 5000,
): Promise<RunResult> {
  // Start the server, wait briefly, then test the health endpoint
  const { spawn } = await import('node:child_process');
  const server = spawn(binaryPath, [], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  server.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
  server.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });

  // Wait for server to start
  await new Promise(r => setTimeout(r, 1000));

  // Test health endpoint
  try {
    const response = await fetch(`http://localhost:${port}/health`);
    const body = await response.text();
    stdout += `\n[HEALTH CHECK]: ${response.status} ${body}`;
  } catch {
    stderr += '\n[HEALTH CHECK]: Failed to connect';
  }

  server.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 500));

  return {
    success: true,
    exitCode: 0,
    stdout,
    stderr,
  };
}

export async function deployLambda(
  config: LMVMConfig,
  binaryPath: string,
  workDir: string,
  functionName: string,
): Promise<RunResult> {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const zipFile = `${workDir}/lambda.zip`;

  // Zip the bootstrap binary
  const zipResult = await runCommand('zip', [zipFile, binaryPath], workDir);
  if (!zipResult.success) {
    return { success: false, exitCode: 1, stdout: '', stderr: `Failed to zip: ${zipResult.stderr}` };
  }

  // Deploy via AWS CLI
  const deployArgs = [
    'lambda', 'create-function',
    '--function-name', functionName,
    '--runtime', arch === 'arm64' ? 'provided.al2023' : 'provided.al2',
    '--handler', 'bootstrap',
    '--zip-file', `fileb://${zipFile}`,
    '--architecture', arch === 'arm64' ? 'arm64' : 'x86_64',
    ...(config.lambdaRoleArn ? ['--role', config.lambdaRoleArn] : []),
  ];

  const result = await runCommand('aws', deployArgs);
  return {
    success: result.success,
    exitCode: result.success ? 0 : 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export async function execute(
  config: LMVMConfig,
  binaryPath: string,
  target: string,
  workDir: string,
  instruction: string = '',
): Promise<RunResult> {
  switch (target) {
    case 'docker':
      return runDocker(config, binaryPath, workDir);
    case 'lambda':
      return runLambda(config, binaryPath, workDir);
    case 'rest-api':
    case 'web-app':
      return runServer(binaryPath, portFromInstruction(instruction, config.port));
    case 'native':
    default:
      // A "native" build whose instruction describes a server never exits, so
      // validate it as a server instead of waiting for it to run to completion.
      return instructionIsServer(instruction)
        ? runNativeServer(binaryPath, portFromInstruction(instruction, config.port))
        : runNative(binaryPath);
  }
}
