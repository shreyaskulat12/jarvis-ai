/**
 * Pure, testable CAPTCHA / anti-bot challenge detection helpers for JARVIS Browser MCP.
 * Strictly detection only — NEVER solves, bypasses, or automates CAPTCHAs.
 */

export interface PageSnapshotForCaptcha {
  url: string;
  title?: string;
  bodyText?: string;
  html?: string;
  hasCaptchaElement?: boolean;
}

export interface CaptchaCheckResult {
  isCaptcha: boolean;
  reason: string;
}

export function detectCaptchaFromSnapshot(snap: PageSnapshotForCaptcha): CaptchaCheckResult {
  const url = (snap.url || '').toLowerCase();
  const title = (snap.title || '').toLowerCase();
  const body = (snap.bodyText || '').toLowerCase();
  const html = (snap.html || '').toLowerCase();

  if (url.includes('/sorry/') || url.includes('google.com/sorry') || url.includes('ipv4.google.com/sorry')) {
    return { isCaptcha: true, reason: 'Google redirected to its /sorry/ human-verification page.' };
  }
  if (snap.hasCaptchaElement) {
    return { isCaptcha: true, reason: 'Page contains an active CAPTCHA verification widget or form.' };
  }
  if (
    body.includes('our systems have detected unusual traffic') ||
    body.includes('unusual traffic from your computer network') ||
    html.includes('unusual traffic from your computer network') ||
    html.includes('id="captcha-form"') ||
    html.includes("id='captcha-form'") ||
    html.includes('action="/sorry/index"')
  ) {
    return { isCaptcha: true, reason: 'Google reported unusual traffic and requested human verification.' };
  }
  if (
    body.includes('verify you are human') ||
    body.includes("i'm not a robot") ||
    (body.includes('recaptcha') && body.includes('verify')) ||
    title.includes('just a moment...') ||
    title.includes('attention required! | cloudflare') ||
    html.includes('cf-turnstile') ||
    html.includes('iframe src="https://www.google.com/recaptcha') ||
    html.includes('iframe src="https://challenges.cloudflare.com')
  ) {
    return { isCaptcha: true, reason: 'Website presented a human-verification / CAPTCHA challenge.' };
  }
  return { isCaptcha: false, reason: '' };
}

export function formatSearchResultsReply(
  query: string,
  pageUrl: string,
  results: Array<{ title: string; url: string }>,
  isHindi: boolean
): string {
  const topLines = results
    .slice(0, 5)
    .map((r, i) => `${i + 1}. ${r.title}`)
    .join('\n');
  if (isHindi) {
    return `जी सर, Google पर "${query}" के ${results.length} सत्यापित परिणाम मिले (${pageUrl}):\n${topLines}`;
  }
  return `Google search verified for "${query}" (${results.length} results at ${pageUrl}):\n${topLines}`;
}
