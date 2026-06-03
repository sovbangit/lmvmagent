import fs from 'node:fs';
import path from 'node:path';
import chalk from 'chalk';
import ora from 'ora';
import type { VMState, VMMemory, LLMResponse, LMVMConfig, CompileResult, RunResult } from './types.js';
import { LLMClient } from './llm.js';
import { compileIR } from './compiler.js';
import { execute } from './runner.js';
import { detectLibraries, detectTarget } from './prompt.js';
import { isIRComplete } from './ir-sanitize.js';
import { detectOS, getTargetTriple, type OS } from './platform.js';
import { ensureToolchain } from './toolchain.js';

export class LMVMRuntime {
  private config: LMVMConfig;
  private llm: LLMClient;
  private state: VMState;
  private os: OS;

  constructor(config: LMVMConfig, instruction: string, target?: string) {
    this.config = config;
    this.llm = new LLMClient(config);
    this.os = detectOS();
    this.state = {
      instruction,
      attempt: 1,
      previousIR: '',
      lastError: '',
      errorType: null,
      errorLine: null,
      libraries: detectLibraries(instruction),
      target: (target as VMState['target']) ?? detectTarget(instruction),
      memory: { errors: [], resolved: false, deps: [], hints: [] },
    };
  }

  async run(): Promise<void> {
    console.log(chalk.cyan(`\n  LMVM — Language Model Virtual Machine`));
    console.log(
      chalk.gray(
        `  OS: ${this.os} (${getTargetTriple(this.os)}) | Target: ${this.state.target} | Max attempts: ${this.config.maxAttempts}\n`,
      ),
    );

    // Pre-flight: make sure the compile toolchain exists before spending any
    // LLM calls. Offers to install missing tools with the user's permission.
    const toolchain = await ensureToolchain(this.config);
    if (!toolchain.ok) {
      console.log(chalk.red(`\n  Cannot compile: ${toolchain.message}`));
      return;
    }

    let attemptsMade = 0;

    while (this.state.attempt <= this.config.maxAttempts) {
      const spinner = ora(`Generating LLVM IR (attempt ${this.state.attempt})...`).start();

      // Step 1: Generate LLVM IR via LLM
      let response: LLMResponse;
      try {
        attemptsMade++;
        response = await this.llm.generate({
          instruction: this.state.instruction,
          target: this.state.target,
          attempt: this.state.attempt,
          os: this.os,
          previousIR: this.state.previousIR || undefined,
          lastError: this.state.lastError || undefined,
          errorType: this.state.errorType ?? undefined,
          errorLine: this.state.errorLine ?? undefined,
          memory: this.state.memory,
        });
        spinner.succeed(`LLVM IR generated (attempt ${this.state.attempt})`);
      } catch (err: any) {
        const status = err.status ?? err.statusCode ?? 0;
        spinner.fail(`LLM error: ${err.message}`);
        // Permanent errors (auth, bad request) — stop immediately
        if (status === 401 || status === 403 || status === 400 || status === 404) {
          this.state.attempt = this.config.maxAttempts + 1;
        } else {
          // Transient errors (429, 500, network) — the LLM client already retried with backoff
          // so if it still fails after that, just stop
          this.state.attempt = this.config.maxAttempts + 1;
        }
        break;
      }

      // Save IR to file
      const workDir = this.config.workDir;
      fs.mkdirSync(workDir, { recursive: true });
      const irFile = path.join(workDir, 'output.ll');
      fs.writeFileSync(irFile, response.llvmIR, 'utf-8');
      if (this.config.verbose) {
        console.log(chalk.gray(`  IR written to ${irFile} (${response.llvmIR.length} bytes)`));
        console.log(chalk.gray(`  Libraries: ${response.libraries.join(', ')}`));
      }

      // Step 2: Reject truncated IR before spending a compile attempt on it.
      if (!isIRComplete(response.llvmIR)) {
        spinner.fail(`IR truncated (attempt ${this.state.attempt}) — output cut off before closing '}'`);
        this.state.attempt++;
        this.state.previousIR = response.llvmIR;
        this.state.lastError =
          'The generated LLVM IR was truncated: it hit the token limit before the closing `}`. ' +
          'Rewrite with far fewer alloca instructions — reuse registers, use phi nodes, avoid ' +
          'spilling every intermediate to the stack. A simple server needs at most ~30 allocas.';
        this.state.errorType = 'compiler';
        this.state.errorLine = null;
        this.state.memory.errors.push('IR truncated before closing }');
        continue;
      }

      // Step 3: Compile
      const compileSpinner = ora('Compiling LLVM IR...').start();
      const compileResult: CompileResult = await compileIR(
        response.llvmIR,
        workDir,
        response.libraries,
        this.state.target,
      );

      if (!compileResult.success) {
        compileSpinner.fail(`Compilation failed (attempt ${this.state.attempt})`);
        console.log(chalk.red(`  ${compileResult.error?.split('\n')[0]}`));

        // A missing compiler is not something the LLM can fix by rewriting IR —
        // stop instead of burning every remaining attempt.
        const err = compileResult.error ?? '';
        if (/ENOENT|not found|not recognized|No such file/i.test(err)) {
          console.log(
            chalk.red(`\n  The compiler toolchain is unavailable. Install clang/LLVM and re-run.`),
          );
          return;
        }

        this.state.attempt++;
        this.state.previousIR = response.llvmIR;
        this.state.lastError = compileResult.error ?? '';
        this.state.errorType = compileResult.errorType ?? null;
        this.state.errorLine = compileResult.errorLine ?? null;
        this.state.memory.errors.push(compileResult.error?.split('\n')[0] ?? 'unknown compiler error');
        continue;
      }

      compileSpinner.succeed('Compiled successfully');
      console.log(chalk.green(`  Binary: ${compileResult.binaryFile}`));

      // Step 4: Execute
      const runSpinner = ora(`Running (${this.state.target})...`).start();
      const runResult: RunResult = await execute(
        this.config,
        compileResult.binaryFile!,
        this.state.target,
        workDir,
        this.state.instruction,
      );

      if (!runResult.success) {
        runSpinner.fail(`Runtime error (exit code ${runResult.exitCode})`);
        console.log(chalk.red(`  ${runResult.stderr.split('\n')[0]}`));

        this.state.attempt++;
        this.state.previousIR = response.llvmIR;
        this.state.lastError = runResult.stderr;
        this.state.errorType = 'runtime';
        this.state.errorLine = null;
        this.state.memory.errors.push(`runtime: exit ${runResult.exitCode}`);
        continue;
      }

      runSpinner.succeed('Execution completed');
      console.log(chalk.green(`  Exit code: ${runResult.exitCode}`));
      if (runResult.stdout) {
        console.log(chalk.white('\n  ── Output ──'));
        console.log(runResult.stdout);
      }
      if (runResult.stderr && this.config.verbose) {
        console.log(chalk.gray('\n  ── Stderr ──'));
        console.log(chalk.gray(runResult.stderr));
      }

      // Success — update memory
      this.state.memory.resolved = true;
      this.state.memory.deps.push(...response.libraries);
      return;
    }

    console.log(chalk.red(`\n  Failed after ${attemptsMade} attempt(s).`));
    console.log(chalk.gray(`  Error memory: ${JSON.stringify(this.state.memory.errors)}`));
  }
}
