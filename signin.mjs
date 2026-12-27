import { chromium } from "/home/user/worktrees/any-o-3164/node_modules/.bun/playwright@1.60.0/node_modules/playwright/index.mjs";
import { readFileSync } from "node:fs";
const ctx = await chromium.launchPersistentContext("/home/user/.config/pw-0x111dev", { headless: true, executablePath: "/home/user/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome", viewport: { width: 1440, height: 900 } });
const page = ctx.pages()[0] || await ctx.newPage();
const dump = async (tag) => { const t = await page.evaluate(() => (document.body?.innerText || "").slice(0, 900)).catch(() => "EVALERR"); console.log(`== ${tag} == url: ${page.url().slice(0, 90)}`); console.log(t); };
await page.goto("http://127.0.0.1:53682/auth?state=j-_ssbw_3Vfa_2AP1350yg", { timeout: 30000 }).catch(e => console.log("goto err:", e.message.slice(0, 100)));
const email = page.locator("input[type=email]");
await email.waitFor({ state: "visible", timeout: 45000 }).catch(() => console.log("email never visible"));
await dump("identifier-page");
if (await email.isVisible().catch(() => false)) {
  await email.fill("0x111dev@gmail.com");
  await page.locator("#identifierNext").click();
  const pw = page.locator("input[type=password]");
  await pw.waitFor({ state: "visible", timeout: 45000 }).catch(() => console.log("password never visible"));
  await dump("password-page");
  if (await pw.isVisible().catch(() => false)) {
    await pw.fill(readFileSync("/home/user/.pw0x", "utf8").trim());
    await page.locator("#passwordNext").click();
    await page.waitForTimeout(6000);
    await dump("after-password");
  }
}
await ctx.close();
console.log("DONE-PHASE1");
