import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Outbound Telegram alerts for unattended automation (Phase 0 liveness watchdog).
// Credentials are supplied by the OPERATOR, never by code: either the env vars
// SHARED_BRAIN_TELEGRAM_BOT_TOKEN + SHARED_BRAIN_TELEGRAM_CHAT_ID, or a JSON file
// (default ~/.shared-brain/telegram.json) of the shape:
//   { "botToken": "123456:ABC...", "chatId": "987654321" }
// If neither is present, sends are skipped (no error) so the watchdog stays
// quiet until the operator wires Telegram.

export function telegramConfigPath() {
  return process.env.SHARED_BRAIN_TELEGRAM_CONFIG
    || path.join(os.homedir(), ".shared-brain", "telegram.json");
}

export function getTelegramConfig() {
  const envToken = process.env.SHARED_BRAIN_TELEGRAM_BOT_TOKEN;
  const envChat = process.env.SHARED_BRAIN_TELEGRAM_CHAT_ID;
  if (envToken && envChat) {
    return { botToken: envToken, chatId: String(envChat), source: "env" };
  }
  const cfgPath = telegramConfigPath();
  let raw;
  try {
    raw = fs.readFileSync(cfgPath, "utf8");
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      try { console.error(`[telegram-notify] config read failed at ${cfgPath}: ${error.message}`); } catch {}
    }
    return null;
  }
  try {
    const cfg = JSON.parse(raw);
    if (cfg && cfg.botToken && cfg.chatId) {
      return { botToken: String(cfg.botToken), chatId: String(cfg.chatId), source: "file" };
    }
  } catch (error) {
    try { console.error(`[telegram-notify] config at ${cfgPath} is present but unparseable: ${error.message}`); } catch {}
  }
  return null;
}

export function isTelegramConfigured() {
  return getTelegramConfig() !== null;
}

export async function sendTelegram(text, options = {}) {
  const cfg = getTelegramConfig();
  if (!cfg) return { ok: false, skipped: "telegram-not-configured" };
  const url = `https://api.telegram.org/bot${cfg.botToken}/sendMessage`;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: cfg.chatId, text, disable_web_page_preview: true }),
      signal: controller.signal
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok && body.ok === true, status: res.status, description: body.description };
  } catch (error) {
    if (error && error.name === "AbortError") {
      return { ok: false, error: `telegram-send-timeout-after-${timeoutMs}ms` };
    }
    return { ok: false, error: error.message };
  } finally {
    clearTimeout(timer);
  }
}
