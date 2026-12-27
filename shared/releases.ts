// Releases are public. Never send account data or open a URL supplied by release notes.
export const releasePage = "https://github.com/Termium-tech/desktop/releases";
export const releaseFeed = "https://api.github.com/repos/Termium-tech/desktop/releases?per_page=20";
export const platforms = ["windows-x64-setup.exe", "macos-arm64.dmg", "macos-x64.dmg"] as const;
export type Platform = (typeof platforms)[number];
export type Artifact = { name: string; url: string; size: number; sha256?: string };
export type Release = {
  version: string;
  date: number;
  url: string;
  files: Partial<Record<Platform, Artifact>>;
};

const stable = /^v(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
export function byVersion(a: string, b: string) {
  const x = a.split(".").map(Number),
    y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && !!value && !Array.isArray(value);
}
export function parseReleases(data: unknown): Release[] {
  if (!Array.isArray(data)) throw Error("Invalid release list");
  const results: Release[] = [];
  for (const row of data) {
    if (
      !record(row) ||
      row.draft !== false ||
      row.prerelease !== false ||
      typeof row.tag_name !== "string" ||
      !stable.test(row.tag_name) ||
      typeof row.published_at !== "string" ||
      !Array.isArray(row.assets)
    )
      continue;
    const date = Date.parse(row.published_at),
      version = row.tag_name.slice(1);
    if (!Number.isFinite(date) || results.some((x) => x.version === version)) continue;
    const files: Release["files"] = {};
    for (const platform of platforms) {
      const name = "termium-" + version + "-" + platform;
      const asset: unknown = row.assets.find((a: unknown) => record(a) && a.name === name);
      if (
        !record(asset) ||
        asset.state !== "uploaded" ||
        typeof asset.size !== "number" ||
        !Number.isSafeInteger(asset.size) ||
        asset.size <= 0
      )
        continue;
      const digest =
        typeof asset.digest === "string" && /^sha256:[a-f0-9]{64}$/.test(asset.digest)
          ? asset.digest.slice(7)
          : undefined;
      files[platform] = {
        name,
        size: asset.size,
        sha256: digest,
        url: releasePage + "/download/" + row.tag_name + "/" + name,
      };
    }
    if (Object.keys(files).length)
      results.push({ version, date, files, url: releasePage + "/tag/" + row.tag_name });
  }
  return results.sort((a, b) => byVersion(b.version, a.version));
}

let cached: { releases: Release[]; until: number } | undefined;
export async function releases(signal: AbortSignal) {
  if (cached && cached.until > Date.now()) return cached.releases;
  const response = await fetch(releaseFeed, {
    signal,
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw Error("GitHub API " + response.status);
  const rows = parseReleases(await response.json());
  if (rows.length) cached = { releases: rows, until: Date.now() + 5 * 60_000 };
  return rows;
}
