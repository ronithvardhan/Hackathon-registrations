/**
 * Razorpay webhook receiver (Vercel Function): POST /api/razorpay-webhook
 *
 * Apps Script can't read request headers, so it can't check Razorpay's signature itself. This function does:
 *   1. check X-Razorpay-Signature against the raw body;
 *   2. pass ONLY the order ID on to Apps Script, which looks the order up with Razorpay's API before confirming anything.
 * Repeated deliveries are harmless: Apps Script ignores orders that are already paid.
 *
 * Environment variables (Vercel → Project → Settings → Environment Variables):
 *   RAZORPAY_WEBHOOK_SECRET   the secret typed into Razorpay → Webhooks
 *   APPS_SCRIPT_URL           the Apps Script /exec URL (same as formEndpoint)
 *   WEBHOOK_TOKEN             same value as WEBHOOK_TOKEN in Apps Script's Script Properties
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const WAIT_MS = 4000;                                     // Razorpay gives up after 5 seconds

const reply = (status, message) => Response.json({ message }, { status });

export function signatureOk(rawBody, signature, secret) {
  const want = createHmac("sha256", secret).update(rawBody).digest();
  const got = Buffer.from(/^[0-9a-f]{64}$/i.test(signature || "") ? signature : "", "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function POST(request) {
  const { RAZORPAY_WEBHOOK_SECRET: secret, APPS_SCRIPT_URL: url, WEBHOOK_TOKEN: token } = process.env;
  if (!secret || !url || !token) {
    console.error("Webhook is missing environment variables.");
    return reply(500, "Not configured");
  }
  const raw = Buffer.from(await request.arrayBuffer());
  if (!signatureOk(raw, request.headers.get("x-razorpay-signature"), secret)) return reply(401, "Invalid signature");

  let payload;
  try { payload = JSON.parse(raw.toString("utf8")).payload; } catch { return reply(400, "Invalid body"); }
  const orderId = payload?.payment?.entity?.order_id || payload?.order?.entity?.id || "";
  if (!/^order_[A-Za-z0-9]+$/.test(orderId)) return reply(200, "Ignored");

  const forward = fetch(`${url}?action=webhook&token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ payload: { payment: { entity: { order_id: orderId } } } })
  }).then(r => r.json()).then(j => j.ok === true, err => { console.error("Apps Script call failed:", err.message); return false; });

  let timer;
  const slow = new Promise(resolve => { timer = setTimeout(resolve, WAIT_MS, "slow"); });
  const result = await Promise.race([forward, slow]);
  clearTimeout(timer);
  // Slow: Apps Script already has the request and finishes on its own; its 10-minute job covers the rare miss.
  if (result === "slow") return reply(202, "Accepted");
  return result ? reply(200, "Processed") : reply(503, "Try again");   // Razorpay retries anything that isn't 2xx
}
