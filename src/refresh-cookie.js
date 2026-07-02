#!/usr/bin/env node
/**
 * MiMo Cookie Auto-Refresher for cc-switch
 *
 * Refreshes Xiaomi MiMo platform cookies by reusing a persistent Chrome profile,
 * then writes the new cookies into the cc-switch SQLite database for all MiMo providers.
 *
 * Usage:
 *   node src/refresh-cookie.js              # silent refresh (headless), used by scheduler
 *   node src/refresh-cookie.js --login      # open visible browser for initial login
 *   node src/refresh-cookie.js --check      # only test if current DB cookie is valid
 *   node src/refresh-cookie.js --verbose    # print debug info
 *
 * Environment:
 *   CC_SWITCH_DB   Override path to cc-switch.db (default: ~/.cc-switch/cc-switch.db)
 */

"use strict";

const { chromium } = require("playwright");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { execFileSync } = require("child_process");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const SCRIPT_DIR = __dirname;
const PROJECT_DIR = path.resolve(SCRIPT_DIR, "..");
const PROFILE_DIR = path.join(PROJECT_DIR, ".browser-profile");
const LOG_DIR = path.join(PROJECT_DIR, "logs");

const CC_SWITCH_DB =
  process.env.CC_SWITCH_DB ||
  path.join(os.homedir(), ".cc-switch", "cc-switch.db");

const MIMO_CONSOLE_URL =
  "https://platform.xiaomimimo.com/console/plan-manage";

const MIMO_USAGE_API =
  "https://platform.xiaomimimo.com/api/v1/tokenPlan/usage";

// Cookies we care about (order matters for reconstruction)
const COOKIE_NAMES = [
  "serviceToken",
  "api-platform_serviceToken",
  "userId",
  "api-platform_slh",
  "api-platform_ph",
  "xiaomichatbot_ph",
];

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function timestamp() {
  return new Date().toISOString().replace("T", " ").substring(0, 19);
}

function ensureLogDir() {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
}

function log(msg) {
  const line = `[${timestamp()}] ${msg}`;
  console.log(line);
  ensureLogDir();
  fs.appendFileSync(path.join(LOG_DIR, "refresh.log"), line + "\n");
}

function logError(msg, err) {
  const detail = err ? `: ${err.message || err}` : "";
  const line = `[${timestamp()}] ERROR: ${msg}${detail}`;
  console.error(line);
  ensureLogDir();
  fs.appendFileSync(path.join(LOG_DIR, "refresh.log"), line + "\n");
  if (err && err.stack) {
    fs.appendFileSync(path.join(LOG_DIR, "refresh.log"), err.stack + "\n");
  }
}

// ---------------------------------------------------------------------------
// SQLite + DB backup helpers
// ---------------------------------------------------------------------------

function sqliteQuery(sql) {
  try {
    const result = execFileSync("sqlite3", [CC_SWITCH_DB, sql], {
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
    });
    return result.trim();
  } catch (e) {
    throw new Error(`SQLite query failed: ${e.message}`);
  }
}

function backupDB() {
  try {
    const stamp = new Date()
      .toISOString()
      .replace(/[:.]/g, "-")
      .substring(0, 19);
    const backupDir = path.join(path.dirname(CC_SWITCH_DB), "backups");
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = path.join(
      backupDir,
      `mimo-cookie-${stamp}.db`
    );
    // Use sqlite3 .backup for a safe consistent copy
    execFileSync("sqlite3", [
      CC_SWITCH_DB,
      `.backup '${backupPath}'`,
    ]);
    log(`Database backed up to ${backupPath}`);
    return backupPath;
  } catch (e) {
    logError("Database backup failed (continuing anyway)", e);
    return null;
  }
}

function findMiMoProviders() {
  const rows = sqliteQuery(
    "SELECT id, app_type, name FROM providers WHERE name LIKE '%MiMo%' OR name LIKE '%mimo%';"
  );
  if (!rows) return [];
  const result = [];
  for (const line of rows.split("\n")) {
    const parts = line.split("|");
    if (parts.length >= 3) {
      result.push({ id: parts[0], app_type: parts[1], name: parts[2] });
    }
  }
  return result;
}

function getProviderMeta(providerId) {
  const row = sqliteQuery(
    `SELECT meta FROM providers WHERE id='${providerId}' LIMIT 1;`
  );
  if (!row) return null;
  return JSON.parse(row);
}

function updateProviderMeta(providerId, metaObj) {
  const metaStr = JSON.stringify(metaObj);
  const escaped = metaStr.replace(/'/g, "''");
  sqliteQuery(`UPDATE providers SET meta='${escaped}' WHERE id='${providerId}';`);
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

function buildCookieString(cookies) {
  const cookieMap = {};
  for (const c of cookies) {
    cookieMap[c.name] = c.value;
  }
  const parts = [];
  for (const name of COOKIE_NAMES) {
    if (cookieMap[name] !== undefined) {
      if (name === "serviceToken" || name === "api-platform_serviceToken") {
        parts.push(`${name}="${cookieMap[name]}"`);
      } else {
        parts.push(`${name}=${cookieMap[name]}`);
      }
    }
  }
  return parts.join("; ");
}

function updateCookieInCode(code, newCookie) {
  // Handle both formats: Cookie: `...` and "Cookie": `...`
  const cookieRegex = /("Cookie"\s*:\s*`|Cookie\s*:\s*`)([^`]*)(`)/;
  if (!code.match(cookieRegex)) {
    throw new Error("Could not find Cookie template literal in usage_script code");
  }
  return code.replace(cookieRegex, `$1${newCookie}$3`);
}

async function validateCookie(cookieString) {
  try {
    const resp = await fetch(MIMO_USAGE_API, {
      method: "GET",
      headers: {
        Cookie: cookieString,
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Accept-Encoding": "gzip, deflate, br",
        Referer: "https://platform.xiaomimimo.com/console/plan-manage",
        Origin: "https://platform.xiaomimimo.com",
      },
    });
    return resp.status === 200;
  } catch (e) {
    logError("Cookie validation request failed", e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Browser logic
// ---------------------------------------------------------------------------

async function refreshCookies(loginMode = false, verbose = false) {
  if (!fs.existsSync(PROFILE_DIR)) {
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
  }

  log(
    loginMode
      ? "Launching browser in LOGIN mode (visible)..."
      : "Launching browser (headless) to refresh cookies..."
  );

  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless: !loginMode,
    viewport: { width: 1280, height: 800 },
    locale: "zh-CN",
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });

  const page = await context.newPage();

  try {
    // Navigate with generous timeout; don't fail if page is slow
    try {
      await page.goto(MIMO_CONSOLE_URL, {
        timeout: 45000,
        waitUntil: "domcontentloaded",
      });
    } catch (e) {
      if (verbose) log("Initial navigation was slow/timed out, continuing...");
    }

    if (loginMode) {
      log("");
      log("========================================================");
      log("  LOGIN MODE: Browser window is open.");
      log("  Please log in to your MiMo account if not already.");
      log("  Once you see the console dashboard, press ENTER here");
      log("  to capture and save cookies.");
      log("========================================================");
      log("");
      await new Promise((resolve) => {
        process.stdin.resume();
        process.stdin.once("data", resolve);
      });
      // Reload to capture post-login cookies
      try {
        await page.goto(MIMO_CONSOLE_URL, {
          timeout: 30000,
          waitUntil: "networkidle",
        });
      } catch (e) {
        log("Reload after login was slow, continuing to extract cookies...");
      }
    }

    // Give the page time to settle and trigger any token refresh via JS
    await page.waitForTimeout(4000);

    // Test API call directly in browser to get the cookie string that works
    if (verbose) log("Testing API call in browser to capture working cookie...");

    const apiResult = await page.evaluate(async () => {
      try {
        const resp = await fetch(
          "https://platform.xiaomimimo.com/api/v1/tokenPlan/usage",
          {
            credentials: "include",
            headers: {
              "Accept": "application/json, text/plain, */*",
            }
          }
        );

        // Get response headers (includes Set-Cookie if any)
        const headers = {};
        resp.headers.forEach((value, key) => {
          headers[key] = value;
        });

        return {
          status: resp.status,
          ok: resp.ok,
          headers: headers,
          cookie: document.cookie, // non-httpOnly cookies
        };
      } catch (e) {
        return { error: e.message };
      }
    });

    if (verbose) {
      log(`API test result: ${JSON.stringify(apiResult, null, 2)}`);
    }

    if (apiResult.error) {
      logError(`API call failed in browser: ${apiResult.error}`);
      await context.close();
      return null;
    }

    if (apiResult.status !== 200) {
      logError(`API returned status ${apiResult.status}. Session may have expired.`);
      await context.close();
      return null;
    }

    // Get all cookies from browser context (including httpOnly)
    const allCookies = await context.cookies();
    const xiaomiCookies = allCookies.filter(c =>
      c.domain.includes("xiaomimimo.com") || c.domain.includes(".xiaomimimo.com")
    );

    if (verbose) {
      log(`Found ${xiaomiCookies.length} cookies in browser context:`);
      xiaomiCookies.forEach((c) =>
        log(`  ${c.name} = ${c.value.substring(0, 30)}... (domain: ${c.domain}, httpOnly: ${c.httpOnly})`)
      );
    }

    // Build cookie string from all xiaomi cookies
    const cookieString = xiaomiCookies.map(c => `${c.name}=${c.value}`).join("; ");

    const hasServiceToken = cookieString.includes("serviceToken") ||
                           cookieString.includes("api-platform_serviceToken");

    if (!hasServiceToken) {
      logError("No serviceToken found. Session may have expired or not logged in.");
      logError("Please run: node src/refresh-cookie.js --login  to re-authenticate.");
      await context.close();
      return null;
    }

    const count = cookieString.split("; ").filter(Boolean).length;
    log(`✅ Got working cookie string with ${count} cookie fields from browser`);

    await context.close();
    return cookieString;
  } catch (e) {
    logError("Error during cookie refresh", e);
    try {
      await context.close();
    } catch (_) {}
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const loginMode = args.includes("--login");
  const checkMode = args.includes("--check");
  const verbose = args.includes("--verbose") || args.includes("-v");

  log("=== MiMo Cookie Refresh Started ===");

  if (!fs.existsSync(CC_SWITCH_DB)) {
    logError(`cc-switch database not found: ${CC_SWITCH_DB}`);
    logError("Set CC_SWITCH_DB env var to override.");
    process.exit(1);
  }

  const providers = findMiMoProviders();
  if (providers.length === 0) {
    logError("No MiMo providers found in cc-switch database.");
    process.exit(1);
  }
  log(`Found ${providers.length} MiMo provider(s): ${providers.map((p) => p.name).join(", ")}`);

  // --check mode: validate current DB cookie only
  if (checkMode) {
    log("CHECK MODE: validating current cookies in DB...");
    const first = providers[0];
    const meta = getProviderMeta(first.id);
    if (!meta?.usage_script?.code) {
      logError("No usage_script found");
      process.exit(1);
    }
    const cookieMatch = meta.usage_script.code.match(/Cookie:\s*`([^`]*)`/);
    if (!cookieMatch) {
      logError("Could not extract cookie from code");
      process.exit(1);
    }
    const valid = await validateCookie(cookieMatch[1]);
    if (valid) {
      log("✓ Current cookie is VALID");
      process.exit(0);
    } else {
      log("✗ Current cookie is INVALID or EXPIRED");
      process.exit(1);
    }
  }

  // Refresh cookies via browser
  const newCookie = await refreshCookies(loginMode, verbose);
  if (!newCookie) {
    logError("Failed to obtain fresh cookies");
    process.exit(1);
  }

  // Validate the new cookie
  log("Validating refreshed cookie...");
  const isValid = await validateCookie(newCookie);
  if (!isValid) {
    logError("Refreshed cookie failed validation. Session may have expired.");
    logError("Run: node src/refresh-cookie.js --login  to re-authenticate.");
    process.exit(1);
  }
  log("✓ Refreshed cookie is valid");

  // Backup DB before writing
  backupDB();

  // Update ALL MiMo providers in DB
  let updatedCount = 0;
  for (const provider of providers) {
    const meta = getProviderMeta(provider.id);
    if (!meta?.usage_script?.code) {
      log(`Skipping ${provider.name} (${provider.id}): no usage_script`);
      continue;
    }
    if (!meta.usage_script.code.includes("Cookie")) {
      log(`Skipping ${provider.name} (${provider.id}): no Cookie in code`);
      continue;
    }
    try {
      const newCode = updateCookieInCode(meta.usage_script.code, newCookie);
      meta.usage_script.code = newCode;
      updateProviderMeta(provider.id, meta);
      log(`✓ Updated ${provider.name} [${provider.app_type}] (${provider.id})`);
      updatedCount++;
    } catch (e) {
      logError(`Failed to update ${provider.name} (${provider.id})`, e);
    }
  }

  log(`=== Done. Updated ${updatedCount} provider(s). ===`);

  if (updatedCount === 0) {
    logError("No providers were updated!");
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  logError("Unhandled error", e);
  process.exit(1);
});
