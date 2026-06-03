import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import chalk from 'chalk';
import ora from 'ora';
import type { LMVMConfig } from './types.js';
import { LLMClient } from './llm.js';
import {
  detectOS,
  detectPackageManager,
  checkTool,
  healClangPath,
  requiredToolchain,
  verifyCanLink,
  type OS,
} from './platform.js';

const execAsync = promisify(exec);

export interface ToolchainResult {
  ok: boolean;
  message?: string;
}

/** Run a full shell command string through the host's default shell. */
async function runShell(command: string): Promise<{ success: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execAsync(command, {
      timeout: 1_200_000,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    });
    return { success: true, output: (stdout || '') + (stderr || '') };
  } catch (err: any) {
    return { success: false, output: err.stderr ?? err.stdout ?? err.message ?? String(err) };
  }
}

/**
 * Ask the connected LLM for install commands, show them, get the user's
 * permission, and run them. Returns false if the user declines or nothing runs.
 */
async function offerInstall(
  config: LMVMConfig,
  os: OS,
  pm: string | null,
  missing: string[],
  label: string,
): Promise<boolean> {
  const llm = new LLMClient(config);
  const suggestSpinner = ora(`Asking the model how to install ${label}...`).start();
  let commands: string[] = [];
  try {
    commands = await llm.suggestInstall({ missing, os, packageManager: pm });
    suggestSpinner.succeed('Install plan ready');
  } catch (err: any) {
    suggestSpinner.fail(`Could not get an install plan: ${err.message}`);
    return false;
  }

  if (commands.length === 0) {
    console.log(chalk.red('  The model returned no install commands.'));
    return false;
  }

  console.log(chalk.cyan(`\n  The following commands will install ${label}:\n`));
  for (const cmd of commands) console.log('    ' + chalk.white(cmd));
  console.log();

  const { confirm } = await import('@inquirer/prompts');
  const proceed = await confirm({
    message: `Run these ${commands.length} command(s) now?`,
    default: true,
  });
  if (!proceed) return false;

  for (const cmd of commands) {
    const runSpinner = ora(`Running: ${cmd}`).start();
    const result = await runShell(cmd);
    if (result.success) {
      runSpinner.succeed(`Done: ${cmd}`);
    } else {
      runSpinner.fail(`Failed: ${cmd}`);
      console.log(chalk.red(`  ${result.output.split('\n').slice(0, 5).join('\n  ')}`));
    }
  }
  return true;
}

/**
 * Make sure the compile toolchain is fully usable before spending any LLM calls.
 *
 *  1. clang must be on PATH (offer to install via winget/brew/apt otherwise).
 *  2. On Windows, clang also needs the MSVC linker + Windows SDK to produce a
 *     runnable .exe. We verify this functionally (build a trivial program) and
 *     offer to install the Visual Studio Build Tools if linking fails.
 *
 * Every system-changing step asks the user for permission first.
 */
export async function ensureToolchain(config: LMVMConfig): Promise<ToolchainResult> {
  const os: OS = detectOS();
  const pm = await detectPackageManager(os);

  // --- Step 1: clang present? ---
  // Recover a stale process PATH first: if clang was just installed (e.g. the
  // LLVM winget package or keg-only Homebrew) into a known location but this
  // process started before PATH was refreshed, inject the dir so we don't
  // wrongly report it missing or force the user to open a new terminal.
  healClangPath();

  const required = requiredToolchain();
  const missing: string[] = [];
  for (const tool of required) {
    if (!(await checkTool(tool))) missing.push(tool);
  }

  if (missing.length > 0) {
    console.log(
      chalk.yellow(`\n  Missing required tool(s): ${missing.join(', ')} — needed to compile on ${os}.`),
    );
    console.log(
      pm ? chalk.gray(`  Detected package manager: ${pm}`) : chalk.gray('  No package manager detected on PATH.'),
    );

    const ran = await offerInstall(config, os, pm, missing, missing.join(', '));
    if (!ran) {
      return { ok: false, message: `Install ${missing.join(', ')} manually, then re-run.` };
    }

    // A just-completed install may have landed in a known dir that isn't on the
    // persisted PATH yet — heal again before deciding it's still missing.
    healClangPath();

    const stillMissing: string[] = [];
    for (const tool of required) {
      if (!(await checkTool(tool))) stillMissing.push(tool);
    }
    if (stillMissing.length > 0) {
      return {
        ok: false,
        message:
          `Installed, but ${stillMissing.join(', ')} is still not on PATH. ` +
          `Open a new terminal (so PATH refreshes) and run the command again.`,
      };
    }
  }

  // --- Step 2: Windows — can clang actually link an .exe? ---
  if (os === 'windows') {
    const linkSpinner = ora('Verifying the Windows linker (MSVC + Windows SDK)...').start();
    let probe = await verifyCanLink();
    if (probe.ok) {
      linkSpinner.succeed('Compile + link toolchain ready');
      return { ok: true };
    }
    linkSpinner.fail('clang is installed but cannot link — MSVC Build Tools / Windows SDK are missing.');

    const ran = await offerInstall(
      config,
      os,
      pm,
      ['Visual Studio Build Tools with the C++ workload (MSVC linker + Windows SDK)'],
      'the Visual Studio C++ Build Tools',
    );
    if (!ran) {
      return {
        ok: false,
        message:
          'Windows native builds need the MSVC linker + Windows SDK. Install the VS Build Tools ' +
          '(C++ workload), or run with "--target docker" to build inside Linux instead.',
      };
    }

    const recheck = ora('Re-checking the linker...').start();
    probe = await verifyCanLink();
    if (probe.ok) {
      recheck.succeed('Compile + link toolchain ready');
      return { ok: true };
    }
    recheck.fail('Still cannot link.');
    return {
      ok: false,
      message:
        'The Build Tools may need a fresh terminal (PATH/registry refresh). Open a new terminal and ' +
        're-run, or use "--target docker" to build inside Linux. Last linker error:\n  ' +
        (probe.error ?? '').split('\n').slice(0, 3).join('\n  '),
    };
  }

  return { ok: true };
}
