# LMVM — Language Model Virtual Machine

**Natural Language → LLVM IR → Native Binary** — cross-platform (Windows · macOS · Linux)

LMVM is a compiler-runtime toolchain that translates natural language instructions into LLVM IR via an LLM, compiles and links it to a native binary with `clang`, and executes the result — no high-level language compiler involved. It detects the host OS and generates platform-correct IR (Winsock on Windows, POSIX sockets on macOS/Linux), and can bootstrap its own toolchain by installing `clang`/LLVM (and the MSVC Build Tools on Windows) with your permission.

## How It Works

1. You provide a natural language instruction (e.g., *"connect to postgres and export users table to CSV"*)
2. **Toolchain pre-flight** detects the OS and verifies `clang` can compile *and* link; if not, it offers to install the missing tools via your package manager (winget / brew / apt)
3. An LLM generates valid LLVM IR for the host platform — correct target triple and the right sockets API
4. `clang` lowers the IR and links it with the detected libraries (POSIX hosts fall back to `llc` + `lld`/`cc` if needed)
5. The resulting native binary runs locally, in Docker, on AWS Lambda, or as an HTTP server

## Installation

```bash
# Build and link globally
npm run build && npm link

# Or run directly
npx LMVMcli --help
```

### Prerequisites

- **Node.js** ≥ 20
- **LLVM/clang** ≥ 15 on PATH — *or let LMVM install it for you on first run*
  - **Windows:** clang + the **Visual Studio C++ Build Tools** (MSVC linker + Windows SDK), auto-installable via `winget`
  - **macOS:** clang via `brew install llvm`
  - **Linux:** `clang` (+ `lld`) via `apt`/`dnf`/`pacman`/...
- **System libraries** for your targets (libpq, libcurl, libpng, etc.)
- An **LLM API** key

## Commands

| Command | Description |
|---------|-------------|
| `LMVMcli run [instruction]` | Compile and execute a natural language instruction |
| `LMVMcli compile [instruction]` | Generate LLVM IR without execution |
| `LMVMcli build <ir-file>` | Compile an existing `.ll` file to a native binary |
| `LMVMcli targets` | List available output targets |

### Options

| Flag | Description | Default |
|------|-------------|---------|
| `-t, --target` | Output target | `native` |
| `--llm-url` | LLM API base URL | *(none)* |
| `--llm-key` | LLM API key | env var |
| `--llm-model` | Model name | *(none)* |
| `--max-attempts` | Max retry attempts | `10` |
| `--work-dir` | Build artifact directory | `./lmvm-work` |
| `--docker-image` | Docker sandbox image | `lmvm-sandbox:latest` |
| `--port` | Server port | `8080` |
| `-v, --verbose` | Verbose output | `false` |
| `-i, --interactive` | Force interactive setup | `false` |

## Output Targets

| Target | Description |
|--------|-------------|
| `native` | Compile and run locally |
| `docker` | Run inside a Docker sandbox with seccomp, memory/CPU limits |
| `lambda` | AWS Lambda Custom Runtime (statically linked bootstrap) |
| `rest-api` | HTTP server on port 8080 (`/health`, `/invoke`) |
| `web-app` | HTTP server with HTML + JSON API backend |

## Cross-Platform Support

LMVM detects the host OS and adapts both the generated IR and the build commands:

| Host | Target triple | Sockets API | Compile + link | Install via |
|------|---------------|-------------|----------------|-------------|
| Windows | `x86_64-pc-windows-msvc` | Winsock2 (`WSAStartup`, `closesocket`, `ws2_32`) | `clang` (MSVC linker) | `winget` |
| macOS | `x86_64`/`arm64-apple-darwin` | POSIX (libc) | `clang` | `brew` |
| Linux | `x86_64-unknown-linux-gnu` | POSIX (libc) | `clang`, fallback `llc`+`lld`/`cc` | `apt`/`dnf`/`pacman`/... |

The platform's triple and socket conventions are injected into the LLM prompt as a `PLATFORM:` block, so the model emits IR that compiles on *your* machine rather than assuming Linux.

## Toolchain Auto-Setup

Before spending any LLM calls, `LMVMcli run` runs a **toolchain pre-flight** ([`src/toolchain.ts`](src/toolchain.ts)):

1. Heal a stale `PATH` (e.g. clang just installed but the current shell hasn't refreshed)
2. Check that `clang` is resolvable; on Windows, functionally verify it can actually **link** an `.exe` (catches a clang install with no MSVC linker / Windows SDK behind it)
3. If something is missing, ask the connected model for the install commands for your OS + package manager, **print them, and ask for permission** before running anything
4. Re-verify, then proceed

If a required tool is missing and can't be installed, the run stops immediately with a clear message instead of burning all retry attempts.

> ⚠️ The installer runs the suggested package-manager commands in a shell after you confirm. Review the printed commands before approving. The Windows VS Build Tools download is large (several GB) and can take a while.

## Quick Start

```bash
# Interactive mode (guided setup)
LMVMcli run -i

# One-liner with explicit provider
LMVMcli run "read a CSV file and print the first 10 rows" \
  --llm-url https://api.example.com/v1 \
  --llm-key <your-api-key> \
  --llm-model <your-model-name>

# Compile only, save IR to file
LMVMcli compile "create a TCP echo server on port 9000" -o server.ll

# Build an existing IR file
LMVMcli build server.ll --libs libpthread -o server
```

## Supported Libraries

The runtime detects library dependencies from your instruction and links them automatically:

| Keyword | Libraries |
|---------|-----------|
| postgres, database | `libpq` |
| sqlite | `libsqlite3` |
| mysql | `libmysqlclient` |
| http, api, curl, fetch | `libcurl` |
| image, png, photo | `libpng` / `libjpeg` |
| json | `cJSON` |
| llm, ai-model, llm-api | `libcurl` + `cJSON` |
| thread, concurrent | `libpthread` |
| ssl, tls, https | `libssl` + `libcrypto` |
| compress, zip, gzip | `zlib` |
| encrypt, decrypt, hash | `libcrypto` |
| redis, cache | `hiredis` |
| kafka, queue | `librdkafka` |

## Security

LMVM employs multiple safety layers:

- **Seccomp sandbox** — dangerous syscalls (`execve`, `fork`, `mount`, `ptrace`, `reboot`, etc.) are blocked in Docker targets
- **Docker resource limits** — 512 MB memory, 1 CPU core
- **LLM security rules** — the system prompt explicitly prohibits shell injection, credential hardcoding, reading sensitive system files, and unbounded memory allocation
- **execFile for the build/run pipeline** — compile and execute use `execFile` with argument arrays (no shell)
- **Permission-gated installs** — toolchain install commands are shown and require explicit confirmation before running
- **API key masking** — credentials are masked in console output
- **Execution timeouts** — 30s for native, 60s for compilation, 10s for Lambda local test
- **Bounded buffer sizes** — 10 MB max buffer on subprocess output

> Note: the default `native` target executes the generated binary directly on the host **without a sandbox** — use the `docker` target to contain untrusted generated code. The toolchain installer runs package-manager commands through a shell after you approve them. See [`docs/research-paper.md` §7](docs/research-paper.md) for the full threat model.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                            LMVM Runtime                              │
│                                                                     │
│  ┌─────────┐  ┌──────────┐  ┌─────────┐  ┌──────────┐  ┌────────┐ │
│  │  CLI /   │─▶│ Platform │─▶│  LLM    │─▶│ Compiler │─▶│ Runner │ │
│  │Interactive│  │+Toolchain│  │ Client  │  │ (clang)  │  │        │ │
│  └─────────┘  └──────────┘  └─────────┘  └──────────┘  └────────┘ │
│       │            │              │             │            │       │
│       ▼            ▼              ▼             ▼            ▼       │
│  Instruction   Detect OS,     LLVM IR      Native        Native     │
│   + Target     ensure clang   + Libraries  Binary        Execution  │
│                + PLATFORM      (platform                             │
│                  block          triple)                             │
│                                                                     │
│                  ┌──────────────────────┐                           │
│                  │   Self-Correction     │                           │
│                  │   Loop (max 10)      │                           │
│                  └──────────────────────┘                           │
└─────────────────────────────────────────────────────────────────────┘
```

## Compilation Pipeline

```
Instruction ──▶ Toolchain pre-flight (detect OS, ensure clang) ──▶ LLM API
            ──▶ LLVM IR (.ll, platform triple) ──▶ clang (compile + link) ──▶ Native Binary
                                                     └─(POSIX fallback)─▶ llc ─▶ .o ─▶ lld/cc ─▶ Binary
```

## Self-Correction

When compilation or execution fails, LMVM feeds the error back to the LLM with context from previous attempts (up to 10 retries). The error memory accumulates across attempts so the LLM avoids repeating the same mistake.

## Docker Setup

```bash
docker build -t lmvm-sandbox:latest .
```

The Dockerfile includes LLVM 15, lld, gcc, and development headers for all supported libraries. The seccomp profile blocks privilege escalation and system modification syscalls.

## Project Structure

```
cmd-mc/
├── src/
│   ├── index.ts        # CLI entry point (commander)
│   ├── interactive.ts  # Interactive setup wizard
│   ├── platform.ts     # OS detection, target triple, socket dialect, tool checks
│   ├── toolchain.ts    # Toolchain pre-flight + permission-gated auto-install
│   ├── llm.ts          # LLM client (+ install-command suggestions)
│   ├── lmvm.ts         # Main runtime orchestration
│   ├── compiler.ts     # clang compile + link (POSIX llc/lld fallback)
│   ├── runner.ts       # Binary execution (native/docker/lambda/server)
│   ├── prompt.ts       # System prompt loader + library/target detection
│   └── types.ts        # TypeScript type definitions
├── Prompt.md           # LLM system prompt (LLVM IR generation rules + PLATFORM block)
├── Dockerfile          # Alpine sandbox with LLVM + libraries
├── seccomp-profile.json # Syscall whitelist/blacklist for Docker
├── tsup.config.ts      # Build configuration
├── tsconfig.json       # TypeScript configuration
└── package.json
```

## License

Apache-2.0
