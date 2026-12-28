import { chromium } from 'playwright';
import { approvedUrl, withChatTarget } from './qa.mjs';

export async function runBrowserChat(config, execute) {
  const approvedOrigins = new Set((process.env.QA_ALLOWED_ORIGINS ?? '').split(',').flatMap(value => value.trim() ? [new URL(value.trim()).origin] : []));
  const target = approvedUrl(config.url, approvedOrigins);
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true,
    ...(process.env.QA_CHROME_PATH ? { executablePath: process.env.QA_CHROME_PATH } : {}) });
  try { return await withChatTarget(browser, target, config, execute); }
  finally { await browser.close(); }
}
