import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const [url, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
await page.goto(url);
await page.waitForSelector("body[data-ready='1']");
await page.getByText("FeedsDisagree").waitFor();
await page.screenshot({ path: `${out}/overview.png` });
for (const [name, sel] of [["price", "#price"], ["health", "#health"], ["rates", "#rates"], ["events", "#events"]]) {
  await page.locator(sel).locator("xpath=..").screenshot({ path: `${out}/${name}.png` });
}
await page.screenshot({ path: `${out}/full.png`, fullPage: true });
const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
await phone.goto(url);
await phone.waitForSelector("body[data-ready='1']");
await phone.screenshot({ path: `${out}/phone.png` });
await browser.close();
if (errors.length) { console.error(errors); process.exit(1); }
console.log("ok");
