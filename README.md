# ReadIQ backend

Node/Express API for the ReadIQ Android app (`com.esjtech.readiq`). Deployed on Render.
Firebase Auth verifies every request; Firestore stores user + subscription data; API keys exist only in Render env vars.

| Endpoint | What it does |
|---|---|
| POST /api/summarize, /api/generate-quiz | OpenAI: summaries and quizzes (costs credits; quiz = 1 per 20 questions) |
| POST /api/tutor/chat | OpenAI tutor; text, image and extracted text/CSV attachments supported |\n| POST /api/tutor/notes | OpenAI creates topic-based study notes for PDF export in the app |
| POST /api/tts, /api/transcribe-audio | OpenAI voice / speech-to-text (optional) |
| GET /api/credits, POST /api/credits/reward, GET /api/ai-usage | Daily credit balance |
| POST /api/silver/transfer | Premium: send Silver to another user by email (min 5, 20 a day, 10% fee) |
| GET /api/exam/subjects, POST /api/exam/questions | WAEC / JAMB style practice questions written by the AI (1 credit per 20) |
| POST /api/start-trial | One-time 7-day Premium trial. OFF by default; set `TRIALS_ENABLED=true` to turn it on |
| POST /api/init-payment, /api/verify-payment | Paystack checkout + verification (+ /webhook/paystack) |
| POST /api/redeem-code | Promo/gift codes |
| POST /api/convert-doc-to-pdf, GET /files/<token>.pdf | Word/HTML/text to PDF (.txt built in; others via ConvertAPI). 5 a day free/Lite, 30 Premium |

Promo codes: `promo/seven-day-premium.json` holds SHA-256 hashes of 50 single-use codes (7 days of Premium each). The codes themselves are not in the repo. Add another batch by dropping a new JSON file in `promo/`.

Create a single custom code: `FIREBASE_SERVICE_ACCOUNT='<json>' node scripts/create-code.js READIQ2026 PREMIUM monthly 30 100`

## Plans and credits
| Plan | Price | AI use | Ads |
|---|---|---|---|
| Free | ₦0 | 5 credits/day (+2 per rewarded ad, max 5 ads/day) | yes |
| Lite | ₦2,999 / year | 10 credits/day (+2 per rewarded ad) | yes |
| Premium | ₦1,700 / month or ₦18,360 / year | unlimited | no |

Costs: summary 1, tutor message 1, quiz 2, voice 2, transcription 3.
AI Tutor: Premium is unlimited. Free and Lite watch one rewarded ad for a 1-hour pass (up to 40 messages per pass, 6 passes a day). Other premium/lite features are unlocked in the app for 1 hour per rewarded ad.
Tune with env vars: `FREE_DAILY_CREDITS`, `LITE_DAILY_CREDITS`, `AD_REWARD_CREDITS`, `MAX_REWARDED_ADS_PER_DAY`, `PRICE_*`.
Plans are Google Play subscriptions (Lite yearly, Premium monthly or yearly). They renew automatically until cancelled; the server re-checks each one with Google Play and sets the expiry from Google's own date.

On the website, plans are paid with Paystack. A website purchase can also renew automatically (card only) when the Paystack plan codes `PAYSTACK_PLAN_LITE_YEARLY`, `PAYSTACK_PLAN_MONTHLY` and `PAYSTACK_PLAN_ANNUAL` are set; each plan's amount and interval must match the prices in `lib/plans.js`. Without them, website payments are one-off and add time to the plan. `POST /api/subscription/cancel` and `/api/subscription/manage` turn renewal off.

## Redis (request management)
Set `REDIS_URL` and the API shares these across every instance and keeps them over restarts. Without it everything still works from memory (and resets on restart).
- **Rate limits**: 120 requests/min per IP; per signed-in person 30/min for AI endpoints and 60/min for voice. Over the limit the app gets a clear 429 message.
- **One at a time**: audio transcription and document conversion run one request per person at a time.
- **Cache**: identical summaries and identical voice audio (same text, voice, model) are reused for 7 days, so repeats skip the paid AI call. Credits are still charged. Bump a number in `lib/cache.js` to retire old entries after changing a prompt or voice.
- **Converted PDFs**: the 15-minute download links survive restarts.
- **Metrics**: daily calls, errors, cache hits, tokens, time and an estimated AI cost per feature, plus HTTP 2xx/4xx/5xx/429 counts.
  `curl -H "x-admin-key: $ADMIN_API_KEY" https://readiq-api.onrender.com/internal/metrics?day=2026-10-18`
- `GET /health` shows `"redis":"connected"`, `"error"` or `"off"`.
Credits, trials, passes and payments stay in Firestore (the durable source of truth).
Run the tests with `npm test`.


## ReadIQ app compatibility update
This backend matches the latest Android app's Tutor requests:
- `/api/tutor/chat` accepts regular text messages and `content` arrays (the backend converts them to OpenAI format) containing text and base64 image blocks (`image/jpeg`, `image/png`, `image/webp`, `image/gif`). Image payloads are validated and capped at 4 MB encoded.
- Text/file blocks from Android's attachment preview flow are passed to the AI as text; the backend does not receive the original CSV or document binary from Tutor attachments, only app-extracted text.
- `/api/tutor/notes` accepts JSON `{ "topic": "..." }` and returns `{ "success": true, "topic": "...", "notes": "..." }`. The Android app uses these notes to offer PDF save/export.
- Android PPTX and CSV to PDF conversion uses the app's local text extraction and PDF generation path; the existing backend document conversion endpoint remains for supported uploaded document types.

## Website CORS
Set `CORS_ORIGINS` in Render to the exact deployed website origins, comma-separated and without trailing slashes, for example:
`https://readiq.com.ng,https://www.readiq.com.ng`
Only those browser origins receive CORS headers and OPTIONS preflight responses. Native Android calls without an Origin header continue to work. Never use `*` for this authenticated API.


## Credits, passes, Gold and Brain Duel (v50 economy)
| Endpoint | Purpose |
|---|---|
| GET /api/credits | Wallet: balance, daily, silver, gold, ads left, pass state |
| POST /api/credits/reward | A finished rewarded ad: +2 Silver (5 a day) |
| POST /api/pass/start | Free users: buy a 1-hour pass for 5 credits (no-op for Lite/Premium) |
| POST /api/gold/heartbeat `{seconds}` | App sends foreground seconds about once a minute; 2 Gold per 24h, 4h/day cap |
| POST /api/gold/redeem `{days}` | 7 Gold = 1 day of Premium |
| GET /api/duel/subjects, POST /api/duel/start `{subject}` (costs 2 credits; Premium free), POST /api/duel/finish `{duelId, answers:[{choice,ms}]}` | Brain Duel, graded on the server |
| POST /api/feature-pass | Removed (returns 410 UPDATE_REQUIRED) |

New error codes: `PASS_REQUIRED` (402, Free needs a pass), `AI_LIMIT_REACHED` (429, out of credits), `NOT_ENOUGH_GOLD`, `LITE_ACTIVE`, `DUEL_LIMIT_REACHED`, `DUEL_EXPIRED`.

Send `"source": "book"` on summarize, tutor, notes, quiz and tts requests made while reading a novel or book: those use the cheaper `AI_MODEL_BOOK` and the better-sounding `OPENAI_TTS_MODEL_BOOK` voice.

Render environment (all optional unless noted): `OPENAI_API_KEY` (required), `AI_MODEL`, `AI_MODEL_BOOK`, `AI_REASONING_EFFORT`, `OPENAI_TTS_MODEL`, `OPENAI_TTS_MODEL_BOOK`, `FREE_DAILY_CREDITS`, `LITE_DAILY_CREDITS`, `PASS_COST_CREDITS`, `PASS_MINUTES`, `MAX_PASSES_PER_DAY`, `AD_REWARD_SILVER`, `MAX_REWARDED_ADS_PER_DAY`, `GOLD_SECONDS_PER_GOLD`, `GOLD_DAILY_CAP_SECONDS`, `GOLD_PER_PREMIUM_DAY`, `MAX_DUELS_PER_DAY`, `MAX_DUEL_SILVER_PER_DAY`, `DUEL_COST_CREDITS`, `DUEL_PRIZE_WIN`, `DUEL_PRIZE_PERFECT`, `DUEL_PRIZE_DRAW`, `DUEL_PRIZE_LOSS`. `ANTHROPIC_API_KEY` is no longer used and can be deleted.
