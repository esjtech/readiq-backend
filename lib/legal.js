// Public pages Google Play asks for: a privacy policy and a web page for requesting account deletion.
const NAME = "ReadIQ";
const DEV = "ESJTECH";
const SUPPORT = process.env.SUPPORT_EMAIL || "esjtechsupport@gmail.com";

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} - ${NAME}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:24px;color:#0b1226}h1{color:#0350fe}h2{margin-top:28px}a{color:#0350fe}</style></head><body><h1>${NAME}</h1>${body}<p style="margin-top:36px;color:#5a6882">${DEV} &middot; <a href="mailto:${SUPPORT}">${SUPPORT}</a></p></body></html>`;

const privacy = page("Privacy Policy", `
<h2>Privacy Policy</h2>
<p>${NAME} is a study app by ${DEV}. This page explains what we collect and why. Last updated: December 2026.</p>
<h2>What we collect</h2>
<ul>
<li><b>Account:</b> name or username, email address, date of birth (to confirm you are 16 or older) and sign-in method, handled by Google Firebase Authentication.</li>
<li><b>Study content you choose to send to AI features:</b> text from a document page, a quiz topic, tutor messages, images you attach to the tutor and audio you record for Audio to PDF. It is sent to our server and to OpenAI to produce summaries, quizzes, answers, notes and voices. We do not use it to advertise to you.</li>
<li><b>Usage and wallet:</b> your plan, credits, Silver, Gold, pass, Brain Duel results, and time spent in the app (used to award Gold).</li>
<li><b>Payments:</b> processed by Google Play. We keep a purchase token, plan and dates, not your card details.</li>
<li><b>Device and diagnostics:</b> a push-notification ID (OneSignal), crash and performance information, and an advertising ID used by Google AdMob for ads shown to Free users.</li>
<li><b>Files:</b> documents you open stay on your device. Documents are uploaded only when you use a feature that needs it (for example Document to PDF conversion) or share a document with a QR code.</li>
<li><b>Location and nearby devices:</b> used only to start a local Wi-Fi hotspot for file sharing. It is not stored or sent to us.</li>
</ul>
<h2>Who we share data with</h2>
<p>Google (Firebase, AdMob), OpenAI (AI features), OneSignal (notifications), Google Play (payments) and ConvertAPI (document conversion). They process data on our behalf under their own terms. We do not sell your personal data.</p>
<h2>Advertising</h2>
<p>Free accounts see ads from Google AdMob. Where required by law, we ask for your consent first. You can change ad choices in your device settings.</p>
<h2>Children</h2>
<p>${NAME} is for people aged 16 and over. We do not knowingly collect data from younger children.</p>
<h2>Retention and deletion</h2>
<p>We keep account data while your account is open. You can delete your account in the app (Profile &gt; Delete Account) or on <a href="/delete-account">this page</a>. We may keep payment records and fraud-prevention data as required by law.</p>
<h2>Security</h2>
<p>Data is sent over HTTPS and stored with Google Cloud. No system is perfectly secure, so please use a strong password.</p>
<h2>Contact</h2>
<p>Questions or requests: <a href="mailto:${SUPPORT}">${SUPPORT}</a>.</p>`);

const deletion = page("Delete your account", `
<h2>Delete your ${NAME} account and data</h2>
<p><b>In the app:</b> open Profile and tap <b>Delete Account</b>. Your account and cloud data are removed immediately.</p>
<p><b>Without the app:</b> email <a href="mailto:${SUPPORT}?subject=Delete%20my%20ReadIQ%20account">${SUPPORT}</a> from the email address used on your account, with the subject "Delete my ReadIQ account". We will delete it within 30 days and confirm by email.</p>
<h2>What is deleted</h2>
<ul><li>Your profile, saved documents list, quiz history, settings and tutor conversations</li><li>Your credits, Silver, Gold, pass and game history</li></ul>
<h2>What we may keep</h2>
<p>Payment records and fraud-prevention data, for the period the law requires.</p>
<p>If you have an active paid plan, deleting your account does not refund it. Cancel it first if you do not want it to renew.</p>`);

module.exports = { privacy, deletion };
