/**
 * Deterministic fix-ups for LLVM IR that LLMs reliably get wrong but a machine
 * can correct exactly. Run on generated IR before handing it to clang so we
 * don't waste retry attempts on mechanical, unambiguous mistakes.
 *
 * Currently handles:
 *   1. C-style string escapes inside `c"..."` constants. LLVM IR only supports
 *      `\xx` hex escapes and literal bytes — it has NO `\n`/`\r`/`\t`/`\"`.
 *      A `\"` even terminates the string early (a hard parse error), and `\r\n`
 *      silently becomes the literal text "\r\n" instead of a CRLF. We decode the
 *      LLM's intent and re-emit canonical hex escapes.
 *   2. `[N x i8]` array lengths recomputed from the (normalized) byte count,
 *      including the GEP references that name the same global.
 *   3. Basic-block references written `label @x` instead of `label %x`
 *      (`@x` is a hard parse error: "global variable reference must have pointer type").
 */

const C_ESCAPES: Record<string, number> = {
  n: 0x0a, r: 0x0d, t: 0x09, '"': 0x22, '\\': 0x5c,
  '0': 0x00, "'": 0x27, b: 0x08, f: 0x0c, v: 0x0b, a: 0x07,
};

const isHex = (c: string | undefined): boolean => !!c && /[0-9A-Fa-f]/.test(c);

/**
 * Decode a `c"..."` payload (as written, possibly using C-style escapes) into
 * the byte sequence LLVM should ultimately hold. `\xx` hex escapes are honored
 * first (already-correct IR passes through unchanged); recognized C escapes are
 * mapped to their byte; a lone backslash is kept literally.
 */
function decodePayload(payload: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < payload.length; i++) {
    if (payload[i] !== '\\') {
      bytes.push(payload.charCodeAt(i) & 0xff);
      continue;
    }
    const n1 = payload[i + 1];
    const n2 = payload[i + 2];
    if (isHex(n1) && isHex(n2)) {
      bytes.push(parseInt(n1 + n2, 16));
      i += 2;
    } else if (n1 !== undefined && n1 in C_ESCAPES) {
      bytes.push(C_ESCAPES[n1]);
      i += 1;
    } else {
      bytes.push(0x5c); // lone backslash
    }
  }
  return bytes;
}

/** Re-emit bytes as a canonical LLVM `c"..."` payload (printable ASCII literal, rest as \xx). */
function encodePayload(bytes: number[]): string {
  let out = '';
  for (const b of bytes) {
    if (b >= 0x20 && b <= 0x7e && b !== 0x22 && b !== 0x5c) {
      out += String.fromCharCode(b);
    } else {
      out += '\\' + b.toString(16).padStart(2, '0');
    }
  }
  return out;
}

/** Byte length of a `c"..."` payload as LLVM will store it. */
export function llvmStringByteLength(payload: string): number {
  return decodePayload(payload).length;
}

export interface SanitizeResult {
  ir: string;
  fixes: string[];
}

/**
 * Heuristic check that an LLM's IR response is structurally complete (not cut
 * off by the token limit). A module may legally end with a `}`, a `declare`, a
 * global, an `attributes` block, or metadata — so we do NOT require a trailing
 * `}`. Instead we look for the two reliable signatures of truncation:
 *   1. an unbalanced `{` (a function/struct/attribute body never closed), and
 *   2. a final line that dangles mid-expression (ends with `= , ( [`, or is a
 *      bare value name like `%9`).
 */
export function isIRComplete(ir: string): boolean {
  // Drop `c"..."` payloads (may contain `{`, `}`, `;`) and line comments so they
  // don't skew brace counting or the dangling-line test.
  const lines = ir
    .replace(/c"(?:[^"\\]|\\.)*"/g, 'c""')
    .split('\n')
    .map((l) => l.replace(/;.*$/, '').trimEnd())
    .filter((l) => l.trim().length > 0);

  if (lines.length === 0) return false;

  let depth = 0;
  for (const l of lines) {
    for (const ch of l) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
  }
  if (depth !== 0) return false; // an unclosed body — truncated mid-function

  const last = lines[lines.length - 1].trim();
  if (/[=,([]$/.test(last)) return false;       // ends mid-expression
  if (/^[%@][\w.$]+$/.test(last)) return false; // bare value name, e.g. `%9`
  return true;
}

// `@name = ... constant [N x i8] c"payload"` — payload uses `\.`-aware matching
// so an (invalid) `\"` is still captured rather than ending the match early.
const GLOBAL_STR_RE =
  /(@([A-Za-z0-9._$]+)\s*=[^\n]*?constant\s*\[)(\d+)(\s*x\s*i8\]\s*c")((?:[^"\\]|\\.)*)(")/g;

/**
 * Repair an LLVM IR module (returns a new string). Safe to run on already-correct
 * IR — it only changes tokens that are demonstrably wrong.
 */
export function sanitizeIR(source: string): SanitizeResult {
  const fixes: string[] = [];
  let ir = source;

  // --- 1 & 2: normalize string escapes and recompute array lengths ---
  const corrected = new Map<string, number>(); // global name -> correct length
  ir = ir.replace(
    GLOBAL_STR_RE,
    (_m, pre: string, name: string, declared: string, mid: string, payload: string, end: string) => {
      const bytes = decodePayload(payload);
      const canonical = encodePayload(bytes);
      const len = bytes.length;

      if (canonical !== payload) fixes.push(`@${name}: normalized string escapes`);
      if (Number(declared) !== len) {
        fixes.push(`@${name}: [${declared} x i8] -> [${len} x i8]`);
      }
      corrected.set(name, len);
      return `${pre}${len}${mid}${canonical}${end}`;
    },
  );

  // Sync GEP/type references that name a corrected global, e.g.
  //   getelementptr [130 x i8], [130 x i8]* @http_response, ...
  // Only lines mentioning the global are touched, so unrelated [N x i8] stay put.
  for (const [name, len] of corrected) {
    const refLine = new RegExp(`^.*@${name}\\b.*$`, 'gm');
    ir = ir.replace(refLine, (line) =>
      line.replace(/\[\d+\s*x\s*i8\]/g, `[${len} x i8]`),
    );
  }

  // --- 3: non-linkable Windows inline socket wrappers -> exported equivalents.
  // InetPtonA/InetNtopA are inline wrappers in ws2tcpip.h with NO exported
  // symbol (IR fails to link), but the lowercase inet_pton/inet_ntop ARE
  // exported by ws2_32 with identical signatures, so the swap is safe.
  for (const [bad, good] of [
    ['InetPtonA', 'inet_pton'],
    ['InetNtopA', 'inet_ntop'],
  ] as const) {
    const re = new RegExp(`@${bad}\\b`, 'g');
    if (re.test(ir)) {
      ir = ir.replace(re, `@${good}`);
      fixes.push(`@${bad} -> @${good} (no exported symbol; use ws2_32 export)`);
    }
  }

  // --- 3b: hex integer literals `iN 0xABCD` -> decimal.
  // LLVM IR only accepts `0x...` for floating-point constants; an integer
  // operand written in hex fails with "floating point constant invalid for
  // type". Convert the hex to decimal, preserving the `iN ` type prefix.
  // Float/double types are deliberately NOT matched, so legal FP hex is kept.
  let hexIntFixes = 0;
  ir = ir.replace(
    /\bi(\d+)(\s+)0x([0-9A-Fa-f]+)\b/g,
    (_m, width: string, gap: string, hex: string) => {
      hexIntFixes++;
      return `i${width}${gap}${BigInt('0x' + hex).toString(10)}`;
    },
  );
  if (hexIntFixes > 0) {
    fixes.push(`iN 0x.. -> decimal (${hexIntFixes} literal${hexIntFixes === 1 ? '' : 's'})`);
  }

  // --- 4: `label @x` -> `label %x` ---
  let labelFixes = 0;
  ir = ir.replace(/\blabel\s+@([A-Za-z0-9._$]+)/g, (_m, lbl: string) => {
    labelFixes++;
    return `label %${lbl}`;
  });
  if (labelFixes > 0) {
    fixes.push(`label @x -> label %x (${labelFixes} site${labelFixes === 1 ? '' : 's'})`);
  }

  // --- 4b: strip degenerate `personality <ty> null` clauses.
  // A `personality` clause turns on exception-handling lowering (funclet-based
  // WinEH on x86_64-windows). With a null personality and no invoke/landingpad,
  // the backend dereferences the null personality and crashes the assembly
  // printer (0xC0000005). The clause is meaningless here, so remove it.
  let personalityFixes = 0;
  ir = ir.replace(
    /^(\s*define\b[^\n{]*?)\s+personality\s+[^\n{]*?\bnull\b([^\n{]*\{)/gm,
    (_m, head: string, tail: string) => {
      personalityFixes++;
      return `${head}${tail}`;
    },
  );
  if (personalityFixes > 0) {
    fixes.push(`removed null personality clause (${personalityFixes})`);
  }

  // --- 4c: remove no-op casts (identical source and destination type).
  // `trunc i16 514 to i16` (or zext/sext/bitcast with matching types) is a hard
  // error: "invalid cast opcode for cast from 'i16' to 'i16'". The cast does
  // nothing, so delete it and forward its operand to every use of its result.
  const noop = removeNoOpCasts(ir);
  ir = noop.ir;
  if (noop.count > 0) {
    fixes.push(`removed no-op cast (${noop.count} site${noop.count === 1 ? '' : 's'})`);
  }

  // --- 4d: hoist inline casts of local values out of argument position.
  // A cast used as a call argument must be a constant expression, which may NOT
  // reference a function-local value: `f(T* bitcast (U* %local to T*))` fails
  // with "invalid use of function-local name", and the no-paren variant
  // `f(T* bitcast U* %local to T*)` fails with "expected '(' after constantexpr
  // cast". Both are fixed by lifting the cast into its own instruction.
  const hoist = hoistArgCasts(ir);
  ir = hoist.ir;
  if (hoist.count > 0) {
    fixes.push(`hoisted inline cast to instruction (${hoist.count} site${hoist.count === 1 ? '' : 's'})`);
  }

  // --- 5: insert missing fall-through terminators ---
  // LLVM has NO implicit fall-through: a basic block that contains instructions
  // must end with a terminator before the next `label:` begins, or clang fails
  // with "expected instruction opcode" on the label line. When an LLM omits it,
  // the intent is always an unconditional branch into the following block, so we
  // insert `br label %<next>` deterministically.
  const fallthrough = insertFallthroughBranches(ir);
  ir = fallthrough.ir;
  if (fallthrough.count > 0) {
    fixes.push(
      `inserted br to next block (${fallthrough.count} missing terminator${fallthrough.count === 1 ? '' : 's'})`,
    );
  }

  // --- 6: hoist static allocas out of loops into the entry block.
  // `alloca` reserves stack that is only released when the function RETURNS, not
  // per loop iteration. An LLM that allocates a buffer inside an accept/recv loop
  // grows the stack on every pass; a tight loop (e.g. accept() failing because a
  // port is taken) overflows the stack in milliseconds (exit 0xC00000FD). Moving
  // fixed-size allocas to the entry block makes the loop reuse one slot — the
  // canonical LLVM form. Dynamic (`alloca T, i32 %n`) allocas are left in place.
  const hoistAlloca = hoistAllocasToEntry(ir);
  ir = hoistAlloca.ir;
  if (hoistAlloca.count > 0) {
    fixes.push(
      `hoisted ${hoistAlloca.count} alloca${hoistAlloca.count === 1 ? '' : 's'} out of loop to entry block`,
    );
  }

  return { ir, fixes };
}

/**
 * Relocate fixed-size `alloca`s that live outside the entry block to the top of
 * the entry block, so a surrounding loop reuses one stack slot instead of
 * leaking a frame per iteration. Allocas with a dynamic element count (which may
 * depend on values not available in the entry block) are left untouched.
 */
function hoistAllocasToEntry(source: string): { ir: string; count: number } {
  const lines = source.split('\n');
  const out: string[] = [];
  let count = 0;

  const ALLOCA = /^\s*%[\w.$]+\s*=\s*alloca\b/;
  const DYNAMIC = /,\s*i\d+\s+%[\w.$]+/; // `, i32 %n` element-count operand
  const isLabel = (s: string) => BLOCK_LABEL_RE.test(s.trim());

  let i = 0;
  while (i < lines.length) {
    if (!/^define\b.*\{\s*$/.test(lines[i].trim())) {
      out.push(lines[i]);
      i++;
      continue;
    }

    // Gather the function body up to its closing brace.
    const defLine = lines[i];
    let j = i + 1;
    const body: string[] = [];
    while (j < lines.length && lines[j].trim() !== '}') body.push(lines[j++]);
    const closeBrace = lines[j] ?? '}';

    // Entry insertion point: right after the entry label, or the top of the body
    // when the entry block is unlabeled.
    let firstLabel = -1;
    for (let k = 0; k < body.length; k++) {
      const tr = body[k].trim();
      if (tr === '' || tr.startsWith(';')) continue;
      if (isLabel(body[k])) firstLabel = k;
      break;
    }
    const insertAt = firstLabel >= 0 ? firstLabel + 1 : 0;

    // Where the entry block ends (the next label after the insertion point).
    let entryEnd = body.length;
    for (let k = insertAt; k < body.length; k++) {
      if (isLabel(body[k])) { entryEnd = k; break; }
    }

    // Collect static allocas that live beyond the entry block.
    const relocated: string[] = [];
    const drop = new Set<number>();
    for (let k = entryEnd; k < body.length; k++) {
      if (ALLOCA.test(body[k]) && !DYNAMIC.test(body[k])) {
        relocated.push(`  ${body[k].trim()}`);
        drop.add(k);
      }
    }

    if (relocated.length === 0) {
      out.push(defLine, ...body, closeBrace);
      i = j + 1;
      continue;
    }
    count += relocated.length;

    const newBody: string[] = [];
    for (let k = 0; k < body.length; k++) {
      if (k === insertAt) newBody.push(...relocated);
      if (!drop.has(k)) newBody.push(body[k]);
    }
    if (insertAt >= body.length) newBody.push(...relocated);

    out.push(defLine, ...newBody, closeBrace);
    i = j + 1;
  }

  return { ir: out.join('\n'), count };
}

// Cast opcodes whose syntax is `<op> <srcty> <val> to <dstty>`.
const CAST_OPS = [
  'trunc', 'zext', 'sext', 'fptrunc', 'fpext', 'fptoui', 'fptosi',
  'uitofp', 'sitofp', 'ptrtoint', 'inttoptr', 'bitcast', 'addrspacecast',
].join('|');
// `%dst = <castop> <srcty> <operand> to <dstty>` with simple (single-token) types.
const NOOP_CAST_RE = new RegExp(
  `^\\s*(%[\\w.$]+)\\s*=\\s*(?:${CAST_OPS})\\s+([\\w.$]+\\*?)\\s+(%[\\w.$]+|[^,\\s]+)\\s+to\\s+([\\w.$]+\\*?)\\s*(?:;.*)?$`,
);

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Delete casts whose source and destination types are textually identical and
 * forward the operand to every use of the (now removed) result. SSA result names
 * are unique, so the substitution is safe to do globally over the module.
 */
function removeNoOpCasts(source: string): { ir: string; count: number } {
  const subst = new Map<string, string>(); // result name -> operand text
  const kept: string[] = [];

  for (const line of source.split('\n')) {
    const m = line.match(NOOP_CAST_RE);
    if (m) {
      const [, dest, srcTy, operand, dstTy] = m;
      if (srcTy === dstTy) {
        subst.set(dest, operand);
        continue; // drop the no-op cast line
      }
    }
    kept.push(line);
  }

  let ir = kept.join('\n');
  for (const [dest, operand] of subst) {
    ir = ir.replace(new RegExp(`${escapeRegExp(dest)}(?![\\w.$])`, 'g'), operand);
  }
  return { ir, count: subst.size };
}

// Pointer-style cast opcodes that LLMs wrongly inline into call arguments.
const ARG_CAST_OPS = 'bitcast|inttoptr|ptrtoint|addrspacecast';
// A single LLVM type token (named, primitive, pointer, array, vector, struct).
const TYPE_TOK = String.raw`(?:%[\w.$"]+|i\d+|ptr|void|float|double|half|x86_fp80|\[[^\]]*\]|<[^>]*>|\{[^{}]*\})\**`;
// `(<argty> bitcast ( <inner> ))` — a parenthesized constexpr cast as an arg.
const PAREN_ARG_CAST_RE = new RegExp(
  String.raw`([(,]\s*)(${TYPE_TOK})(\s+)(${ARG_CAST_OPS})\s*\(\s*([^()]*?)\s*\)`,
  'g',
);
// `(<argty> bitcast <srcty> %local to <dstty>)` — a bare (no-paren) cast as an arg.
const BARE_ARG_CAST_RE = new RegExp(
  String.raw`([(,]\s*)(${TYPE_TOK})(\s+)(${ARG_CAST_OPS})\s+(${TYPE_TOK}\s+%[\w.$]+\s+to\s+${TYPE_TOK})`,
  'g',
);

/**
 * Lift inline casts that appear in call-argument position into their own
 * instruction. Bare (no-paren) casts are always illegal there, so they are
 * always hoisted; parenthesized constexpr casts are hoisted only when they
 * reference a function-local value (`%x`) — a constexpr over globals/constants
 * is legal and left untouched.
 */
function hoistArgCasts(source: string): { ir: string; count: number } {
  const out: string[] = [];
  let count = 0;
  let tmp = 0;
  let inFunction = false;

  for (const raw of source.split('\n')) {
    const t = raw.trim();
    if (/^define\b.*\{\s*$/.test(t)) { inFunction = true; out.push(raw); continue; }
    if (t === '}') { inFunction = false; out.push(raw); continue; }
    if (!inFunction || t === '' || t.startsWith(';') || BLOCK_LABEL_RE.test(t)) {
      out.push(raw);
      continue;
    }

    const indent = raw.match(/^\s*/)?.[0] ?? '  ';
    const hoisted: string[] = [];

    let line = raw.replace(
      BARE_ARG_CAST_RE,
      (_m, sep: string, argTy: string, ws: string, op: string, inner: string) => {
        const name = `%__ce${tmp++}`;
        hoisted.push(`${indent}${name} = ${op} ${inner.trim()}`);
        count++;
        return `${sep}${argTy}${ws}${name}`;
      },
    );

    line = line.replace(
      PAREN_ARG_CAST_RE,
      (full, sep: string, argTy: string, ws: string, op: string, inner: string) => {
        // The cast's operand is the token immediately before `to`. A `%` there
        // means a function-local value, so the constexpr is illegal — hoist it.
        const value = (inner.split(/\s+to\s+/)[0] ?? '').trim().split(/\s+/).pop() ?? '';
        if (!value.startsWith('%')) return full; // constexpr over a global/constant is fine
        const name = `%__ce${tmp++}`;
        hoisted.push(`${indent}${name} = ${op} ${inner.trim()}`);
        count++;
        return `${sep}${argTy}${ws}${name}`;
      },
    );

    out.push(...hoisted, line);
  }
  return { ir: out.join('\n'), count };
}

// Instruction opcodes that terminate a basic block.
const TERMINATOR_RE =
  /^(ret|br|switch|indirectbr|invoke|resume|unreachable|callbr|cleanupret|catchret|catchswitch)\b/;
// A line that defines a basic block, e.g. `listen_loop:` or `entry:  ; note`.
const BLOCK_LABEL_RE = /^([A-Za-z0-9._$]+):\s*(;.*)?$/;

/**
 * Walk each function body and insert `br label %<next>` before any label whose
 * preceding block has instructions but no terminator. Only the unambiguous
 * fall-through case is touched; already-terminated blocks are left alone.
 */
function insertFallthroughBranches(source: string): { ir: string; count: number } {
  const lines = source.split('\n');
  const out: string[] = [];
  let count = 0;

  let inFunction = false;
  let blockHasInstr = false;     // current block has emitted a real instruction
  let blockTerminated = false;   // current block already ends in a terminator
  let indent = '  ';

  for (const line of lines) {
    const trimmed = line.trim();

    // Enter/leave a function body. A definition opens with `define ... {`.
    if (!inFunction) {
      if (/^define\b.*\{\s*$/.test(trimmed)) {
        inFunction = true;
        blockHasInstr = false;
        blockTerminated = false;
      }
      out.push(line);
      continue;
    }
    if (trimmed === '}') {
      inFunction = false;
      out.push(line);
      continue;
    }

    // Blank lines and comments never affect block state.
    if (trimmed === '' || trimmed.startsWith(';')) {
      out.push(line);
      continue;
    }

    const labelMatch = trimmed.match(BLOCK_LABEL_RE);
    if (labelMatch) {
      // A new block starts here. If the previous block had instructions and was
      // never terminated, it falls through into this one — make that explicit.
      if (blockHasInstr && !blockTerminated) {
        out.push(`${indent}br label %${labelMatch[1]}`);
        count++;
      }
      out.push(line);
      blockHasInstr = false;
      blockTerminated = false;
      continue;
    }

    // Regular instruction. Remember its indentation for any branch we insert,
    // and whether it terminates the block. `%x = ...` assignments are never
    // terminators, so only check the opcode on non-assignment lines.
    const leading = line.match(/^\s*/)?.[0];
    if (leading) indent = leading;
    blockHasInstr = true;
    blockTerminated = TERMINATOR_RE.test(trimmed);
    out.push(line);
  }

  return { ir: out.join('\n'), count };
}
