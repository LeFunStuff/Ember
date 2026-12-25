/* Renders the exact assets shipped in the APK, headless, in demo mode.
   This is an HTML render of the app assets — NOT an Android emulator. */
const { chromium } = require(process.env.HOME + "/workspace/work/qa/node_modules/playwright-core");
const fs = require("fs");
const path = require("path");

(async () => {
  const exe = fs.readdirSync(process.env.HOME + "/.cache/ms-playwright")
    .filter(d => d.startsWith("chromium_headless_shell"))
    .map(d => path.join(process.env.HOME, ".cache/ms-playwright", d,
      "chrome-headless-shell-linux64", "chrome-headless-shell"))[0];
  const browser = await chromium.launch({ executablePath: exe });
  const page = await browser.newPage({
    viewport: { width: 412, height: 915 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });
  page.on("console", m => { if (m.type() === "error") console.log("PAGE ERROR:", m.text()); });
  page.on("pageerror", e => console.log("PAGEERROR:", e.message));
  const base = "file://" + path.join(__dirname, "..", "assets", "index.html");
  const out = path.join(__dirname, "..", "screenshots");
  fs.mkdirSync(out, { recursive: true });
  const shots = [
    ["chat-list", "?demo=1"],
    ["group-chat", "?demo=1&view=chat"],
    ["profile", "?demo=1&view=profile"],
    ["connectors", "?demo=1&view=connectors"],
    ["config", ""]
  ];
  for (const [name, qs] of shots) {
    await page.goto(base + qs);
    await page.waitForTimeout(700);
    await page.screenshot({ path: path.join(out, name + ".png") });
    console.log("saved", name + ".png");
  }
  /* Exercise demo send + long-press sheet for a functional check. */
  await page.goto(base + "?demo=1&view=chat");
  await page.waitForTimeout(500);
  await page.fill("#composer-input", "Screenshot test **bold** @Gold 🔥");
  await page.click("#send-btn");
  await page.waitForTimeout(600);
  const sent = await page.evaluate(() =>
    document.body.innerText.includes("Screenshot test"));
  console.log("demo send visible:", sent);
  await page.screenshot({ path: path.join(out, "group-chat-sent.png") });
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
