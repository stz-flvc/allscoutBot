import 'dotenv/config';
import express from 'express';
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const DEX_BASE_URL = 'https://api.dexscreener.com';
const SOCIAL_TYPES = new Set(['twitter', 'x', 'telegram', 'discord']);

const config = {
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN,
  telegramChatId: process.env.TELEGRAM_CHAT_ID,
  pollIntervalSeconds: readNumberEnv('POLL_INTERVAL_SECONDS', 20),
  retryIntervalSeconds: readNumberEnv('RETRY_INTERVAL_SECONDS', 300),
  maxRetryWindowMinutes: readNumberEnv('MAX_RETRY_WINDOW_MINUTES', 15),
  minLiquidityUsd: readNumberEnv('MIN_LIQUIDITY_USD', 0),
  port: readNumberEnv('PORT', 3000),
  dbPath: process.env.SQLITE_PATH || './data/bot.sqlite'
};

let profileBackoffUntil = 0;
let tokenPairsBackoffUntil = 0;
let isPolling = false;
let isRetrying = false;

mkdirSync(dirname(config.dbPath), { recursive: true });
const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS seen_tokens (
    chain_id TEXT NOT NULL,
    token_address TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'dropped')),
    first_seen_at TEXT NOT NULL,
    last_checked_at TEXT,
    sent_at TEXT,
    dropped_at TEXT,
    profile_json TEXT,
    pair_json TEXT,
    PRIMARY KEY (chain_id, token_address)
  );

  CREATE INDEX IF NOT EXISTS idx_seen_tokens_status_first_seen
    ON seen_tokens (status, first_seen_at);
`);

const statements = {
  findSeen: db.prepare('SELECT * FROM seen_tokens WHERE chain_id = ? AND token_address = ?'),
  insertSeen: db.prepare(`
    INSERT INTO seen_tokens (
      chain_id, token_address, status, first_seen_at, last_checked_at, profile_json, pair_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `),
  markSent: db.prepare(`
    UPDATE seen_tokens
    SET status = 'sent', sent_at = ?, last_checked_at = ?, profile_json = ?, pair_json = ?
    WHERE chain_id = ? AND token_address = ?
  `),
  markPending: db.prepare(`
    UPDATE seen_tokens
    SET status = 'pending', last_checked_at = ?, profile_json = ?, pair_json = ?
    WHERE chain_id = ? AND token_address = ?
  `),
  markDropped: db.prepare(`
    UPDATE seen_tokens
    SET status = 'dropped', dropped_at = ?, last_checked_at = ?, profile_json = ?, pair_json = ?
    WHERE chain_id = ? AND token_address = ?
  `),
  pendingTokens: db.prepare(`
    SELECT * FROM seen_tokens
    WHERE status = 'pending'
    ORDER BY first_seen_at ASC
  `)
};

const app = express();
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    status: 'running',
    now: new Date().toISOString()
  });
});

app.listen(config.port, () => {
  log('info', 'health_server_started', { port: config.port });
});

validateConfig();

main().catch((error) => logError('startup_failed', error));

async function main() {
  await validateTelegramConfig();

  log('info', 'bot_started', {
    pollIntervalSeconds: config.pollIntervalSeconds,
    retryIntervalSeconds: config.retryIntervalSeconds,
    maxRetryWindowMinutes: config.maxRetryWindowMinutes,
    minLiquidityUsd: config.minLiquidityUsd,
    dbPath: config.dbPath
  });

  await runPollPass().catch((error) => logError('initial_poll_failed', error));
  await runRetryPass().catch((error) => logError('initial_retry_failed', error));

  setInterval(() => {
    runPollPass().catch((error) => logError('poll_pass_failed', error));
  }, config.pollIntervalSeconds * 1000);

  setInterval(() => {
    runRetryPass().catch((error) => logError('retry_pass_failed', error));
  }, config.retryIntervalSeconds * 1000);

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function runPollPass() {
  if (isPolling) return;
  isPolling = true;

  try {
    const profiles = await fetchLatestProfiles();
    for (const profile of profiles) {
      await handleProfile(profile);
    }
  } finally {
    isPolling = false;
  }
}

async function handleProfile(profile) {
  const chainId = normalizeString(profile.chainId);
  const tokenAddress = normalizeString(profile.tokenAddress);
  if (!chainId || !tokenAddress) return;

  if (statements.findSeen.get(chainId, tokenAddress)) return;

  const now = new Date().toISOString();
  const pair = await fetchBestTokenPair(chainId, tokenAddress);
  const shouldSend = hasRequiredSocial(profile, pair) && passesLiquidityFilter(pair);

  statements.insertSeen.run(
    chainId,
    tokenAddress,
    'pending',
    now,
    now,
    JSON.stringify(profile),
    pair ? JSON.stringify(pair) : null
  );

  if (shouldSend) {
    await sendTokenAlert(profile, pair, now);
    statements.markSent.run(
      new Date().toISOString(),
      new Date().toISOString(),
      JSON.stringify(profile),
      pair ? JSON.stringify(pair) : null,
      chainId,
      tokenAddress
    );
    log('info', 'alert_sent', { chainId, tokenAddress, source: 'poll' });
  }
}

async function runRetryPass() {
  if (isRetrying) return;
  isRetrying = true;

  try {
    const pendingRows = statements.pendingTokens.all();
    const latestProfiles = pendingRows.length > 0 ? await safeFetchLatestProfiles() : [];
    const profileByToken = new Map(
      latestProfiles
        .filter((profile) => profile.chainId && profile.tokenAddress)
        .map((profile) => [`${profile.chainId}:${profile.tokenAddress}`.toLowerCase(), profile])
    );

    for (const row of pendingRows) {
      await retryPendingToken(row, profileByToken);
    }
  } finally {
    isRetrying = false;
  }
}

async function retryPendingToken(row, profileByToken) {
  const nowDate = new Date();
  const firstSeenDate = new Date(row.first_seen_at);
  const ageMs = nowDate.getTime() - firstSeenDate.getTime();
  const maxAgeMs = config.maxRetryWindowMinutes * 60 * 1000;
  const profile =
    profileByToken.get(`${row.chain_id}:${row.token_address}`.toLowerCase()) ||
    parseJson(row.profile_json) ||
    {
      chainId: row.chain_id,
      tokenAddress: row.token_address,
      url: null,
      links: []
    };
  const pair = await fetchBestTokenPair(row.chain_id, row.token_address);
  const profileJson = JSON.stringify(profile);
  const pairJson = pair ? JSON.stringify(pair) : row.pair_json;

  if (hasRequiredSocial(profile, pair) && passesLiquidityFilter(pair)) {
    await sendTokenAlert(profile, pair, row.first_seen_at);
    statements.markSent.run(
      nowDate.toISOString(),
      nowDate.toISOString(),
      profileJson,
      pairJson,
      row.chain_id,
      row.token_address
    );
    log('info', 'alert_sent', {
      chainId: row.chain_id,
      tokenAddress: row.token_address,
      source: 'retry'
    });
    return;
  }

  if (ageMs >= maxAgeMs) {
    statements.markDropped.run(
      nowDate.toISOString(),
      nowDate.toISOString(),
      profileJson,
      pairJson,
      row.chain_id,
      row.token_address
    );
    log('info', 'token_dropped', {
      chainId: row.chain_id,
      tokenAddress: row.token_address,
      firstSeenAt: row.first_seen_at,
      reason: 'retry_window_expired'
    });
    return;
  }

  statements.markPending.run(
    nowDate.toISOString(),
    profileJson,
    pairJson,
    row.chain_id,
    row.token_address
  );
}

async function fetchLatestProfiles() {
  if (Date.now() < profileBackoffUntil) return [];
  const data = await dexFetch('/token-profiles/latest/v1', 'profile');
  return Array.isArray(data) ? data : [data].filter(Boolean);
}

async function safeFetchLatestProfiles() {
  try {
    return await fetchLatestProfiles();
  } catch (error) {
    logError('latest_profiles_retry_lookup_failed', error);
    return [];
  }
}

async function fetchBestTokenPair(chainId, tokenAddress) {
  if (Date.now() < tokenPairsBackoffUntil) return null;
  try {
    const pairs = await dexFetch(
      `/token-pairs/v1/${encodeURIComponent(chainId)}/${encodeURIComponent(tokenAddress)}`,
      'tokenPairs'
    );
    if (!Array.isArray(pairs) || pairs.length === 0) return null;
    return pairs
      .filter((pair) => pair && pair.baseToken)
      .sort((a, b) => Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0))[0] || pairs[0];
  } catch (error) {
    logError('token_pairs_fetch_failed', error, { chainId, tokenAddress });
    return null;
  }
}

async function dexFetch(path, bucket) {
  const response = await fetch(`${DEX_BASE_URL}${path}`, {
    headers: {
      Accept: 'application/json',
      'User-Agent': 'allchainscout-bot/1.0'
    }
  });

  if (response.status === 429) {
    const retryAfterSeconds = Number(response.headers.get('retry-after') || 60);
    const backoffMs = Math.max(10, retryAfterSeconds) * 1000;
    if (bucket === 'profile') profileBackoffUntil = Date.now() + backoffMs;
    if (bucket === 'tokenPairs') tokenPairsBackoffUntil = Date.now() + backoffMs;
    log('warn', 'dexscreener_rate_limited', { path, retryAfterSeconds });
    return bucket === 'profile' ? [] : null;
  }

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`DexScreener ${response.status} ${response.statusText}: ${text.slice(0, 250)}`);
  }

  return response.json();
}

function hasRequiredSocial(profile, pair) {
  return Object.values(extractSocialLinks(profile, pair)).some(Boolean);
}

function extractSocialLinks(profile, pair) {
  const links = {
    twitter: null,
    telegram: null,
    discord: null
  };

  for (const link of Array.isArray(profile?.links) ? profile.links : []) {
    const type = normalizeSocialType(link?.type || link?.label || link?.url);
    if (type && !links[type] && link?.url) links[type] = link.url;
  }

  for (const social of Array.isArray(pair?.info?.socials) ? pair.info.socials : []) {
    const type = normalizeSocialType(social?.type || social?.platform || social?.url);
    const url = social?.url || socialUrlFromHandle(type, social?.handle);
    if (type && !links[type] && url) links[type] = url;
  }

  return links;
}

function normalizeSocialType(value) {
  const normalized = String(value || '').toLowerCase();
  if (!normalized) return null;
  if (normalized.includes('twitter') || normalized === 'x' || normalized.includes('x.com')) return 'twitter';
  if (normalized.includes('telegram') || normalized.includes('t.me')) return 'telegram';
  if (normalized.includes('discord') || normalized.includes('discord.gg')) return 'discord';
  return SOCIAL_TYPES.has(normalized) ? normalized : null;
}

function socialUrlFromHandle(type, handle) {
  if (!type || !handle) return null;
  const cleanHandle = String(handle).replace(/^@/, '');
  if (/^https?:\/\//i.test(cleanHandle)) return cleanHandle;
  if (type === 'twitter') return `https://x.com/${cleanHandle}`;
  if (type === 'telegram') return `https://t.me/${cleanHandle}`;
  if (type === 'discord') return cleanHandle;
  return null;
}

function passesLiquidityFilter(pair) {
  if (config.minLiquidityUsd <= 0) return true;
  return Number(pair?.liquidity?.usd || 0) >= config.minLiquidityUsd;
}

async function sendTokenAlert(profile, pair, firstSeenAt) {
  const message = formatTelegramMessage(profile, pair, firstSeenAt);
  await fetchTelegram('sendMessage', {
    chat_id: config.telegramChatId,
    text: message,
    disable_web_page_preview: false
  });
}

function formatTelegramMessage(profile, pair, firstSeenAt) {
  const chainId = normalizeString(profile.chainId || pair?.chainId || 'unknown').toUpperCase();
  const tokenAddress = normalizeString(profile.tokenAddress || pair?.baseToken?.address || 'unknown');
  const symbol = normalizeString(pair?.baseToken?.symbol || profile.symbol || 'UNKNOWN').toUpperCase();
  const name = normalizeString(pair?.baseToken?.name || profile.name || 'Unknown');
  const socials = extractSocialLinks(profile, pair);
  const chartUrl = pair?.url || profile.url || `${DEX_BASE_URL}/${profile.chainId}/${profile.tokenAddress}`;
  const lines = [
    `🆕 New Token — $${symbol} on ${chainId}`,
    `Name: ${name}`,
    `Contract: ${tokenAddress}`
  ];

  if (socials.twitter) lines.push(`🔗 X: ${socials.twitter}`);
  if (socials.telegram) lines.push(`🔗 Telegram: ${socials.telegram}`);
  if (socials.discord) lines.push(`🔗 Discord: ${socials.discord}`);

  lines.push(`📊 Chart: ${chartUrl}`);
  lines.push(`⏱ First seen: ${firstSeenAt}`);
  return lines.join('\n');
}

async function validateTelegramConfig() {
  const botInfo = await fetchTelegram('getMe');
  log('info', 'telegram_bot_verified', {
    botUsername: botInfo.username,
    botId: botInfo.id
  });

  const chatInfo = await fetchTelegram('getChat', { chat_id: config.telegramChatId });
  if (chatInfo.is_bot) {
    throw new Error(
      `TELEGRAM_CHAT_ID points to a bot (id=${chatInfo.id}). ` +
      'Use a chat id for a user or group instead of a bot.'
    );
  }

  log('info', 'telegram_chat_verified', {
    chatId: chatInfo.id,
    chatType: chatInfo.type,
    chatTitle: chatInfo.title || null
  });
}

function validateConfig() {
  const missing = [];
  if (!config.telegramBotToken) missing.push('TELEGRAM_BOT_TOKEN');
  if (!config.telegramChatId) missing.push('TELEGRAM_CHAT_ID');
  if (missing.length > 0) {
    throw new Error(`Missing required env vars: ${missing.join(', ')}`);
  }
}

async function fetchTelegram(method, payload = {}) {
  const response = await fetch(`https://api.telegram.org/bot${config.telegramBotToken}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (!response.ok || (data && data.ok === false)) {
    const description = data?.description || text || response.statusText;
    throw new Error(`Telegram ${response.status} ${response.statusText}: ${description}`);
  }

  return data?.result ?? null;
}

function readNumberEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return value;
}

function normalizeString(value) {
  return String(value || '').trim();
}

function parseJson(value) {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function log(level, event, data = {}) {
  console.log(JSON.stringify({
    level,
    event,
    timestamp: new Date().toISOString(),
    ...data
  }));
}

function logError(event, error, data = {}) {
  log('error', event, {
    ...data,
    message: error?.message || String(error),
    stack: error?.stack
  });
}

function shutdown(signal) {
  log('info', 'shutdown_started', { signal });
  db.close();
  process.exit(0);
}
