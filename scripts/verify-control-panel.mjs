import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const root = path.resolve(import.meta.dirname, "..");
const port = Number(process.env.SHARED_BRAIN_PANEL_PORT || process.argv[2] || 8780);
const url = `http://127.0.0.1:${port}/`;
const screenshotPath = path.join(root, "tmp", "control-panel-command-deck.png");
const stopSpawned = process.env.SHARED_BRAIN_VERIFY_STOP_SERVER === "1";

let spawned = null;
let browser = null;

try {
  const alreadyRunning = await responds(url);
  if (!alreadyRunning) {
    spawned = spawn(process.execPath, ["scripts/control-panel.mjs", String(port)], {
      cwd: root,
      stdio: "ignore",
      windowsHide: true
    });
    await waitFor(url);
  }

  browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  await page.addInitScript(() => {
    window.__deckIntervals = [];
    const nativeSetInterval = window.setInterval.bind(window);
    const nativeClearInterval = window.clearInterval.bind(window);
    window.setInterval = (fn, delay, ...args) => {
      const id = nativeSetInterval(fn, delay, ...args);
      window.__deckIntervals.push({ id: Number(id), delay });
      return id;
    };
    window.clearInterval = (id) => {
      window.__deckIntervals.push({ id: Number(id), cleared: true });
      return nativeClearInterval(id);
    };
  });
  await page.goto(url, { waitUntil: "networkidle" });
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: "networkidle" });

  await expectText(page, "Command Deck");
  await expectBrandAvatar(page);
  await expectText(page, "System Readiness");
  await expectReadinessIndex(page);
  await expectOptimizerIndex(page);
  await expectText(page, "Recall Console");
  await expectText(page, "Mission Log");
  await expectDashboardTruthPass(page);
  await expectText(page, "Refresh Gates");
  await expectStickySidebarScroll(page);
  await expectReviewViewportLayout(page);
  await expectFocusViewportLayout(page);
  await expectNoRetiredIdentityPanel(page);
  const menuButton = page.locator("#menu-button");
  await menuButton.click();
  await page.waitForFunction(() => document.body.classList.contains("rail-collapsed"));
  await expectAttribute(menuButton, "aria-expanded", "false");
  await expectNoCollapseMarker(page);
  await menuButton.click();
  await page.waitForFunction(() => !document.body.classList.contains("rail-collapsed"));
  await expectAttribute(menuButton, "aria-expanded", "true");
  await page.getByRole("button", { name: "Settings" }).click();
  await expectText(page, "Deck Settings");
  await expectText(page, "Navigation rail");
  await expectText(page, "Readiness index");
  await expectText(page, "Data Endpoints");
  await expectText(page, "Refresh Deck");
  await expectDisplayToggles(page);
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.getByRole("button", { name: "Dream" }).click();
  await expectText(page, "Dream Maintenance");
  await page.getByRole("button", { name: "Diagnostics", exact: true }).click();
  await expectText(page, "Answer Source Split");
  await expectRetrievalChart(page);
  await page.getByRole("button", { name: "Optimizer", exact: true }).click();
  await expectText(page, "Optimizer Summary");
  await page.getByRole("button", { name: "System" }).click();
  await expectText(page, "Queue Review");
  await expectCompactAdaptation(page);

  fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
  await page.screenshot({ path: screenshotPath, fullPage: true });
  await browser.close();
  browser = null;

  console.log(JSON.stringify({
    ok: true,
    url,
    screenshot: screenshotPath.replace(/\\/g, "/")
  }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  if (spawned) {
    if (stopSpawned) {
      spawned.kill();
    } else {
      spawned.unref();
    }
  }
}

async function launchBrowser() {
  try {
    return await chromium.launch({ headless: true });
  } catch (error) {
    if (process.platform !== "win32") throw error;
    return chromium.launch({ headless: true, channel: "chrome" });
  }
}

async function responds(target) {
  try {
    const response = await fetch(target);
    return response.ok;
  } catch {
    return false;
  }
}

async function waitFor(target) {
  const started = Date.now();
  while (Date.now() - started < 15000) {
    if (await responds(target)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Control panel did not respond: ${target}`);
}

async function expectText(page, text) {
  const locator = page.getByText(text, { exact: false }).first();
  await locator.waitFor({ state: "visible", timeout: 8000 });
}

async function expectAttribute(locator, name, value) {
  await locator.waitFor({ state: "visible", timeout: 8000 });
  const actual = await locator.getAttribute(name);
  if (actual !== value) {
    throw new Error(`Expected ${name}=${value}, got ${actual}`);
  }
}

async function expectNoCollapseMarker(page) {
  const count = await page.locator(".collapse-mark").count();
  if (count !== 0) {
    throw new Error(`Expected sidebar collapse marker to be removed, found ${count}`);
  }
}

async function expectNoRetiredIdentityPanel(page) {
  const result = await page.evaluate(() => {
    const railStatus = document.querySelector(".rail-status");
    return {
      retiredIdentityCount: document.querySelectorAll(".retired-identity").length,
      retiredVersionCount: document.querySelectorAll("#retired-identity-version").length,
      railStatusText: railStatus?.innerText || "",
    };
  });
  if (result.retiredIdentityCount !== 0 || result.retiredVersionCount !== 0) {
    throw new Error(`Expected legacy status block to be removed, found ${JSON.stringify(result)}`);
  }
  if (/Active Identity|v2\.5\.0/.test(result.railStatusText)) {
    throw new Error(`Expected rail status copy to omit legacy status text, got ${result.railStatusText}`);
  }
}

async function expectBrandAvatar(page) {
  const result = await page.evaluate(() => {
    const avatar = document.querySelector(".brand-avatar");
    const title = document.querySelector(".title-block h1");
    const avatarRect = avatar.getBoundingClientRect();
    const leftEye = avatar.querySelector(".eye.eye-left");
    const rightEye = avatar.querySelector(".eye.eye-right");
    const faceplate = avatar.querySelector(".faceplate");
    const leftFace = avatar.querySelector(".face-side.face-left");
    const rightFace = avatar.querySelector(".face-side.face-right");
    const leftChest = avatar.querySelector(".chest-red.chest-left");
    const rightChest = avatar.querySelector(".chest-red.chest-right");
    const chestMetal = avatar.querySelector(".chest-metal");
    const mouthLine = avatar.querySelector(".mouth-line");
    const viewBox = avatar.viewBox.baseVal;
    const viewBoxCenter = viewBox.x + viewBox.width / 2;
    const leftBox = leftEye.getBBox();
    const rightBox = rightEye.getBBox();
    const faceplateBox = faceplate.getBBox();
    const leftFaceBox = leftFace.getBBox();
    const rightFaceBox = rightFace.getBBox();
    const leftChestBox = leftChest.getBBox();
    const rightChestBox = rightChest.getBBox();
    const chestMetalBox = chestMetal.getBBox();
    const mouthBox = mouthLine.getBBox();
    const eyeFill = getComputedStyle(leftEye).fill;
    const fillMatch = eyeFill.match(/\d+(\.\d+)?/g)?.map(Number) || [];
    const fillBrightness = fillMatch.length >= 3
      ? (fillMatch[0] * 299 + fillMatch[1] * 587 + fillMatch[2] * 114) / 1000
      : 0;
    return {
      avatarWidth: Math.round(avatarRect.width),
      avatarHeight: Math.round(avatarRect.height),
      titleScrollWidth: title.scrollWidth,
      titleClientWidth: title.clientWidth,
      avatarLabel: avatar.getAttribute("aria-label"),
      eyeFill,
      fillBrightness: Math.round(fillBrightness),
      leftEye: { x: leftBox.x, y: leftBox.y, width: leftBox.width, height: leftBox.height },
      rightEye: { x: rightBox.x, y: rightBox.y, width: rightBox.width, height: rightBox.height },
      faceplate: { x: faceplateBox.x, y: faceplateBox.y, width: faceplateBox.width, height: faceplateBox.height },
      leftFace: { x: leftFaceBox.x, y: leftFaceBox.y, width: leftFaceBox.width, height: leftFaceBox.height },
      rightFace: { x: rightFaceBox.x, y: rightFaceBox.y, width: rightFaceBox.width, height: rightFaceBox.height },
      leftChest: { x: leftChestBox.x, y: leftChestBox.y, width: leftChestBox.width, height: leftChestBox.height },
      rightChest: { x: rightChestBox.x, y: rightChestBox.y, width: rightChestBox.width, height: rightChestBox.height },
      chestMetal: { x: chestMetalBox.x, y: chestMetalBox.y, width: chestMetalBox.width, height: chestMetalBox.height },
      mouthLine: { x: mouthBox.x, y: mouthBox.y, width: mouthBox.width, height: mouthBox.height },
      eyeCenterAverage: (leftBox.x + leftBox.width / 2 + rightBox.x + rightBox.width / 2) / 2,
      viewBoxCenter,
      viewBoxHeight: viewBox.height
    };
  });
  if (result.avatarWidth < 36 || result.avatarHeight < 40) {
    throw new Error(`Expected commander avatar to be visually present, got ${JSON.stringify(result)}`);
  }
  if (result.avatarLabel !== "Shared Brain OS commander avatar") {
    throw new Error(`Expected commander avatar label, got ${JSON.stringify(result)}`);
  }
  if (result.titleScrollWidth > result.titleClientWidth + 1) {
    throw new Error(`Expected title to fit beside avatar, got ${JSON.stringify(result)}`);
  }
  if (result.fillBrightness < 160) {
    throw new Error(`Expected avatar eyes to be bright, got ${JSON.stringify(result)}`);
  }
  if (Math.abs(result.leftEye.y - result.rightEye.y) > 0.5 || Math.abs(result.leftEye.height - result.rightEye.height) > 0.5 || Math.abs(result.leftEye.width - result.rightEye.width) > 0.5) {
    throw new Error(`Expected avatar eyes to be uniformly sized and aligned, got ${JSON.stringify(result)}`);
  }
  if (Math.abs(result.eyeCenterAverage - result.viewBoxCenter) > 0.5) {
    throw new Error(`Expected avatar eyes to mirror around center line, got ${JSON.stringify(result)}`);
  }
  if (result.faceplate.width > 22 || result.faceplate.height > 28) {
    throw new Error(`Expected avatar mouth/chin faceplate to stay compact, got ${JSON.stringify(result)}`);
  }
  if (result.mouthLine.y < 55 || result.mouthLine.width < 14 || result.mouthLine.height < 14) {
    throw new Error(`Expected avatar mouth lines to form visible angular lower-mask geometry, got ${JSON.stringify(result)}`);
  }
  if (Math.abs(result.mouthLine.x + result.mouthLine.width / 2 - result.viewBoxCenter) > 0.5) {
    throw new Error(`Expected avatar mouth lines to center on face, got ${JSON.stringify(result)}`);
  }
  if (Math.abs(result.leftFace.y - result.rightFace.y) > 0.5 || Math.abs(result.leftFace.height - result.rightFace.height) > 0.5 || Math.abs(result.leftFace.width - result.rightFace.width) > 0.5) {
    throw new Error(`Expected avatar cheek lighting panels to be balanced, got ${JSON.stringify(result)}`);
  }
  if (Math.abs((result.leftFace.x + result.leftFace.width / 2 + result.rightFace.x + result.rightFace.width / 2) / 2 - result.viewBoxCenter) > 0.5) {
    throw new Error(`Expected avatar cheek panels to mirror around center line, got ${JSON.stringify(result)}`);
  }
  if (result.avatarHeight < 64 || result.viewBoxHeight < 96) {
    throw new Error(`Expected avatar to include lower chest armor area, got ${JSON.stringify(result)}`);
  }
  if (Math.abs(result.leftChest.y - result.rightChest.y) > 0.5 || Math.abs(result.leftChest.height - result.rightChest.height) > 0.5 || Math.abs(result.leftChest.width - result.rightChest.width) > 0.5) {
    throw new Error(`Expected avatar chest armor panels to be balanced, got ${JSON.stringify(result)}`);
  }
  if (Math.abs((result.leftChest.x + result.leftChest.width / 2 + result.rightChest.x + result.rightChest.width / 2) / 2 - result.viewBoxCenter) > 0.5) {
    throw new Error(`Expected avatar chest armor to mirror around center line, got ${JSON.stringify(result)}`);
  }
  if (result.leftChest.x > 2 || result.rightChest.x + result.rightChest.width < 78 || result.leftChest.width < 36) {
    throw new Error(`Expected avatar red shoulder armor to read wide in the header, got ${JSON.stringify(result)}`);
  }
  if (result.chestMetal.y < 80 || result.chestMetal.width < 12) {
    throw new Error(`Expected visible lower chest metal plate, got ${JSON.stringify(result)}`);
  }
}

async function expectReadinessIndex(page) {
  await expectText(page, "Readiness index");
  await expectText(page, "Weighted live gates, not uptime");
  const model = await page.evaluate(() => window.readinessModel());
  const gaugeText = await page.locator(".gauge-value").first().innerText();
  const renderedScore = Number(gaugeText.replace(/[^0-9]/g, ""));
  if (renderedScore !== model.score) {
    throw new Error(`Expected readiness gauge ${model.score}, got ${renderedScore}`);
  }
  if (!Array.isArray(model.components) || model.components.length < 5) {
    throw new Error(`Expected readiness model components, got ${JSON.stringify(model)}`);
  }
}

async function expectOptimizerIndex(page) {
  await expectText(page, "Optimizer index");
  await expectText(page, "Weighted eval signals, capped by posture");
  const model = await page.evaluate(() => window.optimizerModel());
  const optimizerPanel = page.locator("section.panel").filter({ has: page.getByRole("heading", { name: "Optimizer" }) }).first();
  const gaugeText = await optimizerPanel.locator(".gauge-value").first().innerText();
  const renderedScore = Number(gaugeText.replace(/[^0-9]/g, ""));
  if (renderedScore !== model.score) {
    throw new Error(`Expected optimizer gauge ${model.score}, got ${renderedScore}`);
  }
  if (!Array.isArray(model.components) || model.components.length < 5) {
    throw new Error(`Expected optimizer model components, got ${JSON.stringify(model)}`);
  }
  const text = await optimizerPanel.innerText();
  if (text.includes("+18.7%")) {
    throw new Error("Expected optimizer recommendations to avoid decorative uplift percentages");
  }
}

async function expectDashboardTruthPass(page) {
  await expectText(page, "Session Uptime");
  await expectText(page, "Posture Load");
  await expectText(page, "Live API");
  await expectText(page, "Derived");
  await expectText(page, "Session");
  await expectText(page, "Decorative");

  const audit = await page.evaluate(() => {
    const allowedProvenance = new Set(["Live API", "Derived", "Session", "Decorative"]);
    const normalizedAllowedProvenance = new Set([...allowedProvenance].map((item) => item.toLowerCase()));
    const bodyText = document.body.innerText;
    const statusLabels = [...document.querySelectorAll(".top-command .status-block > span")]
      .map((node) => node.innerText.trim());
    const majorValues = [...document.querySelectorAll("[data-major-value]")]
      .map((node) => ({
        text: node.innerText.trim(),
        provenance: node.getAttribute("data-provenance") || "",
        tagText: [...node.querySelectorAll(".source-tag")].map((tag) => tag.innerText.trim().toLowerCase()),
      }));
    const missionItems = [...document.querySelectorAll(".mission-log .log-item")]
      .map((node) => ({
        text: node.innerText.trim(),
        timestamp: node.getAttribute("data-timestamp") || "",
        provenance: node.getAttribute("data-provenance") || "",
        source: node.getAttribute("data-source") || ""
      }));
    return {
      bannedText: [
        bodyText.includes("Next Cycle") ? "Next Cycle" : "",
        bodyText.includes("00:11:42") ? "00:11:42" : "",
        bodyText.includes("Recall console online") ? "Recall console online" : "",
        bodyText.includes("Queue processor inspected") ? "Queue processor inspected" : "",
        bodyText.includes("Run Gate status") ? "Run Gate status" : ""
      ].filter(Boolean),
      statusLabels,
      staleOperationalLabels: statusLabels.filter((label) => ["load", "uptime"].includes(label.toLowerCase())),
      missingMajorProvenance: majorValues.filter((item) => !allowedProvenance.has(item.provenance)),
      missingVisibleTags: majorValues.filter((item) => !item.tagText.includes(item.provenance.toLowerCase())),
      badDecorativeValues: majorValues.filter((item) => /SB-01/.test(item.text) && item.provenance !== "Decorative"),
      missionCount: missionItems.length,
      badMissionTimestamps: missionItems.filter((item) => Number.isNaN(Date.parse(item.timestamp))),
      badMissionProvenance: missionItems.filter((item) => !normalizedAllowedProvenance.has(item.provenance.toLowerCase())),
      syntheticMissionItems: missionItems.filter((item) => /now minus|synthetic|Recall console online|Queue processor inspected|Run Gate status/i.test(item.text)),
      majorCount: majorValues.length
    };
  });

  if (audit.bannedText.length) {
    throw new Error(`Expected hardcoded operational-looking values to be absent, found ${audit.bannedText.join(", ")}`);
  }
  if (audit.staleOperationalLabels.length) {
    throw new Error(`Expected relabeled top metrics, found stale labels ${JSON.stringify(audit.staleOperationalLabels)}`);
  }
  if (audit.missingMajorProvenance.length || audit.missingVisibleTags.length || audit.badDecorativeValues.length) {
    throw new Error(`Expected all major values to carry visible allowed provenance, got ${JSON.stringify(audit)}`);
  }
  if (audit.missionCount < 3) {
    throw new Error(`Expected Mission Log to render event-backed entries, got ${JSON.stringify(audit)}`);
  }
  if (audit.badMissionTimestamps.length || audit.badMissionProvenance.length || audit.syntheticMissionItems.length) {
    throw new Error(`Expected Mission Log entries to be timestamped event history, got ${JSON.stringify(audit)}`);
  }
}

async function expectRetrievalChart(page) {
  await expectText(page, "Retrieval Evidence Trend");
  await expectText(page, "select a node to inspect");
  await expectText(page, "contract floor 90%");
  const chart = page.locator(".trend-svg").first();
  await expectAttribute(chart, "role", "img");
  const nodes = page.locator("[data-chart-run]");
  const count = await nodes.count();
  if (count < 1) {
    throw new Error("Expected at least one selectable retrieval chart run");
  }
  const firstRunId = await nodes.first().getAttribute("data-chart-run");
  const firstRunLabel = compactRunLabel(firstRunId);
  await nodes.first().click();
  await page.waitForFunction((label) => {
    return document.querySelector("#retrieval-chart-readout")?.innerText.includes(label);
  }, firstRunLabel);
}

function compactRunLabel(runId) {
  const raw = String(runId || "");
  const match = raw.match(/^(golden-retrieval:)?(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (match) return `${match[3]}-${match[4]} ${match[5]}:${match[6]}`;
  return raw.replace(/^golden-retrieval:/, "golden ").replace("T", " ").slice(0, 22);
}

async function expectStickySidebarScroll(page) {
  const result = await page.evaluate(() => {
    const header = document.querySelector(".top-command");
    const rail = document.querySelector("#left-rail");
    const stage = document.querySelector("#main-stage");
    const rightRail = document.querySelector(".right-rail");
    const missionLog = document.querySelector(".mission-log");
    const maxScroll = document.scrollingElement.scrollHeight - window.innerHeight;
    const before = {
      windowY: window.scrollY,
      bodyOverflowY: getComputedStyle(document.body).overflowY,
      stageOverflowY: getComputedStyle(stage).overflowY,
      missionOverflowY: getComputedStyle(missionLog).overflowY,
      headerTop: Math.round(header.getBoundingClientRect().top),
      railTop: Math.round(rail.getBoundingClientRect().top),
      rightRailTop: Math.round(rightRail.getBoundingClientRect().top),
      documentCanScroll: maxScroll > 0
    };
    window.scrollTo(0, Math.min(360, maxScroll));
    const after = {
      windowY: window.scrollY,
      headerTop: Math.round(header.getBoundingClientRect().top),
      railTop: Math.round(rail.getBoundingClientRect().top),
      rightRailTop: Math.round(rightRail.getBoundingClientRect().top),
      stageScrollTop: Math.round(stage.scrollTop)
    };
    return { before, after };
  });
  if (result.before.bodyOverflowY !== "auto") {
    throw new Error(`Expected document scrolling on body, got overflow-y=${result.before.bodyOverflowY}`);
  }
  if (result.before.stageOverflowY !== "visible" || result.before.missionOverflowY !== "visible") {
    throw new Error(`Expected main content and mission log to avoid internal scrolling, got ${JSON.stringify(result.before)}`);
  }
  if (!result.before.documentCanScroll || result.after.windowY < 1) {
    throw new Error(`Expected the document itself to scroll, got ${JSON.stringify(result)}`);
  }
  if (result.after.stageScrollTop !== 0) {
    throw new Error(`Expected main stage not to own scroll position, got ${JSON.stringify(result)}`);
  }
  if (result.after.railTop > 12 || result.after.railTop < 0) {
    throw new Error(`Expected left navigation rail to stick near viewport top, got ${JSON.stringify(result)}`);
  }
  if (result.after.headerTop >= result.before.headerTop || result.after.rightRailTop >= result.before.rightRailTop) {
    throw new Error(`Expected header and right rail to move with page scroll, got ${JSON.stringify(result)}`);
  }
}

async function expectReviewViewportLayout(page) {
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 1186, height: 691 });
  await page.evaluate(() => window.scrollTo(0, 0));
  const result = await page.evaluate(() => {
    const body = document.querySelector(".command-body");
    const main = document.querySelector("#main-stage");
    const rightRail = document.querySelector(".right-rail");
    const leftRail = document.querySelector("#left-rail");
    const railStatus = document.querySelector(".rail-status");
    const readiness = document.querySelector(".readiness-grid");
    const readinessRect = readiness.getBoundingClientRect();
    const railRect = leftRail.getBoundingClientRect();
    const railStatusRect = railStatus.getBoundingClientRect();
    const statusLabels = [...readiness.querySelectorAll(".subsystem-row strong")];
    const minStatusRightInset = Math.min(...statusLabels.map((node) => {
      return readinessRect.right - node.getBoundingClientRect().right;
    }));
    const gridColumns = getComputedStyle(body).gridTemplateColumns.split(" ").filter(Boolean).length;
    const bodyRect = body.getBoundingClientRect();
    const mainRect = main.getBoundingClientRect();
    const rightRect = rightRail.getBoundingClientRect();
    const overflowText = [...document.querySelectorAll(".chart-chip strong")]
      .filter((node) => node.scrollWidth > node.clientWidth + 1)
      .map((node) => node.innerText || node.textContent);
    return {
      gridColumns,
      bodyTop: Math.round(bodyRect.top),
      mainTop: Math.round(mainRect.top),
      rightTop: Math.round(rightRect.top),
      rightLeft: Math.round(rightRect.left),
      mainRight: Math.round(mainRect.right),
      minStatusRightInset: Math.round(minStatusRightInset),
      railOverflowY: getComputedStyle(leftRail).overflowY,
      railBottom: Math.round(railRect.bottom),
      railStatusBottom: Math.round(railStatusRect.bottom),
      viewportHeight: window.innerHeight,
      overflowText
    };
  });
  if (result.gridColumns !== 3) {
    throw new Error(`Expected review viewport to keep three command columns, got ${JSON.stringify(result)}`);
  }
  if (Math.abs(result.rightTop - result.mainTop) > 2) {
    throw new Error(`Expected right rail beside main content at review viewport, got ${JSON.stringify(result)}`);
  }
  if (result.rightLeft <= result.mainRight) {
    throw new Error(`Expected right rail to sit to the right of the main stage, got ${JSON.stringify(result)}`);
  }
  if (result.overflowText.length) {
    throw new Error(`Expected chart chip labels to fit at review viewport, got ${JSON.stringify(result.overflowText)}`);
  }
  if (result.minStatusRightInset < 12) {
    throw new Error(`Expected readiness status labels to have right padding, got ${JSON.stringify(result)}`);
  }
  if (result.railOverflowY !== "hidden" || result.railStatusBottom > result.viewportHeight - 6) {
    throw new Error(`Expected fixed sidebar status to fit without internal scrolling, got ${JSON.stringify(result)}`);
  }
  if (originalViewport) {
    await page.setViewportSize(originalViewport);
  }
}

async function expectFocusViewportLayout(page) {
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 1186, height: 691 });
  await page.evaluate(() => window.scrollTo(0, 0));

  await page.getByRole("button", { name: "Diagnostics", exact: true }).click();
  await expectText(page, "Answer Source Split");
  const diagnostics = await page.evaluate(() => {
    const layout = document.querySelector(".focus-layout");
    const main = document.querySelector("#main-stage");
    const diagnosticsGrid = document.querySelector(".diagnostics-grid");
    const chart = document.querySelector(".chart-box");
    const panelOverflows = [...document.querySelectorAll("#main-stage .panel")]
      .filter((node) => node.scrollWidth > node.clientWidth + 1)
      .map((node) => node.querySelector("h2")?.innerText || "panel");
    return {
      columns: getComputedStyle(layout).gridTemplateColumns.split(" ").filter(Boolean).length,
      mainWidth: Math.round(main.getBoundingClientRect().width),
      gridWidth: Math.round(diagnosticsGrid.getBoundingClientRect().width),
      chartWidth: Math.round(chart.getBoundingClientRect().width),
      panelOverflows,
    };
  });
  if (diagnostics.columns !== 1 || diagnostics.gridWidth < 520 || diagnostics.chartWidth < 300 || diagnostics.panelOverflows.length) {
    throw new Error(`Expected diagnostics focus view to avoid squeezed columns, got ${JSON.stringify(diagnostics)}`);
  }

  await page.getByRole("button", { name: "Health" }).click();
  await expectText(page, "Health Overview");
  const health = await page.evaluate(() => {
    const layout = document.querySelector(".focus-layout");
    const cards = [...document.querySelectorAll(".mini-card")]
      .map((node) => {
        const rect = node.getBoundingClientRect();
        const label = node.querySelector("span");
        return {
          width: Math.round(rect.width),
          label: label?.innerText || "",
          labelFits: !label || label.scrollWidth <= label.clientWidth + 1 || label.getClientRects().length > 1,
        };
      });
    return {
      columns: getComputedStyle(layout).gridTemplateColumns.split(" ").filter(Boolean).length,
      minCardWidth: Math.min(...cards.map((card) => card.width)),
      badLabels: cards.filter((card) => !card.labelFits),
    };
  });
  if (health.columns !== 1 || health.minCardWidth < 120 || health.badLabels.length) {
    throw new Error(`Expected health focus view cards to avoid squeezed labels, got ${JSON.stringify(health)}`);
  }

  await page.getByRole("button", { name: "System" }).click();
  if (originalViewport) {
    await page.setViewportSize(originalViewport);
  }
}

async function expectCompactAdaptation(page) {
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    localStorage.removeItem("sharedBrainDeckRailCollapsed");
    window.scrollTo(0, 0);
  });
  await page.reload({ waitUntil: "networkidle" });

  const result = await page.evaluate(() => {
    const visible = (node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== "hidden";
    };
    const controls = [...document.querySelectorAll("button, input, select")]
      .filter(visible)
      .map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          text: node.innerText || node.getAttribute("aria-label") || node.getAttribute("placeholder") || node.tagName,
          height: Math.round(rect.height),
          width: Math.round(rect.width)
        };
      });
    const shortControls = controls.filter((item) => item.height < 44 || item.width < 44);
    const chartTargets = [...document.querySelectorAll("[data-chart-run]")]
      .map((node) => {
        const rect = node.getBoundingClientRect();
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
      });
    const shortChartTargets = chartTargets.filter((item) => item.width < 44 || item.height < 44);
    const leftRail = document.querySelector("#left-rail");
    const main = document.querySelector("#main-stage");
    const queueTable = document.querySelector(".queue-table");
    const firstQueueCell = document.querySelector(".queue-table td");
    const queueEmpty = document.querySelector(".queue-panel .empty");
    return {
      bodyCollapsed: document.body.classList.contains("rail-collapsed"),
      railDisplay: getComputedStyle(leftRail).display,
      mainTop: Math.round(main.getBoundingClientRect().top),
      scrollWidth: document.scrollingElement.scrollWidth,
      viewportWidth: window.innerWidth,
      queueHasTable: Boolean(queueTable),
      queueHasEmptyState: Boolean(queueEmpty),
      queueEmptyProvenance: queueEmpty?.getAttribute("data-provenance") || "",
      queueTableDisplay: queueTable ? getComputedStyle(queueTable).display : "",
      queueWidth: queueTable ? Math.round(queueTable.getBoundingClientRect().width) : 0,
      firstQueueLabel: firstQueueCell?.getAttribute("data-label"),
      shortControls,
      shortChartTargets
    };
  });

  if (!result.bodyCollapsed || result.railDisplay !== "none") {
    throw new Error(`Expected compact viewport to start with nav collapsed behind menu, got ${JSON.stringify(result)}`);
  }
  if (result.mainTop > 140) {
    throw new Error(`Expected compact main content to start near the header, got ${JSON.stringify(result)}`);
  }
  if (result.scrollWidth > result.viewportWidth) {
    throw new Error(`Expected compact viewport to avoid page-level horizontal overflow, got ${JSON.stringify(result)}`);
  }
  if (result.queueHasTable) {
    if (result.queueTableDisplay !== "block" || result.queueWidth > result.viewportWidth || result.firstQueueLabel !== "ID") {
      throw new Error(`Expected compact queue records to render as labeled records, got ${JSON.stringify(result)}`);
    }
  } else if (!result.queueHasEmptyState || result.queueEmptyProvenance !== "Live API") {
    throw new Error(`Expected compact queue to render real records or a live-API empty state, got ${JSON.stringify(result)}`);
  }
  if (result.shortControls.length) {
    throw new Error(`Expected compact controls to meet 44px touch target, got ${JSON.stringify(result.shortControls)}`);
  }
  if (result.shortChartTargets.length) {
    throw new Error(`Expected compact chart nodes to meet 44px touch target, got ${JSON.stringify(result.shortChartTargets)}`);
  }

  if (originalViewport) {
    await page.setViewportSize(originalViewport);
  }
  await page.evaluate(() => localStorage.removeItem("sharedBrainDeckRailCollapsed"));
  await page.reload({ waitUntil: "networkidle" });
  await expectText(page, "System Readiness");
}

async function expectDisplayToggles(page) {
  const autoRefresh = page.getByRole("checkbox", { name: "Auto refresh" });
  const compactLog = page.getByRole("checkbox", { name: "Compact mission log" });
  const reducedMotion = page.getByRole("checkbox", { name: "Reduced motion" });

  await expectChecked(autoRefresh, false);
  await expectChecked(compactLog, false);
  await expectChecked(reducedMotion, false);

  const scheduledBefore = await page.evaluate(() => window.__deckIntervals.filter((entry) => entry.delay === 60000).length);
  if (scheduledBefore !== 0) {
    throw new Error(`Expected auto refresh to be idle before toggle, saw ${scheduledBefore} interval(s)`);
  }

  await autoRefresh.check();
  await compactLog.check();
  await reducedMotion.check();

  await expectChecked(autoRefresh, true);
  await expectChecked(compactLog, true);
  await expectChecked(reducedMotion, true);
  await expectBodyClass(page, "compact-log", true);
  await expectBodyClass(page, "reduce-motion", true);

  const scheduledAfter = await page.evaluate(() => window.__deckIntervals.filter((entry) => entry.delay === 60000).length);
  if (scheduledAfter < 1) {
    throw new Error("Expected auto refresh toggle to schedule a 60s interval");
  }

  await autoRefresh.uncheck();
  const clearedAfter = await page.evaluate(() => window.__deckIntervals.filter((entry) => entry.cleared).length);
  if (clearedAfter < 1) {
    throw new Error("Expected disabling auto refresh to clear the active interval");
  }

  await page.reload({ waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Settings" }).click();
  await expectChecked(page.getByRole("checkbox", { name: "Auto refresh" }), false);
  await expectChecked(page.getByRole("checkbox", { name: "Compact mission log" }), true);
  await expectChecked(page.getByRole("checkbox", { name: "Reduced motion" }), true);
  await expectBodyClass(page, "compact-log", true);
  await expectBodyClass(page, "reduce-motion", true);
}

async function expectChecked(locator, expected) {
  await locator.waitFor({ state: "visible", timeout: 8000 });
  const actual = await locator.isChecked();
  if (actual !== expected) {
    throw new Error(`Expected checkbox checked=${expected}, got ${actual}`);
  }
}

async function expectBodyClass(page, className, expected) {
  const actual = await page.evaluate((name) => document.body.classList.contains(name), className);
  if (actual !== expected) {
    throw new Error(`Expected body class ${className}=${expected}, got ${actual}`);
  }
}
