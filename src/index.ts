import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { LMVMRuntime } from './lmvm.js';
import { interactiveSetup } from './interactive.js';
import type { LMVMConfig } from './types.js';
import { DEFAULT_CONFIG } from './types.js';

const program = new Command();

program
  .name('LMVMcli')
  .description('LMVM — Language Model Virtual Machine: natural language → LLVM IR → native binary')
  .version('0.1.0');

program
  .command('run')
  .description('Compile a natural language instruction to a native binary and run it')
  .argument('[instruction]', 'Natural language instruction to compile')
  .option('-t, --target <target>', 'Output target: native, docker, lambda, rest-api, web-app')
  .option('--llm-url <url>', 'LLM API base URL')
  .option('--llm-key <key>', 'LLM API key')
  .option('--llm-model <model>', 'LLM model name')
  .option('--max-attempts <n>', 'Maximum retry attempts', String(DEFAULT_CONFIG.maxAttempts))
  .option('--work-dir <dir>', 'Working directory for build artifacts', DEFAULT_CONFIG.workDir)
  .option('--docker-image <image>', 'Docker sandbox image', DEFAULT_CONFIG.dockerImage)
  .option('--port <port>', 'Port for server targets', String(DEFAULT_CONFIG.port))
  .option('-v, --verbose', 'Verbose output', false)
  .option('-i, --interactive', 'Force interactive setup even if flags are set', false)
  .action(async (instruction: string | undefined, opts: any) => {
    // Interactive setup: always if --interactive, or when URL/key missing
    const needInteractive = opts.interactive || !opts.llmUrl || !opts.llmKey;
    let url = opts.llmUrl || '';
    let apiKey = opts.llmKey || process.env.LLM_API_KEY || '';
    let model = opts.llmModel || '';
    let target = opts.target || '';

    if (needInteractive) {
      const setup = await interactiveSetup({
        llmUrl: url,
        llmKey: apiKey,
        llmModel: model,
        target,
      });
      url = setup.url;
      apiKey = setup.apiKey;
      model = setup.model;
      target = setup.target;
    }

    // Instruction can also be provided interactively if not on command line
    if (!instruction) {
      const { input } = await import('@inquirer/prompts');
      instruction = await input({
        message: 'Enter your instruction:',
        validate: (v: string) => v.trim().length > 0 ? true : 'Instruction cannot be empty',
      });
    }

    const config: LMVMConfig = {
      llmBaseUrl: url,
      llmApiKey: apiKey,
      llmModel: model || DEFAULT_CONFIG.llmModel,
      maxAttempts: parseInt(opts.maxAttempts, 10),
      workDir: opts.workDir,
      dockerImage: opts.dockerImage,
      port: parseInt(opts.port, 10),
      verbose: opts.verbose,
    };

    const vm = new LMVMRuntime(config, instruction, target || 'native');
    await vm.run();
  });

program
  .command('compile')
  .description('Compile a natural language instruction to LLVM IR (no execution)')
  .argument('[instruction]', 'Natural language instruction to compile')
  .option('-t, --target <target>', 'Output target')
  .option('-o, --output <file>', 'Output LLVM IR file', 'output.ll')
  .option('--llm-url <url>', 'LLM API base URL')
  .option('--llm-key <key>', 'LLM API key')
  .option('--llm-model <model>', 'LLM model name')
  .option('-v, --verbose', 'Verbose output', false)
  .option('-i, --interactive', 'Force interactive setup', false)
  .action(async (instruction: string | undefined, opts: any) => {
    const needInteractive = opts.interactive || !opts.llmUrl || !opts.llmKey;
    let url = opts.llmUrl || '';
    let apiKey = opts.llmKey || process.env.LLM_API_KEY || '';
    let model = opts.llmModel || '';
    let target = opts.target || '';

    if (needInteractive) {
      const setup = await interactiveSetup({
        llmUrl: url,
        llmKey: apiKey,
        llmModel: model,
        target,
      });
      url = setup.url;
      apiKey = setup.apiKey;
      model = setup.model;
      target = setup.target;
    }

    if (!instruction) {
      const { input } = await import('@inquirer/prompts');
      instruction = await input({
        message: 'Enter your instruction:',
        validate: (v: string) => v.trim().length > 0 ? true : 'Instruction cannot be empty',
      });
    }

    const { LLMClient } = await import('./llm.js');
    const { detectLibraries, detectTarget } = await import('./prompt.js');
    const fs = await import('node:fs');

    const config: LMVMConfig = {
      ...DEFAULT_CONFIG,
      llmBaseUrl: url,
      llmApiKey: apiKey,
      llmModel: model || DEFAULT_CONFIG.llmModel,
      verbose: opts.verbose,
    };

    if (!target) target = detectTarget(instruction);

    const llm = new LLMClient(config);

    const spinner = ora('Generating LLVM IR...').start();
    let response;
    try {
      response = await llm.generate({
        instruction,
        target,
        attempt: 1,
      });
    } catch (err: any) {
      spinner.fail(`LLM error: ${err.message}`);
      process.exit(1);
    }
    spinner.succeed('LLVM IR generated');

    fs.writeFileSync(opts.output, response.llvmIR, 'utf-8');
    console.log(chalk.green(`  Written to ${opts.output}`));
    console.log(chalk.gray(`  Target: ${response.target} | Libraries: ${response.libraries.join(', ')}`));
  });

program
  .command('build')
  .description('Compile an existing LLVM IR file to a native binary')
  .argument('<ir-file>', 'Path to LLVM IR file (.ll)')
  .option('-t, --target <target>', 'Output target', 'native')
  .option('--libs <libs>', 'Comma-separated library dependencies', '')
  .option('-o, --output <file>', 'Output binary path', 'program')
  .option('--work-dir <dir>', 'Working directory', DEFAULT_CONFIG.workDir)
  .option('-v, --verbose', 'Verbose output', false)
  .action(async (irFile: string, opts: any) => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { compileIR } = await import('./compiler.js');

    if (!fs.existsSync(irFile)) {
      console.log(chalk.red(`Error: File not found: ${irFile}`));
      process.exit(1);
    }

    const ir = fs.readFileSync(irFile, 'utf-8');
    const libraries = opts.libs ? opts.libs.split(',').map((s: string) => s.trim()) : [];

    const spinner = ora('Compiling...').start();
    const result = await compileIR(ir, opts.workDir, libraries, opts.target);

    if (!result.success) {
      spinner.fail('Compilation failed');
      console.log(chalk.red(result.error || 'Unknown compiler error (no diagnostics captured).'));
      process.exit(1);
    }

    spinner.succeed('Build successful');

    // Honor -o/--output: copy the produced binary to the requested path,
    // appending .exe on Windows when no extension was given.
    let outPath = result.binaryFile!;
    if (opts.output) {
      outPath = opts.output;
      if (process.platform === 'win32' && !path.extname(outPath)) outPath += '.exe';
      if (path.resolve(outPath) !== path.resolve(result.binaryFile!)) {
        fs.copyFileSync(result.binaryFile!, outPath);
      }
    }
    console.log(chalk.green(`  Binary: ${outPath}`));
  });

program
  .command('targets')
  .description('List available output targets')
  .action(() => {
    console.log(chalk.cyan('\n  LMVM Output Targets:\n'));
    const targets = [
      { name: 'native', desc: 'Compile and run locally as a native binary' },
      { name: 'docker', desc: 'Compile and run inside a Docker sandbox (seccomp, memory/CPU limits)' },
      { name: 'lambda', desc: 'AWS Lambda Custom Runtime — statically linked bootstrap binary' },
      { name: 'rest-api', desc: 'HTTP server on port 8080 with /health, /invoke, and docs routes' },
      { name: 'web-app', desc: 'HTTP server serving HTML + JSON API backend with epoll event loop' },
    ];
    for (const t of targets) {
      console.log(`  ${chalk.green(t.name.padEnd(12))} ${chalk.gray(t.desc)}`);
    }
    console.log();
  });

program.parse();
