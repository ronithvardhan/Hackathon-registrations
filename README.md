# Peaklyy's HackFest 2026: registration site

The public registration page for **Peaklyy's HackFest 2026**, a 24-hour hackathon by [Peaklyy](https://peaklyy.com).

- **`index.html`**: the whole website in one self-contained file. It has no build step, and everything is inline except Google Fonts and Razorpay Checkout.
- **`apps-script/Code.gs`**: the backend. It runs on Google Apps Script, bound to the registrations Google Sheet, and handles:
  - pricing, including Early Bird;
  - Razorpay orders and payment verification;
  - Sheet storage;
  - emails.
- **`apps-script/appsscript.json`**: the Apps Script manifest (time zone and web-app access).
- **`spot-registration.html`**: the ₹180 college-visit registration page at `/spot-registration`. It needs an access code.
- **`apps-script/SpotAdmin.html`**: the access-code dashboard, opened from the Sheet's **HackFest** menu.
- **`api/razorpay-webhook.mjs`**: a Vercel function that checks Razorpay's webhook signature, then tells Apps Script which order to re-check.
- **`docs/SPOT-REGISTRATION.md`**: spot registration setup, testing and daily use.
- **`docs/SETUP-PAYMENTS.md`**: step-by-step setup for Razorpay, the Sheet and going live.

## How it fits together
```
index.html (Vercel)        ──fetch──▶  Apps Script Web App (/exec)  ──▶  Google Sheet
        │                                   │
        └── Razorpay Checkout ◀── order ────┘──▶ Razorpay API (verify + reconcile every 10 min)
```

## Configuration
- **Website:** the `window.HACKATHON_CONFIG` block near the end of `index.html`. It holds:
  - `formEndpoint` (the Apps Script `/exec` URL);
  - `earlyBird` dates and `prices`;
  - event dates, venue, mentors, jury and sponsors.
- **Backend:** the `SETTINGS` block at the top of `apps-script/Code.gs`.
- **Secrets** go **only** in Apps Script → Project Settings → Script Properties: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `WEBHOOK_TOKEN` and `SPOT_CODE_SECRET` (created by `setup`). The webhook function has its own variables in Vercel. **Never commit them.** Nothing in this repo is secret. The `/exec` URL and the Razorpay Key ID are public by design.

## Deploy the site (Vercel)
The live site, hackathon.peaklyy.com, is deployed by Vercel from the `main` branch on every push. There is no build step. `vercel.json` maps `/spot-registration` to its page, and `api/` becomes a function automatically. GitHub Pages can't run the webhook function.

## Updating the backend
Changing `Code.gs` in the repo doesn't update Apps Script by itself. Paste the new code into the Apps Script editor, then go to **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy**. This keeps the same `/exec` URL. A brand-new deployment gives you a **new URL**, which then has to go into `formEndpoint`.

## Status
Payments have been tested against a simulated Razorpay and Sheet. They are **not production-ready** until real Razorpay keys are set, the test-mode checklist in `docs/SETUP-PAYMENTS.md` passes, and one live payment has been verified.
