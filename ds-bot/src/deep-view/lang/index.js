import { checkShownView, VIEW_BYTE_LIMIT } from "../core/index.js";
import { lowerDeepUiLang } from "./lower.js";
import { createStreamParser } from "./parser.js";
const LANG_SOURCE_MAX_CHARS = VIEW_BYTE_LIMIT * 4;
import { literalValue, walkAST } from "./ast.js";
import { mergeStatements, mergePatch, patchRewritesTitle, withTitleStatement } from "./merge.js";
import { parseExpression, parseExpressionChecked } from "./expressions.js";
import { printFormula } from "./formula-print.js";
import { tokenize } from "./lexer.js";
import { lowerDeepUiLang as lowerDeepUiLang2 } from "./lower.js";
import { SKELETON_BARS, SKELETON_MIN_HEIGHT } from "./skeleton.js";
import {
  createStreamParser as createStreamParser2,
  preprocess
} from "./parser.js";
import { autoClose, split } from "./statements.js";
import { T } from "./tokens.js";
const stream = createStreamParser();
let streamCompileCache;
function parseDeepUiLang(source, strict = false) {
  if (strict) return createStreamParser().set(source, true);
  streamCompileCache = void 0;
  return stream.set(source, false);
}
function uniqueProblems(problems) {
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const problem of problems) {
    const key = `${problem.line}: ${problem.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(problem);
  }
  return out;
}
function finalizeCompiled(parse, strict) {
  const lowered = lowerDeepUiLang(parse, !strict);
  const problems = uniqueProblems(lowered.errors);
  const message = problems.map((problem) => `${problem.message} (line ${problem.line})`).join("; ");
  if (lowered.view === void 0) {
    if (strict) return { state: "invalid", error: message === "" ? "no root statement" : message };
    return { state: "partial", title: lowered.title };
  }
  const checked = checkShownView(lowered.title, lowered.view);
  if ("error" in checked) {
    if (strict) return { state: "invalid", error: message === "" ? checked.error : `${message}; ${checked.error}` };
    return { state: "partial", title: lowered.title };
  }
  if (strict) return problems.length > 0 ? { state: "invalid", error: message } : { state: "complete", shown: checked };
  if (problems.length > 0 || lowered.unresolved.length > 0 || lowered.incomplete) {
    return { state: "partial", shown: checked, title: checked.title, skeletons: lowered.skeletons };
  }
  return { state: "complete", shown: checked };
}
function compileDeepUiLang(source, strict) {
  if (source.length > LANG_SOURCE_MAX_CHARS) {
    return strict ? { state: "invalid", error: `Deep View Lang source exceeds limit of ${LANG_SOURCE_MAX_CHARS} characters` } : { state: "partial" };
  }
  if (strict || !stream.stepStreaming) {
    return finalizeCompiled(parseDeepUiLang(source, strict), strict);
  }
  const step = stream.stepStreaming(
    source,
    streamCompileCache ? streamCompileCache.version : -1,
    streamCompileCache ? streamCompileCache.incomplete : false,
    streamCompileCache ? streamCompileCache.pendingKey : "\0"
  );
  if (step.unchanged && streamCompileCache !== void 0) {
    return streamCompileCache.result;
  }
  if (step.unchanged) {
    return finalizeCompiled(stream.set(source, false), false);
  }
  const result = finalizeCompiled(step.parse, false);
  streamCompileCache = step.cacheable ? { version: step.version, incomplete: step.incomplete, pendingKey: step.pendingKey, result } : void 0;
  return result;
}
export {
  LANG_SOURCE_MAX_CHARS,
  SKELETON_BARS,
  SKELETON_MIN_HEIGHT,
  T,
  autoClose,
  compileDeepUiLang,
  createStreamParser2 as createStreamParser,
  literalValue,
  lowerDeepUiLang2 as lowerDeepUiLang,
  mergePatch,
  mergeStatements,
  parseDeepUiLang,
  parseExpression,
  parseExpressionChecked,
  patchRewritesTitle,
  preprocess,
  printFormula,
  split,
  tokenize,
  walkAST,
  withTitleStatement
};
