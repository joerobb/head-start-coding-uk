# Head Start Coding website

Static site (HTML + Bootstrap + jQuery) deployed on Netlify from `main`. The pages have no build step: edit the HTML files directly.
The one exception is the Netlify Function in `netlify/functions/` (see Forms): `package.json` and `netlify.toml` exist only so Netlify installs and bundles its dependency (`@netlify/blobs`). Never add a build step or front-end dependencies to the pages.
Online coding lessons for children aged 8-16, so privacy and safeguarding matter. See `privacy-policy.html`.

## Adding a blog post

1. Copy `blog/_template.html` to `blog/YYYY/MM/your-post-slug.html`, replace every `{{PLACEHOLDER}}` and delete the template's header comment.
2. Images go in `img/blog-images/`. Add a `.webp` version beside each `.png`/`.jpg` and a 1200x675 `.webp` card image for listings and `og:image`.
3. `blog.html`: add a card at the top and a matching `blogPost` entry in its JSON-LD.
4. `index.html`: update "From Our Blog" so it shows the latest three posts.
5. `sitemap.xml`: add the clean URL (no `.html`).
6. `_redirects`: add `/blog/YYYY/MM/slug.html /blog/YYYY/MM/slug 301`.

## Privacy and cookies rules (UK GDPR / PECR). Every page must:

- Load `js/cookie-consent.js?v=N` (relative path) at the top of `<head>`, **before** the inline `gtag(...)` and Meta Pixel snippets. Google Analytics and the Meta Pixel are loaded by that script only after the visitor opts in.
- Never include the raw `<script async src="https://www.googletagmanager.com/gtag/js?...">` tag.
- Never include the Meta Pixel `<noscript><img src="https://www.facebook.com/tr?...">` fallback.
- Keep the footer links to the Privacy Policy and `<a href="#" data-cookie-settings>Cookie Settings</a>`.
- `/js/*` is cached for a year (`_headers`): after editing `js/cookie-consent.js`, bump `?v=N` on **every** page.
- Adding a new tracker or third-party tool: add it to `js/cookie-consent.js` (and bump `CONSENT_VERSION` to ask everyone again) **and** to the cookie table and supplier list in `privacy-policy.html`.

## Forms

### How submissions are sent

- **Hard rule: webhook URLs (Zapier or anything else) never appear in client-side code.** Not in HTML, not in `js/`, not in comments. A public hook URL gets abused as a spam relay (this happened in Dec 2026).
- Netlify Forms (`data-netlify="true"`) handles the contact forms. Everything else posts to `/.netlify/functions/form-submit` through `js/form-security.js` (`HSCForm.submit(formEl, formName, payload)`). The function checks the request and forwards a whitelisted payload to Zapier server-side, adding `verifiedBySecurityGate: true`.
- Forms using the function: `quiz` (quiz.html + `js/sign-up.js`), `quick-quiz` (`js/quick-quiz.js`; quick-quiz.html currently has no booking form, so this path is unused), `five-signs` (5-signs-landing.html) and `newsletter` (index.html).
- Each of those forms needs: `data-hsc-form` on the `<form>`, the hidden `website` honeypot input, and a `.turnstile-slot` div with `data-sitekey` (public Turnstile site key) and `data-action` set to the form name. The page loads `js/form-security.js?v=N`, which loads Turnstile only once someone starts using the form.
- The function's checks, in order: POST only, Origin/Referer in `ALLOWED_ORIGINS`, JSON under 8 KB, known `form`, empty honeypot, 3s to 2h on the form, Turnstile, email (syntax, role prefixes like `info@`/`admin@`, disposable domains, MX), names (1-60 chars, no `http`, `<` or `>`) and per-form fields, then rate limits (per IP 5/hour, 10/day) and a per-form circuit breaker (20/hour, 60/day) that stops forwarding and alerts `ALERT_WEBHOOK_URL` at most once an hour. Rate-limit data is in Netlify Blobs (store `form-gate`) keyed by a salted hash of the IP, never the raw IP.
- The quiz email's course description and calendar link are set in the function (`COURSES`, `CALENDAR_LINK`), not taken from the browser. Change them there.
- Adding a field to a form: add it to that form's whitelist in `buildPayload()` in `netlify/functions/form-submit.mjs`, or it is silently dropped. Keep consent field names and wording identical between the page and the function (the function rejects consent text it doesn't recognise).
- Responses: `200 {ok:true}`, `400 {ok:false,error:"invalid"}`, `429 {ok:false,error:"rate_limited"}`, `502` if Zapier or Turnstile fails. They never say which check failed. Rejections are logged as one JSON line (`event: form_rejected`, form, reason, IP, user agent) in the function log.

### Environment variables (Netlify > Site configuration > Environment variables)

| Variable | Purpose |
| --- | --- |
| `TURNSTILE_SECRET_KEY` | Cloudflare Turnstile secret (the site key is public and lives in the HTML) |
| `ZAPIER_HOOK_QUIZ`, `ZAPIER_HOOK_QUICK_QUIZ`, `ZAPIER_HOOK_FIVE_SIGNS`, `ZAPIER_HOOK_NEWSLETTER` | Zapier catch-hook URL for each form |
| `ZAPIER_GATE_SECRET` | Random secret sent to Zapier as `gateSecret`. Each Zap starts with a Filter step that only continues when `gateSecret` exactly matches it, so posts sent straight to a leaked hook URL are dropped |
| `ALERT_WEBHOOK_URL` | Where circuit-breaker alerts are POSTed (JSON with a `text` field) |
| `ALLOWED_ORIGINS` | Comma-separated origins; `*` matches within a host label, e.g. `https://headstartcoding.co.uk,https://www.headstartcoding.co.uk,https://deploy-preview-*--SITE.netlify.app,http://localhost:8888` |
| Optional: `RATE_LIMIT_IP_PER_HOUR` (5), `RATE_LIMIT_IP_PER_DAY` (10), `BREAKER_FORM_PER_HOUR` (20), `BREAKER_FORM_PER_DAY` (60) | Override the limits |
| Optional: `DISPOSABLE_EMAIL_DOMAINS` | Extra comma-separated domains to reject |
| Optional: `MX_CHECK_ON_DNS_ERROR` | `open` (default) lets a submission through if DNS times out; `closed` rejects it. Non-existent domains and "null MX" are always rejected |
| Optional: `IP_HASH_SALT` | Salt for the hashed IP keys in Blobs |

### Testing locally

- `npm install`, then `netlify dev` (Netlify CLI) serves the site and the function at http://localhost:8888 with Blobs available. Put the variables in a local `.env` (never commit it).
- For local Turnstile use Cloudflare's test keys: site key `1x00000000000000000000AA` and secret `1x0000000000000000000000000000000AA` always pass. Never commit the test site key into the HTML.
- After editing `js/form-security.js`, `js/sign-up.js` or `js/quick-quiz.js`, bump their `?v=N` on every page that loads them (`/js/*` is cached for a year).

### Consent and privacy

- No "accept the privacy policy" pop-ups or tick boxes. Show a short notice with a link to the Privacy Policy instead.
- Marketing emails need an **optional, unticked** opt-in checkbox. Send `marketingConsent` (true/false), the wording shown, the date and `privacyPolicyVersion` with the submission. Zapier must only add people to MailerLite marketing groups when `marketingConsent` is true.
- If the privacy policy changes, update its "Last updated" date and the `privacyPolicyVersion` value in the forms.
