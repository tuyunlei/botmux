// 源码结构护栏(K2)：同一能力跨 CLI、IPC 与队列多入口，行为样本不能穷举新入口与隐藏的身份判定
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_FILE_RE = /\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

type GuardRule = 'P1' | 'P2' | 'P3' | 'P4' | 'P5';

interface GuardViolation {
  readonly rule: GuardRule;
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly symbol: string;
  readonly message: string;
}

interface GuardAllowlistEntry {
  readonly file: string;
  readonly rule: GuardRule;
  readonly symbol: string;
  readonly functionName?: string;
  readonly reason: string;
}

const ORDINARY_DECISION_FILES = new Set([
  'src/core/session-authority.ts',
  'src/core/schedule-session-scope.ts',
  'src/core/trusted-session-controller.ts',
  'src/utils/prewrite-batch.ts',
  'src/utils/pending-input-queue.ts',
  'src/utils/codex-app-steerable.ts',
  'src/core/plugins/events/proposal-contract.ts',
  'src/core/absorbed-reply-dispatch.ts',
  'src/core/turn-absorption.ts',
  'src/core/turn-reply-card.ts',
  'src/core/long-task-reminder-eligibility.ts',
  'src/core/background-turn-authority.ts',
  'src/core/self-continue-budget.ts',
  'src/core/schedule-follow-active.ts',
  'src/core/schedule-managed-update.ts',
  'src/cli/schedule-final-cleanup.ts',
]);

const DELIVERY_AWARE_FILES = new Set([
  'src/core/absorbed-reply-dispatch.ts',
  'src/core/turn-absorption.ts',
  'src/core/turn-reply-card.ts',
  'src/core/long-task-reminder-eligibility.ts',
  'src/core/schedule-managed-update.ts',
  'src/cli/schedule-final-cleanup.ts',
]);

const WORKER_AND_DAEMON_SORT_FILES = new Set([
  'src/worker.ts',
  'src/daemon.ts',
  'src/core/worker-pool.ts',
  'src/cli.ts',
]);

const SCOPE_AND_QUEUE_NO_DELIVERY_AUTH = new Set(
  [...ORDINARY_DECISION_FILES].filter(file => !DELIVERY_AWARE_FILES.has(file)),
);

const FORBIDDEN_ORDINARY_IMPORT_PATTERNS = [
  'current-turn-provenance',
  'session-service-turn',
  'schedule-talker',
  'schedule-bot-turn-follow-up',
  'schedule-child-one-shot',
  'schedule-bot-grant',
  'schedule-management-authority',
];

const DELETED_SEMANTIC_IDENTIFIERS = new Set([
  'SessionServiceTurn',
  'sessionServiceTurn',
  'isEligibleHumanTriggerReplyCardTurn',
  'claudeQuotaNewestHumanTurnId',
  'claudeQuotaHumanInput',
  'isClaudeOrdinaryImPrompt',
  'promoteInteractiveInputPastSchedules',
  'promoteInteractiveInputPastQuotaSchedules',
  'isHumanReplyCardTriggerRequest',
  'isHumanReplyCardTriggerTurn',
  'rememberHumanReplyCardTriggerTurn',
  'supersedeWorkerRecall',
  'schedule_request_unproven',
  'direct_human_turn_required',
  'serviceTaskLimit',
  'maxServiceTasks',
  'serviceTaskQuota',
]);

const TIERED_ERROR_CODES = new Set([
  'schedule_direct_task_limit',
  'schedule_delegation_disabled',
  'schedule_delegation_missing',
  'schedule_mutation_current_human_required',
  'schedule_self_manage_denied',
  'schedule_talker_create_disabled',
  'schedule_talker_manage_denied',
  'schedule_talker_task_limit',
  'schedule_child_one_shot_disabled',
  'schedule_child_one_shot_parent_ineligible',
  'schedule_bot_turn_follow_up_disabled',
  'delegated_schedule_reauthorization_required',
]);

const SOURCE_CLASSIFICATION_FIELDS = new Set([
  'senderType',
  'sender_type',
  'requesterIsBot',
  'isBot',
  'isForeignBot',
  'isKnownPeerBot',
  'activeInteractiveTurn',
  'lastHumanMessageAt',
  'lastHumanActivityAt',
  'humanReplyCardTriggerTurns',
]);

const DELIVERY_FIELDS = new Set([
  'silent',
  'quoteOnly',
  'replyMode',
  'isSilentScheduledTurn',
  'httpMessageId',
]);

const TURN_PREFIX_LITERALS = ['om_', 'trg_', 'join_', 'cct_', 'schedule:', 'wf:', 'board:', 'bmx-'];
const PREFIX_METHODS = new Set(['startsWith', 'match', 'split', 'slice', 'includes']);

const PRODUCTION_ALLOWLIST: readonly GuardAllowlistEntry[] = [
  {
    file: 'src/core/turn-absorption.ts',
    rule: 'P3',
    symbol: 'trg_',
    functionName: 'sameChatReplyDestination',
    reason: 'Only live daemon triggers without retained reply targets default to the public chat. Missing IM targets must fail closed.',
  },
  {
    file: 'src/utils/pending-input-queue.ts',
    rule: 'P3',
    symbol: 'isDecisionBoardTurnId',
    functionName: 'antigravityPtyBoardTurnBlocksTypeAhead',
    reason: 'Antigravity PTY lacks turn IDs across board and IM destinations. Serialize writes at prompt boundaries.',
  },
  {
    file: 'src/utils/pending-input-queue.ts',
    rule: 'P3',
    symbol: 'isDecisionBoardTurnId',
    functionName: 'mergeQueuedCliInput',
    reason: 'Keep the board batch receipt separate from an IM delivery envelope.',
  },
  {
    file: 'src/core/turn-reply-card.ts',
    rule: 'P3',
    symbol: 'isDecisionBoardTurnId',
    functionName: 'isEligibleReplyCardTurn',
    reason: 'Board status has its own publisher and no group reply anchor.',
  },
  {
    file: 'src/core/schedule-ipc-errors.ts',
    rule: 'P2',
    symbol: 'DEPRECATED_TIERED_CODES',
    reason: 'Compat decoder converts obsolete daemon tiered error codes into version-mismatch errors.',
  },
  {
    file: 'src/daemon.ts',
    rule: 'P2',
    symbol: 'schedule_delegation_disabled',
    reason: 'Cross-app dispatch delegation endpoint (§5) enforces explicit outbound delegation policy.',
  },
  {
    file: 'src/core/plugins/events/proposal-contract.ts',
    rule: 'P3',
    symbol: 'turn-prefix-regex',
    reason: 'Feishu messageId/rootMessageId wire-format validator (not turn-source classification).',
  },
  {
    file: 'src/core/self-continue-budget.ts',
    rule: 'P3',
    symbol: 'turn-prefix-regex',
    reason: 'Feishu thread root ID wire-format validator (not turn-source classification).',
  },
  {
    file: 'src/core/turn-reply-card.ts',
    rule: 'P3',
    symbol: 'om_',
    functionName: 'updateTurnReplyPreparationStage',
    reason: 'Selects Feishu replyMessage(anchor) vs sendMessage(chatId) delivery API by message ID format.',
  },
  {
    file: 'src/core/turn-reply-card.ts',
    rule: 'P3',
    symbol: 'om_',
    functionName: 'settleTurnReplyPreparationStage',
    reason: 'Selects Feishu replyMessage(anchor) vs sendMessage(chatId) delivery API by message ID format.',
  },
  {
    file: 'src/core/turn-reply-card.ts',
    rule: 'P3',
    symbol: 'om_',
    functionName: 'settleDisconnectedReplyCard',
    reason: 'Selects Feishu replyMessage(rootId) vs sendMessage(chatId) delivery API by message ID format.',
  },
];

const REQUIRED_ENTRYPOINTS: ReadonlyArray<{ file: string; symbol: string }> = [
  { file: 'src/core/dispatch-user-delegation.ts', symbol: 'SCHEDULE_DELEGATED_ADD_ROUTE' },
  { file: 'src/core/dispatch-user-delegation.ts', symbol: 'SCHEDULE_MANAGED_MUTATE_ROUTE' },
  { file: 'src/core/dispatch-user-delegation.ts', symbol: 'SCHEDULE_LIST_ROUTE' },
  { file: 'src/core/session-authority.ts', symbol: 'requireSessionAuthority' },
  { file: 'src/core/session-authority.ts', symbol: 'assertSessionCurrent' },
  { file: 'src/core/session-authority.ts', symbol: 'activeExecution' },
  { file: 'src/core/schedule-session-scope.ts', symbol: 'assertCreateScope' },
  { file: 'src/core/schedule-session-scope.ts', symbol: 'assertTaskScope' },
  { file: 'src/core/schedule-session-scope.ts', symbol: 'assertUpdateScope' },
];

const LEGACY_COMPAT_MODULES = new Set([
  'src/core/schedule-bot-turn-follow-up.ts',
  'src/core/schedule-talker.ts',
  'src/core/schedule-child-one-shot.ts',
]);

function walkSrcFiles(rootDir: string): string[] {
  const srcRoot = join(rootDir, 'src');
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (SOURCE_FILE_RE.test(entry.name)) {
        found.push(relative(rootDir, full).split(sep).join('/'));
      }
    }
  };
  walk(srcRoot);
  return found.sort();
}

function posOf(sourceFile: ts.SourceFile, node: ts.Node): { line: number; column: number } {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: line + 1, column: character + 1 };
}

function isInsideCondition(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isIfStatement(cur) && cur.expression === node) return true;
    if (ts.isConditionalExpression(cur) && cur.condition === node) return true;
    if (ts.isSwitchStatement(cur) && cur.expression === node) return true;
    if (ts.isReturnStatement(cur)) return true;
    if (ts.isBinaryExpression(cur) && (
      cur.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
      || cur.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
      || cur.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken
      || cur.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
      || cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      || cur.operatorToken.kind === ts.SyntaxKind.BarBarToken
    )) {
      return true;
    }
    if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken) {
      return true;
    }
    if (ts.isIfStatement(cur) || ts.isFunctionLike(cur) || ts.isBlock(cur)) return false;
    cur = cur.parent;
  }
  return false;
}

function isInFunctionCallNamed(node: ts.Node, names: Set<string>): boolean {
  let cur: ts.Node | undefined = node.parent;
  let crossedCallback = false;
  while (cur) {
    if (ts.isCallExpression(cur)) {
      const expr = cur.expression;
      if (ts.isPropertyAccessExpression(expr) && names.has(expr.name.text)) return true;
      if (ts.isIdentifier(expr) && names.has(expr.text)) return true;
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      if (crossedCallback) return false;
      crossedCallback = true;
      cur = cur.parent;
      continue;
    }
    if (ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) return false;
    cur = cur.parent;
  }
  return false;
}

function enclosingFunctionName(node: ts.Node): string | undefined {
  let cur: ts.Node | undefined = node.parent;
  let nearest: string | undefined;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
    if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if (!nearest && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent) {
      if (ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
        nearest = cur.parent.name.text;
      } else if (ts.isPropertyAssignment(cur.parent) && ts.isIdentifier(cur.parent.name)) {
        nearest = cur.parent.name.text;
      }
    }
    cur = cur.parent;
  }
  return nearest;
}

function accessedMemberName(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return undefined;
}

function isRegexPrefixLiteral(text: string): boolean {
  return /\^?\(?(?:om_|trg_|join_|cct_|schedule:|wf:|board:|bmx-)/.test(text);
}

interface ScanOptions {
  readonly files: ReadonlyMap<string, string>;
  readonly allowlist?: readonly GuardAllowlistEntry[];
  readonly requiredEntrypoints?: ReadonlyArray<{ file: string; symbol: string }>;
  readonly enforceRepoWiring?: boolean;
  readonly rootDir?: string;
}

export function scanSourceProject(options: ScanOptions): {
  readonly violations: GuardViolation[];
  readonly staleAllowlist: GuardAllowlistEntry[];
} {
  const rootDir = options.rootDir ?? '/virtual';
  const allowlist = options.allowlist ?? PRODUCTION_ALLOWLIST;
  const requiredEntrypoints = options.requiredEntrypoints ?? REQUIRED_ENTRYPOINTS;
  const matchedAllowlist = new Set<number>();
  const violations: GuardViolation[] = [];
  const fileNames = [...options.files.keys()].sort();
  const absToRel = new Map<string, string>();
  const absFiles: string[] = [];

  for (const rel of fileNames) {
    const abs = join(rootDir, rel);
    absToRel.set(abs, rel);
    absFiles.push(abs);
  }

  const compilerOptions: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    noEmit: true,
    skipLibCheck: true,
  };

  const baseHost = ts.createCompilerHost(compilerOptions, true);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: fileName => absToRel.has(fileName),
    readFile: fileName => {
      const rel = absToRel.get(fileName);
      return rel !== undefined ? options.files.get(rel) : undefined;
    },
    getSourceFile: (fileName, languageVersion) => {
      const rel = absToRel.get(fileName);
      if (rel === undefined) return undefined;
      const content = options.files.get(rel) ?? '';
      return ts.createSourceFile(fileName, content, languageVersion, true);
    },
  };

  const program = ts.createProgram(absFiles, compilerOptions, host);
  const checker = program.getTypeChecker();
  const foundEntrypoints = new Set<string>();

  const unwrapExpr = (expr: ts.Expression): ts.Expression => {
    let cur = expr;
    while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)) {
      cur = cur.expression;
    }
    return cur;
  };

  const resolveCalleeFunction = (
    expr: ts.Expression,
    seen = new Set<ts.Symbol>(),
    assignments?: ReadonlyMap<ts.Symbol, ts.Expression[]>,
  ): ts.FunctionLikeDeclaration | undefined => {
    const target = unwrapExpr(expr);
    if (ts.isArrowFunction(target) || ts.isFunctionExpression(target)) return target;
    let sym = checker.getSymbolAtLocation(target);
    if (!sym) return undefined;
    if (sym.flags & ts.SymbolFlags.Alias) {
      sym = checker.getAliasedSymbol(sym);
    }
    if (seen.has(sym)) return undefined;
    seen.add(sym);
    for (const decl of sym.declarations ?? []) {
      if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl) || ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) {
        return decl;
      }
      if (ts.isVariableDeclaration(decl) && decl.initializer) {
        const hit = resolveCalleeFunction(decl.initializer, seen, assignments);
        if (hit) return hit;
      }
    }
    if (assignments) {
      for (const assigned of assignments.get(sym) ?? []) {
        const hit = resolveCalleeFunction(assigned, seen, assignments);
        if (hit) return hit;
      }
    }
    return undefined;
  };

  const functionTouchesField = (
    fn: ts.FunctionLikeDeclaration,
    fields: ReadonlySet<string>,
    depth = 0,
    seen = new Set<ts.FunctionLikeDeclaration>(),
    assignments?: ReadonlyMap<ts.Symbol, ts.Expression[]>,
  ): string | undefined => {
    if (!fn.body || depth > 3 || seen.has(fn)) return undefined;
    seen.add(fn);
    let hit: string | undefined;
    const scan = (node: ts.Node) => {
      if (hit) return;
      const member = accessedMemberName(node);
      if (member && fields.has(member)) {
        hit = member;
        return;
      }
      if (ts.isCallExpression(node)) {
        const callee = resolveCalleeFunction(node.expression, undefined, assignments);
        if (callee) {
          hit = functionTouchesField(callee, fields, depth + 1, seen, assignments);
          if (hit) return;
        }
      }
      if (ts.isFunctionLike(node) && node !== fn) {
        // Inline callback directly inside comparator body is still part of comparator.
        if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
          ts.forEachChild(node, scan);
        }
        return;
      }
      ts.forEachChild(node, scan);
    };
    scan(fn.body);
    return hit;
  };

  const callbackWrapsFieldTouchingCall = (
    callback: ts.ArrowFunction | ts.FunctionExpression,
    fields: ReadonlySet<string>,
    assignments?: ReadonlyMap<ts.Symbol, ts.Expression[]>,
  ): string | undefined => {
    if (!callback.body) return undefined;
    let hit: string | undefined;
    const scanCalls = (node: ts.Node) => {
      if (hit) return;
      if (ts.isCallExpression(node)) {
        const callee = resolveCalleeFunction(node.expression, undefined, assignments);
        if (callee && callee !== callback) {
          hit = functionTouchesField(callee, fields, 1, new Set([callback]), assignments);
          if (hit) return;
        }
      }
      if (ts.isFunctionLike(node) && node !== callback) return;
      ts.forEachChild(node, scanCalls);
    };
    scanCalls(callback.body);
    return hit;
  };

  const isZeroLiteral = (expr: ts.Expression): boolean => {
    const u = unwrapExpr(expr);
    return ts.isNumericLiteral(u) && Number(u.text) === 0;
  };

  const isFilterLengthText = (text: string): boolean =>
    /\.filter\([\s\S]*\)\.length\b/.test(text) && /(?:task|turn|owner|service|sender)/i.test(text);

  const emit = (rule: GuardRule, file: string, sourceFile: ts.SourceFile, node: ts.Node, symbol: string, message: string) => {
    const fnName = enclosingFunctionName(node);
    const allowIdx = allowlist.findIndex(entry =>
      entry.file === file
      && entry.rule === rule
      && entry.symbol === symbol
      && (entry.functionName === undefined || entry.functionName === fnName));
    if (allowIdx !== -1) {
      matchedAllowlist.add(allowIdx);
      return;
    }
    const { line, column } = posOf(sourceFile, node);
    violations.push({ rule, file, line, column, symbol, message });
  };

  // Detect intra- and cross-file helper functions classifying turn prefixes or
  // extracting delivery/source fields (including literal bracket subscripts).
  const prefixWrapperFunctions = new Map<string, string>();
  const deliveryWrapperFunctions = new Map<string, { file: string; field: string }>();
  const sourceWrapperFunctions = new Map<string, { file: string; field: string }>();
  const findFieldRead = (expr: ts.Node, fieldSet: ReadonlySet<string>): string | undefined => {
    let hit: string | undefined;
    const walkExpr = (child: ts.Node) => {
      if (hit || ts.isFunctionLike(child)) return;
      const member = accessedMemberName(child);
      if (member && fieldSet.has(member)) {
        hit = member;
        return;
      }
      ts.forEachChild(child, walkExpr);
    };
    walkExpr(expr);
    return hit;
  };
  const containsPrefixCheck = (expr: ts.Node): boolean => {
    let found = false;
    const walkExpr = (child: ts.Node) => {
      if (ts.isFunctionLike(child)) return;
      if (ts.isStringLiteralLike(child) && TURN_PREFIX_LITERALS.some(p => child.text === p)) {
        if (child.parent && ts.isCallExpression(child.parent)
          && ts.isPropertyAccessExpression(child.parent.expression)
          && PREFIX_METHODS.has(child.parent.expression.name.text)) {
          found = true;
        }
      } else if (ts.isRegularExpressionLiteral(child) && isRegexPrefixLiteral(child.text)) {
        found = true;
      }
      if (!found) ts.forEachChild(child, walkExpr);
    };
    walkExpr(expr);
    return found;
  };
  for (const rel of fileNames) {
    const sf = program.getSourceFile(join(rootDir, rel));
    if (!sf) continue;
    const visitWrapper = (node: ts.Node) => {
      if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && node.body) {
        const fnName = ts.isFunctionDeclaration(node)
          ? node.name?.text
          : ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
            ? node.parent.name.text
            : undefined;
        if (fnName && fnName.length >= 3 && !new Set(['send', 'message', 'parse']).has(fnName)) {
          const returnsExpr = (predicate: (expr: ts.Node) => unknown): unknown => {
            if (!ts.isBlock(node.body!)) return predicate(node.body!);
            let result: unknown;
            const scanReturns = (stmt: ts.Node) => {
              if (result || ts.isFunctionLike(stmt)) return;
              if (ts.isReturnStatement(stmt) && stmt.expression) {
                result = predicate(stmt.expression);
                return;
              }
              ts.forEachChild(stmt, scanReturns);
            };
            scanReturns(node.body);
            return result;
          };
          const smallBody = ts.isBlock(node.body) ? node.body.statements.length <= 2 : true;
          if (smallBody) {
            if (fnName.length >= 4 && returnsExpr(containsPrefixCheck)) {
              prefixWrapperFunctions.set(fnName, rel);
            }
            const deliveryHit = returnsExpr(expr => findFieldRead(expr, DELIVERY_FIELDS)) as string | undefined;
            if (deliveryHit && (ORDINARY_DECISION_FILES.has(rel) || rel.startsWith('src/utils/'))) {
              deliveryWrapperFunctions.set(fnName, { file: rel, field: deliveryHit });
            }
            const sourceHit = returnsExpr(expr => findFieldRead(expr, SOURCE_CLASSIFICATION_FIELDS)) as string | undefined;
            if (sourceHit && (ORDINARY_DECISION_FILES.has(rel) || rel.startsWith('src/utils/'))) {
              sourceWrapperFunctions.set(fnName, { file: rel, field: sourceHit });
            }
          }
        }
      }
      ts.forEachChild(node, visitWrapper);
    };
    visitWrapper(sf);
  }

  for (const rel of fileNames) {
    const sf = program.getSourceFile(join(rootDir, rel));
    if (!sf) {
      violations.push({ rule: 'P5', file: rel, line: 1, column: 1, symbol: rel, message: 'Failed to parse source file' });
      continue;
    }

    const parseDiags = (sf as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics ?? [];
    for (const diag of parseDiags) {
      const { line, character } = sf.getLineAndCharacterOfPosition(diag.start ?? 0);
      violations.push({
        rule: 'P5',
        file: rel,
        line: line + 1,
        column: character + 1,
        symbol: `TS${diag.code}`,
        message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
      });
    }

    if (rel.includes('session-service-turn')) {
      emit('P2', rel, sf, sf, 'session-service-turn', 'Forbidden dual-track module name session-service-turn');
    }

    const isOrdinary = ORDINARY_DECISION_FILES.has(rel);
    const isNoDeliveryAuth = SCOPE_AND_QUEUE_NO_DELIVERY_AUTH.has(rel);
    const isLegacyCompat = LEGACY_COMPAT_MODULES.has(rel);
    const isScopePureModule = rel === 'src/core/schedule-session-scope.ts';
    const isQuotaStore = rel === 'src/services/schedule-authority-store.ts' || rel === 'src/core/scheduler.ts';
    const isWorkerOrDaemon = WORKER_AND_DAEMON_SORT_FILES.has(rel);

    const localSourceAliases = new Set<string>();
    const localDeliveryAliases = new Set<string>();
    const symbolAssignments = new Map<ts.Symbol, ts.Expression[]>();
    const resolveSymbol = (expr: ts.Expression): ts.Symbol | undefined => {
      let sym = checker.getSymbolAtLocation(expr);
      if (sym && (sym.flags & ts.SymbolFlags.Alias)) {
        sym = checker.getAliasedSymbol(sym);
      }
      return sym;
    };
    if (isQuotaStore || isWorkerOrDaemon || isOrdinary) {
      const collectAssignments = (n: ts.Node) => {
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
          const sym = resolveSymbol(n.left);
          if (sym) {
            const list = symbolAssignments.get(sym);
            if (list) list.push(n.right);
            else symbolAssignments.set(sym, [n.right]);
          }
        }
        ts.forEachChild(n, collectAssignments);
      };
      collectAssignments(sf);
    }
    const resolveFilteredCollection = (
      expr: ts.Expression,
      seen = new Set<ts.Symbol>(),
    ): string | undefined => {
      const u = unwrapExpr(expr);
      if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === 'filter') {
        const text = u.getText(sf);
        if (/(?:task|turn|owner|service|sender)/i.test(text)) return text;
      }
      if (ts.isIdentifier(u)) {
        const sym = resolveSymbol(u);
        if (!sym || seen.has(sym)) return undefined;
        seen.add(sym);
        for (const decl of sym.declarations ?? []) {
          if (ts.isVariableDeclaration(decl) && decl.initializer) {
            const hit = resolveFilteredCollection(decl.initializer, seen);
            if (hit) return hit;
          }
        }
        for (const assigned of symbolAssignments.get(sym) ?? []) {
          const hit = resolveFilteredCollection(assigned, seen);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const resolveFilterCountExpr = (
      expr: ts.Expression,
      seen = new Set<ts.Symbol>(),
    ): string | undefined => {
      const u = unwrapExpr(expr);
      const text = u.getText(sf);
      if (isFilterLengthText(text)) return text;
      if (
        (ts.isPropertyAccessExpression(u) && u.name.text === 'length')
        || (ts.isElementAccessExpression(u) && ts.isStringLiteralLike(u.argumentExpression) && u.argumentExpression.text === 'length')
      ) {
        const collection = resolveFilteredCollection(u.expression, new Set(seen));
        if (collection) return `${collection}.length`;
      }
      if (ts.isIdentifier(u)) {
        const sym = resolveSymbol(u);
        if (sym && !seen.has(sym)) {
          seen.add(sym);
          for (const decl of sym.declarations ?? []) {
            if (ts.isVariableDeclaration(decl) && decl.initializer) {
              const hit = resolveFilterCountExpr(decl.initializer, seen);
              if (hit) return hit;
            }
            if (ts.isBindingElement(decl)
              && ts.isObjectBindingPattern(decl.parent)
              && ts.isVariableDeclaration(decl.parent.parent)
              && decl.parent.parent.initializer) {
              const propName = decl.propertyName
                ? (ts.isIdentifier(decl.propertyName)
                  ? decl.propertyName.text
                  : ts.isStringLiteralLike(decl.propertyName)
                    ? decl.propertyName.text
                    : undefined)
                : (ts.isIdentifier(decl.name) ? decl.name.text : undefined);
              if (propName === 'length') {
                const collection = resolveFilteredCollection(decl.parent.parent.initializer, new Set(seen));
                if (collection) return `${collection}.length`;
              }
            }
          }
          for (const assigned of symbolAssignments.get(sym) ?? []) {
            const hit = resolveFilterCountExpr(assigned, seen);
            if (hit) return hit;
          }
        }
      }
      if (ts.isBinaryExpression(u)) {
        return resolveFilterCountExpr(u.left, seen) ?? resolveFilterCountExpr(u.right, seen);
      }
      if (ts.isConditionalExpression(u)) {
        return resolveFilterCountExpr(u.whenTrue, seen) ?? resolveFilterCountExpr(u.whenFalse, seen);
      }
      return undefined;
    };

    const visit = (node: ts.Node) => {
      // Collect exported required entrypoints & track destructured aliases
      if (ts.isVariableDeclaration(node)) {
        if (ts.isIdentifier(node.name)) {
          const key = `${rel}:${node.name.text}`;
          if (requiredEntrypoints.some(e => `${e.file}:${e.symbol}` === key)) {
            foundEntrypoints.add(key);
          }
        } else if (isOrdinary && node.initializer && ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const propName = el.propertyName && ts.isIdentifier(el.propertyName)
              ? el.propertyName.text
              : ts.isIdentifier(el.name) ? el.name.text : undefined;
            const localName = ts.isIdentifier(el.name) ? el.name.text : undefined;
            if (propName && localName && SOURCE_CLASSIFICATION_FIELDS.has(propName)) {
              localSourceAliases.add(localName);
              emit('P3', rel, sf, el, propName, `Ordinary decision module destructures source field '${propName}'`);
            }
            if (isNoDeliveryAuth && propName && localName && DELIVERY_FIELDS.has(propName)) {
              localDeliveryAliases.add(localName);
              emit('P4', rel, sf, el, propName, `Auth/scope/queue module destructures delivery field '${propName}'`);
            }
          }
        }
      }
      if (ts.isFunctionDeclaration(node) && node.name) {
        const key = `${rel}:${node.name.text}`;
        if (requiredEntrypoints.some(e => `${e.file}:${e.symbol}` === key)) {
          foundEntrypoints.add(key);
        }
      }

      // P1: forbidden imports in ordinary modules (and session-service-turn anywhere)
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const spec = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
          ? node.moduleSpecifier.text
          : undefined;
        if (spec) {
          if (spec.includes('session-service-turn')) {
            emit('P2', rel, sf, node, 'session-service-turn', `Forbidden import/re-export of '${spec}'`);
          }
          if (isOrdinary) {
            for (const banned of FORBIDDEN_ORDINARY_IMPORT_PATTERNS) {
              if (spec.includes(banned)) {
                emit('P1', rel, sf, node, banned, `Ordinary decision module imports forbidden module '${spec}'`);
              }
            }
          }
        }
      }

      // P1: scope pure module must not take `any` or whole DaemonSession/Session rows
      if (isScopePureModule && ts.isParameter(node) && node.type) {
        if (node.type.kind === ts.SyntaxKind.AnyKeyword) {
          emit('P1', rel, sf, node, 'any', 'Pure scope module parameter must not use `any`');
        } else if (ts.isTypeReferenceNode(node.type) && ts.isIdentifier(node.type.typeName)) {
          const typeName = node.type.typeName.text;
          if (typeName === 'DaemonSession' || typeName === 'Session') {
            emit('P1', rel, sf, node, typeName, `Pure scope module must not accept whole '${typeName}' row`);
          }
        }
      }

      // P2: deleted semantic identifiers anywhere in src/**
      if (ts.isIdentifier(node) && DELETED_SEMANTIC_IDENTIFIERS.has(node.text)) {
        emit('P2', rel, sf, node, node.text, `Deleted legacy identifier '${node.text}' must not reappear`);
      }

      // P2: tiered error codes only in compat decoder / explicit §5 endpoint (not in unreferenced legacy modules either)
      if (ts.isStringLiteralLike(node) && TIERED_ERROR_CODES.has(node.text)) {
        if (!isLegacyCompat) {
          const parentSym = ts.isArrayLiteralExpression(node.parent)
            && ts.isNewExpression(node.parent.parent)
            && ts.isVariableDeclaration(node.parent.parent.parent)
            && ts.isIdentifier(node.parent.parent.parent.name)
            ? node.parent.parent.parent.name.text
            : node.text;
          emit('P2', rel, sf, node, parentSym, `Tiered error code '${node.text}' is forbidden outside compat decoder`);
        }
      }

      // P2: forbid service/per-turn/per-owner count quotas (including renamed caps) in creation/store paths
      if (isQuotaStore && ts.isIdentifier(node)
        && (/^(?:maxTasksPerTurn|maxTasksPerOwner|serviceTaskLimit|perTurnTaskCap)$/i.test(node.text)
          || /(?:perTurn|perOwner|perService|serviceTask|turnTask|ownerTask|taskQuota|turnQuota|serviceQuota|ownerQuota|taskCap|turnCap|serviceCap)/i.test(node.text))) {
        emit('P2', rel, sf, node, node.text, `Quota identifier '${node.text}' is forbidden in schedule store/scheduler`);
      }
      if (isQuotaStore && ts.isStringLiteralLike(node) && /SELECT\s+COUNT\s*\(/i.test(node.text) && /(?:owner|turn_id|service|kind)/i.test(node.text)) {
        emit('P2', rel, sf, node, 'conditional-count-sql', `Conditional quota COUNT SQL is forbidden in '${rel}'`);
      }
      if (isQuotaStore && ts.isBinaryExpression(node)
        && (node.operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken
          || node.operatorToken.kind === ts.SyntaxKind.GreaterThanToken
          || node.operatorToken.kind === ts.SyntaxKind.LessThanEqualsToken
          || node.operatorToken.kind === ts.SyntaxKind.LessThanToken)) {
        const isGreaterOp = node.operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken
          || node.operatorToken.kind === ts.SyntaxKind.GreaterThanToken;
        const leftHit = resolveFilterCountExpr(node.left);
        const rightHit = resolveFilterCountExpr(node.right);
        const isEmptinessCheck = (leftHit && !rightHit && (
          (node.operatorToken.kind === ts.SyntaxKind.GreaterThanToken && isZeroLiteral(node.right))
          || (node.operatorToken.kind === ts.SyntaxKind.LessThanEqualsToken && isZeroLiteral(node.right))
        )) || (rightHit && !leftHit && (
          (node.operatorToken.kind === ts.SyntaxKind.LessThanToken && isZeroLiteral(node.left))
          || (node.operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken && isZeroLiteral(node.left))
        ));
        if ((leftHit && isGreaterOp && !isEmptinessCheck)
          || (rightHit && !isGreaterOp && !isEmptinessCheck)) {
          const matchedText = leftHit ?? rightHit!;
          emit('P2', rel, sf, node, 'task-count-cap', `Task-count cap comparison '${matchedText}' is forbidden in '${rel}'`);
        }
      }

      // P3: inside worker/daemon/cli/worker-pool, forbid sorting queue items by source classification fields
      // (both inline callbacks and named comparator functions passed to .sort(cmp)).
      if (isWorkerOrDaemon) {
        const member = accessedMemberName(node);
        if (member && SOURCE_CLASSIFICATION_FIELDS.has(member) && isInFunctionCallNamed(node, new Set(['sort']))) {
          emit('P3', rel, sf, node, member, `Runtime entrypoint '${rel}' sorts by source field '${member}'`);
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === 'sort' && node.arguments.length >= 1) {
          const arg0 = unwrapExpr(node.arguments[0]!);
          if (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) {
            const hit = callbackWrapsFieldTouchingCall(arg0, SOURCE_CLASSIFICATION_FIELDS, symbolAssignments);
            if (hit) {
              emit('P3', rel, sf, node, hit, `Runtime entrypoint '${rel}' sorts via wrapper callback calling comparator touching source field '${hit}'`);
            }
          } else {
            const cmpFn = resolveCalleeFunction(arg0, undefined, symbolAssignments);
            const hit = cmpFn ? functionTouchesField(cmpFn, SOURCE_CLASSIFICATION_FIELDS, 0, new Set(), symbolAssignments) : undefined;
            if (hit) {
              emit('P3', rel, sf, node, hit, `Runtime entrypoint '${rel}' sorts via named comparator touching source field '${hit}'`);
            }
          }
        }
      }

      // P3: inside ordinary decision modules, forbid branching on source classification fields, prefix checks, wrapper calls, or sorting by isBot
      if (isOrdinary) {
        const member = accessedMemberName(node);
        if (member && SOURCE_CLASSIFICATION_FIELDS.has(member)) {
          if (isInsideCondition(node) || isInFunctionCallNamed(node, new Set(['sort', 'filter', 'find']))) {
            emit('P3', rel, sf, node, member, `Ordinary decision branches/sorts on source field '${member}'`);
          }
        }
        if (ts.isIdentifier(node) && localSourceAliases.has(node.text) && isInsideCondition(node)) {
          emit('P3', rel, sf, node, node.text, `Ordinary decision branches on aliased source field '${node.text}'`);
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
          && sourceWrapperFunctions.has(node.expression.text)) {
          const hit = sourceWrapperFunctions.get(node.expression.text)!;
          if (isInsideCondition(node) || isInFunctionCallNamed(node, new Set(['sort', 'filter', 'find']))) {
            emit('P3', rel, sf, node, hit.field, `Ordinary decision calls source helper '${node.expression.text}' (reads '${hit.field}')`);
          }
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && PREFIX_METHODS.has(node.expression.name.text)) {
          const arg0 = node.arguments[0];
          if (arg0 && ts.isStringLiteralLike(arg0) && TURN_PREFIX_LITERALS.includes(arg0.text)) {
            emit('P3', rel, sf, node, arg0.text, `Ordinary decision classifies turn prefix '${arg0.text}' via .${node.expression.name.text}()`);
          }
        }
        if (ts.isRegularExpressionLiteral(node) && isRegexPrefixLiteral(node.text)) {
          emit('P3', rel, sf, node, 'turn-prefix-regex', `Ordinary decision uses turn-prefix regex ${node.text}`);
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
          && prefixWrapperFunctions.has(node.expression.text)
          && prefixWrapperFunctions.get(node.expression.text) !== rel) {
          emit('P3', rel, sf, node, node.expression.text, `Ordinary decision calls prefix-classification wrapper '${node.expression.text}'`);
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && (node.expression.name.text === 'sort' || node.expression.name.text === 'filter' || node.expression.name.text === 'find')
          && node.arguments.length >= 1) {
          const arg0 = unwrapExpr(node.arguments[0]!);
          if (ts.isArrowFunction(arg0) || ts.isFunctionExpression(arg0)) {
            const hit = callbackWrapsFieldTouchingCall(arg0, SOURCE_CLASSIFICATION_FIELDS, symbolAssignments);
            if (hit) {
              emit('P3', rel, sf, node, hit, `Ordinary decision passes wrapper callback calling helper touching source field '${hit}'`);
            }
          } else {
            const cmpFn = resolveCalleeFunction(arg0, undefined, symbolAssignments);
            const hit = cmpFn ? functionTouchesField(cmpFn, SOURCE_CLASSIFICATION_FIELDS, 0, new Set(), symbolAssignments) : undefined;
            if (hit) {
              emit('P3', rel, sf, node, hit, `Ordinary decision passes named callback touching source field '${hit}'`);
            }
          }
        }
        // Early return on missing messageId inside scope/queue decision modules
        if (isNoDeliveryAuth && ts.isIfStatement(node)) {
          const condText = node.expression.getText(sf);
          if (/^!\s*(?:[A-Za-z_$][\w$]*\.)?messageId$/.test(condText)
            && (ts.isReturnStatement(node.thenStatement)
              || (ts.isBlock(node.thenStatement) && node.thenStatement.statements.some(s => ts.isReturnStatement(s))))) {
            emit('P3', rel, sf, node, 'missing-messageId-guard', 'Auth/scope/queue decision must not reject/return early on missing messageId');
          }
        }
      }

      // P4: inside auth/scope/queue/hold/budget/follow-active modules, forbid branching on delivery attributes
      if (isNoDeliveryAuth) {
        const member = accessedMemberName(node);
        if (member && DELIVERY_FIELDS.has(member)) {
          if (isInsideCondition(node) || isInFunctionCallNamed(node, new Set(['filter', 'find', 'sort']))) {
            emit('P4', rel, sf, node, member, `Auth/scope/queue module branches on delivery field '${member}'`);
          }
        }
        if (ts.isIdentifier(node) && localDeliveryAliases.has(node.text) && isInsideCondition(node)) {
          emit('P4', rel, sf, node, node.text, `Auth/scope/queue module branches on aliased delivery field '${node.text}'`);
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)
          && deliveryWrapperFunctions.has(node.expression.text)) {
          const hit = deliveryWrapperFunctions.get(node.expression.text)!;
          if (isInsideCondition(node) || isInFunctionCallNamed(node, new Set(['filter', 'find', 'sort']))) {
            emit('P4', rel, sf, node, hit.field, `Auth/scope/queue module calls delivery helper '${node.expression.text}' (reads '${hit.field}')`);
          }
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && (node.expression.name.text === 'sort' || node.expression.name.text === 'filter' || node.expression.name.text === 'find')
          && node.arguments.length >= 1) {
          const arg0 = unwrapExpr(node.arguments[0]!);
          if (!ts.isArrowFunction(arg0) && !ts.isFunctionExpression(arg0)) {
            const cmpFn = resolveCalleeFunction(arg0);
            const hit = cmpFn ? functionTouchesField(cmpFn, DELIVERY_FIELDS) : undefined;
            if (hit) {
              emit('P4', rel, sf, node, hit, `Auth/scope/queue module passes named callback touching delivery field '${hit}'`);
            }
          }
        }
      }

      // P5: forbid commitDelegated resurrection
      if (rel === 'src/services/schedule-authority-store.ts'
        && (ts.isIdentifier(node) && node.text === 'commitDelegated')) {
        emit('P5', rel, sf, node, 'commitDelegated', 'Deleted commitDelegated write chain must not reappear');
      }

      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  for (const ep of requiredEntrypoints) {
    const key = `${ep.file}:${ep.symbol}`;
    if (!foundEntrypoints.has(key)) {
      const sf = program.getSourceFile(join(rootDir, ep.file));
      violations.push({
        rule: 'P5',
        file: ep.file,
        line: 1,
        column: 1,
        symbol: ep.symbol,
        message: sf
          ? `Required entrypoint '${ep.symbol}' is missing from ${ep.file}`
          : `Required file '${ep.file}' is missing`,
      });
    }
  }

  if (options.enforceRepoWiring) {
    const dashboardIpc = options.files.get('src/core/dashboard-ipc-server.ts') ?? '';
    for (const routeConst of ['SCHEDULE_DELEGATED_ADD_ROUTE', 'SCHEDULE_MANAGED_MUTATE_ROUTE', 'SCHEDULE_LIST_ROUTE']) {
      if (!dashboardIpc.includes(`pathname === ${routeConst}`)) {
        violations.push({
          rule: 'P5',
          file: 'src/core/dashboard-ipc-server.ts',
          line: 1,
          column: 1,
          symbol: routeConst,
          message: `Exact-match auth gate missing for ${routeConst}`,
        });
      }
    }
    const daemonSrc = options.files.get('src/daemon.ts') ?? '';
    if (!daemonSrc.includes('activeExecution(lockedTarget)')) {
      violations.push({
        rule: 'P5',
        file: 'src/daemon.ts',
        line: 1,
        column: 1,
        symbol: 'activeExecution',
        message: 'Router busy append must evaluate activeExecution(lockedTarget)',
      });
    }
    for (const routeConst of ['SCHEDULE_LIST_ROUTE', 'SCHEDULE_DELEGATED_ADD_ROUTE', 'SCHEDULE_MANAGED_MUTATE_ROUTE']) {
      if (!daemonSrc.includes(`ipcRoute('POST', ${routeConst}`)) {
        violations.push({
          rule: 'P5',
          file: 'src/daemon.ts',
          line: 1,
          column: 1,
          symbol: routeConst,
          message: `daemon.ts must register ipcRoute('POST', ${routeConst})`,
        });
      }
    }
    const cliSrc = options.files.get('src/cli.ts') ?? '';
    if (!cliSrc.trim()) {
      violations.push({
        rule: 'P5',
        file: 'src/cli.ts',
        line: 1,
        column: 1,
        symbol: 'cli-empty',
        message: 'src/cli.ts must not be empty',
      });
    } else {
      for (const routeConst of ['SCHEDULE_DELEGATED_ADD_ROUTE', 'SCHEDULE_MANAGED_MUTATE_ROUTE', 'SCHEDULE_LIST_ROUTE']) {
        if (!cliSrc.includes(routeConst)) {
          violations.push({
            rule: 'P5',
            file: 'src/cli.ts',
            line: 1,
            column: 1,
            symbol: routeConst,
            message: `src/cli.ts must route schedule commands through ${routeConst}`,
          });
        }
      }
    }
    const workerSrc = options.files.get('src/worker.ts') ?? '';
    if (!workerSrc.includes('coalescePendingScheduledInputs(')) {
      violations.push({
        rule: 'P5',
        file: 'src/worker.ts',
        line: 1,
        column: 1,
        symbol: 'coalescePendingScheduledInputs',
        message: 'src/worker.ts must wire coalescePendingScheduledInputs',
      });
    }
    const workerPoolSrc = options.files.get('src/core/worker-pool.ts') ?? '';
    if (!workerPoolSrc.includes('recordAcceptedSessionActivity(')) {
      violations.push({
        rule: 'P5',
        file: 'src/core/worker-pool.ts',
        line: 1,
        column: 1,
        symbol: 'recordAcceptedSessionActivity',
        message: 'src/core/worker-pool.ts must record accepted session activity',
      });
    }
    for (const fn of ['assertCreateScope', 'assertTaskScope', 'assertUpdateScope', 'requireSessionAuthority', 'assertSessionCurrent']) {
      if (!daemonSrc.includes(`${fn}(`)) {
        violations.push({
          rule: 'P5',
          file: 'src/daemon.ts',
          line: 1,
          column: 1,
          symbol: fn,
          message: `daemon.ts schedule handlers must call ${fn}`,
        });
      }
    }
  }

  const staleAllowlist = allowlist.filter((_, idx) => !matchedAllowlist.has(idx));
  return { violations, staleAllowlist };
}

function loadRepoSources(): Map<string, string> {
  const files = new Map<string, string>();
  for (const rel of walkSrcFiles(REPO_ROOT)) {
    files.set(rel, readFileSync(join(REPO_ROOT, rel), 'utf8'));
  }
  return files;
}

describe('single-turn human parity AST guard (P1-P5)', () => {
  it('scans all production src/** files with zero P1-P5 violations and zero stale allowlist entries', () => {
    const files = loadRepoSources();
    expect(files.size).toBeGreaterThan(200);
    const { violations, staleAllowlist } = scanSourceProject({
      files,
      rootDir: REPO_ROOT,
      enforceRepoWiring: true,
    });
    expect(violations).toEqual([]);
    expect(staleAllowlist).toEqual([]);
  }, 60_000);

  describe('guard self-tests on in-memory source fixtures', () => {
    const baseFiles = (overrides: Record<string, string>): Map<string, string> => new Map(Object.entries({
      'src/core/dispatch-user-delegation.ts': [
        "export const SCHEDULE_DELEGATED_ADD_ROUTE = '/api/schedule/delegated-add';",
        "export const SCHEDULE_MANAGED_MUTATE_ROUTE = '/api/schedule/managed-mutate';",
        "export const SCHEDULE_LIST_ROUTE = '/api/schedule/list';",
      ].join('\n'),
      'src/core/session-authority.ts': [
        'export function requireSessionAuthority(x: { sessionId: string }) { return x; }',
        'export function assertSessionCurrent(x: { sessionId: string }) { return x; }',
        'export function activeExecution(x: { phase: string }) { return x.phase === "running"; }',
      ].join('\n'),
      'src/core/schedule-session-scope.ts': [
        'export function assertCreateScope(s: { chatId: string }, t: { chatId: string }) { return s.chatId === t.chatId; }',
        'export function assertTaskScope(s: { chatId: string }, t: { chatId: string }) { return s.chatId === t.chatId; }',
        'export function assertUpdateScope(s: { chatId: string }, t: { chatId: string }) { return s.chatId === t.chatId; }',
      ].join('\n'),
      ...overrides,
    }));

    it('rejects forbidden aliased import of provenance module in an ordinary decision module', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/core/trusted-session-controller.ts':
            "import { resolveCurrentTurnProvenance as pick } from './current-turn-provenance.js'; export const f = pick;",
        }),
        allowlist: [],
      });
      expect(violations.some(v => v.rule === 'P1' && v.symbol === 'current-turn-provenance')).toBe(true);
    });

    it('rejects destructuring senderType or branching on caller.senderType', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/core/trusted-session-controller.ts':
            "export function q(caller: { senderType?: string }) { const { senderType } = caller; return senderType === 'user'; }",
        }),
        allowlist: [],
      });
      expect(violations.some(v => v.rule === 'P3' && v.symbol === 'senderType')).toBe(true);
    });

    it('rejects cross-file prefix classification wrapper called from an ordinary module', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/core/helper-prefix.ts': "export function isHumanId(id: string) { return id.startsWith('om_'); }",
          'src/core/self-continue-budget.ts':
            "import { isHumanId } from './helper-prefix.js'; export function ok(id: string) { return isHumanId(id); }",
        }),
        allowlist: [],
      });
      expect(violations.some(v => v.rule === 'P3' && v.symbol === 'isHumanId')).toBe(true);
    });

    it('rejects board-based priority and direct prefix checks even with delivery exceptions', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/core/ordinary-im-turn.ts': "export function isDecisionBoardTurnId(id: string) { return id.startsWith('board:'); }",
          'src/utils/pending-input-queue.ts': [
            "import { isDecisionBoardTurnId } from '../core/ordinary-im-turn.js';",
            "export function priority(id: string) { return isDecisionBoardTurnId(id); }",
            "export function mergeQueuedCliInput(id: string) { return id.startsWith('board:'); }",
          ].join('\n'),
        }),
      });
      expect(violations.filter(v => v.rule === 'P3').map(v => v.symbol)).toEqual(
        expect.arrayContaining(['isDecisionBoardTurnId', 'board:']),
      );
    });

    it('rejects regex prefix classification inside an ordinary module', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/core/turn-reply-card.ts': 'export function ok(id: string) { return /^om_/.test(id); }',
        }),
        allowlist: [],
      });
      expect(violations.some(v => v.rule === 'P3' && v.symbol === 'turn-prefix-regex')).toBe(true);
    });

    it('rejects early return on missing messageId in scope/queue decision module', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/utils/pending-input-queue.ts':
            'export function enqueue(input: { messageId?: string }) { if (!input.messageId) return false; return true; }',
        }),
        allowlist: [],
      });
      expect(violations.some(v => v.rule === 'P3' && v.symbol === 'missing-messageId-guard')).toBe(true);
    });

    it('rejects sorting queue items by isBot', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/utils/pending-input-queue.ts':
            'export function order(items: Array<{ isBot?: boolean }>) { return items.sort((a, b) => Number(a.isBot) - Number(b.isBot)); }',
        }),
        allowlist: [],
      });
      expect(violations.some(v => v.rule === 'P3' && v.symbol === 'isBot')).toBe(true);
    });

    it('rejects skipping prepare when silent in prewrite-batch', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/utils/prewrite-batch.ts':
            'export function prepare(item: { silent?: boolean }) { if (item.silent) return null; return item; }',
        }),
        allowlist: [],
      });
      expect(violations.some(v => v.rule === 'P4' && v.symbol === 'silent')).toBe(true);
    });

    it('rejects renamed service quota and resurrected session-service-turn', () => {
      const { violations } = scanSourceProject({
        files: baseFiles({
          'src/services/schedule-authority-store.ts':
            'export const serviceTaskQuota = 20; export const sql = "SELECT COUNT(*) FROM tasks WHERE owner_id = ?";',
          'src/core/session-service-turn.ts': 'export const bad = true;',
        }),
        allowlist: [],
      });
      expect(violations.some(v => v.rule === 'P2' && v.symbol === 'serviceTaskQuota')).toBe(true);
      expect(violations.some(v => v.rule === 'P2' && v.symbol === 'conditional-count-sql')).toBe(true);
      expect(violations.some(v => v.rule === 'P2' && v.symbol === 'session-service-turn')).toBe(true);
    });

    it('rejects missing required entrypoint and stale allowlist entry', () => {
      const files = baseFiles({});
      files.set('src/core/dispatch-user-delegation.ts', "export const SCHEDULE_DELEGATED_ADD_ROUTE = '/api/schedule/delegated-add';");
      const { violations, staleAllowlist } = scanSourceProject({
        files,
        allowlist: [{
          file: 'src/core/never-hit.ts',
          rule: 'P2',
          symbol: 'missing',
          reason: 'stale test entry',
        }],
      });
      expect(violations.some(v => v.rule === 'P5' && v.symbol === 'SCHEDULE_LIST_ROUTE')).toBe(true);
      expect(staleAllowlist).toHaveLength(1);
    });

    it('catches all five previously escaping mutations (empty CLI, worker sender sort, queue senderType, helper+subscript silent guard, renamed task cap)', () => {
      // 1. Emptied CLI file
      const emptyCli = scanSourceProject({
        files: baseFiles({
          'src/cli.ts': '',
          'src/core/dashboard-ipc-server.ts': 'pathname === SCHEDULE_DELEGATED_ADD_ROUTE; pathname === SCHEDULE_MANAGED_MUTATE_ROUTE; pathname === SCHEDULE_LIST_ROUTE;',
          'src/daemon.ts': "activeExecution(lockedTarget); ipcRoute('POST', SCHEDULE_LIST_ROUTE); ipcRoute('POST', SCHEDULE_DELEGATED_ADD_ROUTE); ipcRoute('POST', SCHEDULE_MANAGED_MUTATE_ROUTE); assertCreateScope(); assertTaskScope(); assertUpdateScope(); requireSessionAuthority(); assertSessionCurrent();",
          'src/worker.ts': 'coalescePendingScheduledInputs();',
          'src/core/worker-pool.ts': 'recordAcceptedSessionActivity();',
        }),
        allowlist: [],
        enforceRepoWiring: true,
      });
      expect(emptyCli.violations.some(v => v.rule === 'P5' && v.file === 'src/cli.ts')).toBe(true);

      // 2. Worker sorts queue items by senderType
      const workerSort = scanSourceProject({
        files: baseFiles({
          'src/worker.ts': "export function q(items: Array<{ senderType?: string }>) { return items.sort((a, b) => (a.senderType === 'user' ? -1 : 1)); }",
        }),
        allowlist: [],
      });
      expect(workerSort.violations.some(v => v.rule === 'P3' && v.file === 'src/worker.ts' && v.symbol === 'senderType')).toBe(true);

      // 3. Queue module adds another senderType check (no allowlist escape)
      const queueSender = scanSourceProject({
        files: baseFiles({
          'src/utils/pending-input-queue.ts': "export function allow(item: { trustedCaller?: { senderType?: string } }) { return item.trustedCaller?.senderType === 'bot'; }",
        }),
        allowlist: PRODUCTION_ALLOWLIST,
      });
      expect(queueSender.violations.some(v => v.rule === 'P3' && v.file === 'src/utils/pending-input-queue.ts' && v.symbol === 'senderType')).toBe(true);

      // 4. Prepare skips via helper + literal bracket subscript reading `silent`
      const helperSubscript = scanSourceProject({
        files: baseFiles({
          'src/utils/prewrite-batch.ts': [
            "function isQuietFlag(x: Record<string, unknown>) { return Boolean(x['silent']); }",
            'export function prepare(item: Record<string, unknown>) { if (isQuietFlag(item)) return null; return item; }',
          ].join('\n'),
        }),
        allowlist: [],
      });
      expect(helperSubscript.violations.some(v => v.rule === 'P4' && v.file === 'src/utils/prewrite-batch.ts' && v.symbol === 'silent')).toBe(true);

      // 5. Scheduler adds renamed count cap
      const renamedCap = scanSourceProject({
        files: baseFiles({
          'src/core/scheduler.ts': 'export function add(tasks: Array<{ owner?: string }>, owner: string) { const limitByOwner = 20; if (tasks.filter(t => t.owner === owner).length >= limitByOwner) throw new Error("cap"); }',
        }),
        allowlist: [],
      });
      expect(renamedCap.violations.some(v => v.rule === 'P2' && v.file === 'src/core/scheduler.ts')).toBe(true);
    });

    it('catches named sort comparators and intermediate count-cap variables (r2 equivalent mutations)', () => {
      const namedComparator = scanSourceProject({
        files: baseFiles({
          'src/worker.ts': 'function cmpQ(a: any, b: any) { return a.senderType === "user" ? -1 : 1; } export function orderQ(items: any[]) { return items.sort(cmpQ); }',
        }),
        allowlist: [],
      });
      expect(namedComparator.violations.some(v => v.rule === 'P3' && v.file === 'src/worker.ts' && v.symbol === 'senderType')).toBe(true);

      const tempVarCap = scanSourceProject({
        files: baseFiles({
          'src/core/scheduler.ts': 'export function addQ(tasks: Array<{ owner?: string }>, owner: string) { const n = tasks.filter(t => t.owner === owner).length; if (n >= 20) throw new Error("cap"); }',
        }),
        allowlist: [],
      });
      expect(tempVarCap.violations.some(v => v.rule === 'P2' && v.file === 'src/core/scheduler.ts' && v.symbol === 'task-count-cap')).toBe(true);

      const flippedTempVarCap = scanSourceProject({
        files: baseFiles({
          'src/core/scheduler.ts': 'export function addQ(tasks: Array<{ owner?: string }>, owner: string) { const n = tasks.filter(t => t.owner === owner).length; if (20 <= n) throw new Error("cap"); }',
        }),
        allowlist: [],
      });
      expect(flippedTempVarCap.violations.some(v => v.rule === 'P2' && v.file === 'src/core/scheduler.ts' && v.symbol === 'task-count-cap')).toBe(true);
    });

    it('catches recursive comparator aliases and filtered collection .length without cross-function false positives (r3)', () => {
      const guard3 = scanSourceProject({
        files: baseFiles({
          'src/worker.ts': 'function cmpR3(a: any, b: any) { return a.senderType === "user" ? -1 : 1; } export function orderR3(items: any[]) { const order = cmpR3; return items.sort(order); }',
          'src/core/scheduler.ts': 'export function countR3(tasks: Array<{ owner?: string }>, owner: string) { const mine = tasks.filter(t => t.owner === owner); const n = mine.length; if (n >= 20) throw new Error("cap"); }',
        }),
        allowlist: [],
      });
      expect(guard3.violations.map(v => [v.file, v.rule, v.symbol])).toEqual([
        ['src/core/scheduler.ts', 'P2', 'task-count-cap'],
        ['src/worker.ts', 'P3', 'senderType'],
      ]);

      const guard4 = scanSourceProject({
        files: baseFiles({
          'src/core/scheduler.ts': [
            'export function auditR3(tasks: Array<{ owner?: string }>, owner: string) { const numR3 = tasks.filter(t => t.owner === owner).length; return numR3 > 0; }',
            'export function bytesR3(numR3: number) { return numR3 > 1000; }',
          ].join('\n'),
        }),
        allowlist: [],
      });
      expect(guard4.violations).toEqual([]);
    });

    it('catches reassigned comparator variables, arrow wrapper calls, destructured length, and bracket length (r4)', () => {
      const reassignedComparator = scanSourceProject({
        files: baseFiles({
          'src/worker.ts': 'function cmpR3(a: { senderType: string }, b: { senderType: string }) { return a.senderType === "user" ? -1 : 1; } function orderR3(items: Array<{ senderType: string }>) { let order: typeof cmpR3; order = cmpR3; return items.sort(order); }',
        }),
        allowlist: [],
      });
      expect(reassignedComparator.violations.map(v => [v.file, v.rule, v.symbol])).toEqual([
        ['src/worker.ts', 'P3', 'senderType'],
      ]);

      const destructuredLength = scanSourceProject({
        files: baseFiles({
          'src/core/scheduler.ts': 'function countR3(tasks: Array<{ owner: string }>, owner: string) { const mine = tasks.filter(t => t.owner === owner); const { length: n } = mine; if (n >= 20) throw Error("cap"); }',
        }),
        allowlist: [],
      });
      expect(destructuredLength.violations.map(v => [v.file, v.rule, v.symbol])).toEqual([
        ['src/core/scheduler.ts', 'P2', 'task-count-cap'],
      ]);

      const arrowWrapperCall = scanSourceProject({
        files: baseFiles({
          'src/worker.ts': 'function cmpR3(a: { senderType: string }, b: { senderType: string }) { return a.senderType === "user" ? -1 : 1; } function orderR3(items: Array<{ senderType: string }>) { return items.sort((a, b) => cmpR3(a, b)); }',
        }),
        allowlist: [],
      });
      expect(arrowWrapperCall.violations.map(v => [v.file, v.rule, v.symbol])).toEqual([
        ['src/worker.ts', 'P3', 'senderType'],
      ]);

      const bracketLength = scanSourceProject({
        files: baseFiles({
          'src/core/scheduler.ts': 'function countR3(tasks: Array<{ owner: string }>, owner: string) { const mine = tasks.filter(t => t.owner === owner); const n = mine["length"]; if (n >= 20) throw Error("cap"); }',
        }),
        allowlist: [],
      });
      expect(bracketLength.violations.map(v => [v.file, v.rule, v.symbol])).toEqual([
        ['src/core/scheduler.ts', 'P2', 'task-count-cap'],
      ]);
    });

    it('accepts clean refactors, exact turnId equality, delivery chatId format check, and dedicated personal auth module', () => {
      const { violations, staleAllowlist } = scanSourceProject({
        files: baseFiles({
          'src/core/trusted-session-controller.ts':
            'export function sameTurn(renamedA: string, renamedB: string) { return renamedA === renamedB; }',
          'src/core/turn-reply-card.ts':
            "export function isGroupChat(chatId: string) { return chatId.startsWith('oc_'); }",
          'src/core/bytedcli-broker-authority.ts':
            "export function resolveOAuth(caller: { senderType?: string }) { return caller.senderType === 'user'; }",
        }),
        allowlist: [],
      });
      expect(violations).toEqual([]);
      expect(staleAllowlist).toEqual([]);
    });
  });
});
