// README screenshots of the market replay, checked as they're taken, and an accessibility check at desktop and phone width.
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";

const axePath = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
const [url, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const errors = [];
const open = async (w, h, scale, day) => {
  const p = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: scale });
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(`${url}/${day != null ? `#day=${day}` : ""}`);
  await p.waitForSelector("body[data-ready='1']");
  await p.waitForTimeout(300);
  return p;
};
const axe = async (p, label) => {
  await p.addScriptTag({ path: axePath });
  const found = await p.evaluate(async () => (await window.axe.run(document, { runOnly: ["wcag2a", "wcag2aa", "best-practice"] }))
    .violations.filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => `${v.id} (${v.nodes.length})`));
  if (found.length) errors.push(`axe at ${label}: ${found.join("; ")}`);
};

const page = await open(1440, 900, 1);
await page.getByText("FeedsDisagree").first().waitFor();
await page.getByText("liquidates").first().waitFor();
await page.screenshot({ path: `${out}/overview.png` });
await axe(page, "1440px");
for (const [name, day] of [["day-30", 30], ["day-44", 44], ["day-120", 120]]) {
  await page.locator(`[data-day="${day}"]`).first().click();
  await page.locator(".dayout b", { hasText: `Day ${day}` }).waitFor();
  await page.screenshot({ path: `${out}/${name}.png` });
}
await page.screenshot({ path: `${out}/full.png`, fullPage: true });
const phone = await open(390, 844, 2);
await phone.screenshot({ path: `${out}/phone.png` });
await axe(phone, "390px");
await browser.close();
if (errors.length) { console.error(errors); process.exit(1); }
console.log("ok");
