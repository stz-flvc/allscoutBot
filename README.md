# AllChainScout Bot

Telegram alerts for newly listed DexScreener token profiles that have at least one social link: X/Twitter, Telegram, or Discord.

This is alerting only. It contains no wallet integration, trading logic, sniping logic, or auto-buy functionality.

## How It Works

- Polls DexScreener's latest token profiles endpoint every 20 seconds by default.
- Stores every observed token in SQLite using `chain_id + token_address` as the unique key.
- Sends a Telegram alert immediately when a new token has a required social link.
- Keeps tokens without socials in `pending` status.
- Retries pending tokens every 5 minutes by checking DexScreener token pair metadata for newly available socials.
- Marks a token `dropped` after 15 minutes without a required social link.
- Persists all state in SQLite so restarts do not duplicate alerts.

DexScreener endpoints used:

- `GET https://api.dexscreener.com/token-profiles/latest/v1`
- `GET https://api.dexscreener.com/token-pairs/v1/{chainId}/{tokenAddress}`

## Requirements

- Node.js 20+
- Telegram bot token
- Telegram chat ID

## Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create a Telegram bot:

   - Open Telegram and message `@BotFather`.
   - Run `/newbot`.
   - Follow the prompts.
   - Copy the bot token.

3. Get your chat ID:

   - Send a message to your new bot.
   - Visit this URL in a browser, replacing the token:

     ```text
     https://api.telegram.org/botYOUR_BOT_TOKEN/getUpdates
     ```

   - Find `message.chat.id` in the JSON response.

4. Configure environment variables:

   ```bash
   cp .env.example .env
   ```

   Edit `.env` and set:

   ```env
   TELEGRAM_BOT_TOKEN=your_bot_token
   TELEGRAM_CHAT_ID=your_chat_id
   ```

5. Start the worker:

   ```bash
   npm start
   ```

6. Check health:

   ```bash
   curl http://localhost:3000/health
   ```

## Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TELEGRAM_BOT_TOKEN` | Yes | None | Telegram bot token from BotFather. |
| `TELEGRAM_CHAT_ID` | Yes | None | Telegram chat or group ID to receive alerts. |
| `POLL_INTERVAL_SECONDS` | No | `20` | DexScreener latest profile polling interval. |
| `RETRY_INTERVAL_SECONDS` | No | `300` | Pending token retry interval. |
| `MAX_RETRY_WINDOW_MINUTES` | No | `15` | Time before pending tokens are dropped. |
| `MIN_LIQUIDITY_USD` | No | `0` | Optional minimum liquidity filter. `0` disables it. |
| `PORT` | No | `3000` | Express health endpoint port. |
| `SQLITE_PATH` | No | `./data/bot.sqlite` | SQLite database path. |

## Telegram Alert Format

```text
🆕 New Token — $SYMBOL on CHAIN
Name: TOKEN_NAME
Contract: 0xADDRESS
🔗 X: https://x.com/example
🔗 Telegram: https://t.me/example
🔗 Discord: https://discord.gg/example
📊 Chart: https://dexscreener.com/...
⏱ First seen: 2026-07-24T12:00:00.000Z
```

Social lines are omitted when that specific link is unavailable.

## Railway Deployment

This repo includes both a `Dockerfile` and `railway.json`.

1. Create a new Railway project from this repository.
2. Add a volume if you want the SQLite database to persist across redeploys.
3. Set `SQLITE_PATH` to a path on that volume, for example:

   ```env
   SQLITE_PATH=/data/bot.sqlite
   ```

4. Add the required Telegram environment variables in Railway.
5. Deploy.

Railway will run a single long-running process with `node index.js`. The Express server only exposes `/health`; scheduling is handled internally with `setInterval`.
