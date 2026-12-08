# Peaklyy's HackFest 2026: registration site

The public registration page for **Peaklyy's HackFest 2026**, a 24-hour hackathon by [Peaklyy](https://peaklyy.com).

- **`index.html`**: the whole website in one self-contained file. It has no build step, and everything is inline except Google Fonts and Razorpay Checkout.
- **`apps-script/Code.gs`**: the backend. It runs on Google Apps Script, bound to the registrations Google Sheet, and handles:
  - pricing, including Early Bird;
  - Razorpay orders and payment verification;
  - Sheet storage;
  - emails.
- **`apps-script/appsscript.json`**: the Apps Script manifest (time zone and web-app access).
- **`docs/SETUP-PAYMENTS.md`**: step-by-step setup for Razorpay, the Sheet and going live.

## How it fits together
```
index.html (GitHub Pages)  ──fetch──▶  Apps Script Web App (/exec)  ──▶  Google Sheet
        │                                   │
        └── Razorpay Checkout ◀── order ────┘──▶ Razorpay API (verify + reconcile every 10 min)
```

## Configuration
- **Website:** the `window.HACKATHON_CONFIG` block near the end of `index.html`. It holds:
  - `formEndpoint` (the Apps Script `/exec` URL);
  - `earlyBird` dates and `prices`;
  - event dates, venue, mentors, jury and sponsors.
- **Backend:** the `SETTINGS` block at the top of `apps-script/Code.gs`.
- **Secrets** go **only** in Apps Script → Project Settings → Script Properties: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `WEBHOOK_TOKEN`. **Never commit them.** Nothing in this repo is secret. The `/exec` URL and the Razorpay Key ID are public by design.

## Deploy the site (GitHub Pages)
1. Push this repo to GitHub.
2. Go to **Settings → Pages → Build and deployment**. Set **Source** to *Deploy from a branch*, choose **Branch** `main`, folder `/ (root)`, and save.
3. The site goes live at `https://<user>.github.io/<repo>/`. To use your own domain, add it under **Pages → Custom domain**, then add a CNAME DNS record at your domain provider.

Netlify, Vercel and Cloudflare Pages also work: import the repo with no build command and use the repo root as the output directory.

## Updating the backend
Changing `Code.gs` in the repo doesn't update Apps Script by itself. Paste the new code into the Apps Script editor, then go to **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy**. This keeps the same `/exec` URL. A brand-new deployment gives you a **new URL**, which then has to go into `formEndpoint`.

## Status
Payments have been tested against a simulated Razorpay and Sheet. They are **not production-ready** until real Razorpay keys are set, the test-mode checklist in `docs/SETUP-PAYMENTS.md` passes, and one live payment has been verified.
