# Telegram Image Editor Bot (Cloudflare Worker)

This project exposes an AI-powered image editing workflow entirely through a Telegram bot. A Cloudflare Worker receives the bot webhook, routes photo + instruction payloads through OpenRouter (Gemini 2.5 Flash family), and replies to the chat with the generated result. You can try the public demo at **@imageAIediter_bot** on Telegram.

## Features

- ✅ **Single Worker deployment** – `/api/telegram` for webhook handling and `/api/edit` for programmatic access share the same Worker entry point.
- 🔎 **AI-powered request parsing** – Gemini 2.5 Flash interprets natural-language captions from Telegram and converts them into structured edit intents.
- 🖼️ **Intelligent image editing** – Gemini 2.5 Flash Image Preview generates the edited image and streams it back as an inline base64 data URL.
- 🛡️ **Worker-native implementation** – no Node-only dependencies, making it safe to run on Cloudflare’s global edge.

## Architecture

```
Telegram -> /api/telegram -> performEdit()
                 |              |
                 |         Parse intent (Gemini 2.5 Flash via OpenRouter)
                 |              |
                 └--> Image edit (Gemini 2.5 Flash Image Preview via OpenRouter)
                               |
                               └-----------<response>-----------┘
```

## Workflow

1. **Telegram webhook (`/api/telegram`)** – The Worker validates the update payload, extracts the chat, caption, and the largest
   photo variant. If the message is missing a photo or instructions, it replies with a helpful prompt so the user can retry. 【F:src/worker.ts†L43-L84】
2. **Image retrieval** – Once a valid request arrives, the Worker resolves the Telegram file ID to a signed download URL and
   fetches the binary image data directly from Telegram. 【F:src/worker.ts†L86-L133】【F:src/worker.ts†L213-L235】
3. **Gemini edit execution (OpenRouter)** – The original image is converted to base64, paired with the structured prompt, and
   forwarded to `google/gemini-2.5-flash-image-preview` through OpenRouter. You can choose between the chat completions API
   (default) and the `images/generations` endpoint via `OPENROUTER_IMAGE_API`. The first returned image becomes the edited result;
   if the model fails to respond with an image, the Worker gracefully falls back to returning the original upload.
   【F:src/worker.ts†L154-L345】
4. **Telegram response** – Successful edits are streamed back to the user via `sendPhoto`, including a caption that records the
   generation method. Any errors encountered along the way are surfaced with `sendMessage` so the chat receives immediate feedback.
   【F:src/worker.ts†L86-L133】【F:src/worker.ts†L237-L277】

## Prerequisites

- Node.js 18+
- npm 9+
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/) (installed automatically via `npm install`)
- OpenRouter account + API key (with access to Gemini 2.5 models)
- Telegram bot token from [@BotFather](https://t.me/BotFather)

## Setup

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Configure environment variables** in `wrangler.toml` or via `wrangler secret put`:

   ```toml
   [vars]
   TELEGRAM_BOT_TOKEN = "123456:ABCDEF"
   OPENROUTER_API_KEY = "sk-or-..."
   OPENROUTER_PARSER_MODEL = "google/gemini-2.5-flash"
   OPENROUTER_IMAGE_MODEL = "google/gemini-2.5-flash-image-preview"
   OPENROUTER_IMAGE_API = "chat" # or "generations" to use /images/generations
   OPENROUTER_IMAGE_ASPECT_RATIO = "16:9"
   OPENROUTER_MAX_OUTPUT_TOKENS = "1024"
   ```

3. **Start a local dev tunnel**

   ```bash
   npm run dev
   ```

   Beginning with Wrangler 3.78, the dev server output usually looks like:

   ```
   ⎔ Starting remote preview...
   [wrangler:inf] Ready on http://localhost:8787
   ```

   That `[wrangler:inf]` line is only the local proxy endpoint; the real preview domain (e.g., `https://<random>.workers.dev`) is shown in the interactive dev session header. If running through `npm run dev` suppresses that header, re-run `npx wrangler dev --remote --show-interactive-dev-session true` once and copy the displayed `workers.dev` URL for your Telegram webhook.

4. **Register the webhook**
   ```bash
   export TELEGRAM_BOT_TOKEN=123456:ABCDEF
   export WORKER_URL=https://<random>.workers.dev
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     --data-urlencode "url=$WORKER_URL/api/telegram"
   ```

## Deploying to Cloudflare

1. Authenticate Wrangler if you have not already:
   ```bash
   npx wrangler login
   ```
2. Deploy:
   ```bash
   npm run deploy
   ```
3. Update the webhook to point at the production Worker domain (usually `<name>.workers.dev` or your bound custom domain).

## Endpoints

- `POST /api/telegram` – Telegram webhook handler. Requires a JSON update body, automatically extracts the largest attached image and edit instructions.
- `POST /api/edit` – Direct programmatic access. Accepts `{ "imageUrl": "https://...", "changeSummary": "..." }` and responds with `{ ok, edited, method }`.

## Environment Reference

| Variable             | Description                                                |
| -------------------- | ---------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`         | Token for your Telegram bot. Required.                                   |
| `OPENROUTER_API_KEY`         | OpenRouter key used for both parsing and image generation. Required.     |
| `OPENROUTER_PARSER_MODEL`    | Optional override for the parsing model (default: `google/gemini-2.5-flash`). |
| `OPENROUTER_IMAGE_MODEL`     | Optional override for the image model (default: `google/gemini-2.5-flash-image-preview`). |
| `OPENROUTER_IMAGE_API`       | Choose `chat` (default) or `generations` endpoint for image edits.       |
| `OPENROUTER_IMAGE_ASPECT_RATIO` | Optional aspect ratio hint for the `images/generations` endpoint.     |
| `OPENROUTER_MAX_OUTPUT_TOKENS` | Optional upper bound for chat completions output tokens (default 1024). |
| `OPENROUTER_APP_NAME`        | Optional label passed to OpenRouter for analytics.                        |

## Troubleshooting

- **OpenRouter quota or credit errors** – Check https://openrouter.ai/usage or your credits page if you receive `RESOURCE_EXHAUSTED`
  or `402` responses. Lower `OPENROUTER_MAX_OUTPUT_TOKENS` to reduce per-request cost; the bot falls back to the original photo
  when the API rejects an edit.
- **Large photos** – Telegram sends several photo sizes; the Worker always selects the largest available variant.
- **Webhook errors** – Check the Worker logs in the Cloudflare dashboard or run `wrangler tail` during local testing to see structured console output.

## License

MIT
