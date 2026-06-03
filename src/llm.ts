import OpenAI from 'openai';
import type { LMVMConfig, LLMResponse, VMMemory, Target } from './types.js';
import { loadSystemPrompt, buildUserPrompt } from './prompt.js';
import type { OS } from './platform.js';

export class LLMClient {
  private client: OpenAI;
  private model: string;

  constructor(config: LMVMConfig) {
    this.client = new OpenAI({
      baseURL: config.llmBaseUrl,
      apiKey: config.llmApiKey,
    });
    this.model = config.llmModel;
  }

  async generate(opts: {
    instruction: string;
    target: string;
    attempt: number;
    os?: OS;
    previousIR?: string;
    lastError?: string;
    errorType?: string;
    errorLine?: number;
    memory?: VMMemory;
  }): Promise<LLMResponse> {
    const systemPrompt = loadSystemPrompt();
    const userPrompt = buildUserPrompt({ ...opts, target: opts.target as Target });

    const maxRetries = 3;
    let lastError: Error | null = null;

    for (let retry = 0; retry < maxRetries; retry++) {
      try {
        const response = await this.client.chat.completions.create({
          model: this.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: opts.attempt > 1 ? 0.3 : 0.1,
          max_tokens: 16000,
        });

        const content = response.choices[0]?.message?.content ?? '';
        return parseLLMResponse(content);
      } catch (err: any) {
        lastError = err;
        const status = err.status ?? err.statusCode ?? 0;

        // Rate limit or server error — retry with backoff
        if (status === 429 || status >= 500) {
          const delay = Math.min(30000 * Math.pow(2, retry), 120000); // 30s, 60s, 120s
          const retryAfter = err.headers?.['retry-after'];
          const waitMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : delay;
          console.log(`  Rate limited (${status}). Retrying in ${Math.round(waitMs / 1000)}s... (retry ${retry + 1}/${maxRetries})`);
          await new Promise(r => setTimeout(r, waitMs));
          continue;
        }

        // Auth/quota errors — don't retry, give helpful message
        if (status === 401) {
          throw new Error(`Authentication failed. Check your API key.`);
        }
        if (status === 403) {
          const msg = err.message || '';
          if (msg.toLowerCase().includes('limit') || msg.toLowerCase().includes('quota') || msg.toLowerCase().includes('exceeded')) {
            throw new Error(`API key quota/budget exhausted. Increase your key limit or switch providers (run: LMVMcli run -i)`);
          }
          throw new Error(`Access denied (403). Your API key may not have access to this model.`);
        }
        if (status === 400 || status === 404) {
          throw new Error(`Bad request (${status}): ${err.message}. Check your model name and provider URL.`);
        }
      }
    }

    throw lastError;
  }

  /**
   * Ask the connected LLM for the shell commands needed to install missing
   * developer tools on this host. Returns one command per line, already
   * stripped of commentary and markdown fences.
   */
  async suggestInstall(opts: {
    missing: string[];
    os: string;
    packageManager: string | null;
  }): Promise<string[]> {
    const pmLine = opts.packageManager
      ? `The available package manager is "${opts.packageManager}".`
      : `No package manager was detected; suggest installing one (e.g. winget/Homebrew) first if needed.`;

    const system =
      'You are a DevOps assistant. Output ONLY shell commands that install the requested tools, ' +
      'one command per line, no commentary, no markdown fences, no explanations. ' +
      'Commands must be non-interactive (assume "yes"). If elevation is required on Linux, prefix with sudo.';

    const needsBuildTools = opts.missing.some((m) => /build tools|msvc|windows sdk|linker/i.test(m));

    const user = [
      `Operating system: ${opts.os}.`,
      pmLine,
      `Install these missing components: ${opts.missing.join(', ')}.`,
      'For the clang/LLVM compiler:',
      '  - Windows: winget install --id LLVM.LLVM -e --accept-source-agreements --accept-package-agreements',
      '  - macOS:   brew install llvm',
      '  - Debian/Ubuntu: sudo apt-get update && sudo apt-get install -y clang lld',
      'For the MSVC linker + Windows SDK (Visual Studio C++ Build Tools), Windows only:',
      '  - winget install --id Microsoft.VisualStudio.2022.BuildTools -e --accept-source-agreements --accept-package-agreements --override "--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"',
      needsBuildTools
        ? 'This request is specifically about the MSVC Build Tools / Windows SDK — return the VS Build Tools command.'
        : 'Only return what is needed for the listed components.',
      'Return the minimal set of commands.',
    ].join('\n');

    const response = await this.client.chat.completions.create({
      model: this.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0,
      max_tokens: 500,
    });

    const content = response.choices[0]?.message?.content ?? '';
    return content
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('```') && !l.startsWith('#'));
  }
}

export function parseLLMResponse(raw: string): LLMResponse {
  let target: LLMResponse['target'] = 'native';
  let libraries: string[] = [];
  let entry: LLMResponse['entry'] = 'main';
  let llvmIR = '';
  let memory: VMMemory = { errors: [], resolved: false, deps: [], hints: [] };

  const lines = raw.split('\n');
  let inIR = false;
  const irLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!inIR) {
      if (trimmed.startsWith('TARGET:')) {
        const val = trimmed.slice(7).trim();
        if (['native', 'docker', 'lambda', 'rest-api', 'web-app'].includes(val)) {
          target = val as LLMResponse['target'];
        }
      } else if (trimmed.startsWith('LIBRARIES:')) {
        libraries = trimmed.slice(10).trim().split(',').map(s => s.trim()).filter(Boolean);
      } else if (trimmed.startsWith('ENTRY:')) {
        const val = trimmed.slice(6).trim();
        if (val === 'bootstrap') entry = 'bootstrap';
      } else if (trimmed.startsWith('MEMORY:')) {
        try {
          memory = JSON.parse(trimmed.slice(7).trim());
        } catch {
          // keep default empty memory
        }
      } else if (trimmed.startsWith('LLVM_IR:')) {
        inIR = true;
      }
    } else {
      // Inside IR block — stop on MEMORY: or another top-level marker
      if (trimmed.startsWith('MEMORY:') && !trimmed.startsWith(';')) {
        inIR = false;
        try {
          memory = JSON.parse(trimmed.slice(7).trim());
        } catch {
          // keep default
        }
      } else {
        irLines.push(line);
      }
    }
  }

  llvmIR = irLines.join('\n').trim();

  // Fallback: if no structured markers found, treat entire output as IR
  if (!llvmIR && !raw.includes('TARGET:') && !raw.includes('LLVM_IR:')) {
    llvmIR = raw.trim();
  }

  return { target, libraries, entry, llvmIR, memory };
}
