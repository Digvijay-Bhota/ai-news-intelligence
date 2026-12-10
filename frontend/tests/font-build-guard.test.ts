/**
 * Regression tests for the Vinext font & asset build guard.
 *
 * Covers leaked workstation filesystem paths (including symlink vs canonical
 * physical workspace mismatches), missing/empty self-hosted Inter/Lora font
 * files, broken preload links, and CLI exit status behavior.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findLeakedFilesystemPaths,
  validateBuildAssets,
} from '../scripts/validate-build-assets.mjs';

const VALIDATOR_SCRIPT = path.resolve(process.cwd(), 'scripts/validate-build-assets.mjs');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(targetPath: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, content);
}

interface FixtureOptions {
  interCssUrl?: string;
  loraCssUrl?: string;
  interPreloadUrl?: string;
  loraPreloadUrl?: string;
  includeInterFontFile?: boolean;
  includeLoraFontFile?: boolean;
  interFileBytes?: Buffer;
  omitInterFontFace?: boolean;
  omitLoraFontFace?: boolean;
  clientCssContent?: string;
  clientJsContent?: string;
  clientHtmlContent?: string;
  ssrJsContent?: string;
  assetsIgnoreContent?: string;
}

/**
 * Creates a realistic minimal `dist/` layout matching `vinext build` output
 * for Cloudflare Workers so individual regression cases can mutate one piece.
 */
function createBuildFixture(projectRoot: string, options: FixtureOptions = {}): string {
  const distDir = path.join(projectRoot, 'dist');
  const interUrl =
    options.interCssUrl ?? '/_next/static/_vinext_fonts/inter-9df0d028785c/inter-85f3b60b.woff2';
  const loraUrl =
    options.loraCssUrl ?? '/_next/static/_vinext_fonts/lora-623521a18c76/lora-8e7e0514.woff2';
  const interPreload = options.interPreloadUrl ?? interUrl;
  const loraPreload = options.loraPreloadUrl ?? loraUrl;

  if (options.includeInterFontFile !== false) {
    writeFile(
      path.join(distDir, 'client/_next/static/_vinext_fonts/inter-9df0d028785c/inter-85f3b60b.woff2'),
      options.interFileBytes ?? Buffer.from('wOF2-mock-inter-font-data')
    );
  }
  if (options.includeLoraFontFile !== false) {
    writeFile(
      path.join(distDir, 'client/_next/static/_vinext_fonts/lora-623521a18c76/lora-8e7e0514.woff2'),
      Buffer.from('wOF2-mock-lora-font-data')
    );
  }

  writeFile(
    path.join(distDir, 'client/.assetsignore'),
    options.assetsIgnoreContent ?? 'wrangler.json\n.dev.vars\n.vite\n'
  );
  writeFile(
    path.join(distDir, 'client/.vite/manifest.json'),
    JSON.stringify({ sourceRoot: '/home/ci-builder/workspace/frontend' })
  );
  writeFile(
    path.join(distDir, 'client/_next/static/css/index.css'),
    options.clientCssContent ?? 'body{font-family:var(--font-sans)}'
  );
  writeFile(
    path.join(distDir, 'client/_next/static/chunks/app.js'),
    options.clientJsContent ?? 'const routes={e:/api/v1/feed,home:"/home/feed",tmp:"/tmp/preview"};'
  );

  if (options.clientHtmlContent !== undefined) {
    writeFile(path.join(distDir, 'client/index.html'), options.clientHtmlContent);
  }

  const interBlock = options.omitInterFontFace
    ? ''
    : `Lg=Pg({subsets:[\`latin\`],_vinext:{font:{selfHostedCSS:\`/* latin */
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url(${interUrl}) format('woff2');
}
\`,preloadUrls:[\`${interPreload}\`],adjustedFallbackCSS:\`@font-face {
  font-family: 'Inter Fallback';
  src: local("Arial");
}
\`}}}),`;

  const loraBlock = options.omitLoraFontFace
    ? ''
    : `Rg=Fg({subsets:[\`latin\`],_vinext:{font:{selfHostedCSS:\`/* latin */
@font-face {
  font-family: 'Lora';
  font-style: normal;
  font-weight: 400 700;
  font-display: swap;
  src: url(${loraUrl}) format('woff2');
}
\`,preloadUrls:[\`${loraPreload}\`],adjustedFallbackCSS:\`@font-face {
  font-family: 'Lora Fallback';
  src: local("Times New Roman");
}
\`}}});`;

  const serverBundle = [
    'function buildGoogleFontsUrl(e){return `https://fonts.googleapis.com/css2?family=${e.replace(/ /g,`+`)}`}',
    interBlock,
    loraBlock,
  ].join('\n');

  writeFile(path.join(distDir, 'server/index.js'), serverBundle);
  writeFile(
    path.join(distDir, 'server/ssr/index.js'),
    options.ssrJsContent ?? 'export const ssrReady = true;'
  );
  writeFile(
    path.join(distDir, 'server/wrangler.json'),
    JSON.stringify({
      configPath: path.join(projectRoot, 'wrangler.toml'),
      userConfigPath: path.join(projectRoot, 'wrangler.toml'),
      name: 'frontend',
    })
  );
  writeFile(path.join(distDir, 'server/.vite/manifest.json'), '{}');

  return distDir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('validateBuildAssets', () => {
  it('passes on a clean self-hosted build and ignores legitimate build metadata and app routes', () => {
    const root = createTempDir('vinext-guard-valid-');
    const frontendDir = path.join(root, 'frontend');
    createBuildFixture(frontendDir);

    const result = validateBuildAssets({ projectRoot: frontendDir });

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.fontReferences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          family: 'Inter',
          url: '/_next/static/_vinext_fonts/inter-9df0d028785c/inter-85f3b60b.woff2',
        }),
        expect.objectContaining({
          family: 'Lora',
          url: '/_next/static/_vinext_fonts/lora-623521a18c76/lora-8e7e0514.woff2',
        }),
      ])
    );
  });

  it('works via both a symlink path and the canonical physical path, and detects leaks of either', () => {
    const base = createTempDir('vinext-guard-symlink-');
    const physicalRepo = path.join(base, 'physical-storage', 'repo');
    const physicalFrontend = path.join(physicalRepo, 'frontend');
    const symlinkRepo = path.join(base, 'shortcut-repo');
    const symlinkFrontend = path.join(symlinkRepo, 'frontend');

    fs.mkdirSync(physicalFrontend, { recursive: true });
    fs.symlinkSync(physicalRepo, symlinkRepo, 'dir');

    createBuildFixture(physicalFrontend);

    // Valid build must pass regardless of whether validation runs from symlink or physical path.
    expect(validateBuildAssets({ projectRoot: symlinkFrontend }).ok).toBe(true);
    expect(validateBuildAssets({ projectRoot: physicalFrontend }).ok).toBe(true);

    // Leak canonical physical path while validating from the symlink path.
    const leakedPhysicalFont = `${physicalFrontend}/.vinext/fonts/inter-9df0d028785c/inter-85f3b60b.woff2`;
    createBuildFixture(physicalFrontend, { interCssUrl: leakedPhysicalFont });
    const symlinkResult = validateBuildAssets({ projectRoot: symlinkFrontend });
    expect(symlinkResult.ok).toBe(false);
    expect(symlinkResult.errors.join('\n')).toContain(leakedPhysicalFont);

    // Leak symlink path while validating from the canonical physical path (original regression).
    const leakedSymlinkFont = `${symlinkFrontend}/.vinext/fonts/lora-623521a18c76/lora-8e7e0514.woff2`;
    createBuildFixture(physicalFrontend, { loraCssUrl: leakedSymlinkFont });
    const physicalResult = validateBuildAssets({ projectRoot: physicalFrontend });
    expect(physicalResult.ok).toBe(false);
    expect(physicalResult.errors.join('\n')).toContain(leakedSymlinkFont);
  });

  it('fails when stale migrated workstation paths appear in HTML, CSS, client JS, or server JS', () => {
    const staleUnixPath = '/home/someone-else/projects/ai-news-intelligence/frontend/.vinext/fonts/inter-9df0d028785c/inter-85f3b60b.woff2';
    const staleMacPath = '/Users/alice/code/frontend/.vinext/fonts/lora-623521a18c76/lora-8e7e0514.woff2';
    const staleWinPath = 'C:\\Users\\bob\\work\\frontend\\.vinext\\fonts\\inter-9df0d028785c\\inter-85f3b60b.woff2';
    const staleFileUri = 'file:///mnt/old-disk/frontend/.vinext/fonts/lora-623521a18c76/lora-8e7e0514.woff2';

    const root1 = createTempDir('vinext-guard-html-');
    createBuildFixture(root1, {
      clientHtmlContent: `<html><head><link rel="preload" as="font" href="${staleUnixPath}" /></head></html>`,
    });
    expect(validateBuildAssets({ projectRoot: root1 }).ok).toBe(false);

    const root2 = createTempDir('vinext-guard-css-');
    createBuildFixture(root2, {
      clientCssContent: `@font-face{font-family:'Lora';src:url(${staleMacPath}) format('woff2');}`,
    });
    expect(validateBuildAssets({ projectRoot: root2 }).ok).toBe(false);

    const root3 = createTempDir('vinext-guard-client-js-');
    createBuildFixture(root3, {
      clientJsContent: `export const fontPath = "${staleWinPath.replace(/\\/g, '\\\\')}";`,
    });
    expect(validateBuildAssets({ projectRoot: root3 }).ok).toBe(false);

    const root4 = createTempDir('vinext-guard-ssr-js-');
    createBuildFixture(root4, {
      ssrJsContent: `export const leaked = "${staleFileUri}";`,
    });
    expect(validateBuildAssets({ projectRoot: root4 }).ok).toBe(false);
  });

  it('fails when Inter or Lora font files are missing, empty, or ignored in dist/client', () => {
    const missingRoot = createTempDir('vinext-guard-missing-woff2-');
    createBuildFixture(missingRoot, { includeInterFontFile: false });
    const missingResult = validateBuildAssets({ projectRoot: missingRoot });
    expect(missingResult.ok).toBe(false);
    expect(missingResult.errors.some((e) => e.includes('does not exist'))).toBe(true);

    const emptyRoot = createTempDir('vinext-guard-empty-woff2-');
    createBuildFixture(emptyRoot, { interFileBytes: Buffer.alloc(0) });
    const emptyResult = validateBuildAssets({ projectRoot: emptyRoot });
    expect(emptyResult.ok).toBe(false);
    expect(emptyResult.errors.some((e) => e.includes('empty'))).toBe(true);

    const ignoredRoot = createTempDir('vinext-guard-ignored-');
    createBuildFixture(ignoredRoot, { assetsIgnoreContent: '_next\n' });
    const ignoredResult = validateBuildAssets({ projectRoot: ignoredRoot });
    expect(ignoredResult.ok).toBe(false);
    expect(ignoredResult.errors.some((e) => e.includes('.assetsignore'))).toBe(true);
  });

  it('fails when self-hosted Inter or Lora falls back to CDN or is missing from emitted bundles', () => {
    const noInterRoot = createTempDir('vinext-guard-no-inter-');
    createBuildFixture(noInterRoot, { omitInterFontFace: true });
    const noInterResult = validateBuildAssets({ projectRoot: noInterRoot });
    expect(noInterResult.ok).toBe(false);
    expect(noInterResult.errors.some((e) => e.includes('Inter'))).toBe(true);

    const cdnFallbackRoot = createTempDir('vinext-guard-cdn-');
    createBuildFixture(cdnFallbackRoot, {
      loraCssUrl: 'https://fonts.gstatic.com/s/lora/v35/0QIvMX1D_JOuMwr7Iw.woff2',
    });
    const cdnResult = validateBuildAssets({ projectRoot: cdnFallbackRoot });
    expect(cdnResult.ok).toBe(false);
    expect(cdnResult.errors.some((e) => e.includes('external font URL'))).toBe(true);

    const brokenPreloadRoot = createTempDir('vinext-guard-preload-');
    createBuildFixture(brokenPreloadRoot, {
      interPreloadUrl: '/_next/static/_vinext_fonts/inter-9df0d028785c/missing.woff2',
    });
    const preloadResult = validateBuildAssets({ projectRoot: brokenPreloadRoot });
    expect(preloadResult.ok).toBe(false);
    expect(preloadResult.errors.some((e) => e.includes('preloadUrls'))).toBe(true);
  });

  it('exits zero on valid builds and non-zero via CLI on broken builds from symlink or physical cwd', () => {
    const base = createTempDir('vinext-guard-cli-');
    const physicalFrontend = path.join(base, 'real', 'frontend');
    const symlinkFrontend = path.join(base, 'link-frontend');
    fs.mkdirSync(physicalFrontend, { recursive: true });
    fs.symlinkSync(physicalFrontend, symlinkFrontend, 'dir');

    createBuildFixture(physicalFrontend);
    const okOut = execFileSync(process.execPath, [VALIDATOR_SCRIPT], {
      cwd: symlinkFrontend,
      encoding: 'utf8',
    });
    expect(okOut).toContain('Verified');

    createBuildFixture(physicalFrontend, {
      interCssUrl: '/home/old-user/workspace/frontend/.vinext/fonts/inter-9df0d028785c/inter-85f3b60b.woff2',
    });

    let caughtError: { status?: number; stderr?: string } | undefined;
    try {
      execFileSync(process.execPath, [VALIDATOR_SCRIPT], {
        cwd: physicalFrontend,
        encoding: 'utf8',
      });
    } catch (err) {
      caughtError = err as { status?: number; stderr?: string };
    }

    expect(caughtError).toBeDefined();
    expect(caughtError?.status).toBe(1);
    expect(caughtError?.stderr).toContain('build-guard');
    expect(caughtError?.stderr).toContain('.vinext/fonts');
  });

  it('findLeakedFilesystemPaths ignores two-segment app routes and JS regex literals', () => {
    const cleanSample =
      'const routes={e:/api/v1/feed,r:/topics/ai,home:"/home/feed",tmp:"/tmp/view"};';
    expect(findLeakedFilesystemPaths(cleanSample)).toEqual([]);

    const dirtySample =
      'src: url(/opt/build/agent/frontend/.vinext/fonts/inter-abc/inter.woff2); const x = "C:/Users/dev/app/font.woff2";';
    const leaked = findLeakedFilesystemPaths(dirtySample);
    expect(leaked.length).toBeGreaterThanOrEqual(2);
  });

  it('validates JSON-quoted preloadUrls in JS bundles and JSON manifests', () => {
    const validRoot = createTempDir('vinext-guard-json-preload-ok-');
    const validDist = createBuildFixture(validRoot, {
      clientJsContent: JSON.stringify({
        preloadUrls: ['/_next/static/_vinext_fonts/inter-9df0d028785c/inter-85f3b60b.woff2'],
      }),
    });
    writeFile(
      path.join(validDist, 'server/font-manifest.json'),
      JSON.stringify({
        preloadUrls: ['/_next/static/_vinext_fonts/lora-623521a18c76/lora-8e7e0514.woff2'],
      })
    );
    expect(validateBuildAssets({ projectRoot: validRoot })).toMatchObject({ ok: true, errors: [] });

    const brokenJsRoot = createTempDir('vinext-guard-json-preload-js-');
    createBuildFixture(brokenJsRoot, {
      clientJsContent:
        'export const meta = {"preloadUrls": ["/_next/static/_vinext_fonts/inter-9df0d028785c/missing.woff2"]};',
    });
    const brokenJsResult = validateBuildAssets({ projectRoot: brokenJsRoot });
    expect(brokenJsResult.ok).toBe(false);
    expect(brokenJsResult.errors.some((e) => e.includes('(preloadUrls)'))).toBe(true);

    const brokenJsonRoot = createTempDir('vinext-guard-json-preload-manifest-');
    const brokenJsonDist = createBuildFixture(brokenJsonRoot);
    writeFile(
      path.join(brokenJsonDist, 'server/font-manifest.json'),
      JSON.stringify({
        preloadUrls: ['/_next/static/_vinext_fonts/lora-623521a18c76/missing.woff2'],
      })
    );
    const brokenJsonResult = validateBuildAssets({ projectRoot: brokenJsonRoot });
    expect(brokenJsonResult.ok).toBe(false);
    expect(
      brokenJsonResult.errors.some(
        (e) => e.includes('dist/server/font-manifest.json (preloadUrls)') && e.includes('does not exist')
      )
    ).toBe(true);
  });

  it('supports .assetsignore wildcards, directory rules, and gitignore negation semantics', () => {
    const extGlobRoot = createTempDir('vinext-guard-ignore-ext-');
    createBuildFixture(extGlobRoot, { assetsIgnoreContent: '*.woff2\n' });
    const extGlobResult = validateBuildAssets({ projectRoot: extGlobRoot });
    expect(extGlobResult.ok).toBe(false);
    expect(extGlobResult.errors.some((e) => e.includes('.assetsignore'))).toBe(true);

    const deepGlobRoot = createTempDir('vinext-guard-ignore-deep-');
    createBuildFixture(deepGlobRoot, {
      assetsIgnoreContent: '_next/static/_vinext_fonts/**/*.woff2\n',
    });
    expect(validateBuildAssets({ projectRoot: deepGlobRoot }).ok).toBe(false);

    const dirWildcardRoot = createTempDir('vinext-guard-ignore-dirwild-');
    createBuildFixture(dirWildcardRoot, {
      assetsIgnoreContent: '_next/static/_vinext_fonts/*\n',
    });
    expect(validateBuildAssets({ projectRoot: dirWildcardRoot }).ok).toBe(false);

    const negatedFileRoot = createTempDir('vinext-guard-ignore-negate-file-');
    createBuildFixture(negatedFileRoot, {
      assetsIgnoreContent: '*.woff2\n!inter-85f3b60b.woff2\n!lora-8e7e0514.woff2\n',
    });
    expect(validateBuildAssets({ projectRoot: negatedFileRoot })).toMatchObject({
      ok: true,
      errors: [],
    });

    const negatedUnderIgnoredDirRoot = createTempDir('vinext-guard-ignore-negate-dir-');
    createBuildFixture(negatedUnderIgnoredDirRoot, {
      assetsIgnoreContent:
        '_next/\n!_next/static/_vinext_fonts/inter-9df0d028785c/inter-85f3b60b.woff2\n!_next/static/_vinext_fonts/lora-623521a18c76/lora-8e7e0514.woff2\n',
    });
    expect(validateBuildAssets({ projectRoot: negatedUnderIgnoredDirRoot }).ok).toBe(false);
  });

  it('reports all distinct filesystem-path matches under a prefix and handles Windows paths', () => {
    const multiSample =
      'const a="/custom-ci/my workspace/frontend/inter.woff2"; const b="/custom-ci/my workspace/frontend/lora.woff2";';
    const multiMatches = findLeakedFilesystemPaths(multiSample, ['/custom-ci/my workspace/frontend']);
    expect(multiMatches).toEqual([
      '/custom-ci/my workspace/frontend/inter.woff2',
      '/custom-ci/my workspace/frontend/lora.woff2',
    ]);

    expect(
      findLeakedFilesystemPaths('C:/Users/dev/frontend/.vinext/fonts/inter.woff2')
    ).toContain('C:/Users/dev/frontend/.vinext/fonts/inter.woff2');
    expect(
      findLeakedFilesystemPaths('src: url( C:/Users/dev/app/font.woff2 ) format("woff2");')
    ).toContain('C:/Users/dev/app/font.woff2');
    expect(
      findLeakedFilesystemPaths(
        'export const p = "C:\\\\Users\\\\dev\\\\frontend\\\\font.woff2";',
        ['C:\\Users\\dev\\frontend']
      )
    ).toContain('C:\\\\Users\\\\dev\\\\frontend\\\\font.woff2');
  });

  it('avoids false positives on regex literals, segment-adjacent routes, and nested wrangler metadata', () => {
    const cleanBundle = [
      'const re={e:/home/v1/feed,t:/tmp/v1/items,r:/opt/a/b};',
      'const routes=["/home/user-guide","https://example.com/home/user/docs"];',
    ].join('\n');
    expect(findLeakedFilesystemPaths(cleanBundle, ['/home/user'])).toEqual([]);

    const root = createTempDir('vinext-guard-meta-');
    const distDir = createBuildFixture(root);
    writeFile(
      path.join(distDir, 'server/ssr/wrangler.json'),
      JSON.stringify({ configPath: '/home/ci/workspace/frontend/wrangler.toml' })
    );
    expect(validateBuildAssets({ projectRoot: root })).toMatchObject({ ok: true, errors: [] });
  });
});
