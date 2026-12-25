// Set this to your public GitHub repository ("owner/repo") after publishing so
// all download buttons point automatically to the latest verified stable GitHub Release.
const GITHUB_REPO = "";

(async () => {
  const verEl = document.getElementById("site-version");
  const dlTitle = document.getElementById("dl-title");
  const dlMeta = document.getElementById("dl-meta");
  const dlNotice = document.getElementById("dl-notice");
  const dlBtn = document.getElementById("primary-download-link");
  const heroBtn = document.getElementById("hero-download-btn");
  const navBtn = document.getElementById("nav-download-btn");
  const relLink = document.getElementById("releases-page-link");

  if (!GITHUB_REPO) return;

  const releasesUrl = `https://github.com/${GITHUB_REPO}/releases`;
  relLink.href = releasesUrl;
  dlNotice.textContent = "Checking latest verified stable GitHub Release…";

  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const tag = String(data.tag_name || "v6.0.0");
    const exe = (data.assets || []).find((a) => String(a.name || "").toLowerCase().endsWith(".exe"));
    const downloadUrl =
      exe && String(exe.browser_download_url || "").startsWith("https://")
        ? exe.browser_download_url
        : data.html_url || releasesUrl;

    verEl.textContent = tag;
    dlTitle.textContent = `JARVIS AI ${tag} — Windows x64 Installer`;
    navBtn.textContent = `Download ${tag}`;
    dlBtn.href = downloadUrl;
    heroBtn.href = downloadUrl;
    navBtn.href = downloadUrl;
    const digest = exe && exe.digest ? ` · ${exe.digest.slice(0, 26)}…` : "";
    dlMeta.textContent = `${exe ? exe.name : "Windows Installer"} · Official GitHub Release${digest}`;
    dlNotice.hidden = true;
  } catch {
    dlBtn.href = `${releasesUrl}/latest`;
    dlNotice.textContent = "Could not fetch live release metadata right now — use the link to open GitHub Releases directly.";
  }
})();
