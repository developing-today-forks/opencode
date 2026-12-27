import { chromium } from "/home/user/worktrees/any-o-3164/node_modules/.bun/playwright@1.60.0/node_modules/playwright/index.mjs";
import { readFileSync } from "node:fs";
const ctx = await chromium.launchPersistentContext("/home/user/.config/pw-0x111dev-b", { headless: false, executablePath: "/home/user/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome", viewport: { width: 1440, height: 900 } });
const page = ctx.pages()[0] || await ctx.newPage();
const dump = async (tag) => { const t = await page.evaluate(() => (document.body?.innerText || "").slice(0, 700)).catch(() => "EVALERR"); console.log(`== ${tag} == ${page.url().slice(0, 80)}`); console.log(t); };
const visInput = async (sel) => { const els = await page.$$(sel); for (const el of els) { const bb = await el.boundingBox().catch(() => null); if (bb && bb.width > 10) return el; } return null; };
await page.goto("http://127.0.0.1:53682/auth?state=j-_ssbw_3Vfa_2AP1350yg", { timeout: 30000 }).catch(e => console.log("goto err:", e.message.slice(0, 100)));
await page.waitForTimeout(4000);
const email = await visInput("input[type=email], input[name=identifier], #identifierId");
console.log("email input found:", !!email);
if (email) {
  await email.click(); await email.fill("0x111dev@gmail.com");
  await page.locator("#identifierNext").click();
  await page.waitForTimeout(3500);
  await dump("after-email");
  const pw = await visInput("input[type=password], input[name=Passwd]");
  console.log("password input found:", !!pw);
  if (pw) {
    await pw.click(); await pw.fill(readFileSync("/home/user/.pw0x", "utf8").trim());
    await page.locator("#passwordNext").click();
    await page.waitForTimeout(6000);
    await dump("after-password");
  }
}
await ctx.close();
console.log("DONE-PHASE2");
