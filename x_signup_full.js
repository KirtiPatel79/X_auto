// x_signup_full.js
//
// PURPOSE: End-to-end X (Twitter) signup automation with AI-assisted bot detection bypass.
// USES: Playwright + stealth plugin + Groq AI (vision) for smart decision-making.
//
// FLOW:
//  1) Landing: navigate, click "Create account"
//  2) Info: fill random Name, Email (env), random DOB, click Next
//  3) OTP: prompt in terminal, submit
//  4) Password: set strong password, click Sign up
//  5) Onboarding: skip profile pic, username, notifications; pick language, interest, follow
//  6) Ask user whether to close browser or keep it open
//
// RUN:
//   node x_signup_full.js
//
// ENV VARS (in .env):
//   BASE_URL         — signup URL
//   TEST_EMAIL       — email to register
//   GROQ_API_KEY     — Groq API key (https://console.groq.com/keys)
//   HEADLESS         — "true" or "false" (default: false — IMPORTANT for bot bypass)
//   PROXY_SERVER     — optional: http://user:pass@host:port
//   CHROME_CHANNEL   — "chrome" | "msedge" | "" (default: "" = bundled Chromium)

require("dotenv").config();

const { chromium } = require("playwright-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");
const Groq = require("groq-sdk");
const readline = require("readline");
const fs = require("fs");
const path = require("path");

// ── Stealth plugin (all evasions) ─────────────────────────────────────────────
const stealth = StealthPlugin();
chromium.use(stealth);

// ── Groq AI setup ─────────────────────────────────────────────────────────────
// Vision model — Llama 4 Scout (replaces decommissioned llama-3.2-11b-vision-preview)
const GROQ_VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";
// Text-only model
const GROQ_TEXT_MODEL   = "llama-3.3-70b-versatile";

const GROQ_API_KEY = process.env.GROQ_API_KEY;
let groqClient = null;
if (GROQ_API_KEY) {
  groqClient = new Groq({ apiKey: GROQ_API_KEY });
}

// ── Logging ───────────────────────────────────────────────────────────────────
const COLORS = { DEBUG: "\x1b[36m", INFO: "\x1b[32m", WARN: "\x1b[33m", ERROR: "\x1b[31m", AI: "\x1b[35m" };
const RESET = "\x1b[0m";
function log(level, message, extra = "") {
  const ts = new Date().toISOString();
  const color = COLORS[level] || "";
  const extraStr = extra ? ` | ${JSON.stringify(extra)}` : "";
  console.log(`${color}[${ts}] [${(level || "").padEnd(5)}] ${message}${extraStr}${RESET}`);
}

// ── Screenshots ───────────────────────────────────────────────────────────────
const SCREENSHOT_DIR = path.join(__dirname, "screenshots");
let stepCounter = 0;

function ensureScreenshotDir() {
  if (!fs.existsSync(SCREENSHOT_DIR)) {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  }
}

async function captureStep(page, label) {
  stepCounter++;
  const num = String(stepCounter).padStart(2, "0");
  const filename = `step_${num}_${label.replace(/\s+/g, "_").replace(/[^a-z0-9_]/gi, "")}.png`;
  const filepath = path.join(SCREENSHOT_DIR, filename);
  try {
    await page.screenshot({ path: filepath, fullPage: true });
    log("INFO", `Screenshot: step ${num} — ${label}`, { file: filename });
  } catch (e) {
    log("WARN", `Screenshot failed: ${e.message}`);
  }
  return filepath;
}

// ── AI helpers (Groq) ─────────────────────────────────────────────────────────

// Internal: call Groq with optional screenshot image attached.
async function groqCall(prompt, screenshotBuffer = null, model = null) {
  if (!groqClient) return null;
  const useModel = model || (screenshotBuffer ? GROQ_VISION_MODEL : GROQ_TEXT_MODEL);
  const content = [];
  if (screenshotBuffer) {
    const b64 = screenshotBuffer.toString("base64");
    content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } });
  }
  content.push({ type: "text", text: prompt });
  const resp = await groqClient.chat.completions.create({
    model: useModel,
    messages: [{ role: "user", content }],
    max_tokens: 512,
    temperature: 0.2,
  });
  return resp.choices[0]?.message?.content?.trim() ?? null;
}

// Parse a JSON block out of an AI response (handles markdown fences).
function parseAiJson(raw) {
  try {
    return JSON.parse(raw.replace(/```json|```/g, "").trim());
  } catch {
    return null;
  }
}

// Analyze current page state — detects CAPTCHAs, errors, unexpected flows.
async function aiAnalyzePage(page, question = "What is shown on this page? Is there a CAPTCHA, error, or unexpected state?") {
  if (!groqClient) { log("WARN", "[AI] No GROQ_API_KEY — skipping analysis"); return null; }
  try {
    const buf = await page.screenshot({ fullPage: false });
    log("AI", `[Groq] Analyzing page: "${question}"`);
    const prompt = question +
      '\n\nRespond ONLY in JSON (no markdown): { "state": "<what you see>", "hasCaptcha": <bool>, "hasError": <bool>, "suggestedAction": "<brief action>", "details": "<any important visible text>" }';
    const raw = await groqCall(prompt, buf);
    log("AI", `[Groq] Response: ${raw}`);
    return parseAiJson(raw) ?? { state: raw, hasCaptcha: false, hasError: false, suggestedAction: raw, details: raw };
  } catch (e) {
    log("WARN", `[AI] Page analysis failed: ${e.message}`);
    return null;
  }
}

// Attempt to solve a CAPTCHA visible in the current screenshot.
async function aiSolveCaptcha(page) {
  if (!groqClient) return null;
  try {
    const buf = await page.screenshot({ fullPage: false });
    log("AI", "[Groq] Attempting CAPTCHA solve...");
    const prompt =
      "This screenshot contains a CAPTCHA challenge. Identify it and provide the solution. " +
      'Respond ONLY in JSON: { "type": "text|click|audio|unknown", "answer": "<text answer if text CAPTCHA>", "instructions": "<step-by-step for click challenges>" }';
    const raw = await groqCall(prompt, buf);
    log("AI", `[Groq] CAPTCHA response: ${raw}`);
    return parseAiJson(raw) ?? { type: "unknown", answer: raw, instructions: raw };
  } catch (e) {
    log("WARN", `[AI] CAPTCHA solve failed: ${e.message}`);
    return null;
  }
}

// When known selectors fail, ask AI to suggest how to find the target element.
async function aiSuggestSelector(page, goal) {
  if (!groqClient) return null;
  try {
    const buf = await page.screenshot({ fullPage: false });
    log("AI", `[Groq] Suggesting selector for: "${goal}"`);
    const prompt =
      `The browser automation is trying to: "${goal}". ` +
      'Look at the screenshot and suggest the best locator. ' +
      'Respond ONLY in JSON: { "strategy": "role|text|css|xpath", "selector": "<value>", "action": "click|fill", "value": "<fill value if any>" }';
    const raw = await groqCall(prompt, buf);
    return parseAiJson(raw);
  } catch (e) {
    log("WARN", `[AI] Selector suggestion failed: ${e.message}`);
    return null;
  }
}

// ── Human-like random data ────────────────────────────────────────────────────
function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); resolve(a.trim()); }));
}

function randomName() {
  const firsts = ["Alex", "John", "David", "Chris", "Sam", "Ryan", "Daniel", "Aman", "Ravi", "Jay", "Neel", "Tyler", "Marcus", "Ethan", "Liam", "Noah", "Lucas", "Oliver", "Mason", "Logan"];
  const lasts = ["Smith", "Brown", "Taylor", "Wilson", "Johnson", "Clark", "Patel", "Shah", "Mehta", "Desai", "Anderson", "Thomas", "Jackson", "White", "Harris", "Martin", "Thompson", "Garcia", "Miller", "Davis"];
  return `${firsts[Math.floor(Math.random() * firsts.length)]} ${lasts[Math.floor(Math.random() * lasts.length)]}`;
}

function randomDOB() {
  const year = Math.floor(Math.random() * (2001 - 1990 + 1)) + 1990;
  const month = Math.floor(Math.random() * 12) + 1;
  const daysInMonth = new Date(year, month, 0).getDate();
  const day = Math.floor(Math.random() * daysInMonth) + 1;
  return { year, month, day };
}

function monthLabel(month) {
  return new Date(0, month - 1).toLocaleString("default", { month: "long" });
}

// Box-Muller Gaussian random number
function gaussRand(mean, std) {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return mean + std * Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

// ── Human-like interactions ───────────────────────────────────────────────────
async function humanDelay(page, minMs, maxMs, reason = "pause") {
  const mean = (minMs + maxMs) / 2;
  const std = (maxMs - minMs) / 4;
  const chosen = Math.max(minMs, Math.min(maxMs, Math.round(gaussRand(mean, std))));
  log("DEBUG", `Delay [${reason}]: ${chosen}ms`);
  await page.waitForTimeout(chosen);
}

async function humanType(locator, text, wpmBase = 55) {
  // Vary WPM slightly per session to avoid fixed fingerprint
  const wpm = wpmBase + Math.round(gaussRand(0, 5));
  const msPerChar = 60000 / (wpm * 5);
  await locator.click();
  // Occasional burst then slow (realistic typing rhythm)
  let burstCounter = 0;
  const burstLen = Math.floor(gaussRand(4, 1.5));
  for (const char of text) {
    await locator.pressSequentially(char, { delay: 0 });
    burstCounter++;
    let delay;
    if (burstCounter < burstLen) {
      delay = Math.max(20, Math.round(gaussRand(msPerChar * 0.7, msPerChar * 0.25)));
    } else {
      // Small pause between bursts
      delay = Math.max(60, Math.round(gaussRand(msPerChar * 1.8, msPerChar * 0.5)));
      burstCounter = 0;
    }
    // Occasional typo-hesitation (not actually making a typo)
    if (Math.random() < 0.03) delay += Math.round(gaussRand(250, 80));
    await locator.page().waitForTimeout(delay);
  }
}

// Natural Bezier-curved mouse movement then click
async function humanClick(page, locator, timeout = 15000) {
  await locator.waitFor({ state: "visible", timeout });
  const box = await locator.boundingBox();
  if (!box) { await locator.click(); return; }

  const targetX = box.x + box.width / 2 + (Math.random() * 8 - 4);
  const targetY = box.y + box.height / 2 + (Math.random() * 8 - 4);

  const start = await page.evaluate(() => ({
    x: window._lastMouseX || (Math.random() * 600 + 100),
    y: window._lastMouseY || (Math.random() * 400 + 100),
  }));

  // Cubic Bezier for more natural curve
  const cp1x = start.x + (targetX - start.x) * 0.3 + (Math.random() * 80 - 40);
  const cp1y = start.y + (targetY - start.y) * 0.3 + (Math.random() * 80 - 40);
  const cp2x = start.x + (targetX - start.x) * 0.7 + (Math.random() * 60 - 30);
  const cp2y = start.y + (targetY - start.y) * 0.7 + (Math.random() * 60 - 30);

  const steps = Math.max(12, Math.floor(gaussRand(22, 6)));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const x = Math.round(mt * mt * mt * start.x + 3 * mt * mt * t * cp1x + 3 * mt * t * t * cp2x + t * t * t * targetX);
    const y = Math.round(mt * mt * mt * start.y + 3 * mt * mt * t * cp1y + 3 * mt * t * t * cp2y + t * t * t * targetY);
    await page.mouse.move(x, y);
    // Faster at start, slower near target (natural deceleration)
    const speedFactor = t > 0.7 ? 1.8 : 1;
    await page.waitForTimeout(Math.round(gaussRand(10 * speedFactor, 4)));
  }

  await page.evaluate(({ x, y }) => { window._lastMouseX = x; window._lastMouseY = y; },
    { x: Math.round(targetX), y: Math.round(targetY) });

  await page.waitForTimeout(Math.round(gaussRand(90, 35)));
  await locator.click({ position: { x: Math.round(box.width / 2 + (Math.random() * 6 - 3)), y: Math.round(box.height / 2 + (Math.random() * 4 - 2)) } });
}

async function humanScroll(page, direction = "down", amount = null) {
  const scrollAmount = amount ?? Math.round(gaussRand(250, 80));
  const deltaY = direction === "down" ? scrollAmount : -scrollAmount;
  await page.mouse.wheel(0, deltaY);
  await page.waitForTimeout(Math.round(gaussRand(300, 100)));
}

// Idle "reading" pause with subtle mouse drift
async function humanThinkingPause(page, minMs = 1200, maxMs = 3000) {
  const duration = Math.max(minMs, Math.min(maxMs, Math.round(gaussRand((minMs + maxMs) / 2, (maxMs - minMs) / 4))));
  log("DEBUG", `Thinking: ${duration}ms`);
  const drifts = Math.floor(duration / 500);
  for (let i = 0; i < drifts; i++) {
    const { x, y } = await page.evaluate(() => ({
      x: Math.max(50, Math.min(1300, (window._lastMouseX || 400) + Math.floor(Math.random() * 30 - 15))),
      y: Math.max(50, Math.min(700, (window._lastMouseY || 300) + Math.floor(Math.random() * 20 - 10))),
    }));
    await page.mouse.move(x, y);
    await page.waitForTimeout(Math.round(gaussRand(450, 90)));
  }
}

// ── Selector helpers ──────────────────────────────────────────────────────────
async function waitForAny(page, locators, timeout = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    for (const loc of locators) {
      if (await loc.isVisible().catch(() => false)) return loc;
    }
    await page.waitForTimeout(250);
  }
  throw new Error("Timed out waiting for expected element.");
}

async function safeClickByRole(page, role, nameRegex, timeout = 20000) {
  log("DEBUG", `Click role="${role}" name=${nameRegex}`);
  const loc = page.getByRole(role, { name: nameRegex });
  await humanClick(page, loc.first(), timeout);
  await humanDelay(page, 700, 1500, "post-click");
}

async function clickSkipIfPresent(page, timeout = 8000) {
  const skipBtn = page.getByRole("button", { name: /skip for now/i });
  if (await skipBtn.first().isVisible({ timeout }).catch(() => false)) {
    log("INFO", `"Skip for now" found — clicking`);
    await humanClick(page, skipBtn.first(), timeout);
    await humanDelay(page, 700, 1500, "post-skip");
    return true;
  }
  return false;
}

// ── Onboarding steps ──────────────────────────────────────────────────────────
async function pickRandomLanguageAndNext(page) {
  log("INFO", "[STEP] Picking language");
  const checkboxes = page.getByRole("checkbox");
  const count = await checkboxes.count();
  if (count < 1) throw new Error("No language checkboxes found.");
  const visibleIdx = [];
  for (let i = 0; i < count; i++) {
    if (await checkboxes.nth(i).isVisible().catch(() => false)) visibleIdx.push(i);
  }
  const pool = visibleIdx.length ? visibleIdx : [...Array(count).keys()];
  const idx = pool[Math.floor(Math.random() * pool.length)];
  log("DEBUG", `Selecting language checkbox #${idx}`);
  await humanClick(page, checkboxes.nth(idx), 10000);
  await humanDelay(page, 500, 1200, "post-language");
  await safeClickByRole(page, "button", /^next$/i, 15000);
}

async function pickOneInterestAndNext(page) {
  log("INFO", "[STEP] Picking interest");
  const candidates = page.getByRole("button").filter({ hasNotText: /next|skip|back|allow notifications|follow/i });
  const count = await candidates.count();
  if (count < 1) throw new Error("No interest buttons found.");
  const visible = [];
  for (let i = 0; i < count; i++) {
    if (await candidates.nth(i).isVisible().catch(() => false)) visible.push(i);
  }
  const pick = (visible.length ? visible : [...Array(count).keys()])[Math.floor(Math.random() * (visible.length || count))];
  log("DEBUG", `Clicking interest #${pick}`);
  await humanClick(page, candidates.nth(pick), 10000);
  await humanDelay(page, 500, 1200, "post-interest");
  await safeClickByRole(page, "button", /^next$/i, 15000);
}

async function followOneAndNext(page) {
  log("INFO", "[STEP] Following one account");
  const followButtons = page.getByRole("button", { name: /^follow$/i });
  const count = await followButtons.count();
  if (count < 1) throw new Error("No Follow buttons found.");
  for (let i = 0; i < count; i++) {
    if (await followButtons.nth(i).isVisible().catch(() => false)) {
      await humanClick(page, followButtons.nth(i), 10000);
      await humanDelay(page, 500, 1200, "post-follow");
      break;
    }
  }
  await safeClickByRole(page, "button", /^next$/i, 20000);
}

// ── Close or wait ────────────────────────────────────────────────────────────
// Wait for X's modal to finish its loading spinner and show real content.
// Returns "content" when something useful appears, "timeout" if it never did.
async function waitForModalContent(page, timeout = 60000) {
  log("INFO", "[LOAD] Waiting for modal to finish loading...");

  // Positive signals that mean the spinner is gone and content is rendered
  const signals = [
    page.getByRole("textbox", { name: /verification|code/i }),
    page.locator('input[inputmode="numeric"]'),
    page.getByText(/verification code|enter.*code|check your email/i),
    page.getByText(/something went wrong|try again later|error/i),
    page.getByRole("button",  { name: /^(next|verify|continue|sign up)$/i }),
    page.getByRole("textbox", { name: /password/i }),
    // fallback: any visible text input inside the modal
    page.locator('input[type="text"]:visible, input[type="email"]:visible'),
  ];

  const start = Date.now();
  let tick = 0;
  while (Date.now() - start < timeout) {
    for (const sig of signals) {
      if (await sig.first().isVisible({ timeout: 300 }).catch(() => false)) {
        const elapsed = Date.now() - start;
        log("INFO", `[LOAD] Content appeared after ${elapsed}ms`);
        // Small extra render-settle pause
        await page.waitForTimeout(600);
        return "content";
      }
    }
    tick++;
    if (tick % 6 === 0) {                           // log every ~3 s
      const elapsed = Math.round((Date.now() - start) / 1000);
      log("DEBUG", `[LOAD] Still loading... ${elapsed}s elapsed`);
    }
    await page.waitForTimeout(500);
  }

  log("WARN", `[LOAD] Modal still showing spinner after ${timeout / 1000}s — proceeding anyway`);
  return "timeout";
}

// Returns true if the current page looks like it's asking for a verification code.
async function isOtpScreenVisible(page) {
  const selectors = [
    page.getByRole("textbox", { name: /verification|code/i }),
    page.locator('input[inputmode="numeric"]'),
    page.locator('input[name="verfication_code"], input[name="verification_code"]'),
    page.getByText(/enter.*code|verification code|confirm.*email/i),
  ];
  for (const sel of selectors) {
    if (await sel.first().isVisible({ timeout: 800 }).catch(() => false)) return true;
  }
  return false;
}

async function askBeforeClose(browser, page) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const question = (q) => new Promise((resolve) => rl.question(q, (a) => resolve(a.trim())));

  log("INFO", "");
  log("INFO", "┌──────────────────────────────────────────────────────┐");
  log("INFO", "│  Browser is still open. What do you want to do?      │");
  log("INFO", "│  [c] Close browser now                               │");
  log("INFO", "│  [w] Wait N minutes — screenshots every 20s + watch  │");
  log("INFO", "│      for OTP screen and auto-prompt if found         │");
  log("INFO", "└──────────────────────────────────────────────────────┘");

  const choice = await question("Enter choice [c/w]: ");

  if (choice.toLowerCase().startsWith("w")) {
    const minutesRaw = await question("How many minutes to wait? (default: 5): ");
    const minutes = Math.max(1, parseInt(minutesRaw, 10) || 5);
    const totalMs  = minutes * 60 * 1000;
    const tickMs   = 20 * 1000; // screenshot + OTP check every 20 s
    const deadline = Date.now() + totalMs;
    let   tickNum  = 0;

    log("INFO", `Monitoring for ${minutes} min — screenshot + OTP check every 20s. Ctrl+C to exit early.`);

    while (Date.now() < deadline) {
      // Wait 20 s (or whatever is left)
      const waitMs = Math.min(tickMs, deadline - Date.now());
      await new Promise((r) => setTimeout(r, waitMs));
      if (Date.now() >= deadline) break;

      tickNum++;
      const remaining = Math.round((deadline - Date.now()) / 1000);

      // ── Screenshot ──
      const ts       = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const snapFile = path.join(SCREENSHOT_DIR, `watch_${String(tickNum).padStart(3, "0")}_${ts}.png`);
      try {
        await page.screenshot({ path: snapFile, fullPage: false });
        log("INFO", `[WATCH] Tick ${tickNum} | ~${remaining}s left | saved: ${path.basename(snapFile)}`);
      } catch (e) {
        log("WARN", `[WATCH] Screenshot failed: ${e.message}`);
      }

      // ── OTP detection (selector-based first, fast) ──
      let otpDetected = await isOtpScreenVisible(page);

      // ── AI page analysis (if Groq available and OTP not yet detected) ──
      if (!otpDetected && groqClient) {
        try {
          const buf = await page.screenshot({ fullPage: false });
          const state = await aiAnalyzePage(page,
            "Is this page asking for an OTP / email verification code? Or does it show a CAPTCHA or an error? Reply in JSON.");
          if (state) {
            log("AI", `[WATCH] AI state: ${state.state}`);
            if (state.hasCaptcha) {
              log("WARN", "[WATCH] CAPTCHA detected on screen — please solve it manually in the browser.");
            }
            if (state.hasError) {
              log("WARN", `[WATCH] Error on screen: ${state.details}`);
            }
            // treat AI OTP detection as positive if state text mentions OTP/verification
            if (/otp|verification code|confirm.*email|enter.*code/i.test(state.state + state.details)) {
              otpDetected = true;
            }
          }
        } catch (e) {
          log("WARN", `[WATCH] AI check error: ${e.message}`);
        }
      }

      // ── Handle OTP if detected ──
      if (otpDetected) {
        log("INFO", "");
        log("INFO", "*** OTP / VERIFICATION SCREEN DETECTED ***");
        const otp = await question("Enter the verification code sent to your email: ");
        if (otp) {
          try {
            // Try primary labelled input first, then numeric, then any text input
            const otpField =
              (await page.getByRole("textbox", { name: /verification|code/i }).first().isVisible({ timeout: 1000 }).catch(() => false)
                ? page.getByRole("textbox", { name: /verification|code/i }).first()
                : null) ||
              page.locator('input[inputmode="numeric"]').first();

            await humanType(otpField, otp, 38);
            await humanDelay(page, 500, 1200, "post-otp");
            await safeClickByRole(page, "button", /^(next|verify|continue|submit)$/i, 15000);
            log("INFO", "[WATCH] OTP submitted — continuing to monitor...");
          } catch (e) {
            log("WARN", `[WATCH] OTP submit failed: ${e.message} — try filling it manually in the browser.`);
          }
        } else {
          log("WARN", "[WATCH] No OTP entered — skipping.");
        }
      }
    }

    log("INFO", "Wait period ended.");
  }

  rl.close();
  await browser.close();
}

// ── Main ──────────────────────────────────────────────────────────────────────
(async () => {
  const baseUrl   = process.env.BASE_URL;
  const email     = process.env.TEST_EMAIL;
  const headless  = process.env.HEADLESS !== "false" ? false : true;  // default: false (non-headless)
  const proxy     = process.env.PROXY_SERVER || null;
  const channel   = process.env.CHROME_CHANNEL || null;               // e.g. "chrome" or "msedge"

  log("INFO", "=== X Signup Automation Starting ===");
  log("DEBUG", "Config", {
    BASE_URL: baseUrl || "(missing)",
    TEST_EMAIL: email || "(missing)",
    HEADLESS: headless,
    PROXY: proxy ? "[set]" : "(none)",
    CHROME_CHANNEL: channel || "chromium (bundled)",
    GROQ: GROQ_API_KEY ? "[set]" : "(missing — AI features disabled)",
  });

  if (!baseUrl || !email) {
    log("ERROR", "Missing BASE_URL or TEST_EMAIL in .env");
    process.exit(1);
  }

  ensureScreenshotDir();

  // ── Browser launch ──
  const launchOpts = {
    headless,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      // Critical: disable automation control flag
      "--disable-blink-features=AutomationControlled",
      // Realistic window size
      "--window-size=1440,900",
      // Avoid fingerprinting leaks
      "--disable-features=IsolateOrigins,site-per-process",
      "--allow-running-insecure-content",
      // Prevent WebRTC IP leak
      "--enforce-webrtc-ip-permission-check",
      // Make Chrome look more natural
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
    ],
  };
  if (channel) launchOpts.channel = channel;

  const browser = await chromium.launch(launchOpts);
  log("DEBUG", `Browser launched (headless=${headless}, channel=${channel || "chromium"})`);

  const contextOpts = {
    viewport: { width: 1440, height: 900 },
    // Recent Chrome UA — update periodically
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    locale: "en-US",
    timezoneId: "America/New_York",
    permissions: [],
    colorScheme: "light",
    extraHTTPHeaders: {
      "Accept-Language": "en-US,en;q=0.9",
      "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
    },
  };
  if (proxy) {
    contextOpts.proxy = { server: proxy };
    log("INFO", `Using proxy: ${proxy}`);
  }

  const context = await browser.newContext(contextOpts);

  // ── Deep fingerprint hardening ──
  await context.addInitScript(() => {
    // Remove webdriver flag (belt-and-suspenders beyond stealth plugin)
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });

    // Modern Chrome versions don't expose this property at all
    delete navigator.__proto__.webdriver;

    // WebGL — use a common Windows GPU
    const getParam = WebGLRenderingContext.prototype.getParameter;
    WebGLRenderingContext.prototype.getParameter = function (p) {
      if (p === 37445) return "Google Inc. (NVIDIA)";
      if (p === 37446) return "ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)";
      return getParam.call(this, p);
    };
    // Also patch WebGL2
    if (typeof WebGL2RenderingContext !== "undefined") {
      const getParam2 = WebGL2RenderingContext.prototype.getParameter;
      WebGL2RenderingContext.prototype.getParameter = function (p) {
        if (p === 37445) return "Google Inc. (NVIDIA)";
        if (p === 37446) return "ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)";
        return getParam2.call(this, p);
      };
    }

    // Canvas noise — adds imperceptible pixel noise to defeat canvas fingerprinting
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = function (type) {
      const ctx = this.getContext("2d");
      if (ctx) {
        const imageData = ctx.getImageData(0, 0, this.width || 1, this.height || 1);
        for (let i = 0; i < imageData.data.length; i += 4) {
          imageData.data[i]     ^= Math.floor(Math.random() * 3);
          imageData.data[i + 1] ^= Math.floor(Math.random() * 3);
          imageData.data[i + 2] ^= Math.floor(Math.random() * 3);
        }
        ctx.putImageData(imageData, 0, 0);
      }
      return origToDataURL.apply(this, arguments);
    };
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...args) {
      const ctx = origGetContext.apply(this, [type, ...args]);
      if (type === "2d" && ctx) {
        const origGetImageData = ctx.getImageData.bind(ctx);
        ctx.getImageData = function (x, y, w, h) {
          const data = origGetImageData(x, y, w, h);
          for (let i = 0; i < data.data.length; i += 4) {
            data.data[i]     ^= Math.floor(Math.random() * 3);
            data.data[i + 1] ^= Math.floor(Math.random() * 3);
            data.data[i + 2] ^= Math.floor(Math.random() * 3);
          }
          return data;
        };
      }
      return ctx;
    };

    // AudioContext fingerprint noise
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) {
      const origCreateAnalyser = AudioContextClass.prototype.createAnalyser;
      AudioContextClass.prototype.createAnalyser = function () {
        const analyser = origCreateAnalyser.call(this);
        const origGetFloatFrequency = analyser.getFloatFrequencyData.bind(analyser);
        analyser.getFloatFrequencyData = function (array) {
          origGetFloatFrequency(array);
          for (let i = 0; i < array.length; i++) {
            array[i] += (Math.random() - 0.5) * 0.001;
          }
        };
        return analyser;
      };
    }

    // Realistic Chrome-specific properties
    window.chrome = {
      app: { isInstalled: false, InstallState: { DISABLED: "disabled", INSTALLED: "installed", NOT_INSTALLED: "not_installed" }, RunningState: { CANNOT_RUN: "cannot_run", READY_TO_RUN: "ready_to_run", RUNNING: "running" } },
      csi: () => {},
      loadTimes: () => ({}),
      runtime: {
        OnInstalledReason: { CHROME_UPDATE: "chrome_update", INSTALL: "install", SHARED_MODULE_UPDATE: "shared_module_update", UPDATE: "update" },
        PlatformArch: { ARM: "arm", ARM64: "arm64", MIPS: "mips", MIPS64: "mips64", X86_32: "x86-32", X86_64: "x86-64" },
        PlatformOs: { ANDROID: "android", CROS: "cros", LINUX: "linux", MAC: "mac", OPENBSD: "openbsd", WIN: "win" },
        connect: () => {},
        sendMessage: () => {},
      },
    };

    // Screen — 1440x900 to match viewport
    Object.defineProperty(screen, "width",       { get: () => 1440 });
    Object.defineProperty(screen, "height",      { get: () => 900 });
    Object.defineProperty(screen, "availWidth",  { get: () => 1440 });
    Object.defineProperty(screen, "availHeight", { get: () => 860 });
    Object.defineProperty(screen, "colorDepth",  { get: () => 24 });
    Object.defineProperty(screen, "pixelDepth",  { get: () => 24 });

    // Navigator
    Object.defineProperty(navigator, "platform",           { get: () => "Win32" });
    Object.defineProperty(navigator, "hardwareConcurrency", { get: () => 8 });
    Object.defineProperty(navigator, "deviceMemory",        { get: () => 8 });
    Object.defineProperty(navigator, "maxTouchPoints",      { get: () => 0 });
    Object.defineProperty(navigator, "languages",           { get: () => Object.freeze(["en-US", "en"]) });
    Object.defineProperty(navigator, "vendor",              { get: () => "Google Inc." });
    Object.defineProperty(navigator, "appVersion",          { get: () => "5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" });

    // Plugins — realistic Chrome set
    Object.defineProperty(navigator, "plugins", {
      get: () => {
        const arr = [
          { name: "PDF Viewer",                  filename: "internal-pdf-viewer",          description: "Portable Document Format" },
          { name: "Chrome PDF Viewer",           filename: "internal-pdf-viewer",          description: "Portable Document Format" },
          { name: "Chromium PDF Viewer",         filename: "internal-pdf-viewer",          description: "Portable Document Format" },
          { name: "Microsoft Edge PDF Viewer",   filename: "internal-pdf-viewer",          description: "Portable Document Format" },
          { name: "WebKit built-in PDF",         filename: "internal-pdf-viewer",          description: "Portable Document Format" },
        ];
        arr.item = (i) => arr[i];
        arr.namedItem = (n) => arr.find((p) => p.name === n) || null;
        arr.refresh = () => {};
        Object.defineProperty(arr, "length", { get: () => 5 });
        return arr;
      },
    });
    Object.defineProperty(navigator, "mimeTypes", {
      get: () => {
        const arr = [
          { type: "application/pdf",              suffixes: "pdf",  description: "Portable Document Format", enabledPlugin: {} },
          { type: "text/pdf",                     suffixes: "pdf",  description: "Portable Document Format", enabledPlugin: {} },
        ];
        arr.item = (i) => arr[i];
        arr.namedItem = (n) => arr.find((m) => m.type === n) || null;
        Object.defineProperty(arr, "length", { get: () => 2 });
        return arr;
      },
    });

    // Notification permission: default
    if (window.Notification) {
      Object.defineProperty(Notification, "permission", { get: () => "default" });
    }

    // Battery — always charging, full
    if (navigator.getBattery) {
      navigator.getBattery = () => Promise.resolve({
        charging: true, chargingTime: 0, dischargingTime: Infinity, level: 1,
        addEventListener: () => {}, removeEventListener: () => {},
      });
    }

    // Mouse position tracker for natural movement continuity
    window._lastMouseX = Math.floor(Math.random() * 400 + 520);
    window._lastMouseY = Math.floor(Math.random() * 200 + 350);
    document.addEventListener("mousemove", (e) => {
      window._lastMouseX = e.clientX;
      window._lastMouseY = e.clientY;
    }, { passive: true });

    // Prevent frame-based automation detection
    Object.defineProperty(window, "outerWidth",  { get: () => 1440 });
    Object.defineProperty(window, "outerHeight", { get: () => 900 });
    Object.defineProperty(window, "innerWidth",  { get: () => 1440 });
    Object.defineProperty(window, "innerHeight", { get: () => 860 });
    Object.defineProperty(window, "screenX",     { get: () => 0 });
    Object.defineProperty(window, "screenY",     { get: () => 0 });
    Object.defineProperty(window, "pageXOffset", { get: () => 0 });
    Object.defineProperty(window, "pageYOffset", { get: () => 0 });
  });

  const page = await context.newPage();

  page.on("console", (msg) => {
    if (msg.type() !== "debug") log("DEBUG", `[BROWSER] ${msg.type()}: ${msg.text()}`);
  });
  page.on("pageerror", (err) => log("WARN", `[PAGE ERROR] ${err.message}`));

  try {
    // ── Step 0: Navigate ──
    log("INFO", "[STEP 0] Navigating to signup URL");
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 60000 });

    // Simulate reading the landing page
    await humanThinkingPause(page, 2000, 4000);
    await humanScroll(page, "down", Math.round(gaussRand(120, 40)));
    await humanDelay(page, 500, 1200, "after-scroll");
    await captureStep(page, "00_landing");

    // ── Step 1: Create Account ──
    log("INFO", '[STEP 1] Clicking "Create account"');
    await humanThinkingPause(page, 800, 2000);
    await safeClickByRole(page, "button", /^create account$/i, 30000);
    await captureStep(page, "01_after_create_account");

    // ── Step 2: Fill Info ──
    log("INFO", "[STEP 2] Filling user info");
    const name = randomName();
    const { year, month, day } = randomDOB();
    log("DEBUG", "User data", { name, dob: `${year}-${month}-${day}` });

    const nameField = page.getByRole("textbox", { name: /name/i });
    await nameField.waitFor({ state: "visible", timeout: 25000 });
    await humanThinkingPause(page, 500, 1200);
    await humanType(nameField, name, 52);

    // Email or "use email instead" toggle
    const emailInput     = page.getByRole("textbox", { name: /email/i }).first();
    const useEmailBtn    = page.getByRole("button", { name: /use email instead/i }).first();
    const useEmailLink   = page.getByRole("link",   { name: /use email instead/i }).first();
    const useEmailText   = page.getByText(/use email instead/i).first();

    const emailControl = await waitForAny(page, [emailInput, useEmailBtn, useEmailLink, useEmailText], 20000);

    if (!(await emailInput.isVisible().catch(() => false))) {
      log("INFO", '[STEP 2] Switching to email input');
      await humanThinkingPause(page, 400, 900);
      await humanClick(page, emailControl, 15000);
      await humanDelay(page, 700, 1400, "post-email-switch");
      await emailInput.waitFor({ state: "visible", timeout: 15000 });
    }

    await humanThinkingPause(page, 300, 800);
    await humanType(emailInput, email, 48);

    // Date of birth
    await humanThinkingPause(page, 700, 1800);
    const monthSel = page.getByRole("combobox", { name: /month/i });
    await humanClick(page, monthSel, 15000);
    await monthSel.selectOption({ label: monthLabel(month) });
    await humanDelay(page, 500, 1300, "post-month");

    const daySel = page.getByRole("combobox", { name: /day/i });
    await humanClick(page, daySel, 15000);
    await daySel.selectOption(day.toString());
    await humanDelay(page, 500, 1300, "post-day");

    const yearSel = page.getByRole("combobox", { name: /year/i });
    await humanClick(page, yearSel, 15000);
    await yearSel.selectOption(year.toString());
    await humanDelay(page, 600, 1600, "post-year");

    await captureStep(page, "02_info_filled");
    await humanThinkingPause(page, 1800, 4000); // "reading over form"

    log("INFO", "[STEP 2] Clicking Next");
    await safeClickByRole(page, "button", /^next$/i, 30000);
    await captureStep(page, "02b_after_next");

    // ── Wait for loading spinner to finish, THEN analyse ──
    const loadResult = await waitForModalContent(page, 60000);
    await captureStep(page, "02c_state_check");

    if (loadResult === "timeout") {
      log("WARN", "[STEP 2→3] Modal is still loading — X may be doing a slow bot-check. Giving 30 more seconds...");
      await humanDelay(page, 28000, 32000, "extra-load-wait");
      await captureStep(page, "02c_state_check_retry");
    }

    if (groqClient) {
      const state = await aiAnalyzePage(page,
        "The X (Twitter) signup modal just finished loading. What does it show now? " +
        "Is it a loading spinner (still loading), OTP/verification code screen, CAPTCHA, error, or something else? " +
        "IMPORTANT: if it is just a spinner/loading indicator with no other content, set hasCaptcha=false and hasError=false.");
      if (state) {
        log("AI", `Page state: ${state.state}`);

        if (/loading|spinner|please wait/i.test(state.state) && !state.hasCaptcha && !state.hasError) {
          log("WARN", "[AI] Page still loading per AI — waiting another 20s before OTP step");
          await humanDelay(page, 18000, 22000, "ai-detected-loading");
          await captureStep(page, "02c_state_check_loading");
        }
        if (state.hasCaptcha) {
          log("AI", "CAPTCHA detected — attempting AI solve");
          const solution = await aiSolveCaptcha(page);
          if (solution) {
            log("AI", `CAPTCHA solution: ${JSON.stringify(solution)}`);
            if (solution.type === "text" && solution.answer) {
              const captchaInput = page.locator('input[name*="captcha"], input[placeholder*="captcha"], input[aria-label*="captcha"]').first();
              if (await captchaInput.isVisible().catch(() => false)) {
                await humanType(captchaInput, solution.answer, 45);
                await safeClickByRole(page, "button", /submit|next|verify|continue/i, 15000);
              }
            } else {
              log("WARN", "[AI] CAPTCHA type not auto-solvable — please handle it manually in the browser window");
            }
          }
        }
        if (state.hasError) {
          log("WARN", `[AI] Error on screen: ${state.details}`);
        }
      }
    }

    // ── Step 3: OTP ──
    log("INFO", "[STEP 3] Waiting for OTP screen");
    const otpPrimary = page.getByRole("textbox", { name: /verification|code/i });
    const otpNumeric = page.locator('input[inputmode="numeric"]');
    const otpHidden  = page.locator('input[name="verfication_code"], input[name="verification_code"]');

    const anyOtpInput = await waitForAny(page, [otpPrimary, otpNumeric, otpHidden], 90000);
    await captureStep(page, "03_otp_screen");

    log("INFO", `Account info — name="${name}", email="${email}", DOB=${year}-${String(month).padStart(2,"0")}-${String(day).padStart(2,"0")}`);
    const otp = await ask("Enter OTP / verification code: ");
    if (!otp) throw new Error("No OTP provided.");

    await humanThinkingPause(page, 600, 1500);

    if (await otpPrimary.isVisible().catch(() => false)) {
      await humanType(otpPrimary, otp, 38);
    } else {
      const inputs = page.locator('input[inputmode="numeric"], input[type="text"]');
      const n = await inputs.count();
      if (n >= otp.length && otp.length >= 4) {
        for (let i = 0; i < otp.length; i++) {
          await humanClick(page, inputs.nth(i), 5000);
          await inputs.nth(i).fill(otp[i]);
          await humanDelay(page, 100, 300, `digit-${i}`);
        }
      } else {
        await anyOtpInput.fill?.(otp);
      }
    }

    await captureStep(page, "03b_otp_filled");
    await humanThinkingPause(page, 700, 1800);
    log("INFO", "[STEP 3] Submitting OTP");
    await safeClickByRole(page, "button", /^(next|verify|continue)$/i, 30000);
    await captureStep(page, "03c_after_otp");

    // ── Step 4: Password ──
    log("INFO", "[STEP 4] Password screen");
    const password = `Tr0ub4d@${Math.floor(Math.random() * 9000 + 1000)}`;
    log("INFO", `Generated password: ${password}`);

    const pwField = page.getByRole("textbox", { name: /^password$/i });
    await pwField.waitFor({ state: "visible", timeout: 60000 });
    await humanThinkingPause(page, 600, 1500);
    await humanType(pwField, password, 48);
    await captureStep(page, "04_password_filled");

    await humanThinkingPause(page, 1000, 2200);
    log("INFO", '[STEP 4] Clicking "Sign up"');
    await safeClickByRole(page, "button", /^sign up$/i, 30000);
    await captureStep(page, "04b_after_signup");

    // ── Step 5: Onboarding ──
    log("INFO", "[STEP 5a] Skip profile picture");
    await clickSkipIfPresent(page, 60000);
    await captureStep(page, "05a_profile_pic");

    log("INFO", "[STEP 5b] Skip username");
    await clickSkipIfPresent(page, 60000);
    await captureStep(page, "05b_username");

    log("INFO", "[STEP 5c] Skip notifications");
    await clickSkipIfPresent(page, 60000);
    await captureStep(page, "05c_notifications");

    log("INFO", "[STEP 5d] Language selection");
    await waitForAny(page, [page.getByText(/select language/i), page.getByRole("checkbox").first()], 60000);
    await captureStep(page, "05d_language");
    await pickRandomLanguageAndNext(page);

    log("INFO", "[STEP 5e] Interests");
    await waitForAny(page, [page.getByText(/what do you want to see/i), page.getByRole("button", { name: /^next$/i })], 60000);
    await captureStep(page, "05e_interests");
    await pickOneInterestAndNext(page);

    log("INFO", "[STEP 5f] Follow accounts");
    await waitForAny(page, [page.getByText(/follow 1 or more/i), page.getByRole("button", { name: /^follow$/i })], 60000);
    await captureStep(page, "05f_follow");
    await followOneAndNext(page);

    // ── Done ──
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await captureStep(page, "06_final");

    log("INFO", "=== Signup Completed Successfully ===");
    log("INFO", "Credentials", { email, password });
    log("INFO", `Screenshots: ${SCREENSHOT_DIR}`);

  } catch (err) {
    log("ERROR", `Automation failed: ${err.message}`);
    log("DEBUG", "Stack", { stack: err.stack });

    // AI post-mortem analysis
    if (groqClient) {
      try {
        const analysis = await aiAnalyzePage(page, "The automation script failed here. What went wrong? What does the current page show? What should be done next?");
        if (analysis) {
          log("AI", `Post-mortem analysis: ${JSON.stringify(analysis)}`);
        }
      } catch (aiErr) {
        log("WARN", `AI post-mortem failed: ${aiErr.message}`);
      }
    }

    try {
      const errPath = path.join(SCREENSHOT_DIR, "error_final.png");
      await page.screenshot({ path: errPath, fullPage: true });
      log("ERROR", `Error screenshot: ${errPath}`);
    } catch {}
    process.exitCode = 1;

  } finally {
    // Ask user before closing so they can inspect the browser window
    await askBeforeClose(browser, page);
    log("INFO", "Browser closed.");
  }
})();
