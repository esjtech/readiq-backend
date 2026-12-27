# Google Play Billing: setup (do this before the release)

Prices: Lite N2,999/year, Premium N1,700/month, Premium annual N18,360/year (10% off 12 months).

## 1. Create the subscriptions (Play Console > Monetize with Play > Products > Subscriptions)
The app and server expect these exact product IDs:

| Product ID | Name | Base plan | Billing period | Price (NGN) |
|---|---|---|---|---|
| `readiq_lite_yearly` | ReadIQ Lite | `yearly` (auto-renewing) | 1 year | 2,999 |
| `readiq_premium_monthly` | ReadIQ Premium Monthly | `monthly` (auto-renewing) | 1 month | 1,700 |
| `readiq_premium_annual` | ReadIQ Premium Annual | `yearly` (auto-renewing) | 1 year | 18,360 |

Activate each base plan. Make Lite a yearly auto-renewing subscription (not a one-time purchase). Use one base plan per product, with no free-trial offer (the app already gives a 7-day trial).
Subscriptions only work once a build with the billing library is uploaded to a testing track.

## 2. Let the server check purchases
1. Google Cloud Console: create a service account (or reuse the Firebase one), enable the **Google Play Android Developer API**, create a JSON key.
2. Play Console > Users and permissions > Invite that service account's email. Give it **View financial data** and **Manage orders and subscriptions** for ReadIQ.
3. Render > Environment: add `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` (paste the whole JSON). Never put it in Git or chat.

## 3. Renewals and cancellations (recommended)
1. Play Console > Monetize > Monetization setup > Real-time developer notifications: create a Pub/Sub topic, grant `google-play-developer-notifications@system.gserviceaccount.com` the Publisher role.
2. Create a **Push** subscription to that topic with endpoint: `https://<your-api>.onrender.com/play/rtdn?key=<PLAY_RTDN_SECRET>`.
3. Set `PLAY_RTDN_SECRET` on Render to the same value.
Without this the plan still updates when the person opens the app, but cancellations and refunds are noticed later.

## 4. Test
Add your Gmail under Play Console > Settings > License testing, install from an internal testing track, buy each plan (test purchases are free and renew every few minutes), then check the Premium unlock, cancel in Play and watch it end.

## Notes
- Paystack is no longer used by the app; its code is still in the project but not reachable from the plans screen. Remove PAYSTACK_SECRET_KEY on Render when you like.
- Redeem codes and Gold-for-Premium still work and are never shortened by a Play purchase.
- Prices on the plans screen come from Google Play. The Play Console prices must match the numbers above.
