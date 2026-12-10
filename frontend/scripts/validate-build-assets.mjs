import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_REQUIRED_FONT_FAMILIES = ['Inter', 'Lora'];
const INSPECTABLE_EXTENSIONS = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json']);
const FONT_ASSET_EXTENSIONS = /\.(?:woff2?|ttf|otf|eot)$/i;
const VINEXT_FONT_NAMESPACE = '_vinext_fonts';

/**
 * Matches raw `.vinext/fonts` cache path fragments that must never appear in
 * deployable output because Vinext is expected to rewrite them to served URLs.
 */
const RAW_VINEXT_FONT_CACHE_RE = /\.vinext[\\/]+fonts(?:[\\/][^\s"'`<>()\\]+)?/gi;

/**
 * Matches `file://` URIs anywhere in emitted output.
 */
const FILE_URI_RE = /file:\/\/[^\s"'`<>()\\]+/g;

/**
 * Matches generic workstation / CI runner Unix absolute paths with at least
 * three path segments (e.g. `/home/user/project/...` or `/mnt/disk/work/...`)
 * so ordinary two-segment app routes like `/home/feed` do not false-positive.
 */
const UNIX_WORKSTATION_PATH_RE =
  /(?:^|[\s"'`(=,;])(\/(?:home|Users|mnt|media|opt|srv|root|private|Volumes|workspaces?|builds|github\/workspace|var\/folders|var\/tmp|tmp|usr|etc)\/[^/\s"'`<>()\\]+\/[^\s"'`<>()\\]+)/g;

/**
 * Matches Windows drive-letter paths inside strings/attributes (`"C:/..."`,
 * `url(C:/...)`, `url( C:/... )`, bare standalone `C:/...`, or backslash forms
 * `C:\...` / `C:\\...`) while avoiding minified JS object keys or ternaries
 * followed by regex literals (`{e:/api/`) and null-byte escapes (`\0`).
 */
const WINDOWS_BACKSLASH_PATH_RE =
  /(?:^|[\s"'`(=,;:])(?<![A-Za-z0-9_$])([A-Za-z]:(?:\\\\|\\(?!0))[^\s"'`<>()]+)/g;
const WINDOWS_SLASH_PATH_RE = /(?:["'`=]|url\(\s*)([A-Za-z]:\/(?![/\s])[^\s"'`<>()]+)/g;
const STANDALONE_WINDOWS_SLASH_PATH_RE = /^[A-Za-z]:\/(?![/\s])[^\s"'`<>()]+$/;
const VINEXT_FONT_URL_RE = new RegExp(
  `\\/[^\\s"'\`<>()\\\\[\\]]*${VINEXT_FONT_NAMESPACE}\\/[^\\s"'\`<>()\\\\[\\]]+`,
  'g'
);

/**
 * Normalizes path separators to POSIX forward slashes.
 *
 * @param {string} value
 * @returns {string}
 */
function toPosixPath(value) {
  return value.replace(/\\/g, '/');
}

/**
 * Safely resolves the canonical physical path when the target exists.
 *
 * @param {string} targetPath
 * @returns {string}
 */
function safeRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Counts non-empty path segments for both POSIX and Windows paths.
 *
 * @param {string} value
 * @returns {number}
 */
function countPathSegments(value) {
  return toPosixPath(value)
    .replace(/^[A-Za-z]:/, '')
    .split('/')
    .filter(Boolean).length;
}

/**
 * Builds runtime-derived forbidden workstation prefixes without hardcoding any
 * specific username or workspace path.
 *
 * @param {string} projectRoot
 * @param {string} canonicalProjectRoot
 * @param {string[]} extraForbiddenRoots
 * @returns {string[]}
 */
function collectForbiddenRootPrefixes(projectRoot, canonicalProjectRoot, extraForbiddenRoots = []) {
  const candidates = new Set();

  const addCandidate = (candidate) => {
    if (!candidate || typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    const isWindowsDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
    const resolved = isWindowsDrive ? toPosixPath(trimmed) : path.resolve(trimmed);
    if (countPathSegments(resolved) < 2) return;
    const posix = toPosixPath(resolved).replace(/\/+$/, '');
    if (posix) {
      candidates.add(posix);
      if (posix.includes('/')) {
        const singleBackslash = posix.replace(/\//g, '\\');
        candidates.add(singleBackslash);
        candidates.add(singleBackslash.replace(/\\/g, '\\\\'));
      }
    }
  };

  addCandidate(projectRoot);
  addCandidate(canonicalProjectRoot);

  // Include immediate repository root when it sits above a `frontend/` package
  // and is specific enough (at least 3 segments) to avoid broad prefix hits.
  for (const base of [projectRoot, canonicalProjectRoot]) {
    const parent = path.dirname(base);
    if (countPathSegments(parent) >= 3 && fs.existsSync(path.join(parent, '.git'))) {
      addCandidate(parent);
    }
  }

  const homeDir = os.homedir();
  if (homeDir && countPathSegments(homeDir) >= 2) {
    addCandidate(homeDir);
  }

  for (const extra of extraForbiddenRoots) {
    addCandidate(extra);
  }

  return [...candidates];
}

/**
 * Checks whether a relative POSIX path inside `dist/` should be skipped as
 * non-deployable build metadata rather than runtime HTML/CSS/JS/server output.
 *
 * @param {string} distRelPosix
 * @returns {boolean}
 */
function isIgnoredBuildMetadata(distRelPosix) {
  const segments = distRelPosix.split('/');
  if (segments[segments.length - 1] === 'wrangler.json') {
    return true;
  }
  if (segments.includes('.vite')) {
    return true;
  }
  if (segments[0] === 'standalone' && segments.includes('node_modules')) {
    return true;
  }
  return false;
}

/**
 * Recursively collects files under `rootDir` with relative POSIX paths.
 *
 * @param {string} rootDir
 * @param {string} [currentDir]
 * @param {Array<{ absPath: string, relPosix: string, size: number }>} [out]
 * @returns {Array<{ absPath: string, relPosix: string, size: number }>}
 */
function walkFiles(rootDir, currentDir = rootDir, out = []) {
  if (!fs.existsSync(currentDir)) return out;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const absPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(rootDir, absPath, out);
      continue;
    }
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    let stat;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const relPosix = toPosixPath(path.relative(rootDir, absPath));
    out.push({ absPath, relPosix, size: stat.size });
  }
  return out;
}

const DEFAULT_ASSETS_IGNORE_METAFILES = new Set(['.assetsignore', '_redirects', '_headers']);

/**
 * Escapes regex metacharacters in a literal glob fragment.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeRegexLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compiles a gitignore-style glob pattern (supporting `*`, `**`, `?`) into a
 * regular expression over POSIX path segments or relative paths.
 *
 * @param {string} globPattern
 * @returns {RegExp}
 */
function compileGlobToRegex(globPattern) {
  let regexBody = '';
  for (let i = 0; i < globPattern.length; i++) {
    const ch = globPattern[i];
    if (ch === '*') {
      if (globPattern[i + 1] === '*') {
        const afterSlash = globPattern[i + 2] === '/';
        if (afterSlash) {
          regexBody += '(?:.*/)?';
          i += 2;
        } else {
          regexBody += '.*';
          i += 1;
        }
      } else {
        regexBody += '[^/]*';
      }
    } else if (ch === '?') {
      regexBody += '[^/]';
    } else {
      regexBody += escapeRegexLiteral(ch);
    }
  }
  return new RegExp(`^${regexBody}$`);
}

/**
 * Parses `dist/client/.assetsignore` entries into ordered ignore rules
 * supporting comments, negation (`!`), trailing directory slashes, anchored
 * paths, and `*` / `**` / `?` wildcards.
 *
 * @param {string} clientDir
 * @returns {Array<{ negated: boolean, anchored: boolean, dirOnly: boolean, regex: RegExp }>}
 */
function readAssetsIgnorePatterns(clientDir) {
  const ignorePath = path.join(clientDir, '.assetsignore');
  const rules = [];
  if (!fs.existsSync(ignorePath)) return rules;
  const lines = fs.readFileSync(ignorePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const negated = trimmed.startsWith('!');
    let pattern = negated ? trimmed.slice(1).trim() : trimmed;
    if (!pattern) continue;

    const dirOnly = pattern.endsWith('/');
    if (dirOnly) {
      pattern = pattern.replace(/\/+$/, '');
    }
    const hasLeadingSlash = pattern.startsWith('/');
    if (hasLeadingSlash) {
      pattern = pattern.replace(/^\/+/, '');
    }
    if (!pattern) continue;

    const anchored = hasLeadingSlash || pattern.includes('/');
    rules.push({
      negated,
      anchored,
      dirOnly,
      regex: compileGlobToRegex(pattern),
    });
  }
  return rules;
}

/**
 * Evaluates ordered `.assetsignore` rules against a single candidate path.
 *
 * @param {string} relPosix
 * @param {boolean} isDir
 * @param {Array<{ negated: boolean, anchored: boolean, dirOnly: boolean, regex: RegExp }>} rules
 * @param {boolean} initialIgnored
 * @returns {boolean}
 */
function applyIgnoreRules(relPosix, isDir, rules, initialIgnored) {
  const baseName = relPosix.split('/').pop() ?? relPosix;
  let ignored = initialIgnored;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    const target = rule.anchored ? relPosix : baseName;
    if (rule.regex.test(target)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

/**
 * Determines whether a relative client path is excluded by `.assetsignore`.
 *
 * @param {string} clientRelPosix
 * @param {Array<{ negated: boolean, anchored: boolean, dirOnly: boolean, regex: RegExp }>} ignoreRules
 * @returns {boolean}
 */
function isExcludedByAssetsIgnore(clientRelPosix, ignoreRules) {
  if (DEFAULT_ASSETS_IGNORE_METAFILES.has(clientRelPosix)) return true;
  const segments = clientRelPosix.split('/');
  if (segments[0] === '.vite') return true;

  // Evaluate ancestor directories top-down first, matching gitignore/Wrangler
  // semantics where an excluded parent directory blocks re-including children.
  for (let i = 1; i < segments.length; i++) {
    const dirRel = segments.slice(0, i).join('/');
    if (applyIgnoreRules(dirRel, true, ignoreRules, false)) {
      return true;
    }
  }

  return applyIgnoreRules(clientRelPosix, false, ignoreRules, false);
}

/**
 * Finds leaked local filesystem path snippets inside an emitted text file.
 *
 * @param {string} content
 * @param {string[]} forbiddenPrefixes
 * @returns {string[]}
 */
export function findLeakedFilesystemPaths(content, forbiddenPrefixes = []) {
  const findings = new Set();

  for (const prefix of forbiddenPrefixes) {
    if (!prefix) continue;
    const usesBackslashes = prefix.includes('\\');
    const prefixEndsWithSep = prefix.endsWith('/') || prefix.endsWith('\\');
    const tailRe = usesBackslashes
      ? /^(?:[^\s"'`<>()\\]|\\\\|\\(?!["'`nrt0\s]))*/
      : /^[^\s"'`<>()\\]*/;

    let searchFrom = 0;
    let idx;
    while ((idx = content.indexOf(prefix, searchFrom)) !== -1) {
      const prevChar = idx > 0 ? content[idx - 1] : '';
      const afterIdx = idx + prefix.length;
      const nextChar = afterIdx < content.length ? content[afterIdx] : '';

      const validStart = !prevChar || !/[A-Za-z0-9_.-]/.test(prevChar);
      const validBoundaryAfterPrefix =
        prefixEndsWithSep || !nextChar || !/[A-Za-z0-9_.-]/.test(nextChar);

      if (validStart && validBoundaryAfterPrefix) {
        const tailMatch = content.slice(afterIdx).match(tailRe);
        const fullMatch = prefix + (tailMatch ? tailMatch[0] : '');
        findings.add(fullMatch);
        searchFrom = afterIdx + (tailMatch ? tailMatch[0].length : 0);
      } else {
        searchFrom = idx + 1;
      }
    }
  }

  for (const re of [RAW_VINEXT_FONT_CACHE_RE, FILE_URI_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(content)) !== null) {
      findings.add(match[0]);
    }
  }

  for (const re of [UNIX_WORKSTATION_PATH_RE, WINDOWS_BACKSLASH_PATH_RE, WINDOWS_SLASH_PATH_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(content)) !== null) {
      const captured = match[1] ?? match[0];
      if (captured) findings.add(captured);
    }
  }

  const standaloneMatch = content.trim().match(STANDALONE_WINDOWS_SLASH_PATH_RE);
  if (standaloneMatch) {
    findings.add(standaloneMatch[0]);
  }

  return [...findings];
}

/**
 * Strips surrounding quotes, escaped quotes, and whitespace from extracted CSS
 * property values or URLs.
 *
 * @param {string} raw
 * @returns {string}
 */
function unquoteCssValue(raw) {
  let value = raw.trim();
  value = value.replace(/^\\+(['"])/, '$1').replace(/\\+(['"])$/, '$1');
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  return value.replace(/^\\+|\\+$/g, '').trim();
}

/**
 * Extracts `@font-face` declarations with their `font-family` and `url(...)`
 * references from CSS, HTML, or bundled JS strings.
 *
 * @param {string} content
 * @returns {Array<{ family: string, urls: string[] }>}
 */
function extractFontFaceDeclarations(content) {
  const results = [];
  const blockRe = /@font-face\s*\{([^}]*)\}/gi;
  let blockMatch;

  while ((blockMatch = blockRe.exec(content)) !== null) {
    const body = blockMatch[1];
    const familyMatch = body.match(/font-family\s*:\s*([^;}\r\n]+)/i);
    const family = familyMatch ? unquoteCssValue(familyMatch[1].split(',')[0]) : '';

    const urls = [];
    const urlRe = /url\(\s*([^)]+?)\s*\)/gi;
    let urlMatch;
    while ((urlMatch = urlRe.exec(body)) !== null) {
      const cleaned = unquoteCssValue(urlMatch[1]);
      if (cleaned) urls.push(cleaned);
    }

    results.push({ family, urls });
  }

  return results;
}

/**
 * Extracts `preloadUrls: [...]` string items from bundled JS output.
 *
 * @param {string} content
 * @returns {string[]}
 */
function extractJsPreloadUrls(content) {
  const urls = [];
  const arrayRe = /(?:["']preloadUrls["']|\bpreloadUrls)\s*:\s*\[([^\]]*)\]/g;
  let arrayMatch;

  while ((arrayMatch = arrayRe.exec(content)) !== null) {
    const inside = arrayMatch[1];
    const stringRe = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
    let strMatch;
    while ((strMatch = stringRe.exec(inside)) !== null) {
      const val = strMatch[2].replace(/\\\//g, '/').trim();
      if (val) urls.push(val);
    }
  }

  return urls;
}

/**
 * Extracts `<link ... rel="preload" ... as="font" href="...">` URLs and external
 * Google Fonts stylesheet links from emitted HTML files.
 *
 * @param {string} html
 * @returns {{ preloadFontHrefs: string[], externalFontLinks: string[] }}
 */
function extractHtmlFontLinks(html) {
  const preloadFontHrefs = [];
  const externalFontLinks = [];
  const linkRe = /<link\b[^>]*>/gi;
  let match;

  while ((match = linkRe.exec(html)) !== null) {
    const tag = match[0];
    const hrefMatch = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const href = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
    if (!href) continue;

    const isPreload = /\brel\s*=\s*(?:"[^"]*\bpreload\b[^"]*"|'[^']*\bpreload\b[^']*'|preload\b)/i.test(tag);
    const isAsFont = /\bas\s*=\s*(?:"font"|'font'|font\b)/i.test(tag);
    if (isPreload && isAsFont) {
      preloadFontHrefs.push(href);
    }

    const isStylesheet = /\brel\s*=\s*(?:"[^"]*\bstylesheet\b[^"]*"|'[^']*\bstylesheet\b[^']*'|stylesheet\b)/i.test(tag);
    if (isStylesheet && /fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(href)) {
      externalFontLinks.push(href);
    }
  }

  return { preloadFontHrefs, externalFontLinks };
}

/**
 * Extracts all CSS `url(...)` references to font files in `.css` or `.html`.
 *
 * @param {string} content
 * @returns {string[]}
 */
function extractCssFontAssetUrls(content) {
  const urls = [];
  const urlRe = /url\(\s*([^)]+?)\s*\)/gi;
  let match;
  while ((match = urlRe.exec(content)) !== null) {
    const cleaned = unquoteCssValue(match[1]);
    if (!cleaned || cleaned.startsWith('data:')) continue;
    const cleanPath = cleaned.split(/[?#]/)[0];
    if (FONT_ASSET_EXTENSIONS.test(cleanPath) || cleaned.includes(VINEXT_FONT_NAMESPACE)) {
      urls.push(cleaned);
    }
  }
  return urls;
}

/**
 * Extracts all `_vinext_fonts/` URL references from an emitted file.
 *
 * @param {string} content
 * @returns {string[]}
 */
function extractVinextFontUrls(content) {
  const urls = [];
  VINEXT_FONT_URL_RE.lastIndex = 0;
  let match;
  while ((match = VINEXT_FONT_URL_RE.exec(content)) !== null) {
    urls.push(match[0]);
  }
  return urls;
}

/**
 * Validates that a font URL is a valid served root-relative path pointing to an
 * existing, non-empty emitted file inside `dist/client/`.
 *
 * @param {string} rawUrl
 * @param {string} sourceLabel
 * @param {string} clientDir
 * @param {string} canonicalClientDir
 * @param {Array<{ negated: boolean, anchored: boolean, dirOnly: boolean, regex: RegExp }>} assetsIgnorePatterns
 * @param {string[]} forbiddenPrefixes
 * @returns {{ ok: boolean, error?: string, normalizedUrl?: string }}
 */
function verifyFontAssetUrl(
  rawUrl,
  sourceLabel,
  clientDir,
  canonicalClientDir,
  assetsIgnorePatterns,
  forbiddenPrefixes
) {
  const url = rawUrl.trim();
  if (!url) {
    return { ok: false, error: `${sourceLabel}: empty font asset URL` };
  }

  if (/^(?:https?:)?\/\//i.test(url)) {
    return {
      ok: false,
      error: `${sourceLabel}: external font URL is not self-hosted (${url})`,
    };
  }

  if (/^data:/i.test(url)) {
    return {
      ok: false,
      error: `${sourceLabel}: unexpected inline data: font URL (${url.slice(0, 48)}...)`,
    };
  }

  const leaked = findLeakedFilesystemPaths(url, forbiddenPrefixes);
  if (leaked.length > 0) {
    return {
      ok: false,
      error: `${sourceLabel}: local filesystem path leaked into font URL (${url})`,
    };
  }

  if (!url.startsWith('/')) {
    return {
      ok: false,
      error: `${sourceLabel}: font URL must be root-relative starting with "/" (got "${url}")`,
    };
  }

  const cleanUrlPath = url.split(/[?#]/)[0];
  const relSegments = cleanUrlPath.slice(1).split('/').filter(Boolean);
  if (relSegments.length === 0 || relSegments.some((segment) => segment === '..' || segment === '.')) {
    return {
      ok: false,
      error: `${sourceLabel}: invalid font URL path traversal (${url})`,
    };
  }

  const relPosix = relSegments.join('/');
  if (isExcludedByAssetsIgnore(relPosix, assetsIgnorePatterns)) {
    return {
      ok: false,
      error: `${sourceLabel}: font asset "${url}" is excluded by client/.assetsignore`,
    };
  }

  const resolvedPath = path.resolve(clientDir, ...relSegments);
  const relFromClient = path.relative(clientDir, resolvedPath);
  if (!relFromClient || relFromClient.startsWith('..') || path.isAbsolute(relFromClient)) {
    return {
      ok: false,
      error: `${sourceLabel}: font URL escapes dist/client (${url})`,
    };
  }

  if (!fs.existsSync(resolvedPath)) {
    return {
      ok: false,
      error: `${sourceLabel}: referenced font asset does not exist in dist/client (${url} -> ${relPosix})`,
    };
  }

  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    return {
      ok: false,
      error: `${sourceLabel}: failed to stat font asset (${url})`,
    };
  }

  if (!stat.isFile() || stat.size <= 0) {
    return {
      ok: false,
      error: `${sourceLabel}: font asset is missing or empty (${url})`,
    };
  }

  const canonicalTarget = safeRealpath(resolvedPath);
  const canonicalRel = path.relative(canonicalClientDir, canonicalTarget);
  if (!canonicalRel || canonicalRel.startsWith('..') || path.isAbsolute(canonicalRel)) {
    return {
      ok: false,
      error: `${sourceLabel}: font asset resolves outside dist/client (${url})`,
    };
  }

  return { ok: true, normalizedUrl: cleanUrlPath };
}

/**
 * Validates the generated Vinext build output for leaked workstation filesystem
 * paths and broken or missing self-hosted font assets.
 *
 * @param {{
 *   projectRoot?: string;
 *   distDir?: string;
 *   requiredFontFamilies?: string[];
 *   extraForbiddenRoots?: string[];
 * }} [options]
 * @returns {{
 *   ok: boolean;
 *   errors: string[];
 *   checkedFiles: number;
 *   fontReferences: Array<{ family: string; url: string; sourceFile: string }>;
 * }}
 */
export function validateBuildAssets(options = {}) {
  const projectRoot = path.resolve(options.projectRoot ?? process.cwd());
  const canonicalProjectRoot = safeRealpath(projectRoot);
  const distDir = path.resolve(options.distDir ?? path.join(projectRoot, 'dist'));
  const requiredFontFamilies = options.requiredFontFamilies ?? DEFAULT_REQUIRED_FONT_FAMILIES;
  const forbiddenPrefixes = collectForbiddenRootPrefixes(
    projectRoot,
    canonicalProjectRoot,
    options.extraForbiddenRoots ?? []
  );

  const errors = [];
  const fontReferences = [];

  if (!fs.existsSync(distDir) || !fs.statSync(distDir).isDirectory()) {
    errors.push(`Build output directory not found: ${distDir}`);
    return { ok: false, errors, checkedFiles: 0, fontReferences };
  }

  const clientDir = path.join(distDir, 'client');
  const serverDir = path.join(distDir, 'server');
  const canonicalClientDir = safeRealpath(clientDir);

  if (!fs.existsSync(clientDir) || !fs.statSync(clientDir).isDirectory()) {
    errors.push(`Missing client build output directory: ${clientDir}`);
  }
  if (!fs.existsSync(serverDir) || !fs.statSync(serverDir).isDirectory()) {
    errors.push(`Missing server build output directory: ${serverDir}`);
  } else if (!fs.existsSync(path.join(serverDir, 'index.js'))) {
    errors.push(`Missing server entrypoint: ${path.join(serverDir, 'index.js')}`);
  }

  if (errors.length > 0) {
    return { ok: false, errors, checkedFiles: 0, fontReferences };
  }

  const assetsIgnorePatterns = readAssetsIgnorePatterns(clientDir);
  const clientFiles = walkFiles(clientDir);

  // Verify every emitted font file inside dist/client/_next/static/_vinext_fonts (or any _vinext_fonts dir)
  // is non-empty, while keeping a list of emitted font files for summary diagnostics.
  const emittedVinextFontFiles = clientFiles.filter((file) =>
    file.relPosix.split('/').includes(VINEXT_FONT_NAMESPACE) && FONT_ASSET_EXTENSIONS.test(file.relPosix)
  );
  for (const fontFile of emittedVinextFontFiles) {
    if (fontFile.size <= 0) {
      errors.push(`Emitted font asset is empty (0 bytes): dist/client/${fontFile.relPosix}`);
    }
  }

  const allDistFiles = walkFiles(distDir);
  const inspectableFiles = allDistFiles.filter((file) => {
    if (isIgnoredBuildMetadata(file.relPosix)) return false;
    const ext = path.extname(file.relPosix).toLowerCase();
    return INSPECTABLE_EXTENSIONS.has(ext);
  });

  if (inspectableFiles.length === 0) {
    errors.push(`No deployable HTML, CSS, or JS files found under ${distDir}`);
    return { ok: false, errors, checkedFiles: 0, fontReferences };
  }

  /** @type {Map<string, Array<{ url: string, sourceFile: string, valid: boolean }>>} */
  const familyRefs = new Map();
  const seenFontReferenceKeys = new Set();

  for (const file of inspectableFiles) {
    const content = fs.readFileSync(file.absPath, 'utf8');
    const sourceLabel = `dist/${file.relPosix}`;
    const ext = path.extname(file.relPosix).toLowerCase();

    // 1. Check for any leaked workstation paths or raw `.vinext/fonts` cache paths.
    const leakedPaths = findLeakedFilesystemPaths(content, forbiddenPrefixes);
    for (const leaked of leakedPaths) {
      errors.push(`${sourceLabel}: detected local filesystem path "${leaked}"`);
    }

    // 2. Check all `@font-face` blocks (`selfHostedCSS` in JS/server output, CSS, or HTML `<style>`).
    for (const face of extractFontFaceDeclarations(content)) {
      if (face.urls.length === 0) continue;
      for (const rawUrl of face.urls) {
        const result = verifyFontAssetUrl(
          rawUrl,
          `${sourceLabel} (@font-face ${face.family || 'unknown'})`,
          clientDir,
          canonicalClientDir,
          assetsIgnorePatterns,
          forbiddenPrefixes
        );
        if (!result.ok && result.error) {
          errors.push(result.error);
        }
        const familyKey = face.family.toLowerCase();
        if (familyKey) {
          if (!familyRefs.has(familyKey)) familyRefs.set(familyKey, []);
          const resolvedUrl = result.normalizedUrl ?? rawUrl;
          familyRefs.get(familyKey).push({
            url: resolvedUrl,
            sourceFile: sourceLabel,
            valid: result.ok,
          });
          if (result.ok) {
            const refKey = `${familyKey}\0${resolvedUrl}\0${sourceLabel}`;
            if (!seenFontReferenceKeys.has(refKey)) {
              seenFontReferenceKeys.add(refKey);
              fontReferences.push({ family: face.family, url: resolvedUrl, sourceFile: sourceLabel });
            }
          }
        }
      }
    }

    // 3. Check `preloadUrls: [...]` embedded in JS/server bundles and JSON manifests.
    if (ext === '.js' || ext === '.mjs' || ext === '.json') {
      for (const preloadUrl of extractJsPreloadUrls(content)) {
        const result = verifyFontAssetUrl(
          preloadUrl,
          `${sourceLabel} (preloadUrls)`,
          clientDir,
          canonicalClientDir,
          assetsIgnorePatterns,
          forbiddenPrefixes
        );
        if (!result.ok && result.error) {
          errors.push(result.error);
        }
      }
    }

    // 4. Check HTML `<link rel="preload" as="font">` and external Google Fonts `<link>` tags.
    if (ext === '.html' || ext === '.htm') {
      const { preloadFontHrefs, externalFontLinks } = extractHtmlFontLinks(content);
      for (const href of preloadFontHrefs) {
        const result = verifyFontAssetUrl(
          href,
          `${sourceLabel} (<link rel="preload" as="font">)`,
          clientDir,
          canonicalClientDir,
          assetsIgnorePatterns,
          forbiddenPrefixes
        );
        if (!result.ok && result.error) {
          errors.push(result.error);
        }
      }
      for (const extHref of externalFontLinks) {
        errors.push(`${sourceLabel}: external Google Fonts stylesheet link is forbidden in production output (${extHref})`);
      }
    }

    // 5. Check CSS/HTML font `url(...)` references.
    if (ext === '.css' || ext === '.html' || ext === '.htm') {
      for (const cssUrl of extractCssFontAssetUrls(content)) {
        const result = verifyFontAssetUrl(
          cssUrl,
          `${sourceLabel} (CSS url())`,
          clientDir,
          canonicalClientDir,
          assetsIgnorePatterns,
          forbiddenPrefixes
        );
        if (!result.ok && result.error) {
          errors.push(result.error);
        }
      }
    }

    // 6. Check any remaining `_vinext_fonts/` URLs across all inspected files.
    for (const fontUrl of extractVinextFontUrls(content)) {
      const result = verifyFontAssetUrl(
        fontUrl,
        `${sourceLabel} (_vinext_fonts reference)`,
        clientDir,
        canonicalClientDir,
        assetsIgnorePatterns,
        forbiddenPrefixes
      );
      if (!result.ok && result.error) {
        errors.push(result.error);
      }
    }
  }

  // 7. Ensure every required Google Font family (`Inter`, `Lora`) has at least one valid
  // self-hosted `@font-face` reference pointing to an emitted `_vinext_fonts` asset.
  for (const requiredFamily of requiredFontFamilies) {
    const refs = familyRefs.get(requiredFamily.toLowerCase()) ?? [];
    const validSelfHosted = refs.filter(
      (ref) => ref.valid && ref.url.includes(`/${VINEXT_FONT_NAMESPACE}/`)
    );
    if (validSelfHosted.length === 0) {
      errors.push(
        `Required self-hosted font "${requiredFamily}" has no valid emitted /${VINEXT_FONT_NAMESPACE}/ asset reference in build output`
      );
    }
  }

  const dedupedErrors = [...new Set(errors)];
  return {
    ok: dedupedErrors.length === 0,
    errors: dedupedErrors,
    checkedFiles: inspectableFiles.length,
    fontReferences,
  };
}

/**
 * Parses CLI flags (`--root <path>`, `--dist <path>`).
 *
 * @param {string[]} argv
 * @returns {{ projectRoot?: string; distDir?: string }}
 */
function parseCliArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      options.projectRoot = argv[++i];
    } else if (arg === '--dist' && argv[i + 1]) {
      options.distDir = argv[++i];
    }
  }
  return options;
}

function runCli() {
  const cliOptions = parseCliArgs(process.argv.slice(2));
  const result = validateBuildAssets(cliOptions);

  if (!result.ok) {
    console.error('\n[build-guard] Font & asset build validation FAILED:');
    for (const error of result.errors) {
      console.error(`  - ${error}`);
    }
    console.error(
      '\nHint: If .vinext/fonts contains stale absolute paths (e.g. after switching between symlink and physical paths), remove frontend/.vinext/fonts and re-run npm run build.\n'
    );
    process.exit(1);
  }

  const verifiedCount = result.fontReferences.length;
  console.log(
    `[build-guard] Verified ${result.checkedFiles} build output files and ${verifiedCount} self-hosted font face references with zero local path leaks.`
  );
}

const isMainEntry =
  process.argv[1] && import.meta.url === pathToFileURL(safeRealpath(process.argv[1])).href;

if (isMainEntry) {
  runCli();
}
