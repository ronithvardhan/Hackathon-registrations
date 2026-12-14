# Spot registration: setup, testing and daily use

Students at a college visit open **hackathon.peaklyy.com/spot-registration**, enter the day's access code, and pay **₹180 per person** (teams of 1 to 4 in one payment). You create and control the codes from the Google Sheet.

**Status:** tested against a simulated Razorpay and Google Sheet. **Not tested with real Razorpay yet.** Complete sections 1 to 4 before the first visit.

## 1. Update Apps Script (do this before publishing the website)
1. Open the registrations Sheet → **Extensions → Apps Script**.
2. Replace everything in `Code.gs` with the new version. Keep your own `NOTIFY_EMAILS` value.
3. Click **+ → HTML**, name the file exactly `SpotAdmin`, and replace its contents with `apps-script/SpotAdmin.html`.
4. In **Project Settings → Script Properties**, check that `WEBHOOK_TOKEN` exists. If not, add one: any long random text.
5. Choose **setup** in the function list and click **Run**. It is safe to run again: existing rows and columns are kept. It adds:
   - a **Spot Codes** tab;
   - five columns at the end of **Registrations**: Registration type, Fee per person (INR), Access code ID, Representative name, Visit college;
   - a `SPOT_CODE_SECRET` script property. **Never change or delete it**, or every existing code stops working.
6. **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy.** Don't use "New deployment": that changes the URL.
7. Open the `/exec` URL. It should show `"version":"2026-12-15.1"`.
8. Reload the Sheet. A **HackFest** menu appears next to Help.

## 2. Set up the payment webhook
Razorpay tells the website about each payment. The website checks Razorpay's signature, then asks Apps Script to look the order up. This confirms students who close the page after paying.

1. In **Vercel → your project → Settings → Environment Variables**, add these for Production:

   | Name | Value |
   |---|---|
   | `RAZORPAY_WEBHOOK_SECRET` | a long random text you make up |
   | `WEBHOOK_TOKEN` | the same value as in Apps Script |
   | `APPS_SCRIPT_URL` | your `/exec` URL |

2. Publish the website (push to GitHub `main`). Vercel reads new variables only on a new deployment.
3. In **Razorpay → Account & Settings → Webhooks → Add**:
   - **URL:** `https://hackathon.peaklyy.com/api/razorpay-webhook`
   - **Secret:** the same text as `RAZORPAY_WEBHOOK_SECRET`
   - **Events:** `payment.captured`, `payment.failed`, `order.paid`
   - If an older webhook points straight at `script.google.com`, delete it.

The webhook covers Early Bird payments too. If it ever fails, the existing job still re-checks unpaid orders every 10 minutes.

## 3. Test with Razorpay test mode
Your live Sheet uses live keys, so test on a copy:
1. In the Sheet, **File → Make a copy**. The script is copied too, but not its Script Properties.
2. In the copy's script, add your `rzp_test_…` keys, run **setup**, and make a new web app deployment (Execute as: Me, Access: Anyone).
3. On a separate GitHub branch, set `ENDPOINT` in `spot-registration.html` to the copy's `/exec` URL. Vercel gives that branch its own preview address.

Then check:
- [ ] Generate a code for today. It works on a phone, for two different students.
- [ ] Pay as 1 person (₹180) and as a team of 3 (₹540). Each row becomes **Paid / Confirmed** and the email arrives.
- [ ] Fail a payment, then retry. Only one row exists and it ends up Paid.
- [ ] Pay, then close the tab at once. The row is confirmed within 10 minutes.
- [ ] Revoke the code. It stops working straight away, even for a student already on the form.
- [ ] A code for tomorrow doesn't work today.

## 4. Go live
After publishing, make **one real ₹180 registration**. Check the row, the email, the dashboard and the Razorpay dashboard, where the webhook's delivery should show a 2xx response. Refund it if you like.

## On a visit day
- **Create a code:** Sheet → **HackFest → Spot registration** → enter the college, representative and date → **Generate code** → **Copy code**.
- **When it works:** from 12:00 AM until 11:59 PM IST on its date. There is no limit on registrations.
- **Stop it:** **Deactivate** can be undone. **Revoke** is permanent.
- **From a phone:** Sheet menus work only on a computer. In the Google Sheets app, open **Spot Codes** and change the **Status** cell to `Revoked`.
- **Students already at the payment step** when a code ends or is revoked can still finish paying. Nobody new can start.

### What the dashboard counts
- **Spot registrations:** every spot registration except cancelled, refunded and replaced ones.
- **Successful, and revenue:** only payments verified with Razorpay. Revenue is before Razorpay's fees.
- **Pending:** saved but not paid, including failed attempts.

## Limits to know about
- **Emails:** a free Gmail account sends about 100 a day and Google Workspace about 1,500. Each spot registration sends one email per member. When the limit is reached, payments still confirm and the row's **Notes** says the email wasn't sent. Send it the next day by running `resendConfirmation("HF26-S0012")` from the script editor.
- **Crowds:** registrations are saved one at a time, so a whole hall submitting in the same minute will queue. The page waits and retries by itself.
- **Wrong codes:** a device is blocked for 10 minutes after 10 wrong codes. If everyone together enters 200 wrong codes in a minute, checking pauses until the next minute. Apps Script can't see IP addresses, so blocking by IP isn't possible.
- **Access to the dashboard:** anyone with **edit** access to the Sheet can create and revoke codes. Share the Sheet as view-only with everyone else.

## Changing the fee
Change `SPOT.FEE` in `Code.gs` **and** `FEE` plus the ₹180 text in `spot-registration.html`. If they differ, the page refuses to take payment.

## For developers
- `node --test` runs the tests. `node tests/dev-server.mjs` runs the whole flow locally with a fake Sheet and Razorpay.
- **Actions** (POST to `/exec`): `spot_verify` checks a code; `spot_register` checks it again, saves the row and creates the order. Payment then uses the existing `verify`, `status` and `payment_failed`.
- **Code storage:** the Sheet holds a keyed hash and a random nonce, never the code. The code is derived from the nonce and `SPOT_CODE_SECRET`, so the dashboard can show it again.
