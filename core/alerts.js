// Copyright (C) 2021-2026 Sourav K (souravkl11)
//
// Part of Raganork-MD, free software under version 3 of the GNU General Public
// License with additional terms. See the LICENSE and NOTICE files.

const axios = require("axios");
const { SESSION, logger } = require("../config");
const lifecycle = require("./lifecycle");
const { onLine } = require("./logbuffer");

// Keep destinations configurable, with the original destinations as defaults.
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_USER_ID = process.env.TELEGRAM_USER_ID || "7302005705";
const TELEGRAM_CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID || "-1003620973489";
const APP_NAME = process.env.APP_NAME || process.env.HEROKU_APP_NAME || "Levanter Bot";
const HEROKU_API_KEY = process.env.HEROKU_API_KEY;
const HEROKU_APP_NAME = process.env.HEROKU_APP_NAME || process.env.APP_NAME || "";
const COOLDOWN_MS = 24 * 60 * 60 * 1000;
const RESTART_DELAY_MINUTES = parseRestartDelay(process.env.RESTART_DELAY_MINUTES);

let installed = false;
let lastLogoutAlertTime = null;
let lastLogoutMessageId = null;
let logoutAlertInFlight = null;
let restartTimer = null;
let quotaAlertSent = false;

function parseRestartDelay(value) {
  const parsed = Number.parseInt(value || "1", 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(parsed, 24 * 60);
}

function herokuHeaders(json = false) {
  return {
    Authorization: `Bearer ${HEROKU_API_KEY}`,
    Accept: "application/vnd.heroku+json; version=3",
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

function configVarsUrl() {
  return `https://api.heroku.com/apps/${encodeURIComponent(HEROKU_APP_NAME)}/config-vars`;
}

async function initialize() {
  if (!HEROKU_API_KEY || !HEROKU_APP_NAME) return;
  try {
    const response = await axios.get(configVarsUrl(), {
      headers: herokuHeaders(),
      timeout: 5000,
    });
    const stored = response.data?.LAST_LOGOUT_ALERT;
    if (stored) {
      const parsed = new Date(stored);
      if (!Number.isNaN(parsed.getTime())) lastLogoutAlertTime = parsed;
    }
  } catch (error) {
    logger.warn(
      { status: error.response?.status },
      "Could not load LAST_LOGOUT_ALERT from Heroku config vars",
    );
  }
}

async function sendTelegramAlert(text, chatId) {
  if (!TELEGRAM_BOT_TOKEN || !chatId) return null;
  try {
    const response = await axios.post(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,
      { chat_id: chatId, text },
      { timeout: 8000 },
    );
    return response.data?.result?.message_id ?? null;
  } catch (error) {
    // Do not log the request URL: Telegram embeds the bot token in it.
    logger.warn(
      { status: error.response?.status, description: error.response?.data?.description },
      `Telegram alert failed for chat ${chatId}`,
    );
    return null;
  }
}

async function deleteLastLogoutMessage() {
  if (!TELEGRAM_BOT_TOKEN || !lastLogoutMessageId) return;
  try {
    await axios.post(
      `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteMessage`,
      { chat_id: TELEGRAM_USER_ID, message_id: lastLogoutMessageId },
      { timeout: 8000 },
    );
  } catch {
    // The old notification may already have been deleted or become inaccessible.
  }
}

async function persistLastLogoutAlert(date) {
  if (!HEROKU_API_KEY || !HEROKU_APP_NAME) return;
  try {
    await axios.patch(
      configVarsUrl(),
      { LAST_LOGOUT_ALERT: date.toISOString() },
      { headers: herokuHeaders(true), timeout: 5000 },
    );
  } catch (error) {
    logger.warn(
      { status: error.response?.status },
      "Could not persist LAST_LOGOUT_ALERT in Heroku config vars",
    );
  }
}

function formatTime(date) {
  return date.toLocaleString("en-GB", { timeZone: "Africa/Lagos" });
}

async function sendConnectedAlert() {
  if (!TELEGRAM_BOT_TOKEN) return;
  const message = `[${APP_NAME}] connected.\nSession IDs: ${SESSION.join(", ")}\nTime: ${formatTime(new Date())}`;
  await Promise.all([
    sendTelegramAlert(message, TELEGRAM_USER_ID),
    sendTelegramAlert(message, TELEGRAM_CHANNEL_ID),
  ]);
}

function scheduleHerokuRestart(sessionId) {
  // Exit only on an actual Heroku dyno when its API credential is configured.
  if (!HEROKU_API_KEY || !process.env.DYNO || restartTimer) return;
  logger.warn(
    { session: sessionId, delayMinutes: RESTART_DELAY_MINUTES },
    "Session logout detected; scheduling a graceful Heroku restart",
  );
  restartTimer = setTimeout(() => {
    lifecycle.restart(`session ${sessionId || "unknown"} logged out`);
  }, RESTART_DELAY_MINUTES * 60 * 1000);
}

async function sendInvalidSessionAlert(sessionId = null) {
  const now = new Date();
  if (lastLogoutAlertTime && now - lastLogoutAlertTime < COOLDOWN_MS) return;
  if (logoutAlertInFlight) return logoutAlertInFlight;

  // Set immediately so duplicate stdout/stderr lines don't fan out multiple alerts.
  lastLogoutAlertTime = now;
  logoutAlertInFlight = (async () => {
    const hour = Number(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: "Africa/Lagos",
        hour: "2-digit",
        hourCycle: "h23",
      }).format(now),
    );
    const greeting = hour < 12 ? "good morning" : hour < 17 ? "good afternoon" : "good evening";
    const restartTimeDisplay =
      RESTART_DELAY_MINUTES >= 60 && RESTART_DELAY_MINUTES % 60 === 0
        ? `${RESTART_DELAY_MINUTES / 60} hour(s)`
        : `${RESTART_DELAY_MINUTES} minute(s)`;
    const message =
      `Hey Ult-AR, ${greeting}!\n\n` +
      `User [${APP_NAME}] has logged out.\n` +
      `[${sessionId || "UNKNOWN_SESSION"}] invalid\n` +
      `Time: ${formatTime(now)}\n` +
      `Restarting in ${restartTimeDisplay}.`;

    await deleteLastLogoutMessage();
    const directMessageId = await sendTelegramAlert(message, TELEGRAM_USER_ID);
    if (directMessageId) lastLogoutMessageId = directMessageId;
    const channelMessageId = await sendTelegramAlert(message, TELEGRAM_CHANNEL_ID);
    if (directMessageId || channelMessageId) await persistLastLogoutAlert(now);
  })().finally(() => {
    logoutAlertInFlight = null;
  });

  return logoutAlertInFlight;
}

function sessionFromLine(line) {
  const structured = line.match(/"session"\s*:\s*"([^"]+)"/);
  if (structured) return structured[1];
  const bracketed = line.match(/\[([^\]]+)\]/);
  return bracketed?.[1] || null;
}

const LOGOUT_PATTERNS = [
  "No valid session found",
  "SESSION LOGGED OUT",
  "Reason: logout",
  "Authentication Error",
  "Max reconnection attempts reached",
];

function handleLogLine(line) {
  if (line.includes("Bot started")) {
    sendConnectedAlert().catch((error) =>
      logger.warn({ err: error }, "Could not send bot-connected alert"),
    );
  }

  if (
    !quotaAlertSent &&
    line.includes("Your project has exceeded the data transfer quota")
  ) {
    quotaAlertSent = true;
    const message =
      `NEON QUOTA EXCEEDED\n\nApp: ${APP_NAME}\n` +
      "Error: Data transfer quota exceeded. Database may be offline.";
    sendTelegramAlert(message, TELEGRAM_CHANNEL_ID).catch((error) =>
      logger.warn({ err: error }, "Could not send database quota alert"),
    );
  }

  if (LOGOUT_PATTERNS.some((pattern) => line.includes(pattern))) {
    const sessionId = sessionFromLine(line);
    sendInvalidSessionAlert(sessionId).catch((error) =>
      logger.warn({ err: error }, "Could not send invalid-session alert"),
    );
    scheduleHerokuRestart(sessionId);
  }
}

function install() {
  if (installed) return;
  installed = true;
  onLine((line) => handleLogLine(line));
}

module.exports = { install, initialize, sendTelegramAlert };
