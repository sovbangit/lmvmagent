import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Target, VMMemory } from './types.js';
import { getPlatformGuidance, type OS } from './platform.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROMPT_PATH = path.resolve(__dirname, '..', 'Prompt.md');

let _cachedPrompt: string | null = null;

export function loadSystemPrompt(): string {
  if (_cachedPrompt) return _cachedPrompt;
  _cachedPrompt = fs.readFileSync(PROMPT_PATH, 'utf-8');
  return _cachedPrompt;
}

export function buildUserPrompt(opts: {
  instruction: string;
  target: Target;
  attempt: number;
  os?: OS;
  previousIR?: string;
  lastError?: string;
  errorType?: string;
  errorLine?: number;
  memory?: VMMemory;
}): string {
  const lines: string[] = [];

  lines.push(getPlatformGuidance(opts.os));
  lines.push('');
  lines.push(`TARGET: ${opts.target}`);
  lines.push(`INSTRUCTION: ${opts.instruction}`);

  if (opts.attempt > 1) {
    lines.push(`ATTEMPT: ${opts.attempt} of 10`);
    if (opts.errorType) lines.push(`ERROR_TYPE: ${opts.errorType}`);
    if (opts.lastError) lines.push(`ERROR_MESSAGE: ${opts.lastError}`);
    if (opts.errorLine != null) lines.push(`ERROR_LINE: ${opts.errorLine}`);
    if (opts.memory) lines.push(`MEMORY: ${JSON.stringify(opts.memory)}`);
  }

  if (opts.previousIR) {
    lines.push('');
    lines.push('PREVIOUS_IR:');
    lines.push(opts.previousIR);
  }

  return lines.join('\n');
}

export function detectLibraries(instruction: string): string[] {
  const lower = instruction.toLowerCase();
  const libs = new Set<string>();

  const keywordLibMap: Record<string, string[]> = {
    postgres: ['libpq'], postgresql: ['libpq'], database: ['libpq'],
    sqlite: ['libsqlite3'], mysql: ['libmysqlclient'],
    http: ['libcurl'], api: ['libcurl'], curl: ['libcurl'], fetch: ['libcurl'], rest: ['libcurl'],
    image: ['libpng'], png: ['libpng'], jpg: ['libjpeg'], jpeg: ['libjpeg'], photo: ['libpng'],
    json: ['cJSON'],
    llm: ['libcurl', 'cJSON'], 'ai-model': ['libcurl', 'cJSON'], 'llm-api': ['libcurl', 'cJSON'],
    thread: ['libpthread'], concurrent: ['libpthread'], parallel: ['libpthread'],
    ssl: ['libssl', 'libcrypto'], tls: ['libssl', 'libcrypto'], https: ['libssl', 'libcrypto'],
    compress: ['zlib'], zip: ['zlib'], gzip: ['zlib'],
    encrypt: ['libcrypto'], decrypt: ['libcrypto'], hash: ['libcrypto'],
    redis: ['hiredis'], cache: ['hiredis'],
    kafka: ['librdkafka'], queue: ['librdkafka'],
    server: [], socket: [], tcp: [], udp: [],
  };

  for (const [keyword, deps] of Object.entries(keywordLibMap)) {
    if (lower.includes(keyword)) {
      for (const lib of deps) libs.add(lib);
    }
  }

  const hasServer = lower.includes('server') || lower.includes('listen') || lower.includes('accept') || lower.includes('rest-api') || lower.includes('web-app') || /on port/i.test(lower);
  if (hasServer) {
    libs.add('libc');
    libs.add('libcurl');
  }

  return [...new Set(['libc', ...libs])];
}

export function detectTarget(instruction: string): Target {
  const lower = instruction.toLowerCase();
  if (lower.includes('aws lambda') || lower.includes('lambda')) return 'lambda';
  if (
    lower.includes('rest api') || lower.includes('rest-api') || lower.includes('rest endpoint') ||
    lower.includes('api server') || lower.includes('rest service') || lower.includes('api running on port') ||
    lower.includes('api that') || lower.includes('api endpoint') || lower.includes('api will')
  ) return 'rest-api';
  if (
    lower.includes('web app') || lower.includes('web-app') || lower.includes('webapp') ||
    lower.includes('web page') || lower.includes('website') || lower.includes('web server')
  ) return 'web-app';
  if (lower.includes('docker') || lower.includes('container')) return 'docker';
  // Heuristic: "running on port" or "listen on port" suggests a server target
  if (/running on port|listen(?:ing)? on port|server on port/i.test(lower)) return 'rest-api';
  return 'native';
}
