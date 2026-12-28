// Renders the Edge Add-ons listing images at the exact sizes Partner Center takes.
const path = require("node:path");
const { chromium } = require("playwright");

const ART = { "screenshot-1": "screenshot-1-1280x800", "screenshot-2": "screenshot-2-1280x800", small: "promo-small-440x280", large: "promo-large-1400x560" };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  await page.goto(`file://${path.join(__dirname, "listing.html")}`);
  for (const [id, name] of Object.entries(ART)) {
    await page.evaluate((on) => document.querySelectorAll(".art").forEach((art) => art.classList.toggle("on", art.id === on)), id);
    await page.evaluate(() => document.fonts.ready);
    await page.locator(`#${id}`).screenshot({ path: path.join(__dirname, "..", `${name}.png`) });
  }
  await browser.close();
})();
