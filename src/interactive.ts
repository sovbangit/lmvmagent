import chalk from 'chalk';
import { input, select, password } from '@inquirer/prompts';
import readline from 'node:readline';

export interface LLMProviderPreset {
  name: string;
  value: string;
  url: string;
}

const PRESETS: LLMProviderPreset[] = [
  { name: 'OpenAI', value: 'openai', url: 'https://api.openai.com/v1' },
  { name: 'Custom URL', value: 'custom', url: '' },
];

async function maskedInput(message: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(message + ' ', (answer: string) => {
      rl.close();
      resolve(answer.trim());
    });
    // Mute output for password entry. `_writeToOutput` is a private readline
    // hook with no public typing, so reach it through an untyped view.
    const origWrite = process.stdout.write.bind(process.stdout);
    (rl as unknown as { _writeToOutput: (str: string) => void })._writeToOutput = (str: string) => {
      if (str.includes('\n') || str.includes('\r')) {
        origWrite('\n');
      } else if (str.length > 0 && str !== message + ' ') {
        origWrite('*');
      } else {
        origWrite(str);
      }
    };
  });
}

export async function interactiveSetup(opts: {
  llmUrl?: string;
  llmKey?: string;
  llmModel?: string;
  target?: string;
}): Promise<{ url: string; apiKey: string; model: string; target: string }> {
  console.log(chalk.cyan('\n  LMVM Interactive Setup\n'));

  // --- Target ---
  let target = opts.target;
  if (!target) {
    target = await select({
      message: 'Select output target:',
      choices: [
        { name: 'native     — Run locally as a native binary', value: 'native' },
        { name: 'docker     — Run inside a Docker sandbox', value: 'docker' },
        { name: 'lambda     — AWS Lambda Custom Runtime', value: 'lambda' },
        { name: 'rest-api   — HTTP server with /health, /invoke', value: 'rest-api' },
        { name: 'web-app    — HTTP server + HTML + JSON API', value: 'web-app' },
      ],
    }) as string;
  }

  // --- Provider / URL ---
  let url = opts.llmUrl || '';
  if (!url) {
    const provider = await select({
      message: 'Select LLM provider:',
      choices: PRESETS.map(p => ({ name: p.name, value: p.value })),
    }) as string;

    if (provider === 'custom') {
      url = await input({
        message: 'Enter LLM API base URL:',
      });
      if (!url.startsWith('http')) {
        console.log(chalk.yellow('  Warning: URL should start with http:// or https://'));
      }
    } else {
      url = PRESETS.find(p => p.value === provider)!.url;
      console.log(chalk.gray(`  Using: ${url}`));
    }
  } else {
    console.log(chalk.gray(`  URL: ${url} (from flag)`));
  }

  // --- API Key ---
  let apiKey = opts.llmKey || process.env.LLM_API_KEY || '';
  if (!apiKey) {
    const isLocal = url.includes('localhost') || url.includes('127.0.0.1');
    if (isLocal) {
      apiKey = await input({
        message: 'API key (press Enter for "ollama"):',
      });
      if (!apiKey) apiKey = 'ollama';
    } else {
      apiKey = await maskedInput(chalk.cyan('?') + ' Enter your API key:');
      if (!apiKey) {
        console.log(chalk.red('  API key is required.'));
        process.exit(1);
      }
    }
  } else {
    const masked = apiKey.length > 8
      ? apiKey.slice(0, 4) + '****' + apiKey.slice(-4)
      : '****';
    console.log(chalk.gray(`  API key: ${masked} (from ${opts.llmKey ? 'flag' : 'env var'})`));
  }

  // --- Model ---
  let model = opts.llmModel || '';
  if (!model) {
    model = await input({
      message: 'Model name:',
    });
    if (!model) model = '';
  } else {
    console.log(chalk.gray(`  Model: ${model} (from flag)`));
  }

  console.log(chalk.green('\n  Configuration complete.\n'));

  return { url, apiKey, model, target };
}
