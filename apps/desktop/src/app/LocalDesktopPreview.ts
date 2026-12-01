// A separate local client must not acquire the installed app's profile or host integrations.
const LOCAL_PREVIEW_VERSION = /^[^-+]+-local-preview\.\d{8}\.\d+$/;

export const LOCAL_PREVIEW_APP_ID = "co.glopyglerky.t3code.cellular-preview";
export const LOCAL_PREVIEW_PRODUCT_NAME = "T3 Code (Cellular Preview)";
export const LOCAL_PREVIEW_PROFILE_NAME = "T3 Code Cellular Preview";
export const LOCAL_PREVIEW_HOME_NAME = ".t3-cellular-preview";
export const LOCAL_PREVIEW_PACKAGE_NAME = "t3code-cellular-preview";
export const LOCAL_PREVIEW_UPDATES_DISABLED =
  "This local preview is updated by installing another reviewed preview build.";

export function isLocalDesktopPreviewVersion(version: string): boolean {
  return LOCAL_PREVIEW_VERSION.test(version);
}

export function resolveDesktopCompileCacheDirectory(
  packageMetadata: unknown,
  cacheRoot: string,
  joinPath: (...paths: string[]) => string,
): string | undefined {
  if (typeof packageMetadata !== "object" || packageMetadata === null) return undefined;
  const { name, version } = packageMetadata as { name?: unknown; version?: unknown };
  if (
    name === LOCAL_PREVIEW_PACKAGE_NAME ||
    (typeof version === "string" && isLocalDesktopPreviewVersion(version))
  ) {
    return joinPath(cacheRoot, LOCAL_PREVIEW_PACKAGE_NAME, "compile-cache");
  }
  return typeof version === "string" ? joinPath(cacheRoot, "t3code", "compile-cache") : undefined;
}
