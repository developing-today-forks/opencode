import { chromium } from "/home/user/worktrees/any-o-3164/node_modules/.bun/playwright@1.60.0/node_modules/playwright/index.mjs";
const browser = await chromium.launch({ headless: true, executablePath: "/home/user/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome" });
const page = await browser.newPage();
await page.goto("https://example.com", { timeout: 20000 });
console.log("TITLE:", await page.title());
await browser.close();
console.log("PW-OK");
