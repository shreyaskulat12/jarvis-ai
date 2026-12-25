// Public GitHub repository serving releases and GitHub Pages (/jarvis-ai/).
const GITHUB_REPO = "shreyaskulat12/jarvis-ai";
const RELEASES_URL = `https://github.com/${GITHUB_REPO}/releases`;
const LATEST_RELEASE_URL = `${RELEASES_URL}/latest`;

function initResponsiveNavbar() {
  const header = document.querySelector(".site-header");
  const inner = header?.querySelector(".header-inner");
  const menuButton = header?.querySelector(".menu-button");
  const menu = document.getElementById("site-menu");
  if (!header || !inner || !menuButton || !menu) return;

  const supportsPopover = Object.hasOwn(HTMLElement.prototype, "popover");
  let lastHeaderWidth = 0;

  function syncMenuAria() {
    const isOpen = supportsPopover
      ? menu.matches(":popover-open")
      : menu.getAttribute("data-fallback-open") === "true";
    menuButton.setAttribute("aria-expanded", String(isOpen));
  }

  function closeMenu() {
    if (header.classList.contains("is-wide")) return;
    if (supportsPopover) {
      if (menu.matches(":popover-open") && typeof menu.hidePopover === "function") {
        menu.hidePopover();
      }
    } else {
      menu.removeAttribute("data-fallback-open");
      syncMenuAria();
    }
  }

  function measure(forceMeasure) {
    const currentWidth = header.getBoundingClientRect().width;
    const isCurrentlyWide = header.classList.contains("is-wide");
    if (!forceMeasure && !isCurrentlyWide && currentWidth <= lastHeaderWidth) {
      return;
    }
    lastHeaderWidth = currentWidth;

    const wasOpen = supportsPopover
      ? menu.matches(":popover-open")
      : menu.getAttribute("data-fallback-open") === "true";

    header.classList.add("is-measuring");
    header.classList.add("is-wide");
    menu.removeAttribute("popover");
    menu.removeAttribute("data-fallback-open");

    const fitsInline = inner.scrollWidth <= inner.clientWidth;
    if (fitsInline) {
      menuButton.setAttribute("aria-expanded", "false");
    } else {
      header.classList.remove("is-wide");
      if (supportsPopover) {
        menu.setAttribute("popover", "auto");
        if (wasOpen && typeof menu.showPopover === "function") {
          menu.showPopover();
        }
      } else if (wasOpen) {
        menu.setAttribute("data-fallback-open", "true");
      }
      syncMenuAria();
    }

    requestAnimationFrame(() => header.classList.remove("is-measuring"));
  }

  if (supportsPopover) {
    menu.addEventListener("toggle", syncMenuAria);
  } else {
    menuButton.addEventListener("click", () => {
      const open = menu.getAttribute("data-fallback-open") === "true";
      if (open) menu.removeAttribute("data-fallback-open");
      else menu.setAttribute("data-fallback-open", "true");
      syncMenuAria();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeMenu();
    });
  }

  menu.querySelectorAll('a[href^="#"]').forEach((link) => {
    link.addEventListener("click", () => closeMenu());
  });

  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(header);
    observer.observe(menu);
  } else {
    window.addEventListener("resize", () => measure(true), { passive: true });
  }

  measure(true);
}

function initActiveSectionIndicator() {
  const navLinks = Array.from(document.querySelectorAll('#site-menu a[href^="#"]'));
  if (!navLinks.length || typeof IntersectionObserver !== "function") return;

  const linkById = new Map();
  for (const link of navLinks) {
    const id = link.getAttribute("href").slice(1);
    if (id) linkById.set(id, link);
  }

  const sections = Array.from(linkById.keys())
    .map((id) => document.getElementById(id))
    .filter(Boolean);

  function setCurrent(id) {
    for (const [key, link] of linkById.entries()) {
      if (key === id) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
  }

  const observer = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((entry) => entry.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (visible[0]?.target?.id) {
        setCurrent(visible[0].target.id);
      }
    },
    { rootMargin: "-20% 0px -65% 0px", threshold: 0 }
  );

  sections.forEach((sec) => observer.observe(sec));
}

function isTrustedGitHubUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === "https:" && parsed.hostname === "github.com";
  } catch {
    return false;
  }
}

async function resolveLatestRelease() {
  const verEl = document.getElementById("site-version");
  const dlTitle = document.getElementById("dl-title");
  const dlMeta = document.getElementById("dl-meta");
  const dlNotice = document.getElementById("dl-notice");
  const dlBtn = document.getElementById("primary-download-link");
  const heroBtn = document.getElementById("hero-download-btn");
  const navBtn = document.getElementById("nav-download-btn");
  const relLink = document.getElementById("releases-page-link");

  if (!dlBtn || !heroBtn || !navBtn || !relLink || !dlNotice || !dlMeta || !dlTitle || !verEl) {
    return;
  }

  relLink.href = RELEASES_URL;
  dlBtn.href = LATEST_RELEASE_URL;
  heroBtn.href = LATEST_RELEASE_URL;
  navBtn.href = LATEST_RELEASE_URL;

  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
    });
    if (res.status === 404) {
      dlBtn.href = RELEASES_URL;
      heroBtn.href = RELEASES_URL;
      navBtn.href = RELEASES_URL;
      dlBtn.textContent = "Open GitHub Releases";
      dlNotice.textContent =
        "No published release is live yet. Once v6.0.0 is published from Draft on GitHub Releases, these buttons will link directly to JARVIS AI Setup.exe.";
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    const tag = String(data.tag_name || "v6.0.0");
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const exe =
      assets.find((a) => String(a.name || "").toLowerCase() === "jarvis ai setup.exe") ||
      assets.find((a) => String(a.name || "").toLowerCase().endsWith(".exe"));
    const candidateUrl = exe?.browser_download_url || data.html_url || RELEASES_URL;
    const downloadUrl = isTrustedGitHubUrl(candidateUrl) ? candidateUrl : RELEASES_URL;

    verEl.textContent = tag;
    dlTitle.textContent = `JARVIS AI ${tag} — Windows x64 Installer`;
    navBtn.textContent = `Download ${tag}`;
    dlBtn.textContent = `Download ${exe ? exe.name : "JARVIS AI Setup.exe"}`;
    dlBtn.href = downloadUrl;
    heroBtn.href = downloadUrl;
    navBtn.href = downloadUrl;

    const sizeMb =
      exe && Number.isFinite(Number(exe.size)) && Number(exe.size) > 0
        ? ` · ${(Number(exe.size) / (1024 * 1024)).toFixed(1)} MB`
        : "";
    const digest = exe && typeof exe.digest === "string" ? ` · ${exe.digest.slice(0, 26)}…` : "";
    dlMeta.textContent = `${exe ? exe.name : "Windows Installer"}${sizeMb} · Official GitHub Release${digest}`;
    dlNotice.hidden = true;
  } catch {
    dlBtn.href = RELEASES_URL;
    heroBtn.href = RELEASES_URL;
    navBtn.href = RELEASES_URL;
    dlNotice.textContent =
      "Could not fetch live release metadata right now — use the buttons to open GitHub Releases directly.";
  }
}

initResponsiveNavbar();
initActiveSectionIndicator();
resolveLatestRelease();
