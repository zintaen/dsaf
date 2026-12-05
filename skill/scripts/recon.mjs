#!/usr/bin/env node
/**
 * DSAF v0.9.6 — Step 0 Read-Only Reconnaissance Scanner (zero external deps).
 * Scans a local repository or records a URL stub strictly read-only to classify
 * target topology (Mode S / C / P), Surface Mode (Persuade / Operate / Read /
 * Experience), tech stack, cloud-isolation risks (T2-Mock), and Step 0 defaults.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertWritableOutputFile, isDirectCliEntry, stripCommentsPreservingLines } from "./ci-report.mjs";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "storybook-static",
  "_audit",
  "_vendor",
  "src-tauri",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".vercel",
  ".vercel-static",
  ".storybook-public",
  "coverage",
  "playwright-report",
  "test-results",
  "audit-output",
  "dsaf-audit-output",
  "draft",
  "__pycache__",
  ".venv",
]);

function safeReadText(filePath, maxBytes = 250_000) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function safeReadJson(filePath) {
  const txt = safeReadText(filePath);
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

export function hasDesignTokenEvidence(raw) {
  if (!raw || typeof raw !== "string") return { dtcg: false, valid: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { dtcg: false, valid: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { dtcg: false, valid: false };
  if (
    (typeof parsed.short_name === "string" || typeof parsed.start_url === "string") &&
    (Array.isArray(parsed.icons) || typeof parsed.theme_color === "string" || typeof parsed.background_color === "string")
  ) {
    return { dtcg: false, valid: false };
  }
  const hasObjProps =
    Object.prototype.hasOwnProperty.call(parsed, "properties") &&
    parsed.properties &&
    typeof parsed.properties === "object" &&
    !Array.isArray(parsed.properties);
  const isJsonSchemaDoc =
    (typeof parsed.$schema === "string" && /json-schema\.org/i.test(parsed.$schema)) ||
    (hasObjProps &&
      (Object.prototype.hasOwnProperty.call(parsed, "$defs") ||
        Object.prototype.hasOwnProperty.call(parsed, "definitions") ||
        (Object.prototype.hasOwnProperty.call(parsed, "$schema") &&
          (parsed.type === "object" ||
            Array.isArray(parsed.required) ||
            Object.prototype.hasOwnProperty.call(parsed, "additionalProperties") ||
            Object.prototype.hasOwnProperty.call(parsed, "$id") ||
            Object.prototype.hasOwnProperty.call(parsed, "title")))));
  if (isJsonSchemaDoc) return { dtcg: false, valid: false };
  const isDtcgTree = (node, depth = 0, inheritedType = null) => {
    if (!node || typeof node !== "object" || Array.isArray(node) || depth > 20) return false;
    const curType = typeof node.$type === "string" && node.$type.trim() ? node.$type.trim() : inheritedType;
    if (Object.prototype.hasOwnProperty.call(node, "$value")) return true;
    if (typeof node.$extends === "string" && /^(?:\{[^{}]*[^\s{}][^{}]*\}|#\/\S.*)$/.test(node.$extends.trim())) return true;
    if (typeof node.$ref === "string" && node.$ref.trim().startsWith("#/") && curType) return true;
    const extObj = node.$extensions;
    if (extObj && typeof extObj === "object" && !Array.isArray(extObj)) {
      let modeMap = null;
      for (const mk of ["mode", "modes", "com.figma.mode", "com.figma.modes", "org.designtokens.mode"]) {
        const cand = extObj[mk];
        if (cand && typeof cand === "object" && !Array.isArray(cand)) {
          modeMap = cand;
          break;
        }
      }
      if (modeMap) {
        const modeKeys = Object.keys(modeMap);
        if (modeKeys.length > 0 && (Boolean(curType) || modeKeys.some((mk) => /^(?:light|dark|default|high-contrast)$/i.test(mk)))) {
          return true;
        }
      }
    }
    return Object.entries(node).some(
      ([k, v]) => (!k.startsWith("$") || k === "$root") && k !== "extensions" && v && typeof v === "object" && isDtcgTree(v, depth + 1, curType)
    );
  };
  if (isDtcgTree(parsed)) return { dtcg: true, valid: true };
  const NON_DESIGN_PARENT_RE =
    /(?:^|[_-])(?:session|auth|oauth|jwt|csrf|access|refresh|bearer|cookie|cache|ttl|expir(?:y|es|ation)|timeout|retr(?:y|ies)|backoff|delay|interval|limit|quota|port|host|rate[-_]?limit|pagination|cursor|token[-_]?config|api|secret|credential)(?:$|[_-])/i;
  const DOMAIN_KEY_RE =
    /(?:^|[_-])(?:colors?|palettes?|surface|background|foreground|brand|accent|spacing|space|font|fonts|typography|radius|radii|shadows?|elevation|borders?|primitives?|semantics?|breakpoints?|z[-_]?index|motion|duration|easing)(?:$|[_-])/i;
  const COLOR_VAL_RE =
    /^(?:#(?:[0-9a-f]{3,8})|(?:rgba?|hsla?|oklch|oklab|lch|lab|hwb|color)\([^)]*\))$/i;
  const DIM_VAL_RE = /^-?\d+(?:\.\d+)?(?:px|rem|em|ms)$/i;
  const SHORT_DURATION_S_RE = /^0*(?:\d(?:\.\d+)?|10(?:\.0+)?)s$/i;
  const isDesignValStr = (rawV, allowDim = false) => {
    const tv = rawV.trim();
    return COLOR_VAL_RE.test(tv) || (allowDim && (DIM_VAL_RE.test(tv) || SHORT_DURATION_S_RE.test(tv)));
  };
  const STRICT_DESIGN_TYPE_RE =
    /^(?:color|dimension|spacing|sizing|border-?radius|border-?width|font-?family|font-?weight|font-?size|line-?height|letter-?spacing|cubic-?bezier|shadow|box-shadow|border|typography|transition|gradient)$/i;
  const GENERIC_TOKEN_TYPE_RE = /^(?:number|duration|opacity|other)$/i;
  const DOTTED_ALIAS_RE = /^\{[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+\}$/;
  const hasTopLevelGroup = (rootKey) => Object.prototype.hasOwnProperty.call(parsed, rootKey);
  let visits = 0;
  const walk = (node, inDomain) => {
    if (!node || typeof node !== "object" || visits > 1000) return false;
    visits++;
    if (Array.isArray(node)) return false;
    if (Object.prototype.hasOwnProperty.call(node, "value")) {
      const v = node.value;
      const tp = typeof node.type === "string" ? node.type.trim() : "";
      if (tp && STRICT_DESIGN_TYPE_RE.test(tp)) return true;
      if (tp && GENERIC_TOKEN_TYPE_RE.test(tp) && inDomain) return true;
      if (typeof v === "string") {
        const tv = v.trim();
        if (isDesignValStr(tv, inDomain)) return true;
        if (DOTTED_ALIAS_RE.test(tv)) {
          const firstSeg = tv.slice(1, tv.indexOf("."));
          if (inDomain || hasTopLevelGroup(firstSeg)) return true;
        }
      }
      if (typeof v === "number" && Number.isFinite(v) && inDomain) return true;
    }
    for (const [k, v] of Object.entries(node)) {
      const normKey = k.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2").replace(/([a-z0-9])([A-Z])/g, "$1-$2");
      if (NON_DESIGN_PARENT_RE.test(normKey)) continue;
      const nextDomain = inDomain || DOMAIN_KEY_RE.test(normKey);
      if (nextDomain && typeof v === "string" && isDesignValStr(v, true)) return true;
      if (v && typeof v === "object" && walk(v, nextDomain)) return true;
    }
    return false;
  };
  return { dtcg: false, valid: walk(parsed, false) };
}

/**
 * Breadth-first directory traversal prioritizing shallow config, token, package,
 * and source entrypoints before deep fixture/audit/cache trees hit maxFiles.
 */
function collectFiles(rootDir, maxFiles = 3500) {
  const files = [];
  const ciFs = process.platform === "darwin" || process.platform === "win32";
  const safeReal = (p) => (realpathSync.native || realpathSync)(p);
  let rootReal = resolve(rootDir);
  try {
    rootReal = safeReal(rootDir);
  } catch {}
  const queue = [{ full: rootDir, real: rootReal }];
  const symQueue = [];
  const normCmp = (p) => (ciFs ? p.toLowerCase() : p);
  const isWithinRoot = (candReal) => {
    const r = relative(normCmp(rootReal), normCmp(candReal));
    return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
  };
  const isExcludedRelPath = (relPosix, targetIsDir, { isSymlinkTarget = false } = {}) => {
    if (!relPosix) return false;
    if (/(^|\/)(ios\/App\/App\/public|android\/app\/src\/main\/assets\/public)(\/|$)/i.test(relPosix)) return true;
    const segs = relPosix.split("/").filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (SKIP_DIRS.has(seg)) return true;
      const segIsDir = i < segs.length - 1 || targetIsDir;
      if (segIsDir && seg.startsWith(".") && seg !== ".storybook") {
        if (isSymlinkTarget && (seg === ".pnpm-store" || seg === ".pnpm")) continue;
        return true;
      }
    }
    return false;
  };
  const visitedDirs = new Set([normCmp(rootReal)]);
  const visitedFiles = new Set();
  const symFiles = [];
  while ((queue.length > 0 || symQueue.length > 0) && files.length < maxFiles) {
    let dir;
    let dirReal;
    if (queue.length > 0) {
      ({ full: dir, real: dirReal } = queue.shift());
    } else {
      const symItem = symQueue.shift();
      if (visitedDirs.has(symItem.realKey)) continue;
      visitedDirs.add(symItem.realKey);
      dir = symItem.full;
      dirReal = symItem.real;
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    const subDirs = [];
    const symSubDirs = [];
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const isSym = entry.isSymbolicLink();
      let isFile = entry.isFile();
      let isDir = entry.isDirectory();
      let symReal = null;
      if (isSym) {
        try {
          symReal = safeReal(full);
          if (!isWithinRoot(symReal)) continue;
          const st = statSync(full);
          isFile = st.isFile();
          isDir = st.isDirectory();
          const realRel = relative(rootReal, symReal).replace(/\\/g, "/");
          if (isExcludedRelPath(realRel, isDir, { isSymlinkTarget: true })) continue;
        } catch {
          continue;
        }
      }
      if (isDir && entry.name.startsWith(".") && entry.name !== ".storybook") continue;
      const rel = relative(rootDir, full).replace(/\\/g, "/");
      if (isExcludedRelPath(rel, isDir)) continue;
      if (isFile) {
        if (isSym) {
          symFiles.push({ full, realKey: normCmp(symReal) });
        } else {
          visitedFiles.add(normCmp(join(dirReal, entry.name)));
          files.push(full);
        }
      } else if (isDir) {
        let real;
        let realKey;
        try {
          real = symReal || safeReal(full);
          if (!isWithinRoot(real)) continue;
          realKey = normCmp(real);
          if (visitedDirs.has(realKey)) continue;
        } catch {
          continue;
        }
        if (isSym) {
          symSubDirs.push({ full, real, realKey });
        } else {
          visitedDirs.add(realKey);
          subDirs.push({ full, real });
        }
      }
    }
    for (const sub of subDirs) queue.push(sub);
    for (const subSym of symSubDirs) symQueue.push(subSym);
  }
  for (const sf of symFiles) {
    if (files.length >= maxFiles) break;
    if (visitedFiles.has(sf.realKey)) continue;
    visitedFiles.add(sf.realKey);
    files.push(sf.full);
  }
  return files;
}

/**
 * Inspect .env* filenames read-only for key names ONLY (never expose secret values!).
 */
function inspectEnvKeysOnly(rootDir, relFiles) {
  const cloudKeyRe = /(SUPABASE|FIREBASE|AWS_|POSTGRES|DATABASE_URL|MONGO|DYNAMO|STRIPE|CLERK|AUTH0|APPWRITE|CONVEX)/i;
  const detectedKeys = new Set();
  const envFiles = [];
  for (const rel of relFiles) {
    const base = rel.split("/").pop() || "";
    if (!base.startsWith(".env")) continue;
    envFiles.push(rel);
    const txt = safeReadText(join(rootDir, rel), 64_000);
    if (!txt) continue;
    for (const line of txt.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
      if (m && cloudKeyRe.test(m[1])) detectedKeys.add(m[1]);
    }
  }
  return { envFiles, cloudKeys: [...detectedKeys].sort() };
}

/**
 * Classify dominant Surface Mode:
 * - "read": docs, articles, changelogs, markdown-heavy knowledge bases
 * - "experience": 3D/canvas/gallery/portfolio showcases
 * - "operate": dashboards, tables, admins, editors, settings, workspaces
 * - "persuade": marketing, landing, pricing, product homepages
 */
export function detectSurfaceMode(input) {
  const src = input && typeof input === "object" ? input : {};
  const relFiles = Array.isArray(src.relFiles) ? src.relFiles : [];
  const deps =
    src.deps != null && typeof src.deps !== "string" && typeof src.deps[Symbol.iterator] === "function"
      ? src.deps
      : [];
  const appRoutes = Array.isArray(src.appRoutes) ? src.appRoutes : [];
  const componentFiles = Array.isArray(src.componentFiles) ? src.componentFiles : [];
  const isDesignSystem = Boolean(src.isDesignSystem);
  const depSet = new Set([...deps].map((d) => String(d).toLowerCase()));
  const docsDeps = ["docusaurus", "@docusaurus/core", "vitepress", "nextra", "fumadocs-core", "mintlify", "@astrojs/starlight"];
  const docsHits = relFiles.filter((r) => /(^|\/)(docs?|guides?|blog|articles?|reference|changelog)\//i.test(r)).length;
  const routeText = appRoutes.join("\n");
  const allText = relFiles.join("\n");

  const expDeps = ["three", "@react-three/fiber", "pixi.js", "p5", "ogl"];
  if (expDeps.some((d) => depSet.has(d))) {
    return { surfaceMode: "experience", surfaceModeRationale: "Canvas/WebGL/3D rendering dependency detected." };
  }

  const operateDeps = [
    "@tanstack/react-table",
    "@tanstack/react-query",
    "zustand",
    "@reduxjs/toolkit",
    "redux",
    "ag-grid-community",
    "recharts",
    "@tauri-apps/api",
    "@tauri-apps/cli",
    "electron",
    "@capacitor/core",
  ];
  const normSeg = (s) =>
    String(s || "")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .toLowerCase();
  const interactiveComponentHits = componentFiles.filter((f) =>
    /(?:^|[/_.-])(modal|dialog|sidebar|drawer|panel|editor|table|ledger|settings|composer|workspace|picker|form|filter|toolbar)(?:$|[/_.-])/i.test(
      normSeg(f)
    )
  ).length;

  if (
    isDesignSystem ||
    docsDeps.some((d) => depSet.has(d)) ||
    (appRoutes.length >= 2 &&
      appRoutes.filter((r) => /(?:^|[/_.-])(docs?|guides?|blog|articles?|changelog)(?:$|[/_.-])/i.test(normSeg(r))).length / appRoutes.length >= 0.5)
  ) {
    return {
      surfaceMode: "read",
      surfaceModeRationale: isDesignSystem
        ? "Design system / component documentation surface detected."
        : "Documentation/reading framework or docs-heavy route structure detected.",
    };
  }

  if (
    operateDeps.some((d) => depSet.has(d)) ||
    appRoutes.some((r) =>
      /(?:^|[/_.-])(dashboard|admin|settings|workspace|console|editor|billing|account|analytics|inbox|tables?)(?:$|[/_.-])/i.test(
        normSeg(r)
      )
    ) ||
    interactiveComponentHits >= 3
  ) {
    return { surfaceMode: "operate", surfaceModeRationale: "Interactive workspace, desktop/mobile app shell, table, or multi-panel UI signals detected." };
  }

  if (docsHits >= 5 && componentFiles.length <= 2) {
    return {
      surfaceMode: "read",
      surfaceModeRationale: "Documentation/reading framework or docs-heavy route structure detected.",
    };
  }

  const nonAssetFiles = relFiles.filter((r) => !/(^|\/)(?:images?|img|assets?|media|icons?)\//i.test(r));
  const hasExperienceDir = nonAssetFiles.some((r) => /(^|\/)(?:portfolio|gallery|showcase|exhibition)\//i.test(r));
  const hasExperienceFile = nonAssetFiles.some(
    (r) =>
      /\.(?:tsx|jsx|ts|js|vue|svelte|astro|html|mdx?)$/i.test(r) &&
      /(^|\/)(?:portfolio|gallery|showcase|exhibition)\b/i.test(r)
  );
  if (!isDesignSystem && (hasExperienceDir || hasExperienceFile)) {
    return { surfaceMode: "experience", surfaceModeRationale: "Gallery/portfolio/showcase experience signals detected." };
  }

  return { surfaceMode: "persuade", surfaceModeRationale: "Defaulted to conversion/product presentation surface (landing/marketing/site)." };
}

export function parsePnpmWorkspaceGlobs(yamlText) {
  if (!yamlText || typeof yamlText !== "string") return [];
  const parseScalar = (rawVal) => {
    const t = String(rawVal || "").trim();
    if (!t) return "";
    if (t[0] === "'") {
      let val = "";
      for (let i = 1; i < t.length; i++) {
        if (t[i] === "'" && t[i + 1] === "'") {
          val += "'";
          i++;
          continue;
        }
        if (t[i] === "'") return val.trim();
        val += t[i];
      }
      return val.trim();
    }
    if (t[0] === '"') {
      let val = "";
      for (let i = 1; i < t.length; i++) {
        if (t[i] === "\\" && i + 1 < t.length) {
          val += t[i + 1];
          i++;
          continue;
        }
        if (t[i] === '"') return val.trim();
        val += t[i];
      }
      return val.trim();
    }
    if (t.startsWith("#")) return "";
    return t.replace(/\s+#.*$/, "").trim();
  };
  const extractFlowItems = (flowBody) => {
    const items = [];
    let q = null;
    let start = 0;
    let stop = false;
    for (let i = 0; i < flowBody.length; i++) {
      const ch = flowBody[i];
      if (q) {
        if (q === "'" && ch === "'" && flowBody[i + 1] === "'") {
          i++;
          continue;
        }
        if (q === '"' && ch === "\\" && i + 1 < flowBody.length) {
          i++;
          continue;
        }
        if (ch === q) q = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        continue;
      }
      if (ch === "#" && (i === 0 || /\s/.test(flowBody[i - 1]))) {
        const piece = parseScalar(flowBody.slice(start, i));
        if (piece) items.push(piece);
        start = flowBody.length;
        break;
      }
      if (ch === ",") {
        const piece = parseScalar(flowBody.slice(start, i));
        if (piece) items.push(piece);
        start = i + 1;
        continue;
      }
      if (ch === "]") {
        const piece = parseScalar(flowBody.slice(start, i));
        if (piece) items.push(piece);
        stop = true;
        break;
      }
    }
    if (!stop && start < flowBody.length) {
      const piece = parseScalar(flowBody.slice(start));
      if (piece) items.push(piece);
    }
    return { items, closed: stop };
  };

  const lines = yamlText.replace(/^\uFEFF/, "").split(/\r?\n/);
  const globs = [];
  let inPackages = false;
  let packagesIndent = 0;
  let inFlowSeq = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    if (trimmed === "...") {
      if (inPackages) break;
      continue;
    }
    if (inFlowSeq) {
      const { items, closed } = extractFlowItems(trimmed);
      globs.push(...items);
      if (closed) {
        inFlowSeq = false;
        inPackages = false;
        break;
      }
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    if (!inPackages) {
      if (indent === 0) {
        const pkgM = /^(?:packages|"packages"|'packages')\s*:(.*)$/.exec(trimmed);
        if (pkgM) {
          inPackages = true;
          packagesIndent = 0;
          const after = pkgM[1].trim();
          if (after.startsWith("[")) {
            const { items, closed } = extractFlowItems(after.slice(1));
            globs.push(...items);
            if (closed) break;
            inFlowSeq = true;
          }
        }
      }
      continue;
    }
    if (indent <= packagesIndent && !trimmed.startsWith("-")) {
      break;
    }
    if (indent > packagesIndent && globs.length === 0 && trimmed.startsWith("[")) {
      const { items, closed } = extractFlowItems(trimmed.slice(1));
      globs.push(...items);
      if (closed) break;
      inFlowSeq = true;
      continue;
    }
    if (/^-(?:\s+|$)/.test(trimmed)) {
      const itemText = parseScalar(trimmed.slice(1));
      if (itemText) globs.push(itemText);
    } else if (indent > packagesIndent && /^[A-Za-z0-9_.-]+\s*:/.test(trimmed)) {
      break;
    }
  }
  return globs;
}

export function analyzeDirectory(inputDir) {
  const root = resolve(inputDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`Target directory does not exist: ${root}`);
  }

  const allFiles = collectFiles(root);
  const relFiles = allFiles.map((f) => relative(root, f).replace(/\\/g, "/"));

  const rootPkg = relFiles.includes("package.json") ? safeReadJson(join(root, "package.json")) : null;
  const pkgWsGlobs = Array.isArray(rootPkg?.workspaces)
    ? rootPkg.workspaces
    : Array.isArray(rootPkg?.workspaces?.packages)
    ? rootPkg.workspaces.packages
    : [];
  const pnpmWsFile = relFiles.includes("pnpm-workspace.yaml")
    ? "pnpm-workspace.yaml"
    : relFiles.includes("pnpm-workspace.yml")
    ? "pnpm-workspace.yml"
    : null;
  const pnpmWsGlobs = pnpmWsFile ? parsePnpmWorkspaceGlobs(safeReadText(join(root, pnpmWsFile))) : [];
  const wsGlobs = pnpmWsGlobs.length > 0 ? pnpmWsGlobs : pkgWsGlobs;
  const expandWorkspaceBraces = (pat, maxOut = 64) => {
    const s = String(pat || "");
    const step = (str) => {
      let i = 0;
      while (i < str.length) {
        if (str[i] === "\\" && i + 1 < str.length) {
          i += 2;
          continue;
        }
        if (str[i] === "{") {
          let depth = 1;
          let j = i + 1;
          const parts = [];
          let curStart = i + 1;
          let hasTopComma = false;
          while (j < str.length && depth > 0) {
            const c = str[j];
            if (c === "\\" && j + 1 < str.length) {
              j += 2;
              continue;
            }
            if (c === "{") depth++;
            else if (c === "}") {
              depth--;
              if (depth === 0) {
                parts.push(str.slice(curStart, j));
                break;
              }
            } else if (c === "," && depth === 1) {
              hasTopComma = true;
              parts.push(str.slice(curStart, j));
              curStart = j + 1;
            }
            j++;
          }
          if (depth === 0 && hasTopComma) {
            const prefix = str.slice(0, i);
            const suffix = str.slice(j + 1);
            const expanded = [];
            for (const p of parts) {
              const combined = `${prefix}${p}${suffix}`.replace(/\/{2,}/g, "/");
              for (const sub of step(combined)) {
                expanded.push(sub);
                if (expanded.length >= maxOut) return expanded;
              }
            }
            return expanded;
          }
        }
        i++;
      }
      return [str];
    };
    return step(s);
  };
  const globToPkgRe = (pat) => {
    const clean = String(pat || "")
      .replace(/^\.\//, "")
      .replace(/\/package\.json$/, "")
      .replace(/\/+$/, "");
    if (!clean) return null;
    if (clean === "**") return /^(?:.*\/)?package\.json$/;
    const esc = clean
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/^\\\*\\\*\/(?:\\\*\\\*\/)*/g, "(?:[^/]+/)*")
      .replace(/(?:\/\\\*\\\*)+$/g, "(?:/[^/]+)*")
      .replace(/(?:\/\\\*\\\*)+\//g, "/(?:[^/]+/)*")
      .replace(/\\\*\\\*/g, ".*")
      .replace(/\\\*/g, "[^/]*");
    return new RegExp(`^${esc}/package\\.json$`);
  };
  const positiveWs = wsGlobs.filter((g) => g && !String(g).trim().startsWith("!"));
  const negativeWs = wsGlobs.filter((g) => g && String(g).trim().startsWith("!"));
  const pkgPaths = new Set(
    positiveWs.length > 0
      ? relFiles.filter((r) => r === "package.json")
      : relFiles.filter(
          (r) => r === "package.json" || /^[^/]+\/package\.json$/.test(r) || /^(apps|packages|libs|modules|sites|web|workspaces)\/[^/]+\/package\.json$/.test(r)
        )
  );
  for (const rawGlob of [...positiveWs, ...negativeWs]) {
    const gStr = String(rawGlob || "").trim();
    if (!gStr) continue;
    const isNeg = gStr.startsWith("!");
    for (const expandedPat of expandWorkspaceBraces(isNeg ? gStr.slice(1) : gStr)) {
      const wsRe = globToPkgRe(expandedPat);
      if (!wsRe) continue;
      for (const r of relFiles) {
        if (!wsRe.test(r)) continue;
        if (isNeg) {
          if (r !== "package.json") pkgPaths.delete(r);
        } else {
          pkgPaths.add(r);
        }
      }
    }
  }
  const pkgInfos = [...pkgPaths].sort().map((r) => ({ rel: r, data: safeReadJson(join(root, r)) })).filter((p) => p.data);

  const deps = new Set();
  const runtimeDeps = new Set();
  const workspacePackageNames = new Set();
  let hasExportsOrMain = false;
  let hasDevAppScripts = false;
  let rootKeywordsDesignSystem = false;
  for (const { data } of pkgInfos) {
    if (typeof data.name === "string" && data.name.trim()) {
      workspacePackageNames.add(data.name.trim().toLowerCase());
    }
  }
  const pkgScriptsList = [];
  for (const { rel, data } of pkgInfos) {
    for (const k of Object.keys(data.dependencies || {})) {
      const lk = k.toLowerCase();
      if (!workspacePackageNames.has(lk)) runtimeDeps.add(lk);
    }
    for (const bucket of [data.dependencies, data.devDependencies, data.peerDependencies]) {
      if (bucket && typeof bucket === "object") {
        for (const k of Object.keys(bucket)) {
          const lk = k.toLowerCase();
          if (!workspacePackageNames.has(lk)) deps.add(lk);
        }
      }
    }
    if (rel === "package.json" || /^(?:packages|libs|modules)\/[^/]+\/package\.json$/i.test(rel)) {
      if (Array.isArray(data.keywords) && data.keywords.some((kw) => /design[-_\s]?system|design[-_\s]?tokens/i.test(String(kw)))) {
        rootKeywordsDesignSystem = true;
      }
      if (data.exports || data.main || data.module || rootKeywordsDesignSystem) {
        hasExportsOrMain = true;
      }
    }
    if (data.scripts && typeof data.scripts === "object") {
      pkgScriptsList.push(Object.keys(data.scripts).join(" "));
    }
  }
  const hasAppRunnerDep =
    deps.has("vite") ||
    deps.has("astro") ||
    deps.has("@sveltejs/kit") ||
    runtimeDeps.has("next") ||
    deps.has("nuxt") ||
    runtimeDeps.has("react-router");
  if (hasAppRunnerDep && pkgScriptsList.some((sc) => /\b(dev|start|preview|serve)\b/i.test(sc))) {
    hasDevAppScripts = true;
  }

  const AUTH_OR_TEST_TOKEN_RE = /(\.test\.|\.spec\.|__tests__\/|(^|\/)(?:tests?|fixtures|__fixtures__)\/|\[[^\]]+\]|(^|\/)route\.(ts|js|tsx|jsx)$|(?:^|[/_.-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)[/_.-]?token|(?:^|\/)(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer)\/.+\.json$)/i;
  const TEST_OR_AUTH_UI_RE = /(\.test\.|\.spec\.|__tests__\/|(^|\/)(?:tests?|fixtures|__fixtures__)\/|(?:^|[/_.-])(?:auth|oauth|oa|jwt|csrf|session|access|refresh|api|secret|bearer|snooze|reset|verify|invite)[/_.-]?token)/i;
  const stories = relFiles.filter((r) => /\.stories\.(tsx|jsx|ts|js|mdx)$/.test(r) || /(^|\/)\.storybook\//.test(r));
  const rootBaseName = basename(resolve(root));
  const isTokenRootDir = /^(?:tokens|design-tokens)$/i.test(rootBaseName);
  const isThemeOrTokenRootDir = /^(?:theme|themes|tokens|design-tokens)$/i.test(rootBaseName);
  const candidateTokenJsonFiles = relFiles.filter(
    (r) =>
      !AUTH_OR_TEST_TOKEN_RE.test(r) &&
      !/(^|\/)(?:tests?|fixtures|__fixtures__)\//i.test(r) &&
      (/\.tokens\.json$/i.test(r) ||
        /(?:^|[/_.-])tokens?(?:[._-][^/]*)?\.json$/i.test(r) ||
        (isTokenRootDir && /\.json$/i.test(r)) ||
        /(^|\/)(?:tokens|design-tokens)\/(?:.+\/)?[^/]+\.json$/i.test(r)) &&
      !/(?:^|\/)(?:package|tsconfig[^/]*|.*schema.*|meta)\.json$/i.test(r)
  );
  const tokenJsonFiles = [];
  let hasDtcgTokens = false;
  for (const tf of candidateTokenJsonFiles.slice(0, 30)) {
    const raw = safeReadText(join(root, tf), 250_000);
    const ev = hasDesignTokenEvidence(raw);
    if (ev.dtcg) {
      hasDtcgTokens = true;
      tokenJsonFiles.push(tf);
    } else if (ev.valid) {
      tokenJsonFiles.push(tf);
    }
  }

  const cssTokenFiles = relFiles.filter((r) => {
    if (AUTH_OR_TEST_TOKEN_RE.test(r)) return false;
    return (
      /(^|\/)(?:design[-_]?)?(?:tokens?|themes?|variables|palette)[^/]*\.(css|scss)$/i.test(r) ||
      (isThemeOrTokenRootDir &&
        (/^[^/]+\.(css|scss)$/i.test(r) || /^(?:index|tokens?|colors?|theme)\.(ts|js)$/i.test(r))) ||
      /(^|\/)(?:theme|themes|tokens|design-tokens)\/[^/]+\.(css|scss)$/i.test(r) ||
      /(^|\/)(?:theme|themes|tokens|design-tokens)\/(?:index|tokens?|colors?|theme)\.(ts|js)$/i.test(r)
    );
  });
  const figmaCodeConnect = relFiles.filter((r) => /\.figma(?:\.batch)?\.(ts|tsx|js|jsx)$/i.test(r) || r.endsWith("figma.config.json"));
  const componentFiles = relFiles.filter(
    (r) => !TEST_OR_AUTH_UI_RE.test(r) && !/\.stories\.(tsx|jsx|ts|js|mdx)$/i.test(r) && /(^|\/)(components?|primitives?|ui)\/.+\.(tsx|jsx|vue|svelte|astro)$/.test(r)
  );
  const appRoutes = relFiles.filter(
    (r) => !TEST_OR_AUTH_UI_RE.test(r) && !/\.stories\.(tsx|jsx|ts|js|mdx)$/i.test(r) && /(^|\/)(app|pages|routes|views|screens)\/.+\.(tsx|jsx|vue|svelte|astro|html)$/.test(r)
  );
  const rootHtml = relFiles.filter((r) => r === "index.html" || /^[^/]+\/index\.html$/.test(r));
  const styleFiles = relFiles.filter((r) => !TEST_OR_AUTH_UI_RE.test(r) && /\.(css|scss)$/i.test(r));
  const aiRuleFiles = relFiles.filter((r) => /(^|\/)(AGENTS\.md|CLAUDE\.md|DESIGN\.md|llms\.txt|\.cursorrules)$/i.test(r));
  const governanceFiles = relFiles.filter((r) => /(^|\/)(CHANGELOG\.md|RELEASE_NOTES\.md|CONTRIBUTING\.md|CODEOWNERS|rfcs?\/)/i.test(r));
  const testFiles = relFiles.filter((r) => /(\.test\.|\.spec\.|(^|\/)tests?\/|playwright)/i.test(r));

  let hasTailwindTheme = false;
  let cssCustomPropCount = 0;
  const prioritizedStyles = [
    ...cssTokenFiles.filter((r) => /\.(css|scss)$/i.test(r)),
    ...styleFiles.filter((r) => /(^|\/)(?:index|globals|app|main|styles|tokens?)\.(css|scss)$/i.test(r)),
    ...styleFiles,
  ];
  const seenStyles = new Set();
  for (const sf of prioritizedStyles) {
    if (seenStyles.has(sf)) continue;
    seenStyles.add(sf);
    if (seenStyles.size > 25) break;
    const txt = safeReadText(join(root, sf), 180_000);
    if (!txt) continue;
    const cleanTxt = stripCommentsPreservingLines(txt, { filePath: sf, allowJsx: false });
    const strippedTxt = cleanTxt.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""');
    if (/(?:^|[;}\s])@theme(?:\s+(?:inline|static|reference|default))*\s*\{/i.test(strippedTxt)) hasTailwindTheme = true;
    const varDefs = strippedTxt.match(/(?<![a-zA-Z0-9_.&-])--[a-zA-Z0-9_-]+\s*:(?!:)/g);
    if (varDefs) cssCustomPropCount += varDefs.length;
  }

  const dsDeps = [...deps].filter((d) =>
    /(design-system|\/design$|radix|reka-ui|bits-ui|base-ui|headlessui|ark-ui|chakra|mantine|antd|@mui\/material|primereact|shoelace|ariakit|react-aria|tamagui|nativewind)/.test(d)
  );
  const nonHeadlessDsDeps = dsDeps.filter(
    (d) =>
      !/^(?:radix-ui|radix-vue|reka-ui|bits-ui|react-aria-components|react-aria|ariakit|@(?:ariakit|base-ui(?:-components)?|radix-ui|headlessui|react-aria|ark-ui|floating-ui)\/)/i.test(
        d
      )
  );
  const hasShadcnMarkers =
    relFiles.some((r) => !TEST_OR_AUTH_UI_RE.test(r) && /(^|\/)components\.json$/i.test(r)) ||
    relFiles.some((r) => !TEST_OR_AUTH_UI_RE.test(r) && /(^|\/)components\/ui\/.+\.(tsx|jsx)$/.test(r));

  const envCheck = inspectEnvKeysOnly(root, relFiles);
  const cloudSdkDeps = [...runtimeDeps]
    .filter((d) =>
      /^(?:@supabase\/supabase-js|firebase|firebase-admin|@firebase\/firestore|convex|appwrite|mongodb|pg|prisma|@prisma\/client|@aws-sdk\/client-dynamodb)$/i.test(d)
    )
    .sort();
  const t2MockRequired = envCheck.cloudKeys.length > 0 || cloudSdkDeps.length > 0;

  // Determine Topology: Mode S vs Mode C vs Mode P
  let isAppLike = appRoutes.length > 0 || hasDevAppScripts || rootHtml.length > 0;
  if (runtimeDeps.has("next") || deps.has("astro") || deps.has("@sveltejs/kit") || deps.has("nuxt") || runtimeDeps.has("@capacitor/core")) {
    isAppLike = true;
  }

  const dsSignals =
    (stories.length >= 2 ? 2 : 0) +
    (hasDtcgTokens || tokenJsonFiles.length > 0 ? 2 : 0) +
    (hasExportsOrMain && componentFiles.length >= 3 ? 2 : 0) +
    (governanceFiles.length >= 2 ? 1 : 0) +
    (figmaCodeConnect.length > 0 ? 1 : 0) +
    (rootKeywordsDesignSystem ? 1 : 0);

  const consumptionSignals =
    dsDeps.length > 0 ||
    hasShadcnMarkers ||
    hasDtcgTokens ||
    tokenJsonFiles.length > 0 ||
    hasTailwindTheme ||
    (cssTokenFiles.length > 0 && cssCustomPropCount >= 12);

  let recommendedMode = "P";
  let topologyLabel = "Mode P — Product UX/UI (No Formal Design System)";
  if (dsSignals >= 4 && hasExportsOrMain && nonHeadlessDsDeps.length === 0) {
    recommendedMode = "S";
    topologyLabel = "Mode S — Design System Core";
  } else if (dsSignals >= 4 && !isAppLike && nonHeadlessDsDeps.length === 0) {
    recommendedMode = "S";
    topologyLabel = "Mode S — Design System Core";
  } else if (dsSignals >= 4 && stories.length >= 3 && !appRoutes.length && nonHeadlessDsDeps.length === 0) {
    recommendedMode = "S";
    topologyLabel = "Mode S — Design System Core";
  } else if (dsDeps.length > 0 || (isAppLike && (consumptionSignals || dsSignals >= 3))) {
    recommendedMode = "C";
    topologyLabel = "Mode C — Product-on-DS Conformance & Drift";
  }

  // Maturity heuristic (Step 0 hint, verified further in runtime)
  let maturity = "tier_2_baseline";
  if (recommendedMode === "S") {
    maturity = hasDtcgTokens && stories.length > 0 && governanceFiles.length > 0 && testFiles.length > 0 ? "tier_3_mature" : "tier_2_baseline";
  } else if (!consumptionSignals && styleFiles.length <= 2 && componentFiles.length <= 2) {
    maturity = "tier_1_crude";
  } else if (consumptionSignals && testFiles.length > 0 && aiRuleFiles.length > 0) {
    maturity = "tier_3_mature";
  }

  const stack = {
    frameworks: [...deps].filter((d) =>
      ["react", "react-dom", "next", "vue", "nuxt", "svelte", "@sveltejs/kit", "astro", "tailwindcss", "@tailwindcss/vite", "@tailwindcss/postcss", "@tailwindcss/cli", "@capacitor/core", "vite", "tauri", "@tauri-apps/api", "@tauri-apps/cli", "electron", "expo", "react-native"].includes(d)
    ),
    designSystemPackages: dsDeps,
    hasShadcnMarkers,
    hasTailwindTheme,
    hasDtcgTokens,
  };
  const { surfaceMode, surfaceModeRationale } = detectSurfaceMode({
    relFiles,
    deps,
    appRoutes,
    componentFiles,
    isDesignSystem: recommendedMode === "S",
  });

  return {
    schema: "dsaf-recon/1",
    generated: new Date().toISOString(),
    target: root,
    kind: "directory",
    filesScanned: allFiles.length,
    recommendedMode,
    topologyLabel,
    surfaceMode,
    surfaceModeRationale,
    estimatedMaturity: maturity,
    recommendedDataTier: t2MockRequired ? "T2 + T2-Mock" : "T2",
    t2MockRequired,
    cloudEnvKeysDetected: envCheck.cloudKeys,
    cloudSdkDeps,
    stack,
    counts: {
      packages: pkgInfos.length,
      components: componentFiles.length,
      appRoutes: appRoutes.length,
      stories: stories.length,
      tokenJsonFiles: tokenJsonFiles.length,
      cssTokenFiles: cssTokenFiles.length,
      cssCustomPropDefsSampled: cssCustomPropCount,
      figmaCodeConnect: figmaCodeConnect.length,
      styleFiles: styleFiles.length,
      testFiles: testFiles.length,
      aiRuleFiles: aiRuleFiles.length,
      governanceFiles: governanceFiles.length,
    },
    samples: {
      appRoutes: appRoutes.slice(0, 20),
      stories: stories.slice(0, 5),
      tokenFiles: [...tokenJsonFiles, ...cssTokenFiles].slice(0, 8),
      figmaCodeConnect: figmaCodeConnect.slice(0, 5),
      aiRuleFiles: aiRuleFiles.slice(0, 5),
      envFiles: envCheck.envFiles,
    },
  };
}

export function analyzeUrlTarget(targetUrl) {
  let hostname = "";
  let pathname = "/";
  let safeTarget = "";
  try {
    const parsedUrl = new URL(targetUrl);
    if ((parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") || !parsedUrl.hostname) {
      throw new Error("Unsupported protocol");
    }
    hostname = parsedUrl.hostname.toLowerCase();
    pathname = parsedUrl.pathname || "/";
    const safeUrl = new URL(parsedUrl.href);
    safeUrl.username = "";
    safeUrl.password = "";
    safeUrl.search = "";
    safeUrl.hash = "";
    safeTarget = safeUrl.href;
  } catch {
    throw new Error(`Invalid URL: ${sanitizeUrlForError(targetUrl)}`);
  }
  const cleanHost = hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const hostLabels = cleanHost.split(".");
  const nonTldLabels = hostLabels.length > 1 ? hostLabels.slice(0, -1) : hostLabels;
  const hostLabelSet = new Set(nonTldLabels);
  const urlPathSignal = `${cleanHost}${pathname}`;
  const isLocal =
    cleanHost === "localhost" ||
    cleanHost === "::1" ||
    cleanHost === "::" ||
    cleanHost === "::ffff:0:0" ||
    /^::ffff:0\.0\.0\.0$/i.test(cleanHost) ||
    /^127\./.test(cleanHost) ||
    /^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/i.test(cleanHost) ||
    /^::ffff:127\./i.test(cleanHost) ||
    cleanHost === "0.0.0.0" ||
    cleanHost.endsWith(".localhost") ||
    cleanHost.endsWith(".local");
  const isStaging = /(^|\.)(staging|dev|preview|qa|sandbox)\./.test(hostname);
  const isReadUrl =
    hostLabelSet.has("docs") ||
    /(?:^|[.-])storybook(?:$|[.-])/.test(cleanHost) ||
    /(?:^|\/)(?:docs|storybook)(?:$|\/)/i.test(pathname);
  const isOperateUrl =
    ["dashboard", "app", "console", "admin"].some((lbl) => hostLabelSet.has(lbl)) ||
    /(?:^|\/)(?:dashboard|app|console|admin)(?:$|\/)/i.test(pathname);
  return {
    schema: "dsaf-recon/1",
    generated: new Date().toISOString(),
    target: safeTarget,
    kind: "url",
    hostname,
    recommendedMode: /storybook/i.test(urlPathSignal) ? "S" : "P",
    topologyLabel: /storybook/i.test(urlPathSignal)
      ? "Mode S — Design System Storybook URL (inspect DOM to confirm)"
      : "Live URL (inspect rendered DOM/styles to distinguish Mode C vs Mode P)",
    surfaceMode: isReadUrl ? "read" : isOperateUrl ? "operate" : "persuade",
    surfaceModeRationale: "Preliminary hint from URL path; confirm from rendered UI.",
    recommendedDataTier: isLocal ? "T2 (confirm T2-Mock if remote cloud calls detected)" : isStaging ? "T1" : "T0",
    t2MockRequired: isLocal,
    note: "Pair URL recon with live Tier 0 Playwright/browser DOM inspection to verify themes, 375px clipping, and DS classes.",
  };
}

function runSelfTest() {
  const scratch = mkdtempSync(join(tmpdir(), "dsaf-recon-test-"));
  try {
    // 1. Mode S — Design System Core fixture
    const dirS = join(scratch, "ds-core");
    mkdirSync(join(dirS, "src/components"), { recursive: true });
    mkdirSync(join(dirS, ".storybook"), { recursive: true });
    writeFileSync(join(dirS, "package.json"), JSON.stringify({ name: "ui-kit", exports: { ".": "./dist/index.js" } }));
    writeFileSync(join(dirS, "tokens.tokens.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
    writeFileSync(join(dirS, "src/components/Button.tsx"), "export const Button = () => null;");
    writeFileSync(join(dirS, "src/components/Input.tsx"), "export const Input = () => null;");
    writeFileSync(join(dirS, "src/components/Card.tsx"), "export const Card = () => null;");
    writeFileSync(join(dirS, "src/components/Button.stories.tsx"), "export default { title: 'Button' };");
    writeFileSync(join(dirS, "src/components/Input.stories.tsx"), "export default { title: 'Input' };");
    writeFileSync(join(dirS, "CHANGELOG.md"), "# Changelog");
    writeFileSync(join(dirS, "CONTRIBUTING.md"), "# Contributing");
    const resS = analyzeDirectory(dirS);
    assert.equal(resS.recommendedMode, "S", `Expected Mode S, got ${resS.recommendedMode}`);

    // 2. Mode C — Product consuming a DS (even without src/pages dir) + cloud env detection
    const dirC = join(scratch, "app-conformance");
    mkdirSync(join(dirC, "src"), { recursive: true });
    writeFileSync(join(dirC, "package.json"), JSON.stringify({ name: "web-app", dependencies: { react: "^19.0.0", "@radix-ui/react-dialog": "^1.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(dirC, "src/App.tsx"), "export const App = () => null;");
    writeFileSync(join(dirC, ".env.local"), "VITE_SUPABASE_URL=https://example.supabase.co\n");
    const resC = analyzeDirectory(dirC);
    assert.equal(resC.recommendedMode, "C", `Expected Mode C, got ${resC.recommendedMode}`);
    assert.equal(resC.t2MockRequired, true, "Expected t2MockRequired on SUPABASE env key");
    assert.ok(!JSON.stringify(resC).includes("https://example.supabase.co"), "Must never expose env secret/URL values!");

    // 3. Mode P — Product without formal DS (even with local CSS :root variables >= 12)
    const dirP = join(scratch, "product-raw");
    mkdirSync(join(dirP, "src/pages"), { recursive: true });
    writeFileSync(join(dirP, "package.json"), JSON.stringify({ name: "mvp-app", dependencies: { react: "^19.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(dirP, "src/pages/Index.tsx"), "export const Index = () => null;");
    const localVars = Array.from({ length: 16 }, (_, idx) => `--local-v-${idx}: ${idx}px;`).join(" ");
    writeFileSync(join(dirP, "src/app.css"), `:root { ${localVars} } body { color: #222; }`);
    const resP = analyzeDirectory(dirP);
    assert.equal(resP.recommendedMode, "P", `Expected Mode P despite local CSS vars, got ${resP.recommendedMode}`);

    // 4. Dedicated token stylesheet triggers Mode C
    const dirCTok = join(scratch, "app-tokens-css");
    mkdirSync(join(dirCTok, "src/pages"), { recursive: true });
    writeFileSync(join(dirCTok, "package.json"), JSON.stringify({ name: "tok-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(dirCTok, "src/pages/App.tsx"), "export const App = () => null;");
    const tokVars = Array.from({ length: 14 }, (_, idx) => `--ds-tok-${idx}: #111;`).join(" ");
    writeFileSync(join(dirCTok, "src/tokens.css"), `:root { ${tokVars} }`);
    const resCTok = analyzeDirectory(dirCTok);
    assert.equal(resCTok.recommendedMode, "C", `Expected Mode C on dedicated tokens.css, got ${resCTok.recommendedMode}`);

    // 5. Auth/test/route tokens & hidden/mobile bundles must NOT falsely trigger Mode C
    const dirPAuth = join(scratch, "nextjs-auth-tokens");
    mkdirSync(join(dirPAuth, "lib"), { recursive: true });
    mkdirSync(join(dirPAuth, "app/lich/[token]"), { recursive: true });
    mkdirSync(join(dirPAuth, ".worktrees/old"), { recursive: true });
    mkdirSync(join(dirPAuth, "ios/App/App/public/assets"), { recursive: true });
    writeFileSync(join(dirPAuth, "package.json"), JSON.stringify({ name: "next-app", dependencies: { next: "^15.0.0", react: "^19.0.0" }, scripts: { dev: "next dev" } }));
    writeFileSync(join(dirPAuth, "lib/snooze_token.ts"), "export const sign = () => '';");
    writeFileSync(join(dirPAuth, "lib/theme_toggle.test.ts"), "export const t = 1;");
    writeFileSync(join(dirPAuth, "app/lich/[token]/route.ts"), "export async function GET() {}");
    writeFileSync(join(dirPAuth, "app/globals.css"), ":root { --bg: #fff; }");
    writeFileSync(join(dirPAuth, ".worktrees/old/tokens.css"), ":root { --ds: #000; }");
    writeFileSync(join(dirPAuth, "ios/App/App/public/assets/vendor-design.css"), ".x{color:#000}");
    const resPAuth = analyzeDirectory(dirPAuth);
    assert.equal(resPAuth.recommendedMode, "P", `Expected Mode P despite auth/route/hidden token paths, got ${resPAuth.recommendedMode}`);
    assert.equal(resPAuth.counts.cssTokenFiles, 0, "Auth/route/test token paths must not count as cssTokenFiles");

    // 6. Tailwind v4 @theme inline triggers Mode C
    const dirTw = join(scratch, "app-tw4");
    mkdirSync(join(dirTw, "src"), { recursive: true });
    writeFileSync(join(dirTw, "package.json"), JSON.stringify({ name: "tw4-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(dirTw, "src/App.tsx"), "export const App = () => null;");
    writeFileSync(join(dirTw, "src/index.css"), "@theme inline { --color-brand: #1d4ed8; }");
    const resTw = analyzeDirectory(dirTw);
    assert.equal(resTw.stack.hasTailwindTheme, true, "Must detect @theme inline");
    assert.equal(resTw.recommendedMode, "C", "Expected Mode C on Tailwind @theme inline");

    // 7. URL & Surface Mode classification + cloud SDK fallback
    assert.equal(analyzeUrlTarget("https://prod.example.com").recommendedDataTier, "T0");
    assert.match(analyzeUrlTarget("http://localhost:3000").recommendedDataTier, /^T2/);
    assert.equal(detectSurfaceMode({ deps: new Set(["vitepress"]) }).surfaceMode, "read");
    assert.equal(detectSurfaceMode({ isDesignSystem: true }).surfaceMode, "read");
    assert.equal(detectSurfaceMode({ deps: new Set(["@tauri-apps/api"]) }).surfaceMode, "operate");
    assert.equal(detectSurfaceMode({ appRoutes: ["src/pages/dashboard/index.tsx"] }).surfaceMode, "operate");
    assert.equal(detectSurfaceMode({ deps: new Set(["three"]), relFiles: ["src/gallery/Scene.tsx"] }).surfaceMode, "experience");
    assert.equal(detectSurfaceMode({ relFiles: ["index.html", "styles.css"] }).surfaceMode, "persuade");

    const dirSdk = join(scratch, "sdk-only-app");
    mkdirSync(join(dirSdk, "app"), { recursive: true });
    writeFileSync(join(dirSdk, "package.json"), JSON.stringify({ name: "sdk-app", dependencies: { next: "^16.0.0", react: "^19.0.0", "@supabase/supabase-js": "^2.0.0" } }));
    writeFileSync(join(dirSdk, "app/page.tsx"), "export default function Page() { return null; }");
    assert.equal(analyzeDirectory(dirSdk).t2MockRequired, true, "Must detect cloud BaaS SDK even without .env");

    // 8. Monorepo DS with packages/design/tokens/*.json + apps/site consuming workspace package must resolve Mode S
    const monoDs = join(scratch, "mono-ds");
    mkdirSync(join(monoDs, "packages/design/tokens"), { recursive: true });
    mkdirSync(join(monoDs, "packages/design/src/components"), { recursive: true });
    mkdirSync(join(monoDs, "apps/site/app"), { recursive: true });
    writeFileSync(join(monoDs, "package.json"), JSON.stringify({ name: "mono-root", private: true, workspaces: ["packages/*", "apps/*"] }));
    writeFileSync(join(monoDs, "packages/design/package.json"), JSON.stringify({ name: "@acme/design", exports: { ".": "./dist/index.js" }, dependencies: { "@base-ui/react": "^1.0.0" } }));
    writeFileSync(join(monoDs, "packages/design/tokens/color.json"), JSON.stringify({ light: { bg: { $type: "color", $value: "#F7F8FA" } } }));
    writeFileSync(join(monoDs, "packages/design/tokens/foundations.json"), JSON.stringify({ space: { s4: { $type: "dimension", $value: "16px" } } }));
    writeFileSync(join(monoDs, "packages/design/src/components/Button.stories.tsx"), "export default {};");
    writeFileSync(join(monoDs, "packages/design/src/components/Badge.stories.tsx"), "export default {};");
    writeFileSync(join(monoDs, "apps/site/package.json"), JSON.stringify({ name: "@acme/site", dependencies: { "@acme/design": "0.0.0", next: "^16.0.0" } }));
    writeFileSync(join(monoDs, "apps/site/app/page.tsx"), "export default function Home() { return null; }");
    const monoRes = analyzeDirectory(monoDs);
    assert.equal(monoRes.stack.hasDtcgTokens, true, "Must detect DTCG JSON under packages/*/tokens/");
    assert.equal(monoRes.recommendedMode, "S", "Monorepo DS with self-referencing site workspace must still classify as Mode S");

    // 9. Round 1 regressions: Vite devDependencies -> Mode C, radix-ui/ariakit -> Mode S, nested tokens, IPv6 local, surface priority
    const viteTw = join(scratch, "vite-tw");
    mkdirSync(join(viteTw, "src"), { recursive: true });
    writeFileSync(join(viteTw, "package.json"), JSON.stringify({ name: "vite-tw", dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^6.0.0", tailwindcss: "^4.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(viteTw, "src/App.tsx"), "export const App = () => null;");
    writeFileSync(join(viteTw, "src/index.css"), "@theme inline { --color-brand: #1d4ed8; }");
    assert.equal(analyzeDirectory(viteTw).recommendedMode, "C", "Vite in devDependencies + @theme inline must classify as Mode C");

    const radixDs = join(scratch, "radix-ds");
    mkdirSync(join(radixDs, "tokens/semantic"), { recursive: true });
    mkdirSync(join(radixDs, "src/components"), { recursive: true });
    writeFileSync(join(radixDs, "package.json"), JSON.stringify({ name: "radix-kit", exports: { ".": "./dist/index.js" }, dependencies: { "radix-ui": "^1.0.0" } }));
    writeFileSync(join(radixDs, "tokens/semantic/color.json"), JSON.stringify({ bg: { $type: "color", $value: "#ffffff" } }));
    writeFileSync(join(radixDs, "src/components/A.tsx"), "export const A=()=>null;");
    writeFileSync(join(radixDs, "src/components/B.tsx"), "export const B=()=>null;");
    writeFileSync(join(radixDs, "src/components/C.tsx"), "export const C=()=>null;");
    assert.equal(analyzeDirectory(radixDs).recommendedMode, "S", "Headless radix-ui DS must remain Mode S and discover nested tokens/semantic/color.json");

    assert.match(analyzeUrlTarget("http://[::1]:3000").recommendedDataTier, /^T2/);
    assert.equal(detectSurfaceMode({ deps: new Set(["VitePress"]), relFiles: ["docs/showcase.md"] }).surfaceMode, "read");

    // Round 2 regressions: multiline gallery detection, Storybook Mode S with dev script + unscoped react-aria, BEM --pseudo non-var
    assert.equal(
      detectSurfaceMode({ relFiles: ["index.html", "gallery/photo.jpg", "styles.css"] }).surfaceMode,
      "experience",
      "Root gallery/ dir on subsequent line must trigger experience mode"
    );
    const sbDs = join(scratch, "sb-only-ds");
    mkdirSync(join(sbDs, "src/components"), { recursive: true });
    writeFileSync(join(sbDs, "package.json"), JSON.stringify({ name: "sb-ds", dependencies: { "react-aria": "^3.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(sbDs, "src/components/A.stories.tsx"), "export default {};");
    writeFileSync(join(sbDs, "src/components/B.stories.tsx"), "export default {};");
    writeFileSync(join(sbDs, "src/components/C.stories.tsx"), "export default {};");
    writeFileSync(join(sbDs, "src/components/Chip.figma.tsx"), "export default {};");
    writeFileSync(join(sbDs, "CHANGELOG.md"), "# Changes");
    writeFileSync(join(sbDs, "CONTRIBUTING.md"), "# Contribute");
    assert.equal(analyzeDirectory(sbDs).recommendedMode, "S", "Storybook DS with react-aria + vite dev must classify Mode S");
    const bemP = join(scratch, "bem-app");
    mkdirSync(join(bemP, "src/pages"), { recursive: true });
    writeFileSync(join(bemP, "package.json"), JSON.stringify({ name: "bem-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(bemP, "src/pages/Home.tsx"), "export const Home = () => null;");
    const bemRules = Array.from({ length: 14 }, (_, idx) => `.btn--mod-${idx}:hover { opacity: 0.9; }`).join("\n");
    writeFileSync(join(bemP, "src/tokens.css"), `/* --c1: #000; --c2: #111; --c3: #222; */\n${bemRules}`);
    assert.equal(analyzeDirectory(bemP).recommendedMode, "P", "BEM modifiers and commented vars must not trigger cssCustomPropCount >= 12");

    // Round 3 regressions: SCSS &--primary modifier non-var, test/fixture token JSON exclusion, dsaf-audit-output skip
    const r3P = join(scratch, "r3-app");
    mkdirSync(join(r3P, "src/__tests__"), { recursive: true });
    mkdirSync(join(r3P, "dsaf-audit-output"), { recursive: true });
    writeFileSync(join(r3P, "package.json"), JSON.stringify({ name: "r3-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r3P, "src/App.tsx"), "export const App = () => null;");
    writeFileSync(join(r3P, "src/__tests__/tokens.mock.json"), JSON.stringify({ access: "abc" }));
    writeFileSync(join(r3P, "dsaf-audit-output/tokens.json"), JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } }));
    const scssNest = Array.from({ length: 14 }, (_, idx) => `.btn { &--mod-${idx}:hover { opacity: 0.9; } }`).join("\n");
    writeFileSync(join(r3P, "src/styles.scss"), scssNest);
    const r3Recon = analyzeDirectory(r3P);
    assert.equal(r3Recon.recommendedMode, "P", "Test token mocks, dsaf-audit-output, and &--mod SCSS modifiers must not push Mode P to Mode C");
    assert.equal(r3Recon.counts.tokenJsonFiles, 0);

    // Round 4 regressions: root tests/ and fixtures/ tokens/tests exclusion, apple.com domain boundary
    const r4Dir = join(scratch, "r4-root-tests");
    mkdirSync(join(r4Dir, "src/pages"), { recursive: true });
    mkdirSync(join(r4Dir, "tests"), { recursive: true });
    mkdirSync(join(r4Dir, "fixtures"), { recursive: true });
    writeFileSync(join(r4Dir, "package.json"), JSON.stringify({ name: "r4-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r4Dir, "src/pages/Home.tsx"), "export const Home = () => null;");
    writeFileSync(join(r4Dir, "tests/tokens.css"), ":root { --t: #000; }\n");
    writeFileSync(join(r4Dir, "tests/smoke.mjs"), "export const ok = true;\n");
    writeFileSync(join(r4Dir, "fixtures/tokens.css"), ":root { --f: #111; }\n");
    const r4Recon = analyzeDirectory(r4Dir);
    assert.equal(r4Recon.recommendedMode, "P", "Root tests/ and fixtures/ tokens must not push Mode P to Mode C");
    assert.equal(r4Recon.counts.cssTokenFiles, 0);
    assert.equal(r4Recon.counts.testFiles, 2, "Root tests/ files must be counted in testFiles");
    assert.equal(analyzeUrlTarget("https://apple.com").surfaceMode, "persuade", "apple.com must not match app surface rule");

    // Round 6 regressions: .app gTLD must not trigger operate surfaceMode; /dashboard & app.* still trigger operate
    assert.equal(analyzeUrlTarget("https://acme.vercel.app/").surfaceMode, "persuade");
    assert.equal(analyzeUrlTarget("https://linear.app").surfaceMode, "persuade");
    assert.equal(analyzeUrlTarget("https://app.acme.com/").surfaceMode, "operate");
    assert.equal(analyzeUrlTarget("https://acme.vercel.app/dashboard").surfaceMode, "operate");

    // Round 7 regressions: auth-token.css excluded from styleFiles, stories excluded from components/appRoutes,
    // operate surfaceMode prioritized over weak markdown count, URL query string excluded from storybook/docs detection
    const r7App = join(scratch, "r7-recon");
    mkdirSync(join(r7App, "docs"), { recursive: true });
    mkdirSync(join(r7App, "src/components"), { recursive: true });
    mkdirSync(join(r7App, "src/app/dashboard"), { recursive: true });
    writeFileSync(join(r7App, "package.json"), JSON.stringify({ name: "r7-app", dependencies: { react: "^19.0.0", vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    for (let i = 1; i <= 6; i++) writeFileSync(join(r7App, `docs/note-${i}.md`), `# Note ${i}`);
    writeFileSync(join(r7App, "src/app/dashboard/page.tsx"), "export default function Dash() { return null; }");
    writeFileSync(join(r7App, "src/components/Btn.tsx"), "export const Btn = () => null;");
    writeFileSync(join(r7App, "src/components/Btn.stories.tsx"), "export default {};");
    writeFileSync(join(r7App, "src/auth-token.css"), ":root { --tok: #fff; }\n");
    const r7Res = analyzeDirectory(r7App);
    assert.equal(r7Res.counts.styleFiles, 0, "auth-token.css must be excluded from styleFiles");
    assert.equal(r7Res.counts.components, 1, "Btn.stories.tsx must be excluded from componentFiles");
    assert.equal(r7Res.surfaceMode, "operate", "Operate dashboard route must beat weak docs markdown count");
    const r7Url = analyzeUrlTarget("https://app.example.com/?tab=docs&ref=storybook");
    assert.equal(r7Url.recommendedMode, "P");
    assert.equal(r7Url.surfaceMode, "operate");

    // Round 8 regression: dynamic [locale] routes, colocated components & stylesheets must NOT be dropped by AUTH_OR_TEST_TOKEN_RE
    const r8Dyn = join(scratch, "r8-dyn-routes");
    mkdirSync(join(r8Dyn, "app/[locale]/components"), { recursive: true });
    mkdirSync(join(r8Dyn, "app/api/auth/[token]"), { recursive: true });
    writeFileSync(join(r8Dyn, "package.json"), JSON.stringify({ name: "r8-dyn", dependencies: { next: "^16.0.0", react: "^19.0.0" }, scripts: { dev: "next dev" } }));
    writeFileSync(join(r8Dyn, "app/[locale]/page.tsx"), "export default function Page() { return null; }");
    writeFileSync(join(r8Dyn, "app/[locale]/components/Hero.tsx"), "export const Hero = () => null;");
    writeFileSync(join(r8Dyn, "app/[locale]/layout.css"), ".wrap { color: var(--fg); }\n");
    writeFileSync(join(r8Dyn, "app/api/auth/[token]/route.ts"), "export async function GET() { return null; }");
    writeFileSync(join(r8Dyn, "app/api/auth/[token]/tokens.json"), JSON.stringify({ secret: "abc" }));
    const r8Recon = analyzeDirectory(r8Dyn);
    assert.equal(r8Recon.counts.appRoutes, 2, "Dynamic [locale] route and colocated TSX under app/[locale]/ must be counted in appRoutes");
    assert.equal(r8Recon.counts.components, 1, "Component under app/[locale]/components must be counted in components");
    assert.equal(r8Recon.counts.styleFiles, 1, "Stylesheet under app/[locale] must be counted in styleFiles");
    assert.equal(r8Recon.counts.tokenJsonFiles, 0, "Dynamic API route token JSON must still be excluded");

    // Round 9 regressions (R9-A2-12, R9-A2-13): app/documents & app/doctors operate surface, @base-ui-components/react Mode S,
    // @tauri-apps/api framework detection, auth/tokens.json exclusion
    const r9App = join(scratch, "r9-operate");
    mkdirSync(join(r9App, "app/dashboard"), { recursive: true });
    mkdirSync(join(r9App, "app/documents"), { recursive: true });
    mkdirSync(join(r9App, "app/doctors"), { recursive: true });
    mkdirSync(join(r9App, "components"), { recursive: true });
    mkdirSync(join(r9App, "auth"), { recursive: true });
    writeFileSync(join(r9App, "package.json"), JSON.stringify({ name: "r9-op", dependencies: { react: "^19.0.0", zustand: "^5.0.0", "@tauri-apps/api": "^2.0.0" } }));
    writeFileSync(join(r9App, "app/dashboard/page.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "app/documents/page.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "app/doctors/page.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "components/Table.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "components/Editor.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "components/Modal.tsx"), "export default () => null;");
    writeFileSync(join(r9App, "auth/tokens.json"), JSON.stringify({ access: "secret" }));
    const r9AppRes = analyzeDirectory(r9App);
    assert.equal(r9AppRes.surfaceMode, "operate", "documents/doctors routes must not be misclassified as docs/read");
    assert.ok(r9AppRes.stack.frameworks.includes("@tauri-apps/api"), "@tauri-apps/api must appear in stack.frameworks");
    assert.equal(r9AppRes.counts.tokenJsonFiles, 0, "auth/tokens.json must be excluded");

    const r9BaseUi = join(scratch, "r9-base-ui");
    mkdirSync(join(r9BaseUi, "src/components"), { recursive: true });
    writeFileSync(join(r9BaseUi, "package.json"), JSON.stringify({ name: "r9-ds", exports: "./dist/index.js", dependencies: { "@base-ui-components/react": "^0.1.0" } }));
    writeFileSync(join(r9BaseUi, "src/components/A.tsx"), "export const A = () => null;");
    writeFileSync(join(r9BaseUi, "src/components/B.tsx"), "export const B = () => null;");
    writeFileSync(join(r9BaseUi, "src/components/C.tsx"), "export const C = () => null;");
    writeFileSync(join(r9BaseUi, "src/components/A.stories.tsx"), "export default {};");
    writeFileSync(join(r9BaseUi, "src/components/B.stories.tsx"), "export default {};");
    assert.equal(analyzeDirectory(r9BaseUi).recommendedMode, "S", "@base-ui-components/react must qualify as headless DS dep in Mode S");

    // Round 10 regressions (R10-A2-15, R10-A2-16, R10-A2-17): Astro Mode C + operate detection, bounded operate regexes, nested auth/google/tokens.json exclusion & design-tokens.json discovery
    const r10Astro = join(scratch, "r10-astro");
    mkdirSync(join(r10Astro, "src/pages"), { recursive: true });
    mkdirSync(join(r10Astro, "src/components"), { recursive: true });
    mkdirSync(join(r10Astro, "src/styles"), { recursive: true });
    mkdirSync(join(r10Astro, "auth/google"), { recursive: true });
    writeFileSync(join(r10Astro, "package.json"), JSON.stringify({ name: "r10-astro", dependencies: { astro: "^5.0.0" }, scripts: { dev: "astro dev" } }));
    writeFileSync(join(r10Astro, "src/pages/dashboard.astro"), "---\n---\n<div>Dash</div>\n");
    writeFileSync(join(r10Astro, "src/components/Modal.astro"), "---\n---\n<div>Modal</div>\n");
    writeFileSync(join(r10Astro, "src/styles/global.css"), "@theme inline { --color-brand: #1d4ed8; }\n");
    writeFileSync(join(r10Astro, "src/design-tokens.json"), JSON.stringify({ brand: { $type: "color", $value: "#1d4ed8" } }));
    writeFileSync(join(r10Astro, "auth/google/tokens.json"), JSON.stringify({ access: "secret" }));
    const r10AstroRes = analyzeDirectory(r10Astro);
    assert.equal(r10AstroRes.recommendedMode, "C", "Astro app with @theme inline must recommend Mode C");
    assert.equal(r10AstroRes.surfaceMode, "operate");
    assert.equal(r10AstroRes.counts.appRoutes, 1);
    assert.equal(r10AstroRes.counts.components, 1);
    assert.equal(r10AstroRes.counts.tokenJsonFiles, 1, "src/design-tokens.json discovered and auth/google/tokens.json excluded");

    assert.equal(
      detectSurfaceMode({
        appRoutes: ["src/pages/portable/page.tsx"],
        componentFiles: ["src/components/PlatformHero.tsx", "src/components/PerformanceStats.tsx", "src/components/InformationSection.tsx"],
      }).surfaceMode,
      "persuade",
      "Substring matches like portable/Platform/Information must stay persuade"
    );
    assert.equal(
      detectSurfaceMode({
        appRoutes: ["src/pages/home/page.tsx"],
        componentFiles: ["src/components/UserSettings.tsx", "src/components/LoginForm.tsx", "src/components/FilterToolbar.tsx"],
      }).surfaceMode,
      "operate",
      "CamelCase operate components like UserSettings/LoginForm/FilterToolbar must classify operate"
    );

    // Round 11 regressions (R11-A2-17, R11-A2-18, R11-A2-23):
    const r11Nuxt = join(scratch, "r11-nuxt");
    mkdirSync(join(r11Nuxt, "assets/css"), { recursive: true });
    writeFileSync(join(r11Nuxt, "package.json"), JSON.stringify({ devDependencies: { nuxt: "^3.15.0", vue: "^3.5.0" }, scripts: { dev: "nuxt dev" } }));
    writeFileSync(join(r11Nuxt, "app.vue"), "<template><div/></template>\n");
    writeFileSync(join(r11Nuxt, "assets/css/main.css"), "@theme inline { --color-brand: #1d4ed8; }\n");
    assert.equal(analyzeDirectory(r11Nuxt).recommendedMode, "C", "Nuxt in devDependencies with @theme must recommend Mode C");

    const r11Headless = join(scratch, "r11-headlessui");
    mkdirSync(join(r11Headless, "src"), { recursive: true });
    writeFileSync(join(r11Headless, "package.json"), JSON.stringify({ dependencies: { react: "^19.0.0", "@headlessui/react": "^2.0.0" }, devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r11Headless, "src/App.tsx"), "export function App(){return <div/>}\n");
    assert.equal(analyzeDirectory(r11Headless).recommendedMode, "C", "@headlessui/react dependency must classify as DS dependency (Mode C)");

    assert.equal(
      detectSurfaceMode({ appRoutes: ["src/pages/BlogPost.tsx", "src/pages/DocsPage.tsx"], deps: [], componentFiles: [], docsHits: 0, isDesignSystem: false, allText: "" }).surfaceMode,
      "read",
      "CamelCase DocsPage/BlogPost routes must classify surfaceMode read via normSeg()"
    );
    assert.equal(analyzeUrlTarget("https://paradocs.io").surfaceMode, "persuade", "Bounded docs host segment must not match 'paradocs.io'");

    // Round 12 regressions (R12-A2-21): libs/* workspace packages, radix-vue Mode S, and .figma.batch.* detection
    const r12Nx = join(scratch, "r12-nx");
    mkdirSync(join(r12Nx, "libs/ui/src"), { recursive: true });
    mkdirSync(join(r12Nx, "apps/web/src/figma"), { recursive: true });
    writeFileSync(join(r12Nx, "package.json"), JSON.stringify({ name: "nx-mono", private: true, workspaces: ["libs/*", "apps/*"] }));
    writeFileSync(join(r12Nx, "libs/ui/package.json"), JSON.stringify({ name: "@nx/ui", dependencies: { "@supabase/supabase-js": "^2.0.0", "@radix-ui/react-dialog": "^1.0.0" } }));
    writeFileSync(join(r12Nx, "apps/web/package.json"), JSON.stringify({ name: "@nx/web", scripts: { dev: "vite" }, devDependencies: { vite: "^6.0.0" } }));
    writeFileSync(join(r12Nx, "apps/web/src/figma/Icons.figma.batch.ts"), "export default [];\n");
    const r12NxRes = analyzeDirectory(r12Nx);
    assert.equal(r12NxRes.t2MockRequired, true, "libs/ui @supabase/supabase-js must set t2MockRequired");
    assert.equal(r12NxRes.counts.packages, 3, "Nx monorepo must include root, libs/ui, and apps/web packages");
    assert.equal(r12NxRes.counts.figmaCodeConnect, 1, ".figma.batch.ts must be counted in figmaCodeConnect");
    assert.equal(r12NxRes.stack.designSystemPackages.includes("@radix-ui/react-dialog"), true);

    const r12VueDs = join(scratch, "r12-vue-ds");
    mkdirSync(join(r12VueDs, "src/components"), { recursive: true });
    writeFileSync(join(r12VueDs, "package.json"), JSON.stringify({ name: "vue-ds", exports: "./dist/index.js", dependencies: { vue: "^3.5.0", "radix-vue": "^1.9.0" } }));
    writeFileSync(join(r12VueDs, "tokens.tokens.json"), JSON.stringify({ color: { primary: { $type: "color", $value: "#1d4ed8" } } }));
    for (const c of ["Btn", "Card", "Badge"]) writeFileSync(join(r12VueDs, `src/components/${c}.vue`), "<template><div/></template>\n");
    assert.equal(analyzeDirectory(r12VueDs).recommendedMode, "S", "Vue DS using radix-vue headless primitives must classify as Mode S");

    // Round 13 regressions (R13-A2-18, R13-A2-20): reka-ui/bits-ui detection & quoted @theme immunity
    const r13Reka = join(scratch, "r13-reka");
    mkdirSync(join(r13Reka, "src"), { recursive: true });
    writeFileSync(join(r13Reka, "package.json"), JSON.stringify({ name: "vue-app", dependencies: { vue: "^3.5.0", "reka-ui": "^2.0.0" }, devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r13Reka, "src/App.vue"), "<template><div/></template>\n");
    const r13RekaRes = analyzeDirectory(r13Reka);
    assert.deepEqual(r13RekaRes.stack.designSystemPackages, ["reka-ui"]);
    assert.equal(r13RekaRes.recommendedMode, "C");

    const r13Bits = join(scratch, "r13-bits");
    mkdirSync(join(r13Bits, "src"), { recursive: true });
    writeFileSync(join(r13Bits, "package.json"), JSON.stringify({ name: "svelte-app", dependencies: { svelte: "^5.0.0", "bits-ui": "^1.0.0" }, devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r13Bits, "src/App.svelte"), "<div/>\n");
    const r13BitsRes = analyzeDirectory(r13Bits);
    assert.deepEqual(r13BitsRes.stack.designSystemPackages, ["bits-ui"]);
    assert.equal(r13BitsRes.recommendedMode, "C");

    const r13QuoteTheme = join(scratch, "r13-qtheme");
    mkdirSync(join(r13QuoteTheme, "src"), { recursive: true });
    writeFileSync(join(r13QuoteTheme, "package.json"), JSON.stringify({ name: "plain-app", devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r13QuoteTheme, "src/styles.css"), ['.footer::after { content: "', 'help', '@', 'theme.example"; }\n'].join(""));
    const r13QtRes = analyzeDirectory(r13QuoteTheme);
    assert.equal(r13QtRes.stack.hasTailwindTheme, false);
    assert.equal(r13QtRes.recommendedMode, "P");

    // Round 14 regressions (R14-A2-15, R14-A2-19): quoted --var: exclusion & symlinked monorepo traversal with cycle/broken-link safety
    const r14QVar = join(scratch, "r14-qvar");
    mkdirSync(join(r14QVar, "src"), { recursive: true });
    writeFileSync(join(r14QVar, "package.json"), JSON.stringify({ name: "qvar-app" }));
    writeFileSync(join(r14QVar, "src/tip.css"), '.tip::after { content: "--fake: 1"; }\n');
    assert.equal(analyzeDirectory(r14QVar).counts.cssCustomPropDefsSampled, 0, "Quoted CSS content '--fake: 1' must not inflate cssCustomPropDefsSampled");

    const r14SymApp = join(scratch, "r14-sym-app");
    const r14Shared = join(r14SymApp, ".pnpm-store", "shared-ds");
    mkdirSync(join(r14SymApp, "packages"), { recursive: true });
    mkdirSync(join(r14Shared, "components"), { recursive: true });
    writeFileSync(join(r14SymApp, "package.json"), JSON.stringify({ name: "mono-ds", private: true, exports: "./dist/index.js" }));
    writeFileSync(join(r14Shared, "tokens.tokens.json"), JSON.stringify({ color: { primary: { $type: "color", $value: "#1d4ed8" } } }));
    for (const c of ["Button", "Card", "Badge"]) writeFileSync(join(r14Shared, `components/${c}.tsx`), "export const X = () => null;\n");
    symlinkSync(r14Shared, join(r14SymApp, "packages/design"));
    symlinkSync(r14SymApp, join(r14Shared, "loop-back"));
    symlinkSync(join(r14SymApp, "missing.css"), join(r14SymApp, "broken.css"));
    const r14SymRes = analyzeDirectory(r14SymApp);
    assert.equal(r14SymRes.counts.tokenJsonFiles, 1, "Symlinked packages/design tokens must be discovered");
    assert.equal(r14SymRes.counts.components, 3, "Symlinked packages/design components must be discovered");
    assert.equal(r14SymRes.recommendedMode, "S");

    // Round 16 regressions (R16-A2-18): fixtures/components.json and *-components.json must not flip Mode P to Mode C; acronym components must detect operate
    const r16ModeP = join(scratch, "r16-modep");
    mkdirSync(join(r16ModeP, "fixtures"), { recursive: true });
    mkdirSync(join(r16ModeP, "src/components"), { recursive: true });
    writeFileSync(join(r16ModeP, "package.json"), JSON.stringify({ name: "plain-app", devDependencies: { vite: "^6.0.0" }, scripts: { dev: "vite" } }));
    writeFileSync(join(r16ModeP, "fixtures/components.json"), "{}");
    writeFileSync(join(r16ModeP, "src/data-components.json"), "{}");
    writeFileSync(join(r16ModeP, "src/components/HTMLTable.tsx"), "export const HTMLTable = () => null;\n");
    writeFileSync(join(r16ModeP, "src/components/JSONEditor.tsx"), "export const JSONEditor = () => null;\n");
    writeFileSync(join(r16ModeP, "src/components/UIModal.tsx"), "export const UIModal = () => null;\n");
    const r16Res = analyzeDirectory(r16ModeP);
    assert.equal(r16Res.recommendedMode, "P");
    assert.equal(r16Res.stack.hasShadcnMarkers, false);
    assert.equal(r16Res.surfaceMode, "operate");

    // Round 17 regression (R17-A2-R1): non-design *token*.json config files must not inflate tokenJsonFiles or flip Mode P to Mode C
    const r17TokCfg = join(scratch, "r17-token-config");
    mkdirSync(join(r17TokCfg, "src"), { recursive: true });
    writeFileSync(join(r17TokCfg, "package.json"), JSON.stringify({ name: "r17-mode-p", dependencies: { next: "^16.0.0", react: "^19.0.0" }, scripts: { dev: "next dev" } }));
    writeFileSync(join(r17TokCfg, "src/App.tsx"), "export const App = () => null;\n");
    writeFileSync(join(r17TokCfg, "src/token-config.json"), JSON.stringify({ expirySeconds: 3600, issuer: "auth" }));
    writeFileSync(join(r17TokCfg, "src/pagination-token.json"), JSON.stringify({ ttl: 600, prefix: "pg" }));
    const r17Res = analyzeDirectory(r17TokCfg);
    assert.equal(r17Res.counts.tokenJsonFiles, 0, "Non-design token-config.json must not count toward tokenJsonFiles");
    assert.equal(r17Res.recommendedMode, "P", "Non-design *token*.json files must not flip Mode P app to Mode C");

    // Round 18 regressions (R18-A2-17, R18-A2-20): generic { value: "cursor_123" }, showcase image asset, and non-HTTP URL rejection
    writeFileSync(join(r17TokCfg, "src/custom-token.json"), JSON.stringify({ pagination: { value: "cursor_123" } }));
    mkdirSync(join(r17TokCfg, "public/images"), { recursive: true });
    writeFileSync(join(r17TokCfg, "public/images/showcase-hero.png"), "png\n");
    const r18Res = analyzeDirectory(r17TokCfg);
    assert.equal(r18Res.counts.tokenJsonFiles, 0);
    assert.equal(r18Res.recommendedMode, "P");
    assert.equal(r18Res.surfaceMode, "persuade");
    assert.throws(() => analyzeUrlTarget("file" + ":///etc/passwd"), /Invalid URL/);

    // Round 19 regression (R19-A2-17): session config durations must not trigger tokenJsonFiles; hyphenated -app hostnames stay persuade
    writeFileSync(join(r17TokCfg, "src/session-token.json"), JSON.stringify({ session: { duration: "300s" } }));
    const r19Res = analyzeDirectory(r17TokCfg);
    assert.equal(r19Res.counts.tokenJsonFiles, 0, "session.duration='300s' in *token*.json must not flag design tokens");
    assert.equal(r19Res.recommendedMode, "P");
    assert.equal(analyzeUrlTarget("https://my-app.com/").surfaceMode, "persuade");
    assert.equal(analyzeUrlTarget("https://app.example.com/").surfaceMode, "operate");
    assert.equal(analyzeUrlTarget("https://example.com/app").surfaceMode, "operate");

    // Round 20 regression (R20-A2-L16): camelCase non-design keys in *tokens*.json must stay Mode P
    writeFileSync(join(r17TokCfg, "src/config-tokens.json"), JSON.stringify({ sessionTimeout: { duration: "5s" }, authConfig: { value: "500ms" } }));
    const r20Res = analyzeDirectory(r17TokCfg);
    assert.equal(r20Res.counts.tokenJsonFiles, 0, "CamelCase sessionTimeout/authConfig in *tokens*.json must not flag design tokens");
    assert.equal(r20Res.recommendedMode, "P");

    // Round 21 regression (R21-A2-M7): acronym-prefixed non-design keys (HTTPTimeout, JWTSecret) stay Mode P
    writeFileSync(join(r17TokCfg, "src/config-tokens.json"), JSON.stringify({ HTTPTimeout: { duration: "5s" }, JWTSecret: { value: "500ms" }, APIConfig: { value: "100ms" } }));
    const r21AcrRes = analyzeDirectory(r17TokCfg);
    assert.equal(r21AcrRes.counts.tokenJsonFiles, 0, "Acronym-prefixed HTTPTimeout/JWTSecret/APIConfig must not flag design tokens");
    assert.equal(r21AcrRes.recommendedMode, "P");

    // Round 22 regression (R22-A2-L3): csrf/access/refresh/bearer camelCase keys in *tokens*.json stay Mode P
    writeFileSync(
      join(r17TokCfg, "src/auth-vars.tokens.json"),
      JSON.stringify({ CSRFToken: { value: "5s" }, accessToken: { duration: "10s" }, bearerToken: { value: "500ms" } })
    );
    writeFileSync(
      join(r17TokCfg, "src/config-tokens.json"),
      JSON.stringify({ CSRFToken: { value: "5s" }, accessToken: { duration: "10s" }, refreshTTL: { value: "500ms" }, bearerToken: { value: "100ms" } })
    );
    const r22AuthRes = analyzeDirectory(r17TokCfg);
    assert.equal(r22AuthRes.counts.tokenJsonFiles, 0, "R22 L3: CSRFToken/accessToken/bearerToken in *tokens*.json must stay Mode P");
    assert.equal(r22AuthRes.recommendedMode, "P");

    const reconSelfPath = fileURLToPath(import.meta.url);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, "--unknown-flag"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, scratch, "--out", "   "], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, scratch, scratch], { encoding: "utf8" }).status, 2);

    // Round 24 regressions (A2-M2 generic type/non-dotted alias rejection, A4-M7 invalid URL & file target exit 2)
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ limit: { type: "number", value: 10 }, msg: { value: "{foo}" } })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ scale: { type: "other", value: "{unknown.ref}" } })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ spacing: { sm: { type: "number", value: 4 } } })).valid, true);
    const nonDirFile = join(scratch, "single.json");
    writeFileSync(nonDirFile, "{}");
    assert.equal(spawnSync(process.execPath, [reconSelfPath, nonDirFile], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, "https://[::invalid"], { encoding: "utf8" }).status, 2);

    // Round 25 regressions (A2-M6 JSON/manifest/non-design parents/inDomain, A4-H1 live leaf symlink, A4-L1 isDirectCliEntry)
    assert.equal(hasDesignTokenEvidence('{ "$value": broken').valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ desc: '"$value": 1' })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ name: "MyApp", short_name: "App", icons: [], theme_color: "#ffffff" })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ retries: { delay: { value: "500ms" } }, worker: { value: "16px" }, keepalive: { value: "2s" } })).valid, false);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ spacing: { gap: { value: "16px" } } })).valid, true);
    assert.equal(hasDesignTokenEvidence(JSON.stringify({ cardSpacing: { sm: "8px" } })).valid, true);
    const reconSymOut = join(scratch, "recon-sym.json");
    const reconSecret = join(scratch, "secret.json");
    writeFileSync(reconSecret, "{}");
    symlinkSync(reconSecret, reconSymOut);
    assert.equal(spawnSync(process.execPath, [reconSelfPath, r17TokCfg, "--out", reconSymOut], { encoding: "utf8" }).status, 2);
    const reconCliSym = join(scratch, "recon-cli-sym.mjs");
    symlinkSync(reconSelfPath, reconCliSym);
    assert.equal(spawnSync(process.execPath, [reconCliSym, "--help"], { encoding: "utf8" }).status, 0);

    // Round 28 (A2-M2): --out must reject symlink dir escape out of local target directory
    const r28ReconProj = join(scratch, "r28-recon-proj");
    const r28ReconOut = join(scratch, "r28-recon-outside");
    mkdirSync(join(r28ReconProj, "out"), { recursive: true });
    mkdirSync(r28ReconOut, { recursive: true });
    symlinkSync(r28ReconOut, join(r28ReconProj, "out/sym"));
    assert.equal(
      spawnSync(process.execPath, [reconSelfPath, r28ReconProj, "--out", join(r28ReconProj, "out/sym/evil.json")], { encoding: "utf8" }).status,
      2,
      "R28 A2-M2: recon --out must reject symlink escape out of target directory"
    );
    assert.equal(existsSync(join(r28ReconOut, "evil.json")), false);

    // Round 29 (A2-L11): !negated workspace globs must exclude matching packages even under packages/*
    const r29WsProj = join(scratch, "r29-ws-proj");
    mkdirSync(join(r29WsProj, "packages/ui"), { recursive: true });
    mkdirSync(join(r29WsProj, "packages/ignored"), { recursive: true });
    writeFileSync(join(r29WsProj, "package.json"), JSON.stringify({ name: "ws-root", private: true, workspaces: { packages: ["packages/*", "!packages/ignored"] } }));
    writeFileSync(join(r29WsProj, "packages/ui/package.json"), JSON.stringify({ name: "@app/ui", dependencies: { react: "^18.0.0" } }));
    writeFileSync(join(r29WsProj, "packages/ignored/package.json"), JSON.stringify({ name: "@app/ignored", dependencies: { vue: "^3.0.0" } }));
    const r29WsRes = analyzeDirectory(r29WsProj);
    assert.equal(r29WsRes.counts.packages, 2, "R29 A2-L11: !packages/ignored must be excluded from package count");
    assert.deepEqual(r29WsRes.stack.frameworks, ["react"], "R29 A2-L11: excluded workspace deps must not pollute frameworks");

    // Round 31 (A2-L11): Tailwind v4 plugin packages (@tailwindcss/vite, @tailwindcss/postcss, @tailwindcss/cli) must appear in stack.frameworks
    for (const twPkg of ["@tailwindcss/vite", "@tailwindcss/postcss", "@tailwindcss/cli"]) {
      const r31TwProj = join(scratch, `r31-${twPkg.replace(/[^a-z0-9]/gi, "-")}`);
      mkdirSync(r31TwProj, { recursive: true });
      writeFileSync(join(r31TwProj, "package.json"), JSON.stringify({ name: "r31-tw4", devDependencies: { [twPkg]: "^4.0.0" } }));
      const r31TwRes = analyzeDirectory(r31TwProj);
      assert.ok(r31TwRes.stack.frameworks.includes(twPkg), `R31 A2-L11: ${twPkg} must appear in stack.frameworks`);
    }

    // Round 32 (A2-L6): leading !negated workspace glob before positive glob must still exclude matching package
    const r32WsProj = join(scratch, "r32-ws-neg-first");
    mkdirSync(join(r32WsProj, "packages/ui"), { recursive: true });
    mkdirSync(join(r32WsProj, "packages/ignored"), { recursive: true });
    writeFileSync(join(r32WsProj, "package.json"), JSON.stringify({ name: "ws-neg", private: true, workspaces: ["!packages/ignored", "packages/*"] }));
    writeFileSync(join(r32WsProj, "packages/ui/package.json"), JSON.stringify({ name: "@app/ui", dependencies: { react: "^18.0.0" } }));
    writeFileSync(
      join(r32WsProj, "packages/ignored/package.json"),
      JSON.stringify({ name: "@app/ignored", dependencies: { vue: "^3.0.0", "@mui/material": "^5.0.0", firebase: "^10.0.0" } })
    );
    const r32WsRes = analyzeDirectory(r32WsProj);
    assert.equal(r32WsRes.counts.packages, 2, "R32 A2-L6: leading !packages/ignored must still exclude ignored package");
    assert.deepEqual(r32WsRes.stack.frameworks, ["react"]);
    assert.deepEqual(r32WsRes.stack.designSystemPackages, []);
    assert.equal(r32WsRes.t2MockRequired, false);

    // Round 43 (R42-A1-M1): symlinks escaping rootDir must be ignored by collectFiles / analyzeDirectory
    const r43Ext = join(scratch, "r43-ext");
    const r43Repo = join(scratch, "r43-repo");
    mkdirSync(r43Ext, { recursive: true });
    mkdirSync(r43Repo, { recursive: true });
    writeFileSync(join(r43Ext, ".env.local"), "SUPABASE_URL=https://x.supabase.co\n");
    writeFileSync(join(r43Ext, "package.json"), JSON.stringify({ dependencies: { "@mui/material": "^5.0.0" } }));
    writeFileSync(join(r43Repo, "index.html"), "<main><h1>Clean</h1></main>\n");
    symlinkSync(join(r43Ext, ".env.local"), join(r43Repo, ".env.local"));
    symlinkSync(r43Ext, join(r43Repo, "ext-dir"));
    const r43Res = analyzeDirectory(r43Repo);
    assert.deepEqual(r43Res.cloudEnvKeysDetected, [], "R43 A1-M1: external symlinked .env.local must not leak keys");
    assert.equal(r43Res.counts.packages, 0, "R43 A1-M1: external symlinked dir must not traverse external package.json");

    // Round 54 (R54 #3): pure $extends, typed $ref, and alias-only $extensions.mode DTCG files
    assert.deepEqual(
      hasDesignTokenEvidence(JSON.stringify({ btn: { $extends: "{base.btn}" } })),
      { dtcg: true, valid: true },
      "R54 #3: pure $extends DTCG file must return { dtcg: true, valid: true }"
    );
    assert.deepEqual(
      hasDesignTokenEvidence(JSON.stringify({ brand: { $type: "color", $ref: "#/palette/blue" } })),
      { dtcg: true, valid: true },
      "R54 #3: typed $ref DTCG file must return { dtcg: true, valid: true }"
    );
    assert.deepEqual(
      hasDesignTokenEvidence(JSON.stringify({ bg: { $type: "color", $extensions: { mode: { light: "{p.a}", dark: "{p.b}" } } } })),
      { dtcg: true, valid: true },
      "R54 #3: alias-only $extensions.mode DTCG file must return { dtcg: true, valid: true }"
    );
    assert.deepEqual(
      hasDesignTokenEvidence(
        JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { theme: { $type: "string", $ref: "#/$defs/theme" } },
          $defs: { theme: { type: "string" } },
        })
      ),
      { dtcg: false, valid: false },
      "R54 #3: JSON Schema with $ref must still be rejected"
    );

    // R57 (A4-L4 & A4-M6): detectSurfaceMode null/undefined safety + URL credential/query stripping & IPv4-mapped IPv6 loopback
    assert.doesNotThrow(() => detectSurfaceMode(null), "R57 A4-L4: detectSurfaceMode(null) must not throw");
    assert.doesNotThrow(() => detectSurfaceMode(undefined), "R57 A4-L4: detectSurfaceMode(undefined) must not throw");
    assert.equal(detectSurfaceMode(null).surfaceMode, "persuade", "R57 A4-L4: detectSurfaceMode(null) must return default surfaceMode");
    const r57SanitizedUrl = analyzeUrlTarget("https://user:secret-pass@example.com/app?token=abc#frag");
    assert.equal(r57SanitizedUrl.target, "https://example.com/app", "R57 A4-M6: analyzeUrlTarget must strip credentials, query, and fragment");
    assert.doesNotMatch(r57SanitizedUrl.target, /secret-pass|token=abc|frag/);
    const r57MappedV6 = analyzeUrlTarget("http://[::ffff:127.0.0.1]:3000/");
    assert.equal(r57MappedV6.t2MockRequired, true, "R57 A4-M6: ::ffff:127.0.0.1 must be detected as loopback");
    assert.equal(analyzeUrlTarget("http://[::ffff:7f00:1]:3000/").t2MockRequired, true, "R57 A4-M6: ::ffff:7f00:1 must be detected as loopback");

    // R58 (A4-L: detectSurfaceMode null fields, A4-M: globToPkgRe **, A4-L: localhost. / [::]):
    assert.doesNotThrow(
      () => detectSurfaceMode({ deps: null, relFiles: null, appRoutes: null, componentFiles: null }),
      "R58 A4-L: detectSurfaceMode must tolerate explicit null fields"
    );
    assert.equal(detectSurfaceMode({ deps: null, relFiles: null }).surfaceMode, "persuade");

    const r58NegWs = join(scratch, "r58-neg-ws");
    mkdirSync(join(r58NegWs, "packages/ignored"), { recursive: true });
    mkdirSync(join(r58NegWs, "packages/ignored-other"), { recursive: true });
    mkdirSync(join(r58NegWs, "apps/web"), { recursive: true });
    writeFileSync(join(r58NegWs, "package.json"), JSON.stringify({ private: true, workspaces: ["packages/**", "!packages/ignored/**"] }));
    writeFileSync(
      join(r58NegWs, "packages/ignored/package.json"),
      JSON.stringify({ name: "ignored", dependencies: { "@mui/material": "^5.0.0" } })
    );
    writeFileSync(
      join(r58NegWs, "packages/ignored-other/package.json"),
      JSON.stringify({ name: "kept-sibling", dependencies: { react: "^19.0.0" } })
    );
    writeFileSync(join(r58NegWs, "apps/web/package.json"), JSON.stringify({ name: "web", dependencies: { react: "^19.0.0" } }));
    const r58NegRes = analyzeDirectory(r58NegWs);
    assert.equal(r58NegRes.counts.packages, 2, "R58 A4-M: !packages/ignored/** must exclude ignored/package.json without excluding ignored-other");
    assert.deepEqual(r58NegRes.stack.designSystemPackages, [], "R58 A4-M: excluded package deps must not leak");

    for (const [label, ws] of [
      ["packages/**/*", ["packages/**/*"]],
      ["**/packages/*", ["**/packages/*"]],
    ]) {
      const wsDir = join(scratch, `r58-${label.replace(/[/*]/g, "_")}`);
      mkdirSync(join(wsDir, "packages/ui"), { recursive: true });
      writeFileSync(join(wsDir, "package.json"), JSON.stringify({ private: true, workspaces: ws }));
      writeFileSync(join(wsDir, "packages/ui/package.json"), JSON.stringify({ name: "ui", dependencies: { react: "^19.0.0" } }));
      const wsRes = analyzeDirectory(wsDir);
      assert.equal(wsRes.counts.packages, 2, `R58 A4-M: ${label} must include 2-level packages/ui/package.json`);
      assert.ok(wsRes.stack.frameworks.includes("react"), `R58 A4-M: ${label} must detect react in packages/ui`);
    }

    assert.equal(analyzeUrlTarget("http://localhost.:3000/").t2MockRequired, true, "R58 A4-L: trailing-dot localhost. must be local T2");
    assert.equal(analyzeUrlTarget("http://sub.localhost.:3000/").t2MockRequired, true, "R58 A4-L: trailing-dot *.localhost. must be local T2");
    assert.equal(analyzeUrlTarget("http://[::]:3000/").t2MockRequired, true, "R58 A4-L: IPv6 unspecified [::] must be local T2");

    // R59 #10: brace-expanded workspace globs ({apps,packages}/*, negative !packages/{legacy,old}/**, nested)
    {
      const r59BraceWs = join(scratch, "r59-brace-ws");
      mkdirSync(join(r59BraceWs, "apps/web/src"), { recursive: true });
      mkdirSync(join(r59BraceWs, "packages/ui/src"), { recursive: true });
      mkdirSync(join(r59BraceWs, "packages/legacy/src"), { recursive: true });
      writeFileSync(
        join(r59BraceWs, "package.json"),
        JSON.stringify({ name: "root", private: true, workspaces: ["{apps,packages}/*", "!packages/{legacy,old}/**"] })
      );
      writeFileSync(join(r59BraceWs, "packages/ui/package.json"), JSON.stringify({ name: "@acme/ui", dependencies: { "@mui/material": "^5.0.0" } }));
      writeFileSync(
        join(r59BraceWs, "apps/web/package.json"),
        JSON.stringify({ name: "@acme/web", dependencies: { next: "^15.0.0", react: "^19.0.0" }, scripts: { dev: "next dev" } })
      );
      writeFileSync(
        join(r59BraceWs, "packages/legacy/package.json"),
        JSON.stringify({ name: "@acme/legacy", dependencies: { antd: "^5.0.0" } })
      );
      writeFileSync(join(r59BraceWs, "apps/web/src/App.tsx"), "export default function App() { return null; }\n");
      const r59Res = analyzeDirectory(r59BraceWs);
      assert.equal(r59Res.counts.packages, 3, "R59 #10: brace-expanded workspace globs must match apps/web + packages/ui while excluding packages/legacy");
      assert.equal(r59Res.recommendedMode, "C");
      assert.ok(r59Res.stack.frameworks.includes("react") && r59Res.stack.frameworks.includes("next"));
      assert.deepEqual(r59Res.stack.designSystemPackages, ["@mui/material"], "R59 #10: negated !packages/{legacy,old}/** must exclude legacy antd");

      const r59NestedWs = join(scratch, "r59-nested-brace-ws");
      mkdirSync(join(r59NestedWs, "apps/admin"), { recursive: true });
      mkdirSync(join(r59NestedWs, "packages/web"), { recursive: true });
      writeFileSync(join(r59NestedWs, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["{apps/admin,packages/{ui,web}}"] }));
      writeFileSync(join(r59NestedWs, "apps/admin/package.json"), JSON.stringify({ name: "admin", dependencies: { react: "^19.0.0" } }));
      writeFileSync(join(r59NestedWs, "packages/web/package.json"), JSON.stringify({ name: "web", dependencies: { vue: "^3.5.0" } }));
      const r59NestedRes = analyzeDirectory(r59NestedWs);
      assert.equal(r59NestedRes.counts.packages, 3, "R59 #10: nested workspace brace glob must expand all matching branches");
      assert.ok(r59NestedRes.stack.frameworks.includes("react") && r59NestedRes.stack.frameworks.includes("vue"));
    }

    // R60 #9: stylesheet files with <svg> in custom property value keep allowJsx disabled
    {
      const r60CssSvgDir = join(scratch, "r60-css-svg-hint");
      mkdirSync(join(r60CssSvgDir, "src"), { recursive: true });
      writeFileSync(join(r60CssSvgDir, "package.json"), JSON.stringify({ name: "app", dependencies: { react: "^19.0.0" }, scripts: { dev: "vite" } }));
      writeFileSync(join(r60CssSvgDir, "src/App.tsx"), "export const App = () => null;\n");
      writeFileSync(join(r60CssSvgDir, "src/app.css"), ":root { --icon-hint: <svg>; }\n/* @theme { --color-brand: #1d4ed8; } */\n");
      const r60Res = analyzeDirectory(r60CssSvgDir);
      assert.equal(r60Res.stack.hasTailwindTheme, false, "R60 #9: commented @theme after --icon-hint: <svg> must not trigger hasTailwindTheme");
      assert.equal(r60Res.counts.cssCustomPropDefsSampled, 1, "R60 #9: --icon-hint alone counts as 1 sampled CSS var");
    }

    // R62 #9: W3C DTCG 2025.10 $root group tokens must be recognized by hasDesignTokenEvidence
    {
      const dtcgRootCheck = hasDesignTokenEvidence(
        JSON.stringify({ button: { primary: { $root: { $type: "color", $value: "#0055aa" } } } })
      );
      assert.deepEqual(dtcgRootCheck, { dtcg: true, valid: true }, "R62 #9: $root DTCG group token must be discovered");
      const schemaCheck = hasDesignTokenEvidence(
        JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          $defs: { Button: { properties: { $value: { type: "string" } } } },
          properties: { name: { type: "string" } },
        })
      );
      assert.deepEqual(schemaCheck, { dtcg: false, valid: false }, "R62 #9: JSON Schema with $schema/$defs must still be rejected");
    }

    // R63 #8 (DTCG mode keys & spaced $extends) & #9 (direct tokens/ root dir discovery):
    {
      for (const [label, obj] of [
        ["com.figma.mode", { button: { $extensions: { "com.figma.mode": { light: "#ffffff", dark: "#111111" } } } }],
        ["org.designtokens.mode", { button: { $extensions: { "org.designtokens.mode": { light: "#ffffff", dark: "#111111" } } } }],
        ["spaced $extends", { button: { $extends: "{Button Base}" } }],
      ]) {
        assert.deepEqual(
          hasDesignTokenEvidence(JSON.stringify(obj)),
          { dtcg: true, valid: true },
          `R63 #8: hasDesignTokenEvidence must recognize ${label}`
        );
      }

      const r63TokensRoot = join(scratch, "tokens");
      mkdirSync(r63TokensRoot, { recursive: true });
      writeFileSync(
        join(r63TokensRoot, "colors.json"),
        JSON.stringify({ color: { brand: { $type: "color", $value: "#1d4ed8" } } })
      );
      writeFileSync(
        join(r63TokensRoot, "palette.css"),
        ":root {\n" + Array.from({ length: 12 }, (_, idx) => `  --tok-${idx}: ${idx * 4}px;`).join("\n") + "\n}\n"
      );
      const r63RootRecon = analyzeDirectory(r63TokensRoot);
      assert.equal(r63RootRecon.counts.tokenJsonFiles, 1, "R63 #9: direct tokens/ target must discover colors.json");
      assert.equal(r63RootRecon.stack.hasDtcgTokens, true, "R63 #9: direct tokens/ target must report hasDtcgTokens=true");
      assert.ok(r63RootRecon.counts.cssTokenFiles >= 1, "R63 #9: direct tokens/ target must discover palette.css");
    }

    // R91 A2-M1: JSON Schema files without "schema" in filename must still be rejected while real DTCG files with local $schema + "properties" group remain valid
    {
      for (const [label, obj] of [
        [
          "json-schema.org $value",
          {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            properties: { $value: { type: "string" } },
          },
        ],
        [
          "local $schema + object properties",
          {
            $schema: "./meta.json",
            type: "object",
            properties: {
              color: {
                properties: {
                  value: { type: "string", default: "#fff" },
                },
              },
            },
          },
        ],
        [
          "$defs + $extensions.mode",
          {
            $defs: { Mode: { type: "object" } },
            properties: {
              color: { $extensions: { mode: { light: "#ffffff" } } },
            },
          },
        ],
      ]) {
        assert.deepEqual(
          hasDesignTokenEvidence(JSON.stringify(obj)),
          { dtcg: false, valid: false },
          `R91 A2-M1 (${label}): JSON Schema must be rejected`
        );
      }

      const r91DtcgSchemaDir = join(scratch, "r91-dtcg-schema");
      mkdirSync(join(r91DtcgSchemaDir, "tokens"), { recursive: true });
      writeFileSync(
        join(r91DtcgSchemaDir, "tokens/dtcg-spec.json"),
        JSON.stringify({
          $schema: "https://json-schema.org/draft/2020-12/schema",
          properties: {
            $value: { type: "string" },
            color: { value: "#ffffff" },
          },
        })
      );
      const r91SchemaRecon = analyzeDirectory(r91DtcgSchemaDir);
      assert.equal(r91SchemaRecon.counts.tokenJsonFiles, 0, "R91 A2-M1: schema under tokens/ without 'schema' in name must not count as token file");
      assert.equal(r91SchemaRecon.stack.hasDtcgTokens, false);

      assert.deepEqual(
        hasDesignTokenEvidence(
          JSON.stringify({
            $schema: "./tokens.schema.json",
            properties: { gap: { $value: "8px", $type: "dimension" } },
          })
        ),
        { dtcg: true, valid: true },
        "R91 A2-M1: real DTCG token file with local $schema and 'properties' token group must still be detected"
      );
    }

    // R96 A3-L1: symlinks resolving into SKIP_DIRS, hidden dot-dirs (except .storybook), or mobile public dirs must be excluded
    {
      const r96SymDir = join(scratch, "r96-symlinks");
      mkdirSync(join(r96SymDir, "node_modules/fake-pkg"), { recursive: true });
      mkdirSync(join(r96SymDir, ".git"), { recursive: true });
      mkdirSync(join(r96SymDir, ".secret-dir"), { recursive: true });
      mkdirSync(join(r96SymDir, "ios/App/App/public"), { recursive: true });
      mkdirSync(join(r96SymDir, ".storybook"), { recursive: true });
      mkdirSync(join(r96SymDir, "src"), { recursive: true });
      writeFileSync(join(r96SymDir, "node_modules/fake-pkg/tokens.json"), JSON.stringify({ color: { bg: { $value: "#fff" } } }));
      writeFileSync(join(r96SymDir, ".git/tokens.json"), JSON.stringify({ color: { git: { $value: "#000" } } }));
      writeFileSync(join(r96SymDir, ".secret-dir/hidden.css"), ":root { --secret: #123; }\n");
      writeFileSync(join(r96SymDir, "ios/App/App/public/bundle.css"), ".a { color: red; }\n");
      writeFileSync(join(r96SymDir, ".storybook/main.ts"), "export default {};\n");
      writeFileSync(join(r96SymDir, ".env.local"), "STRIPE_KEY=test\n");
      writeFileSync(join(r96SymDir, "src/App.tsx"), "export function App() { return <main />; }\n");
      symlinkSync(join(r96SymDir, "node_modules"), join(r96SymDir, "vendor-nm"), "dir");
      symlinkSync(join(r96SymDir, "node_modules/fake-pkg/tokens.json"), join(r96SymDir, "src/leak.json"), "file");
      symlinkSync(join(r96SymDir, ".git"), join(r96SymDir, "git-alias"), "dir");
      symlinkSync(join(r96SymDir, ".secret-dir"), join(r96SymDir, "hidden-alias"), "dir");
      symlinkSync(join(r96SymDir, ".secret-dir/hidden.css"), join(r96SymDir, "src/hidden-file.css"), "file");
      symlinkSync(join(r96SymDir, "ios/App/App/public"), join(r96SymDir, "mob-alias"), "dir");
      symlinkSync(join(r96SymDir, ".storybook"), join(r96SymDir, "sb-alias"), "dir");

      const r96Res = analyzeDirectory(r96SymDir);
      assert.equal(r96Res.counts.tokenJsonFiles, 0, `R96 A3-L1: symlinked node_modules/.git tokens must be excluded: ${JSON.stringify(r96Res)}`);
      assert.equal(r96Res.counts.styleFiles, 0, `R96 A3-L1: symlinked hidden/mobile css must be excluded: ${JSON.stringify(r96Res)}`);
      assert.ok(r96Res.counts.stories >= 1 && r96Res.samples.stories.some((f) => f.includes(".storybook/main.ts")), `R96 A3-L1: .storybook must remain included: ${JSON.stringify(r96Res)}`);
      assert.ok(r96Res.samples.envFiles.includes(".env.local"), `R96 A3-L1: root .env.local must remain discovered: ${JSON.stringify(r96Res.samples.envFiles)}`);
      assert.ok(!r96Res.samples.tokenFiles.some((f) => f.includes("leak") || f.includes("hidden")), `R96 A3-L1 sample leaks: ${JSON.stringify(r96Res.samples.tokenFiles)}`);
    }

    // R97 A3-M1: canonical directories and files must win over alphabetically earlier symlink aliases
    {
      const r97AliasDir = join(scratch, "r97-sym-priority");
      mkdirSync(join(r97AliasDir, "packages/ds/src/components"), { recursive: true });
      writeFileSync(
        join(r97AliasDir, "package.json"),
        JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] })
      );
      writeFileSync(
        join(r97AliasDir, "packages/ds/package.json"),
        JSON.stringify({ name: "@acme/ds", exports: { ".": "./src/index.ts" } })
      );
      for (const name of ["Button", "Input", "Card"]) {
        writeFileSync(join(r97AliasDir, `packages/ds/src/components/${name}.tsx`), `export const ${name} = () => null;\n`);
      }
      writeFileSync(
        join(r97AliasDir, "packages/ds/tokens.json"),
        JSON.stringify({ color: { primary: { $value: "#112233", $type: "color" } } })
      );
      symlinkSync(join(r97AliasDir, "packages/ds"), join(r97AliasDir, "a-alias"), "dir");
      symlinkSync(join(r97AliasDir, "packages/ds/src/components"), join(r97AliasDir, "a-comp-alias"), "dir");
      symlinkSync(join(r97AliasDir, "packages/ds/tokens.json"), join(r97AliasDir, "a-tokens.json"), "file");

      const r97Res = analyzeDirectory(r97AliasDir);
      assert.equal(r97Res.counts.packages, 2, `R97 A3-M1 expected 2 packages: ${JSON.stringify(r97Res)}`);
      assert.equal(r97Res.counts.components, 3, `R97 A3-M1 expected 3 components: ${JSON.stringify(r97Res)}`);
      assert.equal(r97Res.counts.tokenJsonFiles, 1, `R97 A3-M1 expected 1 canonical token file: ${JSON.stringify(r97Res)}`);
      assert.equal(r97Res.recommendedMode, "S", `R97 A3-M1 expected Mode S: ${JSON.stringify(r97Res)}`);
      assert.ok(r97Res.samples.tokenFiles.includes("packages/ds/tokens.json"), `R97 A3-M1 expected canonical token path: ${JSON.stringify(r97Res.samples.tokenFiles)}`);
      assert.ok(!r97Res.samples.tokenFiles.some((f) => f.startsWith("a-")), `R97 A3-M1 alias path leaked: ${JSON.stringify(r97Res.samples.tokenFiles)}`);
    }

    // R100 A3-M1: malformed URLs with userinfo, ?query, or #hash must be sanitized in error messages
    {
      const reconSelfPath = fileURLToPath(import.meta.url);
      for (const badUrl of [
        "https://user:s3cr3t@bad host/app?token=abc#frag",
        "https://user:s3cr3t@[::1/app?token=abc#frag",
        "https://user:s3cr3t@127.0.0.1:99999/app?token=abc#frag",
        "https://user:p@ss@bad host/app?token=abc#frag",
      ]) {
        assert.throws(
          () => analyzeUrlTarget(badUrl),
          (err) => {
            const msg = String(err?.message || "");
            return msg.includes("Invalid URL:") && !msg.includes("s3cr3t") && !msg.includes("p@ss") && !msg.includes("token=abc") && !msg.includes("#frag");
          },
          `R100 A3-M1 analyzeUrlTarget must redact credentials/query/hash for ${badUrl}`
        );
        const cliRes = spawnSync(process.execPath, [reconSelfPath, badUrl], { encoding: "utf8" });
        assert.equal(cliRes.status, 2, `R100 A3-M1 CLI malformed URL must exit 2: ${cliRes.stderr}`);
        assert.ok(
          !cliRes.stderr.includes("s3cr3t") && !cliRes.stderr.includes("p@ss") && !cliRes.stderr.includes("token=abc") && !cliRes.stderr.includes("#frag"),
          `R100 A3-M1 CLI stderr leaked secret for ${badUrl}: ${cliRes.stderr}`
        );
      }

      // R102 A3-M4: leading/trailing whitespace before valid or malformed URLs must still sanitize credentials
      assert.throws(
        () => analyzeUrlTarget(" https://user:secret@bad host"),
        (err) => {
          const msg = String(err?.message || "");
          return msg === "Invalid URL: https://bad host" && !msg.includes("secret") && !msg.includes("user:");
        },
        "R102 A3-M4 analyzeUrlTarget must redact credentials when URL has leading whitespace"
      );
      const r102WsCli = spawnSync(process.execPath, [reconSelfPath, " https://user:secret@bad host"], { encoding: "utf8" });
      assert.equal(r102WsCli.status, 2, `R102 A3-M4 CLI leading-whitespace malformed URL must exit 2: ${r102WsCli.stderr}`);
      assert.ok(
        !r102WsCli.stderr.includes("secret") && !r102WsCli.stderr.includes("user:") && r102WsCli.stderr.includes("Invalid URL target: https://bad host"),
        `R102 A3-M4 CLI stderr must redact leading-whitespace URL credentials: ${r102WsCli.stderr}`
      );
      const r102WsValid = analyzeUrlTarget(" https://user:secret@example.com/app?tok=1#h");
      assert.equal(r102WsValid.target, "https://example.com/app", "R102 A3-M4 analyzeUrlTarget must accept leading-whitespace valid URL and strip creds/query/hash");

      // R104 A3-L1: workspace glob prefix* must match zero-length suffix as well as longer suffixes
      const wsDir = join(scratch, "r104-ws-glob");
      mkdirSync(join(wsDir, "packages/ui"), { recursive: true });
      mkdirSync(join(wsDir, "packages/ui-icons"), { recursive: true });
      mkdirSync(join(wsDir, "packages/other"), { recursive: true });
      writeFileSync(join(wsDir, "package.json"), JSON.stringify({ name: "ws-root", private: true, workspaces: ["packages/ui*"] }));
      writeFileSync(join(wsDir, "packages/ui/package.json"), JSON.stringify({ name: "@acme/ui", exports: { ".": "./index.js" } }));
      writeFileSync(join(wsDir, "packages/ui-icons/package.json"), JSON.stringify({ name: "@acme/ui-icons", dependencies: { vite: "^6.0.0" } }));
      writeFileSync(join(wsDir, "packages/other/package.json"), JSON.stringify({ name: "@acme/other", dependencies: { tailwindcss: "^4.0.0" } }));
      const wsRes = analyzeDirectory(wsDir);
      assert.equal(wsRes.counts.packages, 3, "R104 A3-L1: packages/ui* must match both packages/ui and packages/ui-icons (plus root)");
      assert.equal(wsRes.stack.frameworks.includes("vite"), true, "R104 A3-L1: deps from packages/ui-icons must be collected");
      assert.equal(wsRes.stack.frameworks.includes("tailwindcss"), false, "R104 A3-L1: packages/other must not match packages/ui*");

      // R106 A3-7: pnpm-workspace.yaml parsing (block, !negations, **, sibling keys, and flow sequences)
      const pnpmDir = join(scratch, "r106-pnpm-ws");
      mkdirSync(join(pnpmDir, "apps/web"), { recursive: true });
      mkdirSync(join(pnpmDir, "apps/legacy"), { recursive: true });
      mkdirSync(join(pnpmDir, "services/billing/ui"), { recursive: true });
      writeFileSync(join(pnpmDir, "package.json"), JSON.stringify({ name: "mono", private: true }));
      writeFileSync(
        join(pnpmDir, "pnpm-workspace.yaml"),
        [
          "catalog:",
          "  packages: ^1.0.0",
          "packages:",
          "  - 'apps/*'",
          "  - '!apps/legacy'",
          "  - 'services/**' # nested services",
          "onlyBuiltDependencies:",
          "  - esbuild",
        ].join("\n") + "\n"
      );
      writeFileSync(join(pnpmDir, "apps/web/package.json"), JSON.stringify({ dependencies: { react: "19.0.0" } }));
      writeFileSync(join(pnpmDir, "apps/legacy/package.json"), JSON.stringify({ dependencies: { vue: "3.0.0", "@mui/material": "6.0.0" } }));
      writeFileSync(join(pnpmDir, "services/billing/ui/package.json"), JSON.stringify({ dependencies: { svelte: "5.0.0" } }));
      const pnpmRes = analyzeDirectory(pnpmDir);
      assert.equal(pnpmRes.recommendedMode, "P", "R106 A3-7: excluded !apps/legacy DS dep must not flip mode to C");
      assert.deepEqual(pnpmRes.stack.designSystemPackages, [], "R106 A3-7: @mui/material in !apps/legacy must be excluded");
      assert.equal(pnpmRes.stack.frameworks.includes("react"), true, "R106 A3-7: apps/web framework must be included");
      assert.equal(pnpmRes.stack.frameworks.includes("svelte"), true, "R106 A3-7: services/** nested package must be included");
      assert.equal(pnpmRes.stack.frameworks.includes("vue"), false, "R106 A3-7: !apps/legacy vue must be excluded");

      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages:\n- 'apps/*'\n- \"!apps/legacy\"\n"),
        ["apps/*", "!apps/legacy"],
        "R106 A3-7: zero-indent block sequence must parse"
      );
      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages: ['apps/*', \"!apps/legacy\"] # inline\n"),
        ["apps/*", "!apps/legacy"],
        "R106 A3-7: inline flow sequence must parse"
      );

      // R107 A3-5: indented flow sequences, quotes on key, and YAML markers in parsePnpmWorkspaceGlobs
      assert.deepEqual(
        parsePnpmWorkspaceGlobs('packages:\n  ["apps/*", "packages/*"]\n'),
        ["apps/*", "packages/*"],
        "R107 A3-5: indented flow sequence under packages: must parse"
      );
      assert.deepEqual(
        parsePnpmWorkspaceGlobs('---\n"packages":\n  [\n    "apps/*",\n    "!apps/legacy"\n  ]\ncatalog:\n  react: 19\n'),
        ["apps/*", "!apps/legacy"],
        "R107 A3-5: multiline indented flow sequence with --- and quoted key must parse"
      );

      // R108 A3-4: comment-only YAML list items (- # ...) must not produce globs or suppress fallback workspaces
      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages:\n  - # comment\n  - apps/*\n"),
        ["apps/*"],
        "R108 A3-4: comment-only YAML list entry must be ignored"
      );
      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages:\n  - # only comment\n"),
        [],
        "R108 A3-4: comment-only packages list must yield empty globs"
      );
      assert.deepEqual(
        parsePnpmWorkspaceGlobs("packages:\n  - '#quoted-hash'\n"),
        ["#quoted-hash"],
        "R108 A3-4: single-quoted # item must be preserved"
      );
      const r108WsRoot = join(scratch, "r108-pnpm-comment-only");
      mkdirSync(join(r108WsRoot, "packages/ui"), { recursive: true });
      writeFileSync(
        join(r108WsRoot, "package.json"),
        JSON.stringify({ name: "r108-root", private: true, workspaces: ["packages/*"] })
      );
      writeFileSync(join(r108WsRoot, "pnpm-workspace.yaml"), "packages:\n  - # todo\n");
      writeFileSync(
        join(r108WsRoot, "packages/ui/package.json"),
        JSON.stringify({ name: "ui", dependencies: { react: "^19.0.0" } })
      );
      const r108Res = analyzeDirectory(r108WsRoot);
      assert.equal(
        r108Res.stack.frameworks.includes("react"),
        true,
        "R108 A3-4: comment-only pnpm-workspace.yaml entry must not override package.json workspaces"
      );
    }

    console.log("RECON_SELF_TEST_PASSED (Mode S/C/P + Surface Modes + @theme + auth/hidden-dir exclusion + URL safety)");
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function sanitizeUrlForError(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  try {
    const p = new URL(s);
    p.username = "";
    p.password = "";
    p.search = "";
    p.hash = "";
    return p.href;
  } catch {
    const noQueryHash = s.split(/[?#]/)[0];
    return noQueryHash.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/]*@/, "$1");
  }
}

function main() {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        out: { type: "string" },
        "self-test": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  if (values.help) {
    console.log("Usage: node skill/scripts/recon.mjs <repo-dir-or-url> [--out <recon.json>] [--self-test] [--help]");
    process.exit(0);
  }
  if (values["self-test"]) {
    process.exit(runSelfTest());
  }
  if (positionals.length > 1) {
    console.error(`Error: unexpected extra positional argument '${positionals[1]}'. Pass a single <repo-dir-or-url>.`);
    process.exit(2);
  }
  const rawTarget = positionals[0];
  if (!rawTarget || !rawTarget.trim()) {
    console.error("Error: non-empty <repo-dir-or-url> is required unless --self-test is passed.");
    process.exit(2);
  }
  const trimmedTarget = rawTarget.trim();
  const isUrlTarget = /^https?:\/\//i.test(trimmedTarget);
  const target = isUrlTarget ? trimmedTarget : rawTarget;
  if (isUrlTarget) {
    let parsedUrl;
    try {
      parsedUrl = new URL(target);
    } catch {
      console.error(`Error: Invalid URL target: ${sanitizeUrlForError(target)}`);
      process.exit(2);
    }
    if (!parsedUrl.hostname) {
      console.error(`Error: URL target must include a hostname: ${sanitizeUrlForError(target)}`);
      process.exit(2);
    }
  } else {
    const absTarget = resolve(target);
    if (!existsSync(absTarget)) {
      console.error(`Error: Target directory not found: ${absTarget}`);
      process.exit(2);
    }
    if (!statSync(absTarget).isDirectory()) {
      console.error(`Error: Target path must be a directory or http(s) URL (got non-directory): ${absTarget}`);
      process.exit(2);
    }
  }
  if (values.out !== undefined) {
    try {
      const outOpts = isUrlTarget ? {} : { rootDir: resolve(target) };
      assertWritableOutputFile(values.out, "--out", outOpts);
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
  }

  try {
    const result = isUrlTarget ? analyzeUrlTarget(target) : analyzeDirectory(target);
    const json = JSON.stringify(result, null, 2) + "\n";
    if (values.out) {
      mkdirSync(dirname(resolve(values.out)), { recursive: true });
      writeFileSync(resolve(values.out), json, "utf8");
    }
    process.stdout.write(json);
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (isDirectCliEntry(import.meta.url)) main();
