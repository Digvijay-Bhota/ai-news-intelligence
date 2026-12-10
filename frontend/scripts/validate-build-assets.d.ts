export interface ValidateBuildAssetsOptions {
  projectRoot?: string;
  distDir?: string;
  requiredFontFamilies?: string[];
  extraForbiddenRoots?: string[];
}

export interface VerifiedFontReference {
  family: string;
  url: string;
  sourceFile: string;
}

export interface ValidateBuildAssetsResult {
  ok: boolean;
  errors: string[];
  checkedFiles: number;
  fontReferences: VerifiedFontReference[];
}

export function findLeakedFilesystemPaths(
  content: string,
  forbiddenPrefixes?: string[]
): string[];

export function validateBuildAssets(
  options?: ValidateBuildAssetsOptions
): ValidateBuildAssetsResult;
