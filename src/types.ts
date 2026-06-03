export type Target = 'native' | 'docker' | 'lambda' | 'rest-api' | 'web-app';
export type ErrorType = 'compiler' | 'linker' | 'runtime';

export interface VMState {
  instruction: string;
  attempt: number;
  previousIR: string;
  lastError: string;
  errorType: ErrorType | null;
  errorLine: number | null;
  libraries: string[];
  target: Target;
  memory: VMMemory;
}

export interface VMMemory {
  errors: string[];
  resolved: boolean;
  deps: string[];
  hints: string[];
}

export interface LLMResponse {
  target: Target;
  libraries: string[];
  entry: 'main' | 'bootstrap';
  llvmIR: string;
  memory: VMMemory;
}

export interface CompileResult {
  success: boolean;
  objectFile?: string;
  binaryFile?: string;
  error?: string;
  errorType?: ErrorType;
  errorLine?: number;
}

export interface RunResult {
  success: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface LMVMConfig {
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  maxAttempts: number;
  workDir: string;
  dockerImage: string;
  lambdaRoleArn?: string;
  lambdaS3Bucket?: string;
  port: number;
  verbose: boolean;
}

export const DEFAULT_CONFIG: LMVMConfig = {
  llmBaseUrl: '',
  llmApiKey: '',
  llmModel: '',
  maxAttempts: 10,
  workDir: './lmvm-work',
  dockerImage: 'lmvm-sandbox:latest',
  port: 8080,
  verbose: false,
};

export const TARGET_LIB_MAP: Record<string, string[]> = {
  postgres: ['libpq'],
  postgresql: ['libpq'],
  database: ['libpq'],
  sqlite: ['libsqlite3'],
  mysql: ['libmysqlclient'],
  http: ['libcurl'],
  api: ['libcurl'],
  curl: ['libcurl'],
  fetch: ['libcurl'],
  rest: ['libcurl'],
  image: ['libpng'],
  png: ['libpng'],
  jpg: ['libpng'],
  jpeg: ['libjpeg'],
  photo: ['libpng'],
  csv: [],
  json: ['cJSON'],
  llm: ['libcurl', 'cJSON'],
  'ai-model': ['libcurl', 'cJSON'],
  'llm-api': ['libcurl', 'cJSON'],
  thread: ['libpthread'],
  concurrent: ['libpthread'],
  parallel: ['libpthread'],
  socket: [],
  tcp: [],
  udp: [],
  server: [],
  ssl: ['libssl', 'libcrypto'],
  tls: ['libssl', 'libcrypto'],
  https: ['libssl', 'libcrypto'],
  compress: ['zlib'],
  zip: ['zlib'],
  gzip: ['zlib'],
  encrypt: ['libcrypto'],
  decrypt: ['libcrypto'],
  hash: ['libcrypto'],
  redis: ['hiredis'],
  cache: ['hiredis'],
  kafka: ['librdkafka'],
  queue: ['librdkafka'],
};
