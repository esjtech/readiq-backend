# Backend changes (on top of your deployed repo)

Kept from yours: CORS allowlist, /api/tutor/notes, image content arrays in tutor chat, Redis layer.

## Changed files
- lib/ai.js            OpenAI chat client (was Claude). Models: AI_MODEL (default gpt-5.4-mini), AI_MODEL_BOOK (default gpt-5.6-luna).
- lib/credits.js       New wallet: daily credits (Free 10, Lite 20) + Silver + Gold, Free 1-hour pass (5 credits), ads +2 Silver x5/day, Gold from time, Gold -> Premium days. Brain Duel entry 2 credits.
- lib/duel.js          NEW. Brain Duel, graded on the server. Prizes: win 4, perfect 5, draw 2, loss 0 Silver (max 20 Silver / 8 duels a day). Change with DUEL_PRIZE_* env vars.
- lib/tutorPrompt.js   Removed Claude-only cache flag.
- lib/metrics.js       Cost estimate uses LLM_PRICE_IN / LLM_PRICE_OUT (defaults match gpt-5.4-mini).
- server.js            ai.claude -> ai.chat; `source:"book"`; quiz cost = 1 per 20 questions; new routes (see README).
- knowledge/readiq-app-guide.md  Section 13 rewritten for the new credits/pass/Gold/Duel rules.
- render.yaml, README.md, test/economy.test.js (new), test/redis-layer.test.js (price expectation).

## Deploy
1. Copy these files over your repo, commit and push (Render redeploys).
2. Render > Environment: make sure OPENAI_API_KEY is set. ANTHROPIC_API_KEY can be deleted.
3. Optional: AI_MODEL, AI_MODEL_BOOK. If OpenAI rejects a model name, the app shows "AI service is busy" and Render logs show "AI provider error 404": fix the name there.

## Not tested live
OpenAI, Firestore and Redis were not called from here. `npm test` (20 tests) uses a fake database and fake fetch.

---
# v50 merge
v50 = the v49 Android-economy backend (Google Play Billing, `/privacy`, `/delete-account`, Silver-for-Premium-days, Brain Duel for Premium) merged with the v49 website backend:
- Paystack automatic renewal for the website (`lib/subscriptions.js`, `PAYSTACK_PLAN_*`), `/api/subscription/cancel` and `/manage`.
- `GET /api/books/:id/epub` (Premium book downloads for the website).
- Firestore rules for `shared_documents` and `web_transfers`; `autoRenew` is a server-only field.
- `storage-cors.json`, and the matching subscription tests.
