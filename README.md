# X Auto — Signup Automation

End-to-end X (Twitter) account signup automation using **Playwright** with stealth fingerprinting and **Groq AI** (vision) for smart bot-detection bypass.

## Features

- Human-like mouse movement (cubic Bézier curves), typing rhythm, and reading pauses
- Deep browser fingerprint hardening: WebGL, Canvas noise, AudioContext noise, navigator properties
- `playwright-extra` + stealth plugin (all evasions enabled)
- **Groq AI** (`llama-4-scout` vision model) for:
  - Analyzing unknown page states after each critical step
  - CAPTCHA detection and solving
  - AI-suggested fallback selectors when known locators fail
  - Post-mortem analysis on failure
- Smart loading detection — waits for X's spinner to finish before proceeding
- OTP monitoring loop — screenshots every 20 s during wait, auto-detects and prompts for verification code
- "Close or wait" prompt at the end so you can inspect the browser window

## Setup

```bash
git clone https://github.com/KirtiPatel79/X_auto.git
cd X_auto
npm install
npx playwright install --with-deps chromium
cp .env.example .env
# edit .env and fill in your values
```

## Configuration (`.env`)

| Variable | Required | Description |
|---|---|---|
| `BASE_URL` | Yes | Signup URL (default: `https://x.com/i/flow/signup`) |
| `TEST_EMAIL` | Yes | Email address to register |
| `GROQ_API_KEY` | Recommended | Free key from [console.groq.com/keys](https://console.groq.com/keys) |
| `HEADLESS` | No | `false` (default, harder to detect) or `true` |
| `PROXY_SERVER` | No | `http://user:pass@host:port` |
| `CHROME_CHANNEL` | No | `chrome` or `msedge` to use installed browser instead of bundled Chromium |

## Run

```bash
node x_signup_full.js
```

## Flow

1. Navigate to signup URL
2. Click "Create account"
3. Fill random Name, Email (from `.env`), random DOB
4. Wait for X's loading spinner to finish (up to 60 s)
5. Prompt for OTP / verification code
6. Set password
7. Complete onboarding (skip profile pic, username, notifications; pick language, interest, follow)
8. Ask user: close browser now or wait N minutes (with screenshot + OTP monitoring every 20 s)

## Notes

- Running with `HEADLESS=false` (a visible window) is strongly recommended — headless browsers are much easier for X to detect
- Setting `CHROME_CHANNEL=chrome` uses your locally installed Chrome binary, which has a better fingerprint than bundled Chromium
- AI features are optional but significantly improve recovery from unexpected states
