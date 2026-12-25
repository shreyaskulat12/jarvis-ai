import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { clipText, errText, getApprovedRoots, getJarvisDataRoot, okJson, resolveContainedPath } from './_common.js';
import { detectCaptchaFromSnapshot, type CaptchaCheckResult } from './browser-captcha.js';

const APPROVED_DOWNLOAD_ROOTS = getApprovedRoots('JARVIS_APPROVED_FILE_ROOTS', 'sandbox');
const SCREENSHOT_DIR = path.join(getJarvisDataRoot(), 'sandbox', 'screenshots');
const BROWSER_PROFILE_DIR = path.join(getJarvisDataRoot(), 'sandbox', 'browser-profile');
const USER_AGENT = 'JARVIS-V6-MCP-Browser/6.0';

let pwBrowser: Browser | null = null;
let pwContext: BrowserContext | null = null;
let activePage: Page | null = null;
let usingPersistentProfile = false;
let pendingSearchState: {
  query: string;
  maxResults: number;
  detectedAt: string;
  pageUrl: string;
  reason: string;
} | null = null;

function findChromeExecutable(): string {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Could not locate Google Chrome or Microsoft Edge executable.');
}

async function ensurePlaywrightPage(headless = false, preferredHost?: string): Promise<Page> {
  const isAlive = pwContext && (!pwBrowser || pwBrowser.isConnected());
  if (!isAlive) {
    const executablePath = findChromeExecutable();
    fs.mkdirSync(BROWSER_PROFILE_DIR, { recursive: true });
    try {
      // Persistent profile keeps non-sensitive preferences, zoom, and session state across restarts
      pwContext = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
        executablePath,
        headless,
        acceptDownloads: true,
        viewport: null,
        args: ['--start-maximized'],
      });
      pwBrowser = null;
      usingPersistentProfile = true;
      pwContext.on('close', () => {
        pwContext = null;
        activePage = null;
        usingPersistentProfile = false;
      });
    } catch {
      // Fallback if profile directory is locked by an existing Chrome window
      pwBrowser = await chromium.launch({
        executablePath,
        headless,
        args: ['--start-maximized'],
      });
      pwContext = await pwBrowser.newContext({ viewport: null, acceptDownloads: true });
      usingPersistentProfile = false;
      pwBrowser.on('disconnected', () => {
        pwBrowser = null;
        pwContext = null;
        activePage = null;
      });
    }
    const existingPages = pwContext.pages().filter((p) => !p.isClosed());
    activePage = existingPages[0] ?? (await pwContext.newPage());
  }
  const openPages = pwContext!.pages().filter((p) => !p.isClosed());
  // Reuse an existing tab matching the target host to avoid duplicate tabs
  if (preferredHost && openPages.length > 0) {
    const existing = openPages.find((p) => p.url().toLowerCase().includes(preferredHost.toLowerCase()));
    if (existing) {
      activePage = existing;
      await existing.bringToFront().catch(() => {});
      return existing;
    }
  }
  if (!activePage || activePage.isClosed()) {
    activePage = openPages[0] ?? (await pwContext!.newPage());
  }
  return activePage;
}

function validatePublicUrl(raw: string): URL {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  const blockedHosts = new Set(['169.254.169.254', 'metadata.google.internal']);
  if (blockedHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error('Blocked metadata endpoint.');
  }
  return parsed;
}

function looksLikeAntiBotGate(html: string): boolean {
  return detectCaptchaFromSnapshot({ url: '', html }).isCaptcha;
}

async function detectCaptchaOnPage(page: Page): Promise<CaptchaCheckResult> {
  try {
    const snap = await page.evaluate(() => {
      const hasCaptchaElement = Boolean(
        document.querySelector(
          '#captcha-form, form[action*="sorry"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .cf-turnstile, .g-recaptcha'
        )
      );
      return {
        url: location.href,
        title: document.title || '',
        bodyText: (document.body?.innerText || '').slice(0, 6000),
        html: (document.documentElement?.outerHTML || '').slice(0, 40000),
        hasCaptchaElement,
      };
    });
    return detectCaptchaFromSnapshot(snap);
  } catch {
    return detectCaptchaFromSnapshot({ url: page.url() });
  }
}

async function extractGoogleResults(page: Page, maxResults: number): Promise<Array<{ title: string; url: string }>> {
  return page.evaluate((limit: number) => {
    const items: Array<{ title: string; url: string }> = [];
    const seen = new Set<string>();
    document.querySelectorAll('a h3').forEach((h3) => {
      if (items.length >= limit) return;
      const anchor = h3.closest('a');
      const href = anchor?.getAttribute('href') || '';
      if (!href.startsWith('http')) return;
      if (href.includes('google.com/search') || href.includes('/sorry/')) return;
      const title = (h3.textContent || '').trim();
      if (!title || seen.has(href)) return;
      seen.add(href);
      items.push({ title, url: href });
    });
    return items;
  }, maxResults);
}

async function waitForGoogleResultsOrCaptcha(
  page: Page,
  timeoutMs = 9000
): Promise<{ state: 'results' | 'captcha' | 'timeout'; captcha?: CaptchaCheckResult }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cap = await detectCaptchaOnPage(page);
    if (cap.isCaptcha) return { state: 'captcha', captcha: cap };
    const count = await page.locator('a h3').count().catch(() => 0);
    if (count > 0) return { state: 'results' };
    await new Promise((r) => setTimeout(r, 350));
  }
  const finalCap = await detectCaptchaOnPage(page);
  if (finalCap.isCaptcha) return { state: 'captcha', captcha: finalCap };
  const finalCount = await page.locator('a h3').count().catch(() => 0);
  if (finalCount > 0) return { state: 'results' };
  return { state: 'timeout' };
}

function stripHtmlToText(html: string): { title: string; text: string; links: Array<{ text: string; href: string }> } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim();

  const links: Array<{ text: string; href: string }> = [];
  const linkRegex = /<a[^>]+href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRegex.exec(html)) !== null && links.length < 25) {
    const label = match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (label && match[1]) {
      links.push({ text: label.slice(0, 120), href: match[1] });
    }
  }

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { title, text, links };
}

const server = new McpServer({
  name: 'jarvis-browser-mcp',
  version: '4.0.0',
});

// ==================== PLAYWRIGHT VISIBLE CHROME AUTOMATION ====================

server.registerTool(
  'browser_open_chrome',
  {
    description: 'Opens a visible Google Chrome window controlled by Playwright (optionally navigating to a URL).',
    inputSchema: {
      url: z.string().url().optional().default('https://www.google.com'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ url }) => {
    try {
      const parsed = validatePublicUrl(url);
      const page = await ensurePlaywrightPage(false, parsed.hostname);
      if (page.url() !== parsed.href) {
        await page.goto(parsed.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
      }
      return okJson({
        status: 'chrome_opened',
        reusedTab: true,
        persistentProfile: usingPersistentProfile,
        url: page.url(),
        title: await page.title(),
      });
    } catch (err) {
      return errText(`Chrome launch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_navigate',
  {
    description: 'Navigates the active Playwright Chrome tab to a public website URL.',
    inputSchema: { url: z.string().url() },
    annotations: { readOnlyHint: false },
  },
  async ({ url }) => {
    try {
      const parsed = validatePublicUrl(url);
      const page = await ensurePlaywrightPage(false);
      await page.goto(parsed.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
      const html = await page.content();
      if (looksLikeAntiBotGate(html)) {
        return errText(`Page ${parsed.href} presented a CAPTCHA/anti-bot check. Stopping without bypass.`);
      }
      return okJson({ url: page.url(), title: await page.title() });
    } catch (err) {
      return errText(`Navigation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_search_google',
  {
    description: 'Reuses the visible Playwright Chrome session to open Google, enter and submit the search query, verify real results loaded, and return pageUrl + titles. If Google presents a CAPTCHA, pauses immediately, keeps Chrome visible for manual human verification, and returns status="captcha_required" (never bypasses CAPTCHAs).',
    inputSchema: {
      query: z.string().min(2).max(200),
      maxResults: z.number().int().min(1).max(10).optional().default(6),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ query, maxResults }) => {
    try {
      const page = await ensurePlaywrightPage(false, 'google.com');
      await page.bringToFront().catch(() => {});

      // If the tab is already paused on a Google CAPTCHA page, DO NOT hammer Google again!
      const preCheck = await detectCaptchaOnPage(page);
      if (preCheck.isCaptcha) {
        pendingSearchState = {
          query,
          maxResults,
          detectedAt: new Date().toISOString(),
          pageUrl: page.url(),
          reason: preCheck.reason,
        };
        return okJson({
          status: 'captcha_required',
          verified: false,
          query,
          maxResults,
          pageUrl: page.url(),
          reason: preCheck.reason,
          message:
            'Google requires human verification (CAPTCHA). Automation is paused and the Chrome window is visible. Complete the check manually, then click "Resume Search" in JARVIS or say "resume".',
        });
      }

      // Prefer entering query in Google's real search box when on google.com; fall back to direct /search URL
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
      let submittedViaBox = false;
      try {
        if (!page.url().toLowerCase().includes('google.com')) {
          await page.goto('https://www.google.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
        }
        const homeCap = await detectCaptchaOnPage(page);
        if (homeCap.isCaptcha) {
          pendingSearchState = {
            query,
            maxResults,
            detectedAt: new Date().toISOString(),
            pageUrl: page.url(),
            reason: homeCap.reason,
          };
          await page.bringToFront().catch(() => {});
          return okJson({
            status: 'captcha_required',
            verified: false,
            query,
            maxResults,
            pageUrl: page.url(),
            reason: homeCap.reason,
            message:
              'Google requires human verification (CAPTCHA). Automation is paused and the Chrome window is visible. Complete the check manually, then click "Resume Search" in JARVIS or say "resume".',
          });
        }
        const box = page.locator('textarea[name="q"], input[name="q"]').first();
        if (await box.isVisible({ timeout: 3000 }).catch(() => false)) {
          await box.fill(query, { timeout: 5000 });
          await box.press('Enter');
          submittedViaBox = true;
          await page.waitForLoadState('domcontentloaded', { timeout: 12000 }).catch(() => {});
        }
      } catch {
        submittedViaBox = false;
      }

      if (!submittedViaBox) {
        await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      }

      const wait = await waitForGoogleResultsOrCaptcha(page, 9000);
      if (wait.state === 'captcha') {
        const reason = wait.captcha?.reason || 'Google requested human verification (CAPTCHA).';
        pendingSearchState = {
          query,
          maxResults,
          detectedAt: new Date().toISOString(),
          pageUrl: page.url(),
          reason,
        };
        await page.bringToFront().catch(() => {});
        return okJson({
          status: 'captcha_required',
          verified: false,
          query,
          maxResults,
          pageUrl: page.url(),
          reason,
          message:
            'Google requires human verification (CAPTCHA). Automation is paused and the Chrome window is visible. Complete the check manually, then click "Resume Search" in JARVIS or say "resume".',
        });
      }

      const results = await extractGoogleResults(page, maxResults);
      if (results.length === 0) {
        return okJson({
          status: 'unverified_empty',
          verified: false,
          query,
          pageUrl: page.url(),
          count: 0,
          results: [],
          message: 'Google loaded without extracting verified search results. Check the Chrome window for consent prompts or verification.',
        });
      }
      pendingSearchState = null;
      return okJson({
        status: 'completed',
        verified: true,
        submittedViaBox,
        query,
        pageUrl: page.url(),
        count: results.length,
        results,
      });
    } catch (err) {
      return errText(`Google unavailable or search failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_resume_search',
  {
    description: 'Resumes a paused Google search AFTER the user manually completes CAPTCHA verification in Chrome. Never solves or bypasses CAPTCHAs — only checks whether verification cleared and verifies real loaded search results.',
    inputSchema: {
      query: z.string().min(1).max(200).optional(),
      maxResults: z.number().int().min(1).max(10).optional(),
      waitSeconds: z.number().int().min(0).max(180).optional().default(0),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ query, maxResults, waitSeconds }) => {
    try {
      const targetQuery = query || pendingSearchState?.query || '';
      const limit = maxResults ?? pendingSearchState?.maxResults ?? 6;
      if (!targetQuery) {
        return errText('No paused Google search to resume.');
      }

      const page = await ensurePlaywrightPage(false, 'google.com');
      await page.bringToFront().catch(() => {});

      const deadline = Date.now() + Math.max(0, waitSeconds) * 1000;
      do {
        const cap = await detectCaptchaOnPage(page);
        if (!cap.isCaptcha) {
          // If Google redirected straight back to search results, extract & verify them!
          let results = await extractGoogleResults(page, limit);
          if (results.length > 0) {
            pendingSearchState = null;
            return okJson({
              status: 'completed',
              verified: true,
              resumed: true,
              query: targetQuery,
              pageUrl: page.url(),
              count: results.length,
              results,
            });
          }
          // If verification cleared onto Google home page without results, submit the original query cleanly!
          if (page.url().toLowerCase().includes('google.com') && !page.url().toLowerCase().includes('/search?')) {
            const box = page.locator('textarea[name="q"], input[name="q"]').first();
            if (await box.isVisible({ timeout: 2000 }).catch(() => false)) {
              await box.fill(targetQuery);
              await box.press('Enter');
              const wait = await waitForGoogleResultsOrCaptcha(page, 8000);
              if (wait.state === 'captcha') {
                const reason = wait.captcha?.reason || 'Google requested verification again.';
                pendingSearchState = { query: targetQuery, maxResults: limit, detectedAt: new Date().toISOString(), pageUrl: page.url(), reason };
                return okJson({
                  status: 'captcha_required',
                  verified: false,
                  query: targetQuery,
                  maxResults: limit,
                  pageUrl: page.url(),
                  reason,
                  message: 'Google verification is still pending in Chrome. Please complete it manually and try resuming again.',
                });
              }
              results = await extractGoogleResults(page, limit);
              if (results.length > 0) {
                pendingSearchState = null;
                return okJson({
                  status: 'completed',
                  verified: true,
                  resumed: true,
                  query: targetQuery,
                  pageUrl: page.url(),
                  count: results.length,
                  results,
                });
              }
            }
          }
          // Otherwise wait briefly for results to finish rendering
          if (Date.now() >= deadline) {
            return okJson({
              status: 'unverified_empty',
              verified: false,
              query: targetQuery,
              pageUrl: page.url(),
              count: 0,
              results: [],
              message: 'Verification appears cleared, but no search results loaded yet. Check Chrome and retry Resume Search.',
            });
          }
        } else if (Date.now() >= deadline) {
          pendingSearchState = {
            query: targetQuery,
            maxResults: limit,
            detectedAt: pendingSearchState?.detectedAt ?? new Date().toISOString(),
            pageUrl: page.url(),
            reason: cap.reason,
          };
          return okJson({
            status: 'captcha_required',
            verified: false,
            query: targetQuery,
            maxResults: limit,
            pageUrl: page.url(),
            reason: cap.reason,
            message: 'CAPTCHA verification is still visible in Chrome. Complete it manually, then click "Resume Search".',
          });
        }
        await new Promise((r) => setTimeout(r, 1500));
      } while (Date.now() <= deadline);

      return okJson({
        status: 'captcha_required',
        verified: false,
        query: targetQuery,
        maxResults: limit,
        pageUrl: page.url(),
        reason: pendingSearchState?.reason || 'Still awaiting manual verification.',
        message: 'Timed out waiting for manual CAPTCHA verification in Chrome. Complete it manually and click "Resume Search".',
      });
    } catch (err) {
      return errText(`Resume search failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_search_youtube',
  {
    description: 'Opens YouTube in visible Chrome and searches for videos/tutorials matching the query.',
    inputSchema: {
      query: z.string().min(2).max(200),
      maxResults: z.number().int().min(1).max(10).optional().default(5),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ query, maxResults }) => {
    try {
      const page = await ensurePlaywrightPage(false, 'youtube.com');
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForSelector('a#video-title', { timeout: 8000 }).catch(() => {});
      const videos = await page.evaluate((limit: number) => {
        const out: Array<{ title: string; url: string }> = [];
        document.querySelectorAll('a#video-title').forEach((a) => {
          if (out.length >= limit) return;
          const title = (a.getAttribute('title') || a.textContent || '').trim();
          const href = a.getAttribute('href') || '';
          if (title && href) {
            out.push({ title, url: href.startsWith('http') ? href : `https://www.youtube.com${href}` });
          }
        });
        return out;
      }, maxResults);
      return okJson({ query, url: page.url(), count: videos.length, videos });
    } catch (err) {
      return errText(`YouTube search failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_new_tab',
  {
    description: 'Opens a new tab in the Playwright Chrome browser.',
    inputSchema: { url: z.string().url().optional() },
    annotations: { readOnlyHint: false },
  },
  async ({ url }) => {
    try {
      await ensurePlaywrightPage(false);
      const newPage = await pwContext!.newPage();
      activePage = newPage;
      if (url) {
        const parsed = validatePublicUrl(url);
        await newPage.goto(parsed.href, { waitUntil: 'domcontentloaded', timeout: 20000 });
      }
      return okJson({ status: 'tab_opened', url: newPage.url(), totalTabs: pwContext!.pages().length });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'browser_list_tabs',
  {
    description: 'Lists open tabs in the Playwright Chrome session.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    if (!pwContext) return okJson({ tabs: [] });
    const pages = pwContext.pages().filter((p) => !p.isClosed());
    const tabs = await Promise.all(
      pages.map(async (p, idx) => ({
        index: idx,
        url: p.url(),
        title: await p.title().catch(() => ''),
        active: p === activePage,
      }))
    );
    return okJson({ count: tabs.length, tabs });
  }
);

server.registerTool(
  'browser_close_tab',
  {
    description: 'Closes a Playwright Chrome tab by index (or the active tab if omitted).',
    inputSchema: { index: z.number().int().min(0).optional() },
    annotations: { readOnlyHint: false },
  },
  async ({ index }) => {
    if (!pwContext) return errText('No active Playwright browser session.');
    const pages = pwContext.pages().filter((p) => !p.isClosed());
    const target = index !== undefined ? pages[index] : activePage;
    if (!target) return errText('Tab not found.');
    await target.close();
    const remaining = pwContext.pages().filter((p) => !p.isClosed());
    activePage = remaining[remaining.length - 1] ?? null;
    return okJson({ status: 'tab_closed', remainingTabs: remaining.length });
  }
);

server.registerTool(
  'browser_go_back',
  {
    description: 'Navigates back one page in the active Playwright Chrome tab and verifies the new URL.',
    inputSchema: {},
    annotations: { readOnlyHint: false },
  },
  async () => {
    try {
      const page = await ensurePlaywrightPage(false);
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 12000 });
      return okJson({ status: 'navigated_back', url: page.url(), title: await page.title() });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'browser_inspect_page',
  {
    description: 'Inspects the active Playwright page to discover interactive semantic elements (buttons, links, inputs, search boxes) before interacting with an unfamiliar website.',
    inputSchema: {
      maxItems: z.number().int().min(5).max(80).optional().default(35),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ maxItems }) => {
    try {
      const page = await ensurePlaywrightPage(false);
      const info = await page.evaluate((limit: number) => {
        const items: Array<{ tag: string; role: string; label: string; selectorHint: string; href?: string }> = [];
        const nodes = document.querySelectorAll('a, button, input, textarea, select, [role="button"], [role="link"], [role="searchbox"]');
        nodes.forEach((node) => {
          if (items.length >= limit) return;
          const el = node as HTMLElement;
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' || tag === 'textarea' ? 'textbox' : tag);
          const label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || el.getAttribute('name') || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          if (!label && tag !== 'input') return;
          const id = el.getAttribute('id');
          const name = el.getAttribute('name');
          const selectorHint = id ? `#${id}` : name ? `${tag}[name="${name}"]` : tag;
          const href = tag === 'a' ? el.getAttribute('href') || undefined : undefined;
          items.push({ tag, role, label, selectorHint, ...(href ? { href: href.slice(0, 140) } : {}) });
        });
        return { url: location.href, title: document.title, count: items.length, elements: items };
      }, maxItems);
      return okJson(info);
    } catch (err) {
      return errText(`Inspect failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_click_element',
  {
    description: 'Clicks a visible element on the active page preferring semantic ARIA role+name locators, falling back to visible text or CSS selector.',
    inputSchema: {
      role: z.enum(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'option', 'textbox', 'searchbox']).optional(),
      name: z.string().optional(),
      selector: z.string().optional(),
      text: z.string().optional(),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ role, name, selector, text }) => {
    if (!role && !selector && !text) return errText('Provide role (+ optional name), selector, or text.');
    try {
      const page = await ensurePlaywrightPage(false);
      if (role) {
        await page.getByRole(role, name ? { name, exact: false } : undefined).first().click({ timeout: 8000 });
      } else if (selector) {
        await page.locator(selector).first().click({ timeout: 8000 });
      } else {
        await page.getByText(text!, { exact: false }).first().click({ timeout: 8000 });
      }
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      return okJson({ status: 'clicked', strategy: role ? `role:${role}` : selector ? 'selector' : 'text', url: page.url(), title: await page.title() });
    } catch (err) {
      return errText(`Click failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_fill_input',
  {
    description: 'Fills an input field on the active Playwright Chrome page (preferring semantic label/placeholder/role over fragile CSS) and verifies the filled value.',
    inputSchema: {
      selector: z.string().optional(),
      label: z.string().optional(),
      placeholder: z.string().optional(),
      value: z.string().max(1000),
      pressEnter: z.boolean().optional().default(false),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ selector, label, placeholder, value, pressEnter }) => {
    if (!selector && !label && !placeholder) return errText('Provide selector, label, or placeholder.');
    try {
      const page = await ensurePlaywrightPage(false);
      const loc = label
        ? page.getByLabel(label, { exact: false }).first()
        : placeholder
          ? page.getByPlaceholder(placeholder, { exact: false }).first()
          : page.locator(selector!).first();
      await loc.fill(value, { timeout: 8000 });
      const actual = await loc.inputValue().catch(() => '');
      if (pressEnter) await loc.press('Enter');
      return okJson({
        status: 'filled',
        verified: actual === value || actual.includes(value),
        readBackPreview: actual.slice(0, 120),
        pressEnter,
      });
    } catch (err) {
      return errText(`Fill failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_scroll',
  {
    description: 'Scrolls the active Playwright Chrome page up or down.',
    inputSchema: {
      direction: z.enum(['up', 'down']),
      pixels: z.number().int().min(100).max(3000).optional().default(600),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ direction, pixels }) => {
    try {
      const page = await ensurePlaywrightPage(false);
      await page.mouse.wheel(0, direction === 'down' ? pixels : -pixels);
      return okJson({ status: 'scrolled', direction, pixels });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'browser_read_page',
  {
    description: 'Reads visible text and title from the active Playwright Chrome tab.',
    inputSchema: { maxChars: z.number().int().min(200).max(16000).optional().default(6000) },
    annotations: { readOnlyHint: true },
  },
  async ({ maxChars }) => {
    try {
      const page = await ensurePlaywrightPage(false);
      const title = await page.title();
      const text = await page.evaluate(() => document.body?.innerText || '');
      return okJson({ url: page.url(), title, text: clipText(text.trim(), maxChars) });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

server.registerTool(
  'browser_screenshot',
  {
    description: 'Saves a screenshot of the active Playwright Chrome tab into sandbox/screenshots/.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const page = await ensurePlaywrightPage(false);
      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      const filePath = path.join(SCREENSHOT_DIR, `browser-${Date.now()}.png`);
      await page.screenshot({ path: filePath });
      return okJson({ status: 'captured', url: page.url(), path: filePath });
    } catch (err) {
      return errText(err instanceof Error ? err.message : String(err));
    }
  }
);

// ==================== FAST HTTP WEB RESEARCH TOOLS ====================

server.registerTool(
  'search_web',
  {
    description: 'Fast public web search (no browser launch required) via DuckDuckGo HTML endpoint. Stops cleanly on CAPTCHA/anti-bot gates.',
    inputSchema: {
      query: z.string().min(2).max(200),
      maxResults: z.number().int().min(1).max(15).optional().default(6),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query, maxResults }) => {
    try {
      const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
      const res = await fetch(searchUrl, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) return errText(`Search returned HTTP ${res.status}.`);
      const html = await res.text();
      if (looksLikeAntiBotGate(html)) {
        return errText('Search endpoint presented an anti-bot or CAPTCHA challenge; stopping cleanly without bypassing.');
      }
      const results: Array<{ title: string; url: string; snippet: string }> = [];
      const blockRegex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>)?/gi;
      let m: RegExpExecArray | null;
      while ((m = blockRegex.exec(html)) !== null && results.length < maxResults) {
        let href = m[1];
        const uddgMatch = href.match(/[?&]uddg=([^&]+)/);
        if (uddgMatch) href = decodeURIComponent(uddgMatch[1]);
        const title = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        const snippet = (m[3] ?? '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (title && href) results.push({ title, url: href, snippet });
      }
      return okJson({ query, count: results.length, results });
    } catch (err) {
      return errText(`Web search failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'fetch_webpage',
  {
    description: 'Fetches a public webpage URL and extracts its title, readable text, and outbound links.',
    inputSchema: {
      url: z.string().url(),
      maxChars: z.number().int().min(200).max(20000).optional().default(8000),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ url, maxChars }) => {
    try {
      const parsed = validatePublicUrl(url);
      const res = await fetch(parsed.href, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain,application/json' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return errText(`Failed to fetch ${parsed.href}: HTTP ${res.status}`);
      const contentType = res.headers.get('content-type') ?? '';
      const raw = await res.text();
      if (looksLikeAntiBotGate(raw)) {
        return errText(`Target page ${parsed.href} is gated by a CAPTCHA/anti-bot check. Stopping without bypass.`);
      }
      if (contentType.includes('application/json') || contentType.includes('text/plain')) {
        return okJson({ url: parsed.href, contentType, text: clipText(raw, maxChars), links: [] });
      }
      const extracted = stripHtmlToText(raw);
      return okJson({ url: parsed.href, title: extracted.title, text: clipText(extracted.text, maxChars), links: extracted.links.slice(0, 15) });
    } catch (err) {
      return errText(`Fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'download_file',
  {
    description: 'Downloads an authorized file from HTTP/HTTPS into an approved directory (max 10MB).',
    inputSchema: {
      url: z.string().url(),
      destinationPath: z.string().min(1),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ url, destinationPath }) => {
    try {
      const parsed = validatePublicUrl(url);
      const target = resolveContainedPath(destinationPath, APPROVED_DOWNLOAD_ROOTS);
      const res = await fetch(parsed.href, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) return errText(`Download failed with HTTP ${res.status}`);
      const arrayBuf = await res.arrayBuffer();
      if (arrayBuf.byteLength > 10 * 1024 * 1024) {
        return errText(`Download exceeded 10MB safety limit (${arrayBuf.byteLength} bytes).`);
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(arrayBuf));
      return okJson({ status: 'downloaded', url: parsed.href, path: target, bytes: arrayBuf.byteLength });
    } catch (err) {
      return errText(`Download failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

server.registerTool(
  'browser_click_and_download',
  {
    description: 'Clicks a download link/button on the active Playwright page, waits for the file download, saves it into an approved directory, and verifies file existence and byte size.',
    inputSchema: {
      role: z.enum(['button', 'link']).optional(),
      name: z.string().optional(),
      selector: z.string().optional(),
      destinationDir: z.string().optional().default('sandbox/downloads'),
    },
    annotations: { readOnlyHint: false },
  },
  async ({ role, name, selector, destinationDir }) => {
    if (!role && !selector && !name) return errText('Provide role/name or selector for the download trigger.');
    try {
      const page = await ensurePlaywrightPage(false);
      const targetDir = resolveContainedPath(destinationDir, APPROVED_DOWNLOAD_ROOTS);
      fs.mkdirSync(targetDir, { recursive: true });
      const dlPromise = page.waitForEvent('download', { timeout: 25000 });
      if (role) {
        await page.getByRole(role, name ? { name, exact: false } : undefined).first().click({ timeout: 8000 });
      } else if (selector) {
        await page.locator(selector).first().click({ timeout: 8000 });
      } else {
        await page.getByText(name!, { exact: false }).first().click({ timeout: 8000 });
      }
      const dl = await dlPromise;
      const safeName = dl.suggestedFilename().replace(/[<>:"/\\|?*]/g, '_');
      const savePath = path.join(targetDir, safeName);
      await dl.saveAs(savePath);
      const stat = fs.statSync(savePath);
      return okJson({ status: 'downloaded', path: savePath, filename: safeName, bytes: stat.size, verified: stat.size > 0 });
    } catch (err) {
      return errText(`Browser download failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[browser-mcp] Started on STDIO (Playwright + HTTP).');
}

main().catch((err) => {
  console.error('[browser-mcp] Fatal error:', err);
  process.exit(1);
});
