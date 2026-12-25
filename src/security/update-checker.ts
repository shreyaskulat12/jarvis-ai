import crypto from 'node:crypto';

export interface UpdateCheckResult {
  configured: boolean;
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseUrl: string | null;
  downloadUrl: string | null;
  sha256: string | null;
  publishedAt: string | null;
  message: string;
}

const REPO_REGEX = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;

export function parseSemver(v: string): [number, number, number] {
  const clean = v.trim().replace(/^v/i, '').split('-')[0];
  const parts = clean.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const [la, lb, lc] = parseSemver(latest);
  const [ca, cb, cc] = parseSemver(current);
  if (la !== ca) return la > ca;
  if (lb !== cb) return lb > cb;
  return lc > cc;
}

export function isTrustedReleaseUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === 'github.com' || h.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

export function verifyFileSha256(bytes: Buffer, expectedHex: string): boolean {
  const actual = crypto.createHash('sha256').update(bytes).digest('hex').toLowerCase();
  const expected = expectedHex.trim().toLowerCase().replace(/^sha256:/, '');
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

/**
 * Checks GitHub Releases API over HTTPS for a newer JARVIS AI release.
 * Never auto-downloads or auto-installs — returns verified metadata for user approval.
 */
export async function checkForUpdates(
  currentVersion: string,
  githubRepo: string
): Promise<UpdateCheckResult> {
  const repo = (githubRepo || '').trim();
  if (!repo) {
    return {
      configured: false,
      updateAvailable: false,
      currentVersion,
      latestVersion: null,
      releaseName: null,
      releaseNotes: null,
      releaseUrl: null,
      downloadUrl: null,
      sha256: null,
      publishedAt: null,
      message: 'Update repository is not configured yet. Set updates.githubRepo ("owner/repo") after publishing to GitHub Releases.',
    };
  }
  if (!REPO_REGEX.test(repo)) {
    return {
      configured: false,
      updateAvailable: false,
      currentVersion,
      latestVersion: null,
      releaseName: null,
      releaseNotes: null,
      releaseUrl: null,
      downloadUrl: null,
      sha256: null,
      publishedAt: null,
      message: `Invalid GitHub repository format "${repo}". Expected "owner/repo".`,
    };
  }

  const endpoint = `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetch(endpoint, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': `JARVIS-AI/${currentVersion}`,
    },
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    return {
      configured: true,
      updateAvailable: false,
      currentVersion,
      latestVersion: null,
      releaseName: null,
      releaseNotes: null,
      releaseUrl: null,
      downloadUrl: null,
      sha256: null,
      publishedAt: null,
      message: res.status === 404
        ? `No published GitHub release found for ${repo}.`
        : `Update check failed (HTTP ${res.status}).`,
    };
  }

  const data = (await res.json()) as {
    tag_name?: string;
    name?: string;
    body?: string;
    html_url?: string;
    published_at?: string;
    assets?: Array<{ name?: string; browser_download_url?: string; digest?: string }>;
  };

  const latestTag = String(data.tag_name ?? '').trim();
  const latestVersion = latestTag.replace(/^v/i, '');
  const updateAvailable = latestVersion ? isNewerVersion(latestVersion, currentVersion) : false;
  const exeAsset = (data.assets ?? []).find((a) => String(a.name ?? '').toLowerCase().endsWith('.exe'));
  const downloadUrl =
    exeAsset?.browser_download_url && isTrustedReleaseUrl(exeAsset.browser_download_url)
      ? exeAsset.browser_download_url
      : null;
  const releaseUrl =
    data.html_url && isTrustedReleaseUrl(data.html_url) ? data.html_url : null;
  const sha256 = exeAsset?.digest?.startsWith('sha256:') ? exeAsset.digest : null;

  return {
    configured: true,
    updateAvailable,
    currentVersion,
    latestVersion: latestVersion || null,
    releaseName: data.name ?? latestTag,
    releaseNotes: String(data.body ?? '').slice(0, 2000),
    releaseUrl,
    downloadUrl,
    sha256,
    publishedAt: data.published_at ?? null,
    message: updateAvailable
      ? `JARVIS AI v${latestVersion} is available (current: v${currentVersion}). Review release notes before updating.`
      : `You are on the latest version (v${currentVersion}).`,
  };
}
