#!/usr/bin/env node
/**
 * DSAF v0.9.5 — Safe, Bounded Floor Auto-Remediator (`dsaf fix`).
 * Deterministically patches verified Floor defects (`dsaf/no-transition-all`,
 * `dsaf/no-100vw`, `dsaf/no-outline-none-naked`, `dsaf/no-autoplay-unmuted`)
 * while respecting `.dsaf/rules.json` protectedFiles and dry-run previews.
 * Zero external dependencies.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  cleanStyleBlockTextPreservingLines,
  exitAfterStdoutFlush,
  extractRealStyleBlocks,
  findStyleJsxSingleLineStringSpans,
  isDirectCliEntry,
  maskCssUrlsPreservingLines,
  maskRangePreservingLines,
  normalizeJsCssQuoteEscapesPreservingOffsets,
  offsetToLine,
  splitTopLevelCommas,
  stripCommentsPreservingLines,
  stripCssCommentsInTemplatePreservingLines,
} from "./ci-report.mjs";
import {
  DATA_FOCUS_ATTR_GLOBAL_RE,
  DATA_FOCUS_ATTR_RE,
  analyzeTailwindOutline,
  checkTarget,
  collectUiFiles,
  createCascadeLayerComparator,
  createFocusSafetyChecker,
  decodeJsTwEscapesWithMap,
  discoverExternalDsCss,
  extractAtApplyStatements,
  extractClassAttributes,
  extractCssRuleBlocks,
  extractSubjectSelector,
  extractTailwindClassSpans,
  extractVideoTags,
  findAtApplyOutlineRemovals,
  findOutlineRemovals,
  getTwUtilityPart,
  hasVisibleFocusIndicator,
  isHasFocusDescendantOnly,
  isInvisibleTwFocusUtility,
  isTw100vwCore,
  isTwTransitionAllCore,
  isUnmutedAutoplayVideo,
  maskAtApplyDeclsPreservingLines,
  maskAtApplyQuotedStringsPreservingLines,
  maskCssQuotedStringsPreservingLines,
  maskTailwindQuotedContentPreservingLines,
  scanTwTokensWithOffsets,
  scanUiContent,
  splitTailwindVariants,
  splitTwTokenParts,
  stripCssParens,
  stripNotPseudo,
  stripQuotedAttrValues,
} from "./dsaf-hook.mjs";

export const FIX_VERSION = "0.9.5";

const ALLOWED_FIXED_RULES = new Set([
  "dsaf/no-transition-all",
  "dsaf/no-100vw",
  "dsaf/no-outline-none-naked",
  "dsaf/no-autoplay-unmuted",
]);

function findRulesContexts(startDir) {
  const contexts = [];
  const seen = new Set();
  let cur = resolve(startDir || ".");
  while (true) {
    const candidate = join(cur, ".dsaf", "rules.json");
    if (existsSync(candidate) && !seen.has(cur)) {
      seen.add(cur);
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(candidate, "utf8"));
      } catch (err) {
        throw new Error(`Invalid JSON in ${candidate}: ${err.message}`);
      }
      if (parsed && Object.prototype.hasOwnProperty.call(parsed, "protectedFiles")) {
        if (!Array.isArray(parsed.protectedFiles) || parsed.protectedFiles.some((x) => typeof x !== "string")) {
          throw new Error(`Invalid .dsaf/rules.json in ${candidate}: protectedFiles must be an array of strings.`);
        }
      }
      contexts.push({ rootDir: cur, rules: parsed });
    }
    if (existsSync(join(cur, ".git"))) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return contexts;
}

function globToRegex(pattern) {
  const norm = String(pattern || "").replace(/\\/g, "/").replace(/^\.\//, "");
  const esc = norm
    .replace(/\?/g, "__QMARK__")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__DBLSTARSLASH__")
    .replace(/\*\*/g, "__DBLSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DBLSTARSLASH__/g, "(?:.*/)?")
    .replace(/__DBLSTAR__/g, ".*")
    .replace(/__QMARK__/g, "[^/]");
  return new RegExp(`^${esc}$`, "i");
}

function canonPathSimple(p) {
  try {
    return (realpathSync.native || realpathSync)(p);
  } catch {
    return resolve(p);
  }
}

function isWithinRootDir(rootDir, candidatePath) {
  const rel = relative(canonPathSimple(rootDir), canonPathSimple(candidatePath));
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

function isProtectedPath(absFile, rulesCtx) {
  if (!rulesCtx?.rules?.protectedFiles) return false;
  if (!Array.isArray(rulesCtx.rules.protectedFiles) || rulesCtx.rules.protectedFiles.some((x) => typeof x !== "string")) {
    throw new Error(`Invalid .dsaf/rules.json in ${rulesCtx.rootDir}: protectedFiles must be an array of strings.`);
  }
  const candidates = [];
  const rawRel = relative(rulesCtx.rootDir, absFile).replace(/\\/g, "/");
  candidates.push(rawRel);
  const realRel = relative(canonPathSimple(rulesCtx.rootDir), canonPathSimple(absFile)).replace(/\\/g, "/");
  if (realRel !== rawRel) candidates.push(realRel);
  for (const pat of rulesCtx.rules.protectedFiles) {
    const cleanPat = pat.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!cleanPat) continue;
    for (const relFromRoot of candidates) {
      if (relFromRoot === ".." || relFromRoot.startsWith("../") || isAbsolute(relFromRoot)) continue;
      const base = basename(relFromRoot);
      const isCiFs = process.platform === "darwin" || process.platform === "win32";
      const relCmp = isCiFs ? relFromRoot.toLowerCase() : relFromRoot;
      const patCmp = isCiFs ? cleanPat.toLowerCase() : cleanPat;
      if (relCmp === patCmp || relCmp.startsWith(`${patCmp.replace(/\/+$/, "")}/`)) return true;
      if (globToRegex(cleanPat).test(relFromRoot)) return true;
      if (!cleanPat.includes("/") && (base.toLowerCase() === cleanPat.toLowerCase() || globToRegex(cleanPat).test(base))) return true;
    }
  }
  return false;
}

function maskCommentPositions(raw, options = {}) {
  return stripCommentsPreservingLines(raw, options);
}

function splitTwColonSegments(tokStr, rawTokStr, sliceRawSeg = null) {
  const segs = [];
  let br = 0;
  let par = 0;
  let q = null;
  let start = 0;
  for (let i = 0; i < tokStr.length; i++) {
    const ch = tokStr[i];
    if (q) {
      if (ch === "\\" && i + 1 < tokStr.length) {
        i++;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === "[") br++;
    else if (ch === "]") br = Math.max(0, br - 1);
    else if (ch === "(") par++;
    else if (ch === ")") par = Math.max(0, par - 1);
    else if (ch === ":" && br === 0 && par === 0) {
      segs.push({
        masked: tokStr.slice(start, i),
        raw: sliceRawSeg ? sliceRawSeg(start, i) : rawTokStr.slice(start, i),
        segStart: start,
        segEnd: i,
      });
      start = i + 1;
    }
  }
  return segs;
}

function stripRawCondFromFocusArbitrary(cleanRaw, focusKind) {
  if (!cleanRaw.startsWith("[") || !cleanRaw.endsWith("]")) return null;
  const inner = cleanRaw.slice(1, -1);
  let out = "";
  let q = null;
  const focusPseudoRe = /(?<!\\):focus(?:-visible|-within)?(?![a-z-])/iy;
  const attrFocusRe = new RegExp(DATA_FOCUS_ATTR_GLOBAL_RE.source, "iy");
  for (let i = 0; i < inner.length; ) {
    const ch = inner[i];
    if (q) {
      out += ch;
      if (ch === "\\" && i + 1 < inner.length) {
        out += inner[i + 1];
        i += 2;
        continue;
      }
      if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      out += ch;
      i++;
      continue;
    }
    if (focusKind === "has-focus" && (i === 0 || inner[i - 1] !== "\\") && /^:has\(/i.test(inner.slice(i, i + 5))) {
      let depth = 1;
      let k = i + 5;
      let hq = null;
      while (k < inner.length && depth > 0) {
        const hc = inner[k];
        if (hq) {
          if (hc === "\\" && k + 1 < inner.length) {
            k += 2;
            continue;
          }
          if (hc === hq) hq = null;
        } else if (hc === '"' || hc === "'") {
          hq = hc;
        } else if (hc === "(") {
          depth++;
        } else if (hc === ")") {
          depth--;
        }
        k++;
      }
      if (depth === 0) {
        const arg = inner.slice(i + 5, k - 1);
        if (/(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(arg)) {
          i = k;
          continue;
        }
      }
    }
    if (focusKind !== "has-focus") {
      focusPseudoRe.lastIndex = i;
      const fpM = focusPseudoRe.exec(inner);
      if (fpM) {
        i += fpM[0].length;
        continue;
      }
      attrFocusRe.lastIndex = i;
      const afM = attrFocusRe.exec(inner);
      if (afM) {
        i += afM[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  const trimmed = out.replace(/^[\s,]+|[\s,]+$/g, "");
  return trimmed.replace(/[&\s,_]/g, "") !== "" ? `[${trimmed}]` : null;
}

function buildOrderedFocusRingPrefix(tokStr, rawTokStr, focusSeg, remInfo, sliceRawSeg = null) {
  const segs = splitTwColonSegments(tokStr, rawTokStr, sliceRawSeg);
  const orderedNonFocus = [];
  let firstTargetSegIdx = -1;
  let firstFocusSegIdx = -1;
  let firstTargetOutIdx = -1;
  for (let idx = 0; idx < segs.length; idx++) {
    const cleanMasked = segs[idx].masked.replace(/^!+/, "");
    const bangCount = segs[idx].masked.length - cleanMasked.length;
    const cleanRaw = sliceRawSeg
      ? sliceRawSeg(segs[idx].segStart + bangCount, segs[idx].segEnd)
      : segs[idx].raw.replace(/^!+/, "");
    if (!cleanMasked || !cleanRaw) continue;
    const info = splitTailwindVariants(`${cleanMasked}:outline-none`);
    if (info.targetPrefixes.size > 0 && firstTargetSegIdx === -1) {
      firstTargetSegIdx = idx;
    }
    if (info.focusKind !== null) {
      if (firstFocusSegIdx === -1) firstFocusSegIdx = idx;
      if (info.targetPrefixes.size > 0) {
        if (firstTargetOutIdx === -1) firstTargetOutIdx = orderedNonFocus.length;
        for (const tp of info.targetPrefixes) orderedNonFocus.push(tp);
      }
      if (info.condPrefixes.size > 0 && focusSeg !== cleanRaw) {
        const rawCond = stripRawCondFromFocusArbitrary(cleanRaw, info.focusKind);
        if (rawCond) {
          orderedNonFocus.push(rawCond);
        } else {
          for (const cp of info.condPrefixes) {
            const cleanCp = cp.replace(/^__after_target_\d+:/, "");
            if (!cleanCp.startsWith("__self_")) orderedNonFocus.push(cleanCp);
          }
        }
      }
      continue;
    }
    if (info.targetPrefixes.size > 0 && firstTargetOutIdx === -1) {
      firstTargetOutIdx = orderedNonFocus.length;
    }
    orderedNonFocus.push(cleanRaw);
  }
  const focusBeforeTarget =
    remInfo?.focusTargetOrder === "before" ||
    (firstFocusSegIdx !== -1 && firstTargetSegIdx !== -1 && firstFocusSegIdx < firstTargetSegIdx);
  const finalSegs =
    focusBeforeTarget && firstTargetOutIdx !== -1
      ? [...orderedNonFocus.slice(0, firstTargetOutIdx), focusSeg, ...orderedNonFocus.slice(firstTargetOutIdx)]
      : [...orderedNonFocus, focusSeg];
  return `${finalSegs.join(":")}:`;
}

function extractUnmaskedFocusSeg(tokStr, rawTokStr, remInfo, sliceRawSeg = null) {
  const isWrapperFocus = remInfo.focusKind === "has-focus" || remInfo.focusKind === "focus-within";
  if (!remInfo.relFocusPrefix) {
    if (remInfo.focusKind === "has-focus" && !isHasFocusDescendantOnly(remInfo.hasInner)) {
      for (const seg of splitTwColonSegments(tokStr, rawTokStr, sliceRawSeg)) {
        const cleanMasked = seg.masked.replace(/^!+/, "");
        const bangCount = seg.masked.length - cleanMasked.length;
        if (!cleanMasked) continue;
        if (splitTailwindVariants(`${cleanMasked}:outline-none`).focusKind === "has-focus") {
          const cleanRaw = sliceRawSeg
            ? sliceRawSeg(seg.segStart + bangCount, seg.segEnd)
            : seg.raw.replace(/^!+/, "");
          if (cleanRaw) return cleanRaw;
        }
      }
    }
    return isWrapperFocus ? "focus-within" : "focus-visible";
  }
  for (const seg of splitTwColonSegments(tokStr, rawTokStr, sliceRawSeg)) {
    const cleanMasked = seg.masked.replace(/^!+/, "");
    if (cleanMasked !== remInfo.relFocusPrefix && seg.masked !== remInfo.relFocusPrefix) continue;
    const bangCount = seg.masked.length - cleanMasked.length;
    const cleanRaw = sliceRawSeg
      ? sliceRawSeg(seg.segStart + bangCount, seg.segEnd)
      : seg.raw.replace(/^!+/, "");
    if (cleanRaw) return cleanRaw;
  }
  const idx = tokStr.indexOf(remInfo.relFocusPrefix);
  if (idx !== -1 && idx + remInfo.relFocusPrefix.length <= tokStr.length) {
    if (sliceRawSeg) return sliceRawSeg(idx, idx + remInfo.relFocusPrefix.length);
    if (idx + remInfo.relFocusPrefix.length <= rawTokStr.length) {
      return rawTokStr.slice(idx, idx + remInfo.relFocusPrefix.length);
    }
  }
  return remInfo.relFocusPrefix;
}

function applyReplacements(src, edits) {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  const nonOverlapping = [];
  let lastStart = Infinity;
  for (const ed of sorted) {
    if (ed.end <= lastStart) {
      nonOverlapping.push(ed);
      lastStart = ed.start;
    }
  }
  let out = src;
  for (const ed of nonOverlapping) {
    out = out.slice(0, ed.start) + ed.replacement + out.slice(ed.end);
  }
  return { content: out, applied: nonOverlapping.reverse() };
}

function isSimpleFocusSelector(sel) {
  if (!sel || sel.includes("{") || sel.includes("}") || sel.includes("#{") || sel.startsWith("@")) return false;
  if (/["']/.test(sel)) return false;
  if (/&|::|(?<!\\):(?:before|after|first-line|first-letter)\b/i.test(sel)) return false;
  if (/(?<!\\):focus-within\b/i.test(sel)) return false;
  const withoutFocusNot = sel.replace(/(?<!\\)(?::focus(?:-within)?)?:not\(\s*:focus(?:-visible|-within)?\s*\)/gi, ":focus");
  if (/(?<!\\):(?:is|where|not|has)\(/i.test(withoutFocusNot)) return false;
  return true;
}

function isDirectFocusVisibleBranch(sel) {
  const noNot = stripNotPseudo(sel);
  return /(?<!\\):focus-visible(?![a-z-])/i.test(noNot) || DATA_FOCUS_ATTR_RE.test(noNot);
}

function findCssDeclEnd(body, startIdx) {
  let q = null;
  let p = 0;
  for (let i = startIdx; i < body.length; i++) {
    const ch = body[i];
    if (q) {
      if (ch === "\\" && i + 1 < body.length) {
        i++;
        continue;
      }
      if (ch === q || ch === "\n") q = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
    } else if (ch === "(") {
      p++;
    } else if (ch === ")") {
      p = Math.max(0, p - 1);
    } else if (ch === ";" && p === 0) {
      return i + 1;
    }
  }
  return -1;
}

function normFocusBaseKey(sel) {
  return String(sel || "")
    .replace(/(?<!\\):focus(?:-visible|-within)?(?![a-z-])/gi, "")
    .replace(/\s*([>+~])\s*/g, " $1 ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function focusCondCovers(otherBlk, targetBlk) {
  if (otherBlk?.inStartingStyle && !targetBlk?.inStartingStyle) return false;
  const reqConds = Array.isArray(otherBlk?.conditions) ? otherBlk.conditions : [];
  if (reqConds.length === 0) return true;
  const targetConds = new Set(Array.isArray(targetBlk?.conditions) ? targetBlk.conditions : []);
  return reqConds.every((c) => targetConds.has(c));
}

function hasAnyImportantOutlineRemoval(body) {
  return findOutlineRemovals(body).some((om) => om.isImportant) || findAtApplyOutlineRemovals(body).some((om) => om.isImportant);
}

function createFocusReplacementState(sharedEdits = null, readOnlyParentState = null) {
  return {
    directPatchedFvBody: new Map(),
    directPatchedCoveredLines: new Map(),
    directPatchedEdit: new Map(),
    scheduledFvEntries: [],
    sharedEdits: Array.isArray(sharedEdits) ? sharedEdits : null,
    readOnlyParentState: readOnlyParentState || null,
    preScanned: false,
  };
}

function hasJsxSelectorDynamicInterp(raw, baseOffset, blk, leadingWs = 0, jsStringSpans = []) {
  const selLocalStart = blk.selectorStart + leadingWs;
  if (Array.isArray(jsStringSpans) && jsStringSpans.some(([s0, e0]) => selLocalStart >= s0 && blk.bodyEnd <= e0)) {
    return false;
  }
  const spanStart = blk.selectorStart;
  const spanEnd = blk.bodyStart - 1;
  if (spanEnd <= spanStart) return false;
  const chars = raw.slice(baseOffset + spanStart, baseOffset + spanEnd).split("");
  if (Array.isArray(jsStringSpans) && jsStringSpans.length > 0) {
    for (const [s0, e0] of jsStringSpans) {
      const qStart = Math.max(0, s0 - 1 - spanStart);
      const qEnd = Math.min(chars.length, e0 + 1 - spanStart);
      if (qEnd > qStart) maskRangePreservingLines(chars, qStart, qEnd);
    }
  }
  return /\$\{/.test(stripCssCommentsInTemplatePreservingLines(chars.join("")));
}

function preScanDirectPatchedFvBlocks({
  sliceText,
  raw,
  baseOffset,
  activeOutlineLines,
  cleanComments,
  blocks,
  allCandidateBlocks,
  isSelectorSafeForOutlineNone,
  isJsxStyle = false,
  jsStringSpans = [],
  directPatchedFvBody,
}) {
  for (const preBlk of blocks) {
    if (preBlk.inKeyframes) continue;
    const preMatches = findOutlineRemovals(preBlk.body);
    if (preMatches.length === 0) continue;
    const preLines = preMatches.map((m) => offsetToLine(cleanComments, baseOffset + preBlk.bodyStart + m.index));
    if (!preLines.some((ln) => activeOutlineLines.has(ln))) continue;
    const preEffSel = preBlk.resolvedSelector || preBlk.selector;
    const preSupp = isSelectorSafeForOutlineNone.getBorderSuppression ? isSelectorSafeForOutlineNone.getBorderSuppression(preEffSel, preBlk) : {};
    if (hasVisibleFocusIndicator(preBlk.body, preEffSel, preSupp) || isSelectorSafeForOutlineNone(preEffSel, preBlk)) continue;
    const preSpan = sliceText.slice(preBlk.selectorStart, preBlk.bodyStart - 1);
    const preLeadingWs = preSpan.length - preSpan.trimStart().length;
    const preSelStart = baseOffset + preBlk.selectorStart + preLeadingWs;
    const preSelEnd = baseOffset + preBlk.bodyStart - 1 - (preSpan.length - preSpan.trimEnd().length);
    const preRawSel = raw.slice(preSelStart, preSelEnd);
    if (/\/\*|\/\//.test(preRawSel)) continue;
    if (isJsxStyle && (/\\["']/.test(preRawSel) || hasJsxSelectorDynamicInterp(raw, baseOffset, preBlk, preLeadingWs, jsStringSpans))) continue;
    const preRawBrs = splitTopLevelCommas(preSpan.trim()).map((rb) => rb.trim()).filter(Boolean);
    if (preRawBrs.length === 0 || preRawBrs.some((b) => !isSimpleFocusSelector(b))) continue;
    const preResBrs = splitTopLevelCommas(preBlk.resolvedSelector || preBlk.selector || "").map((rb) => rb.trim()).filter(Boolean);
    if (preResBrs.length > 0 && preResBrs.every(isDirectFocusVisibleBranch)) {
      const hasDynOutline =
        isJsxStyle &&
        preMatches.some((om) => {
          const mAbs = baseOffset + preBlk.bodyStart + om.index;
          const dEnd = findCssDeclEnd(preBlk.body, om.index);
          const rEnd =
            dEnd !== -1
              ? baseOffset + preBlk.bodyStart + dEnd
              : mAbs + om.matchText.length + preBlk.body.slice(om.index + om.matchText.length).trimEnd().length;
          return /\$\{/.test(raw.slice(mAbs, rEnd));
        });
      if (hasDynOutline) continue;
      const preResBases = new Set(
        preResBrs
          .flatMap((b) =>
            DATA_FOCUS_ATTR_RE.test(stripNotPseudo(b))
              ? [normFocusBaseKey(b), normFocusBaseKey(b.replace(DATA_FOCUS_ATTR_GLOBAL_RE, ""))]
              : [normFocusBaseKey(b)]
          )
          .filter(Boolean)
      );
      const needsImp =
        preMatches.some((om) => om.isImportant) ||
        allCandidateBlocks.some((other) => {
          if (other === preBlk || !focusCondCovers(other, preBlk)) return false;
          if (!hasAnyImportantOutlineRemoval(other.body)) return false;
          return splitTopLevelCommas(other.resolvedSelector || other.selector || "").some(
            (ob) => !/(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(ob) && preResBases.has(normFocusBaseKey(ob))
          );
        });
      directPatchedFvBody.set(
        preBlk,
        needsImp
          ? "outline: 2px solid var(--focus, currentColor) !important; outline-offset: 2px;"
          : "outline: 2px solid var(--focus, currentColor); outline-offset: 2px;"
      );
    }
  }
}

function buildFocusReplacementEdits(sliceText, raw, baseOffset, activeOutlineLines, cleanComments, externalCssBlocks = [], opts = {}) {
  const edits = [];
  const skipped = [];
  const blocks = Array.isArray(opts.blocks) ? opts.blocks : extractCssRuleBlocks(sliceText);
  const docCandidateBlocks = Array.isArray(opts.docBlocks) ? opts.docBlocks : blocks;
  const extBlocksArr = Array.isArray(externalCssBlocks) ? externalCssBlocks : [];
  const allCandidateBlocks = extBlocksArr.length > 0 ? [...new Set([...docCandidateBlocks, ...extBlocksArr])] : docCandidateBlocks;
  const isSelectorSafeForOutlineNone = typeof opts.checker === "function" ? opts.checker : createFocusSafetyChecker(blocks, externalCssBlocks);
  const getBlockOrder = (b) => (typeof b?.docBodyStart === "number" ? b.docBodyStart : typeof b?.bodyStart === "number" ? b.bodyStart : null);
  const normBaseKey = normFocusBaseKey;
  const condCovers = focusCondCovers;
  const externalBlockSet = new Set(extBlocksArr);
  const focusState = opts.focusState || createFocusReplacementState();
  const { directPatchedFvBody, directPatchedCoveredLines, directPatchedEdit, scheduledFvEntries } = focusState;
  const parentFocusState = focusState.readOnlyParentState || null;
  const sharedEdits = Array.isArray(focusState.sharedEdits) ? focusState.sharedEdits : null;
  const hasDirectPatched = (b) => directPatchedFvBody.has(b) || Boolean(parentFocusState?.directPatchedFvBody.has(b));
  const getDirectPatchedBody = (b) => directPatchedFvBody.get(b) ?? parentFocusState?.directPatchedFvBody.get(b);
  const recordDirectCoveredLine = (targetBlk, ln) => {
    const owner = directPatchedFvBody.has(targetBlk)
      ? focusState
      : parentFocusState?.directPatchedFvBody.has(targetBlk)
      ? parentFocusState
      : focusState;
    if (owner.directPatchedEdit.has(targetBlk)) {
      const ed = owner.directPatchedEdit.get(targetBlk);
      if (!Array.isArray(ed.coveredLines)) ed.coveredLines = [ed.line];
      ed.coveredLines.push(ln);
      ed.findingCount = ed.coveredLines.length;
    } else {
      if (!owner.directPatchedCoveredLines.has(targetBlk)) owner.directPatchedCoveredLines.set(targetBlk, []);
      owner.directPatchedCoveredLines.get(targetBlk).push(ln);
    }
  };
  if (!focusState.preScanned) {
    preScanDirectPatchedFvBlocks({
      sliceText,
      raw,
      baseOffset,
      activeOutlineLines,
      cleanComments,
      blocks,
      allCandidateBlocks,
      isSelectorSafeForOutlineNone,
      isJsxStyle: Boolean(opts.isJsxStyle),
      jsStringSpans: opts.jsStringSpans || [],
      directPatchedFvBody,
    });
  }

  for (const blk of blocks) {
    if (blk.inKeyframes) continue;
    const outMatches = findOutlineRemovals(blk.body);
    if (outMatches.length === 0) continue;
    const matchedLines = outMatches.map((m) => offsetToLine(cleanComments, baseOffset + blk.bodyStart + m.index));
    if (!matchedLines.some((ln) => activeOutlineLines.has(ln))) continue;
    const ruleLine = [...matchedLines].reverse().find((ln) => activeOutlineLines.has(ln)) ?? matchedLines[matchedLines.length - 1];
    const effSel = blk.resolvedSelector || blk.selector;
    const borderSupp = isSelectorSafeForOutlineNone.getBorderSuppression ? isSelectorSafeForOutlineNone.getBorderSuppression(effSel, blk) : {};
    if (hasVisibleFocusIndicator(blk.body, effSel, borderSupp) || isSelectorSafeForOutlineNone(effSel, blk)) continue;

    const bodyStartAbs = baseOffset + blk.bodyStart;
    const bodyEndAbs = baseOffset + blk.bodyEnd;
    const cleanSpan = sliceText.slice(blk.selectorStart, blk.bodyStart - 1);
    const leadingWs = cleanSpan.length - cleanSpan.trimStart().length;
    const trailingWs = cleanSpan.length - cleanSpan.trimEnd().length;
    const selStartAbs = baseOffset + blk.selectorStart + leadingWs;
    const selEndAbs = bodyStartAbs - 1 - trailingWs;
    const rawSelSlice = raw.slice(selStartAbs, selEndAbs);
    if (/\/\*|\/\//.test(rawSelSlice)) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "selector contains inline comment — review manually" });
      continue;
    }
    if (opts.isJsxStyle && hasJsxSelectorDynamicInterp(raw, baseOffset, blk, leadingWs, opts.jsStringSpans)) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "dynamic template interpolation in selector — review manually" });
      continue;
    }
    if (opts.isJsxStyle && /\\["']/.test(rawSelSlice)) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "JS-escaped quote in selector — review manually" });
      continue;
    }
    const rawSelector = cleanSpan.trim();
    const branches = splitTopLevelCommas(rawSelector);
    if (branches.length === 0 || branches.some((b) => !isSimpleFocusSelector(b))) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "complex selector — review manually" });
      continue;
    }

    const blockEndAbs = bodyEndAbs + 1;
    const splitSelectorCompounds = (sel) => {
      const comps = [];
      let p = 0, b = 0, q = null, start = 0;
      const str = String(sel || "").trim();
      for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (q) {
          if (ch === "\\" && i + 1 < str.length) { i++; continue; }
          if (ch === q) q = null;
          continue;
        }
        if (ch === '"' || ch === "'") q = ch;
        else if (ch === "(") p++;
        else if (ch === ")") p = Math.max(0, p - 1);
        else if (ch === "[") b++;
        else if (ch === "]") b = Math.max(0, b - 1);
        else if (p === 0 && b === 0 && /[\s>+~]/.test(ch)) {
          const seg = str.slice(start, i).trim();
          if (seg) comps.push(seg);
          while (i + 1 < str.length && /[\s>+~]/.test(str[i + 1])) i++;
          start = i + 1;
        }
      }
      const tail = str.slice(start).trim();
      if (tail) comps.push(tail);
      return comps;
    };
    const replaceFocusOutsideNot = (sel, repSuffix) => {
      const str = String(sel || "");
      let out = "";
      let i = 0;
      let q = null;
      while (i < str.length) {
        const ch = str[i];
        if (q) {
          out += ch;
          if (ch === "\\" && i + 1 < str.length) { out += str[i + 1]; i += 2; continue; }
          if (ch === q) q = null;
          i++;
          continue;
        }
        if (ch === '"' || ch === "'") { q = ch; out += ch; i++; continue; }
        if (str.slice(i, i + 5).toLowerCase() === ":not(") {
          let depth = 1, nq = null, j = i + 5;
          while (j < str.length && depth > 0) {
            const c = str[j];
            if (nq) {
              if (c === "\\" && j + 1 < str.length) j++;
              else if (c === nq) nq = null;
            } else if (c === '"' || c === "'") nq = c;
            else if (c === "(") depth++;
            else if (c === ")") depth--;
            j++;
          }
          out += str.slice(i, j);
          i = j;
          continue;
        }
        if (str[i] === ":" && !(i > 0 && str[i - 1] === "\\") && /^:focus(?![a-z-])/i.test(str.slice(i))) {
          out += repSuffix;
          i += 6;
          continue;
        }
        out += ch;
        i++;
      }
      return out;
    };
    const hasFocusOutsideNot = (sel) => /(?<!\\):focus(?![a-z-])/i.test(stripNotPseudo(sel));
    const countFocusOutsideNot = (sel) => (stripNotPseudo(sel).match(/(?<!\\):focus(?![a-z-])/gi) || []).length;
    const isGuardedFocusBranch = (br) => {
      if (/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(br))) return false;
      const comps = splitSelectorCompounds(br);
      const focusComps = comps.filter((c) => hasFocusOutsideNot(c));
      if (focusComps.length === 0) return /(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(extractSubjectSelector(br));
      return focusComps.every((c) => /(?<!\\):not\(\s*:focus(?:-visible|-within)?\s*\)/i.test(c));
    };
    const replaceBranchFocus = (br, repSuffix) => replaceFocusOutsideNot(br, repSuffix);
    const resBranches = splitTopLevelCommas(blk.resolvedSelector || blk.selector || "").map((rb) => rb.trim()).filter(Boolean);
    const rawBranches = branches.map((rb) => rb.trim()).filter(Boolean);
    const isDirectFocusVisible = resBranches.length > 0 && resBranches.every(isDirectFocusVisibleBranch);

    if (isDirectFocusVisible) {
      const hasDynOutline =
        Boolean(opts.isJsxStyle) &&
        outMatches.some((om) => {
          const mAbsStart = bodyStartAbs + om.index;
          const declEndRel = findCssDeclEnd(blk.body, om.index);
          const repEnd =
            declEndRel !== -1
              ? bodyStartAbs + declEndRel
              : mAbsStart + om.matchText.length + blk.body.slice(om.index + om.matchText.length).trimEnd().length;
          return /\$\{/.test(raw.slice(mAbsStart, repEnd));
        });
      if (hasDynOutline) {
        skipped.push({
          line: ruleLine,
          ruleId: "dsaf/no-outline-none-naked",
          reason: "dynamic template interpolation in outline — review manually",
        });
        continue;
      }
      const patchedDecl = directPatchedFvBody.get(blk) || "outline: 2px solid var(--focus, currentColor); outline-offset: 2px;";
      for (let idx = 0; idx < outMatches.length; idx++) {
        const om = outMatches[idx];
        const mAbsStart = bodyStartAbs + om.index;
        const declEndRel = findCssDeclEnd(blk.body, om.index);
        const repEnd =
          declEndRel !== -1
            ? bodyStartAbs + declEndRel
            : mAbsStart + om.matchText.length + blk.body.slice(om.index + om.matchText.length).trimEnd().length;
        const isLast = idx === outMatches.length - 1;
        if (isLast) {
          const editLine = offsetToLine(cleanComments, mAbsStart);
          const extraLines = directPatchedCoveredLines.get(blk) || [];
          const coveredLines = [editLine, ...extraLines];
          const ed = {
            start: mAbsStart,
            end: repEnd,
            replacement: patchedDecl,
            ruleId: "dsaf/no-outline-none-naked",
            line: editLine,
            findingCount: coveredLines.length,
            coveredLines,
            summary: "Replace bare outline removal on :focus-visible with visible ring",
          };
          edits.push(ed);
          directPatchedEdit.set(blk, ed);
        } else {
          edits.push({
            start: mAbsStart,
            end: repEnd,
            replacement: "",
            ruleId: "dsaf/no-outline-none-naked",
            line: offsetToLine(cleanComments, mAbsStart),
            findingCount: 0,
            summary: "Remove duplicate bare outline removal",
          });
        }
      }
      continue;
    }

    const sumResFocus = resBranches.reduce((acc, rb) => acc + countFocusOutsideNot(rb), 0);
    const sumRawFocus = rawBranches.reduce((acc, rb) => acc + countFocusOutsideNot(rb), 0);
    const hasFocusAncestor =
      Boolean(blk.resolvedSelector && blk.resolvedSelector !== blk.selector) &&
      rawBranches.length > 0 &&
      resBranches.length > 0 &&
      sumResFocus * rawBranches.length > sumRawFocus * resBranches.length;
    if (hasFocusAncestor) {
      skipped.push({
        line: ruleLine,
        ruleId: "dsaf/no-outline-none-naked",
        reason: "nested rule inside :focus ancestor — review manually",
      });
      continue;
    }

    const focusVisibleSelectors = [];
    const plainFocusFvTargets = new Set();
    const nonRewrittenFv = new Set();
    const rewrittenBranches = [];
    let abort = false;
    for (const br of branches) {
      if (isGuardedFocusBranch(br)) {
        rewrittenBranches.push(br);
      } else if (hasFocusOutsideNot(br)) {
        if (/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(br))) {
          abort = true;
          break;
        }
        const targetFv = replaceBranchFocus(br, ":focus-visible");
        rewrittenBranches.push(replaceBranchFocus(br, ":focus:not(:focus-visible)"));
        focusVisibleSelectors.push(targetFv);
        plainFocusFvTargets.add(targetFv);
      } else if (!/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(br))) {
        rewrittenBranches.push(br);
        const targetFv = `${br}:focus-visible`;
        focusVisibleSelectors.push(targetFv);
        nonRewrittenFv.add(targetFv);
      } else {
        abort = true;
      }
    }

    if (abort || focusVisibleSelectors.length === 0) {
      skipped.push({ line: ruleLine, ruleId: "dsaf/no-outline-none-naked", reason: "ambiguous focus selector — review manually" });
      continue;
    }

    const bodyChars = blk.body.split("");
    for (const om of outMatches) {
      const declEndRel = findCssDeclEnd(blk.body, om.index);
      const stop = declEndRel !== -1 ? declEndRel : blk.body.length;
      for (let k = om.index; k < stop; k++) {
        if (bodyChars[k] !== "\n") bodyChars[k] = " ";
      }
    }
    const bodyWithoutOutline = bodyChars.join("").trim();
    const hasJsxDynamicBody = Boolean(opts.isJsxStyle) && /\$\{/.test(raw.slice(bodyStartAbs, bodyEndAbs));
    const hasOtherStylesOrNested =
      bodyWithoutOutline.length > 0 || (typeof blk.fullBody === "string" && blk.fullBody !== blk.body) || hasJsxDynamicBody;
    const hasImportantOutline = outMatches.some((o) => o.isImportant);
    const hasNonFocusBranch = branches.some((b) => !hasFocusOutsideNot(b));
    if (hasImportantOutline && (hasOtherStylesOrNested || hasNonFocusBranch)) {
      skipped.push({
        line: ruleLine,
        ruleId: "dsaf/no-outline-none-naked",
        reason: "!important outline reset cannot be overridden cleanly — review manually",
      });
      continue;
    }

    const uniqueFv = [...new Set(focusVisibleSelectors)];
    const indentMatch = raw.slice(0, selStartAbs).match(/(?:^|\n)([ \t]*)$/);
    const indent = indentMatch ? indentMatch[1] : "";

    const newSel = rewrittenBranches.join(", ");
    const normSel = (s) => String(s || "").replace(/\s*([>+~])\s*/g, " $1 ").replace(/\s+/g, " ").trim().toLowerCase();
    const collapseFocusFv = (s) =>
      normSel(s)
        .replace(/(?<!\\):focus(?=:focus-visible(?![a-z-]))/gi, "")
        .replace(/((?<!\\):focus-visible):focus(?![a-z-])/gi, "$1");
    const rewriteBranchToFv = (br) =>
      hasFocusOutsideNot(br) ? replaceBranchFocus(br, ":focus-visible") : `${br}:focus-visible`;
    const resolvedTargetsForFv = (fvSel) => {
      if (!blk.resolvedSelector || blk.resolvedSelector === blk.selector) return [fvSel];
      if (resBranches.length === rawBranches.length) {
        const matched = [];
        for (let bi = 0; bi < rawBranches.length; bi++) {
          if (normSel(rewriteBranchToFv(rawBranches[bi])) === normSel(fvSel)) {
            matched.push(rewriteBranchToFv(resBranches[bi]));
          }
        }
        if (matched.length > 0) return matched;
      }
      const fvCleanTail = normSel(fvSel.replace(/^&+/, ""));
      const tailMatches = resBranches.map(rewriteBranchToFv).filter((rf) => normSel(rf).endsWith(fvCleanTail));
      return tailMatches.length > 0 ? tailMatches : [fvSel];
    };
    const conditionsCover = (otherBlk, targetBlk) => {
      if (otherBlk?.inStartingStyle && !targetBlk?.inStartingStyle) return false;
      const reqConds = Array.isArray(otherBlk?.conditions) ? otherBlk.conditions : [];
      if (reqConds.length === 0) return true;
      const targetConds = new Set(Array.isArray(targetBlk?.conditions) ? targetBlk.conditions : []);
      return reqConds.every((c) => targetConds.has(c));
    };
    const supSet = new Set();
    const impSupSet = new Set();
    for (const om of outMatches) {
      for (const sp of om.suppressedProps || []) {
        supSet.add(sp);
        if (om.isImportant) impSupSet.add(sp);
      }
    }
    const suppressedProps = [...supSet];
    const importantSuppressedProps = [...impSupSet];
    const canRewriteSelector = !hasOtherStylesOrNested && newSel !== rawSelector;
    const hasApplyFocusRemoval = outMatches.some((om) => om.fromApplyFocus);
    const blkOrder = getBlockOrder(blk);
    const compareCascadeLayerOrder =
      typeof isSelectorSafeForOutlineNone.compareLayerOrder === "function"
        ? isSelectorSafeForOutlineNone.compareLayerOrder
        : createCascadeLayerComparator([
            ...(Array.isArray(externalCssBlocks) ? externalCssBlocks : []),
            ...allCandidateBlocks,
          ]);
    const coveringDirectBlks = [];
    const coveringScheduledEntries = [];
    const hasExistingFv = (fvSel) => {
      const targets = resolvedTargetsForFv(fvSel).map(collapseFocusFv);
      const keepsPlainFocus = !canRewriteSelector || nonRewrittenFv.has(fvSel);
      const mustFollowBlk = !canRewriteSelector && (plainFocusFvTargets.has(fvSel) || hasApplyFocusRemoval);
      const visOpts = keepsPlainFocus ? { suppressedProps, importantSuppressedProps } : {};
      const matchedDirectBlks = [];
      const coveredByExisting = targets.every((tNorm) =>
        allCandidateBlocks.some((other) => {
          if (other === blk || !conditionsCover(other, blk)) return false;
          const layerCmp = compareCascadeLayerOrder(other, blk);
          const isOtherExternal = externalBlockSet.has(other);
          const otherOrder = getBlockOrder(other);
          const sameLayerEarlier =
            mustFollowBlk &&
            layerCmp === 0 &&
            !isOtherExternal &&
            otherOrder !== null &&
            blkOrder !== null &&
            otherOrder <= blkOrder;
          const outlineUnrecoverable = importantSuppressedProps.length > 0 && (layerCmp > 0 || sameLayerEarlier);
          const requireImportantOutlineOnly =
            (importantSuppressedProps.length === 0 && (layerCmp < 0 || sameLayerEarlier)) ||
            (isOtherExternal && mustFollowBlk && layerCmp === 0);
          return splitTopLevelCommas(other.resolvedSelector || other.selector || "").some((os) => {
            const trimOs = os.trim();
            if (collapseFocusFv(trimOs) !== tNorm) return false;
            const otherBorderSupp = isSelectorSafeForOutlineNone.getBorderSuppression
              ? isSelectorSafeForOutlineNone.getBorderSuppression(
                  trimOs,
                  other,
                  keepsPlainFocus ? blk : null,
                  keepsPlainFocus ? {} : { excludeCandBlk: blk }
                )
              : {};
            const effOtherBody = getDirectPatchedBody(other) ?? other.body;
            const isVis = hasVisibleFocusIndicator(effOtherBody, trimOs, {
              ...visOpts,
              requireImportantOutlineOnly,
              outlineUnrecoverable,
              ...otherBorderSupp,
            });
            if (isVis && hasDirectPatched(other)) matchedDirectBlks.push(other);
            return isVis;
          });
        })
      );
      if (coveredByExisting) {
        if (matchedDirectBlks.length > 0) coveringDirectBlks.push(matchedDirectBlks[0]);
        return true;
      }
      let matchedScheduled = null;
      const allScheduledEntries = parentFocusState
        ? [...parentFocusState.scheduledFvEntries, ...scheduledFvEntries]
        : scheduledFvEntries;
      const coveredByScheduled = targets.every((tNorm) =>
        allScheduledEntries.some((entry) => {
          if (!entry.normTargets.has(tNorm) || !conditionsCover(entry.blk, blk)) return false;
          const layerCmp = compareCascadeLayerOrder(entry.blk, blk);
          if (importantSuppressedProps.length > 0 && (layerCmp > 0 || layerCmp === 0)) return false;
          if (layerCmp < 0) return false;
          if (mustFollowBlk && layerCmp === 0 && (entry.blkOrder === null || blkOrder === null || entry.blkOrder <= blkOrder)) {
            return false;
          }
          matchedScheduled = entry;
          return true;
        })
      );
      if (coveredByScheduled && matchedScheduled) {
        coveringScheduledEntries.push(matchedScheduled);
      }
      return coveredByScheduled;
    };
    const missingFv = uniqueFv.filter((fvSel) => !hasExistingFv(fvSel));
    if (!canRewriteSelector && missingFv.length === 0) {
      if (coveringDirectBlks.length > 0) {
        recordDirectCoveredLine(coveringDirectBlks[0], ruleLine);
      } else if (coveringScheduledEntries.length > 0) {
        const ed = coveringScheduledEntries[0].edit;
        if (!Array.isArray(ed.coveredLines)) ed.coveredLines = [ed.line];
        ed.coveredLines.push(ruleLine);
        ed.findingCount = ed.coveredLines.length;
      }
    }
    const stripFocusWrappers = (sel, includeWhere = false) =>
      String(sel || "").replace(
        includeWhere ? /(?<!\\):(?:is|where)\(\s*([^()]*?)\s*\)/gi : /(?<!\\):is\(\s*([^()]*?)\s*\)/gi,
        (full, inner) => {
          const parts = splitTopLevelCommas(inner).map((p) => p.trim()).filter(Boolean);
          if (parts.length > 0 && parts.some((p) => /(?<!\\):focus(?:-visible|-within)?(?![a-z-])/i.test(p))) {
            return "";
          }
          return full;
        }
      );
    const normBaseKeyWithWrappers = (sel, includeWhere = false) => normBaseKey(stripFocusWrappers(sel, includeWhere));
    const sliceBlkSet = new Set(blocks);
    const unfixedAtApplySet = opts.unfixedAtApplyBlocks instanceof Set ? opts.unfixedAtApplyBlocks : null;
    const blockSliceMeta = opts.blockSliceMeta instanceof Map ? opts.blockSliceMeta : null;
    const isBlockUnfixableOutlineRemoval = (other) => {
      if (!other || other.inKeyframes || hasDirectPatched(other)) return false;
      const oRem = findOutlineRemovals(other.body);
      const oApp = findAtApplyOutlineRemovals(other.body);
      if (oRem.length === 0 && oApp.length === 0) return false;
      const oEff = other.resolvedSelector || other.selector || "";
      const oSupp = isSelectorSafeForOutlineNone.getBorderSuppression ? isSelectorSafeForOutlineNone.getBorderSuppression(oEff, other) : {};
      if (hasVisibleFocusIndicator(other.body, oEff, oSupp) || isSelectorSafeForOutlineNone(oEff, other)) return false;
      if (externalBlockSet.has(other)) return true;
      if (unfixedAtApplySet?.has(other)) return true;
      if (oRem.length === 0 && oApp.length > 0) {
        return oApp.some((o) => o.isImportant) || !sliceBlkSet.has(other);
      }
      const oMeta = sliceBlkSet.has(other)
        ? { sliceText, baseOffset, isJsxStyle: Boolean(opts.isJsxStyle), jsStringSpans: opts.jsStringSpans || [] }
        : blockSliceMeta?.get(other) || null;
      const oRawBrs = splitTopLevelCommas(
        oMeta ? oMeta.sliceText.slice(other.selectorStart, other.bodyStart - 1).trim() : String(other.selector || "").trim()
      )
        .map((rb) => rb.trim())
        .filter(Boolean);
      if (oRawBrs.length === 0 || oRawBrs.some((b) => !isSimpleFocusSelector(b))) return true;
      if (!oMeta) return oRem.some((o) => o.isImportant);
      const oBodyStartAbs = oMeta.baseOffset + other.bodyStart;
      const oBodyEndAbs = oMeta.baseOffset + other.bodyEnd;
      const oCleanSpan = oMeta.sliceText.slice(other.selectorStart, other.bodyStart - 1);
      const oLead = oCleanSpan.length - oCleanSpan.trimStart().length;
      const oTrail = oCleanSpan.length - oCleanSpan.trimEnd().length;
      const oRawSel = raw.slice(oMeta.baseOffset + other.selectorStart + oLead, oBodyStartAbs - 1 - oTrail);
      if (/\/\*|\/\//.test(oRawSel)) return true;
      if (
        oMeta.isJsxStyle &&
        (hasJsxSelectorDynamicInterp(raw, oMeta.baseOffset, other, oLead, oMeta.jsStringSpans) || /\\["']/.test(oRawSel))
      ) {
        return true;
      }
      const oResBrs = splitTopLevelCommas(oEff).map((rb) => rb.trim()).filter(Boolean);
      if (oResBrs.length > 0 && oResBrs.every(isDirectFocusVisibleBranch)) {
        // Fixable direct :focus-visible rules are already recorded in directPatchedFvBody
        // by preScanDirectPatchedFvBlocks (and return false above via hasDirectPatched(other)).
        return true;
      }
      const oSumRes = oResBrs.reduce((acc, rb) => acc + countFocusOutsideNot(rb), 0);
      const oSumRaw = oRawBrs.reduce((acc, rb) => acc + countFocusOutsideNot(rb), 0);
      if (
        Boolean(other.resolvedSelector && other.resolvedSelector !== other.selector) &&
        oResBrs.length > 0 &&
        oSumRes * oRawBrs.length > oSumRaw * oResBrs.length
      ) {
        return true;
      }
      if (oRawBrs.some((br) => /(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(br))) || oRawBrs.every(isGuardedFocusBranch)) {
        return true;
      }
      const oBodyChars = other.body.split("");
      for (const om of oRem) {
        const dEnd = findCssDeclEnd(other.body, om.index);
        const stop = dEnd !== -1 ? dEnd : other.body.length;
        for (let k = om.index; k < stop; k++) {
          if (oBodyChars[k] !== "\n") oBodyChars[k] = " ";
        }
      }
      const oHasDyn = oMeta.isJsxStyle && /\$\{/.test(raw.slice(oBodyStartAbs, oBodyEndAbs));
      const oHasOther =
        oBodyChars.join("").trim().length > 0 || (typeof other.fullBody === "string" && other.fullBody !== other.body) || oHasDyn;
      if ((oRem.some((o) => o.isImportant) || oApp.some((o) => o.isImportant)) && (oHasOther || oRawBrs.some((b) => !hasFocusOutsideNot(b)))) {
        return true;
      }
      return false;
    };
    const isBlockPersistentOutlineOverride = (other) => {
      if (!other || other.inKeyframes || hasDirectPatched(other)) return false;
      const oRem = findOutlineRemovals(other.body);
      const oApp = findAtApplyOutlineRemovals(other.body);
      if (oRem.length === 0 && oApp.length === 0) return false;
      const oEff = other.resolvedSelector || other.selector || "";
      const oSupp = isSelectorSafeForOutlineNone.getBorderSuppression ? isSelectorSafeForOutlineNone.getBorderSuppression(oEff, other) : {};
      if (hasVisibleFocusIndicator(other.body, oEff, oSupp) || isSelectorSafeForOutlineNone(oEff, other)) {
        return true;
      }
      return isBlockUnfixableOutlineRemoval(other);
    };
    const isBlockedByCascadeImportant =
      !canRewriteSelector &&
      missingFv.some((fvSel) => {
        const fvBases = new Set(resolvedTargetsForFv(fvSel).map((t) => normBaseKeyWithWrappers(t, true)).filter(Boolean));
        return allCandidateBlocks.some((other) => {
          if (other === blk || hasDirectPatched(other) || !conditionsCover(other, blk)) return false;
          if (!hasAnyImportantOutlineRemoval(other.body)) return false;
          return splitTopLevelCommas(other.resolvedSelector || other.selector || "").some(
            (ob) => !/(?<!\\):not\([^)]*:focus-visible[^)]*\)/i.test(ob) && fvBases.has(normBaseKeyWithWrappers(ob, true))
          );
        });
      });
    if (isBlockedByCascadeImportant) {
      skipped.push({
        line: ruleLine,
        ruleId: "dsaf/no-outline-none-naked",
        reason: "!important outline reset in cascade cannot be overridden cleanly without !important — review manually",
      });
      continue;
    }
    const persistentOverrideSet = new Set(
      allCandidateBlocks.filter(
        (other) => other !== blk && conditionsCover(other, blk) && isBlockPersistentOutlineOverride(other)
      )
    );
    const getSynthOverrideChecker = (synthBlk) => {
      const mappedDoc = docCandidateBlocks.map((b) => {
        if (b === blk) return b;
        if (hasDirectPatched(b)) return { ...b, body: getDirectPatchedBody(b) };
        if (persistentOverrideSet.has(b)) return b;
        const bEff = b.resolvedSelector || b.selector || "";
        return hasVisibleFocusIndicator(b.body, bEff) ? b : { ...b, body: "" };
      });
      mappedDoc.push(synthBlk);
      return createFocusSafetyChecker(mappedDoc, extBlocksArr);
    };
    const isFvBlockedByUnfixableOverride = (fvSel) => {
      if (persistentOverrideSet.size === 0) return false;
      const synthOrder = blkOrder !== null ? blkOrder + 0.5 : 0.5;
      const synthBody = "outline: 2px solid var(--focus, currentColor); outline-offset: 2px;";
      for (const fvTarget of resolvedTargetsForFv(fvSel)) {
        const synthBlk = {
          ...blk,
          selector: fvTarget,
          resolvedSelector: fvTarget,
          body: synthBody,
          fullBody: synthBody,
          docBodyStart: synthOrder,
          bodyStart: synthOrder,
        };
        delete synthBlk._origBlk;
        const synthChecker = getSynthOverrideChecker(synthBlk);
        const synthSupp = synthChecker.getBorderSuppression
          ? synthChecker.getBorderSuppression(fvTarget, synthBlk, blk)
          : {};
        const synthVis = hasVisibleFocusIndicator(synthBody, fvTarget, {
          ...synthSupp,
          suppressedProps: synthSupp.extraOutlineSuppressedProps || [],
          importantSuppressedProps: synthSupp.extraOutlineImportantSuppressedProps || [],
          outlineUnrecoverable: Boolean(synthSupp.extraOutlineUnrecoverable),
        });
        if (!synthVis) return true;
      }
      return false;
    };
    const unblockedMissingFv = missingFv.filter((fvSel) => !isFvBlockedByUnfixableOverride(fvSel));
    if (!canRewriteSelector && missingFv.length > 0 && unblockedMissingFv.length < missingFv.length) {
      skipped.push({
        line: ruleLine,
        ruleId: "dsaf/no-outline-none-naked",
        reason: "overridden by later unfixable focus outline reset — review manually",
      });
      continue;
    }
    const effectiveMissingFv = canRewriteSelector ? unblockedMissingFv : missingFv;
    const localEnd = blockEndAbs - baseOffset;
    const inSingleLineJsStr =
      Boolean(opts.isSingleLineJsString) ||
      (Array.isArray(opts.jsStringSpans) && opts.jsStringSpans.some(([s0, e0]) => localEnd >= s0 && localEnd <= e0));
    const fvSep = inSingleLineJsStr ? " " : `\n${indent}`;
    const fvRule = `${fvSep}${effectiveMissingFv.join(", ")} { outline: 2px solid var(--focus, currentColor); outline-offset: 2px; }`;
    if (canRewriteSelector) {
      edits.push({
        start: selStartAbs,
        end: selEndAbs,
        replacement: newSel,
        ruleId: "dsaf/no-outline-none-naked",
        line: ruleLine,
        findingCount: 1,
        summary:
          effectiveMissingFv.length === 0
            ? `Scope outline suppression to :focus:not(:focus-visible) (existing ${uniqueFv.join(", ")} preserved)`
            : effectiveMissingFv.length < uniqueFv.length
            ? `Scope outline suppression to :focus:not(:focus-visible) and add ${effectiveMissingFv.join(", ")}`
            : `Scope outline suppression to :focus:not(:focus-visible) and add ${uniqueFv.join(", ")}`,
      });
    }
    if (effectiveMissingFv.length > 0) {
      let inheritedFindings = 0;
      const inheritedLines = [];
      const missingNormTargets = new Set(effectiveMissingFv.flatMap((fv) => resolvedTargetsForFv(fv).map(collapseFocusFv)));
      for (let si = scheduledFvEntries.length - 1; si >= 0; si--) {
        const entry = scheduledFvEntries[si];
        if (
          entry.blockEndAbs < blockEndAbs &&
          conditionsCover(blk, entry.blk) &&
          conditionsCover(entry.blk, blk) &&
          compareCascadeLayerOrder(blk, entry.blk) === 0
        ) {
          const keptSelectors = entry.selectors.filter(
            (s) => !entry.resolvedFor(s).some((tn) => missingNormTargets.has(tn))
          );
          if (keptSelectors.length < entry.selectors.length) {
            if (keptSelectors.length === 0) {
              const eIdx = edits.indexOf(entry.edit);
              if (eIdx !== -1) edits.splice(eIdx, 1);
              else if (sharedEdits) {
                const sIdx = sharedEdits.indexOf(entry.edit);
                if (sIdx !== -1) sharedEdits.splice(sIdx, 1);
              }
              inheritedFindings += entry.edit.findingCount;
              if (Array.isArray(entry.edit.coveredLines) && entry.edit.coveredLines.length > 0) {
                inheritedLines.push(...entry.edit.coveredLines);
              } else if (entry.edit.findingCount > 0) {
                for (let k = 0; k < entry.edit.findingCount; k++) inheritedLines.push(entry.edit.line);
              }
              scheduledFvEntries.splice(si, 1);
            } else {
              entry.selectors = keptSelectors;
              entry.normTargets = new Set(keptSelectors.flatMap((s) => entry.resolvedFor(s)));
              entry.edit.replacement = `${entry.fvSep ?? `\n${entry.indent}`}${keptSelectors.join(", ")} { outline: 2px solid var(--focus, currentColor); outline-offset: 2px; }`;
              entry.edit.summary = `Insert visible :focus-visible fallback for ${keptSelectors.join(", ")}`;
            }
          }
        }
      }
      const ownCovered = canRewriteSelector ? [] : [ruleLine];
      const insertEdit = {
        start: blockEndAbs,
        end: blockEndAbs,
        replacement: fvRule,
        ruleId: "dsaf/no-outline-none-naked",
        line: ruleLine,
        findingCount: (canRewriteSelector ? 0 : 1) + inheritedFindings,
        coveredLines: [...ownCovered, ...inheritedLines],
        summary: `Insert visible :focus-visible fallback for ${effectiveMissingFv.join(", ")}`,
      };
      edits.push(insertEdit);
      scheduledFvEntries.push({
        edit: insertEdit,
        selectors: [...effectiveMissingFv],
        resolvedFor: (s) => resolvedTargetsForFv(s).map(collapseFocusFv),
        normTargets: missingNormTargets,
        blk,
        blockEndAbs,
        blkOrder,
        indent,
        fvSep,
      });
    }
  }
  return { edits, skipped };
}

function buildFileFixPlan(absFile, relDisplay, activeFindings, ruleFilter, externalCssBlocks = []) {
  const raw = readFileSync(absFile, "utf8");
  const ext = extname(absFile).toLowerCase();
  const isStyle = ext === ".css" || ext === ".scss";
  const markupOpts = isStyle
    ? null
    : {
        filePath: absFile,
        isMarkupSfc: /\.(?:html?|vue|svelte|astro)$/i.test(absFile),
        braceExprs: !/\.(?:html?|vue)$/i.test(absFile),
        mustacheExprs: /\.vue$/i.test(absFile),
        isAstro: /\.astro$/i.test(absFile),
      };
  const cleanComments = maskCommentPositions(raw, isStyle ? { filePath: absFile, allowJsx: false } : markupOpts || {});

  const wantedFindings = activeFindings.filter((f) => ALLOWED_FIXED_RULES.has(f.ruleId) && (!ruleFilter || ruleFilter.has(f.ruleId)));
  if (wantedFindings.length === 0) {
    return null;
  }

  const lineSet = (ruleId) => new Set(wantedFindings.filter((f) => f.ruleId === ruleId).map((f) => f.line));
  const edits = [];
  const skipped = [];

  const cssSlices = [];
  const styleRanges = [];
  if (isStyle) {
    cssSlices.push({ text: cleanComments, baseOffset: 0, isScoped: false });
  } else {
    for (const blk of extractRealStyleBlocks(cleanComments, null, markupOpts)) {
      const jsxStyleTrim = blk.isJsxStyle ? blk.text.replace(/^\s*\{\s*/, "") : "";
      const isSingleLineJsString = Boolean(blk.isJsxStyle && (jsxStyleTrim.startsWith('"') || jsxStyleTrim.startsWith("'")));
      const jsStringSpans = blk.isJsxStyle ? findStyleJsxSingleLineStringSpans(blk.text) : [];
      cssSlices.push({
        text: cleanStyleBlockTextPreservingLines(blk.text, blk.isJsxStyle),
        baseOffset: blk.bodyStart,
        isScoped: Boolean(blk.isScoped),
        isJsxStyle: Boolean(blk.isJsxStyle),
        isSingleLineJsString,
        jsStringSpans,
      });
      styleRanges.push([blk.openStart, blk.closeEnd]);
    }
  }
  let nonStyleClean = cleanComments;
  if (!isStyle && styleRanges.length > 0) {
    const nChars = cleanComments.split("");
    for (const [rs, re] of styleRanges) maskRangePreservingLines(nChars, rs, re);
    nonStyleClean = nChars.join("");
  }

  const transLines = lineSet("dsaf/no-transition-all");
  const vwLines = lineSet("dsaf/no-100vw");
  const outLines = lineSet("dsaf/no-outline-none-naked");
  const videoLines = lineSet("dsaf/no-autoplay-unmuted");

  const parsedSlices = cssSlices.map((slice) => ({
    slice,
    cssBlocks: extractCssRuleBlocks(slice.text).map((b) => ({ ...b, docBodyStart: slice.baseOffset + b.bodyStart })),
  }));
  const allUnscopedDocBlocks = parsedSlices.filter((p) => !p.slice.isScoped).flatMap((p) => p.cssBlocks);
  const allScopedDocBlocks = parsedSlices.filter((p) => p.slice.isScoped).flatMap((p) => p.cssBlocks);
  const unscopedChecker = createFocusSafetyChecker(allUnscopedDocBlocks, externalCssBlocks);
  const scopedChecker =
    allScopedDocBlocks.length > 0
      ? createFocusSafetyChecker([...allScopedDocBlocks, ...allUnscopedDocBlocks], externalCssBlocks)
      : unscopedChecker;
  const unscopedFocusState = createFocusReplacementState(edits, null);
  const scopedFocusState = createFocusReplacementState(edits, unscopedFocusState);
  unscopedFocusState.preScanned = true;
  scopedFocusState.preScanned = true;
  const blockSliceMeta = new Map();
  for (const { slice, cssBlocks } of parsedSlices) {
    const meta = {
      sliceText: slice.text,
      baseOffset: slice.baseOffset,
      isJsxStyle: Boolean(slice.isJsxStyle),
      jsStringSpans: slice.jsStringSpans || [],
    };
    for (const b of cssBlocks) blockSliceMeta.set(b, meta);
  }
  if (outLines.size > 0) {
    for (const { slice, cssBlocks } of parsedSlices) {
      const targetState = slice.isScoped ? scopedFocusState : unscopedFocusState;
      const targetChecker = slice.isScoped ? scopedChecker : unscopedChecker;
      const docCandidateBlocks = slice.isScoped ? [...allScopedDocBlocks, ...allUnscopedDocBlocks] : allUnscopedDocBlocks;
      const allCandidateBlocks =
        externalCssBlocks.length > 0 ? [...new Set([...docCandidateBlocks, ...externalCssBlocks])] : docCandidateBlocks;
      preScanDirectPatchedFvBlocks({
        sliceText: slice.text,
        raw,
        baseOffset: slice.baseOffset,
        activeOutlineLines: outLines,
        cleanComments,
        blocks: cssBlocks,
        allCandidateBlocks,
        isSelectorSafeForOutlineNone: targetChecker,
        isJsxStyle: Boolean(slice.isJsxStyle),
        jsStringSpans: slice.jsStringSpans || [],
        directPatchedFvBody: targetState.directPatchedFvBody,
      });
    }
  }

  for (const { slice, cssBlocks } of parsedSlices) {
    const isSelectorSafeForOutlineNone = slice.isScoped ? scopedChecker : unscopedChecker;
    const unfixedAtApplyBlocks = new Set();

    for (const blk of cssBlocks) {
      const effSel = blk.resolvedSelector || blk.selector;
      const bodyOffset = slice.baseOffset + blk.bodyStart;
      const maskedBody = maskCssQuotedStringsPreservingLines(blk.body);
      const cssDeclBody = maskAtApplyDeclsPreservingLines(maskCssUrlsPreservingLines(maskedBody));

      if (transLines.size > 0) {
        for (const m of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])(transition(?:-property)?)\s*:\s*((?:[^#\n{};]|#\{[^{}\n]*\}|#(?!\{))*)/gi)) {
          if (!/(?<![a-zA-Z0-9_$-])all(?![a-zA-Z0-9_-])/i.test(stripCssParens(m[2]))) continue;
          const ln = offsetToLine(cleanComments, bodyOffset + m.index);
          if (!transLines.has(ln)) continue;
          // Skip multiline declarations cleanly instead of rewriting only the first line.
          const restInBody = cssDeclBody.slice(m.index + m[0].length);
          const nextNonWs = /^\s*(\S?)/.exec(restInBody)?.[1] || "";
          const terminatedHere = nextNonWs === ";" || nextNonWs === "";
          const prop = m[1].toLowerCase();
          const rawMatchSlice = raw.slice(bodyOffset + m.index, bodyOffset + m.index + m[0].length);
          const hasDynamicInterp = Boolean(slice.isJsxStyle) && /\$\{/.test(rawMatchSlice);
          const val = blk.body.slice(m.index + m[0].indexOf(m[2]), m.index + m[0].length).trim();
          let replacement = null;
          if (!hasDynamicInterp && terminatedHere) {
            const impM = /\s*!\s*important$/i.exec(val);
            const imp = impM ? " !important" : "";
            const cleanVal = (impM ? val.slice(0, impM.index) : val).trim();
            if (prop === "transition-property" && /^all$/i.test(cleanVal)) {
              replacement = `${m[1]}: color, background-color, border-color, opacity, transform${imp}`;
            } else if (prop === "transition") {
              const allMatch = /^all(?:\s+(.+))?$/i.exec(cleanVal);
              if (allMatch) {
                const rest = allMatch[1] ? allMatch[1].trim() : "";
                if (!rest) {
                  replacement = `transition-property: color, background-color, border-color, opacity, transform${imp}`;
                } else if (splitTopLevelCommas(rest).length === 1) {
                  replacement = `transition: color ${rest}, background-color ${rest}, border-color ${rest}, opacity ${rest}, transform ${rest}${imp}`;
                }
              }
            }
          }
          if (replacement) {
            edits.push({
              start: bodyOffset + m.index,
              end: bodyOffset + m.index + m[0].trimEnd().length,
              replacement,
              ruleId: "dsaf/no-transition-all",
              line: ln,
              summary: `Replace transition all with explicit composited/color properties`,
            });
          } else {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-transition-all",
              reason: hasDynamicInterp
                ? "dynamic template interpolation in transition — review manually"
                : terminatedHere
                ? "multi-value transition shorthand"
                : "multiline transition declaration — review manually",
            });
          }
        }
      }

      if (vwLines.size > 0) {
        for (const m of cssDeclBody.matchAll(/(?<![a-zA-Z0-9_$@-])(((?:min-|max-)?(?:width|inline-size))\s*:\s*100vw\b)([^;{}]*)/gi)) {
          const ln = offsetToLine(cleanComments, bodyOffset + m.index);
          if (!vwLines.has(ln)) continue;
          const tailTrim = (m[3] || "").trim();
          const rawMatchSlice = raw.slice(bodyOffset + m.index, bodyOffset + m.index + m[0].length);
          const hasDynamicInterp = Boolean(slice.isJsxStyle) && /\$\{/.test(rawMatchSlice);
          if (!hasDynamicInterp && (tailTrim === "" || /^!\s*important$/i.test(tailTrim))) {
            edits.push({
              start: bodyOffset + m.index,
              end: bodyOffset + m.index + m[1].length,
              replacement: `${m[2]}: 100%`,
              ruleId: "dsaf/no-100vw",
              line: ln,
              summary: `Replace ${m[2]}: 100vw with ${m[2]}: 100%`,
            });
          } else {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-100vw",
              reason: hasDynamicInterp
                ? "dynamic template interpolation in 100vw — review manually"
                : "compound 100vw expression — review manually",
            });
          }
        }
      }

      if (transLines.size > 0 || vwLines.size > 0 || outLines.size > 0) {
        const applyMatches = extractAtApplyStatements(String(blk.body || "")).map((st) => {
          const sanAppText = st.body;
          const appBase = bodyOffset + st.bodyStart;
          const rawAppText = raw.slice(appBase, appBase + sanAppText.length);
          const appText = maskAtApplyQuotedStringsPreservingLines(sanAppText, "j", { preserveBracketQuotes: true });
          const stmtImp = /\s*!\s*important\s*$/i.test(appText);
          const cleanAppText = stmtImp ? appText.replace(/\s*!\s*important\s*$/i, "") : appText;
          return {
            appBase,
            rawAppText,
            sanAppText,
            appText,
            cleanAppText,
            stmtImp,
          };
        });
        const formatSiblingApply = (entry) => {
          if (!entry.stmtImp) return entry.cleanAppText;
          return scanTwTokensWithOffsets(entry.cleanAppText)
            .map(({ tok }) => (/(?:^|:)!|!$/.test(tok) ? tok : `!${tok}`))
            .join(" ");
        };
        for (let amIdx = 0; amIdx < applyMatches.length; amIdx++) {
          const { appBase, rawAppText, sanAppText, appText, cleanAppText, stmtImp } = applyMatches[amIdx];
          const prevApplyText = applyMatches
            .slice(0, amIdx)
            .map(formatSiblingApply)
            .join(" ");
          const afterApplyText = applyMatches
            .slice(amIdx + 1)
            .map(formatSiblingApply)
            .join(" ");
          const appTokens = transLines.size > 0 || vwLines.size > 0 ? scanTwTokensWithOffsets(appText) : [];
          if (transLines.size > 0) {
            for (const { tok, index, end } of appTokens) {
              const parts = splitTwTokenParts(tok);
              if (!parts.valid || !isTwTransitionAllCore(parts.core)) continue;
              const tokStart = appBase + index;
              const ln = offsetToLine(cleanComments, tokStart);
              if (!transLines.has(ln)) continue;
              const rawPref = rawAppText.slice(index, index + parts.coreStart);
              const rawCore = rawAppText.slice(index + parts.coreStart, index + parts.coreEnd);
              const rawSuf = rawAppText.slice(index + parts.coreEnd, end);
              if (/^(?:transition-all|transition-\[all\]|\[transition(?:-property)?:all\])$/i.test(rawCore)) {
                edits.push({
                  start: tokStart,
                  end: appBase + end,
                  replacement: `${rawPref}transition-colors${rawSuf}`,
                  ruleId: "dsaf/no-transition-all",
                  line: ln,
                  summary: `Replace @apply ${rawCore} with transition-colors`,
                });
              } else {
                skipped.push({
                  line: ln,
                  ruleId: "dsaf/no-transition-all",
                  reason: `arbitrary @apply transition (${rawPref}${rawCore}${rawSuf}) — review manually`,
                });
              }
            }
          }
          if (vwLines.size > 0) {
            for (const { tok, index, end } of appTokens) {
              const parts = splitTwTokenParts(tok);
              if (!parts.valid || !isTw100vwCore(parts.core)) continue;
              const tokStart = appBase + index;
              const ln = offsetToLine(cleanComments, tokStart);
              if (!vwLines.has(ln)) continue;
              const rawPref = rawAppText.slice(index, index + parts.coreStart);
              const rawCore = rawAppText.slice(index + parts.coreStart, index + parts.coreEnd);
              const rawSuf = rawAppText.slice(index + parts.coreEnd, end);
              const stdM = /^((?:min-|max-)?w)-(?:\[100vw\]|screen)$/i.exec(rawCore);
              const arbM = /^\[((?:min-|max-)?(?:width|inline-size)):100vw\]$/i.exec(rawCore);
              if (stdM) {
                edits.push({
                  start: tokStart,
                  end: appBase + end,
                  replacement: `${rawPref}${stdM[1].toLowerCase()}-full${rawSuf}`,
                  ruleId: "dsaf/no-100vw",
                  line: ln,
                  summary: `Replace @apply ${rawPref}${rawCore} with ${rawPref}${stdM[1].toLowerCase()}-full`,
                });
              } else if (arbM) {
                edits.push({
                  start: tokStart,
                  end: appBase + end,
                  replacement: `${rawPref}[${arbM[1].toLowerCase()}:100%]${rawSuf}`,
                  ruleId: "dsaf/no-100vw",
                  line: ln,
                  summary: `Replace @apply ${rawPref}${rawCore} with ${rawPref}[${arbM[1].toLowerCase()}:100%]`,
                });
              } else {
                skipped.push({
                  line: ln,
                  ruleId: "dsaf/no-100vw",
                  reason: `arbitrary @apply 100vw utility (${rawPref}${rawCore}${rawSuf}) — review manually`,
                });
              }
            }
          }
          if (outLines.size > 0 && !blk.inKeyframes) {
            const appOut = analyzeTailwindOutline(cleanAppText, afterApplyText, prevApplyText, { forceMainImportant: stmtImp });
            const appUncovered = appOut.uncovered || (appOut.firstRemoval ? [appOut.firstRemoval] : []);
            const appRelStart = appBase - bodyOffset;
            const appRelEnd = appRelStart + sanAppText.length;
            const testCandidateRepl = (remItem, sanReplStr, { checkParentCss = true } = {}) => {
              const insOff = remItem.tokIdx + remItem.tokStr.length;
              const maskedReplStr = maskAtApplyQuotedStringsPreservingLines(sanReplStr, "j", { preserveBracketQuotes: true });
              const candAppText = cleanAppText.slice(0, insOff) + maskedReplStr + cleanAppText.slice(insOff);
              const candOut = analyzeTailwindOutline(candAppText, afterApplyText, prevApplyText, { forceMainImportant: stmtImp });
              if (candOut.uncovered.some((u) => u.tokIdx === remItem.tokIdx)) return false;
              if (!checkParentCss) return true;
              const candStmt = sanAppText.slice(0, insOff) + maskedReplStr + sanAppText.slice(insOff);
              const candBody = String(blk.body || "").slice(0, appRelStart) + candStmt + String(blk.body || "").slice(appRelEnd);
              const candBlk = { ...blk, body: candBody, _origBlk: blk };
              const candBorderSupp = isSelectorSafeForOutlineNone.getBorderSuppression
                ? isSelectorSafeForOutlineNone.getBorderSuppression(effSel, candBlk)
                : applyBorderSupp;
              return (
                hasVisibleFocusIndicator(candBody, effSel, {
                  ignoreApplyOutline: false,
                  requiredCondPrefixes: remItem?.condPrefixes,
                  requiredRemovalTok: remItem?.tokStr,
                  ...candBorderSupp,
                }) || isSelectorSafeForOutlineNone(effSel, candBlk)
              );
            };
            const applyBorderSupp = isSelectorSafeForOutlineNone.getBorderSuppression
              ? isSelectorSafeForOutlineNone.getBorderSuppression(effSel, blk)
              : {};
            if (appOut.hasRemoval) {
              const allApplyRems = appOut.removals || (appOut.firstRemoval ? [appOut.firstRemoval] : []);
              const anyApplyRemInOutLines = allApplyRems.some((r) => outLines.has(offsetToLine(cleanComments, appBase + r.tokIdx)));
              const selfSafe = isSelectorSafeForOutlineNone(effSel, blk);
              const uncoveredTokIdxs = new Set();
              if (appOut.naked && appUncovered.length > 0) {
                for (const u of appUncovered) uncoveredTokIdxs.add(u.tokIdx);
                const firstLn = offsetToLine(cleanComments, appBase + appOut.firstRemoval.tokIdx);
                const anyInOutLines = anyApplyRemInOutLines || outLines.has(firstLn);
                const ignoreApplyOutline = !/(?<!\\):focus-visible(?![a-z-])/i.test(stripNotPseudo(effSel));
                const targetCovered = isSelectorSafeForOutlineNone(effSel, blk, { targetOnly: true });
                const effectiveUncovered = anyInOutLines
                  ? appUncovered.filter((u) => {
                      if (u.targetPrefixes && u.targetPrefixes.size > 0) return !targetCovered;
                      const uCovered =
                        selfSafe ||
                        hasVisibleFocusIndicator(blk.body, effSel, {
                          ignoreApplyOutline,
                          requiredCondPrefixes: u.condPrefixes,
                          requiredRemovalTok: u.tokStr,
                          ...applyBorderSupp,
                        });
                      return !uCovered;
                    })
                  : [];
                if (effectiveUncovered.length > 0) {
                  const seenTargetPrefs = new Set();
                  for (const rem of effectiveUncovered) {
                    const uLn = offsetToLine(cleanComments, appBase + rem.tokIdx);
                    const rawTokStr = rawAppText.slice(rem.tokIdx, rem.tokIdx + rem.tokStr.length);
                    const sanTokStr = sanAppText.slice(rem.tokIdx, rem.tokIdx + rem.tokStr.length);
                    const remInfo = splitTailwindVariants(rem.tokStr);
                    if (remInfo.targetPrefixes.size > 0 && [...remInfo.targetPrefixes].some((tp) => tp.startsWith("["))) {
                      unfixedAtApplyBlocks.add(blk);
                      skipped.push({
                        line: uLn,
                        ruleId: "dsaf/no-outline-none-naked",
                        reason: `arbitrary descendant/child outline removal (${rawTokStr}) — review focus ring manually`,
                      });
                      continue;
                    }
                    const hasTargetPref = remInfo.targetPrefixes.size > 0;
                    const focusSeg = extractUnmaskedFocusSeg(rem.tokStr, rawTokStr, remInfo);
                    const rawRingPrefix = buildOrderedFocusRingPrefix(rem.tokStr, rawTokStr, focusSeg, remInfo);
                    const sanFocusSeg = extractUnmaskedFocusSeg(rem.tokStr, sanTokStr, remInfo);
                    const sanRingPrefix = buildOrderedFocusRingPrefix(rem.tokStr, sanTokStr, sanFocusSeg, remInfo);
                    const prefKey = rawRingPrefix;
                    if (seenTargetPrefs.has(prefKey)) continue;
                    const isFocusRule =
                      /(?<!\\):focus(?:-visible)?(?![a-z-])/i.test(stripNotPseudo(effSel)) ||
                      DATA_FOCUS_ATTR_RE.test(stripNotPseudo(effSel));
                    const allApplyToks = applyMatches.flatMap((am) =>
                      am.cleanAppText
                        .trim()
                        .split(/\s+/)
                        .filter(Boolean)
                        .map((tok) => (am.stmtImp && !/(?:^|:)!|!$/.test(tok) ? `!${tok}` : tok))
                    );
                    const conflictingRingTok = allApplyToks.find((tok) => {
                      const util = getTwUtilityPart(tok).toLowerCase();
                      const isRingKiller = /^ring(?:-|$)/i.test(util) && !/^ring-(?:offset-|inset\b)/i.test(util);
                      const isShadowKiller = /^shadow-none$/i.test(util) || /^shadow-\[|^\[box-shadow:/i.test(util);
                      if (!isRingKiller && !isShadowKiller) return false;
                      if (!isInvisibleTwFocusUtility(tok)) return false;
                      const info = splitTailwindVariants(tok);
                      if (info.relScope && info.relScope !== remInfo.relScope) return false;
                      const tokHasImp = /(?:^|:)!|!$/.test(tok);
                      const isRingWidthOnly = /^ring-(?:0|\[0(?:px|rem|em)?\])$/i.test(util);
                      if (isShadowKiller) {
                        const killsFocus =
                          (remInfo.focusKind !== null && info.focusKind === remInfo.focusKind) ||
                          info.focusKind === "focus" ||
                          info.focusKind === "focus-visible" ||
                          (isFocusRule && info.focusKind === null) ||
                          (info.focusKind === null && tokHasImp && !rem.isImportant);
                        if (!killsFocus) return false;
                      } else if (
                        (remInfo.focusKind === null || info.focusKind !== remInfo.focusKind) &&
                        info.focusKind !== "focus" &&
                        info.focusKind !== "focus-visible" &&
                        !isFocusRule &&
                        !(info.focusKind === null && (tokHasImp || !isRingWidthOnly))
                      ) {
                        return false;
                      }
                      if (info.targetPrefixes.size !== remInfo.targetPrefixes.size || ![...info.targetPrefixes].every((x) => remInfo.targetPrefixes.has(x))) {
                        return false;
                      }
                      if (info.focusTargetOrder && remInfo.focusTargetOrder && info.focusTargetOrder !== remInfo.focusTargetOrder) {
                        return false;
                      }
                      const aCond = info.condPrefixes;
                      const bCond = remInfo.condPrefixes;
                      const negateCond = (c) => {
                        const m = /^(__after_target_\d+:)(.+)$/.exec(c);
                        return m ? `${m[1]}not-${m[2]}` : `not-${c}`;
                      };
                      if ((aCond.has("dark") && bCond.has("light")) || (aCond.has("light") && bCond.has("dark"))) return false;
                      for (const c of aCond) {
                        if (bCond.has(negateCond(c))) return false;
                      }
                      for (const c of bCond) {
                        if (aCond.has(negateCond(c))) return false;
                      }
                      return true;
                    });
                    if (conflictingRingTok) {
                      const conflictingIsShadow = /^(?:shadow-none|shadow-\[|\[box-shadow:)/i.test(getTwUtilityPart(conflictingRingTok));
                      unfixedAtApplyBlocks.add(blk);
                      skipped.push({
                        line: uLn,
                        ruleId: "dsaf/no-outline-none-naked",
                        reason: `conflicting @apply focus ${conflictingIsShadow ? "shadow" : "ring"} suppression (${conflictingRingTok.replace(/\u001f/g, " ")}) — review focus ring manually`,
                      });
                      continue;
                    }
                    const ringDesc = `${rawRingPrefix}ring-2 ${rawRingPrefix}ring-offset-2`;
                    const ringRepl = ` ${ringDesc}`;
                    const sanRingRepl = ` ${sanRingPrefix}ring-2 ${sanRingPrefix}ring-offset-2`;
                    let chosenDesc = ringDesc;
                    let chosenRepl = ringRepl;
                    if (!testCandidateRepl(rem, sanRingRepl, { checkParentCss: !hasTargetPref })) {
                      const usesV4TrailingImp = !stmtImp && rem.isImportant && /!$/.test(rawTokStr);
                      const impBefore = !stmtImp && rem.isImportant && !usesV4TrailingImp ? "!" : "";
                      const impAfter = usesV4TrailingImp ? "!" : "";
                      const outlineDesc = `${rawRingPrefix}${impBefore}outline-2${impAfter} ${rawRingPrefix}${impBefore}outline-offset-2${impAfter}`;
                      const outlineRepl = ` ${outlineDesc}`;
                      const sanOutlineRepl = ` ${sanRingPrefix}${impBefore}outline-2${impAfter} ${sanRingPrefix}${impBefore}outline-offset-2${impAfter}`;
                      if (testCandidateRepl(rem, sanOutlineRepl, { checkParentCss: !hasTargetPref })) {
                        chosenDesc = outlineDesc;
                        chosenRepl = outlineRepl;
                      } else {
                        unfixedAtApplyBlocks.add(blk);
                        skipped.push({
                          line: uLn,
                          ruleId: "dsaf/no-outline-none-naked",
                          reason: hasTargetPref
                            ? `@apply ${rawTokStr} focus indicator would remain suppressed — review focus ring manually`
                            : `@apply ${rawTokStr} focus indicator is suppressed by CSS declarations — review focus ring manually`,
                        });
                        continue;
                      }
                    }
                    seenTargetPrefs.add(prefKey);
                    const insertPos = appBase + rem.tokIdx + rem.tokStr.length;
                    edits.push({
                      start: insertPos,
                      end: insertPos,
                      replacement: chosenRepl,
                      ruleId: "dsaf/no-outline-none-naked",
                      line: uLn,
                      summary: `Pair @apply ${rawTokStr} with ${chosenDesc}`,
                    });
                  }
                }
              }
              if (anyApplyRemInOutLines && !selfSafe) {
                const pairedNonTargetRems = allApplyRems.filter(
                  (r) => r && !(r.targetPrefixes?.size > 0) && !uncoveredTokIdxs.has(r.tokIdx)
                );
                const suppressedRems = pairedNonTargetRems.filter(
                  (r) =>
                    !hasVisibleFocusIndicator(blk.body, effSel, {
                      ignoreApplyOutline: false,
                      requiredCondPrefixes: r.condPrefixes,
                      requiredRemovalTok: r.tokStr,
                      ...applyBorderSupp,
                    })
                );
                const seenSuppressedPrefs = new Set();
                for (const rem of suppressedRems) {
                  const remLn = offsetToLine(cleanComments, appBase + rem.tokIdx);
                  const rawTokStr = rawAppText.slice(rem.tokIdx, rem.tokIdx + rem.tokStr.length);
                  const sanTokStr = sanAppText.slice(rem.tokIdx, rem.tokIdx + rem.tokStr.length);
                  const remInfo = splitTailwindVariants(rem.tokStr);
                  const focusSeg = extractUnmaskedFocusSeg(rem.tokStr, rawTokStr, remInfo);
                  const rawRingPrefix = buildOrderedFocusRingPrefix(rem.tokStr, rawTokStr, focusSeg, remInfo);
                  const sanFocusSeg = extractUnmaskedFocusSeg(rem.tokStr, sanTokStr, remInfo);
                  const sanRingPrefix = buildOrderedFocusRingPrefix(rem.tokStr, sanTokStr, sanFocusSeg, remInfo);
                  const usesV4TrailingImp = !stmtImp && rem.isImportant && /!$/.test(rawTokStr);
                  const impBefore = !stmtImp && rem.isImportant && !usesV4TrailingImp ? "!" : "";
                  const impAfter = usesV4TrailingImp ? "!" : "";
                  const supPrefKey = `${rawRingPrefix}|${impBefore}|${impAfter}`;
                  if (seenSuppressedPrefs.has(supPrefKey)) continue;
                  const candidates = [
                    {
                      raw: `${rawRingPrefix}${impBefore}outline-2${impAfter} ${rawRingPrefix}${impBefore}outline-offset-2${impAfter}`,
                      san: `${sanRingPrefix}${impBefore}outline-2${impAfter} ${sanRingPrefix}${impBefore}outline-offset-2${impAfter}`,
                    },
                    {
                      raw: `${rawRingPrefix}ring-2 ${rawRingPrefix}ring-offset-2`,
                      san: `${sanRingPrefix}ring-2 ${sanRingPrefix}ring-offset-2`,
                    },
                  ];
                  const winningCand = candidates.find((cand) => testCandidateRepl(rem, ` ${cand.san}`));
                  if (winningCand) {
                    const winningDesc = winningCand.raw;
                    seenSuppressedPrefs.add(supPrefKey);
                    const insertPos = appBase + rem.tokIdx + rem.tokStr.length;
                    edits.push({
                      start: insertPos,
                      end: insertPos,
                      replacement: ` ${winningDesc}`,
                      ruleId: "dsaf/no-outline-none-naked",
                      line: remLn,
                      summary: `Pair @apply ${rawTokStr} with ${winningDesc}`,
                    });
                  } else {
                    unfixedAtApplyBlocks.add(blk);
                    skipped.push({
                      line: remLn,
                      ruleId: "dsaf/no-outline-none-naked",
                      reason: `@apply ${rawTokStr} paired indicator is suppressed by CSS declarations — review focus ring manually`,
                    });
                  }
                }
              }
            }
          }
        }
      }
    }

    if (outLines.size > 0) {
      const fPlan = buildFocusReplacementEdits(slice.text, raw, slice.baseOffset, outLines, cleanComments, externalCssBlocks, {
        blocks: cssBlocks,
        docBlocks: slice.isScoped ? [...allScopedDocBlocks, ...allUnscopedDocBlocks] : allUnscopedDocBlocks,
        checker: isSelectorSafeForOutlineNone,
        focusState: slice.isScoped ? scopedFocusState : unscopedFocusState,
        isSingleLineJsString: Boolean(slice.isSingleLineJsString),
        jsStringSpans: slice.jsStringSpans || [],
        isJsxStyle: Boolean(slice.isJsxStyle),
        unfixedAtApplyBlocks,
        blockSliceMeta,
      });
      edits.push(...fPlan.edits);
      skipped.push(...fPlan.skipped);
    }
  }

  if (!isStyle) {
    const decodeTwSpan = (content, isJsString) => {
      const masked = maskTailwindQuotedContentPreservingLines(content, "j", Boolean(isJsString), { preserveBracketQuotes: true });
      return isJsString ? decodeJsTwEscapesWithMap(masked) : { text: masked, rawStarts: null, rawEnds: null };
    };
    const mapDecRange = (decMap, decStart, decEnd) => {
      if (!decMap.rawStarts) return [decStart, decEnd];
      if (decStart >= decEnd) {
        const pos = decStart < decMap.rawStarts.length ? decMap.rawStarts[decStart] : decMap.text.length;
        return [pos, pos];
      }
      return [decMap.rawStarts[decStart], decMap.rawEnds[decEnd - 1]];
    };
    const tailwindSpans = (transLines.size > 0 || vwLines.size > 0) ? extractTailwindClassSpans(nonStyleClean, { ...markupOpts, includeAllCvaArgs: true }) : [];
    if (transLines.size > 0) {
      const seenTrans = new Set();
      for (const span of tailwindSpans) {
        const decMap = decodeTwSpan(span.content, span.isJsString);
        for (const { tok, index, end } of scanTwTokensWithOffsets(decMap.text)) {
          const parts = splitTwTokenParts(tok);
          if (!parts.valid || !isTwTransitionAllCore(parts.core)) continue;
          const [rawTokStart, rawTokEnd] = mapDecRange(decMap, index, end);
          const absOff = span.contentStart + rawTokStart;
          const absEnd = span.contentStart + rawTokEnd;
          if (seenTrans.has(absOff)) continue;
          const ln = offsetToLine(nonStyleClean, absOff);
          if (!transLines.has(ln)) continue;
          seenTrans.add(absOff);
          const [rawPrefStart, rawPrefEnd] = mapDecRange(decMap, index, index + parts.coreStart);
          const [rawCoreStart, rawCoreEnd] = mapDecRange(decMap, index + parts.coreStart, index + parts.coreEnd);
          const [rawSufStart, rawSufEnd] = mapDecRange(decMap, index + parts.coreEnd, end);
          const rawPref = raw.slice(span.contentStart + rawPrefStart, span.contentStart + rawPrefEnd);
          const rawCore = raw.slice(span.contentStart + rawCoreStart, span.contentStart + rawCoreEnd);
          const rawSuf = raw.slice(span.contentStart + rawSufStart, span.contentStart + rawSufEnd);
          if (/^(?:transition-all|transition-\[all\]|\[transition(?:-property)?:all\])$/i.test(parts.core)) {
            edits.push({
              start: absOff,
              end: absEnd,
              replacement: `${rawPref}transition-colors${rawSuf}`,
              ruleId: "dsaf/no-transition-all",
              line: ln,
              summary: `Replace Tailwind ${rawPref}${rawCore}${rawSuf} with ${rawPref}transition-colors${rawSuf}`,
            });
          } else {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-transition-all",
              reason: `arbitrary Tailwind transition (${rawPref}${rawCore}${rawSuf}) — review manually`,
            });
          }
        }
      }
    }

    if (vwLines.size > 0) {
      const seenVw = new Set();
      for (const span of tailwindSpans) {
        const decMap = decodeTwSpan(span.content, span.isJsString);
        for (const { tok, index, end } of scanTwTokensWithOffsets(decMap.text)) {
          const parts = splitTwTokenParts(tok);
          if (!parts.valid || !isTw100vwCore(parts.core)) continue;
          const [rawTokStart, rawTokEnd] = mapDecRange(decMap, index, end);
          const absOff = span.contentStart + rawTokStart;
          const absEnd = span.contentStart + rawTokEnd;
          if (seenVw.has(absOff)) continue;
          const ln = offsetToLine(nonStyleClean, absOff);
          if (!vwLines.has(ln)) continue;
          seenVw.add(absOff);
          const [rawPrefStart, rawPrefEnd] = mapDecRange(decMap, index, index + parts.coreStart);
          const [rawCoreStart, rawCoreEnd] = mapDecRange(decMap, index + parts.coreStart, index + parts.coreEnd);
          const [rawSufStart, rawSufEnd] = mapDecRange(decMap, index + parts.coreEnd, end);
          const rawPref = raw.slice(span.contentStart + rawPrefStart, span.contentStart + rawPrefEnd);
          const rawCore = raw.slice(span.contentStart + rawCoreStart, span.contentStart + rawCoreEnd);
          const rawSuf = raw.slice(span.contentStart + rawSufStart, span.contentStart + rawSufEnd);
          const stdM = /^((?:min-|max-)?w)-(?:\[100vw\]|screen)$/i.exec(parts.core);
          const arbM = /^\[((?:min-|max-)?(?:width|inline-size)):100vw\]$/i.exec(parts.core);
          if (stdM) {
            edits.push({
              start: absOff,
              end: absEnd,
              replacement: `${rawPref}${stdM[1].toLowerCase()}-full${rawSuf}`,
              ruleId: "dsaf/no-100vw",
              line: ln,
              summary: `Replace ${rawPref}${rawCore}${rawSuf} with ${rawPref}${stdM[1].toLowerCase()}-full${rawSuf}`,
            });
          } else if (arbM) {
            edits.push({
              start: absOff,
              end: absEnd,
              replacement: `${rawPref}[${arbM[1].toLowerCase()}:100%]${rawSuf}`,
              ruleId: "dsaf/no-100vw",
              line: ln,
              summary: `Replace ${rawPref}${rawCore}${rawSuf} with ${rawPref}[${arbM[1].toLowerCase()}:100%]${rawSuf}`,
            });
          } else {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-100vw",
              reason: `arbitrary Tailwind 100vw utility (${rawPref}${rawCore}${rawSuf}) — review manually`,
            });
          }
        }
      }
    }

    if (outLines.size > 0) {
      for (const attr of extractTailwindClassSpans(nonStyleClean, { ...markupOpts, includeAllCvaArgs: true })) {
        const decMap = decodeTwSpan(attr.content, attr.isJsString);
        const maskedContent = decMap.text;
        const maskedSiblings = maskTailwindQuotedContentPreservingLines(attr.siblingClasses || "", "j", false, { preserveBracketQuotes: true });
        const twOut = analyzeTailwindOutline(maskedContent, maskedSiblings);
        const twUncovered = twOut.uncovered || (twOut.firstRemoval ? [twOut.firstRemoval] : []);
        if (!twOut.hasRemoval || !twOut.naked || twUncovered.length === 0) continue;
        const firstLn = offsetToLine(nonStyleClean, attr.contentStart + mapDecRange(decMap, twOut.firstRemoval.tokIdx, twOut.firstRemoval.tokIdx)[0]);
        const anyInOutLines =
          twUncovered.some((u) => outLines.has(offsetToLine(nonStyleClean, attr.contentStart + mapDecRange(decMap, u.tokIdx, u.tokIdx)[0]))) ||
          outLines.has(firstLn);
        if (!anyInOutLines) continue;
        const seenTargetPrefs = new Set();
        for (const rem of twUncovered) {
          const { tokStr, tokIdx } = rem;
          const [rawTokStart, rawTokEnd] = mapDecRange(decMap, tokIdx, tokIdx + tokStr.length);
          const start = attr.contentStart + rawTokStart;
          const end = attr.contentStart + rawTokEnd;
          const origTokStr = raw.slice(start, end);
          const sanOrigTokStr = attr.content.slice(rawTokStart, rawTokEnd);
          const sliceRawSeg = (a, b) => {
            const [rs, re] = mapDecRange(decMap, tokIdx + a, tokIdx + b);
            return raw.slice(attr.contentStart + rs, attr.contentStart + re);
          };
          const sliceSanSeg = (a, b) => {
            const [rs, re] = mapDecRange(decMap, tokIdx + a, tokIdx + b);
            return attr.content.slice(rs, re);
          };
          const ln = offsetToLine(nonStyleClean, start);
          const remInfo = splitTailwindVariants(tokStr);
          if (remInfo.targetPrefixes.size > 0 && [...remInfo.targetPrefixes].some((tp) => tp.startsWith("["))) {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-outline-none-naked",
              reason: `arbitrary descendant/child outline removal (${origTokStr}) — review focus ring manually`,
            });
            continue;
          }
          const focusSeg = extractUnmaskedFocusSeg(tokStr, origTokStr, remInfo, sliceRawSeg);
          const rawRingPrefix = buildOrderedFocusRingPrefix(tokStr, origTokStr, focusSeg, remInfo, sliceRawSeg);
          const prefKey = rawRingPrefix;
          if (seenTargetPrefs.has(prefKey)) continue;
          const allAttrToks = `${maskedContent} ${maskedSiblings}`.trim().split(/\s+/).filter(Boolean);
          const conflictingRingTok = allAttrToks.find((tok) => {
            const util = getTwUtilityPart(tok).toLowerCase();
            const isRingKiller = /^ring(?:-|$)/i.test(util) && !/^ring-(?:offset-|inset\b)/i.test(util);
            const isShadowKiller = /^shadow-none$/i.test(util) || /^shadow-\[|^\[box-shadow:/i.test(util);
            if (!isRingKiller && !isShadowKiller) return false;
            if (!isInvisibleTwFocusUtility(tok)) return false;
            const info = splitTailwindVariants(tok);
            if (info.relScope && info.relScope !== remInfo.relScope) return false;
            const tokHasImp = /(?:^|:)!|!$/.test(tok);
            const isRingWidthOnly = /^ring-(?:0|\[0(?:px|rem|em)?\])$/i.test(util);
            if (isShadowKiller) {
              const killsFocus =
                (remInfo.focusKind !== null && info.focusKind === remInfo.focusKind) ||
                info.focusKind === "focus" ||
                info.focusKind === "focus-visible" ||
                (info.focusKind === null && tokHasImp);
              if (!killsFocus) return false;
            } else if (
              (remInfo.focusKind === null || info.focusKind !== remInfo.focusKind) &&
              info.focusKind !== "focus" &&
              info.focusKind !== "focus-visible" &&
              !(info.focusKind === null && (tokHasImp || !isRingWidthOnly))
            ) {
              return false;
            }
            if (info.targetPrefixes.size !== remInfo.targetPrefixes.size || ![...info.targetPrefixes].every((x) => remInfo.targetPrefixes.has(x))) {
              return false;
            }
            if (info.focusTargetOrder && remInfo.focusTargetOrder && info.focusTargetOrder !== remInfo.focusTargetOrder) {
              return false;
            }
            const aCond = info.condPrefixes;
            const bCond = remInfo.condPrefixes;
            const negateCond = (c) => {
              const m = /^(__after_target_\d+:)(.+)$/.exec(c);
              return m ? `${m[1]}not-${m[2]}` : `not-${c}`;
            };
            if ((aCond.has("dark") && bCond.has("light")) || (aCond.has("light") && bCond.has("dark"))) return false;
            for (const c of aCond) {
              if (bCond.has(negateCond(c))) return false;
            }
            for (const c of bCond) {
              if (aCond.has(negateCond(c))) return false;
            }
            return true;
          });
          if (conflictingRingTok) {
            const conflictingIsShadow = /^(?:shadow-none|shadow-\[|\[box-shadow:)/i.test(getTwUtilityPart(conflictingRingTok));
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-outline-none-naked",
              reason: `conflicting focus ${conflictingIsShadow ? "shadow" : "ring"} suppression (${conflictingRingTok.replace(/\u001f/g, " ")}) — review focus ring manually`,
            });
            continue;
          }
          const candRingPair = `${rawRingPrefix}ring-2 ${rawRingPrefix}ring-offset-2`;
          const candReplText = `${origTokStr} ${candRingPair}`;
          const sanFocusSeg = extractUnmaskedFocusSeg(tokStr, sanOrigTokStr, remInfo, sliceSanSeg);
          const sanRingPrefix = buildOrderedFocusRingPrefix(tokStr, sanOrigTokStr, sanFocusSeg, remInfo, sliceSanSeg);
          const sanCandReplText = `${sanOrigTokStr} ${sanRingPrefix}ring-2 ${sanRingPrefix}ring-offset-2`;
          const maskedCandRepl = decodeTwSpan(sanCandReplText, attr.isJsString).text;
          const candMasked = maskedContent.slice(0, tokIdx) + maskedCandRepl + maskedContent.slice(tokIdx + tokStr.length);
          const candOut = analyzeTailwindOutline(candMasked, maskedSiblings);
          if (candOut.uncovered.some((u) => u.tokIdx === tokIdx)) {
            skipped.push({
              line: ln,
              ruleId: "dsaf/no-outline-none-naked",
              reason: `paired focus ring for ${origTokStr} would remain suppressed — review focus ring manually`,
            });
            continue;
          }
          seenTargetPrefs.add(prefKey);
          edits.push({
            start,
            end,
            replacement: candReplText,
            ruleId: "dsaf/no-outline-none-naked",
            line: ln,
            summary: `Pair Tailwind ${origTokStr} with ${candRingPair}`,
          });
        }
      }
    }

    if (videoLines.size > 0) {
      const isJsxFile = ext === ".tsx" || ext === ".jsx" || ext === ".js";
      const playsAttr = isJsxFile ? "playsInline" : "playsinline";
      for (const vt of extractVideoTags(nonStyleClean, { ...markupOpts, caseSensitive: !/^\.html?$/i.test(ext) })) {
        const ln = offsetToLine(nonStyleClean, vt.start);
        if (!videoLines.has(ln)) continue;
        if (isUnmutedAutoplayVideo(vt.attrs)) {
          const cleanAttrs = stripQuotedAttrValues(vt.attrs);
          if (/(?:^|\s)(?:(?:(?:v-bind|bind)?:)?muted\s*=\s*\{|(?:v-bind|bind)?:muted(?=\s|=|\/|$)|\{\s*muted\s*\})/i.test(cleanAttrs)) {
            skipped.push({ line: ln, ruleId: "dsaf/no-autoplay-unmuted", reason: "reactive muted expression — update manually" });
            continue;
          }
          const insertAt = vt.start + "<video".length;
          const extra = /(?:^|\s)(?:(?:(?:v-bind|bind)?:)?playsinline(?=\s|=|\/|$)|\{\s*playsinline\s*\})/i.test(cleanAttrs)
            ? " muted"
            : ` muted ${playsAttr}`;
          edits.push({
            start: insertAt,
            end: insertAt,
            replacement: extra,
            ruleId: "dsaf/no-autoplay-unmuted",
            line: ln,
            summary: extra === " muted" ? "Add muted to autoplaying <video>" : `Add muted ${playsAttr} to autoplaying <video>`,
          });
        }
      }
    }
  }

  const patchedCounts = new Map();
  for (const e of edits) {
    if (Array.isArray(e.coveredLines) && e.coveredLines.length > 0) {
      for (const cl of e.coveredLines) {
        const key = `${e.ruleId}:${cl}`;
        patchedCounts.set(key, (patchedCounts.get(key) || 0) + 1);
      }
      continue;
    }
    const key = `${e.ruleId}:${e.line}`;
    const weight = typeof e.findingCount === "number" ? e.findingCount : 1;
    if (weight > 0) {
      patchedCounts.set(key, (patchedCounts.get(key) || 0) + weight);
    }
  }
  const skippedCounts = new Map();
  for (const s of skipped) {
    const key = `${s.ruleId}:${s.line}`;
    skippedCounts.set(key, (skippedCounts.get(key) || 0) + 1);
  }
  const findingCounts = new Map();
  for (const f of wantedFindings) {
    const key = `${f.ruleId}:${f.line}`;
    findingCounts.set(key, (findingCounts.get(key) || 0) + 1);
  }
  for (const [key, totalCount] of findingCounts.entries()) {
    const covered = (patchedCounts.get(key) || 0) + (skippedCounts.get(key) || 0);
    if (totalCount > covered) {
      const f = wantedFindings.find((item) => `${item.ruleId}:${item.line}` === key);
      for (let extra = 0; extra < totalCount - covered; extra++) {
        skipped.push({
          ruleId: f.ruleId,
          line: f.line,
          reason: "requires manual remediation (inline style, CSS-in-JS, or non-autofixable pattern)",
        });
      }
    }
  }

  if (edits.length === 0 && skipped.length === 0) return null;
  const { content: newContent, applied } = applyReplacements(raw, edits);
  if (newContent !== raw && skipped.length > 0) {
    const remaining = scanUiContent(newContent, relDisplay, { tier: "floor", externalCssBlocks }).active.filter(
      (f) => !ruleFilter || ruleFilter.has(f.ruleId)
    );
    if (remaining.length === 0) {
      skipped.length = 0;
    } else {
      const lineBounds = (lineNum) => {
        let start = 0;
        let ln = 1;
        if (lineNum > 1) {
          start = raw.length;
          for (let k = 0; k < raw.length; k++) {
            if (raw[k] === "\n") {
              ln++;
              if (ln === lineNum) {
                start = k + 1;
                break;
              }
            }
          }
        }
        let end = raw.indexOf("\n", start);
        if (end === -1) end = raw.length;
        return { start, end };
      };
      const shiftedRangeAt = (origLine) => {
        const { start: lineStart, end: lineEnd } = lineBounds(origLine);
        let deltaBefore = 0;
        let minSame = 0;
        let maxSame = 0;
        for (const ed of applied) {
          const d = (ed.replacement.split("\n").length - 1) - (raw.slice(ed.start, ed.end).split("\n").length - 1);
          if (ed.end <= lineStart) {
            deltaBefore += d;
          } else if (ed.start <= lineEnd) {
            const spanRemovedBefore = ed.start < lineStart ? raw.slice(ed.start, lineStart).split("\n").length - 1 : 0;
            const localDelta = d + spanRemovedBefore;
            minSame += Math.min(0, d);
            maxSame += Math.max(0, ed.start < lineStart ? localDelta : d);
          }
        }
        return { low: origLine + deltaBefore + minSame, high: origLine + deltaBefore + maxSame };
      };
      const remPool = remaining.slice();
      const keptSkipped = [];
      for (const sk of skipped) {
        const { low, high } = shiftedRangeAt(sk.line);
        let remIdx = remPool.findIndex((f) => f.ruleId === sk.ruleId && f.line === low);
        if (remIdx === -1) {
          remIdx = remPool.findIndex((f) => f.ruleId === sk.ruleId && f.line >= low && f.line <= high);
        }
        if (remIdx !== -1) {
          const matched = remPool[remIdx];
          remPool.splice(remIdx, 1);
          Object.defineProperty(sk, Symbol.for("dsaf.fixFloor.postLine"), {
            value: matched.line,
            enumerable: false,
            configurable: true,
            writable: true,
          });
          keptSkipped.push(sk);
        }
      }
      skipped.length = 0;
      skipped.push(...keptSkipped);
    }
  }
  return {
    file: absFile,
    rel: relDisplay,
    patchCount: applied.length,
    patches: applied.map(({ ruleId, line, summary }) => ({ ruleId, line, summary })),
    skipped,
    changed: newContent !== raw,
    newContent,
  };
}

function hasSymlinkSegmentWithinRoot(rootDir, candidatePath) {
  const absRoot = resolve(rootDir);
  const absCand = resolve(candidatePath);
  const relNorm = relative(absRoot, absCand).replace(/\\/g, "/");
  if (!relNorm || relNorm === ".." || relNorm.startsWith("../") || isAbsolute(relNorm)) return false;
  let cur = absRoot;
  for (const seg of relNorm.split("/").filter(Boolean)) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function planFloorFixes(target = ".", options = {}) {
  const absTarget = resolve(target);
  const startDir = existsSync(absTarget) && statSync(absTarget).isFile() ? dirname(absTarget) : absTarget;
  const rootContexts = options.ignoreProtected ? [] : findRulesContexts(startDir);
  const dirRulesCache = new Map();
  const getRulesContextsForDir = (dir) => {
    if (dirRulesCache.has(dir)) return dirRulesCache.get(dir);
    const ctxs = findRulesContexts(dir);
    dirRulesCache.set(dir, ctxs);
    return ctxs;
  };
  const normalizedRules = [];
  if (Array.isArray(options.rules)) {
    for (const r of options.rules) {
      const rawR = String(r ?? "").trim().toLowerCase();
      if (!rawR) {
        throw new Error(`Invalid --rule '${r}'. Expected one of: ${[...ALLOWED_FIXED_RULES].join(", ")}`);
      }
      const norm = rawR.includes("/") ? rawR : `dsaf/${rawR}`;
      if (!ALLOWED_FIXED_RULES.has(norm)) {
        throw new Error(`Unknown --rule '${r}'. Expected one of: ${[...ALLOWED_FIXED_RULES].join(", ")}`);
      }
      normalizedRules.push(norm);
    }
  }
  const ruleFilter = normalizedRules.length > 0 ? new Set(normalizedRules) : null;
  let maxFiles = Infinity;
  if (options.maxFiles !== undefined) {
    if (typeof options.maxFiles !== "number" || (options.maxFiles !== Infinity && (!Number.isInteger(options.maxFiles) || options.maxFiles < 0))) {
      throw new Error(`Invalid maxFiles budget '${options.maxFiles}'. Expected a non-negative integer.`);
    }
    maxFiles = options.maxFiles;
  }

  const externalCssBlocks = options.dsCss === false ? [] : discoverExternalDsCss(startDir, options.dsCss ?? []);
  const baseline = checkTarget(target, { tier: "floor", dsCss: options.dsCss });
  const uiFiles = collectUiFiles(target);
  const absByRel = new Map(uiFiles.map((f) => [f.rel, f.full]));

  const findingsByFile = new Map();
  for (const f of baseline.active) {
    if (f.tier !== "floor") continue;
    if (!findingsByFile.has(f.file)) findingsByFile.set(f.file, []);
    findingsByFile.get(f.file).push(f);
  }

  const filePlans = [];
  const protectedSkipped = [];
  const manualSkipped = [];

  const targetIsDir = existsSync(absTarget) && statSync(absTarget).isDirectory();
  const rootCheckBase = targetIsDir ? absTarget : dirname(absTarget);

  for (const [relOrPath, findings] of findingsByFile.entries()) {
    const absFile = absByRel.get(relOrPath) || resolve(relOrPath);
    let lst = null;
    try {
      lst = lstatSync(absFile);
    } catch {
      continue;
    }
    if (!existsSync(absFile) || !statSync(absFile).isFile()) continue;
    const realFile = canonPathSimple(absFile);
    const escapesTargetRoot = targetIsDir && !isWithinRootDir(rootCheckBase, realFile);
    const traversesSymlink = lst.isSymbolicLink() || (targetIsDir && hasSymlinkSegmentWithinRoot(rootCheckBase, absFile));
    const checkProtect = (cand) =>
      !options.ignoreProtected &&
      [...rootContexts, ...getRulesContextsForDir(dirname(cand))].some((ctx) => isProtectedPath(cand, ctx));
    const isProtected = checkProtect(absFile) || checkProtect(realFile);
    if (isProtected || escapesTargetRoot || traversesSymlink) {
      const reason = isProtected
        ? "protectedFiles match in .dsaf/rules.json"
        : escapesTargetRoot
        ? "symlink target escapes target root"
        : "refusing to modify file via symlink";
      protectedSkipped.push({ file: relOrPath, findingsCount: findings.length, reason });
      continue;
    }
    if (targetIsDir && !isWithinRootDir(absTarget, absFile)) {
      protectedSkipped.push({ file: relOrPath, findingsCount: findings.length, reason: "path escapes target root" });
      continue;
    }
    const plan = buildFileFixPlan(absFile, relOrPath, findings, ruleFilter, externalCssBlocks);
    if (!plan) continue;
    if (plan.skipped.length > 0) {
      const postLineSym = Symbol.for("dsaf.fixFloor.postLine");
      for (const s of plan.skipped) {
        const entry = { file: relOrPath, ...s };
        if (typeof s[postLineSym] === "number") {
          Object.defineProperty(entry, postLineSym, {
            value: s[postLineSym],
            enumerable: false,
            configurable: true,
            writable: true,
          });
        }
        manualSkipped.push(entry);
      }
    }
    if (plan.changed) {
      if (filePlans.length < maxFiles) {
        filePlans.push(plan);
      } else {
        manualSkipped.push({ file: relOrPath, ruleId: "budget", line: 0, reason: `exceeded maxFiles=${maxFiles} cap` });
      }
    }
  }

  return {
    version: FIX_VERSION,
    target: absTarget,
    dryRun: true,
    beforeFloor: baseline.counts.floor,
    filesWithFloor: findingsByFile.size,
    filesPlanned: filePlans.length,
    patchesPlanned: filePlans.reduce((n, f) => n + f.patchCount, 0),
    protectedSkipped,
    manualSkipped,
    files: filePlans,
  };
}

export function applyFloorFixes(target = ".", options = {}) {
  const plan = planFloorFixes(target, options);
  if (options.dryRun) return plan;

  const modified = [];
  const backups = [];
  const pathExistsAnyType = (p) => {
    try {
      lstatSync(p);
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") return false;
      throw err;
    }
  };
  const targetIsDir = existsSync(plan.target) && statSync(plan.target).isDirectory();
  const rootCheckBase = targetIsDir ? plan.target : dirname(plan.target);
  for (const fp of plan.files) {
    if (lstatSync(fp.file).isSymbolicLink() || (targetIsDir && hasSymlinkSegmentWithinRoot(rootCheckBase, fp.file))) {
      throw new Error(`Refusing to overwrite symlinked file: ${fp.file}`);
    }
    if (options.backup) {
      let bakPath = `${fp.file}.dsaf.bak`;
      if (pathExistsAnyType(bakPath)) {
        const stamp = Date.now();
        let n = 0;
        do {
          bakPath = `${fp.file}.dsaf.${stamp}${n > 0 ? `-${n}` : ""}.bak`;
          n++;
        } while (pathExistsAnyType(bakPath));
      }
      writeFileSync(bakPath, readFileSync(fp.file), { flag: "wx" });
      backups.push(bakPath);
    }
    writeFileSync(fp.file, fp.newContent, "utf8");
    modified.push({ file: fp.rel, patchesApplied: fp.patchCount, patches: fp.patches });
  }

  const postLineSym = Symbol.for("dsaf.fixFloor.postLine");
  const modifiedSet = new Set(modified.map((m) => m.file));
  const postManualSkipped = plan.manualSkipped.map((m) => ({
    ...m,
    line: modifiedSet.has(m.file) ? m[postLineSym] ?? m.line : m.line,
  }));

  const post = checkTarget(target, { tier: "floor", dsCss: options.dsCss });
  return {
    version: FIX_VERSION,
    target: plan.target,
    dryRun: false,
    beforeFloor: plan.beforeFloor,
    afterFloor: post.counts.floor,
    filesModified: modified.length,
    patchesApplied: modified.reduce((n, f) => n + f.patchesApplied, 0),
    backups,
    protectedSkipped: plan.protectedSkipped,
    manualSkipped: postManualSkipped,
    files: modified,
  };
}

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-fix-test-"));
  try {
    mkdirSync(join(scratch, ".dsaf"), { recursive: true });
    mkdirSync(join(scratch, "src"), { recursive: true });
    writeFileSync(
      join(scratch, ".dsaf/rules.json"),
      JSON.stringify({ protectedFiles: ["src/protected.css"] }),
      "utf8"
    );

    const protectedCss = join(scratch, "src/protected.css");
    const appCss = join(scratch, "src/app.css");
    const appTsx = join(scratch, "src/App.tsx");
    const heroHtml = join(scratch, "src/hero.html");

    writeFileSync(protectedCss, ".lock { transition: all 200ms; }\n", "utf8");
    writeFileSync(
      appCss,
      [
        ".card { transition: all 150ms ease; width: 100vw; }",
        ".btn:focus { outline: none; }",
        ".pair-a:focus, .pair-b:focus { outline: 0; }",
      ].join("\n"),
      "utf8"
    );
    writeFileSync(
      appTsx,
      'export function App() { return <button className="transition-all w-[100vw] outline-none">Go</button>; }\n',
      "utf8"
    );
    writeFileSync(heroHtml, '<video autoplay loop src="clip.mp4"></video>\n', "utf8");

    // 1. Dry-run must not modify files and must respect protectedFiles
    const dryRes = planFloorFixes(scratch);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.beforeFloor, 9);
    assert.equal(dryRes.protectedSkipped.length, 1);
    assert.equal(dryRes.filesPlanned, 3);
    assert.match(readFileSync(appCss, "utf8"), /outline: none/);

    // 2. Apply with --backup resolves all editable Floor defects cleanly while keeping protected.css untouched
    const applied = applyFloorFixes(scratch, { backup: true });
    assert.equal(applied.dryRun, false);
    assert.equal(applied.filesModified, 3);
    assert.equal(applied.backups.length, 3);
    assert.equal(applied.afterFloor, 1, "Only protected.css should remain with 1 Floor defect");
    assert.equal(readFileSync(protectedCss, "utf8"), ".lock { transition: all 200ms; }\n");
    assert.ok(existsSync(`${appCss}.dsaf.bak`));
    assert.match(readFileSync(appTsx, "utf8"), /focus-visible:ring-2/);
    assert.match(readFileSync(heroHtml, "utf8"), /muted playsinline/);

    // Clean check without protected file confirms 0 Floor left in editable files
    rmSync(protectedCss);
    assert.equal(checkTarget(scratch, { tier: "floor" }).counts.floor, 0);

    // 3. Round 1 regressions: nested CSS outline, :focus-within/:is() untouched, leading comment comma preserved,
    // transition: all !important valid, --rule bare prefix, TSX <video> playsInline, --max-files 0, deep protected path
    const regFix = join(scratch, "reg-fix");
    mkdirSync(join(regFix, "a/b/c/d/e/f/tokens"), { recursive: true });
    mkdirSync(join(regFix, ".dsaf"), { recursive: true });
    writeFileSync(
      join(regFix, ".dsaf/rules.json"),
      JSON.stringify({ protectedFiles: ["**/tokens/*.css"] })
    );
    const tokRoot = join(regFix, "tokens/base.css");
    mkdirSync(dirname(tokRoot), { recursive: true });
    writeFileSync(tokRoot, ".tok { transition: all 200ms; }\n");
    const nestedFixCss = join(regFix, "a/b/c/d/e/f/nested.css");
    writeFileSync(
      nestedFixCss,
      [
        ".btn:focus-visible {",
        "  & .icon { color: #111; }",
        "  outline: none;",
        "}",
        "/* Primary, secondary */",
        ".act:focus { outline: none; }",
        ".keep:focus-within { outline: none; }",
        ":is(a, button):focus { outline: none; }",
        ".imp { transition: all 200ms ease !important; }",
      ].join("\n")
    );
    const tsxVid = join(regFix, "a/b/c/d/e/f/Vid.tsx");
    writeFileSync(tsxVid, `export function V(){ return <video autoPlay onEnded={() => ok()} src="v.mp4" />; }\n`);
    assert.equal(planFloorFixes(nestedFixCss, { maxFiles: 0 }).filesPlanned, 0, "maxFiles=0 must plan 0 files");
    assert.equal(planFloorFixes(tokRoot).protectedSkipped.length, 1, "**/tokens/*.css must protect root tokens/base.css");
    const partialPlan = planFloorFixes(nestedFixCss, { rules: ["no-100vw"] });
    assert.equal(partialPlan.filesPlanned, 0, "Bare rule IDs without dsaf/ must normalize");
    const regApplied = applyFloorFixes(join(regFix, "a/b/c/d/e/f"), { backup: true });
    const patchedCss = readFileSync(nestedFixCss, "utf8");
    assert.match(patchedCss, /& \.icon \{ color: #111; \}/, "Must preserve nested block");
    assert.match(patchedCss, /\/\* Primary, secondary \*\//, "Must preserve leading comment");
    assert.match(patchedCss, /\.keep:focus-within \{ outline: none; \}/, "Must not corrupt :focus-within");
    assert.match(patchedCss, /:is\(a, button\):focus \{ outline: none; \}/, "Must leave :is() untouched");
    assert.match(patchedCss, /transform 200ms ease !important;/, "!important must appear once at end");
    assert.match(readFileSync(tsxVid, "utf8"), /<video muted playsInline autoPlay onEnded/, "TSX <video> must receive camelCase playsInline");

    // 4. Round 2 regressions: ? wildcard in protectedFiles, !important/comment `;` on :focus-visible,
    // multiline transition + multiline comment preservation, bare focus-visible:ring & transition-all-fast
    const r2Fix = join(scratch, "r2-fix");
    mkdirSync(join(r2Fix, ".dsaf"), { recursive: true });
    mkdirSync(join(r2Fix, "src"), { recursive: true });
    writeFileSync(
      join(r2Fix, ".dsaf/rules.json"),
      JSON.stringify({ protectedFiles: ["?.css", "src/v?.css"] })
    );
    writeFileSync(join(r2Fix, "src/v1.css"), ".prot { transition: all 200ms; }\n");
    const r2Css = join(r2Fix, "src/edge.css");
    writeFileSync(
      r2Css,
      [
        ".imp-fv:focus-visible { outline: none !important }",
        ".cmt-fv:focus-visible { outline: none /* fix; later */ }",
        ".zero-fv:focus-visible { outline: 0px; }",
        ".multi-ln {\n  transition: all\n    200ms ease;\n}",
        ".multi-cmt {\n  transition: all 200ms /* multi\n  line comment */;\n}",
      ].join("\n")
    );
    const r2Tsx = join(r2Fix, "src/Edge.tsx");
    writeFileSync(r2Tsx, `<div className="transition-all-fast outline-none focus-visible:ring" />\n`);
    const r2Applied = applyFloorFixes(r2Fix);
    assert.equal(r2Applied.protectedSkipped.length, 1, "src/v?.css must protect src/v1.css without throwing on ?.css");
    const r2Patched = readFileSync(r2Css, "utf8");
    assert.match(r2Patched, /\.imp-fv:focus-visible \{ outline: 2px solid var\(--focus, currentColor\) !important; outline-offset: 2px; \}/);
    assert.match(r2Patched, /\.cmt-fv:focus-visible \{ outline: 2px solid var\(--focus, currentColor\); outline-offset: 2px; \/\* fix; later \*\/ \}/);
    assert.match(r2Patched, /\.zero-fv:focus-visible \{ outline: 2px solid/);
    assert.match(r2Patched, /\.multi-ln \{\n  transition: all\n    200ms ease;\n\}/, "Multiline transition must stay uncorrupted");
    assert.match(r2Patched, /transform 200ms \/\* multi\n  line comment \*\/;/, "Multiline comment after transition must stay intact");
    assert.equal(readFileSync(r2Tsx, "utf8"), `<div className="transition-all-fast outline-none focus-visible:ring" />\n`, "Unflagged classes must stay untouched");

    // 5. Round 3 regressions: quoted video attrs, \nw-[100vw], multiline/template outline-none, multi outline resets, ::backdrop
    const r3Fix = join(scratch, "r3-fix");
    mkdirSync(join(r3Fix, "src"), { recursive: true });
    const r3Css = join(r3Fix, "src/r3.css");
    writeFileSync(
      r3Css,
      [
        ".multi-fv:focus-visible {",
        "  outline: none;",
        "  outline: 0;",
        "}",
        "dialog::backdrop { outline: none; }",
      ].join("\n")
    );
    const r3Tsx = join(r3Fix, "src/R3.tsx");
    writeFileSync(
      r3Tsx,
      [
        `<video src="/videos/autoplay-hero.mp4"></video>`,
        `<video autoplay poster="/img/muted.jpg" src="a.mp4"></video>`,
        `<div className="\nw-[100vw]\n" />`,
        "<button className={`px-4 outline-none`}>Go</button>",
      ].join("\n")
    );
    const r3Res = applyFloorFixes(r3Fix);
    assert.equal(r3Res.afterFloor, 1, "Only unfixable dialog::backdrop Floor finding should remain");
    assert.equal(r3Res.manualSkipped.length, 1, "dialog::backdrop must be safely skipped");
    const r3CssAfter = readFileSync(r3Css, "utf8");
    assert.doesNotMatch(r3CssAfter, /\.multi-fv[^{]*\{[^}]*outline:\s*(?:none|0)\b/, "No bare outline reset may remain in .multi-fv");
    assert.match(r3CssAfter, /\.multi-fv:focus-visible\s*\{[\s\S]*outline:\s*2px solid/, ".multi-fv must receive visible focus ring");
    assert.doesNotMatch(r3CssAfter, /dialog::backdrop:focus-visible/, "Must not generate invalid ::backdrop:focus-visible selector");
    const r3TsxAfter = readFileSync(r3Tsx, "utf8");
    assert.match(r3TsxAfter, /<video src="\/videos\/autoplay-hero\.mp4">/, "Quoted autoplay filename must remain untouched");
    assert.match(r3TsxAfter, /<video muted playsInline autoplay poster="\/img\/muted\.jpg"/, "Quoted muted filename must still receive muted playsInline");
    assert.match(r3TsxAfter, /\bw-full\b/, "w-[100vw] after leading newline must fix to w-full");
    assert.match(r3TsxAfter, /outline-none focus-visible:ring-2/, "Template className outline-none must receive ring");

    // 5. Round 4 regressions: compound outline without semicolon, same-line safe/bad focus split, non-outline :focus body preserved, template/offset TW
    const r4Fix = join(scratch, "r4-fix");
    mkdirSync(join(r4Fix, "src"), { recursive: true });
    const r4Css = join(r4Fix, "src/r4.css");
    const r4Tsx = join(r4Fix, "src/R4.tsx");
    writeFileSync(
      r4Css,
      [
        ".r4-no-semi:focus-visible { outline: 0 solid var(--ring) }",
        "#main-content:focus { outline: none; } .r4-bad:focus { outline: none; }",
        ".r4-card:focus { background: var(--focus-bg); outline: none; }",
      ].join("\n")
    );
    writeFileSync(
      r4Tsx,
      [
        '<button className={`px-4 ${active ? "bg-blue" : ""} outline-none focus-visible:ring-offset-2`}>Go</button>',
        "<div className=\"!transition-all !w-[100vw]\" />",
      ].join("\n")
    );
    const r4Res = applyFloorFixes(r4Fix);
    assert.equal(r4Res.afterFloor, 0, "All Round 4 CSS and TSX Floor issues must fix cleanly to 0");
    assert.equal(r4Res.manualSkipped.length, 0);
    const r4CssAfter = readFileSync(r4Css, "utf8");
    assert.doesNotMatch(r4CssAfter, /var\(--ring\)/, "Compound outline without semicolon must not leave trailing var(--ring)");
    assert.match(r4CssAfter, /#main-content:focus\s*\{\s*outline:\s*none;\s*\}/, "Safe #main-content:focus on same line must remain untouched");
    assert.match(r4CssAfter, /\.r4-bad:focus:not\(:focus-visible\)/, "Flagged .r4-bad:focus on same line must scope safely");
    assert.match(r4CssAfter, /\.r4-card:focus\s*\{\s*background:\s*var\(--focus-bg\)/, "Non-outline :focus declaration must preserve :focus selector");
    assert.match(r4CssAfter, /\.r4-card:focus-visible\s*\{[\s\S]*outline:\s*2px solid/, ".r4-card must gain :focus-visible outline rule");
    const r4TsxAfter = readFileSync(r4Tsx, "utf8");
    assert.match(r4TsxAfter, /!transition-colors/, "!transition-all must fix to !transition-colors");
    assert.match(r4TsxAfter, /!w-full/, "!w-[100vw] must fix to !w-full");

    // 6. Round 5 regressions: @supports/@media untouched, @apply fixed, !important skipped cleanly on base selector,
    // trailing ! tailwind & cn() fixed, monorepo nested protectedFiles honored
    const r5Fix = join(scratch, "r5-fix");
    mkdirSync(join(r5Fix, "packages/design/.dsaf"), { recursive: true });
    mkdirSync(join(r5Fix, "packages/design/src"), { recursive: true });
    mkdirSync(join(r5Fix, "src"), { recursive: true });
    writeFileSync(
      join(r5Fix, "packages/design/.dsaf/rules.json"),
      JSON.stringify({ protectedFiles: ["src/tokens.css"] })
    );
    const r5MonoProtected = join(r5Fix, "packages/design/src/tokens.css");
    writeFileSync(r5MonoProtected, ".mono-prot { transition: all 200ms; }\n");
    const r5Css = join(r5Fix, "src/r5.css");
    writeFileSync(
      r5Css,
      [
        "@supports (transition: all 1s) { .sup-a { transition: all 200ms; } }",
        "@media (min-width: 100vw) { .hero { width: 100vw; } }",
        ".apply-btn { @apply transition-all w-[100vw] outline-none; }",
        ".imp-base { outline: none !important; }",
      ].join("\n")
    );
    const r5Tsx = join(r5Fix, "src/R5.tsx");
    writeFileSync(
      r5Tsx,
      [
        '<button className="outline-none!">Bang</button>',
        '<button className={cn("px-4 outline-none", ok && "bg-blue-500")}>Cn</button>',
      ].join("\n")
    );
    const r5Res = applyFloorFixes(r5Fix);
    assert.equal(r5Res.protectedSkipped.length, 1, "Nested package .dsaf/rules.json must protect packages/design/src/tokens.css");
    assert.equal(readFileSync(r5MonoProtected, "utf8"), ".mono-prot { transition: all 200ms; }\n");
    assert.equal(r5Res.manualSkipped.length, 1, "!important on base .imp-base must be skipped manually");
    assert.equal(r5Res.afterFloor, 2, "Only protected tokens.css and manual .imp-base may remain");
    const r5CssAfter = readFileSync(r5Css, "utf8");
    assert.match(r5CssAfter, /^@supports \(transition: all 1s\) \{ \.sup-a \{ transition: color 200ms,/m);
    assert.match(r5CssAfter, /^@media \(min-width: 100vw\) \{ \.hero \{ width: 100%; \} \}/m);
    assert.match(r5CssAfter, /\.apply-btn \{ @apply transition-colors w-full outline-none focus-visible:ring-2 focus-visible:ring-offset-2; \}/);
    const r5TsxAfter = readFileSync(r5Tsx, "utf8");
    assert.match(r5TsxAfter, /className="outline-none! focus-visible:ring-2 focus-visible:ring-offset-2"/);
    assert.match(r5TsxAfter, /cn\("px-4 outline-none focus-visible:ring-2 focus-visible:ring-offset-2"/);

    // 7. Round 6 regressions: cubic-bezier transition + ! important, multiline @apply, nested-bracket variant,
    // single-colon :before, multiline no-semi outline, base selector no phantom no-op patch,
    // package .dsaf/rules.json never shadows repo-root protectedFiles
    const r6Fix = join(scratch, "r6-fix");
    mkdirSync(join(r6Fix, ".dsaf"), { recursive: true });
    mkdirSync(join(r6Fix, "packages/ui/.dsaf"), { recursive: true });
    mkdirSync(join(r6Fix, "packages/ui/src"), { recursive: true });
    writeFileSync(join(r6Fix, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["packages/ui/src/root-protected.css"] }));
    writeFileSync(join(r6Fix, "packages/ui/.dsaf/rules.json"), JSON.stringify({ protectedFiles: ["src/other.css"] }));
    writeFileSync(join(r6Fix, "packages/ui/src/root-protected.css"), ".rp { transition: all 100ms; }\n");
    const r6Css = join(r6Fix, "packages/ui/src/comp.css");
    writeFileSync(
      r6Css,
      [
        ".cb { transition: all 200ms cubic-bezier(0.4, 0, 0.2, 1) ! important; }",
        ".ml { @apply flex\n  transition-all\n  w-[100vw]; }",
        ".nv { @apply [&[data-state=open]]:transition-all; }",
        ".nosemi:focus {\n  outline: none\n}",
        ".base-btn { outline: none; }",
        ".pseudo:before { outline: none; }",
      ].join("\n")
    );
    const r6Plan = planFloorFixes(r6Fix);
    const compPlan = r6Plan.files.find((f) => f.rel.endsWith("comp.css"));
    assert.ok(compPlan, "comp.css plan must exist");
    const baseBtnPatches = compPlan.patches.filter((p) => p.line === 9);
    assert.equal(baseBtnPatches.length, 1, "Base .base-btn must emit only :focus-visible insertion without phantom selector no-op patch");
    assert.ok(baseBtnPatches[0].summary.startsWith("Insert visible"), "Base .base-btn patch must be :focus-visible rule insertion");
    const r6Applied = applyFloorFixes(r6Fix);
    assert.equal(r6Applied.protectedSkipped.length, 1, "Root .dsaf/rules.json protectedFiles must not be shadowed by package .dsaf/rules.json");
    assert.equal(readFileSync(join(r6Fix, "packages/ui/src/root-protected.css"), "utf8"), ".rp { transition: all 100ms; }\n");
    assert.equal(r6Applied.afterFloor, 2, "Only root-protected.css and manual .pseudo:before may remain");
    const r6After = readFileSync(r6Css, "utf8");
    assert.match(r6After, /cubic-bezier\(0\.4, 0, 0\.2, 1\) !important;/);
    assert.match(r6After, /@apply flex\s+transition-colors\s+w-full;/);
    assert.match(r6After, /@apply \[&\[data-state=open\]\]:transition-colors;/);
    assert.match(r6After, /\.nosemi:focus:not\(:focus-visible\)\s*\{\s*outline: none\s*\}/);
    assert.match(r6After, /\.nosemi:focus-visible\s*\{[\s\S]*outline: 2px solid/);

    // 8. Round 7 regressions: container/named-group @apply variants, sibling @apply focus-visible:ring-2, Vue :muted="false" manual skip
    const r7Fix = join(scratch, "r7-fix");
    mkdirSync(join(r7Fix, "src"), { recursive: true });
    writeFileSync(
      join(r7Fix, "src/comp.css"),
      [
        ".r7-a { @apply @md:transition-all @[600px]:w-[100vw]; }",
        ".r7-b { @apply outline-none; @apply focus-visible:ring-2; }",
      ].join("\n")
    );
    writeFileSync(join(r7Fix, "src/App.vue"), '<template><video autoplay :muted="false" /></template>\n');
    const r7Applied = applyFloorFixes(r7Fix);
    assert.equal(r7Applied.manualSkipped.length, 1, "Vue :muted=\"false\" must be skipped manually instead of inserting duplicate muted");
    assert.equal(r7Applied.afterFloor, 1, "Only manual Vue :muted=\"false\" may remain after fixing @md:/@[600px]:");
    const r7CssAfter = readFileSync(join(r7Fix, "src/comp.css"), "utf8");
    assert.match(r7CssAfter, /\.r7-a \{ @apply @md:transition-colors @\[600px\]:w-full; \}/);
    assert.match(r7CssAfter, /\.r7-b \{ @apply outline-none; @apply focus-visible:ring-2; \}/);

    // 9. Round 8 regressions: Svelte {playsinline}, Vue :playsinline, SCSS #{$dur}, :focus:hover idempotency, quoted data-[state="open"]
    const r8Fix = join(scratch, "r8-fix");
    mkdirSync(join(r8Fix, "src"), { recursive: true });
    writeFileSync(join(r8Fix, "src/V.svelte"), "<video autoplay {playsinline}></video>\n");
    writeFileSync(join(r8Fix, "src/V.vue"), '<template><video autoplay :playsinline="true" /></template>\n');
    writeFileSync(
      join(r8Fix, "src/r8.scss"),
      [
        ".card { transition: all #{$dur} ease; }",
        ".hov:focus:hover { outline: none; }",
        '.q { @apply data-[state="open"]:transition-all; }',
        ".app-pair:focus-visible { @apply outline-2 outline-none; }",
      ].join("\n") + "\n"
    );
    const r8Applied1 = applyFloorFixes(r8Fix);
    assert.equal(r8Applied1.afterFloor, 0, "All Round 8 Floor violations must auto-fix cleanly");
    const svelteAfter = readFileSync(join(r8Fix, "src/V.svelte"), "utf8");
    const vueAfter = readFileSync(join(r8Fix, "src/V.vue"), "utf8");
    assert.equal(svelteAfter.match(/playsinline/gi).length, 1, "Svelte {playsinline} must not receive duplicate playsinline");
    assert.equal(vueAfter.match(/playsinline/gi).length, 1, "Vue :playsinline=\"true\" must not receive duplicate playsinline");
    const r8ScssAfter = readFileSync(join(r8Fix, "src/r8.scss"), "utf8");
    assert.match(r8ScssAfter, /\.card \{ transition: color #\{\$dur\} ease, background-color #\{\$dur\} ease,/);
    assert.match(r8ScssAfter, /\.hov:focus-visible:hover \{/);
    assert.match(r8ScssAfter, /@apply data-\[state="open"\]:transition-colors;/);
    assert.match(r8ScssAfter, /@apply outline-2 outline-none focus-visible:ring-2 focus-visible:ring-offset-2;/);
    const r8Applied2 = applyFloorFixes(r8Fix);
    assert.equal(r8Applied2.patchesApplied, 0, "fix-floor must be idempotent after Round 8 fixes");

    // 10. Round 9 regressions (R9-A2-09, R9-A2-14): :not(:focus-visible) comma safety & reverse-cascade preservation without duplicate rule
    const r9Fix = join(scratch, "r9-fix");
    mkdirSync(join(r9Fix, "src"), { recursive: true });
    writeFileSync(
      join(r9Fix, "src/r9.css"),
      [
        ".btn:focus-visible { outline: 2px solid var(--ring); }",
        ".btn:focus { outline: none; }",
        ".a:not(:focus-visible), .b:focus { outline: none; }",
      ].join("\n") + "\n"
    );
    const r9Res = applyFloorFixes(r9Fix);
    assert.equal(r9Res.afterFloor, 0);
    const r9CssAfter = readFileSync(join(r9Fix, "src/r9.css"), "utf8");
    assert.equal((r9CssAfter.match(/\.btn:focus-visible\b/g) || []).length, 1, "Existing custom .btn:focus-visible rule must not be duplicated");
    assert.match(r9CssAfter, /\.btn:focus:not\(:focus-visible\) \{ outline: none; \}/);
    assert.match(r9CssAfter, /\.a:not\(:focus-visible\), \.b:focus:not\(:focus-visible\) \{ outline: none; \}/);
    assert.match(r9CssAfter, /\.b:focus-visible \{ outline: 2px solid/);

    // 11. Round 10 regressions (R10-A2-07, R10-A2-12, R10-A2-18): inline-comment selector skip, mixed comma per-branch fv dedupe, multiline !important outline
    const r10Fix = join(scratch, "r10-fix");
    mkdirSync(join(r10Fix, "src"), { recursive: true });
    writeFileSync(
      join(r10Fix, "src/r10.css"),
      [
        ".a:focus-visible { outline: 2px solid var(--ring); }",
        ".a:focus, .b:focus { outline: none; }",
        ".c:focus {",
        "  outline: 2px solid",
        "    transparent !important;",
        "}",
      ].join("\n") + "\n"
    );
    writeFileSync(join(r10Fix, "src/comment-sel.css"), ".btn/* primary */:focus { outline: none; }\n");
    const r10Res = applyFloorFixes(r10Fix);
    assert.equal(r10Res.manualSkipped.length, 1, "Inline comment inside compound focus selector must be skipped safely");
    assert.equal(r10Res.afterFloor, 1, "Only manual comment-sel.css Floor defect may remain");
    const r10CssAfter = readFileSync(join(r10Fix, "src/r10.css"), "utf8");
    assert.equal((r10CssAfter.match(/\.a:focus-visible/g) || []).length, 1, "Existing .a:focus-visible must not be duplicated when inserting .b:focus-visible");
    assert.match(r10CssAfter, /\.b:focus-visible \{ outline: 2px solid/);
    assert.match(r10CssAfter, /\.c:focus:not\(:focus-visible\)/, "Multiline !important outline shorthand must be scoped instead of skipped");
    assert.match(r10CssAfter, /\.c:focus-visible \{ outline: 2px solid/);
    assert.equal(
      readFileSync(join(r10Fix, "src/comment-sel.css"), "utf8"),
      ".btn/* primary */:focus { outline: none; }\n",
      "Selector containing inline comment must not be corrupted into descendant combinator"
    );

    // Round 11 regressions (R11-A2-03, R11-A2-12, R11-A2-13, R11-A2-21):
    const r11Fix = join(scratch, "r11-fix");
    mkdirSync(join(r11Fix, "src"), { recursive: true });
    writeFileSync(join(r11Fix, "src/child.tsx"), "<div className=\"*:outline-none\"><button>Hi</button></div>\n");
    writeFileSync(join(r11Fix, "src/arb.tsx"), "<div className=\"[&_button]:outline-none\"><button>Hi</button></div>\n");
    writeFileSync(
      join(r11Fix, "src/app.css"),
      [
        ".wrap { @apply *:outline-none; }",
        ".btn:focus-visible { @apply outline-none outline-2; }",
        ".card {",
        "  .btn:focus-visible { outline: 2px solid var(--ring); }",
        "  .btn:focus { outline: none; }",
        "}",
        ".box > button:focus { outline: none; }",
        ".box>button:focus-visible { outline: 2px solid var(--ring); }",
      ].join("\n") + "\n"
    );
    const r11Plan = planFloorFixes(r11Fix);
    assert.equal(r11Plan.manualSkipped.some((sk) => /arbitrary descendant/i.test(sk.reason)), true, "Arbitrary [&_button]:outline-none must be skipped for manual review");
    const r11Applied = applyFloorFixes(r11Fix, { dryRun: false });
    assert.match(readFileSync(join(r11Fix, "src/child.tsx"), "utf8"), /\*:focus-visible:ring-2 \*:focus-visible:ring-offset-2/);
    assert.match(readFileSync(join(r11Fix, "src/app.css"), "utf8"), /@apply \*:outline-none \*:focus-visible:ring-2 \*:focus-visible:ring-offset-2;/);
    assert.equal((readFileSync(join(r11Fix, "src/app.css"), "utf8").match(/\.btn:focus-visible/g) || []).length, 2, "Nested .card .btn:focus-visible must not be duplicated");
    assert.equal(r11Applied.afterFloor, 1, "Only manual-skip [&_button]:outline-none remains in Floor after applying safe fixes");
    assert.equal(planFloorFixes(r11Fix).patchesPlanned, 0, "Zero remaining auto-fix patches after apply");

    // Round 12 regressions (R12-A2-01, R12-A2-05, R12-A2-09, R12-A2-10):
    const r12Fix = join(scratch, "r12-fix");
    mkdirSync(join(r12Fix, "src"), { recursive: true });
    writeFileSync(join(r12Fix, "src/notfv.css"), ".nav:not(:focus-visible) a { outline: none; }\nmain:focus button { outline: none; }\n");
    writeFileSync(
      join(r12Fix, "src/darkmedia.css"),
      ".btn:focus { outline: none; }\n@media (prefers-color-scheme: dark) {\n  .btn:focus-visible { outline: 2px solid #93c5fd; }\n}\n"
    );
    writeFileSync(join(r12Fix, "src/multi.tsx"), '<div className="*:outline-none outline-none"><button>Hi</button></div>\n');
    writeFileSync(join(r12Fix, "src/mix.tsx"), '<div className="[&_button]:outline-none outline-none"><button>Hi</button></div>\n');
    writeFileSync(join(r12Fix, "src/vid.svelte"), '<video autoplay bind:muted src="clip.mp4"></video>\n');
    const r12Pass1 = applyFloorFixes(r12Fix, { dryRun: false });
    const notfvAfter = readFileSync(join(r12Fix, "src/notfv.css"), "utf8");
    assert.doesNotMatch(notfvAfter, /\.nav:not\(:focus-visible\) a\s*\{[^}]*2px solid/);
    assert.match(notfvAfter, /\.nav:not\(:focus-visible\) a:focus-visible \{ outline: 2px solid/);
    assert.match(notfvAfter, /main:focus:not\(:focus-visible\) button \{ outline: none; \}/);
    assert.match(notfvAfter, /main:focus-visible button \{ outline: 2px solid/);
    const darkAfter = readFileSync(join(r12Fix, "src/darkmedia.css"), "utf8");
    assert.match(darkAfter, /\.btn:focus:not\(:focus-visible\)/);
    assert.equal((darkAfter.match(/\.btn:focus-visible/g) || []).length, 2, "Conditional @media :focus-visible must not suppress unconditional fallback insertion");
    const r12Pass2 = applyFloorFixes(r12Fix, { dryRun: false });
    assert.equal(r12Pass2.patchesApplied, 0, "Second pass of fix-floor must be 100% idempotent");
    assert.equal(r12Pass1.afterFloor, 1, "Only manual [&_button]:outline-none remains in Floor; multi.tsx and notfv.css converge in 1 pass");
    assert.equal(readFileSync(join(r12Fix, "src/vid.svelte"), "utf8"), '<video autoplay bind:muted src="clip.mp4"></video>\n');

    // Round 13 regressions (R13-A2-01, R13-A2-13, R13-A2-14):
    const r13Fix = join(scratch, "r13-fix");
    mkdirSync(join(r13Fix, "src"), { recursive: true });
    writeFileSync(
      join(r13Fix, "src/Safe.tsx"),
      [
        'export const B = ({ v }: { v: string }) => <button className={v === "outline-none" ? "px-4" : "py-2"}>Go</button>;',
        'export const D = ({ v }: { v: string }) => <div data-class="transition-all" data-testid="w-[100vw]">{v === "outline-none" && "x"}</div>;',
      ].join("\n") + "\n"
    );
    writeFileSync(
      join(r13Fix, "src/Helper.tsx"),
      'export const Helper = () => <div className={cn("px-4", "transition-all w-[100vw]")} />;\n'
    );
    writeFileSync(
      join(r13Fix, "src/Mixed.css"),
      ".other:focus-visible { outline-color: var(--ring); }\n.btn:focus, .other { outline: none; }\n"
    );
    const r13Applied = applyFloorFixes(r13Fix, { dryRun: false });
    assert.equal(r13Applied.afterFloor, 0, "Mixed comma rule with incomplete :focus-visible outline-color must converge to 0 in 1 pass");
    assert.equal(
      readFileSync(join(r13Fix, "src/Safe.tsx"), "utf8"),
      [
        'export const B = ({ v }: { v: string }) => <button className={v === "outline-none" ? "px-4" : "py-2"}>Go</button>;',
        'export const D = ({ v }: { v: string }) => <div data-class="transition-all" data-testid="w-[100vw]">{v === "outline-none" && "x"}</div>;',
      ].join("\n") + "\n",
      "Ternary/&& condition operands and data-* attributes must remain 100% untouched"
    );
    assert.match(readFileSync(join(r13Fix, "src/Helper.tsx"), "utf8"), /transition-colors w-full/);
    assert.match(readFileSync(join(r13Fix, "src/Mixed.css"), "utf8"), /\.btn:focus-visible,\s*\.other:focus-visible/);

    // Round 14 regressions (R14-A2-02, R14-A2-03, R14-A2-05, R14-A2-11):
    const r14Fix = join(scratch, "r14-fix");
    mkdirSync(join(r14Fix, "src"), { recursive: true });
    writeFileSync(
      join(r14Fix, "src/SafeObj.tsx"),
      [
        'export const O = ({ variant, mode, size }: any) => (',
        '  <button className={clsx({ "px-4": variant === "outline-none", "py-2": mode === "transition-all", "w-full": size === "w-[100vw]" })} />',
        ');',
      ].join("\n") + "\n"
    );
    writeFileSync(join(r14Fix, "src/Escaped.css"), ".md\\:focus\\:outline-none:focus { outline-style: none; }\n");
    writeFileSync(join(r14Fix, "src/TwTarget.css"), ".card { @apply *:outline-none focus-visible:ring-2; }\n");
    writeFileSync(
      join(r14Fix, "src/TwChildSk.css"),
      ".card { @apply [&_button]:outline-none; }\n.card:focus-visible { outline: 2px solid var(--ring); }\n"
    );
    writeFileSync(
      join(r14Fix, "src/DoubleFv.css"),
      ".btn:focus { outline: none; }\n.btn:focus:focus-visible { outline: 2px solid var(--ring); }\n"
    );
    const r14Applied = applyFloorFixes(r14Fix, { dryRun: false });
    assert.match(readFileSync(join(r14Fix, "src/SafeObj.tsx"), "utf8"), /variant === "outline-none"/, "Object map comparisons must remain untouched");
    assert.match(readFileSync(join(r14Fix, "src/Escaped.css"), "utf8"), /\.md\\:focus\\:outline-none:focus:not\(:focus-visible\)/);
    assert.match(readFileSync(join(r14Fix, "src/Escaped.css"), "utf8"), /\.md\\:focus\\:outline-none:focus-visible \{ outline: 2px solid/);
    assert.match(readFileSync(join(r14Fix, "src/TwTarget.css"), "utf8"), /@apply \*:outline-none \*:focus-visible:ring-2 \*:focus-visible:ring-offset-2\b/);
    assert.equal(readFileSync(join(r14Fix, "src/DoubleFv.css"), "utf8"), ".btn:focus { outline: none; }\n.btn:focus:focus-visible { outline: 2px solid var(--ring); }\n");
    assert.ok(
      r14Applied.manualSkipped.some((s) => s.file === "src/TwChildSk.css" && /\[&_button\]:outline-none/.test(s.reason)),
      "Arbitrary [&_button]:outline-none under parent :focus-visible must be reported in manualSkipped"
    );

    // Round 15 regression (R15-A2-04): outline: revert on :focus-visible must leave zero fixes and untouched file
    const r15RevertDir = join(scratch, "r15-revert");
    mkdirSync(join(r15RevertDir, "src"), { recursive: true });
    const revertCss = ".btn { outline: none; }\n.btn:focus-visible { outline: revert; }\n";
    writeFileSync(join(r15RevertDir, "src/Revert.css"), revertCss);
    const r15Plan = planFloorFixes(r15RevertDir);
    assert.equal(r15Plan.patchesPlanned, 0, "outline: revert on :focus-visible must produce 0 planned fixes");
    applyFloorFixes(r15RevertDir, { dryRun: false });
    assert.equal(readFileSync(join(r15RevertDir, "src/Revert.css"), "utf8"), revertCss, "outline: revert file must remain untouched");

    // Round 16 regressions (R16-A2-04, R16-A2-06, R16-A2-11, R16-A2-14):
    const r16SafeDir = join(scratch, "r16-safe");
    mkdirSync(join(r16SafeDir, "src"), { recursive: true });
    writeFileSync(join(r16SafeDir, "src/Hero.tsx"), 'export const Hero = () => <Video autoPlay src="/hero.mp4" />;\n');
    writeFileSync(
      join(r16SafeDir, "src/Btn.tsx"),
      'export const Btn = () => <button className="before:content-[\'transition-all\'] after:content-[\'w-[100vw]\'] focus-visible:outline-none focus:ring-2">Go</button>;\n'
    );
    writeFileSync(
      join(r16SafeDir, "src/Mix.css"),
      '.btn:focus-visible { outline: 2px solid color-mix(in srgb, var(--ring) 80%, rgba(0, 0, 0, 0)); }\n'
    );
    assert.equal(planFloorFixes(r16SafeDir).patchesPlanned, 0, "<Video />, arbitrary content-[...], focus:ring-2, and color-mix() must not produce edits");

    // Round 17 regressions (R17-A2-F1, R17-A2-F2):
    // F1: content: "transition: all 200ms; width: 100vw; outline: none;" must never be rewritten
    const r17StrDir = join(scratch, "r17-string-literal");
    mkdirSync(join(r17StrDir, "src"), { recursive: true });
    writeFileSync(join(r17StrDir, "src/badge.css"), '.badge::after { content: "transition: all 200ms; width: 100vw; outline: none;"; }\n');
    assert.equal(planFloorFixes(r17StrDir).patchesPlanned, 0, "F1 CSS quoted content strings must never be rewritten");

    // F2: multi-branch rule .a, .b { outline: none; } when .a:focus-visible already exists must only emit .b:focus-visible
    const r17FvDir = join(scratch, "r17-fv-dup");
    mkdirSync(join(r17FvDir, "src"), { recursive: true });
    writeFileSync(
      join(r17FvDir, "src/focus.css"),
      ".a:focus-visible { outline: 2px solid var(--ring); }\n.a, .b { outline: none; }\n"
    );
    const r17FvPlan = planFloorFixes(r17FvDir);
    assert.equal(r17FvPlan.patchesPlanned, 1);
    const r17PatchedCss = r17FvPlan.files[0].newContent;
    assert.match(r17PatchedCss, /\.a:focus-visible \{ outline: 2px solid var\(--ring\); \}/);
    assert.doesNotMatch(r17PatchedCss, /\.a:focus-visible, \.b:focus-visible/);
    assert.match(r17PatchedCss, /\.b:focus-visible \{ outline: 2px solid/);

    // Round 18 regressions (R18-A2-07, R18-A2-19): reverse-cascade :focus with sibling declarations must patch; dsCss: "" must reject
    const r18RevDir = join(scratch, "r18-rev-cascade");
    mkdirSync(join(r18RevDir, "src"), { recursive: true });
    writeFileSync(
      join(r18RevDir, "src/focus.css"),
      ".a:focus-visible { outline: 2px solid blue; }\n.a:focus { background: #eee; outline: none; }\n"
    );
    const r18RevPlan = planFloorFixes(r18RevDir);
    assert.equal(r18RevPlan.beforeFloor, 1);
    assert.equal(r18RevPlan.patchesPlanned, 1);
    assert.throws(() => planFloorFixes(r18RevDir, { dsCss: "" }), /cannot be empty/);

    // Round 19 regression (R19-A2-07): conflicting Tailwind focus-visible:ring-0 skips duplicate patch cleanly
    const r19Ring0Dir = join(scratch, "r19-ring0");
    mkdirSync(join(r19Ring0Dir, "src"), { recursive: true });
    writeFileSync(join(r19Ring0Dir, "src/Btn.tsx"), 'export const Btn = () => <button className="outline-none focus-visible:ring-0">Go</button>;\n');
    const r19Ring0Plan = planFloorFixes(r19Ring0Dir);
    assert.equal(r19Ring0Plan.patchesPlanned, 0, "Conflicting focus-visible:ring-0 must skip focus-visible:ring-2 patch");
    assert.equal(r19Ring0Plan.manualSkipped.length >= 1, true);
    assert.equal(readFileSync(join(r19Ring0Dir, "src/Btn.tsx"), "utf8").includes("focus-visible:ring-2"), false);

    // Round 20 regression (R20-A2-M10): @apply focus-visible:ring-0 and focus-visible:ring-[color:transparent] skip conflicting patches cleanly
    const r20RingDir = join(scratch, "r20-ring-cancel");
    mkdirSync(join(r20RingDir, "src"), { recursive: true });
    writeFileSync(join(r20RingDir, "src/Btn.tsx"), 'export const Btn = () => <button className="outline-none focus-visible:ring-[color:transparent]">Go</button>;\n');
    writeFileSync(join(r20RingDir, "src/Btn.css"), ".btn { @apply outline-none focus-visible:ring-0; }\n");
    const r20RingPlan = planFloorFixes(r20RingDir);
    assert.equal(r20RingPlan.patchesPlanned, 0);
    assert.equal(r20RingPlan.manualSkipped.length >= 2, true);

    // Round 22 regression (R22-A2-L1): quote- and paren-aware declaration end scan handles ';' inside CSS string values on :focus-visible
    const r22SemiDir = join(scratch, "r22-semi-fv");
    mkdirSync(join(r22SemiDir, "src"), { recursive: true });
    writeFileSync(
      join(r22SemiDir, "src/Fv.css"),
      ".a:focus-visible { outline: 0px solid var(--x, ';'); color: red; }\n"
    );
    const r22SemiPlan = planFloorFixes(r22SemiDir);
    assert.equal(r22SemiPlan.patchesPlanned, 1);
    const r22Patched = r22SemiPlan.files[0].newContent;
    assert.match(r22Patched, /outline: 2px solid var\(--focus, currentColor\); outline-offset: 2px; color: red;/);
    assert.doesNotMatch(r22Patched, /';'\)/);

    const fixSelfPath = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [fixSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [fixSelfPath, scratch, "--max-files", "abc"], { encoding: "utf8" }).status, 2);

    // Round 23 regressions (#16, #17, #18, #40)
    const r23DocDir = join(scratch, "r23-doc");
    mkdirSync(r23DocDir, { recursive: true });
    const r23DocOrig = "export const Doc = () => (<><button title='Example: class=\"outline-none\"'>Tip</button><p>Avoid class=\"transition-all w-[100vw]\"</p><code>{'<video autoplay src=\"a.mp4\" />'}</code></>);\n";
    writeFileSync(join(r23DocDir, "Doc.tsx"), r23DocOrig);
    writeFileSync(join(r23DocDir, "App.css"), '.a { @apply before:content-["a transition-all b"]; }\n');
    const r23DocApply = applyFloorFixes(r23DocDir, { apply: true });
    assert.equal(r23DocApply.filesModified, 0);
    assert.equal(readFileSync(join(r23DocDir, "Doc.tsx"), "utf8"), r23DocOrig);

    const r23FocusDir = join(scratch, "r23-focus-semi");
    mkdirSync(r23FocusDir, { recursive: true });
    writeFileSync(
      join(r23FocusDir, "Fv.css"),
      ".btn:focus-visible { outline: 2px solid var(--ring); }\n.btn:focus { outline: 0 solid var(--x, ';'); }\n"
    );
    const r23FocusPlan = planFloorFixes(r23FocusDir);
    assert.equal(r23FocusPlan.patchesPlanned, 1);
    const r23Patched = r23FocusPlan.files[0].newContent;
    assert.match(r23Patched, /:focus:not\(:focus-visible\)/);
    assert.equal((r23Patched.match(/:focus-visible\s*\{/g) || []).length, 1);

    for (const badFixCli of [
      ["", "--json"],
      ["--json"],
      ["   "],
      [join(r23DocDir, "App.css"), "--ds-css", ""],
      [join(r23DocDir, "App.css"), "--ds-css", join(r23DocDir, "missing.css")],
      [join(r23DocDir, "App.css"), "--rule", ""],
      [join(r23DocDir, "App.css"), "--rule", "bogus"],
      [join(r23DocDir, "App.css"), "extra", "--json"],
    ]) {
      assert.equal(spawnSync(process.execPath, [fixSelfPath, ...badFixCli], { encoding: "utf8" }).status, 2);
    }

    // Round 24 regressions (A2-H1 quoted Tw strings, A2-H2 basename protectedFiles, A1-M2 invalid protectedFiles, A2-M5 [outline:none])
    const r24FixDir = join(scratch, "r24-fix");
    mkdirSync(join(r24FixDir, ".dsaf"), { recursive: true });
    mkdirSync(join(r24FixDir, "nested/deep"), { recursive: true });
    writeFileSync(join(r24FixDir, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["tokens.css"] }));
    const r24ProtTok = join(r24FixDir, "nested/deep/tokens.css");
    writeFileSync(r24ProtTok, ".tok { transition: all 200ms; }\n");
    const r24Cmp = join(r24FixDir, "nested/Cmp.tsx");
    const r24CmpSrc = `<><button className="before:content-['transition-all'] after:content-['outline-none'] px-2">A</button><button className="[outline:none]">B</button></>\n`;
    writeFileSync(r24Cmp, r24CmpSrc);
    const r24FixRes = applyFloorFixes(r24FixDir);
    assert.equal(r24FixRes.protectedSkipped.length, 1, "R24 A2-H2: basename tokens.css must be protected");
    assert.equal(readFileSync(r24ProtTok, "utf8"), ".tok { transition: all 200ms; }\n");
    const r24CmpAfter = readFileSync(r24Cmp, "utf8");
    assert.match(r24CmpAfter, /before:content-\['transition-all'\] after:content-\['outline-none'\]/, "R24 A2-H1: quoted Tailwind content strings must remain untouched");
    assert.match(r24CmpAfter, /\[outline:none\] focus-visible:ring-2 focus-visible:ring-offset-2/, "R24 A2-M5: [outline:none] must be paired cleanly");
    writeFileSync(join(r24FixDir, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: "not-an-array" }));
    assert.throws(() => planFloorFixes(r24FixDir), /protectedFiles must be an array of strings/);

    // Round 25 regressions (A2-H3 bind:muted={false}, A2-H5 <style> in string, A2-M1 Svelte sibling class:focus-visible:ring-2, A4-L1 isDirectCliEntry)
    const r25FixDir = join(scratch, "r25-fix");
    mkdirSync(r25FixDir, { recursive: true });
    writeFileSync(
      join(r25FixDir, "App.svelte"),
      [
        '<script>const ex = "<style>.a { transition: all; }</style>";</script>',
        '<button class="outline-none" class:focus-visible:ring-2={true}>Ok</button>',
        '<video autoplay bind:muted={false} src="a.mp4"></video>',
      ].join("\n") + "\n"
    );
    const r25FixPlan = planFloorFixes(r25FixDir);
    assert.equal(r25FixPlan.filesPlanned, 0, "R25: fake <style>, Svelte sibling class:focus-visible:ring-2={true}, and bind:muted={false} skip must leave 0 auto-patches");
    assert.equal(
      r25FixPlan.manualSkipped.some((s) => s.ruleId === "dsaf/no-autoplay-unmuted"),
      true,
      "R25 A2-H3: bind:muted={false} must be skipped cleanly instead of duplicating muted attr"
    );
    const r25FixSelfPath = fileURLToPath(import.meta.url);
    const fixSymCli = join(scratch, "fix-sym.mjs");
    symlinkSync(r25FixSelfPath, fixSymCli);
    assert.equal(spawnSync(process.execPath, [fixSymCli, "--help"], { encoding: "utf8" }).status, 0);

    // Round 26 regressions (A2-H4 TW v4 functional/uppercase variants, A2-M5 cva/cn outline-none, A2-L16 inline-size: 100vw)
    const r26FixDir = join(scratch, "r26-fix");
    mkdirSync(r26FixDir, { recursive: true });
    writeFileSync(
      join(r26FixDir, "comp.tsx"),
      'export const b = cva("inline-flex outline-none");\nexport const c = cn("px-4 outline-none");\nexport const d = () => <div className="supports-(display:grid):transition-all group-hover/MyCard:transition-all group/MyCard:outline-none" />;\n'
    );
    writeFileSync(join(r26FixDir, "style.css"), ".hero { inline-size: 100vw; }\n");
    const r26FixPlan = applyFloorFixes(r26FixDir, { dryRun: false });
    assert.equal(r26FixPlan.afterFloor, 0, "R26 fix-floor must resolve cva/cn outline-none, TW v4 variants, and inline-size: 100vw");
    assert.match(readFileSync(join(r26FixDir, "style.css"), "utf8"), /inline-size:\s*100%/);
    assert.match(readFileSync(join(r26FixDir, "comp.tsx"), "utf8"), /supports-\(display:grid\):transition-colors/);

    // Round 27 (A2-H4 symlink escape / protectedFiles bypass / dangling .dsaf.bak symlink; A2-L1 manualSkipped for CSS-in-JS & inline style)
    const r27SymProj = join(scratch, "r27-sym-proj");
    const r27OutVictim = join(scratch, "r27-outside-victim.css");
    const r27DanglingBakTarget = join(scratch, "r27-bak-victim.txt");
    mkdirSync(join(r27SymProj, "src"), { recursive: true });
    mkdirSync(join(r27SymProj, "protected-dir"), { recursive: true });
    mkdirSync(join(r27SymProj, ".dsaf"), { recursive: true });
    writeFileSync(r27OutVictim, ".v { outline: none; }\n");
    writeFileSync(join(r27SymProj, "protected-dir/tokens.css"), ".t { outline: none; }\n");
    writeFileSync(join(r27SymProj, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["protected-dir/**"] }));
    writeFileSync(join(r27SymProj, "src/ok.css"), ".ok { transition: all 200ms; }\n");
    symlinkSync(r27DanglingBakTarget, join(r27SymProj, "src/ok.css.dsaf.bak"));
    symlinkSync(r27OutVictim, join(r27SymProj, "src/leak.css"));
    symlinkSync(join(r27SymProj, "protected-dir/tokens.css"), join(r27SymProj, "src/bypass.css"));
    const r27FixRes = applyFloorFixes(r27SymProj, { dryRun: false, backup: true });
    assert.equal(r27FixRes.filesModified, 1, "Only regular src/ok.css must be modified");
    assert.equal(readFileSync(r27OutVictim, "utf8"), ".v { outline: none; }\n", "External symlink target must not be overwritten");
    assert.equal(readFileSync(join(r27SymProj, "protected-dir/tokens.css"), "utf8"), ".t { outline: none; }\n", "protectedFiles must not be bypassed via symlink");
    assert.equal(existsSync(r27DanglingBakTarget), false, "Dangling .dsaf.bak symlink must not create outside target");

    const r27ManualDir = join(scratch, "r27-manual-dir");
    mkdirSync(r27ManualDir, { recursive: true });
    writeFileSync(join(r27ManualDir, "styled.tsx"), "export const B = styled.div`outline: none; transition: all 200ms; width: 100vw;`;\n");
    writeFileSync(join(r27ManualDir, "inline.tsx"), 'export const I = () => <div style={{ outline: "none", transition: "all 200ms", width: "100vw" }} />;\n');
    writeFileSync(join(r27ManualDir, "page.html"), '<button style="outline: none; transition: all 200ms; width: 100vw;">Go</button>\n');
    const r27ManualPlan = planFloorFixes(r27ManualDir, { dryRun: true });
    assert.equal(r27ManualPlan.beforeFloor, 9);
    assert.equal(r27ManualPlan.filesPlanned, 0);
    assert.equal(r27ManualPlan.manualSkipped.length, 9, "Un-autofixable inline/CSS-in-JS Floor findings must populate manualSkipped");

    // Round 28 regressions (A2-H2 cva variants remediation, A2-L2 same-line size-[100vw] manualSkipped accounting)
    const r28Dir = join(scratch, "r28-fix");
    mkdirSync(r28Dir, { recursive: true });
    writeFileSync(
      join(r28Dir, "cva.tsx"),
      'export const btn = cva("px-4 py-2", { variants: { variant: { bad: "transition-all w-[100vw] outline-none" } } });\nexport const M = () => <div className="w-[100vw] size-[100vw]" />;\n'
    );
    const r28Plan = applyFloorFixes(r28Dir, { dryRun: true });
    assert.equal(r28Plan.beforeFloor, 5, "R28 A2-H2/L2: 3 cva Floor + 2 same-line 100vw Floor findings");
    assert.equal(r28Plan.manualSkipped.length, 1, "R28 A2-L2: unpatched size-[100vw] on same line as w-[100vw] must appear in manualSkipped");
    assert.equal(r28Plan.manualSkipped[0].ruleId, "dsaf/no-100vw");
    assert.equal(r28Plan.manualSkipped[0].line, 2);
    const r28Applied = applyFloorFixes(r28Dir, { dryRun: false });
    assert.match(readFileSync(join(r28Dir, "cva.tsx"), "utf8"), /transition-colors w-full outline-none focus-visible:ring-2 focus-visible:ring-offset-2/, "R28 A2-H2: cva variants must be patched cleanly");
    assert.equal(r28Applied.afterFloor, 1, "Only manual size-[100vw] remains unpatched");

    // Round 29 (A2-M3, A2-M6, A2-H2)
    const r29Dir = join(scratch, "r29-fix");
    mkdirSync(r29Dir, { recursive: true });
    writeFileSync(join(r29Dir, "mix.html"), '<style>button:focus { outline: none; }</style><div style="outline: none;">X</div>\n');
    writeFileSync(join(r29Dir, "comb.css"), ".btn:focus > .label { outline: none; }\n.guard:focus:not(:focus-visible) > .label { outline: none; }\n");
    writeFileSync(join(r29Dir, "Btn.svelte"), '<button on:click|preventDefault|stopPropagation={go} class="transition-all">Go</button>\n');
    const r29Plan = planFloorFixes(r29Dir, { dryRun: true });
    assert.equal(r29Plan.beforeFloor, 4, "R29: 2 mix.html + 1 .btn:focus > .label + 1 Btn.svelte (guarded combinator ignored)");
    const mixPlan = r29Plan.files.find((p) => p.rel.endsWith("mix.html"));
    assert.ok(mixPlan, "mix.html should appear in r29Plan.files");
    assert.equal(mixPlan.skipped.length, 1, "R29 A2-M3: same-line inline outline:none must still appear in file skipped");
    assert.equal(r29Plan.manualSkipped.length, 1, "R29 A2-M3: same-line inline outline:none must still appear in manualSkipped");
    assert.equal(r29Plan.manualSkipped[0].line, 1);
    const r29Applied = applyFloorFixes(r29Dir, { dryRun: false });
    const combCssOut = readFileSync(join(r29Dir, "comb.css"), "utf8");
    assert.match(combCssOut, /\.btn:focus:not\(:focus-visible\) > \.label/, "R29 A2-M6: must scope ancestor :focus before combinator");
    assert.match(combCssOut, /\.btn:focus-visible > \.label \{/, "R29 A2-M6: must emit reachable .btn:focus-visible > .label");
    assert.match(readFileSync(join(r29Dir, "Btn.svelte"), "utf8"), /transition-colors/, "R29 A2-H2: Svelte chained modifiers element patched");
    assert.equal(r29Applied.afterFloor, 1, "Only manual inline style='outline: none' in mix.html remains");

    // Round 30 (A2-L6): multi-<style> focus check across unscoped styles (0 edits), while <style scoped> must not cover unscoped <style>
    const r30Dir = join(scratch, "r30-fix");
    mkdirSync(r30Dir, { recursive: true });
    writeFileSync(
      join(r30Dir, "safe.html"),
      "<style>.btn:focus { outline: none; }</style>\n<style>.btn:focus-visible { outline: 2px solid var(--ring); }</style>\n"
    );
    writeFileSync(
      join(r30Dir, "Scoped.vue"),
      "<style>.btn:focus { outline: none; }</style>\n<style scoped>.btn:focus-visible { outline: 2px solid var(--ring); }</style>\n"
    );
    const r30Plan = planFloorFixes(r30Dir, { dryRun: true });
    assert.equal(r30Plan.beforeFloor, 1, "R30 A2-L6: only Scoped.vue unscoped <style> must fail");
    assert.equal(r30Plan.filesPlanned, 1);
    assert.ok(r30Plan.files[0].rel.endsWith("Scoped.vue"));

    // Round 31 regressions (A2-H2 nested :focus ancestor, A2-M5 border:none base, A2-M6 cross-<style>, A2-M7 multi-decl ruleLine, A2-M8 non-zero ring-opacity-75)
    const r31Dir = join(scratch, "r31-fix");
    mkdirSync(r31Dir, { recursive: true });
    writeFileSync(
      join(r31Dir, "nested-anc.css"),
      ".btn:focus { .label { outline: none; } }\n.fv-only:focus-visible { .label { outline: none; } }\n.card {\n  .item:focus { outline: none; }\n}\n"
    );
    writeFileSync(
      join(r31Dir, "border-supp.css"),
      ".b1 { border: none; }\n.b1:focus { outline: none; border-color: blue; }\n.b2 { border: none; }\n.b2:focus { outline: none; }\n.b2:focus-visible { border-color: blue; }\n"
    );
    writeFileSync(
      join(r31Dir, "cross.html"),
      "<style>.safe:focus, .bad:focus { outline: none; }</style>\n<style>.safe:focus-visible { outline: 2px solid blue; }</style>\n"
    );
    writeFileSync(
      join(r31Dir, "multi-decl.css"),
      ".m:focus {\n  outline-style: none;\n  outline-width: 0;\n}\n"
    );
    writeFileSync(
      join(r31Dir, "OpacityBtn.tsx"),
      'export const A = () => <button className="outline-none focus:ring-opacity-75" />;\nexport const B = () => <button className="outline-none focus:ring-opacity-0" />;\n'
    );
    const r31Plan = planFloorFixes(r31Dir, { dryRun: true });
    const nestedPlan = r31Plan.files.find((f) => f.rel.endsWith("nested-anc.css"));
    assert.ok(nestedPlan, "R31 A2-H2: nested-anc.css must be planned");
    assert.equal(nestedPlan.skipped.length, 1, "R31 A2-H2: .btn:focus { .label } must be manually skipped once");
    assert.match(nestedPlan.skipped[0].reason, /nested rule inside :focus ancestor/i);
    assert.equal(nestedPlan.patchCount, 3, "R31 A2-H2: in-place :focus-visible replacement + .card .item:focus rewrite/insert");

    const r31Apply = applyFloorFixes(r31Dir, { dryRun: false });
    const nestedOut = readFileSync(join(r31Dir, "nested-anc.css"), "utf8");
    assert.doesNotMatch(nestedOut, /\.label:focus-visible/, "R31 A2-H2: must NOT insert .label:focus-visible inside .btn:focus");
    assert.match(nestedOut, /\.fv-only:focus-visible \{ \.label \{ outline: 2px solid/, "R31 A2-H2: .fv-only:focus-visible { .label } replaces in place");
    assert.match(nestedOut, /\.item:focus:not\(:focus-visible\)[\s\S]*\.item:focus-visible \{ outline: 2px solid/, "R31 A2-H2: .card { .item:focus } still patches cleanly");
    const r31Pass2 = applyFloorFixes(r31Dir, { dryRun: false });
    assert.equal(readFileSync(join(r31Dir, "nested-anc.css"), "utf8"), nestedOut, "R31 A2-H2: second pass must be idempotent");
    assert.equal(r31Pass2.files.length, 0);

    const crossOut = readFileSync(join(r31Dir, "cross.html"), "utf8");
    assert.match(crossOut, /\.bad:focus-visible \{/, "R31 A2-M6: inserts missing .bad:focus-visible");
    assert.equal((crossOut.match(/\.safe:focus-visible/g) || []).length, 1, "R31 A2-M6: must NOT duplicate .safe:focus-visible across <style>");

    const borderOut = readFileSync(join(r31Dir, "border-supp.css"), "utf8");
    assert.match(borderOut, /\.b1:focus-visible \{ outline: 2px solid/, "R31 A2-M5: b1:focus border-color only on base border:none is suppressed -> inserts visible outline");
    assert.match(borderOut, /\.b2:focus-visible \{ outline: 2px solid/, "R31 A2-M5: b2:focus-visible { border-color } alone is suppressed -> inserts visible outline");

    const multiPlan = r31Plan.files.find((f) => f.rel.endsWith("multi-decl.css"));
    assert.equal(multiPlan.skipped.length, 0, "R31 A2-M7: multi-declaration outline removal must produce 0 spurious skipped");

    const opOut = readFileSync(join(r31Dir, "OpacityBtn.tsx"), "utf8");
    assert.match(opOut, /outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus:ring-opacity-75/, "R31 A2-M8: ring-opacity-75 must patch");
    assert.match(opOut, /outline-none focus:ring-opacity-0/, "R31 A2-M8: ring-opacity-0 must stay skipped");
    assert.equal(r31Apply.afterFloor, 2, "R31: only nested .btn:focus { .label } + focus:ring-opacity-0 remain Floor");

    // Round 32 regressions (A2-H1 @apply arbitrary utilities must patch validly without duplicate CSS collision)
    const r32Dir = join(scratch, "r32-fix");
    mkdirSync(r32Dir, { recursive: true });
    writeFileSync(
      join(r32Dir, "apply-arb.css"),
      ".card { @apply [width:100vw] [min-width:100vw] [transition:all] [outline:none]; }\n"
    );
    const r32Apply = applyFloorFixes(r32Dir, { dryRun: false });
    const r32CssOut = readFileSync(join(r32Dir, "apply-arb.css"), "utf8");
    assert.equal(r32Apply.afterFloor, 0, "R32 A2-H1: @apply arbitrary utilities must fix cleanly to afterFloor=0");
    assert.match(
      r32CssOut,
      /@apply \[width:100%\] \[min-width:100%\] transition-colors \[outline:none\] focus-visible:ring-2 focus-visible:ring-offset-2;/,
      "R32 A2-H1: @apply [width:100vw]/[min-width:100vw]/[transition:all]/[outline:none] must patch without corrupting bracket syntax"
    );

    // Round 33 regressions (A2-H2 & A2-L8: markup transition-[all] + [width:100vw] + safe skip for complex variants)
    const r33Dir = join(scratch, "r33-fix");
    mkdirSync(r33Dir, { recursive: true });
    writeFileSync(
      join(r33Dir, "card.tsx"),
      '<button className="hover:transition-[all] [width:100vw] transition-[all_200ms] outline-none focus-visible:shadow-[0_0_0_2px_#005fcc]" />\n'
    );
    const r33Apply = applyFloorFixes(r33Dir, { dryRun: false });
    const r33Out = readFileSync(join(r33Dir, "card.tsx"), "utf8");
    assert.match(r33Out, /hover:transition-colors \[width:100%\] transition-\[all_200ms\]/, "R33 A2-H2/L8: exact transition-[all]/[width:100vw] patched while complex transition-[all_200ms] skipped");
    assert.equal(r33Apply.afterFloor, 1, "R33 A2-H2/M6/L8: only skipped transition-[all_200ms] remains Floor (shadow-[...] focus ring accepted)");
    assert.ok(r33Apply.manualSkipped.some((sk) => sk.ruleId === "dsaf/no-transition-all" && /transition-\[all_200ms\]/.test(sk.reason)));

    // Round 34 (A2-M5 cross-file --ds-css @layer order & hierarchical sub-layers, A2-L4 w-screen, A2-L6 @apply transition-[all]):
    const r34DsCssDir = join(scratch, "r34-dscss");
    mkdirSync(r34DsCssDir, { recursive: true });
    const r34DsCssFile = join(r34DsCssDir, "ds.css");
    writeFileSync(
      r34DsCssFile,
      `${"/* pad */\n".repeat(12)}@layer base { .btn:focus-visible { outline: 2px solid blue; } }\n`
    );
    writeFileSync(
      join(r34DsCssDir, "app.css"),
      "@layer utilities { .btn:focus { outline: none; color: red; } }\n"
    );
    const r34CrossApply = applyFloorFixes(join(r34DsCssDir, "app.css"), { dryRun: false, dsCss: [r34DsCssFile] });
    assert.equal(r34CrossApply.afterFloor, 0, "R34 A2-M5: cross-file lower @layer base must not falsely satisfy higher @layer utilities");
    assert.match(readFileSync(join(r34DsCssDir, "app.css"), "utf8"), /\.btn:focus-visible \{ outline: 2px solid/);

    writeFileSync(
      join(r34DsCssDir, "utils.css"),
      ".a { @apply transition-[all] w-screen min-w-screen max-w-screen; }\n"
    );
    writeFileSync(
      join(r34DsCssDir, "Page.tsx"),
      'export const Page = () => <div className="sm:w-screen min-w-screen max-w-screen w-screen-md" />;\n'
    );
    const r34UtilApply = applyFloorFixes(join(r34DsCssDir, "utils.css"), { dryRun: false });
    assert.equal(r34UtilApply.afterFloor, 0, "R34 A2-L4/L6: @apply transition-[all] and w-screen/min-w-screen/max-w-screen fix to 0");
    assert.match(readFileSync(join(r34DsCssDir, "utils.css"), "utf8"), /@apply transition-colors w-full min-w-full max-w-full;/);
    const r34PageApply = applyFloorFixes(join(r34DsCssDir, "Page.tsx"), { dryRun: false });
    assert.equal(r34PageApply.afterFloor, 0, "R34 A2-L4: markup w-screen variants fix cleanly while w-screen-md stays untouched");
    assert.match(readFileSync(join(r34DsCssDir, "Page.tsx"), "utf8"), /sm:w-full min-w-full max-w-full w-screen-md/);

    // Round 36 (R35-A2-H1 lower-layer unrelated !important & R35-A2-H4 conditional ring killer conflict):
    const r36FixDir = join(scratch, "r36-fix");
    mkdirSync(r36FixDir, { recursive: true });
    writeFileSync(
      join(r36FixDir, "layer.css"),
      "@layer base, components;\n@layer base { .btn:focus-visible { outline: 2px solid blue; box-shadow: none !important; } }\n@layer components { .btn:focus { color: red; outline: none; } }\n"
    );
    const r36LayerPlan = applyFloorFixes(join(r36FixDir, "layer.css"), { dryRun: false });
    assert.equal(r36LayerPlan.afterFloor, 0, "R36 A2-H1: fix-floor must add :focus-visible in @layer components instead of trusting lower @layer box-shadow: none !important");
    assert.match(readFileSync(join(r36FixDir, "layer.css"), "utf8"), /:focus-visible\s*\{\s*outline:\s*2px solid/);

    writeFileSync(
      join(r36FixDir, "RingKill.tsx"),
      'export const Btn = () => <button className="focus:outline-none dark:focus-visible:ring-0" />;\n'
    );
    const r36RingPlan = planFloorFixes(join(r36FixDir, "RingKill.tsx"));
    assert.equal(r36RingPlan.patchesPlanned, 0, "R36 A2-H4: dark:focus-visible:ring-0 must skip auto-patching incomplete focus-visible:ring-2");
    assert.ok(r36RingPlan.manualSkipped.some((s) => /conflicting focus ring suppression/i.test(s.reason)));

    // Round 38 (R37-A2-M2 @apply dark:focus-visible:ring-0 + ring-transparent + R37-A2-M1 earlier box-shadow):
    const r38FixDir = join(scratch, "r38-fix");
    mkdirSync(r38FixDir, { recursive: true });
    writeFileSync(join(r38FixDir, "apply-dark.css"), ".btn { @apply outline-none dark:focus-visible:ring-0; }\n");
    const r38ApplyDark = planFloorFixes(join(r38FixDir, "apply-dark.css"));
    assert.equal(r38ApplyDark.patchesPlanned, 0, "R38 A2-M2: @apply dark:focus-visible:ring-0 must skip auto-patching");
    assert.ok(r38ApplyDark.manualSkipped.some((s) => /conflicting @apply focus ring suppression/i.test(s.reason)));

    writeFileSync(join(r38FixDir, "RingTrans.tsx"), 'export const Btn = () => <button className="outline-none ring-transparent">x</button>;\n');
    const r38RingTrans = planFloorFixes(join(r38FixDir, "RingTrans.tsx"));
    assert.equal(r38RingTrans.patchesPlanned, 0, "R38 A2-M2: unconditional ring-transparent must skip auto-patching");
    assert.ok(r38RingTrans.manualSkipped.some((s) => /conflicting focus ring suppression/i.test(s.reason)));

    writeFileSync(join(r38FixDir, "RingZero.tsx"), 'export const Btn = () => <button className="outline-none ring-0">x</button>;\n');
    const r38RingZero = applyFloorFixes(join(r38FixDir, "RingZero.tsx"), { dryRun: false });
    assert.equal(r38RingZero.afterFloor, 0, "R38 A2-M2: unconditional ring-0 should still patch cleanly with focus-visible:ring-2");

    writeFileSync(
      join(r38FixDir, "boxshadow-order.css"),
      ".btn:focus-visible { box-shadow: 0 0 0 3px #1d4ed8; }\n.btn:focus { outline: none; background: #eee; }\n"
    );
    assert.equal(planFloorFixes(join(r38FixDir, "boxshadow-order.css")).patchesPlanned, 0, "R38 A2-M1: earlier :focus-visible box-shadow must prevent duplicate rule insertion");

    // Round 39 (R38-A2-H1/H2 focus suppression awareness in fix-floor):
    writeFileSync(
      join(r38FixDir, "apply-border-imp.css"),
      ".btn { border: 0 !important; outline: none; }\n.btn:focus-visible { @apply border-2 border-blue-500; }\n"
    );
    const r39ApplyBorder = applyFloorFixes(join(r38FixDir, "apply-border-imp.css"), { dryRun: false });
    assert.equal(r39ApplyBorder.afterFloor, 0, "R39 A2-H1: fix-floor must patch .btn:focus-visible blocked by base border: 0 !important");

    // Round 41 (R40-A2-M1 case-insensitive protectedFiles prefix + R40-A2-M2 direct !important preservation & sibling dedup):
    const r41FixDir = join(scratch, "r41-fix");
    mkdirSync(join(r41FixDir, ".dsaf"), { recursive: true });
    mkdirSync(join(r41FixDir, "src/DS"), { recursive: true });
    writeFileSync(join(r41FixDir, ".dsaf/rules.json"), JSON.stringify({ protectedFiles: ["src/ds"] }));
    writeFileSync(join(r41FixDir, "src/DS/btn.css"), ".btn { outline: none; }\n");
    if (process.platform === "darwin" || process.platform === "win32") {
      const r41ProtPlan = planFloorFixes(r41FixDir);
      assert.equal(r41ProtPlan.patchesPlanned, 0, "R41 A2-M1: src/ds prefix must protect src/DS/btn.css on case-insensitive FS");
      assert.equal(r41ProtPlan.protectedSkipped.length, 1);
    }

    const r41ImpOverrideCss = join(r41FixDir, "imp-override.css");
    writeFileSync(r41ImpOverrideCss, ".btn { outline: none !important; }\n.btn:focus-visible { outline: 0 !important; }\n");
    const r41ImpApply = applyFloorFixes(r41ImpOverrideCss, { dryRun: false });
    assert.equal(r41ImpApply.afterFloor, 0, "R41 A2-M2: direct :focus-visible repair must preserve !important against base !important");
    assert.match(readFileSync(r41ImpOverrideCss, "utf8"), /\.btn:focus-visible \{ outline: 2px solid [^;]+ !important; outline-offset: 2px; \}/);

    const r41CoexistCss = join(r41FixDir, "coexist.css");
    writeFileSync(r41CoexistCss, ".btn:focus { outline: none !important; }\n.btn:focus-visible { outline: 0 !important; }\n");
    const r41CoexistApply = applyFloorFixes(r41CoexistCss, { dryRun: false });
    assert.equal(r41CoexistApply.afterFloor, 0, "R41 A2-M2: coexisting :focus + :focus-visible outline:0 !important must fix cleanly");
    assert.equal((readFileSync(r41CoexistCss, "utf8").match(/\.btn:focus-visible\b/g) || []).length, 1, "R41 A2-M2: must NOT insert duplicate .btn:focus-visible rule");

    // Round 42 (R41-A2-M4 deduplicate repeated scheduled :focus-visible fallback + R41-A2-M3 external partial @layer topo order):
    const r42MultiCss = join(r41FixDir, "multi-nonrewritable.css");
    writeFileSync(r42MultiCss, ".btn:focus { color: red; outline: none; }\n.btn:focus { background: blue; outline: none; }\n");
    const r42MultiApply = applyFloorFixes(r42MultiCss, { dryRun: false });
    assert.equal(r42MultiApply.afterFloor, 0, "R42 A2-M4: multiple non-rewritable :focus rules must fix cleanly");
    assert.equal(r42MultiApply.manualSkipped.length, 0, "R43 A2-L1: coalesced fallback must credit all inherited lines in patchedCounts");
    assert.equal(
      (readFileSync(r42MultiCss, "utf8").match(/\.btn:focus-visible\b/g) || []).length,
      1,
      "R42 A2-M4: must insert .btn:focus-visible fallback only once after final rule"
    );

    const r42LayerDs = join(r41FixDir, "layer-ds.css");
    const r42LayerApp = join(r41FixDir, "layer-app.css");
    writeFileSync(r42LayerDs, "@layer components { .btn:focus-visible { outline: 2px solid #1d4ed8; } }\n");
    writeFileSync(r42LayerApp, "@layer base, components;\n@layer base { .btn:focus { color: red; outline: none; } }\n");
    const r42LayerPlan = planFloorFixes(r42LayerApp, { dsCss: [r42LayerDs] });
    assert.equal(r42LayerPlan.patchesPlanned, 0, "R42 A2-M3: fix-floor must recognize external higher-layer :focus-visible");

    // Round 43 (R42-A2-H4 @apply suppressed by CSS box-shadow, R42-A2-M10 transition: all!important):
    const r43ApplyBoxSup = join(r41FixDir, "apply-box-sup.css");
    writeFileSync(
      r43ApplyBoxSup,
      ".btn { @apply outline-none focus-visible:ring-2; box-shadow: none !important; }\n.btn2 { @apply outline-none; box-shadow: none !important; }\n"
    );
    const r43ApplyBoxRes = applyFloorFixes(r43ApplyBoxSup, { dryRun: false });
    assert.equal(r43ApplyBoxRes.afterFloor, 0, "R43 A2-H4: suppressed @apply ring must fall back to focus-visible:outline-2");
    assert.match(readFileSync(r43ApplyBoxSup, "utf8"), /focus-visible:outline-2/);

    const r43ApplyUnrecov = join(r41FixDir, "apply-unrecov.css");
    writeFileSync(
      r43ApplyUnrecov,
      ".btn { @apply outline-none focus-visible:ring-2; box-shadow: none !important; outline: none !important; }\n"
    );
    const r43UnrecovPlan = planFloorFixes(r43ApplyUnrecov);
    assert.equal(r43UnrecovPlan.patchesPlanned, 0, "R43 A2-H4: unrecoverable CSS outline + box-shadow suppression must skip safely");
    assert.ok(r43UnrecovPlan.manualSkipped.length >= 1, "R43 A2-H4: unrecoverable @apply suppression must report manualSkipped");

    const r43TransImp = join(r41FixDir, "trans-imp.css");
    writeFileSync(r43TransImp, ".card { transition: all!important; }\n.chip { transition: all 0.2s ease!important; }\n");
    const r43TransRes = applyFloorFixes(r43TransImp, { dryRun: false });
    assert.equal(r43TransRes.patchesApplied, 2, "R43 A2-M10: transition: all!important and timed all!important must both patch");
    assert.doesNotMatch(readFileSync(r43TransImp, "utf8"), /\btransition(?:-property)?:\s*all/i);

    // Round 44 (R43-A2-H9 !shadow-none / [box-shadow:none]! conflict detection):
    const r44TwShadow = join(r41FixDir, "tw-shadow-conflict.tsx");
    writeFileSync(
      r44TwShadow,
      [
        'export const A = () => <button className="!shadow-none outline-none">A</button>;',
        'export const B = () => <button className="[box-shadow:none]! outline-none">B</button>;',
        'export const C = () => <button className="shadow-none outline-none">C</button>;',
      ].join("\n") + "\n"
    );
    const r44TwRes = applyFloorFixes(r44TwShadow, { dryRun: false });
    assert.equal(r44TwRes.patchesApplied, 1, "R44 A2-H9: only base shadow-none must auto-patch while !shadow-none & [box-shadow:none]! skip");
    assert.ok(r44TwRes.manualSkipped.length >= 2, "R44 A2-H9: conflicting !shadow-none & [box-shadow:none]! must report manualSkipped");
    const r44TwBody = readFileSync(r44TwShadow, "utf8");
    assert.doesNotMatch(r44TwBody, /!shadow-none[^\n]*focus-visible:ring-2/);
    assert.doesNotMatch(r44TwBody, /\[box-shadow:none\]![^\n]*focus-visible:ring-2/);
    assert.match(r44TwBody, /shadow-none outline-none focus-visible:ring-2/);

    const r44ApplyShadow = join(r41FixDir, "apply-shadow-conflict.css");
    writeFileSync(r44ApplyShadow, ".btn { @apply outline-none [box-shadow:none]!; }\n");
    const r44ApplyPlan = planFloorFixes(r44ApplyShadow);
    assert.equal(r44ApplyPlan.patchesPlanned, 0, "R44 A2-H9: @apply [box-shadow:none]! conflict must skip");
    assert.ok(r44ApplyPlan.manualSkipped.length >= 1);

    // Round 46 (R45 A2-H1 light-dark/color-mix zero-alpha focus outline detection + remediation):
    const r46ZeroMixCss = join(r41FixDir, "zero-mix-focus.css");
    writeFileSync(r46ZeroMixCss, ".b:focus { outline: none; }\n.b:focus-visible { outline: 2px solid light-dark(transparent, #1d4ed8); }\n");
    const r46ZeroMixRes = applyFloorFixes(r46ZeroMixCss, { dryRun: false });
    assert.ok(r46ZeroMixRes.patchesApplied >= 1, "R46 A2-H1: invisible light-dark focus outline must be remediated");
    assert.equal(r46ZeroMixRes.afterFloor, 0, "R46 A2-H1: remediated light-dark focus outline must pass Floor");

    // Round 47 (A2-M6 externalCssBlocks merged into allCandidateBlocks in buildFocusReplacementEdits):
    const r47ExtDir = join(scratch, "r47-ext-ds");
    mkdirSync(r47ExtDir, { recursive: true });
    const r47DsCss = join(r47ExtDir, "ds.css");
    writeFileSync(
      r47DsCss,
      [
        ".ext-btn:focus-visible { outline: 2px solid #005fcc; outline-offset: 2px; }",
        ".ext-imp:focus { outline: none !important; box-shadow: 0 0 0 2px #005fcc; }",
      ].join("\n") + "\n"
    );
    const r47CompCss = join(r47ExtDir, "comp.css");
    writeFileSync(
      r47CompCss,
      [
        ".ext-btn:focus { outline: none; }",
        ".ext-imp:focus-visible { outline: none; box-shadow: none; }",
      ].join("\n") + "\n"
    );
    const r47ExtRes = applyFloorFixes(r47CompCss, { dryRun: false, dsCss: [r47DsCss] });
    assert.equal(r47ExtRes.afterFloor, 0, "R47 A2-M6: fix-floor with --ds-css must remediate to 0 Floor violations");
    const r47CompAfter = readFileSync(r47CompCss, "utf8");
    assert.doesNotMatch(r47CompAfter, /\.ext-btn:focus-visible/, "R47 A2-M6: must not insert duplicate .ext-btn:focus-visible already provided by --ds-css");
    assert.match(r47CompAfter, /\.ext-imp:focus-visible\s*\{[^}]*!important/, "R47 A2-M6: must emit !important when --ds-css has .ext-imp:focus { outline: none !important }");

    // Round 48 (A2-H1 external suppression rules in --ds-css without visible focus indicator):
    const r48ExtDir = join(scratch, "r48-ext-supp");
    mkdirSync(r48ExtDir, { recursive: true });
    const r48DsCss = join(r48ExtDir, "ds.css");
    writeFileSync(
      r48DsCss,
      [
        ".ext-base { border: 0 !important; box-shadow: none !important; }",
        ".ext-fv-fail:focus-visible { box-shadow: none !important; outline: none; }",
        ".ext-only-imp:focus { outline: none !important; }",
      ].join("\n") + "\n"
    );
    const r48CompCss = join(r48ExtDir, "comp.css");
    writeFileSync(
      r48CompCss,
      [
        ".ext-base:focus-visible { outline: none; box-shadow: 0 0 0 2px #005fcc; }",
        ".ext-fv-fail:focus { outline: none; }",
        ".ext-only-imp:focus-visible { outline: none; }",
      ].join("\n") + "\n"
    );
    const r48PreCheck = checkTarget(r48CompCss, { tier: "floor", dsCss: [r48DsCss] });
    assert.equal(r48PreCheck.counts.floor, 3, "R48 A2-H1: external base/focus suppressions must trigger Floor violations before fix");
    const r48ExtRes = applyFloorFixes(r48CompCss, { dryRun: false, dsCss: [r48DsCss] });
    assert.equal(r48ExtRes.afterFloor, 0, "R48 A2-H1: fix-floor with external suppression --ds-css must remediate to 0 Floor violations");
    const r48CompAfter = readFileSync(r48CompCss, "utf8");
    assert.match(r48CompAfter, /\.ext-only-imp:focus-visible\s*\{[^}]*outline:[^;]*!important/, "R48 A2-H1: must emit !important against external .ext-only-imp:focus { outline: none !important }");

    // Round 50 (R50-A2-M5 compound 100vw arithmetic must skip cleanly while plain / !important / commented 100vw rewrite):
    const r50VwDir = join(scratch, "r50-vw");
    mkdirSync(r50VwDir, { recursive: true });
    const r50VwScss = join(r50VwDir, "comp.scss");
    writeFileSync(r50VwScss, ".a { width: 100vw - 2vw; }\n");
    const r50VwSkipRes = applyFloorFixes(r50VwScss, { dryRun: false });
    assert.equal(r50VwSkipRes.patchesApplied, 0, "R50 A2-M5: compound width: 100vw - 2vw must not be rewritten");
    assert.equal(readFileSync(r50VwScss, "utf8"), ".a { width: 100vw - 2vw; }\n");
    assert.ok(r50VwSkipRes.manualSkipped.some((s) => s.ruleId === "dsaf/no-100vw"));
    const r50VwOkCss = join(r50VwDir, "ok.css");
    writeFileSync(r50VwOkCss, ".b { width: 100vw !important; }\n.c { inline-size: 100vw /* full */; }\n");
    const r50VwOkRes = applyFloorFixes(r50VwOkCss, { dryRun: false });
    assert.equal(r50VwOkRes.afterFloor, 0, "R50 A2-M5: standalone 100vw !important and commented 100vw must remediate cleanly");
    assert.equal(readFileSync(r50VwOkCss, "utf8"), ".b { width: 100% !important; }\n.c { inline-size: 100% /* full */; }\n");

    // Round 52 (R52-A2-M4 @apply autofix must re-evaluate border/box-shadow suppression for candidate focus-visible:ring-2):
    const r52AppDir = join(scratch, "r52-apply-boximp");
    mkdirSync(r52AppDir, { recursive: true });
    const r52AppCss = join(r52AppDir, "btn.css");
    writeFileSync(r52AppCss, ".btn { @apply outline-none; }\n.btn:focus { box-shadow: none !important; }\n");
    const r52AppRes = applyFloorFixes(r52AppCss, { dryRun: false });
    assert.equal(r52AppRes.afterFloor, 0, "R52 A2-M4: @apply outline-none with .btn:focus { box-shadow: none !important } must fall back to safe focus recovery");
    const r52AppAfter = readFileSync(r52AppCss, "utf8");
    assert.doesNotMatch(r52AppAfter, /focus-visible:ring-2/, "R52 A2-M4: must NOT insert focus-visible:ring-2 when box-shadow is !important-suppressed");
    assert.match(r52AppAfter, /focus-visible:outline-/, "R52 A2-M4: must insert outline focus recovery when box-shadow is !important-suppressed");

    // Round 53 (R53-A2-H1 conditional @apply focus recovery + R53-A2-M1 has-focus pairing):
    const r53Dir = join(scratch, "r53-fixes");
    mkdirSync(r53Dir, { recursive: true });
    const r53ValidCondCss = join(r53Dir, "valid-cond.css");
    const r53ValidCondSrc =
      ".a { @apply dark:focus:outline-none dark:focus-visible:ring-2; }\n.b { @apply dark:focus:outline-none dark:focus-visible:outline-2; }\n.c:focus-visible { @apply dark:outline-none dark:ring-2; }\n";
    writeFileSync(r53ValidCondCss, r53ValidCondSrc);
    const r53ValidCondRes = applyFloorFixes(r53ValidCondCss, { dryRun: false });
    assert.equal(r53ValidCondRes.beforeFloor, 0, "R53 A2-H1: valid conditional @apply rules must have beforeFloor=0");
    assert.equal(r53ValidCondRes.patchesApplied, 0, "R53 A2-H1: must NOT mutate valid conditional @apply rules");
    assert.equal(readFileSync(r53ValidCondCss, "utf8"), r53ValidCondSrc);

    const r53NakedCondCss = join(r53Dir, "naked-cond.css");
    writeFileSync(r53NakedCondCss, ".a { @apply dark:focus:outline-none; }\n");
    const r53NakedCondRes = applyFloorFixes(r53NakedCondCss, { dryRun: false });
    assert.equal(r53NakedCondRes.afterFloor, 0, "R53 A2-H1: naked dark:focus:outline-none must fix to 0 Floor");
    assert.match(readFileSync(r53NakedCondCss, "utf8"), /dark:focus-visible:ring-2 dark:focus-visible:ring-offset-2/);

    const r53HasOkTsx = join(r53Dir, "HasOk.tsx");
    const r53HasOkSrc = '<div className="has-focus:outline-none has-focus-visible:ring-2" />\n';
    writeFileSync(r53HasOkTsx, r53HasOkSrc);
    const r53HasOkRes = applyFloorFixes(r53HasOkTsx, { dryRun: false });
    assert.equal(r53HasOkRes.beforeFloor, 0, "R53 A2-M1: has-focus:outline-none has-focus-visible:ring-2 must have beforeFloor=0");
    assert.equal(r53HasOkRes.patchesApplied, 0);

    const r53HasNakedTsx = join(r53Dir, "HasNaked.tsx");
    writeFileSync(r53HasNakedTsx, '<div className="has-focus:outline-none" />\n');
    const r53HasNakedRes = applyFloorFixes(r53HasNakedTsx, { dryRun: false });
    assert.equal(r53HasNakedRes.afterFloor, 0, "R53 A2-M1: naked has-focus:outline-none must repair with focus-within:ring-2");
    assert.match(readFileSync(r53HasNakedTsx, "utf8"), /focus-within:ring-2 focus-within:ring-offset-2/);

    // Round 54 (#9): group-focus* / peer-focus* variants must stay untouched when valid and preserve prefix when repaired
    const r54ValidRel = join(r53Dir, "RelOk.html");
    const r54ValidRelSrc = '<button class="group-focus-visible:outline-none group-focus-visible:ring-2 group-focus:outline-none group-focus:ring-2">Go</button>\n';
    writeFileSync(r54ValidRel, r54ValidRelSrc);
    const r54ValidRelRes = applyFloorFixes(r54ValidRel, { dryRun: false });
    assert.equal(r54ValidRelRes.beforeFloor, 0, "R54 #9: valid group-focus-visible & group-focus pairs must have beforeFloor=0");
    assert.equal(r54ValidRelRes.patchesApplied, 0);
    assert.equal(readFileSync(r54ValidRel, "utf8"), r54ValidRelSrc);

    const r106RelGrp = join(r53Dir, "R106RelGrp.html");
    writeFileSync(r106RelGrp, '<button class="focus:outline-none group-focus:ring-2">Go</button>\n');
    const r106RelGrpRes = applyFloorFixes(r106RelGrp, { dryRun: false });
    assert.equal(r106RelGrpRes.beforeFloor, 1, "R106 A3-3: focus:outline-none group-focus:ring-2 must report beforeFloor=1");
    assert.equal(r106RelGrpRes.afterFloor, 0, "R106 A3-3: focus:outline-none group-focus:ring-2 must repair cleanly to afterFloor=0");

    for (const [fn, eol] of [["R106LcLf.tsx", "\n"], ["R106LcCrlf.tsx", "\r\n"]]) {
      const fp = join(r53Dir, fn);
      writeFileSync(fp, `const A = () => <div className={"text-sm \\${eol}w-[100vw]"} />;${eol}`);
      const lcRes = applyFloorFixes(fp, { dryRun: false });
      assert.equal(lcRes.beforeFloor, 1, `R106 A3-6 (${fn}): expected beforeFloor=1`);
      assert.equal(lcRes.afterFloor, 0, `R106 A3-6 (${fn}): expected afterFloor=0`);
      assert.equal(lcRes.filesModified, 1, `R106 A3-6 (${fn}): expected filesModified=1`);
      assert.match(readFileSync(fp, "utf8"), /w-full/);
    }

    const r54NakedRel = join(r53Dir, "RelNaked.html");
    writeFileSync(r54NakedRel, '<button class="group-focus:outline-none dark:group-focus/card:outline-none">Go</button>\n');
    const r54NakedRelRes = applyFloorFixes(r54NakedRel, { dryRun: false });
    assert.equal(r54NakedRelRes.afterFloor, 0, "R54 #9: naked group-focus/named removals must fix to 0 Floor");
    const r54FixedRel = readFileSync(r54NakedRel, "utf8");
    assert.match(r54FixedRel, /group-focus:ring-2 group-focus:ring-offset-2/);
    assert.match(r54FixedRel, /dark:group-focus\/card:ring-2 dark:group-focus\/card:ring-offset-2/);
    assert.doesNotMatch(r54FixedRel, /:focus-visible:ring-2/);

    // Round 55 (#3 group-has/peer-has/in-focus + #7 TSX braceExprs + #8 uppercase Tailwind):
    const r55ValidV4 = join(r53Dir, "V4Ok.tsx");
    const r55ValidV4Src = '<button className="group-has-[:focus]:outline-none group-has-[:focus-visible]:ring-2 peer-has-focus:outline-none peer-has-focus-visible:ring-2 in-focus-visible:outline-none in-focus-visible:ring-2">Go</button>\n';
    writeFileSync(r55ValidV4, r55ValidV4Src);
    const r55ValidV4Res = applyFloorFixes(r55ValidV4, { dryRun: false });
    assert.equal(r55ValidV4Res.beforeFloor, 0, "R55 #3: valid TW v4 group-has/peer-has/in-focus pairs must have beforeFloor=0");
    assert.equal(r55ValidV4Res.patchesApplied, 0);
    assert.equal(readFileSync(r55ValidV4, "utf8"), r55ValidV4Src);

    const r55NakedV4 = join(r53Dir, "V4Naked.tsx");
    writeFileSync(r55NakedV4, '<button className="group-has-[:focus]:outline-none peer-has-focus:outline-none in-focus-visible:outline-none">Go</button>\n');
    const r55NakedV4Res = applyFloorFixes(r55NakedV4, { dryRun: false });
    assert.equal(r55NakedV4Res.afterFloor, 0, "R55 #3: naked TW v4 relational removals must fix to 0 Floor");
    const r55FixedV4 = readFileSync(r55NakedV4, "utf8");
    assert.match(r55FixedV4, /group-has-\[:focus\]:ring-2 group-has-\[:focus\]:ring-offset-2/);
    assert.match(r55FixedV4, /peer-has-focus:ring-2 peer-has-focus:ring-offset-2/);
    assert.match(r55FixedV4, /in-focus-visible:ring-2 in-focus-visible:ring-offset-2/);
    assert.doesNotMatch(r55FixedV4, /group-has-\[:focus\]:focus-visible:/);
    assert.doesNotMatch(r55FixedV4, /in-focus-visible:focus-visible:/);

    const r55TsxText = join(r53Dir, "TsxTextCmt.tsx");
    writeFileSync(r55TsxText, 'export const X = () => (<><p>/* note</p>\n<button className="outline-none w-[100VW] transition-[ALL]">Go</button>\n<p>*/</p></>);\n');
    const r55TsxTextRes = applyFloorFixes(r55TsxText, { dryRun: false });
    assert.equal(r55TsxTextRes.beforeFloor, 3, "R55 #7/#8: TSX JSX text /* + uppercase w-[100VW]/transition-[ALL] must detect all 3 Floor findings");
    assert.equal(r55TsxTextRes.afterFloor, 0, "R55 #7/#8: must repair to 0 Floor");
    const r55FixedTsx = readFileSync(r55TsxText, "utf8");
    assert.match(r55FixedTsx, /focus-visible:ring-2/);
    assert.match(r55FixedTsx, /\bw-full\b/);
    assert.match(r55FixedTsx, /\btransition-colors\b/);

    // Round 56 (A2-H1 quoted Tailwind variants uncorrupted, A2-H2 valid ! modifier order, A2-H3 skip @keyframes):
    const r56Dir = join(scratch, "r56-h1-h2-h3");
    mkdirSync(r56Dir, { recursive: true });
    const r56CssQ = join(r56Dir, "quoted.css");
    writeFileSync(
      r56CssQ,
      [
        '.btn-a { @apply data-[state="open"]:outline-none; }',
        '.btn-b { @apply group-[data-state="open":focus]:outline-none; }',
        '.imp-stmt:focus-visible { @apply outline-none !important; box-shadow: none !important; }',
        '.imp-tok:focus-visible { @apply !outline-none; box-shadow: none !important; }',
        '.imp-dark:focus-visible { @apply dark:!outline-none; box-shadow: none !important; }',
      ].join("\n") + "\n"
    );
    const r56TsxQ = join(r56Dir, "Quoted.tsx");
    writeFileSync(r56TsxQ, 'export const M = () => <button className="data-[state=\'open\']:outline-none">Menu</button>;\n');
    const r56KfHtml = join(r56Dir, "kf.html");
    writeFileSync(r56KfHtml, '<style>@keyframes pulse{0%{outline:none}100%{outline:none}}.btn{outline:none}</style><button class="btn">Ok</button>\n');

    const r56Res = applyFloorFixes(r56Dir, { dryRun: false, rules: ["dsaf/no-outline-none-naked"] });
    assert.equal(r56Res.afterFloor, 0, "R56 A2-H1..H3: all fix-floor cases must remediate cleanly to afterFloor=0");

    const fixedCssQ = readFileSync(r56CssQ, "utf8");
    assert.doesNotMatch(fixedCssQ, /______/, "R56 A2-H1: must never write masked ______ into @apply");
    assert.match(fixedCssQ, /data-\[state="open"\]:focus-visible:ring-2/, "R56 A2-H1: @apply data-[state=\"open\"] unmasked");
    assert.match(fixedCssQ, /group-\[data-state="open":focus\]:ring-2/, "R56 A2-H1: @apply group-[data-state=\"open\":focus] unmasked");
    assert.doesNotMatch(fixedCssQ, /!(?:dark:)?focus-visible:outline-2/, "R56 A2-H2: must never place ! before focus variant");
    assert.match(fixedCssQ, /focus-visible:!outline-2\b/, "R56 A2-H2: @apply !outline-none emits focus-visible:!outline-2");
    assert.match(fixedCssQ, /dark:focus-visible:!outline-2\b/, "R56 A2-H2: @apply dark:!outline-none emits dark:focus-visible:!outline-2");
    assert.match(fixedCssQ, /\.imp-stmt:focus-visible \{ @apply outline-none focus-visible:outline-2 focus-visible:outline-offset-2 !important;/, "R56 A2-H2: statement !important keeps clean utility inside @apply ... !important");

    const fixedTsxQ = readFileSync(r56TsxQ, "utf8");
    assert.doesNotMatch(fixedTsxQ, /______/, "R56 A2-H1: JSX data-[state='open'] must stay unmasked");
    assert.match(fixedTsxQ, /data-\[state='open'\]:focus-visible:ring-2/, "R56 A2-H1: JSX quoted variant patched cleanly");

    const fixedKfHtml = readFileSync(r56KfHtml, "utf8");
    assert.doesNotMatch(fixedKfHtml, /(?:0%|100%):focus-visible/, "R56 A2-H3: must not corrupt @keyframes with 0%:focus-visible rules");
    assert.match(fixedKfHtml, /\.btn:focus-visible\b/, "R56 A2-H3: sibling .btn still gets :focus-visible patch");

    // R57 A2-H2: focusTargetOrder preservation in fix-floor (focus-visible:*:outline-none & @apply)
    const r57Dir = join(scratch, "r57-a2-h2");
    mkdirSync(r57Dir, { recursive: true });
    const r57Tsx = join(r57Dir, "Order.tsx");
    const r57Css = join(r57Dir, "order.css");
    writeFileSync(r57Tsx, 'export const C = () => <div className="focus-visible:*:outline-none">Ok</div>;\n');
    writeFileSync(r57Css, ".btn { @apply focus-visible:*:outline-none; }\n");
    const r57Res = applyFloorFixes(r57Dir, { dryRun: false, rules: ["dsaf/no-outline-none-naked"] });
    assert.equal(r57Res.beforeFloor, 2, "R57 A2-H2: both TSX and CSS focus-visible:*:outline-none must detect");
    assert.equal(r57Res.afterFloor, 0, "R57 A2-H2: both TSX and CSS must remediate to 0 Floor");
    assert.match(readFileSync(r57Tsx, "utf8"), /focus-visible:\*:ring-2 focus-visible:\*:ring-offset-2/);
    assert.match(readFileSync(r57Css, "utf8"), /focus-visible:\*:ring-2 focus-visible:\*:ring-offset-2/);

    // R60 parity (#9 CSS --icon-hint: <svg> & #3 <style jsx> comment safety):
    const r60Dir = join(scratch, "r60-css-jsx");
    mkdirSync(r60Dir, { recursive: true });
    const r60Css = join(r60Dir, "r60.css");
    const r60Tsx = join(r60Dir, "R60Hero.tsx");
    writeFileSync(
      r60Css,
      ":root { --icon-hint: <svg>; }\n/* .dead { transition: all 200ms; } */\n.btn { transition: all 200ms; }\n"
    );
    const r60CssRes = applyFloorFixes(r60Css, { dryRun: false });
    assert.equal(r60CssRes.beforeFloor, 1, "R60 #9: CSS --icon-hint: <svg> must not disable comment stripping before transition fix");
    assert.equal(r60CssRes.afterFloor, 0, "R60 #9: CSS transition: all must remediate cleanly to 0 Floor");
    const r60CssAfter = readFileSync(r60Css, "utf8");
    assert.match(r60CssAfter, /\/\* \.dead \{ transition: all 200ms; \} \*\//, "R60 #9: CSS comment must stay untouched");
    assert.match(r60CssAfter, /\.btn \{ transition: color 200ms,/, "R60 #9: live .btn transition: all must be patched");

    writeFileSync(
      r60Tsx,
      "export const H = () => <style jsx>{`\n/* .dead { transition: all 200ms; } */\n.btn { transition: all 200ms; }\n`}</style>;\n"
    );
    const r60TsxRes = applyFloorFixes(r60Tsx, { dryRun: false });
    assert.equal(r60TsxRes.beforeFloor, 1, "R60 #3: <style jsx> commented transition must be skipped");
    assert.equal(r60TsxRes.afterFloor, 0, "R60 #3: <style jsx> live .btn transition: all must remediate to 0 Floor");
    const r60TsxAfter = readFileSync(r60Tsx, "utf8");
    assert.match(r60TsxAfter, /\/\* \.dead \{ transition: all 200ms; \} \*\//, "R60 #3: <style jsx> comment must stay untouched");
    assert.match(r60TsxAfter, /\.btn \{ transition: color 200ms,/, "R60 #3: <style jsx> live .btn transition: all must be patched");

    // R61 (#1 single-line quoted <style jsx> focus insert, #2 <style jsx> template interpolation, #8 cascade !important block):
    {
      const r61Dir = join(scratch, "r61-fixes");
      mkdirSync(r61Dir, { recursive: true });
      const styleDqFile = join(r61Dir, "StyleDq.jsx");
      writeFileSync(styleDqFile, 'export const A = () => <style jsx>{".btn:focus { outline: none; }"}</style>;\n');
      const dqRes = applyFloorFixes(styleDqFile, { dryRun: false });
      assert.equal(dqRes.afterFloor, 0, "R61 #1: single-line <style jsx>{\"...\"} must remediate cleanly to 0 Floor");
      const dqAfter = readFileSync(styleDqFile, "utf8");
      assert.match(
        dqAfter,
        /^export const A = \(\) => <style jsx>\{"[^"\n]*:focus:not\(:focus-visible\)[^"\n]*:focus-visible[^"\n]*"\}<\/style>;\n$/,
        `R61 #1: quoted <style jsx> must not inject raw newline into string literal: ${dqAfter}`
      );

      const styleTplFile = join(r61Dir, "StyleTpl.tsx");
      const tplOrig = "export const B = ({ t }: { t: string }) => <style jsx>{`.box { transition: all ${t} ease; }`}</style>;\n";
      writeFileSync(styleTplFile, tplOrig);
      const tplRes = applyFloorFixes(styleTplFile, { dryRun: false });
      assert.equal(tplRes.patchesApplied, 0, "R61 #2: <style jsx> transition: all ${t} must not delete interpolation");
      assert.ok(tplRes.manualSkipped.length >= 1, "R61 #2: <style jsx> interpolated transition: all must report manualSkipped");
      assert.equal(readFileSync(styleTplFile, "utf8"), tplOrig, "R61 #2: original ${t} source must remain intact");

      const impDir = join(r61Dir, "cascade-imp");
      mkdirSync(impDir, { recursive: true });
      const dsImpFile = join(impDir, "ds.css");
      const appImpFile = join(impDir, "app.css");
      const appImpOrig = ".btn:focus { outline: none; color: red; }\n";
      writeFileSync(dsImpFile, ".btn { outline: none !important; }\n");
      writeFileSync(appImpFile, appImpOrig);
      const impRes = applyFloorFixes(appImpFile, { dryRun: false, dsCss: [dsImpFile] });
      assert.equal(impRes.beforeFloor, 1);
      assert.equal(impRes.afterFloor, 1);
      assert.equal(impRes.patchesApplied, 0, "R61 #8: unrecoverable cascade !important must not emit ineffective non-!important :focus-visible rule");
      assert.equal(impRes.manualSkipped.length, 1, "R61 #8: cascade !important block must record manualSkipped");
      assert.equal(readFileSync(appImpFile, "utf8"), appImpOrig, "R61 #8: app.css must stay unmodified when skipped");
    }

    // R62 #6 (dead :focus-visible before unfixable override), #7 (sibling covered manualSkipped), #8 (.htm uppercase <VIDEO>):
    {
      const r62Dir = join(scratch, "r62-tests");
      mkdirSync(r62Dir, { recursive: true });

      // #6a: .a:is(:focus-visible) unfixable override after .a { outline: none; }
      const r62DeadIsFile = join(r62Dir, "dead-is.css");
      const r62DeadIsOrig = ".a { outline: none; }\n.a:is(:focus-visible) { outline: none; }\n";
      writeFileSync(r62DeadIsFile, r62DeadIsOrig);
      const r62DeadIsRes = applyFloorFixes(r62DeadIsFile, { dryRun: false });
      assert.equal(r62DeadIsRes.beforeFloor, 2);
      assert.equal(r62DeadIsRes.afterFloor, 2);
      assert.equal(r62DeadIsRes.patchesApplied, 0, "R62 #6: must not insert dead :focus-visible before unfixable :is(:focus-visible)");
      assert.equal(r62DeadIsRes.manualSkipped.length, 2);
      assert.equal(readFileSync(r62DeadIsFile, "utf8"), r62DeadIsOrig, "R62 #6: file must remain untouched");

      // #6b: nested &:focus-visible unfixable override after .a { outline: none; }
      const r62DeadNestFile = join(r62Dir, "dead-nest.css");
      const r62DeadNestOrig = ".a { outline: none; }\n.a { &:focus-visible { outline: none; } }\n";
      writeFileSync(r62DeadNestFile, r62DeadNestOrig);
      const r62DeadNestRes = applyFloorFixes(r62DeadNestFile, { dryRun: false });
      assert.equal(r62DeadNestRes.beforeFloor, 2);
      assert.equal(r62DeadNestRes.afterFloor, 2);
      assert.equal(r62DeadNestRes.patchesApplied, 0, "R62 #6: must not insert dead :focus-visible before unfixable nested &:focus-visible");
      assert.equal(readFileSync(r62DeadNestFile, "utf8"), r62DeadNestOrig);

      // #7: sibling .a:focus { outline: none; color: inherit; } repaired by patching .a:focus-visible { outline: none; }
      const r62SibFile = join(r62Dir, "sibling-fixed.css");
      writeFileSync(r62SibFile, ".a:focus { outline: none; color: inherit; }\n.a:focus-visible { outline: none; }\n");
      const r62SibRes = applyFloorFixes(r62SibFile, { dryRun: false });
      assert.equal(r62SibRes.beforeFloor, 2);
      assert.equal(r62SibRes.afterFloor, 0);
      assert.deepEqual(r62SibRes.manualSkipped, [], "R62 #7: sibling :focus repaired by patching :focus-visible must not emit spurious manualSkipped");

      const r62SibPlainFile = join(r62Dir, "sibling-plain.css");
      writeFileSync(r62SibPlainFile, ".a { outline: none; color: inherit; }\n.a:focus-visible { outline: none; }\n");
      const r62SibPlainRes = applyFloorFixes(r62SibPlainFile, { dryRun: false });
      assert.equal(r62SibPlainRes.beforeFloor, 2);
      assert.equal(r62SibPlainRes.afterFloor, 0);
      assert.deepEqual(r62SibPlainRes.manualSkipped, [], "R62 #7: plain rule repaired by patching :focus-visible must not emit spurious manualSkipped");

      // #8: .htm case-insensitive uppercase <VIDEO autoplay>
      const r62HtmFile = join(r62Dir, "page.htm");
      writeFileSync(r62HtmFile, '<VIDEO autoplay src="hero.mp4"></VIDEO>\n');
      const r62HtmRes = applyFloorFixes(r62HtmFile, { dryRun: false });
      assert.equal(r62HtmRes.beforeFloor, 1, "R62 #8: .htm uppercase <VIDEO autoplay> must fail Floor before fix");
      assert.equal(r62HtmRes.afterFloor, 0, "R62 #8: .htm uppercase <VIDEO autoplay> must pass Floor after fix");
      assert.match(readFileSync(r62HtmFile, "utf8"), /<VIDEO muted playsinline autoplay src="hero\.mp4"><\/VIDEO>/);
    }

    // R63 #1 (preserve cva compoundVariants discriminators), #2 (fix TS generic helpers), #4 (fix uppercase HTML CLASS=):
    {
      const r63Dir = join(scratch, "r63-tests");
      mkdirSync(r63Dir, { recursive: true });

      const r63CvaOk = join(r63Dir, "cva-compound.tsx");
      const r63CvaOrig =
        'export const b = cva("px-2", { compoundVariants: [{ mode: "outline-none", size: "w-[100vw]", motion: "transition-all", class: "px-2" }] });\n';
      writeFileSync(r63CvaOk, r63CvaOrig);
      const r63CvaRes = applyFloorFixes(r63CvaOk, { dryRun: false });
      assert.equal(r63CvaRes.beforeFloor, 0, "R63 #1: cva compoundVariants discriminators must not trigger Floor or edits");
      assert.equal(r63CvaRes.patchesApplied, 0);
      assert.equal(readFileSync(r63CvaOk, "utf8"), r63CvaOrig);

      const r63GenFile = join(r63Dir, "gen-helpers.tsx");
      writeFileSync(
        r63GenFile,
        'export const a = cva<Props>("outline-none transition-all w-[100vw]");\nexport const b = cn<string>("outline-none");\n'
      );
      const r63GenRes = applyFloorFixes(r63GenFile, { dryRun: false });
      assert.equal(r63GenRes.beforeFloor, 4, "R63 #2: cva<Props> and cn<string> must detect 4 Floor issues");
      assert.equal(r63GenRes.afterFloor, 0, "R63 #2: generic TW helpers must be cleanly remediated");

      const r63HtmlFile = join(r63Dir, "upper.html");
      writeFileSync(r63HtmlFile, '<button CLASS="outline-none transition-all w-[100vw]">Go</button>\n');
      const r63HtmlRes = applyFloorFixes(r63HtmlFile, { dryRun: false });
      assert.equal(r63HtmlRes.beforeFloor, 3, "R63 #4: uppercase HTML CLASS= must detect 3 Floor issues");
      assert.equal(r63HtmlRes.afterFloor, 0, "R63 #4: uppercase HTML CLASS= must be cleanly remediated");

      // R65 #8: resolved rules must not emit stale manualSkipped entries when afterFloor === 0
      const r65ImpDup = join(r63Dir, "apply-imp-dup.css");
      writeFileSync(r65ImpDup, ".btn { @apply outline-none !outline-none; box-shadow: none !important; }\n");
      const r65ImpDupRes = applyFloorFixes(r65ImpDup, { dryRun: false });
      assert.equal(r65ImpDupRes.afterFloor, 0, "R65 #8: !outline-none remediation must leave afterFloor=0");
      assert.equal(r65ImpDupRes.patchesApplied, 1);
      assert.deepEqual(r65ImpDupRes.manualSkipped, [], "R65 #8: resolved rule must not report stale manualSkipped");

      const r65ImpReset = join(r63Dir, "apply-imp-reset.css");
      writeFileSync(
        r65ImpReset,
        ".btn {\n  @apply focus:outline-none focus-visible:outline-none;\n  outline-color: transparent !important;\n}\n"
      );
      const r65ImpResetRes = applyFloorFixes(r65ImpReset, { dryRun: false });
      assert.equal(r65ImpResetRes.afterFloor, 0, "R65 #8: focus-visible:ring-2 remediation must leave afterFloor=0");
      assert.equal(r65ImpResetRes.patchesApplied, 1);
      assert.deepEqual(r65ImpResetRes.manualSkipped, [], "R65 #8: resolved focus-ring rule must not report stale !important manualSkipped");

      // Round 66 (#1 unquoted url() Floor mask, #7 exact shifted manualSkipped line, #9 Less @width/@transition safety)
      const r66UrlSafe = join(r63Dir, "url-safe.css");
      writeFileSync(
        r66UrlSafe,
        ".a { background: url(/img?transition:all); }\n.b { background: url(/img?width:100vw); }\n.c { background: url(/img?outline:none); }\n"
      );
      const r66UrlRes = applyFloorFixes(r66UrlSafe, { dryRun: false });
      assert.equal(r66UrlRes.beforeFloor, 0, "R66 #1: unquoted url() containing CSS tokens must report beforeFloor=0");
      assert.equal(r66UrlRes.patchesApplied, 0, "R66 #1: unquoted url() must never be mutated by fix-floor");

      const r66SkipShift = join(r63Dir, "skip-shift.css");
      writeFileSync(
        r66SkipShift,
        [
          ".btn { @apply focus:outline-none focus:ring-0; }",
          ".btn:focus { outline: none; }",
          ".other:is(a, b):focus { outline: none; }",
        ].join("\n") + "\n"
      );
      const r66SkipRes = applyFloorFixes(r66SkipShift, { dryRun: false });
      assert.equal(r66SkipRes.afterFloor, 1, "R66 #7: complex selector must remain unpatched");
      assert.equal(r66SkipRes.manualSkipped.length, 1, "R66 #7: remediated line-1 skip must be pruned");
      assert.equal(r66SkipRes.manualSkipped[0].line, 4, "R66 #7: remaining skip must report post-patch line 4");

      const r66LessVars = join(r63Dir, "less-vars.css");
      writeFileSync(r66LessVars, ".box { @width: 100vw; width: 100vw; @transition: all 0.2s; transition: all 0.2s; }\n");
      const r66LessRes = applyFloorFixes(r66LessVars, { dryRun: false });
      assert.equal(r66LessRes.patchesApplied, 2, "R66 #9: Less @width/@transition variables must not be counted or rewritten");
      const r66LessContent = readFileSync(r66LessVars, "utf8");
      assert.match(r66LessContent, /@width:\s*100vw;/, "R66 #9: Less @width must remain untouched");
      assert.match(r66LessContent, /@transition:\s*all 0\.2s;/, "R66 #9: Less @transition must remain untouched");

      // Round 67 (#1 escaped quotes in content-[...], #2 url(}/url({)/@{}, #4 Vue comments, #5 non-Svelte { in class)
      const r67Dir = join(scratch, "r67-fix");
      mkdirSync(r67Dir, { recursive: true });
      const r67EscClean = join(r67Dir, "esc-clean.tsx");
      const escCleanSrc = [
        'export const A = () => <div className={"before:content-[\\"a transition-all w-screen outline-none bg-[#ff00aa] b\\"]"} />;',
        'export const B = () => <div className={"before:content-[\\"[1] transition-all bg-[#ff00aa]\\"]"} />;',
      ].join("\n") + "\n";
      writeFileSync(r67EscClean, escCleanSrc);
      const r67EscCleanRes = applyFloorFixes(r67EscClean, { dryRun: false });
      assert.equal(r67EscCleanRes.beforeFloor, 0, "R67 #1: escaped content-[...] inside JS strings must produce 0 Floor findings");
      assert.equal(r67EscCleanRes.patchesApplied, 0, "R67 #1: fix-floor must not corrupt escaped content-[...] strings");
      assert.equal(readFileSync(r67EscClean, "utf8"), escCleanSrc);

      const r67EscReal = join(r67Dir, "esc-real.tsx");
      writeFileSync(r67EscReal, 'export const C = () => <div className={"before:content-[\\"[1] transition-all\\"] transition-all"} />;\n');
      const r67EscRealRes = applyFloorFixes(r67EscReal, { dryRun: false });
      assert.equal(r67EscRealRes.beforeFloor, 1, "R67 #1: real transition-all after escaped content-[...] must be caught");
      assert.equal(r67EscRealRes.afterFloor, 0, "R67 #1: real transition-all after escaped content-[...] must be remediated");
      assert.equal(
        readFileSync(r67EscReal, "utf8"),
        'export const C = () => <div className={"before:content-[\\"[1] transition-all\\"] transition-colors"} />;\n',
        "R67 #1: patch must rewrite only real utility without touching escaped content-[...] payload"
      );

      const r67UrlBraceCss = join(r67Dir, "url-brace.css");
      writeFileSync(r67UrlBraceCss, ".a { background: url(/api?x=}); transition: all 0.2s; width: 100vw; outline: none; }\n");
      const r67UrlRes = applyFloorFixes(r67UrlBraceCss, { dryRun: false });
      assert.equal(r67UrlRes.beforeFloor, 3, "R67 #2: } inside unquoted url() must not truncate CSS rule before Floor decls");
      assert.equal(r67UrlRes.afterFloor, 0, "R67 #2: all 3 Floor decls after url(/api?x=}) must be remediated");

      const r67VueCmt = join(r67Dir, "vue-comments.vue");
      writeFileSync(
        r67VueCmt,
        '<template><div :class="{\n  /* TODO: fix */\n  \'outline-none\': true\n}" /></template>\n'
      );
      const r67VueRes = applyFloorFixes(r67VueCmt, { dryRun: false });
      assert.equal(r67VueRes.beforeFloor, 1, "R67 #4: Vue :class entry after comment with colon must still be detected");
      assert.equal(r67VueRes.afterFloor, 0, "R67 #4: Vue :class entry after comment must be remediated");

      const r67NonSvelte = join(r67Dir, "brace-class.html");
      writeFileSync(r67NonSvelte, '<div class="btn { transition-all }">x</div>\n');
      const r67NsRes = applyFloorFixes(r67NonSvelte, { dryRun: false });
      assert.equal(r67NsRes.beforeFloor, 1, "R67 #5: non-Svelte quoted class containing { must not drop utilities");
      assert.equal(r67NsRes.afterFloor, 0);

      // Round 68 (#3 internal directory symlinks into SKIP_DIRS or ancestor symlink directories must never mutate targets)
      const r68VendorSymDir = join(r67Dir, "vendor-sym");
      mkdirSync(join(r68VendorSymDir, "node_modules/pkg"), { recursive: true });
      mkdirSync(join(r68VendorSymDir, "src"), { recursive: true });
      const vendorUiCss = join(r68VendorSymDir, "node_modules/pkg/ui.css");
      const srcOkCss = join(r68VendorSymDir, "src/ok.css");
      writeFileSync(vendorUiCss, ".a { transition: all 0.2s; }\n");
      writeFileSync(srcOkCss, ".b { transition: all 0.2s; }\n");
      symlinkSync(join(r68VendorSymDir, "node_modules/pkg"), join(r68VendorSymDir, "src/vendor-link"));
      const r68VendorRes = applyFloorFixes(r68VendorSymDir, { dryRun: false });
      assert.equal(r68VendorRes.filesModified, 1, "R68 #3: applyFloorFixes must patch only src/ok.css and skip symlinked node_modules");
      assert.equal(readFileSync(vendorUiCss, "utf8"), ".a { transition: all 0.2s; }\n", "R68 #3: node_modules target must stay untouched");

      const r68AliasDir = join(r67Dir, "alias-sym");
      mkdirSync(join(r68AliasDir, "src/real"), { recursive: true });
      const aliasTargetCss = join(r68AliasDir, "src/real/sub.css");
      writeFileSync(aliasTargetCss, ".r { transition: all 0.2s; }\n");
      symlinkSync(join(r68AliasDir, "src/real"), join(r68AliasDir, "src/a-alias"));
      const r68AliasRes = applyFloorFixes(r68AliasDir, { dryRun: false });
      assert.equal(r68AliasRes.filesModified, 0, "R68 #3: ancestor symlink traversal inside target root must be refused");
      assert.equal(r68AliasRes.protectedSkipped.length, 1);
      assert.match(r68AliasRes.protectedSkipped[0].reason, /symlink/i);
      assert.equal(readFileSync(aliasTargetCss, "utf8"), ".r { transition: all 0.2s; }\n", "R68 #3: symlink target must remain unmodified");

      // Round 69 (#2 @apply !outline-none / outline-none! / outline-none !important cascade awareness)
      const r69Dir = join(scratch, "r69-tests");
      mkdirSync(r69Dir, { recursive: true });
      const r69SingleFile = join(r69Dir, "single.css");
      const r69SingleOrig = ".card { @apply !outline-none !ring-0; }\n.card:focus { color: red; outline: none; }\n";
      writeFileSync(r69SingleFile, r69SingleOrig);
      const r69SingleRes = applyFloorFixes(r69SingleFile, { dryRun: false });
      assert.equal(r69SingleRes.beforeFloor, 2);
      assert.equal(r69SingleRes.afterFloor, 2);
      assert.equal(r69SingleRes.patchesApplied, 0, "R69 #2: unfixable @apply !outline-none !ring-0 must block non-!important :focus-visible insertion");
      assert.equal(r69SingleRes.manualSkipped.length, 2);
      assert.equal(readFileSync(r69SingleFile, "utf8"), r69SingleOrig);

      const r69ExtDir = join(r69Dir, "ext");
      mkdirSync(join(r69ExtDir, "src"), { recursive: true });
      const r69DsCss = join(r69ExtDir, "ds.css");
      const r69AppCss = join(r69ExtDir, "src/app.css");
      writeFileSync(r69DsCss, ".card { @apply !outline-none; }\n.btn { @apply outline-none !important; }\n");
      writeFileSync(r69AppCss, ".card:focus-visible { outline: none; }\n.btn:focus { color: red; outline: none; }\n");
      const r69ExtRes = applyFloorFixes(r69AppCss, { dryRun: false, dsCss: [r69DsCss] });
      assert.equal(r69ExtRes.beforeFloor, 2);
      assert.equal(r69ExtRes.patchesApplied, 1, "R69 #2: direct :focus-visible patch must apply while unfixable .btn:focus is skipped");
      assert.equal(r69ExtRes.afterFloor, 1);
      assert.equal(r69ExtRes.manualSkipped.length, 1);
      const r69ExtAfter = readFileSync(r69AppCss, "utf8");
      assert.match(r69ExtAfter, /\.card:focus-visible\s*\{[^}]*outline:[^;]*!important/, "R69 #2: must emit !important against external @apply !outline-none");
      assert.doesNotMatch(r69ExtAfter, /\.btn:focus-visible/, "R69 #2: must not emit broken non-!important .btn:focus-visible against external @apply outline-none !important");

      const r69ChipDir = join(r69Dir, "chip");
      mkdirSync(join(r69ChipDir, "src"), { recursive: true });
      const r69ChipDs = join(r69ChipDir, "ds.css");
      const r69ChipCss = join(r69ChipDir, "src/chip.css");
      writeFileSync(r69ChipDs, ".chip { @apply outline-0!; }\n");
      writeFileSync(r69ChipCss, ".chip:focus { outline: none; }\n");
      const r69ChipRes = applyFloorFixes(r69ChipCss, { dryRun: false, dsCss: [r69ChipDs] });
      assert.equal(r69ChipRes.beforeFloor, 1);
      assert.equal(r69ChipRes.afterFloor, 0);
      assert.equal(r69ChipRes.patchesApplied, 1);
      assert.equal(readFileSync(r69ChipCss, "utf8"), ".chip:focus:not(:focus-visible) { outline: none; }\n");

      // Round 71 (#1 single-line JS string newline safety across conditional/logical/parenthesized/template/dangerouslySetInnerHTML <style>):
      const r71Dir = join(scratch, "r71-js-string-fv");
      mkdirSync(r71Dir, { recursive: true });
      const r71Cases = [
        ["conditional <style jsx>", '<style jsx>{a ? ".btn:focus { outline: none; }" : ""}</style>\n', /^<style\b[^>]*>\{([\s\S]*)\}<\/style>$/],
        ["logical <style jsx global>", "<style jsx global>{a && '.btn:focus { outline: none; }'}</style>\n", /^<style\b[^>]*>\{([\s\S]*)\}<\/style>$/],
        ["parenthesized <style>", '<style>{(".btn:focus { outline: none; }")}</style>\n', /^<style\b[^>]*>\{([\s\S]*)\}<\/style>$/],
        [
          "template interpolation single-line JS string",
          '<style jsx>{`.other { color: var(--ink); }\n  ${a ? ".btn:focus { outline: none; }" : ""}`}</style>\n',
          /^<style\b[^>]*>\{([\s\S]*)\}<\/style>$/,
        ],
        [
          "<style dangerouslySetInnerHTML>",
          '<style dangerouslySetInnerHTML={{ __html: a ? ".btn:focus { outline: none; }" : ".x { width: 100vw; }" }} />\n',
          /^<style dangerouslySetInnerHTML=\{([\s\S]*)\} \/>$/,
        ],
      ];
      for (let idx = 0; idx < r71Cases.length; idx++) {
        const [label, src, wrapRe] = r71Cases[idx];
        const fPath = join(r71Dir, `case-${idx}.tsx`);
        writeFileSync(fPath, src);
        const res = applyFloorFixes(fPath, { dryRun: false });
        assert.ok(res.beforeFloor >= 1, `R71 #1 (${label}): must detect Floor issue before fix`);
        assert.equal(res.afterFloor, 0, `R71 #1 (${label}): must leave afterFloor=0`);
        const afterTxt = readFileSync(fPath, "utf8").trim();
        const exprM = wrapRe.exec(afterTxt);
        assert.ok(exprM, `R71 #1 (${label}): expected wrapped <style> expression`);
        assert.doesNotThrow(
          () => new Function("a", `return (${exprM[1]});`),
          `R71 #1 (${label}): patched JSX style expression must remain syntactically valid JS without raw string newlines: ${afterTxt}`
        );
      }

      // Round 72 (#1 @apply with [&_svg{stroke:red}] / url(data:...;...), #2 3-level Tailwind v4 variants):
      const r72Dir = join(scratch, "r72-apply-tw");
      mkdirSync(r72Dir, { recursive: true });
      const r72BraceCss = join(r72Dir, "brace-apply.css");
      writeFileSync(r72BraceCss, ".btn { @apply [&_svg{stroke:red}]:text-sm transition-all w-[100vw] outline-none; }\n");
      const r72BraceRes = applyFloorFixes(r72BraceCss, { dryRun: false });
      assert.equal(r72BraceRes.beforeFloor, 3, "R72 #1: @apply [&_svg{stroke:red}] must not swallow following utilities");
      assert.equal(r72BraceRes.afterFloor, 0);

      const r72DataUrlCss = join(r72Dir, "dataurl-apply.css");
      writeFileSync(r72DataUrlCss, ".btn { @apply bg-[url(data:image/svg+xml;utf8,<svg/>)] transition-all w-[100vw] outline-none; }\n");
      const r72DataUrlRes = applyFloorFixes(r72DataUrlCss, { dryRun: false });
      assert.equal(r72DataUrlRes.beforeFloor, 3, "R72 #1: @apply url(data:...;...) must not truncate at semicolon");
      assert.equal(r72DataUrlRes.afterFloor, 0);

      const r72FocusSafeCss = join(r72Dir, "focus-safe.css");
      writeFileSync(r72FocusSafeCss, ".btn { @apply focus-visible:ring-2 [&_svg{stroke:red}]:text-sm; outline: none; }\n");
      const r72FocusSafeRes = applyFloorFixes(r72FocusSafeCss, { dryRun: false });
      assert.equal(r72FocusSafeRes.beforeFloor, 0, "R72 #1: focus-visible:ring-2 before [&_svg{stroke:red}] must keep rule safe");
      assert.equal(r72FocusSafeRes.patchesApplied, 0);

      const r72DeepVarTsx = join(r72Dir, "deep-variant.tsx");
      writeFileSync(
        r72DeepVarTsx,
        '<div className="supports-(selector(:has(*))):transition-all supports-(selector(:has(*))):w-[100vw] [a[b[c]]]:transition-all" />\n'
      );
      const r72DeepRes = applyFloorFixes(r72DeepVarTsx, { dryRun: false });
      assert.equal(r72DeepRes.beforeFloor, 3, "R72 #2: 3-level Tailwind v4 variants must all be detected");
      assert.equal(r72DeepRes.afterFloor, 0);
      assert.equal(
        readFileSync(r72DeepVarTsx, "utf8"),
        '<div className="supports-(selector(:has(*))):transition-colors supports-(selector(:has(*))):w-full [a[b[c]]]:transition-colors" />\n'
      );

      const r72DeepFocusSafeTsx = join(r72Dir, "deep-focus-safe.tsx");
      writeFileSync(
        r72DeepFocusSafeTsx,
        '<button className="supports-(selector(:has(*))):outline-none supports-(selector(:has(*))):focus-visible:ring-2">Go</button>\n'
      );
      const r72DeepFocusSafeRes = applyFloorFixes(r72DeepFocusSafeTsx, { dryRun: false });
      assert.equal(
        r72DeepFocusSafeRes.beforeFloor,
        0,
        "R72 #2: 3-level supports-(selector(:has(*))):focus-visible:ring-2 must cover supports-(selector(:has(*))):outline-none"
      );
      assert.equal(r72DeepFocusSafeRes.patchesApplied, 0);

      const r72DeepFocusNakedTsx = join(r72Dir, "deep-focus-naked.tsx");
      writeFileSync(r72DeepFocusNakedTsx, '<button className="supports-(selector(:has(*))):outline-none">Go</button>\n');
      const r72DeepFocusNakedRes = applyFloorFixes(r72DeepFocusNakedTsx, { dryRun: false });
      assert.equal(r72DeepFocusNakedRes.beforeFloor, 1, "R72 #2: 3-level naked supports-(selector(:has(*))):outline-none must fail");
      assert.equal(r72DeepFocusNakedRes.afterFloor, 0);

      const r72DeepBracketNakedTsx = join(r72Dir, "deep-bracket-naked.tsx");
      writeFileSync(r72DeepBracketNakedTsx, '<button className="[a[b[c]]]:outline-none">Go</button>\n');
      const r72DeepBracketNakedRes = applyFloorFixes(r72DeepBracketNakedTsx, { dryRun: false });
      assert.equal(r72DeepBracketNakedRes.beforeFloor, 1, "R72 #2: 3-level naked [a[b[c]]]:outline-none must fail");
      assert.equal(r72DeepBracketNakedRes.afterFloor, 0);

      // Round 73 (#1 JS whitespace escapes in single-line JS CSS strings, #2 Tailwind apostrophe scoping):
      const r73JsEscDirty = join(r72Dir, "r73-js-esc-dirty.tsx");
      writeFileSync(
        r73JsEscDirty,
        'export const D = () => <style>{".b {\\ntransition: all 200ms;\\nwidth: 100vw;\\n}\\n.c:focus {\\noutline: none;\\n}"}</style>;\n'
      );
      const r73JsEscDirtyRes = applyFloorFixes(r73JsEscDirty, { dryRun: false });
      assert.equal(r73JsEscDirtyRes.beforeFloor, 3, "R73 #1: JS \\n escapes inside single-line <style>{...} must detect all 3 Floor violations");
      assert.equal(r73JsEscDirtyRes.afterFloor, 0);
      const r73JsEscAfter = readFileSync(r73JsEscDirty, "utf8").trim();
      const r73JsEscExprM = /<style>\{([\s\S]*)\}<\/style>;?$/.exec(r73JsEscAfter);
      assert.ok(r73JsEscExprM, `R73 #1: expected <style>{expr}</style> wrapper in ${r73JsEscAfter}`);
      assert.doesNotThrow(
        () => new Function(`return (${r73JsEscExprM[1]});`),
        `R73 #1: fixed single-line <style> TSX expression must stay valid JS without raw string newlines: ${r73JsEscAfter}`
      );

      const r73JsEscSafe = join(r72Dir, "r73-js-esc-safe.tsx");
      const r73JsEscSafeSrc =
        'export const F = () => <style>{".btn:focus { outline: none; }\\n.btn:focus-visible { outline: 2px solid currentColor; }"}</style>;\n';
      writeFileSync(r73JsEscSafe, r73JsEscSafeSrc);
      const r73JsEscSafeRes = applyFloorFixes(r73JsEscSafe, { dryRun: false });
      assert.equal(r73JsEscSafeRes.beforeFloor, 0, "R73 #1: valid .btn:focus + \\n.btn:focus-visible must remain safe");
      assert.equal(r73JsEscSafeRes.patchesApplied, 0);
      assert.equal(readFileSync(r73JsEscSafe, "utf8"), r73JsEscSafeSrc);

      const r73ApostropheTw = join(r72Dir, "r73-apostrophe-tw.tsx");
      writeFileSync(r73ApostropheTw, 'export const A = () => <div className="a\'b transition-all w-screen outline-none" />;\n');
      const r73ApostropheRes = applyFloorFixes(r73ApostropheTw, { dryRun: false });
      assert.equal(r73ApostropheRes.beforeFloor, 3, "R73 #2: apostrophe in Tailwind className must not mask trailing utilities");
      assert.equal(r73ApostropheRes.afterFloor, 0);

      // Round 75 A2 #2: shared cross-slice focus replacement state across multiple <style> blocks
      const r75MultiADirty = join(r72Dir, "multi_a_nonrewritable.html");
      writeFileSync(
        r75MultiADirty,
        [
          "<style>",
          ".btn:focus { color: red; outline: none; }",
          "</style>",
          "<style>",
          ".btn:focus { background: blue; outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75MultiARes = applyFloorFixes(r75MultiADirty, { dryRun: false });
      assert.equal(r75MultiARes.beforeFloor, 2);
      assert.equal(r75MultiARes.afterFloor, 0, "R75 A2 #2 multi_a_nonrewritable: afterFloor must be 0");
      const r75MultiAAfter = readFileSync(r75MultiADirty, "utf8");
      assert.equal(
        (r75MultiAAfter.match(/\.btn:focus-visible\b/g) || []).length,
        1,
        `R75 A2 #2 multi_a_nonrewritable: must emit single .btn:focus-visible rule, got:\n${r75MultiAAfter}`
      );

      const r75MultiARewrite = join(r72Dir, "multi_a_rewritable.html");
      writeFileSync(
        r75MultiARewrite,
        [
          "<style>",
          ".btn:focus { outline: none; }",
          "</style>",
          "<style>",
          ".btn:focus { outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75MultiARewRes = applyFloorFixes(r75MultiARewrite, { dryRun: false });
      assert.equal(r75MultiARewRes.beforeFloor, 2);
      assert.equal(r75MultiARewRes.afterFloor, 0);
      const r75MultiARewAfter = readFileSync(r75MultiARewrite, "utf8");
      assert.equal(
        (r75MultiARewAfter.match(/(?<!:not\()\.btn:focus-visible\b|\.btn:focus-visible\s*\{/g) || []).length,
        1,
        `R75 A2 #2 multi_a_rewritable: must emit single .btn:focus-visible rule, got:\n${r75MultiARewAfter}`
      );

      const r75MultiC = join(r72Dir, "multi_c.html");
      writeFileSync(
        r75MultiC,
        [
          "<style>",
          ".btn:focus-visible { outline: none; }",
          "</style>",
          "<style>",
          ".btn:focus { outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75MultiCRes = applyFloorFixes(r75MultiC, { dryRun: false });
      assert.equal(r75MultiCRes.beforeFloor, 2);
      assert.equal(r75MultiCRes.afterFloor, 0, "R75 A2 #2 multi_c: afterFloor must be 0");
      const r75MultiCAfter = readFileSync(r75MultiC, "utf8");
      assert.equal(
        (r75MultiCAfter.match(/\.btn:focus-visible\s*\{/g) || []).length,
        1,
        `R75 A2 #2 multi_c: must not emit duplicate .btn:focus-visible rule, got:\n${r75MultiCAfter}`
      );

      const r75MultiG = join(r72Dir, "multi_g.html");
      writeFileSync(
        r75MultiG,
        [
          "<style>",
          ".btn:focus { outline: none; }",
          "</style>",
          "<style>",
          ".btn:focus-visible { outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75MultiGRes = applyFloorFixes(r75MultiG, { dryRun: false });
      assert.equal(r75MultiGRes.beforeFloor, 2);
      assert.equal(r75MultiGRes.afterFloor, 0, "R75 A2 #2 multi_g: afterFloor must be 0");
      const r75MultiGAfter = readFileSync(r75MultiG, "utf8");
      assert.equal(
        (r75MultiGAfter.match(/\.btn:focus-visible\s*\{/g) || []).length,
        1,
        `R75 A2 #2 multi_g: pre-scan across slices must prevent duplicate .btn:focus-visible rule, got:\n${r75MultiGAfter}`
      );

      const r75MultiScoped = join(r72Dir, "multi_scoped.vue");
      writeFileSync(
        r75MultiScoped,
        [
          "<template><button class=\"btn\">Go</button></template>",
          "<style>",
          ".btn:focus { color: red; outline: none; }",
          "</style>",
          "<style scoped>",
          ".btn:focus { color: blue; outline: none; }",
          "</style>",
          "",
        ].join("\n")
      );
      const r75ScopedRes = applyFloorFixes(r75MultiScoped, { dryRun: false });
      assert.equal(r75ScopedRes.beforeFloor, 2);
      assert.equal(r75ScopedRes.afterFloor, 0, "R75 A2 #2 scoped: unscoped and scoped slices must both stay clean");
      const r75ScopedAfter = readFileSync(r75MultiScoped, "utf8");
      assert.equal(
        (r75ScopedAfter.match(/\.btn:focus-visible\s*\{/g) || []).length,
        2,
        "R75 A2 #2 scoped: scoped slice must not delete unscoped fallback edit"
      );

      // Round 75 A2 #3 fix parity: single-arg object-config cva({ base, variants, defaultVariants })
      const r75CvaFixTsx = join(r72Dir, "r75-cva-fix.tsx");
      writeFileSync(
        r75CvaFixTsx,
        [
          "export const b = cva({",
          '  base: "transition-all",',
          '  variants: { s: { sm: "w-[100vw]" } },',
          '  defaultVariants: { s: "transition-all" },',
          "});",
          "",
        ].join("\n")
      );
      const r75CvaFixRes = applyFloorFixes(r75CvaFixTsx, { dryRun: false });
      assert.equal(r75CvaFixRes.beforeFloor, 2);
      assert.equal(r75CvaFixRes.afterFloor, 0);
      assert.match(readFileSync(r75CvaFixTsx, "utf8"), /defaultVariants:\s*\{\s*s:\s*"transition-all"\s*\}/);

      // Round 76 #1: Tailwind autofix must slice raw source to preserve ${...} interpolations and JS escapes
      const r76TplTrans = join(r72Dir, "r76-tpl-trans.tsx");
      writeFileSync(r76TplTrans, "export const B = ({id}: any) => <div className={`[&[data-x='${id}']]:transition-all`} />;\n");
      const r76TplTransRes = applyFloorFixes(r76TplTrans, { dryRun: false });
      assert.equal(r76TplTransRes.beforeFloor, 1);
      assert.equal(r76TplTransRes.afterFloor, 0);
      assert.equal(
        readFileSync(r76TplTrans, "utf8"),
        "export const B = ({id}: any) => <div className={`[&[data-x='${id}']]:transition-colors`} />;\n",
        "R76 #1: transition-all fix must preserve ${id} inside template literal"
      );

      const r76TplVw = join(r72Dir, "r76-tpl-vw.tsx");
      writeFileSync(r76TplVw, "export const C = ({id}: any) => <div className={`[&[data-x='${id}']]:w-[100vw]`} />;\n");
      const r76TplVwRes = applyFloorFixes(r76TplVw, { dryRun: false });
      assert.equal(r76TplVwRes.beforeFloor, 1);
      assert.equal(r76TplVwRes.afterFloor, 0);
      assert.equal(
        readFileSync(r76TplVw, "utf8"),
        "export const C = ({id}: any) => <div className={`[&[data-x='${id}']]:w-full`} />;\n",
        "R76 #1: w-[100vw] fix must preserve ${id} inside template literal"
      );

      const r76TplOut = join(r72Dir, "r76-tpl-outline.tsx");
      writeFileSync(r76TplOut, "export const A = ({id}: any) => <button className={`focus:[&[data-x='${id}']]:outline-none`} />;\n");
      const r76TplOutRes = applyFloorFixes(r76TplOut, { dryRun: false });
      assert.equal(r76TplOutRes.beforeFloor, 1);
      assert.equal(r76TplOutRes.afterFloor, 0);
      assert.equal(
        readFileSync(r76TplOut, "utf8"),
        "export const A = ({id}: any) => <button className={`focus:[&[data-x='${id}']]:outline-none [&[data-x='${id}']]:focus-visible:ring-2 [&[data-x='${id}']]:focus-visible:ring-offset-2`} />;\n",
        "R76 #1: outline-none fix must preserve ${id} in existing variant prefix and generated ring pair"
      );

      const r76EscTrans = join(r72Dir, "r76-esc-trans.tsx");
      writeFileSync(r76EscTrans, 'export const E = () => <div className={"[&[data-x=\'a\\\\tb\']]:transition-all"} />;\n');
      const r76EscTransRes = applyFloorFixes(r76EscTrans, { dryRun: false });
      assert.equal(r76EscTransRes.beforeFloor, 1);
      assert.equal(r76EscTransRes.afterFloor, 0);
      assert.equal(
        readFileSync(r76EscTrans, "utf8"),
        'export const E = () => <div className={"[&[data-x=\'a\\\\tb\']]:transition-colors"} />;\n',
        "R76 #1: transition-all fix must preserve JS \\t escape inside string literal"
      );

      // Round 78 #1: @apply autofixes in <style jsx> / <style dangerouslySetInnerHTML> must preserve JS quote escapes and ${...} interpolations
      const r78QuoteEscape = join(r72Dir, "r78-quote-escape.tsx");
      writeFileSync(r78QuoteEscape, 'export const X = () => <style jsx>{\'.btn { @apply data-[x="a\\\'b"]:transition-all; }\'}</style>;\n');
      const r78QeRes = applyFloorFixes(r78QuoteEscape, { dryRun: false });
      assert.equal(r78QeRes.beforeFloor, 1);
      assert.equal(r78QeRes.afterFloor, 0);
      assert.equal(
        readFileSync(r78QuoteEscape, "utf8"),
        'export const X = () => <style jsx>{\'.btn { @apply data-[x="a\\\'b"]:transition-colors; }\'}</style>;\n',
        "R78 #1: @apply fix in single-quoted <style jsx> must preserve \\' escape"
      );

      const r78Interp = join(r72Dir, "r78-interp.tsx");
      writeFileSync(
        r78Interp,
        "export const X = ({id}: any) => <style jsx>{`.btn { @apply [data-x='${id}']:transition-all data-[y='${id}']:w-[100vw] data-[z='${id}']:outline-none; }`}</style>;\n"
      );
      const r78InterpRes = applyFloorFixes(r78Interp, { dryRun: false });
      assert.equal(r78InterpRes.beforeFloor, 3);
      assert.equal(r78InterpRes.afterFloor, 0);
      assert.equal(
        readFileSync(r78Interp, "utf8"),
        "export const X = ({id}: any) => <style jsx>{`.btn { @apply [data-x='${id}']:transition-colors data-[y='${id}']:w-full data-[z='${id}']:outline-none data-[z='${id}']:focus-visible:ring-2 data-[z='${id}']:focus-visible:ring-offset-2; }`}</style>;\n",
        "R78 #1: @apply fix in <style jsx> template must preserve ${id} interpolations"
      );

      const r78Danger = join(r72Dir, "r78-danger.tsx");
      writeFileSync(
        r78Danger,
        "export const D = ({id}: any) => <style dangerouslySetInnerHTML={{ __html: `.btn { @apply [data-x='${id}']:transition-all data-[z='${id}']:outline-none; }` }} />;\n"
      );
      const r78DangerRes = applyFloorFixes(r78Danger, { dryRun: false });
      assert.equal(r78DangerRes.beforeFloor, 2);
      assert.equal(r78DangerRes.afterFloor, 0);
      assert.equal(
        readFileSync(r78Danger, "utf8"),
        "export const D = ({id}: any) => <style dangerouslySetInnerHTML={{ __html: `.btn { @apply [data-x='${id}']:transition-colors data-[z='${id}']:outline-none data-[z='${id}']:focus-visible:ring-2 data-[z='${id}']:focus-visible:ring-offset-2; }` }} />;\n",
        "R78 #1: @apply fix in <style dangerouslySetInnerHTML> must preserve ${id}"
      );

      // Round 78 #2: CSS selector with ${...} template interpolation must be skipped cleanly rather than stripped
      for (const [fn, selCode] of [
        ["r78-sel-focus.tsx", "export const X = ({id}: any) => <style jsx>{`.btn-${id}:focus { outline: none; }`}</style>;\n"],
        ["r78-sel-base.tsx", "export const Y = ({id}: any) => <style jsx>{`.btn-${id} { outline: none; }`}</style>;\n"],
        ["r78-sel-lead.tsx", "export const Z = ({p}: any) => <style jsx>{`${p}.btn { outline: none; }`}</style>;\n"],
        ["r78-sel-danger.tsx", "export const W = ({id}: any) => <style dangerouslySetInnerHTML={{ __html: `.btn-${id} { outline: none; }` }} />;\n"],
      ]) {
        const fp = join(r72Dir, fn);
        writeFileSync(fp, selCode);
        const plan = planFloorFixes(fp);
        assert.equal(plan.filesPlanned, 0, `R78 #2 (${fn}): ${selCode.trim()} must not auto-patch dynamic selector`);
        assert.ok(plan.manualSkipped.some((s) => /dynamic template interpolation in selector/.test(s.reason)));
        applyFloorFixes(fp, { dryRun: false });
        assert.equal(readFileSync(fp, "utf8"), selCode);
      }
      const r78SelCmt = join(r72Dir, "r78-sel-cmt.tsx");
      writeFileSync(r78SelCmt, "export const C = () => <style jsx>{`.a { color: red; }\n/* ${x} */\n.btn { outline: none; }`}</style>;\n");
      const r78SelCmtRes = applyFloorFixes(r78SelCmt, { dryRun: false });
      assert.equal(r78SelCmtRes.beforeFloor, 1, "R78 #2: ${x} inside leading CSS comment must not suppress floor detection");
      assert.equal(r78SelCmtRes.afterFloor, 0, "R78 #2: ${x} inside leading CSS comment must still allow auto-fix");
      assert.match(readFileSync(r78SelCmt, "utf8"), /\.btn:focus-visible/);
      const r78SelStrCmt = join(r72Dir, "r78-sel-str-cmt.tsx");
      writeFileSync(r78SelStrCmt, 'export const S = () => <style jsx>{"/* ${x} */ .btn { outline: none; }"}</style>;\n');
      const r78SelStrCmtRes = applyFloorFixes(r78SelStrCmt, { dryRun: false });
      assert.equal(r78SelStrCmtRes.beforeFloor, 1, "R78 #2: literal ${x} inside JS string CSS comment must not suppress detection");
      assert.equal(r78SelStrCmtRes.afterFloor, 0, "R78 #2: literal ${x} inside JS string CSS comment must still allow auto-fix");
      assert.match(readFileSync(r78SelStrCmt, "utf8"), /\.btn:focus-visible/);

      // Round 78 #4: @starting-style :focus-visible must NOT suppress fixing unconditional .btn { outline: none; }
      const r78StartStyle = join(r72Dir, "r78-starting-style.css");
      writeFileSync(r78StartStyle, ".btn { outline: none; }\n@starting-style {\n  .btn:focus-visible { outline: 2px solid blue; }\n}\n");
      const r78SsRes = applyFloorFixes(r78StartStyle, { dryRun: false });
      assert.equal(r78SsRes.beforeFloor, 1, "R78 #4: unconditional .btn outline:none with @starting-style must report 1 floor error");
      assert.equal(r78SsRes.afterFloor, 0, "R78 #4: steady-state :focus-visible fix must resolve floor error");
      assert.match(readFileSync(r78StartStyle, "utf8"), /^\.btn:focus-visible \{ outline: 2px solid/m);

      // Round 81 #1: template literal ${...} inside Tailwind [...] / (...) must preserve Floor scanning & fix-floor accuracy
      const r81TwTrans = join(r72Dir, "r81-tw-trans.tsx");
      writeFileSync(r81TwTrans, "export const A = ({ bp }: any) => <div className={`min-[${bp}]:transition-all`} />;\n");
      const r81TwTransRes = applyFloorFixes(r81TwTrans, { dryRun: false });
      assert.equal(r81TwTransRes.beforeFloor, 1, "R81 #1: min-[${bp}]:transition-all must trigger dsaf/no-transition-all");
      assert.equal(r81TwTransRes.afterFloor, 0);
      assert.equal(
        readFileSync(r81TwTrans, "utf8"),
        "export const A = ({ bp }: any) => <div className={`min-[${bp}]:transition-colors`} />;\n"
      );

      const r81TwFvOk = join(r72Dir, "r81-tw-fv-ok.tsx");
      writeFileSync(r81TwFvOk, "export const B = ({ c }: any) => <button className={`outline-none focus-visible:outline-[2px_solid_${c}]`} />;\n");
      const r81TwFvPlan = planFloorFixes(r81TwFvOk);
      assert.equal(r81TwFvPlan.beforeFloor, 0, "R81 #1: focus-visible:outline-[2px_solid_${c}] must satisfy outline-none");
      assert.equal(r81TwFvPlan.filesPlanned, 0, "R81 #1: must not emit spurious focus-visible ring edit");

      // Round 84 #7: isDirectFocusVisible must skip & report dynamic ${...} template outline declarations inside <style jsx>
      for (const dynDecl of [
        '<style jsx>{`.btn:focus-visible { outline: ${ok ? "none" : "2px solid red"}; }`}</style>\n',
        '<style jsx>{`.btn:focus-visible { outline: ${customWidth} solid transparent; }`}</style>\n',
        '<style jsx>{`.btn:focus-visible { outline: 0 ${extra}; }`}</style>\n',
      ]) {
        const dynFile = join(r72Dir, "r84-dyn-fv.tsx");
        writeFileSync(dynFile, `export const C = ({ ok, customWidth, extra }: any) => (${dynDecl});\n`);
        const dynPlan = applyFloorFixes(dynFile, { dryRun: true });
        assert.equal(dynPlan.patchesPlanned, 0, `R84 #7: must not overwrite dynamic ${dynDecl.trim()}`);
        assert.equal(dynPlan.files.length, 0);
        assert.equal(dynPlan.manualSkipped.length, 1);
        assert.match(dynPlan.manualSkipped[0].reason, /dynamic template interpolation/i);
      }

      const r84ComboFile = join(r72Dir, "r84-dyn-combo.tsx");
      writeFileSync(
        r84ComboFile,
        'export const D = ({ ok }: any) => (<style jsx>{`.btn:focus { outline: none; }\n.btn:focus-visible { outline: ${ok ? "none" : "2px solid red"}; }`}</style>);\n'
      );
      const r84ComboRes = applyFloorFixes(r84ComboFile, { dryRun: true });
      assert.ok(r84ComboRes.manualSkipped.some((s) => /dynamic template interpolation/i.test(s.reason)));
      assert.ok(
        r84ComboRes.files.length === 1 &&
          r84ComboRes.files[0].newContent.includes('.btn:focus-visible { outline: ${ok ? "none" : "2px solid red"}; }')
      );

      // Round 87 A3 MEDIUM-1: CSS custom property names containing 100vw must not trigger dsaf/no-100vw
      const r87VarFile = join(r72Dir, "r87-var-100vw.tsx");
      writeFileSync(r87VarFile, 'export const Ok = () => <div className="w-[var(--100vw)] [width:var(--my_100vw)] w-[var(--100vw-2)]" />;\n');
      const r87VarPlan = planFloorFixes(r87VarFile);
      assert.equal(r87VarPlan.beforeFloor, 0, `R87 A3-M1: custom property names with 100vw must not trigger no-100vw: ${JSON.stringify(r87VarPlan)}`);
      assert.equal(r87VarPlan.filesPlanned, 0);
      assert.equal(r87VarPlan.manualSkipped.length, 0);

      const r87RealVwFile = join(r72Dir, "r87-real-100vw.tsx");
      writeFileSync(r87RealVwFile, 'export const Bad = () => <div className="w-[var(--x,100vw)]" />;\n');
      const r87RealVwPlan = planFloorFixes(r87RealVwFile);
      assert.equal(r87RealVwPlan.beforeFloor, 1);
      assert.equal(r87RealVwPlan.manualSkipped.length, 1);

      // Round 90 A3-H1: <style jsx> dynamic ${...} interpolation at start of transition value must be skipped (never corrupt JSX)
      const r90DynTransFile = join(r72Dir, "r90-dyn-trans.tsx");
      const r90DynTransSrc =
        'export const T = ({ cond, anim }: any) => (\n  <style jsx>{`\n    .t2 { transition: ${cond && "all"}; }\n    .t1 { transition: ${anim ? "all" : "opacity"} 200ms; }\n  `}</style>\n);\n';
      writeFileSync(r90DynTransFile, r90DynTransSrc);
      const r90DynRes = applyFloorFixes(r90DynTransFile, { dryRun: false });
      assert.equal(r90DynRes.patchesApplied, 0, "R90 A3-H1: dynamic transition interpolations must not be auto-edited");
      assert.equal(r90DynRes.manualSkipped.length, 2, `R90 A3-H1: expected 2 manual skips, got ${JSON.stringify(r90DynRes.manualSkipped)}`);
      assert.ok(r90DynRes.manualSkipped.every((s) => /dynamic template interpolation/i.test(s.reason)));
      assert.equal(readFileSync(r90DynTransFile, "utf8"), r90DynTransSrc);

      const r90StaticTransFile = join(r72Dir, "r90-static-trans.tsx");
      writeFileSync(r90StaticTransFile, 'export const S = () => (<style jsx>{`.t3 { transition: all 200ms; }`}</style>);\n');
      const r90StaticRes = applyFloorFixes(r90StaticTransFile, { dryRun: false });
      assert.equal(r90StaticRes.patchesApplied, 1);
      assert.equal(r90StaticRes.afterFloor, 0);

      // Round 91 A3-M1 & A3-M2: negated focus selectors/variants & Headless UI data-[focus-visible] auto-fix accuracy
      const r91NoopNegTw = join(r72Dir, "r91-noop-neg.tsx");
      writeFileSync(r91NoopNegTw, 'export const N = () => <button className="not-focus:outline-none not-[:focus]:outline-none [&:not(:focus)]:outline-none" />;\n');
      const r91NoopNegTwPlan = planFloorFixes(r91NoopNegTw);
      assert.equal(r91NoopNegTwPlan.beforeFloor, 0);
      assert.equal(r91NoopNegTwPlan.filesPlanned, 0);

      const r91NoopNegCss = join(r72Dir, "r91-noop-neg.css");
      writeFileSync(r91NoopNegCss, ".btn:not(:focus) { outline: none; }\n.btn:not(:focus-within) { outline: none; }\n");
      const r91NoopNegCssPlan = planFloorFixes(r91NoopNegCss);
      assert.equal(r91NoopNegCssPlan.beforeFloor, 0);
      assert.equal(r91NoopNegCssPlan.filesPlanned, 0);

      const r91MultiNotCss = join(r72Dir, "r91-multi-not.css");
      writeFileSync(r91MultiNotCss, ".btn:not(:focus), .btn:focus { outline: none; }\n");
      const r91MultiNotRes = applyFloorFixes(r91MultiNotCss, { dryRun: false });
      assert.equal(r91MultiNotRes.beforeFloor, 1);
      assert.equal(r91MultiNotRes.afterFloor, 0);
      const r91MultiNotOut = readFileSync(r91MultiNotCss, "utf8");
      assert.ok(r91MultiNotOut.includes(".btn:not(:focus), .btn:focus:not(:focus-visible) { outline: none; }"), r91MultiNotOut);
      assert.ok(r91MultiNotOut.includes(".btn:focus-visible"), r91MultiNotOut);

      const r91DataFvTw = join(r72Dir, "r91-data-fv.tsx");
      writeFileSync(r91DataFvTw, 'export const D = () => <button className="data-[focus-visible]:outline-none" />;\n');
      const r91DataFvTwRes = applyFloorFixes(r91DataFvTw, { dryRun: false });
      assert.equal(r91DataFvTwRes.beforeFloor, 1);
      assert.equal(r91DataFvTwRes.afterFloor, 0);
      assert.equal(
        readFileSync(r91DataFvTw, "utf8"),
        'export const D = () => <button className="data-[focus-visible]:outline-none data-[focus-visible]:ring-2 data-[focus-visible]:ring-offset-2" />;\n'
      );

      const r91DarkDataFvTw = join(r72Dir, "r91-dark-data-fv.tsx");
      writeFileSync(r91DarkDataFvTw, 'export const D2 = () => <button className="dark:data-[focus-visible]:outline-none" />;\n');
      const r91DarkDataFvRes = applyFloorFixes(r91DarkDataFvTw, { dryRun: false });
      assert.equal(r91DarkDataFvRes.beforeFloor, 1);
      assert.equal(r91DarkDataFvRes.afterFloor, 0);
      assert.equal(
        readFileSync(r91DarkDataFvTw, "utf8"),
        'export const D2 = () => <button className="dark:data-[focus-visible]:outline-none dark:data-[focus-visible]:ring-2 dark:data-[focus-visible]:ring-offset-2" />;\n'
      );

      const r91DataFvCss = join(r72Dir, "r91-data-fv.css");
      writeFileSync(r91DataFvCss, "button[data-focus-visible] { outline: none; }\n");
      const r91DataFvCssRes = applyFloorFixes(r91DataFvCss, { dryRun: false });
      assert.equal(r91DataFvCssRes.beforeFloor, 1);
      assert.equal(r91DataFvCssRes.afterFloor, 0);
      const r91DataFvCssOut = readFileSync(r91DataFvCss, "utf8");
      assert.doesNotMatch(r91DataFvCssOut, /\[data-focus-visible\]:focus-visible/);
      assert.match(r91DataFvCssOut, /^button\[data-focus-visible\] \{ outline: 2px solid/m);

      const r91ValidOkCss = join(r72Dir, "r91-valid-ok.css");
      writeFileSync(r91ValidOkCss, "button[data-focus-visible] { outline: none; box-shadow: 0 0 0 2px var(--ring); }\n");
      assert.equal(planFloorFixes(r91ValidOkCss).filesPlanned, 0);
      const r91ValidOkTw = join(r72Dir, "r91-valid-ok.tsx");
      writeFileSync(r91ValidOkTw, 'export const Ok = () => <button className="data-[focus-visible]:outline-none data-[focus-visible]:ring-2" />;\n');
      assert.equal(planFloorFixes(r91ValidOkTw).filesPlanned, 0);

      // R96 A3-M2: targetPref @apply candidates must still pass analyzeTailwindOutline (fallback to outline-2 or skip)
      const r96Dir = join(scratch, "r96");
      mkdirSync(r96Dir, { recursive: true });

      const r96FallbackAfterCss = join(r96Dir, "r96-fallback-after.css");
      writeFileSync(r96FallbackAfterCss, ".card { @apply *:outline-none *:focus-visible:[ring-color:transparent]; }\n");
      const r96AfterPlan = applyFloorFixes(r96FallbackAfterCss, { dryRun: false });
      assert.equal(r96AfterPlan.patchesApplied, 1, `R96 A3-M2 fallback-after edits: ${JSON.stringify(r96AfterPlan)}`);
      const r96AfterTxt = readFileSync(r96FallbackAfterCss, "utf8");
      assert.ok(r96AfterTxt.includes("*:focus-visible:outline-2 *:focus-visible:outline-offset-2"), `R96 A3-M2 fallback-after text: ${r96AfterTxt}`);
      assert.equal(r96AfterPlan.afterFloor, 0, `R96 A3-M2 post-fix clean: ${r96AfterTxt}`);

      const r96FallbackBeforeCss = join(r96Dir, "r96-fallback-before.css");
      writeFileSync(r96FallbackBeforeCss, ".card { @apply focus-visible:*:outline-none focus-visible:*:[ring-color:transparent]; }\n");
      const r96BeforePlan = applyFloorFixes(r96FallbackBeforeCss, { dryRun: false });
      assert.equal(r96BeforePlan.patchesApplied, 1, `R96 A3-M2 fallback-before edits: ${JSON.stringify(r96BeforePlan)}`);
      const r96BeforeTxt = readFileSync(r96FallbackBeforeCss, "utf8");
      assert.ok(r96BeforeTxt.includes("focus-visible:*:outline-2 focus-visible:*:outline-offset-2"), `R96 A3-M2 fallback-before text: ${r96BeforeTxt}`);
      assert.equal(r96BeforePlan.afterFloor, 0, `R96 A3-M2 before post-fix clean: ${r96BeforeTxt}`);

      const r96SkipBothCss = join(r96Dir, "r96-skip-both.css");
      const r96SkipBothOrig = ".card { @apply *:outline-none *:focus-visible:[ring-color:transparent] *:focus-visible:outline-transparent; }\n";
      writeFileSync(r96SkipBothCss, r96SkipBothOrig);
      const r96SkipPlan = applyFloorFixes(r96SkipBothCss, { dryRun: false });
      assert.equal(r96SkipPlan.patchesApplied, 0, `R96 A3-M2 skip-both must not apply ineffective edit: ${JSON.stringify(r96SkipPlan)}`);
      assert.ok((r96SkipPlan.manualSkipped || []).length >= 1, `R96 A3-M2 skip-both must report skipped: ${JSON.stringify(r96SkipPlan)}`);
      assert.equal(readFileSync(r96SkipBothCss, "utf8"), r96SkipBothOrig);

      const r96ChildFwCss = join(r96Dir, "r96-child-fw.css");
      writeFileSync(r96ChildFwCss, ".card { @apply *:focus-within:outline-none; }\n");
      const r96ChildFwPlan = applyFloorFixes(r96ChildFwCss, { dryRun: false });
      assert.equal(r96ChildFwPlan.patchesApplied, 1);
      const r96ChildFwTxt = readFileSync(r96ChildFwCss, "utf8");
      assert.ok(r96ChildFwTxt.includes("*:focus-within:ring-2 *:focus-within:ring-offset-2"), `R96 A3-M2/M1 child-fw css: ${r96ChildFwTxt}`);
      assert.equal(r96ChildFwPlan.afterFloor, 0);

      const r96ChildFwTsx = join(r96Dir, "r96-child-fw.tsx");
      writeFileSync(r96ChildFwTsx, 'export const Card = () => <div className="*:focus-within:outline-none"><input /></div>;\n');
      const r96ChildFwTwPlan = applyFloorFixes(r96ChildFwTsx, { dryRun: false });
      assert.equal(r96ChildFwTwPlan.patchesApplied, 1);
      const r96ChildFwTwTxt = readFileSync(r96ChildFwTsx, "utf8");
      assert.ok(r96ChildFwTwTxt.includes("*:focus-within:ring-2 *:focus-within:ring-offset-2"), `R96 A3-M2/M1 child-fw tsx: ${r96ChildFwTwTxt}`);
      assert.equal(r96ChildFwTwPlan.afterFloor, 0);

      // R97: external !important outline:none must prevent reusing local outline-only .btn:focus-visible (while rewritten blk is excluded)
      const r97ExtDs = join(r96Dir, "r97-ext-ds.css");
      writeFileSync(r97ExtDs, ".btn:focus-visible { outline: none !important; }\n");
      const r97ExtApp = join(r96Dir, "r97-ext-app.css");
      const r97ExtOrig = ".btn:focus-visible { outline: 2px solid #2563eb; }\n.btn:focus { color: red; outline: none; }\n";
      writeFileSync(r97ExtApp, r97ExtOrig);
      const r97ExtRes = applyFloorFixes(r97ExtApp, { dryRun: false, dsCss: [r97ExtDs] });
      assert.equal(r97ExtRes.beforeFloor, 1, `R97 F1 ext beforeFloor=1: ${JSON.stringify(r97ExtRes)}`);
      assert.equal(r97ExtRes.patchesApplied, 0, `R97 F1 ext must not apply ineffective patch: ${JSON.stringify(r97ExtRes)}`);
      assert.equal((r97ExtRes.manualSkipped || []).length, 1, `R97 F1 ext must report manual skip: ${JSON.stringify(r97ExtRes)}`);
      assert.equal(readFileSync(r97ExtApp, "utf8"), r97ExtOrig);

      const r97AppDs = join(r96Dir, "r97-app-ds.css");
      writeFileSync(r97AppDs, ".btn:focus-visible { outline: none !important; }\n");
      const r97AppCss = join(r96Dir, "r97-app.css");
      writeFileSync(r97AppCss, ".btn:focus-visible { @apply outline-none focus-visible:outline-2; }\n");
      const r97AppRes = applyFloorFixes(r97AppCss, { dryRun: false, dsCss: [r97AppDs] });
      assert.equal(r97AppRes.beforeFloor, 1, `R97 F1 @apply beforeFloor=1: ${JSON.stringify(r97AppRes)}`);
      assert.equal(r97AppRes.afterFloor, 0, `R97 F1 @apply afterFloor=0: ${JSON.stringify(r97AppRes)}`);
      assert.equal(r97AppRes.patchesApplied, 1, `R97 F1 @apply patchesApplied=1: ${JSON.stringify(r97AppRes)}`);
      assert.ok(readFileSync(r97AppCss, "utf8").includes("focus-visible:ring-2"), readFileSync(r97AppCss, "utf8"));

      // R101 A3-H1: later outline-removing rules with box-shadow/border must prevent repeated non-idempotent :focus-visible insertions
      for (const [label, fname, cssBody, expPatches, expSkipped, expAfter] of [
        [
          "box-shadow later rule unrewritable",
          "r101-boxshadow-skip.css",
          ".btn:focus { outline: none; color: red; }\n.btn:focus { outline: 0; box-shadow: 0 0 0 2px var(--ring); }\n",
          0,
          1,
          1,
        ],
        [
          "border-color later rule unrewritable",
          "r101-border-skip.css",
          ".btn { outline: none; color: red; }\n.btn:focus { outline: 0; border: 2px solid var(--ring); }\n",
          0,
          1,
          1,
        ],
        [
          "broader later rule after @media unrewritable",
          "r101-media-skip.css",
          "@media (min-width: 768px) { .btn:focus { outline: none; color: red; } }\n.btn:focus { outline: 0; box-shadow: 0 0 0 2px var(--ring); }\n",
          0,
          1,
          1,
        ],
        [
          "canRewriteSelector with later box-shadow rule",
          "r101-rewrite-only.css",
          ".btn:focus { outline: none; }\n.btn:focus { outline: 0; box-shadow: 0 0 0 2px var(--ring); }\n",
          1,
          0,
          0,
        ],
        [
          "narrower @media after does not block",
          "r101-narrower-ok.css",
          ".btn:focus { outline: none; color: red; }\n@media (min-width: 768px) { .btn:focus { outline: 0; box-shadow: 0 0 0 2px var(--ring); } }\n",
          1,
          0,
          0,
        ],
      ]) {
        const r101Css = join(scratch, fname);
        writeFileSync(r101Css, cssBody);
        const pass1 = applyFloorFixes(r101Css, { dryRun: false });
        assert.equal(pass1.patchesApplied, expPatches, `R101 A3-H1 (${label}) pass1 patches: ${JSON.stringify(pass1)}`);
        assert.equal(pass1.manualSkipped.length, expSkipped, `R101 A3-H1 (${label}) pass1 skipped: ${JSON.stringify(pass1)}`);
        assert.equal(pass1.afterFloor, expAfter, `R101 A3-H1 (${label}) pass1 afterFloor: ${JSON.stringify(pass1)}`);
        const pass2 = applyFloorFixes(r101Css, { dryRun: false });
        assert.equal(pass2.patchesApplied, 0, `R101 A3-H1 (${label}) pass2 must be idempotent (0 patches): ${readFileSync(r101Css, "utf8")}`);
      }

      // R102 A3-H2: target-prefix vs conditional-prefix ordering (*:cond: vs cond:*:) must be preserved
      for (const [label, fname, tsxBody, mustHave, mustNotHave] of [
        [
          "child predicates after *:",
          "r102-child-preds.tsx",
          '<ul className="*:first:outline-none *:aria-selected:outline-none *:data-[open=true]:outline-none" />\n',
          [
            "*:first:focus-visible:ring-2",
            "*:aria-selected:focus-visible:ring-2",
            "*:data-[open=true]:focus-visible:ring-2",
          ],
          ["first:*:", "aria-selected:*:", "data-[open=true]:*:"],
        ],
        [
          "parent predicate before *:",
          "r102-parent-pred.tsx",
          '<ul className="first:*:outline-none" />\n',
          ["first:*:focus-visible:ring-2"],
          ["*:first:focus-visible:"],
        ],
        [
          "focus-within before *:cond:",
          "r102-fw-before-target.tsx",
          '<ul className="focus-within:*:first:outline-none" />\n',
          ["focus-within:*:first:ring-2", "focus-within:*:first:ring-offset-2"],
          ["*:first:focus-within:"],
        ],
        [
          "theme before *:cond:",
          "r102-dark-target-cond.tsx",
          '<ul className="dark:*:first:outline-none" />\n',
          ["dark:*:first:focus-visible:ring-2"],
          ["dark:first:*:"],
        ],
      ]) {
        const fp = join(scratch, fname);
        writeFileSync(fp, tsxBody);
        const pass1 = applyFloorFixes(fp, { dryRun: false });
        const fixedSrc = readFileSync(fp, "utf8");
        assert.equal(pass1.afterFloor, 0, `R102 A3-H2 (${label}) pass1 afterFloor: ${JSON.stringify(pass1)} / ${fixedSrc}`);
        assert.ok(pass1.patchesApplied >= 1, `R102 A3-H2 (${label}) expected >=1 patch: ${JSON.stringify(pass1)}`);
        for (const tok of mustHave) {
          assert.ok(fixedSrc.includes(tok), `R102 A3-H2 (${label}) expected '${tok}' in:\n${fixedSrc}`);
        }
        for (const badTok of mustNotHave) {
          assert.ok(!fixedSrc.includes(badTok), `R102 A3-H2 (${label}) unexpected inverted '${badTok}' in:\n${fixedSrc}`);
        }
        const pass2 = applyFloorFixes(fp, { dryRun: false });
        assert.equal(pass2.patchesApplied, 0, `R102 A3-H2 (${label}) pass2 must be idempotent: ${readFileSync(fp, "utf8")}`);
      }
    }

    // R103 A3-M1 (JS hex/unicode escape mapping in Tailwind Floor remediation) & A3-M2 (buildOrderedFocusRingPrefix target preservation)
    {
      const r103OutEsc = join(scratch, "r103-esc-out.tsx");
      writeFileSync(r103OutEsc, 'export const A = () => <button className={"outline\\x2dnone"}>x</button>;\n');
      const r103OutRes = applyFloorFixes(r103OutEsc, { dryRun: false });
      assert.equal(r103OutRes.afterFloor, 0, `R103 A3-M1a outline\\x2dnone must remediate to afterFloor 0: ${JSON.stringify(r103OutRes)}`);
      assert.equal(r103OutRes.patchesApplied, 1);

      const r103TwEsc = join(scratch, "r103-esc-tw.tsx");
      writeFileSync(r103TwEsc, 'export const B = () => <button className={"hover\\x3atransition\\x2dall w\\x2dscreen [width\\x3a100vw]"}>x</button>;\n');
      const r103TwRes = applyFloorFixes(r103TwEsc, { dryRun: false });
      const r103TwFixed = readFileSync(r103TwEsc, "utf8");
      assert.equal(r103TwRes.afterFloor, 0, `R103 A3-M1a transition/100vw escapes must remediate cleanly: ${r103TwFixed}`);
      assert.match(r103TwFixed, /hover\\x3atransition-colors/, `Expected preserved hover\\x3a prefix in: ${r103TwFixed}`);
      assert.match(r103TwFixed, /\bw-full\b/, `Expected w-full in: ${r103TwFixed}`);
      assert.match(r103TwFixed, /\[width:100%\]/, `Expected [width:100%] in: ${r103TwFixed}`);

      const r103VarEsc = join(scratch, "r103-esc-var.tsx");
      writeFileSync(r103VarEsc, 'export const C = () => <button className={"d\\x61rk\\x3aoutline\\x2dnone"}>x</button>;\n');
      const r103VarRes = applyFloorFixes(r103VarEsc, { dryRun: false });
      const r103VarFixed = readFileSync(r103VarEsc, "utf8");
      assert.equal(r103VarRes.afterFloor, 0, `R103 A3-M1a dark variant escape must remediate cleanly: ${r103VarFixed}`);
      assert.ok(r103VarFixed.includes("d\\x61rk:focus-visible:ring-2"), `Expected intact d\\x61rk escape in: ${r103VarFixed}`);

      const r103SafePair = join(scratch, "r103-esc-safe.tsx");
      writeFileSync(
        r103SafePair,
        'export const E = () => <><button className={"outline-none focus-visible\\x3aring-2"} /><button className="outline-none" /></>;\n'
      );
      const r103SafePlan = planFloorFixes(r103SafePair);
      assert.equal(r103SafePlan.patchesPlanned, 1, `R103 A3-M1b must plan only 1 patch (skipping safe first button): ${JSON.stringify(r103SafePlan)}`);
      const r103SafeRes = applyFloorFixes(r103SafePair, { dryRun: false });
      const r103SafeFixed = readFileSync(r103SafePair, "utf8");
      assert.equal(r103SafeRes.afterFloor, 0);
      assert.ok(
        r103SafeFixed.includes('className={"outline-none focus-visible\\x3aring-2"}'),
        `R103 A3-M1b must not mutate safe first button: ${r103SafeFixed}`
      );

      assert.equal(
        buildOrderedFocusRingPrefix(
          "[&>button:focus]:outline-none",
          "[&>button:focus]:outline-none",
          "focus-visible",
          splitTailwindVariants("[&>button:focus]:outline-none")
        ),
        "[&>button]:focus-visible:",
        "R103 A3-M2: buildOrderedFocusRingPrefix must retain target selector from combined target+focus variant"
      );
      const r103ArbTarg = join(scratch, "r103-arb-target.tsx");
      writeFileSync(r103ArbTarg, 'export const F = () => <div className="[&>button:focus]:outline-none" />;\n');
      const r103ArbPlan = planFloorFixes(r103ArbTarg);
      assert.equal(r103ArbPlan.patchesPlanned, 0);
      assert.equal(
        r103ArbPlan.manualSkipped.some((sk) => /arbitrary descendant/i.test(sk.reason)),
        true,
        "R103 A3-M2: arbitrary target outline removal still stays skipped for manual review"
      );
    }

    // R107 A3-3 (sibling has-[+...]/has-[~...] preservation) & A3-4 (combined [&.cond:focus] predicate preservation)
    {
      const r107SibTsx = join(scratch, "r107-sib.tsx");
      writeFileSync(r107SibTsx, 'export const B = () => <div className="has-[+input:focus]:outline-none" />;\n');
      const r107SibRes = applyFloorFixes(r107SibTsx, { dryRun: false });
      assert.equal(r107SibRes.beforeFloor, 1);
      assert.equal(r107SibRes.afterFloor, 0);
      assert.equal(r107SibRes.manualSkipped.length, 0);
      const r107SibOut = readFileSync(r107SibTsx, "utf8");
      assert.match(r107SibOut, /has-\[\+input:focus\]:ring-2 has-\[\+input:focus\]:ring-offset-2/);
      assert.doesNotMatch(r107SibOut, /focus-within:/);

      const r107SibCss = join(scratch, "r107-sib.css");
      writeFileSync(r107SibCss, ".a { @apply has-[+input:focus]:outline-none; }\n");
      const r107CssRes = applyFloorFixes(r107SibCss, { dryRun: false });
      assert.equal(r107CssRes.beforeFloor, 1);
      assert.equal(r107CssRes.afterFloor, 0);
      const r107CssOut = readFileSync(r107SibCss, "utf8");
      assert.match(r107CssOut, /has-\[\+input:focus\]:ring-2 has-\[\+input:focus\]:ring-offset-2/);
      assert.doesNotMatch(r107CssOut, /focus-within:/);

      const r107CondTsx = join(scratch, "r107-cond.tsx");
      writeFileSync(r107CondTsx, 'export const D = () => <button className="[&.open:focus]:outline-none" />;\n');
      const r107CondRes = applyFloorFixes(r107CondTsx, { dryRun: false });
      assert.equal(r107CondRes.beforeFloor, 1);
      assert.equal(r107CondRes.afterFloor, 0);
      assert.match(readFileSync(r107CondTsx, "utf8"), /\[&\.open\]:focus-visible:ring-2 \[&\.open\]:focus-visible:ring-offset-2/);

      const r107CaseTsx = join(scratch, "r107-case.tsx");
      writeFileSync(
        r107CaseTsx,
        "<button className='[&.Open:focus]:outline-none' />\n<button className='[&[data-open=\"1\"]:focus]:outline-none' />\n"
      );
      const r107CaseRes = applyFloorFixes(r107CaseTsx, { dryRun: false });
      assert.equal(r107CaseRes.beforeFloor, 2);
      assert.equal(r107CaseRes.afterFloor, 0);
      const r107CaseOut = readFileSync(r107CaseTsx, "utf8");
      assert.match(r107CaseOut, /\[&\.Open\]:focus-visible:ring-2/);
      assert.match(r107CaseOut, /\[&\[data-open="1"\]:focus\]:outline-none \[&\[data-open="1"\]\]:focus-visible:ring-2/);

      const r107CombTsx = join(scratch, "r107-comb.tsx");
      writeFileSync(r107CombTsx, '<div className="[&.open:has(+input:focus)]:outline-none" />\n');
      const r107CombRes = applyFloorFixes(r107CombTsx, { dryRun: false });
      assert.equal(r107CombRes.beforeFloor, 1);
      assert.equal(r107CombRes.afterFloor, 0);
      const r107CombOut = readFileSync(r107CombTsx, "utf8");
      assert.equal(
        r107CombOut.trim(),
        '<div className="[&.open:has(+input:focus)]:outline-none [&.open:has(+input:focus)]:ring-2 [&.open:has(+input:focus)]:ring-offset-2" />'
      );
    }

    // R109 A3-1 (isBlockUnfixableOutlineRemoval alignment with unfixable @apply, split :focus/:focus-visible, and JSX dynamic/escaped selectors & bodies)
    {
      for (const [fn, src] of [
        ["r109-apply-conflict.css", ".btn { color: red; outline: none; }\n.btn:focus-visible { @apply outline-none ring-0; }\n"],
        ["r109-split-focus-fv.css", ".btn { color: red; outline: none; }\n.btn:focus, .btn:focus-visible { outline: none; }\n"],
        ["r109-dyn-outline.tsx", 'export const C = ({ w }) => <style jsx>{`\n  .btn { color: red; outline: none; }\n  .btn:focus-visible { outline: ${w} solid transparent; }\n`}</style>;\n'],
        ["r109-dyn-sel.tsx", 'export const C = ({ c }) => <style jsx>{`\n  .btn { color: red; outline: none; }\n  .btn:focus-visible, .${c}:focus-visible { outline: none; }\n`}</style>;\n'],
        ["r109-escaped-sel.tsx", 'export const C = () => <style jsx>{`\n  .btn { color: red; outline: none; }\n  .btn[data-x=\\"a\\"]:focus-visible { outline: none; }\n`}</style>;\n'],
        ["r109-escaped-sel-comma.tsx", 'export const C = () => <style jsx>{`\n  .btn { color: red; outline: none; }\n  .btn:focus-visible, .other[data-x=\\"a\\"]:focus-visible { outline: none; }\n`}</style>;\n'],
      ]) {
        const fp = join(scratch, fn);
        writeFileSync(fp, src);
        const r1 = applyFloorFixes(fp, { dryRun: false, dsCss: false });
        assert.equal(r1.patchesApplied, 0, `R109 (${fn}) must not emit dead fallback rule`);
        assert.equal(r1.beforeFloor, 2, `R109 (${fn}) beforeFloor must be 2`);
        assert.equal(r1.afterFloor, 2, `R109 (${fn}) afterFloor must stay 2`);
        assert.equal(r1.manualSkipped.length, 2, `R109 (${fn}) must skip both rules manually`);
        assert.equal(readFileSync(fp, "utf8"), src, `R109 (${fn}) file contents must remain unchanged`);
        const r2 = applyFloorFixes(fp, { dryRun: false, dsCss: false });
        assert.equal(r2.patchesApplied, 0, `R109 (${fn}) second run must stay idempotent`);
      }

      const r109FixableApply = join(scratch, "r109-apply-fixable.css");
      writeFileSync(r109FixableApply, ".btn { color: red; outline: none; }\n.btn:focus-visible { @apply outline-none; }\n");
      const r109FixRes = applyFloorFixes(r109FixableApply, { dryRun: false, dsCss: false });
      assert.equal(r109FixRes.beforeFloor, 2, "R109 positive control beforeFloor must be 2");
      assert.equal(r109FixRes.afterFloor, 0, "R109 positive control afterFloor must drop to 0");
      assert.equal(r109FixRes.manualSkipped.length, 0, "R109 positive control must have no manual skips");
    }

    // R110 A3 (all CSS-suppressed @apply outline removals paired + JS identity-escaped Tailwind utilities)
    {
      const r110MultiSup = join(scratch, "r110-multi-sup.css");
      writeFileSync(
        r110MultiSup,
        ".btn { @apply hover:outline-none focus:outline-none hover:focus-visible:ring-2 focus-visible:ring-2; box-shadow: none !important; }\n"
      );
      const r110MultiRes = applyFloorFixes(r110MultiSup, { dryRun: false, dsCss: false });
      assert.equal(r110MultiRes.beforeFloor, 1, "R110 multi-suppressed beforeFloor must be 1");
      assert.equal(r110MultiRes.afterFloor, 0, "R110 multi-suppressed afterFloor must drop to 0");
      assert.equal(r110MultiRes.manualSkipped.length, 0, "R110 multi-suppressed must not skip");
      const r110MultiOut = readFileSync(r110MultiSup, "utf8");
      assert.match(r110MultiOut, /hover:focus-visible:outline-2/, "R110 multi-suppressed must pair hover removal");
      assert.match(r110MultiOut, /(?:^|\s)focus-visible:outline-2/, "R110 multi-suppressed must pair focus removal");

      const r110Mixed = join(scratch, "r110-mixed.css");
      writeFileSync(
        r110Mixed,
        ".btn { @apply sm:outline-none md:outline-none sm:focus-visible:ring-2; box-shadow: none !important; }\n"
      );
      const r110MixedRes = applyFloorFixes(r110Mixed, { dryRun: false, dsCss: false });
      assert.equal(r110MixedRes.beforeFloor, 1, "R110 mixed beforeFloor must be 1");
      assert.equal(r110MixedRes.afterFloor, 0, "R110 mixed afterFloor must drop to 0");
      assert.equal(r110MixedRes.manualSkipped.length, 0, "R110 mixed must not skip");
      const r110MixedOut = readFileSync(r110Mixed, "utf8");
      assert.match(r110MixedOut, /sm:focus-visible:outline-2/, "R110 mixed must pair sm CSS-suppressed removal");
      assert.match(r110MixedOut, /md:focus-visible:outline-2/, "R110 mixed must pair md uncovered removal");

      const r110Multiline = join(scratch, "r110-multiline.css");
      writeFileSync(
        r110Multiline,
        ".btn {\n  @apply\n    sm:outline-none\n    md:outline-none\n    sm:focus-visible:ring-2;\n  box-shadow: none !important;\n}\n"
      );
      const r110MlRes = applyFloorFixes(r110Multiline, { dryRun: false, dsCss: false });
      assert.equal(r110MlRes.beforeFloor, 1, "R110 multiline mixed beforeFloor must be 1");
      assert.equal(r110MlRes.afterFloor, 0, "R110 multiline mixed afterFloor must drop to 0");
      assert.equal(r110MlRes.manualSkipped.length, 0, "R110 multiline mixed must not skip");

      const r110JsEsc = join(scratch, "r110-js-esc.tsx");
      writeFileSync(
        r110JsEsc,
        '<div className={"transition\\-all w\\-[100vw]"} />\n<button className={"outline\\-none"} />\n'
      );
      const r110EscRes = applyFloorFixes(r110JsEsc, { dryRun: false, dsCss: false });
      assert.equal(r110EscRes.beforeFloor, 3, "R110 JS identity-escaped Floor classes beforeFloor must be 3");
      assert.equal(r110EscRes.afterFloor, 0, "R110 JS identity-escaped Floor classes afterFloor must drop to 0");
      assert.equal(r110EscRes.manualSkipped.length, 0, "R110 JS identity-escaped Floor classes must auto-fix cleanly");
    }

    // R112 regression tests (Area 3: quoted Tailwind arbitrary attribute variants auto-remediation)
    {
      const r112Dir = join(scratch, "r112-quoted-tw");
      mkdirSync(r112Dir, { recursive: true });

      const r112Tsx = join(r112Dir, "Quoted.tsx");
      writeFileSync(r112Tsx, '<button className=\'[data-state="open"]:focus:outline-none\' />\n');
      const r112TsxRes = applyFloorFixes(r112Tsx, { dryRun: false, dsCss: false });
      assert.equal(r112TsxRes.beforeFloor, 1, "R112 Quoted.tsx beforeFloor must be 1");
      assert.equal(r112TsxRes.afterFloor, 0, "R112 Quoted.tsx afterFloor must be 0");
      assert.equal(r112TsxRes.manualSkipped.length, 0, "R112 Quoted.tsx must not skip");
      const r112TsxOut = readFileSync(r112Tsx, "utf8");
      assert.ok(r112TsxOut.includes('[data-state="open"]:focus-visible:ring-2'), "R112 Quoted.tsx must preserve quoted variant");
      assert.equal(r112TsxOut.includes("\u001f") || r112TsxOut.includes("______"), false, "R112 Quoted.tsx must not leak mask chars");

      const r112Css = join(r112Dir, "quoted.css");
      writeFileSync(r112Css, '.btn { @apply [data-state="open"]:focus:outline-none; }\n');
      const r112CssRes = applyFloorFixes(r112Css, { dryRun: false, dsCss: false });
      assert.equal(r112CssRes.beforeFloor, 1, "R112 quoted.css beforeFloor must be 1");
      assert.equal(r112CssRes.afterFloor, 0, "R112 quoted.css afterFloor must be 0");
      assert.equal(r112CssRes.manualSkipped.length, 0, "R112 quoted.css must not skip");
      assert.ok(readFileSync(r112Css, "utf8").includes('[data-state="open"]:focus-visible:ring-2'), "R112 quoted.css must preserve quoted variant");

      const r112SpTsx = join(r112Dir, "quoted-space.tsx");
      writeFileSync(r112SpTsx, '<button className=\'[data-label="a b"]:focus:outline-none\' />\n');
      const r112SpTsxRes = applyFloorFixes(r112SpTsx, { dryRun: false, dsCss: false });
      assert.equal(r112SpTsxRes.beforeFloor, 1);
      assert.equal(r112SpTsxRes.afterFloor, 0);
      assert.equal(r112SpTsxRes.manualSkipped.length, 0);
      const r112SpTsxOut = readFileSync(r112SpTsx, "utf8");
      assert.ok(r112SpTsxOut.includes('[data-label="a b"]:focus-visible:ring-2'), "R112 quoted-space.tsx must preserve real space");
      assert.equal(r112SpTsxOut.includes("\u001f"), false);

      const r112SpCss = join(r112Dir, "quoted-space.css");
      writeFileSync(r112SpCss, '.btn { @apply [data-label="a b"]:focus:outline-none; }\n');
      const r112SpCssRes = applyFloorFixes(r112SpCss, { dryRun: false, dsCss: false });
      assert.equal(r112SpCssRes.beforeFloor, 1);
      assert.equal(r112SpCssRes.afterFloor, 0);
      assert.equal(r112SpCssRes.manualSkipped.length, 0);
      const r112SpCssOut = readFileSync(r112SpCss, "utf8");
      assert.ok(r112SpCssOut.includes('[data-label="a b"]:focus-visible:ring-2'), "R112 quoted-space.css must preserve real space");
      assert.equal(r112SpCssOut.includes("\u001f"), false);

      const r112JsEsc = join(r112Dir, "quoted-js-esc.tsx");
      writeFileSync(r112JsEsc, '<button className={"[data-state=\\"open\\"]:focus:outline-none"} />\n');
      const r112JsEscRes = applyFloorFixes(r112JsEsc, { dryRun: false, dsCss: false });
      assert.equal(r112JsEscRes.beforeFloor, 1);
      assert.equal(r112JsEscRes.afterFloor, 0);
      assert.equal(r112JsEscRes.manualSkipped.length, 0);
      assert.ok(readFileSync(r112JsEsc, "utf8").includes('[data-state=\\"open\\"]:focus-visible:ring-2'), "R112 quoted-js-esc.tsx must preserve escaped quotes");

      const r112Desc = join(r112Dir, "quoted-desc.tsx");
      writeFileSync(r112Desc, '<button className=\'[&_a[data-state="open"]]:focus:outline-none\' />\n');
      const r112DescRes = applyFloorFixes(r112Desc, { dryRun: false, dsCss: false });
      assert.equal(r112DescRes.beforeFloor, 1);
      assert.equal(r112DescRes.afterFloor, 1);
      assert.equal(r112DescRes.manualSkipped.length, 1);
      assert.match(r112DescRes.manualSkipped[0].reason, /arbitrary descendant\/child outline removal/);

      // R114: quote-aware splitTwColonSegments + exact variant segment matching in extractUnmaskedFocusSeg
      const r114Dir = join(scratch, "r114");
      mkdirSync(r114Dir, { recursive: true });

      const r114BracketTsx = join(r114Dir, "quoted-open-bracket.tsx");
      writeFileSync(r114BracketTsx, 'export const A = () => <button className=\'md:[data-a="["]:focus:outline-none\'>hi</button>;\n');
      const r114BracketTsxRes = applyFloorFixes(r114BracketTsx, { dryRun: false, dsCss: false });
      assert.equal(r114BracketTsxRes.beforeFloor, 1, "R114 quoted-open-bracket.tsx beforeFloor must be 1");
      assert.equal(r114BracketTsxRes.afterFloor, 0, "R114 quoted-open-bracket.tsx afterFloor must be 0");
      assert.equal(r114BracketTsxRes.manualSkipped.length, 0, "R114 quoted-open-bracket.tsx must not skip");
      assert.ok(
        readFileSync(r114BracketTsx, "utf8").includes('md:[data-a="["]:focus-visible:ring-2 md:[data-a="["]:focus-visible:ring-offset-2'),
        "R114 quoted-open-bracket.tsx must retain [data-a=\"[\"] variant"
      );

      const r114BracketCss = join(r114Dir, "quoted-open-bracket.css");
      writeFileSync(r114BracketCss, '.btn { @apply md:[data-a="["]:focus:outline-none; }\n');
      const r114BracketCssRes = applyFloorFixes(r114BracketCss, { dryRun: false, dsCss: false });
      assert.equal(r114BracketCssRes.beforeFloor, 1, "R114 quoted-open-bracket.css beforeFloor must be 1");
      assert.equal(r114BracketCssRes.afterFloor, 0, "R114 quoted-open-bracket.css afterFloor must be 0");
      assert.equal(r114BracketCssRes.manualSkipped.length, 0, "R114 quoted-open-bracket.css must not skip");
      assert.ok(
        readFileSync(r114BracketCss, "utf8").includes('md:[data-a="["]:focus-visible:ring-2 md:[data-a="["]:focus-visible:ring-offset-2'),
        "R114 quoted-open-bracket.css must retain [data-a=\"[\"] variant"
      );

      const r114ColonFocusTsx = join(r114Dir, "quoted-close-colon-focus.tsx");
      writeFileSync(r114ColonFocusTsx, 'export const B = () => <button className=\'hover:[data-x="]:focus:foo"]:focus:outline-none\'>hi</button>;\n');
      const r114ColonFocusTsxRes = applyFloorFixes(r114ColonFocusTsx, { dryRun: false, dsCss: false });
      assert.equal(r114ColonFocusTsxRes.beforeFloor, 1, "R114 quoted-close-colon-focus.tsx beforeFloor must be 1");
      assert.equal(r114ColonFocusTsxRes.afterFloor, 0, "R114 quoted-close-colon-focus.tsx afterFloor must be 0");
      assert.equal(r114ColonFocusTsxRes.manualSkipped.length, 0, "R114 quoted-close-colon-focus.tsx must not skip");
      assert.ok(
        readFileSync(r114ColonFocusTsx, "utf8").includes('hover:[data-x="]:focus:foo"]:focus-visible:ring-2 hover:[data-x="]:focus:foo"]:focus-visible:ring-offset-2'),
        "R114 quoted-close-colon-focus.tsx must retain quoted ]:focus:foo inside variant"
      );

      const r114JsEscTsx = join(r114Dir, "quoted-js-esc-close-colon.tsx");
      writeFileSync(r114JsEscTsx, '<button className={"hover:[data-x=\\"]:focus:foo\\"]:focus:outline-none"} />\n');
      const r114JsEscTsxRes = applyFloorFixes(r114JsEscTsx, { dryRun: false, dsCss: false });
      assert.equal(r114JsEscTsxRes.beforeFloor, 1, "R114 quoted-js-esc-close-colon.tsx beforeFloor must be 1");
      assert.equal(r114JsEscTsxRes.afterFloor, 0, "R114 quoted-js-esc-close-colon.tsx afterFloor must be 0");
      assert.equal(r114JsEscTsxRes.manualSkipped.length, 0, "R114 quoted-js-esc-close-colon.tsx must not skip");
      assert.ok(
        readFileSync(r114JsEscTsx, "utf8").includes('hover:[data-x=\\"]:focus:foo\\"]:focus-visible:ring-2'),
        "R114 quoted-js-esc-close-colon.tsx must retain JS-escaped quotes inside arbitrary variant"
      );

      const r114DecoyTsx = join(r114Dir, "quoted-decoy-group-focus.tsx");
      writeFileSync(r114DecoyTsx, '<button className={"[data-x=\\"group\\u002dfocus\\"]:group-focus:outline-none"} />\n');
      const r114DecoyTsxRes = applyFloorFixes(r114DecoyTsx, { dryRun: false, dsCss: false });
      assert.equal(r114DecoyTsxRes.beforeFloor, 1, "R114 quoted-decoy-group-focus.tsx beforeFloor must be 1");
      assert.equal(r114DecoyTsxRes.afterFloor, 0, "R114 quoted-decoy-group-focus.tsx afterFloor must be 0");
      assert.equal(r114DecoyTsxRes.manualSkipped.length, 0, "R114 quoted-decoy-group-focus.tsx must not skip");
      const r114DecoyOut = readFileSync(r114DecoyTsx, "utf8");
      assert.ok(
        r114DecoyOut.includes('[data-x=\\"group\\u002dfocus\\"]:group-focus:ring-2'),
        "R114 quoted-decoy-group-focus.tsx must emit real :group-focus:ring-2"
      );
      assert.equal(
        r114DecoyOut.includes(':group\\u002dfocus:ring-2'),
        false,
        "R114 quoted-decoy-group-focus.tsx must not slice quoted unicode-escaped decoy as focus segment"
      );

      // R116: <style jsx> Stylis // comments must not be mutated/augmented; .js JSX <video> must emit playsInline
      const r116Dir = join(scratch, "r116");
      mkdirSync(r116Dir, { recursive: true });

      const r116StyleJsxSrc = [
        "export const C = () => <style jsx>{\`",
        ".x {",
        "  // width: 100vw;",
        "  // outline: none;",
        "  // color: #112233;",
        "}",
        "\`}</style>;",
        "",
      ].join("\n");
      const r116StyleJsx = join(r116Dir, "style-jsx-comments.tsx");
      writeFileSync(r116StyleJsx, r116StyleJsxSrc);
      const r116StyleJsxRes = applyFloorFixes(r116StyleJsx, { dryRun: false, dsCss: false });
      assert.equal(r116StyleJsxRes.beforeFloor, 0, "R116 <style jsx> // comments must have beforeFloor=0");
      assert.equal(r116StyleJsxRes.filesModified, 0, "R116 <style jsx> // comments must not modify file");
      assert.equal(readFileSync(r116StyleJsx, "utf8"), r116StyleJsxSrc, "R116 <style jsx> // comments must remain unchanged");

      const r116TodoBraceSrc = [
        "export const C = () => <style jsx>{\`",
        ".b {",
        "  // TODO { enable later",
        "}",
        ".b:focus { outline: none; }",
        ".b:focus-visible { outline: 2px solid red; }",
        "\`}</style>;",
        "",
      ].join("\n");
      const r116TodoBrace = join(r116Dir, "style-jsx-todo-brace.tsx");
      writeFileSync(r116TodoBrace, r116TodoBraceSrc);
      const r116TodoBraceRes = applyFloorFixes(r116TodoBrace, { dryRun: false, dsCss: false });
      assert.equal(r116TodoBraceRes.beforeFloor, 0, "R116 <style jsx> // TODO { must not break :focus-visible pairing");
      assert.equal(r116TodoBraceRes.filesModified, 0, "R116 <style jsx> // TODO { must not modify file");
      assert.equal(readFileSync(r116TodoBrace, "utf8"), r116TodoBraceSrc);

      const r116JsVid = join(r116Dir, "video-jsx.js");
      writeFileSync(r116JsVid, "export const V = () => <video autoPlay />;\n");
      const r116JsVidRes = applyFloorFixes(r116JsVid, { dryRun: false, dsCss: false });
      assert.equal(r116JsVidRes.beforeFloor, 1, "R116 .js JSX <video autoPlay /> must have beforeFloor=1");
      assert.equal(r116JsVidRes.afterFloor, 0, "R116 .js JSX <video autoPlay /> must have afterFloor=0");
      assert.equal(readFileSync(r116JsVid, "utf8"), "export const V = () => <video muted playsInline autoPlay />;\n");
    }

    console.log("DSAF_FIX_SELF_TEST_PASSED (dry-run + protectedFiles + backup + CSS/Tailwind/video remediation)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (isDirectCliEntry(import.meta.url)) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        "dry-run": { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
        backup: { type: "boolean", default: false },
        rule: { type: "string", multiple: true, default: [] },
        "max-files": { type: "string" },
        "ignore-protected": { type: "boolean", default: false },
        "ds-css": { type: "string", multiple: true, default: [] },
        json: { type: "boolean", default: false },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err.message || err}`);
    process.exit(2);
  }

  if (values.help) {
    console.log(
      [
        `DSAF v${FIX_VERSION} — Safe Floor Auto-Remediator`,
        "Usage:",
        "  dsaf fix <target> [--dry-run] [--apply] [--backup] [--rule <id>] [--max-files <n>] [--ignore-protected] [--ds-css <path>] [--json] [--help]",
        "  dsaf fix --self-test",
      ].join("\n")
    );
    process.exit(0);
  }

  if (values["self-test"]) {
    process.exit(runSelfTest());
  }

  if (positionals.length > 1) {
    console.error(`ERROR: Unexpected extra positional argument '${positionals[1]}'. Pass a single <target>.`);
    process.exit(2);
  }
  const target = positionals[0];
  if (!target || !target.trim()) {
    console.error("ERROR: Non-empty <target> file or directory is required unless --self-test is passed.");
    process.exit(2);
  }
  const absCliTarget = resolve(target);
  if (!existsSync(absCliTarget)) {
    console.error(`ERROR: Target not found: ${absCliTarget}`);
    process.exit(2);
  }
  for (const val of values["ds-css"] || []) {
    if (typeof val !== "string" || !val.trim() || val.split(",").some((s) => !s.trim())) {
      console.error("ERROR: Option '--ds-css' requires non-empty file path(s).");
      process.exit(2);
    }
  }
  if ((values["ds-css"] || []).length > 0) {
    try {
      const dsBase = statSync(absCliTarget).isDirectory() ? absCliTarget : dirname(absCliTarget);
      discoverExternalDsCss(dsBase, values["ds-css"]);
    } catch (err) {
      console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
  }
  for (const r of values.rule || []) {
    const rawR = String(r ?? "").trim().toLowerCase();
    const norm = rawR && !rawR.includes("/") ? `dsaf/${rawR}` : rawR;
    if (!rawR || !ALLOWED_FIXED_RULES.has(norm)) {
      console.error(`ERROR: Invalid --rule '${r}'. Expected one of: ${[...ALLOWED_FIXED_RULES].join(", ")}`);
      process.exit(2);
    }
  }
  let maxFiles = Infinity;
  if (values["max-files"] !== undefined) {
    if (!/^\d+$/.test(values["max-files"].trim())) {
      console.error(`ERROR: Invalid --max-files '${values["max-files"]}'. Expected a non-negative integer.`);
      process.exit(2);
    }
    maxFiles = Number.parseInt(values["max-files"].trim(), 10);
  }

  try {
    const doApply = Boolean(values.apply) && !values["dry-run"];

    const out = doApply
      ? applyFloorFixes(target, {
          dryRun: false,
          backup: values.backup,
          rules: values.rule,
          maxFiles,
          ignoreProtected: values["ignore-protected"],
          dsCss: values["ds-css"],
        })
      : planFloorFixes(target, {
          rules: values.rule,
          maxFiles,
          ignoreProtected: values["ignore-protected"],
          dsCss: values["ds-css"],
        });

    if (values.json) {
      console.log(JSON.stringify(out, null, 2));
    } else if (out.dryRun) {
      console.log(`DSAF_FIX v${FIX_VERSION} (DRY-RUN): beforeFloor=${out.beforeFloor} plannedFiles=${out.filesPlanned} plannedPatches=${out.patchesPlanned} protectedSkipped=${out.protectedSkipped.length}`);
      for (const f of out.files) {
        console.log(`  ${f.rel} (${f.patchCount} patch(es))`);
        for (const p of f.patches) console.log(`    - L${p.line} [${p.ruleId}] ${p.summary}`);
      }
    } else {
      console.log(`DSAF_FIX v${FIX_VERSION} (APPLIED): beforeFloor=${out.beforeFloor} afterFloor=${out.afterFloor} filesModified=${out.filesModified} patchesApplied=${out.patchesApplied}`);
    }
    exitAfterStdoutFlush(out.dryRun || out.afterFloor === 0 ? 0 : 1);
  } catch (err) {
    console.error(`ERROR: ${err.message || err}`);
    process.exit(1);
  }
}
