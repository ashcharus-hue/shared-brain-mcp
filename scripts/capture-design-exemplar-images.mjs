import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { config, ensureDir, nowIso, slug, toPosix } from "../src/core.mjs";
import { addDesignExemplar, listDesignExemplars } from "../src/design-exemplars.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));
const outputDir = path.resolve(root, args.output || path.join("data", "design-exemplar-screenshots"));
const manifestPath = path.resolve(root, args.manifest || path.join("data", "design-exemplar-screenshots", "manifest.json"));
const viewport = { width: Number(args.width || 1440), height: Number(args.height || 1000) };
const screenshotSections = parseSections(args.sections || "full");
const adHostPattern = /(?:doubleclick|googlesyndication|googleadservices|adservice|adsystem|adnxs|taboola|outbrain|scorecardresearch|facebook\.net|analytics|hotjar|segment|fullstory|optimizely|clarity|quantserve|criteo|pubmatic|adsrvr)/i;
const blockedTitlePattern = /\b(?:access denied|forbidden|just a moment|captcha|not available|temporarily unavailable)\b/i;
const blockedLeadTextPattern = /^(?:access denied|request blocked|verify you are human|checking if the site connection is secure|captcha|too many requests|temporarily unavailable|not available in your region|enable javascript|please enable cookies)\b/i;

let browser = null;

try {
  ensureDir(outputDir);
  const exemplars = selectExemplars();
  const previous = readManifest();
  const results = [];
  browser = await launchBrowser();
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    locale: "en-US",
    ignoreHTTPSErrors: true,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36"
  });
  await context.route("**/*", async (route) => {
    const url = route.request().url();
    if (adHostPattern.test(url)) {
      await route.abort().catch(() => {});
      return;
    }
    await route.continue().catch(() => {});
  });

  for (const exemplar of exemplars) {
    const prior = previous.resultsById.get(exemplar.id);
    if (!args.force && prior?.ok && resultHasRequiredScreenshots(prior)) {
      results.push({ ...prior, skipped: "already-clean" });
      continue;
    }
    const result = await captureExemplar(context, exemplar);
    results.push(result);
    if (args.attach && result.ok) {
      attachScreenshotEvidence(exemplar, result);
    }
    console.log(`${result.ok ? "ok" : "fail"} ${exemplar.id} ${result.capturedUrl || ""}`);
  }

  const manifest = {
    generatedAt: nowIso(),
    tool: "chrome-headless-playwright",
    viewport,
    total: results.length,
    ok: results.filter((item) => item.ok).length,
    failed: results.filter((item) => !item.ok).length,
    results
  };
  ensureDir(path.dirname(manifestPath));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  console.log(JSON.stringify({
    ok: manifest.failed === 0,
    total: manifest.total,
    clean: manifest.ok,
    failed: manifest.failed,
    manifest: toPosix(path.relative(root, manifestPath))
  }, null, 2));
  process.exitCode = manifest.failed === 0 ? 0 : 1;
} catch (error) {
  console.error(error.stack || error.message);
  process.exitCode = 1;
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
}

function selectExemplars() {
  let exemplars = listDesignExemplars({ status: "approved" });
  if (args.category) {
    const wantedCategory = slug(args.category);
    exemplars = exemplars.filter((item) => item.category === wantedCategory);
  }
  if (args.ids.length) {
    const wanted = new Set(args.ids);
    exemplars = exemplars.filter((item) => wanted.has(item.id));
  }
  if (!args.all) {
    exemplars = exemplars.filter((item) => !hasRequiredScreenshotSections(item) || args.force);
  }
  exemplars.sort((a, b) => a.id.localeCompare(b.id));
  if (args.limit) {
    exemplars = exemplars.slice(0, Number(args.limit));
  }
  return exemplars;
}

async function captureExemplar(context, exemplar) {
  const candidates = candidateUrls(exemplar);
  const attempts = [];
  for (const targetUrl of candidates) {
    const page = await context.newPage();
    try {
      const attempt = await captureCandidate(page, exemplar, targetUrl);
      attempts.push(attempt);
      if (attempt.ok) {
        return {
          id: exemplar.id,
          category: exemplar.category,
          name: exemplar.name,
          ok: true,
          screenshot: attempt.screenshot,
          capturedUrl: attempt.capturedUrl,
          title: attempt.title,
          status: attempt.status,
          bytes: attempt.bytes,
          screenshots: attempt.screenshots,
          cleanup: attempt.cleanup,
          attempts
        };
      }
    } catch (error) {
      attempts.push({
        url: targetUrl,
        ok: false,
        issues: [`exception:${error.message}`]
      });
    } finally {
      await page.close().catch(() => {});
    }
  }
  return {
    id: exemplar.id,
    category: exemplar.category,
    name: exemplar.name,
    ok: false,
    attempts,
    issues: [...new Set(attempts.flatMap((attempt) => attempt.issues || ["unknown-failure"]))]
  };
}

async function captureCandidate(page, exemplar, targetUrl) {
  const started = Date.now();
  const response = await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: Number(args.timeout || 45000) });
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {});
  if (!args.noOverlayDismiss) await dismissOverlays(page);
  const cleanup = await sanitizePage(page);
  cleanup.preCapture = await applySiteSpecificPreCaptureInteraction(page, exemplar);
  await page.waitForTimeout(Number(args.settle || 1200));
  if (!args.noOverlayDismiss) await dismissOverlays(page);
  await page.waitForTimeout(500);
  const sectionResults = [];
  const sectionPageInfos = [];
  cleanup.consent = [];
  const coverageSections = await resolveCoverageSections(page);
  for (const section of coverageSections) {
    await scrollToSection(page, section);
    await page.waitForTimeout(500);
    if (!args.noOverlayDismiss) await dismissOverlays(page);
    const consentCleanup = await resolveLateConsent(page);
    cleanup.consent.push(...consentCleanup.actions.map((action) => `${section.section}:${action}`));
    const file = screenshotFile(exemplar, section);
    ensureDir(path.dirname(file));
    await page.screenshot({
      path: file,
      fullPage: false,
      animations: "disabled",
      caret: "hide",
      timeout: Number(args.screenshotTimeout || 15000)
    });
    const bytes = fs.statSync(file).size;
    sectionResults.push({
      ...section,
      path: toPosix(path.relative(root, file)),
      bytes,
      pageInfo: consentCleanup.pageInfo
    });
    sectionPageInfos.push(consentCleanup.pageInfo);
  }
  const pageInfo = mergePageInfos(sectionPageInfos);
  const status = response?.status() || null;
  const issues = [];
  if (/^chrome-error:\/\//i.test(page.url())) issues.push("browser-error-page");
  if (isOffsiteRedirect(targetUrl, page.url())) issues.push("offsite-redirect");
  if (isConsentSettingsPage(targetUrl, page.url())) issues.push("consent-settings-page");
  if (status && status >= 400) issues.push(`http-${status}`);
  for (const sectionResult of sectionResults) {
    if (sectionResult.bytes < Number(args.minBytes || 12000)) issues.push(`small-screenshot:${sectionResult.section}:${sectionResult.bytes}`);
  }
  if (isBlockedOrInterstitial(pageInfo)) issues.push("blocked-or-interstitial-text");
  if (isAuthWall(page.url(), pageInfo)) issues.push("auth-or-login-wall");
  const allowCanvasOnlyEvidence = cleanup.preCapture?.allowLittleVisibleText && pageInfo.fullViewportCanvas;
  if (pageInfo.visibleText.trim().length < 40 && !allowCanvasOnlyEvidence) issues.push("little-visible-text");
  for (const obstruction of pageInfo.obstructions) {
    issues.push(`visible-obstruction:${obstruction.kind}`);
  }
  return {
    url: targetUrl,
    ok: issues.length === 0,
    issues,
    screenshot: sectionResults[0]?.path || null,
    screenshots: sectionResults.map((sectionResult) => ({
      section: sectionResult.section,
      coverageMode: sectionResult.coverageMode,
      segmentIndex: sectionResult.segmentIndex,
      segmentCount: sectionResult.segmentCount,
      scrollY: sectionResult.scrollY,
      scrollHeight: sectionResult.scrollHeight,
      viewportHeight: sectionResult.viewportHeight,
      path: sectionResult.path,
      bytes: sectionResult.bytes
    })),
    capturedUrl: page.url(),
    title: pageInfo.title,
    status,
    bytes: sectionResults.reduce((sum, sectionResult) => sum + sectionResult.bytes, 0),
    cleanup,
    obstructions: pageInfo.obstructions,
    durationMs: Date.now() - started
  };
}

async function resolveCoverageSections(page) {
  if (!screenshotSections.includes("full")) {
    return screenshotSections.map((section) => ({ section, coverageMode: "named-section" }));
  }
  const metrics = await page.evaluate(() => {
    const scrollRoot = document.scrollingElement || document.documentElement;
    return {
      scrollHeight: Math.max(scrollRoot.scrollHeight, document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
      viewportHeight: window.innerHeight
    };
  }).catch(() => ({ scrollHeight: viewport.height, viewportHeight: viewport.height }));
  const viewportHeight = Math.max(1, Number(metrics.viewportHeight || viewport.height));
  const scrollHeight = Math.max(viewportHeight, Number(metrics.scrollHeight || viewportHeight));
  const maxScroll = Math.max(0, scrollHeight - viewportHeight);
  const step = Math.max(1, viewportHeight - Number(args.overlap || 80));
  const positions = [0];
  for (let scrollY = step; scrollY < maxScroll; scrollY += step) {
    positions.push(scrollY);
  }
  if (positions[positions.length - 1] !== maxScroll) positions.push(maxScroll);
  const uniquePositions = [...new Set(positions.map((value) => Math.max(0, Math.round(value))))];
  const segmentCount = uniquePositions.length;
  return uniquePositions.map((scrollY, index) => ({
    section: `segment-${String(index + 1).padStart(2, "0")}-of-${String(segmentCount).padStart(2, "0")}`,
    coverageMode: "full-scroll",
    segmentIndex: index + 1,
    segmentCount,
    scrollY,
    scrollHeight,
    viewportHeight
  }));
}

async function scrollToSection(page, section) {
  await page.evaluate((targetSection) => {
    const scrollRoot = document.scrollingElement || document.documentElement;
    if (typeof targetSection.scrollY === "number") {
      scrollRoot.scrollTo({ top: targetSection.scrollY, left: 0, behavior: "instant" });
      return;
    }
    if (targetSection.section === "top") {
      scrollRoot.scrollTo({ top: 0, left: 0, behavior: "instant" });
      return;
    }
    const maxScroll = Math.max(0, scrollRoot.scrollHeight - window.innerHeight);
    const top = targetSection.section === "middle" ? Math.round(maxScroll / 2) : maxScroll;
    scrollRoot.scrollTo({ top, left: 0, behavior: "instant" });
  }, section).catch(() => {});
}

function mergePageInfos(pageInfos) {
  const filtered = pageInfos.filter(Boolean);
  return {
    title: filtered.find((info) => info.title)?.title || "",
    visibleText: filtered.map((info) => info.visibleText || "").join("\n").slice(0, 12000),
    obstructions: filtered.flatMap((info) => info.obstructions || []).slice(0, 10),
    fullViewportCanvas: filtered.some((info) => info.fullViewportCanvas)
  };
}

function isAuthWall(capturedUrl, pageInfo) {
  const urlSuggestsAuth = /\/(?:login|log-in|signin|sign-in|auth|session)(?:[/?#]|$)/i.test(capturedUrl || "");
  const titleSuggestsAuth = /\b(?:login|log in|sign in|sign-in)\b/i.test(pageInfo.title || "");
  const textSuggestsAuth = /(?:continue with google|continue with apple|sign in to|log in to|single sign-on|enter your email)/i.test(pageInfo.visibleText || "");
  return (urlSuggestsAuth && (titleSuggestsAuth || textSuggestsAuth)) || (titleSuggestsAuth && textSuggestsAuth);
}

function isOffsiteRedirect(targetUrl, capturedUrl) {
  try {
    const target = new URL(targetUrl);
    const captured = new URL(capturedUrl);
    return siteRoot(target.hostname) !== siteRoot(captured.hostname);
  } catch {
    return false;
  }
}

function isConsentSettingsPage(targetUrl, capturedUrl) {
  try {
    const target = new URL(targetUrl);
    const captured = new URL(capturedUrl);
    if (siteRoot(target.hostname) !== siteRoot(captured.hostname)) return false;
    if (target.pathname === captured.pathname) return false;
    return /\/(?:cookie|cookies|cookie-notice|cookie-settings|privacy-settings|privacy-preferences)(?:[/?#-]|$)/i.test(captured.pathname);
  } catch {
    return false;
  }
}

function siteRoot(hostname) {
  const parts = String(hostname || "").toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  return parts.slice(-2).join(".");
}

function isBlockedOrInterstitial(pageInfo) {
  const title = pageInfo.title || "";
  const leadText = String(pageInfo.visibleText || "").trim().slice(0, 1600);
  if (blockedTitlePattern.test(title)) return true;
  if (blockedLeadTextPattern.test(leadText)) return true;
  if (/cloudflare/i.test(title) && /\b(?:verify|checking|ray id|security)\b/i.test(leadText)) return true;
  return false;
}

async function resolveLateConsent(page) {
  const actions = [];
  let pageInfo = await inspectPage(page);
  for (let pass = 0; pass < 4; pass += 1) {
    const consentObstructions = (pageInfo.obstructions || []).filter((obstruction) => {
      return /(cookie|consent|privacy preferences|privacy)/i.test(obstruction.text || "");
    });
    if (!consentObstructions.length) break;
    const clicked = await clickConsentControls(page);
    if (clicked) actions.push(`clicked:${clicked}`);
    await dismissOverlays(page);
    await page.waitForTimeout(900);
    pageInfo = await inspectPage(page);
  }
  const hidden = await hideDismissedConsentShells(page);
  if (hidden) {
    actions.push(`hid-consent-shell:${hidden}`);
    await page.waitForTimeout(300);
    pageInfo = await inspectPage(page);
  }
  const remainingConsent = (pageInfo.obstructions || []).filter((obstruction) => {
    return /(cookie|consent|privacy preferences|privacy)/i.test(obstruction.text || "");
  });
  if (remainingConsent.length && actions.some((action) => action.startsWith("clicked:"))) {
    const hiddenAfterClick = await hideDismissedConsentShells(page);
    if (hiddenAfterClick) actions.push(`hid-consent-shell:${hiddenAfterClick}`);
    pageInfo = await inspectPage(page);
  }
  return { actions, pageInfo };
}

async function hideDismissedConsentShells(page) {
  return page.evaluate(() => {
    const selectors = [
      "#cookiebanner",
      "#CybotCookiebotDialog",
      "#CookiebotWidget",
      "[id*='cookiebot' i]",
      "[class*='cookiebot' i]"
    ];
    let hidden = 0;
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        if (style.display === "none" || style.visibility === "hidden" || rect.width < 8 || rect.height < 8) continue;
        element.setAttribute("data-design-exemplar-consent-resolved", "true");
        element.style.setProperty("display", "none", "important");
        element.style.setProperty("visibility", "hidden", "important");
        hidden += 1;
      }
    }
    for (const element of document.querySelectorAll("button, [role='button'], a")) {
      const text = String(element.innerText || element.textContent || element.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      if (!/^(cookie settings|privacy settings|privacy preferences|manage consent)$/i.test(text)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width * rect.height > window.innerWidth * window.innerHeight * 0.06) continue;
      element.setAttribute("data-design-exemplar-consent-resolved", "true");
      element.style.setProperty("display", "none", "important");
      element.style.setProperty("visibility", "hidden", "important");
      hidden += 1;
    }
    return hidden;
  }).catch(() => 0);
}

async function dismissOverlays(page) {
  const clickedByLocator = await clickConsentControls(page);
  const closeSelectors = [
    "[aria-label='Close']",
    "[aria-label='close']",
    "[aria-label*='dismiss' i]",
    "[aria-label*='close' i]",
    "button[class*='close' i]",
    "button[class*='dismiss' i]"
  ];
  for (let pass = 0; pass < 5; pass += 1) {
    await page.keyboard.press("Escape").catch(() => {});
    for (const label of [/^No thanks$/i, /^Not now$/i, /^Maybe later$/i]) {
      await page.getByText(label).first().click({ timeout: 700 }).catch(() => {});
    }
    await page.evaluate((selectors) => {
      const overlaySelector = "dialog, [role='dialog'], [aria-modal='true'], [class*='modal' i], [id*='modal' i], [class*='cookie' i], [id*='cookie' i], [class*='consent' i], [id*='consent' i], [class*='newsletter' i], [id*='newsletter' i]";
      for (const selector of selectors) {
        for (const element of document.querySelectorAll(selector)) {
          const overlay = element.closest(overlaySelector);
          const rect = (overlay || element).getBoundingClientRect();
          const style = window.getComputedStyle(overlay || element);
          const areaRatio = (rect.width * rect.height) / (window.innerWidth * window.innerHeight);
          const overlayLike = overlay || ["fixed", "sticky"].includes(style.position) || areaRatio > 0.08;
          if (!overlayLike) continue;
          element.click();
          return true;
        }
      }
      for (const element of document.querySelectorAll("button, [role='button'], a")) {
        const text = String(element.innerText || element.textContent || element.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
        if (!/\b(close|dismiss)\b/i.test(text)) continue;
        const overlay = element.closest(overlaySelector);
        if (!overlay) continue;
        const rect = overlay.getBoundingClientRect();
        const areaRatio = (rect.width * rect.height) / (window.innerWidth * window.innerHeight);
        if (areaRatio < 0.08) continue;
        element.click();
        return true;
      }
      for (const element of document.querySelectorAll("dialog, [role='dialog'], [aria-modal='true'], [class*='modal' i], [id*='modal' i], [class*='newsletter' i], [id*='newsletter' i], body > div, body > section")) {
        const text = String(element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
        if (!/(join the list|email address|signing up for email|new product launches)/i.test(text)) continue;
        const rect = element.getBoundingClientRect();
        const style = window.getComputedStyle(element);
        const areaRatio = (rect.width * rect.height) / (window.innerWidth * window.innerHeight);
        if (!["fixed", "sticky"].includes(style.position) && areaRatio < 0.08) continue;
        element.setAttribute("data-design-exemplar-newsletter-rejected", "true");
        element.style.setProperty("display", "none", "important");
        element.style.setProperty("visibility", "hidden", "important");
        return true;
      }
      return false;
    }, closeSelectors).catch(() => false);
    const clicked = await page.evaluate(() => {
      const consentContextSelector = "dialog, [role='dialog'], [aria-modal='true'], [class*='modal' i], [id*='modal' i], [class*='cookie' i], [id*='cookie' i], [class*='consent' i], [id*='consent' i], [class*='privacy' i], [id*='privacy' i], [class*='newsletter' i], [id*='newsletter' i]";
      const hasConsentContext = (element) => {
        if (element.closest(consentContextSelector)) return true;
        const raw = [
          element.id,
          element.className,
          element.getAttribute("href"),
          element.parentElement?.id,
          element.parentElement?.className,
          element.parentElement?.innerText
        ].filter(Boolean).join(" ");
        return /(cookie|consent|privacy|gdpr|onetrust|cookiebot|newsletter|join the list|email updates|signing up for email)/i.test(raw);
      };
      const labels = [
        /^(reject all|reject|decline|no thanks|not now|skip|dismiss|close|only necessary|necessary only)$/i,
        /(reject all cookies|disable cookies|save preferences)/i,
        /^(accept all|accept|agree|i agree|got it|ok|okay|continue|continue to site|allow all)$/i,
        /(accept all cookies|allow all cookies|enable cookies)/i
      ];
      const candidates = [...document.querySelectorAll("button, [role='button'], a, input[type='button'], input[type='submit']")];
      for (const element of candidates) {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        if (style.visibility === "hidden" || style.display === "none" || rect.width < 8 || rect.height < 8) continue;
        const text = [
          element.innerText,
          element.textContent,
          element.getAttribute("aria-label"),
          element.getAttribute("title"),
          element.value
        ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
        if (!text) continue;
        if (!hasConsentContext(element) && !/^(no thanks|not now|skip|dismiss|close)$/i.test(text)) continue;
        if (labels.some((pattern) => pattern.test(text))) {
          element.click();
          return text;
        }
      }
      return null;
    }).catch(() => null);
    if (!clicked) break;
    await page.waitForTimeout(500);
  }
  return { clickedByLocator };
}

async function clickConsentControls(page) {
  const prioritySelectors = [
    "#CybotCookiebotDialogBodyButtonDecline",
    "#CookiebotWidget-btn-withdraw",
    "#onetrust-reject-all-handler",
    "#CybotCookiebotDialogBodyButtonAccept",
    "#onetrust-accept-btn-handler",
    "button.cb-btn-decline",
    "button.cb-btn-accept",
    "button[class*='reject' i][class*='cookie' i]",
    "button[class*='accept' i][class*='cookie' i]",
    "[role='button'][class*='reject' i][class*='cookie' i]",
    "[role='button'][class*='accept' i][class*='cookie' i]"
  ];
  let clicked = 0;
  for (const frame of [page.mainFrame()]) {
    for (const selector of prioritySelectors) {
      const locator = frame.locator(selector);
      const count = await locator.count().catch(() => 0);
      for (let index = 0; index < Math.min(count, 2); index += 1) {
        const target = locator.nth(index);
        const visible = await target.isVisible({ timeout: 300 }).catch(() => false);
        if (!visible) continue;
        await target.click({ timeout: 1500, force: true }).catch(() => {});
        clicked += 1;
        await page.waitForTimeout(600);
      }
    }
    const domClicked = await frame.evaluate((selectors) => {
      const isUsable = (element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 8 && rect.height > 8;
      };
      for (const selector of selectors) {
        const element = document.querySelector(selector);
        if (!element || !isUsable(element)) continue;
        element.click();
        return selector;
      }
      return null;
    }, prioritySelectors).catch(() => null);
    if (domClicked) {
      clicked += 1;
      await page.waitForTimeout(600);
    }
    const textClicked = await frame.evaluate(() => {
      const consentContextSelector = "dialog, [role='dialog'], [aria-modal='true'], [class*='modal' i], [id*='modal' i], [class*='cookie' i], [id*='cookie' i], [class*='consent' i], [id*='consent' i], [class*='privacy' i], [id*='privacy' i], [class*='newsletter' i], [id*='newsletter' i]";
      const hasConsentContext = (element) => {
        if (element.closest(consentContextSelector)) return true;
        const raw = [
          element.id,
          element.className,
          element.getAttribute("href"),
          element.parentElement?.id,
          element.parentElement?.className,
          element.parentElement?.innerText
        ].filter(Boolean).join(" ");
        return /(cookie|consent|privacy|gdpr|onetrust|cookiebot|newsletter|join the list|email updates|signing up for email)/i.test(raw);
      };
      const preferredLabels = [
        "reject all",
        "only necessary",
        "necessary only",
        "disable cookies",
        "save preferences",
        "decline",
        "reject",
        "accept all cookies",
        "allow all",
        "accept all",
        "i agree",
        "agree",
        "got it",
        "ok",
        "close"
      ];
      const candidates = [...document.querySelectorAll("button, [role='button'], a, input[type='button'], input[type='submit']")].slice(0, 200);
      const isVisible = (element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 8 && rect.height > 8;
      };
      const textOf = (element) => [
        element.innerText,
        element.textContent,
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.value
      ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
      for (const label of preferredLabels) {
        for (const element of candidates) {
          if (!isVisible(element)) continue;
          const text = textOf(element);
          if (!hasConsentContext(element) && !/^(no thanks|not now|skip|dismiss|close)$/i.test(text)) continue;
          if (!text || !text.toLowerCase().includes(label)) continue;
          element.click();
          return text.slice(0, 80);
        }
      }
      return null;
    }).catch(() => null);
    if (textClicked) {
      clicked += 1;
      await page.waitForTimeout(500);
    }
  }
  return clicked;
}

async function sanitizePage(page) {
  return page.evaluate(() => {
    const style = document.createElement("style");
    style.setAttribute("data-design-exemplar-cleanup", "true");
    style.textContent = `
      iframe[src*="doubleclick"], iframe[src*="googlesyndication"],
      [id*="google_ads" i], [class*="google_ads" i],
      [id^="ad-" i], [class^="ad-" i], [class*=" ad-" i],
      #CookiebotWidget, [id*="cookiebot" i], [class*="cookiebot" i],
      [id*="newsletter" i][role="dialog"], [class*="newsletter" i][role="dialog"] {
        display: none !important;
        visibility: hidden !important;
      }
    `;
    document.documentElement.appendChild(style);
    for (const element of document.querySelectorAll("button, [role='button'], a")) {
      const text = String(element.innerText || element.textContent || element.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
      if (!/^(cookie settings|privacy settings|privacy preferences|manage consent)$/i.test(text)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width * rect.height > window.innerWidth * window.innerHeight * 0.06) continue;
      element.style.setProperty("display", "none", "important");
      element.style.setProperty("visibility", "hidden", "important");
    }
    return { injectedStyle: true };
  }).catch(() => ({ injectedStyle: false }));
}

async function applySiteSpecificPreCaptureInteraction(page, exemplar) {
  const actions = [];
  if (exemplar.id !== "portfolio-personal/bruno-simon") {
    return { actions, allowLittleVisibleText: false };
  }

  await page.waitForTimeout(10000);
  for (const [x, y] of [[720, 500], [720, 850], [100, 900], [1320, 900], [720, 500]]) {
    await page.mouse.click(x, y, { delay: 100 }).catch(() => {});
    await page.waitForTimeout(800);
    actions.push(`canvas-click:${x},${y}`);
  }
  await page.keyboard.press("Enter").catch(() => {});
  await page.waitForTimeout(1000);
  await page.keyboard.press("Space").catch(() => {});
  await page.waitForTimeout(1000);
  actions.push("keyboard:start");
  for (let index = 0; index < 80; index += 1) {
    await page.keyboard.down("w").catch(() => {});
    await page.keyboard.down("ArrowUp").catch(() => {});
    if (index % 20 === 0) {
      await page.mouse.move(700 + index, 500, { steps: 3 }).catch(() => {});
    }
    await page.waitForTimeout(50);
  }
  await page.keyboard.up("w").catch(() => {});
  await page.keyboard.up("ArrowUp").catch(() => {});
  await page.waitForTimeout(4000);
  actions.push("keyboard:move-forward");
  return { actions, allowLittleVisibleText: true };
}

async function inspectPage(page) {
  return page.evaluate(() => {
    const viewportArea = window.innerWidth * window.innerHeight;
    const textOf = (element) => String(element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
    const isVisible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== "none"
        && style.visibility !== "hidden"
        && Number(style.opacity || 1) > 0.01
        && rect.width > 10
        && rect.height > 10
        && rect.bottom > 0
        && rect.right > 0
        && rect.top < window.innerHeight
        && rect.left < window.innerWidth;
    };
    const obstructionCandidates = [...document.querySelectorAll("dialog, [role='dialog'], [aria-modal='true'], [class*='modal' i], [id*='modal' i], [class*='cookie' i], [id*='cookie' i], [class*='consent' i], [id*='consent' i], [class*='newsletter' i], [id*='newsletter' i]")];
    const obstructions = [];
    for (const element of obstructionCandidates) {
      if (!isVisible(element)) continue;
      const rect = element.getBoundingClientRect();
      const style = window.getComputedStyle(element);
      const areaRatio = (rect.width * rect.height) / viewportArea;
      const text = textOf(element).slice(0, 160);
      const dialogLike = element.matches("dialog, [role='dialog'], [aria-modal='true']");
      const fixedLike = ["fixed", "sticky"].includes(style.position) || dialogLike;
      const obstructionText = /(cookie|consent|subscribe|newsletter|sign up|advertisement|ad choices|privacy preferences)/i.test(text);
      if (fixedLike && (areaRatio > 0.08 || ((dialogLike || obstructionText) && areaRatio > 0.01))) {
        obstructions.push({
          kind: obstructionText ? "popup-or-banner" : "large-overlay",
          areaRatio: Number(areaRatio.toFixed(3)),
          text
        });
      }
    }
    return {
      title: document.title || "",
      visibleText: textOf(document.body).slice(0, 6000),
      obstructions: obstructions.slice(0, 5),
      fullViewportCanvas: [...document.querySelectorAll("canvas")].some((canvas) => {
        if (!isVisible(canvas)) return false;
        const rect = canvas.getBoundingClientRect();
        const areaRatio = (rect.width * rect.height) / viewportArea;
        return areaRatio > 0.5;
      })
    };
  }).catch(() => ({ title: "", visibleText: "", obstructions: [{ kind: "inspection-failed" }] }));
}

function attachScreenshotEvidence(exemplar, result) {
  const resultScreenshots = Array.isArray(result.screenshots) && result.screenshots.length
    ? result.screenshots
    : [{ section: "top", path: result.screenshot, bytes: result.bytes }];
  const resultPaths = new Set(resultScreenshots.map((item) => item.path));
  const existingScreenshots = Array.isArray(exemplar.screenshots)
    ? exemplar.screenshots.filter((item) => !resultPaths.has(item.path))
    : [];
  addDesignExemplar({
    ...exemplar,
    screenshots: [
      ...existingScreenshots,
      ...resultScreenshots.map((screenshot) => ({
        path: screenshot.path,
        section: screenshot.section,
        coverageMode: screenshot.coverageMode,
        segmentIndex: screenshot.segmentIndex,
        segmentCount: screenshot.segmentCount,
        scrollY: screenshot.scrollY,
        scrollHeight: screenshot.scrollHeight,
        viewportHeight: screenshot.viewportHeight,
        viewport: "desktop",
        width: viewport.width,
        height: viewport.height,
        capturedAt: nowIso(),
        capturedUrl: result.capturedUrl,
        tool: "chrome-headless-playwright",
        verified: true,
        clean: true,
        bytes: screenshot.bytes,
        manifest: toPosix(path.relative(root, manifestPath))
      }))
    ],
    status: "approved",
    approvedBy: exemplar.approvedBy || "operator"
  });
}

function candidateUrls(exemplar) {
  return [...new Set([exemplar.url, exemplar.source].filter((value) => /^https?:\/\//i.test(String(value || ""))))];
}

function screenshotFile(exemplar, section = "top") {
  const base = slug(exemplar.id.replace("/", "-"));
  const sectionName = typeof section === "string" ? section : section.section;
  const suffix = sectionName === "top" ? "" : `-${slug(sectionName)}`;
  return path.join(outputDir, exemplar.category, `${base}${suffix}.png`);
}

function resultHasRequiredScreenshots(result) {
  const screenshots = Array.isArray(result.screenshots) && result.screenshots.length
    ? result.screenshots
    : (result.screenshot ? [{ section: "top", path: result.screenshot }] : []);
  return hasRequiredSections(screenshots);
}

function hasRequiredScreenshotSections(exemplar) {
  return hasRequiredSections(Array.isArray(exemplar.screenshots) ? exemplar.screenshots : []);
}

function hasRequiredSections(screenshots) {
  if (screenshotSections.includes("full")) {
    const fullScrollScreenshots = screenshots.filter((screenshot) => {
      return screenshot.coverageMode === "full-scroll"
        && Number.isInteger(Number(screenshot.segmentIndex))
        && Number.isInteger(Number(screenshot.segmentCount))
        && screenshot.path
        && fs.existsSync(path.resolve(root, screenshot.path));
    });
    if (!fullScrollScreenshots.length) return false;
    const segmentCount = Math.max(...fullScrollScreenshots.map((screenshot) => Number(screenshot.segmentCount || 0)));
    if (!segmentCount) return false;
    const covered = new Set(
      fullScrollScreenshots
        .filter((screenshot) => Number(screenshot.segmentCount) === segmentCount)
        .map((screenshot) => Number(screenshot.segmentIndex))
    );
    for (let index = 1; index <= segmentCount; index += 1) {
      if (!covered.has(index)) return false;
    }
    return true;
  }
  const sections = new Set();
  for (const screenshot of screenshots) {
    const section = screenshot.section || inferSectionFromPath(screenshot.path);
    if (section && screenshot.path && fs.existsSync(path.resolve(root, screenshot.path))) {
      sections.add(section);
    }
  }
  return screenshotSections.every((section) => sections.has(section));
}

function inferSectionFromPath(screenshotPath) {
  if (!screenshotPath) return null;
  for (const section of screenshotSections) {
    if (section !== "top" && new RegExp(`-${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.png$`, "i").test(screenshotPath)) {
      return section;
    }
  }
  return "top";
}

async function launchBrowser() {
  const launchTimeout = Number(args.launchTimeout || 15000);
  const headless = !args.headful;
  const attempts = [
    () => chromium.launch({ headless, executablePath: args.headful ? "C:/Program Files/Google/Chrome/Application/chrome.exe" : chromium.executablePath(), timeout: launchTimeout }),
    () => chromium.launch({ headless, timeout: launchTimeout }),
    () => chromium.launch({ headless, channel: "chrome", timeout: launchTimeout }),
    () => chromium.launch({ headless, executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", timeout: launchTimeout })
  ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("Unable to launch Chrome/Chromium for exemplar screenshot capture.");
}

function readManifest() {
  if (!fs.existsSync(manifestPath)) {
    return { resultsById: new Map() };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return { resultsById: new Map((parsed.results || []).map((item) => [item.id, item])) };
  } catch {
    return { resultsById: new Map() };
  }
}

function parseArgs(rawArgs) {
  const parsed = {
    all: false,
    attach: false,
    force: false,
    ids: []
  };
  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === "--all") parsed.all = true;
    else if (arg === "--attach") parsed.attach = true;
    else if (arg === "--force") parsed.force = true;
    else if (arg === "--headful") parsed.headful = true;
    else if (arg === "--no-overlay-dismiss") parsed.noOverlayDismiss = true;
    else if (arg.startsWith("--category=")) parsed.category = arg.slice("--category=".length);
    else if (arg === "--category") parsed.category = rawArgs[++index];
    else if (arg.startsWith("--limit=")) parsed.limit = Number(arg.slice("--limit=".length));
    else if (arg === "--limit") parsed.limit = Number(rawArgs[++index]);
    else if (arg.startsWith("--id=")) parsed.ids.push(arg.slice("--id=".length));
    else if (arg === "--id") parsed.ids.push(rawArgs[++index]);
    else if (arg.startsWith("--ids=")) parsed.ids.push(...arg.slice("--ids=".length).split(",").map((item) => item.trim()).filter(Boolean));
    else if (arg === "--ids") parsed.ids.push(...String(rawArgs[++index] || "").split(",").map((item) => item.trim()).filter(Boolean));
    else if (arg.startsWith("--output=")) parsed.output = arg.slice("--output=".length);
    else if (arg === "--output") parsed.output = rawArgs[++index];
    else if (arg.startsWith("--manifest=")) parsed.manifest = arg.slice("--manifest=".length);
    else if (arg === "--manifest") parsed.manifest = rawArgs[++index];
    else if (arg.startsWith("--width=")) parsed.width = Number(arg.slice("--width=".length));
    else if (arg === "--width") parsed.width = Number(rawArgs[++index]);
    else if (arg.startsWith("--height=")) parsed.height = Number(arg.slice("--height=".length));
    else if (arg === "--height") parsed.height = Number(rawArgs[++index]);
    else if (arg.startsWith("--timeout=")) parsed.timeout = Number(arg.slice("--timeout=".length));
    else if (arg === "--timeout") parsed.timeout = Number(rawArgs[++index]);
    else if (arg.startsWith("--settle=")) parsed.settle = Number(arg.slice("--settle=".length));
    else if (arg === "--settle") parsed.settle = Number(rawArgs[++index]);
    else if (arg.startsWith("--min-bytes=")) parsed.minBytes = Number(arg.slice("--min-bytes=".length));
    else if (arg === "--min-bytes") parsed.minBytes = Number(rawArgs[++index]);
    else if (arg.startsWith("--screenshot-timeout=")) parsed.screenshotTimeout = Number(arg.slice("--screenshot-timeout=".length));
    else if (arg === "--screenshot-timeout") parsed.screenshotTimeout = Number(rawArgs[++index]);
    else if (arg.startsWith("--sections=")) parsed.sections = arg.slice("--sections=".length);
    else if (arg === "--sections") parsed.sections = rawArgs[++index];
    else if (arg.startsWith("--launch-timeout=")) parsed.launchTimeout = Number(arg.slice("--launch-timeout=".length));
    else if (arg === "--launch-timeout") parsed.launchTimeout = Number(rawArgs[++index]);
  }
  return parsed;
}

function parseSections(value) {
  const valid = new Set(["top", "middle", "bottom", "full"]);
  const sections = String(value || "")
    .split(",")
    .map((item) => slug(item.trim()))
    .filter((item) => valid.has(item));
  const uniqueSections = sections.length ? [...new Set(sections)] : ["full"];
  return uniqueSections.includes("full") ? ["full"] : uniqueSections;
}
