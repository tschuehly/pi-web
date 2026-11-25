// Usage: node option-shots/shoot.mjs — needs the harness on http://127.0.0.1:5198
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
const base = "http://127.0.0.1:5198/";
const names = { 1: "short-2", 2: "three-details", 3: "multi-4", 4: "long-3" };
// Shadow-piercing: elements past their card's right edge outside a scroller, boxes that clip, and a page that scrolls sideways.
const MEASURE = () => {
  const found = [];
  const all = (root, acc = []) => { for (const el of root.querySelectorAll("*")) { acc.push(el); if (el.shadowRoot) all(el.shadowRoot, acc); } return acc; };
  const name = (el) => el.tagName.toLowerCase() + [...el.classList].slice(0, 2).map((c) => "." + c).join("");
  for (const card of all(document).filter((el) => el.tagName === "ASK-USER-CARD")) {
    const edge = card.getBoundingClientRect().right;
    for (const el of all(card.shadowRoot)) {
      const cs = getComputedStyle(el), r = el.getBoundingClientRect();
      if (cs.display === "none" || r.width === 0) continue;
      if (r.right > edge + 1) found.push({ el: name(el), kind: "past card edge", px: Math.round(r.right - edge) });
      if (/hidden|clip|auto|scroll/.test(cs.overflowX) && el.scrollWidth - el.clientWidth > 1 && cs.textOverflow !== "ellipsis") found.push({ el: name(el), kind: "overflows its box", px: el.scrollWidth - el.clientWidth });
    }
  }
  const page = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (page > 1) found.push({ el: "html", kind: "page scrolls horizontally", px: page });
  return found;
};
const browser = await chromium.launch({ executablePath: process.env.HOME + "/.pi-workbench/sandbox-caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell" });
const report = {};
for (const v of ["A", "B"]) {
  const out = new URL(`./${v}/`, import.meta.url).pathname;
  mkdirSync(out, { recursive: true });
  for (const width of [390, 1280]) {
    const height = width === 390 ? 844 : 900;
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: width === 390 ? 2 : 1, colorScheme: "dark" });
    for (const q of [1, 2, 3, 4]) for (const s of ["transcript", "drawer"]) {
      await page.goto(`${base}?s=${s}&q=${q}&v=${v}`);
      await page.waitForSelector("body[data-ready]");
      await page.waitForTimeout(400);
      const card = page.locator("ask-user-card").first();
      const file = (extra = "") => `${out}${width}-${s}-${names[q]}${extra}.png`;
      const shot = (extra) => s === "drawer" ? page.screenshot({ path: file(extra) }) : card.screenshot({ path: file(extra) });
      await shot();
      report[`${v} ${width} ${s} ${names[q]}`] = await page.evaluate(MEASURE);
      // Custom opened: its field below the cards (or under Custom in a list).
      if (q === 1 || q === 4) {
        await card.locator("input[value='__pi_web_other__']").check();
        await page.waitForTimeout(300);
        await shot("-custom-open");
        report[`${v} ${width} ${s} ${names[q]} custom-open`] = await page.evaluate(MEASURE);
      }
    }
    await page.close();
  }
}
await browser.close();
writeFileSync(new URL("./overflow.json", import.meta.url), JSON.stringify(report, null, 2));
const bad = Object.entries(report).filter(([, f]) => f.length > 0);
console.log(`${Object.keys(report).length} scenes measured; with findings: ${bad.length}`);
for (const [k, f] of bad) console.log(k, JSON.stringify(f));
