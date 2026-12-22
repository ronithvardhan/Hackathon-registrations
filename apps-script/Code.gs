/**
 * Peaklyy's HackFest 2026 — registration + Razorpay payments + Google Sheets backend
 * ==================================================================================
 * Runs as a Google Apps Script Web App bound to your Google Sheet.
 *
 * SECRETS ARE NOT IN THIS FILE. Put them in Project Settings → Script Properties:
 *   RAZORPAY_KEY_ID       rzp_test_xxx (testing) or rzp_live_xxx (live)      ← from Razorpay Dashboard → API Keys
 *   RAZORPAY_KEY_SECRET   the matching secret                                 ← NEVER put this in the website
 *   WEBHOOK_TOKEN         any long random string you make up (shared with the website's webhook function)
 *   SPOT_CODE_SECRET      created automatically by setup(). Never change or delete it: every spot access code depends on it
 *
 * Payment flow (nothing is "Confirmed" until Razorpay says the money is captured):
 *   1. action=register → validate, price from PRICE_TABLE (server-side), save row as "Pending payment",
 *      create a Razorpay Order for that exact amount, return order id + amount.
 *   2. Browser opens Razorpay Checkout with that order. The amount cannot be changed by the user.
 *   3. action=verify  → check HMAC signature (order_id|payment_id) with the key secret AND fetch the
 *      payment from Razorpay's API: order, amount, currency and status must all match. Capture if
 *      only authorized. Only then: Payment status "Paid", Registration status "Confirmed".
 *   4. reconcilePending (time trigger, every 10 min) + optional webhook: re-check unpaid orders with
 *      Razorpay's API, so people who paid and closed the tab still get confirmed.
 *      (Apps Script can't read webhook headers, so webhook bodies are never trusted: they only
 *       trigger a fresh API lookup of the order.)
 *
 * Retries reuse the same Razorpay order → one registration can never be paid twice.
 */

/* ============================ CONFIGURATION ============================ */
const SCRIPT_VERSION = "2026-12-15.1";   // shown on the /exec health check, so you can see which copy is deployed
const SETTINGS = {
  EVENT_NAME: "Peaklyy's HackFest 2026",
  SHEET_ID: "",                        // empty = the sheet this script is bound to
  CURRENCY: "INR",
  CHECKOUT_NAME: "Peaklyy",            // business name shown in Razorpay Checkout
  CHECKOUT_DESCRIPTION: "Peaklyy's HackFest 2026 registration",
  SEND_EMAILS: true,                   // acknowledgement + confirmation emails to the lead participant
  WHATSAPP_CHANNEL: "https://whatsapp.com/channel/0029VbDNpjV84Om8HvHpeT30",   // linked in the confirmation email
  NOTIFY_EMAILS: "",                   // set this in your Apps Script copy only, not on GitHub: organiser alert emails, comma-separated
  REPLY_TO: "core@peaklyy.com",                        // [REPLY-TO EMAIL] e.g. "hackfest@peaklyy.com"
  CONTACT_EMAIL: "core@peaklyy.com",                   // shown in participant emails for help, e.g. "hackfest@peaklyy.com"
  REGISTRATION_OPEN: true,
  // Early Bird runs through the end of 31 Dec 2026 (IST). Keep in sync with earlyBird in the website config.
  EARLY_BIRD_START: "2026-12-09T00:00:00+05:30",   // registrations open (live keys can't register before this)
  EARLY_BIRD_END:   "2027-01-01T00:00:00+05:30",   // Early Bird prices stop here (the end of 31 Dec)
  MAX_PARTICIPANTS: 0,                 // 0 = no cap; counts PEOPLE in confirmed + pending registrations
  PENDING_HOLD_HOURS: 48,              // unpaid registrations older than this stop holding seats and stop reconciling
  RECONCILE_DAYS: 7                    // how far back the reconciliation job looks
};

// Exact prices from the website. The server is the only place an amount is decided.
// Early Bird applies automatically during the window above; after it, Regular prices apply.
const PRICE_TABLE = {
  solo:   { label: "Individual", size: 1, earlyBird: 249, regular: 299 },
  team_3: { label: "Team of 3",  size: 3, earlyBird: 699, regular: 849 },
  team_4: { label: "Team of 4",  size: 4, earlyBird: 899, regular: 1099 }
};
const PLAN_GROUP = { early_bird: "solo", regular: "solo", solo: "solo", team_3: "team_3", team_4: "team_4" };

// Spot registration (college visits): a flat fee per person, unlocked only by a valid access code. See SPOT REGISTRATION below.
const SPOT = {
  FEE: 180,                            // ₹ per person
  MAX_TEAM: 4,
  LABEL: "Spot Registration",          // first part of the "Plan" column for spot rows
  TYPE: "SPOT",                        // "Registration type" column
  EXPIRES_AT: "23:59:00",              // IST, on the code's activation date
  DEVICE_FAILS: 10,                    // wrong codes allowed per device in 10 minutes
  GLOBAL_FAILS: 200                    // wrong codes allowed per minute from everyone together
};

/** Price for a plan right now: { group, size, phase, label, amountInr }. Null for an unknown plan. */
function priceFor_(planKey, when) {
  const g = PLAN_GROUP[planKey]; if (!g) return null;
  const t = (when || new Date()).getTime(), end = Date.parse(SETTINGS.EARLY_BIRD_END);
  const phase = (!isNaN(end) && t < end) ? "earlyBird" : "regular";
  const row = PRICE_TABLE[g];
  return { group: g, size: row.size, phase: phase, label: row.label + " · " + (phase === "earlyBird" ? "Early Bird" : "Regular"), amountInr: row[phase] };
}
function groupOfLabel_(label) { const pre = String(label).split(" · ")[0]; return Object.keys(PRICE_TABLE).find(k => PRICE_TABLE[k].label === pre) || ""; }
function clientPlanKey_(label) { if (String(label).indexOf(SPOT.LABEL) === 0) return "spot"; const g = groupOfLabel_(label); return g === "solo" ? (/Early Bird/.test(label) ? "early_bird" : "regular") : g; }
function liveKeys_() { return secret_("RAZORPAY_KEY_ID").indexOf("rzp_live_") === 0; }

const REG = "Registrations", PARTNERS = "Partners";
const RS = { PENDING: "Pending payment", CONFIRMED: "Confirmed", SUPERSEDED: "Superseded", CANCELLED: "Cancelled", REVIEW: "Needs review" };
const PS = { CREATED: "Pending", ATTEMPTED: "Attempted", FAILED: "Failed", PAID: "Paid", REFUNDED: "Refunded" };
const MEMBER_FIELDS = ["Name", "Email", "Phone", "College", "Year", "Skill", "City", "Link"];
const REG_HEADERS = [
  "Registration ID", "Registered at", "Registration status", "Payment status", "Plan", "Amount (INR)",
  "Razorpay order ID", "Payment transaction ID", "Payment method", "Paid at", "Last payment error", "Payment attempts",
  "Team name", "Mode", "Team size",
  ...[1, 2, 3, 4].flatMap(i => MEMBER_FIELDS.map(f => (i === 1 ? "Lead " : "Member " + i + " ") + f)),
  "Heard from", "Referral code", "Problem interest", "Fee waiver interest", "Consents",
  "UTM source", "UTM medium", "UTM campaign", "UTM content", "Page", "Updated at", "Notes", "Team number",
  "Registration type", "Fee per person (INR)", "Access code ID", "Representative name", "Visit college"
];
const PARTNER_HEADERS = ["Enquiry ID", "Received at", "Status", "Interests", "Organisation", "Website", "Contact name", "Designation",
  "Email", "Phone", "City", "Budget", "Message", "Consents", "UTM source", "UTM medium", "UTM campaign", "Page", "Notes"];

/* ============================ ENTRY POINTS ============================ */
function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.action === "status") return json_(withLock_(() => statusFor_(p.id, p.email)));
  // version, mode and dates are public facts (prices and dates are on the website); they let you check which copy is deployed.
  return json_({ ok: true, service: SETTINGS.EVENT_NAME, version: SCRIPT_VERSION, payments: !!secret_("RAZORPAY_KEY_ID"),
    mode: liveKeys_() ? "live" : "test", opens: SETTINGS.EARLY_BIRD_START, earlyBirdEnds: SETTINGS.EARLY_BIRD_END });
}

function doPost(e) {
  const p = (e && e.parameter) || {};
  if (p.action === "webhook") return json_(handleWebhook_(p, e));
  let d;
  try { d = JSON.parse((e && e.postData && e.postData.contents) || "{}"); } catch (err) { return json_({ ok: false, error: "Invalid request." }); }
  if (d.website) return json_({ ok: true, id: "OK" });                  // honeypot
  if (JSON.stringify(d).length > 20000) return json_({ ok: false, error: "That submission is too large." });
  try {
    switch (d.action || d.type) {
      case "register": case "registration": return json_(withLock_(() => register_(d)));
      case "spot_verify": return json_(spotVerify_(d));                     // read-only, so no lock: a whole classroom can do this at once
      case "spot_register": return json_(withLock_(() => spotRegister_(d)));
      case "verify": return json_(withLock_(() => verify_(d)));
      case "payment_failed": return json_(withLock_(() => recordFailure_(d)));
      case "status": return json_(withLock_(() => statusFor_(d.id, d.email)));
      case "partner": return json_(withLock_(() => partner_(d)));
      default: return json_({ ok: false, error: "Unknown request." });
    }
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: err.userMessage || "Something went wrong on our side. Please try again in a minute." });
  }
}

/* ============================ REGISTRATION ============================ */
/** spot is null for normal registrations. spotRegister_ passes the access code it has just validated; nothing the browser sends can set it. */
function register_(d, spot) {
  if (!SETTINGS.REGISTRATION_OPEN) return { ok: false, error: "Registrations are closed right now." };
  if (!secret_("RAZORPAY_KEY_ID") || !secret_("RAZORPAY_KEY_SECRET")) return { ok: false, error: "Payments aren't set up yet. Please try again soon." };
  const plan = spot ? spotPlan_(Array.isArray(d.members) ? d.members.length : 0) : priceFor_(d.plan);
  if (!plan) return { ok: false, error: "Please choose a valid pass." };
  const opens = Date.parse(SETTINGS.EARLY_BIRD_START);
  if (!spot && liveKeys_() && !isNaN(opens) && Date.now() < opens) return { ok: false, error: "Registrations open on " + fmt_(new Date(opens)) + " IST. See you then!" };
  if (["offline", "remote"].indexOf(d.mode) < 0) return { ok: false, error: "Please choose offline or remote participation." };
  const members = Array.isArray(d.members) ? d.members : [];
  if (members.length !== plan.size) return { ok: false, error: "The number of members doesn't match the pass you chose." };
  const teamName = clean_(d.teamName, 60);
  if (plan.size > 1 && !teamName) return { ok: false, error: "Please give your team a name." };
  if (!d.consents || !d.consents.terms || !d.consents.privacy || !d.consents.payment) return { ok: false, error: "Please accept the terms, privacy policy and payment note." };
  const v = validateMembers_(members);
  if (v) return { ok: false, error: v };

  // Idempotency: the same form session submitting twice gets the same registration back.
  const idem = clean_(d.idempotencyKey, 64);
  const cache = CacheService.getScriptCache();
  const sh = sheet_(REG, REG_HEADERS);
  const t = table_(sh);
  if (idem) {
    const prevId = cache.get("idem_" + idem);
    if (prevId) { const r = t.find("Registration ID", prevId); if (r) return resumePayload_(t, r); }
  }

  const lead = members[0];
  const now = new Date();
  const holdMs = SETTINGS.PENDING_HOLD_HOURS * 3600e3;
  for (const r of t.rows()) {
    const st = r.get("Registration status");
    if ([RS.SUPERSEDED, RS.CANCELLED].indexOf(st) >= 0) continue;
    const emails = t.memberEmails(r);
    const clash = members.find(m => emails.indexOf(m.email) >= 0);
    if (!clash) continue;
    if (st === RS.CONFIRMED || r.get("Payment status") === PS.PAID) {
      return { ok: false, error: clash.email + " is already registered and paid (" + r.get("Registration ID") + "). Email us if you need to change a registration." };
    }
    if (st === RS.PENDING) {
      // Before replacing an unpaid registration, make sure it wasn't actually paid in the meantime.
      const res = reconcileRow_(t, r);
      if (res === "paid") return { ok: false, error: clash.email + " is already registered and paid (" + r.get("Registration ID") + ")." };
      const sameLead = String(r.get("Lead Email")).toLowerCase() === lead.email;
      const samePass = spot ? spotSameDetails_(r, spot, members, teamName) : groupOfLabel_(r.get("Plan")) === plan.group;
      if (sameLead && samePass && now - new Date(r.get("Registered at")) < holdMs) {
        return resumePayload_(t, r);                                          // safe retry: same order, no duplicate
      }
      if (sameLead) { r.set("Registration status", RS.SUPERSEDED); r.set("Notes", appendNote_(r.get("Notes"), "Superseded by a new registration " + fmt_(now))); r.set("Updated at", now); continue; }
      if (now - new Date(r.get("Registered at")) < holdMs) {
        return { ok: false, error: clash.email + " is part of another registration that is waiting for payment (" + r.get("Registration ID") + "). Ask that team lead to complete or cancel it, or email us." };
      }
    }
  }
  if (SETTINGS.MAX_PARTICIPANTS > 0 && seatsHeld_(t) + members.length > SETTINGS.MAX_PARTICIPANTS) {
    return { ok: false, error: "Sorry, all seats are taken right now. Email us to join the waitlist." };
  }

  const id = nextId_(spot ? "HF26-S" : "HF26-", sh);
  const u = d.utm || {};
  const rec = {
    "Registration ID": id, "Registered at": now, "Registration status": RS.PENDING, "Payment status": PS.CREATED,
    "Plan": plan.label, "Amount (INR)": plan.amountInr, "Payment attempts": 0,
    "Team name": plan.size > 1 ? teamName : "", "Mode": d.mode === "remote" ? "Remote" : "Offline", "Team size": plan.size,
    "Heard from": clean_(d.heardFrom, 40), "Referral code": clean_(d.referralCode, 40), "Problem interest": clean_(d.interest, 400),
    "Fee waiver interest": d.waiverInterest ? "Yes" : "No", "Consents": "Terms ✓ · Privacy ✓ · Payment note ✓",
    "UTM source": clean_(u.utm_source, 80), "UTM medium": clean_(u.utm_medium, 80), "UTM campaign": clean_(u.utm_campaign, 80),
    "UTM content": clean_(u.utm_content || u.ref, 80), "Page": clean_(d.page, 200), "Updated at": now,
    "Registration type": spot ? SPOT.TYPE : plan.phase === "earlyBird" ? "EARLY BIRD" : "REGULAR"
  };
  if (spot) Object.assign(rec, { "Fee per person (INR)": SPOT.FEE, "Access code ID": spot.id, "Representative name": spot.rep, "Visit college": spot.college });
  members.forEach((m, i) => {
    const pre = i === 0 ? "Lead " : "Member " + (i + 1) + " ";
    [["Name", m.name], ["Email", m.email], ["Phone", m.phone], ["College", m.college], ["Year", m.year], ["Skill", m.skill], ["City", m.city], ["Link", m.link]]
      .forEach(([k, val]) => rec[pre + k] = k === "Phone" ? "'" + val : val);
  });
  const r = t.append(rec);                                                   // saved BEFORE payment, as "Pending payment"

  let order;
  try {
    order = rzp_("post", "/orders", { amount: plan.amountInr * 100, currency: SETTINGS.CURRENCY, receipt: id,
      notes: { registration_id: id, plan: spot ? "spot" : d.plan, phase: plan.phase, lead_email: lead.email } });
  } catch (err) {
    r.set("Last payment error", "Order creation failed: " + String(err.message).slice(0, 180)); r.set("Updated at", new Date());
    const e = new Error(err.message); e.userMessage = "We saved your details (" + id + ") but couldn't start the payment. Please try again in a minute."; throw e;
  }
  if (order.amount !== plan.amountInr * 100 || order.currency !== SETTINGS.CURRENCY) throw new Error("Order amount mismatch");
  r.set("Razorpay order ID", order.id);
  if (idem) cache.put("idem_" + idem, id, 21600);
  if (spot) return resumePayload_(t, r);                                     // no "please pay" or organiser email: students pay on the spot, and visits would use up the daily email limit
  if (SETTINGS.SEND_EMAILS) safe_(() => mail_(lead.email, SETTINGS.EVENT_NAME + " · complete your payment (" + id + ")",
    "Hi " + first_(lead.name) + ",\n\nWe've saved your registration for " + SETTINGS.EVENT_NAME + ".\n\nReference: " + id + "\nPass: " + plan.label +
    "\nAmount: ₹" + plan.amountInr.toLocaleString("en-IN") + "\n\nYour seat is NOT confirmed until your payment is completed and verified. " +
    "If you closed the payment window, register again with the same lead email and pass to resume the same payment — you won't be charged twice.\n\n" + sign_()));
  notify_("[HackFest] New registration " + id + " · " + plan.label + " · pending payment",
    id + "\n" + plan.label + " · ₹" + plan.amountInr + "\nLead: " + lead.name + " <" + lead.email + "> " + lead.phone + "\nCollege: " + lead.college);
  return resumePayload_(t, r);
}

function resumePayload_(t, r) {
  // The amount is fixed when the registration is created: an Early Bird registration keeps its Early Bird order.
  const planKey = clientPlanKey_(r.get("Plan")), amount = Number(r.get("Amount (INR)"));
  if (r.get("Payment status") === PS.PAID) return { ok: true, id: r.get("Registration ID"), status: "paid", paymentId: r.get("Payment transaction ID"), amount: amount };
  if (!r.get("Razorpay order ID")) {
    if (isSpot_(r) && !spotUsable_(r.get("Access code ID"))) return { ok: false, error: "The access code for this registration is no longer active, so a new payment can't be started." };
    const order = rzp_("post", "/orders", { amount: amount * 100, currency: SETTINGS.CURRENCY, receipt: r.get("Registration ID"), notes: { registration_id: r.get("Registration ID"), plan: planKey } });
    r.set("Razorpay order ID", order.id);
  }
  return {
    ok: true, id: r.get("Registration ID"), status: "pending", plan: planKey, planLabel: r.get("Plan"),
    phase: isSpot_(r) ? "spot" : /Early Bird/.test(r.get("Plan")) ? "earlyBird" : "regular", amount: amount, amountPaise: amount * 100, currency: SETTINGS.CURRENCY, orderId: r.get("Razorpay order ID"),
    keyId: secret_("RAZORPAY_KEY_ID"), checkout: { name: SETTINGS.CHECKOUT_NAME, description: SETTINGS.CHECKOUT_DESCRIPTION },
    prefill: { name: r.get("Lead Name"), email: r.get("Lead Email"), contact: String(r.get("Lead Phone")).replace(/^'/, "") }
  };
}

/* ============================ PAYMENT VERIFICATION ============================ */
function verify_(d) {
  const t = table_(sheet_(REG, REG_HEADERS));
  const r = t.find("Registration ID", clean_(d.id, 20));
  if (!r) return { ok: false, error: "We couldn't find that registration." };
  const orderId = clean_(d.razorpay_order_id, 40), paymentId = clean_(d.razorpay_payment_id, 40), sig = clean_(d.razorpay_signature, 128);
  if (r.get("Payment status") === PS.PAID && orderId && orderId === r.get("Razorpay order ID")) return paidPayload_(r);   // a repeated confirmation changes nothing
  if (!orderId || orderId !== r.get("Razorpay order ID")) return { ok: false, error: "This payment doesn't belong to this registration." };
  if (!paymentId || !sig || !safeEqual_(hmacHex_(orderId + "|" + paymentId, secret_("RAZORPAY_KEY_SECRET")), sig)) {
    r.set("Last payment error", "Signature check failed " + fmt_(new Date())); r.set("Updated at", new Date());
    return { ok: false, error: "We couldn't verify this payment. If money was deducted, it will be confirmed automatically within 15 minutes, or refunded by Razorpay." };
  }
  const payment = rzp_("get", "/payments/" + encodeURIComponent(paymentId));
  const res = applyPayment_(r, payment);
  if (res === "paid") return paidPayload_(r);
  if (res === "pending") return { ok: true, id: r.get("Registration ID"), status: "processing", message: "Your payment is being processed by the bank. We'll confirm it automatically within 15 minutes." };
  return { ok: true, id: r.get("Registration ID"), status: "failed", message: "This payment didn't go through. You can retry safely." };
}

/** Applies a Razorpay payment object (always fetched from the API) to a row. Returns paid | pending | failed. */
function applyPayment_(r, p) {
  const expected = Number(r.get("Amount (INR)")) * 100;
  if (!p || p.order_id !== r.get("Razorpay order ID")) { r.set("Last payment error", "Payment/order mismatch " + (p && p.id)); return "failed"; }
  if (p.amount !== expected || p.currency !== SETTINGS.CURRENCY) {
    r.set("Registration status", RS.REVIEW); r.set("Last payment error", "Amount mismatch: got " + p.amount + " " + p.currency + ", expected " + expected);
    notify_("[HackFest] AMOUNT MISMATCH " + r.get("Registration ID"), JSON.stringify({ id: p.id, amount: p.amount, currency: p.currency }));
    return "failed";
  }
  if (p.status === "authorized") {                                          // only if auto-capture is off in Razorpay
    p = rzp_("post", "/payments/" + encodeURIComponent(p.id) + "/capture", { amount: expected, currency: SETTINGS.CURRENCY });
  }
  r.set("Updated at", new Date());
  if (p.status === "captured") {
    const wasSuperseded = r.get("Registration status") === RS.SUPERSEDED || r.get("Registration status") === RS.CANCELLED;
    r.set("Payment status", PS.PAID); r.set("Payment transaction ID", p.id); r.set("Payment method", clean_(p.method, 30));
    r.set("Paid at", new Date((p.created_at || Date.now() / 1000) * 1000)); r.set("Last payment error", "");
    r.set("Registration status", wasSuperseded ? RS.REVIEW : RS.CONFIRMED);
    if (wasSuperseded) {
      r.set("Notes", appendNote_(r.get("Notes"), "Paid after being superseded — check for a duplicate and refund one."));
      notify_("[HackFest] Paid superseded registration " + r.get("Registration ID"), "Payment " + p.id + " arrived for a superseded registration. Check for duplicates and refund if needed.");
    } else {
      if (!r.get("Team number")) r.set("Team number", nextTeamNo_());   // #1, #2, … in the order teams are confirmed
      if (isSpot_(r)) spotConfirmEmail_(r, p.id);
      else confirmEmail_(r, p.id);
      if (!isSpot_(r)) notify_("[HackFest] PAID " + r.get("Registration ID") + " · ₹" + p.amount / 100, r.get("Plan") + " · " + r.get("Lead Name") + " <" + r.get("Lead Email") + ">\nPayment " + p.id + " (" + p.method + ")");
    }
    return "paid";
  }
  if (p.status === "refunded") { r.set("Payment status", PS.REFUNDED); r.set("Payment transaction ID", p.id); return "failed"; }
  if (p.status === "failed") {
    r.set("Payment status", PS.FAILED); r.set("Last payment error", clean_((p.error_description || "Payment failed") + " " + fmt_(new Date()), 200));
    return "failed";
  }
  r.set("Payment status", PS.ATTEMPTED);                                    // created / authorized-but-not-captured
  return "pending";
}

function paidPayload_(r) {
  return { ok: true, id: r.get("Registration ID"), status: "paid", registrationStatus: r.get("Registration status"),
    paymentId: r.get("Payment transaction ID"), amount: Number(r.get("Amount (INR)")), plan: r.get("Plan"),
    teamNumber: Number(r.get("Team number")) || null, teamName: r.get("Team name") || "" };
}

function recordFailure_(d) {
  const t = table_(sheet_(REG, REG_HEADERS));
  const r = t.find("Registration ID", clean_(d.id, 20));
  if (!r || r.get("Payment status") === PS.PAID) return { ok: true };
  if (clean_(d.razorpay_order_id, 40) !== r.get("Razorpay order ID")) return { ok: true };
  // Browser reports are informational only; the status itself comes from Razorpay's API.
  r.set("Payment attempts", (Number(r.get("Payment attempts")) || 0) + 1);
  r.set("Last payment error", clean_((d.reason || "Payment failed") + " " + fmt_(new Date()), 200));
  if (r.get("Payment status") === PS.CREATED) r.set("Payment status", PS.ATTEMPTED);
  r.set("Updated at", new Date());
  return { ok: true };
}

function statusFor_(id, email) {
  const t = table_(sheet_(REG, REG_HEADERS));
  const r = t.find("Registration ID", clean_(id, 20));
  if (!r || String(r.get("Lead Email")).toLowerCase() !== String(email || "").toLowerCase().trim()) return { ok: false, error: "No registration found for that ID and lead email." };
  if (r.get("Payment status") !== PS.PAID && r.get("Razorpay order ID")) reconcileRow_(t, r);
  if (r.get("Payment status") === PS.PAID) return paidPayload_(r);
  return Object.assign(resumePayload_(t, r), { paymentStatus: r.get("Payment status"), registrationStatus: r.get("Registration status"), lastError: String(r.get("Last payment error") || "").replace(/\s(\d{2} \w{3} \d{4}|\d{4}-\d{2}-\d{2}T).*$/, "") });
}

/* ============================ RECONCILIATION & WEBHOOK ============================ */
/** Time-driven (every 10 min, installed by setup). Confirms paid orders whose browser never reported back. */
function reconcilePending() {
  // Razorpay is asked WITHOUT holding the lock, so this job never blocks people who are registering.
  const cutoff = Date.now() - SETTINGS.RECONCILE_DAYS * 864e5;
  const due = table_(sheet_(REG, REG_HEADERS)).rows()
    .filter(r => r.get("Payment status") !== PS.PAID && r.get("Payment status") !== PS.REFUNDED && r.get("Razorpay order ID") && new Date(r.get("Registered at")).getTime() >= cutoff)
    .map(r => ({ orderId: r.get("Razorpay order ID"), status: r.get("Payment status") }))
    .reverse();
  // Max 60 per run: always the 30 newest, plus the next 30 older ones in turn, so nobody is skipped forever.
  const older = due.slice(30), props = PropertiesService.getScriptProperties();
  let batch = due.slice(0, 30);
  if (older.length) {
    const start = (Number(props.getProperty("reconcile_cursor")) || 0) % older.length;
    batch = batch.concat(older.slice(start).concat(older.slice(0, start)).slice(0, 30));
    props.setProperty("reconcile_cursor", String(start + 30));
  }
  batch.forEach(o => safe_(() => {
    const items = (rzp_("get", "/orders/" + encodeURIComponent(o.orderId) + "/payments") || {}).items || [];
    const money = items.some(p => p.status === "captured" || p.status === "authorized");
    if (!money && (!items.length || o.status === PS.FAILED)) return;          // nothing new to record
    withLock_(() => {
      const t = table_(sheet_(REG, REG_HEADERS)), r = t.find("Razorpay order ID", o.orderId);
      if (r && r.get("Payment status") !== PS.PAID) reconcileRow_(t, r);
    });
  }));
}

function reconcileRow_(t, r) {
  const orderId = r.get("Razorpay order ID");
  if (!orderId) return "none";
  const list = rzp_("get", "/orders/" + encodeURIComponent(orderId) + "/payments");
  const items = (list && list.items) || [];
  const best = items.find(p => p.status === "captured") || items.find(p => p.status === "authorized") || items[0];
  if (!best) return "none";
  return applyPayment_(r, best);
}

/** Razorpay webhook → the website's /api/razorpay-webhook (checks Razorpay's signature) → <web app URL>?action=webhook&token=WEBHOOK_TOKEN. Body is never trusted: only used to know which order to re-check via the API. */
function handleWebhook_(p, e) {
  if (!secret_("WEBHOOK_TOKEN") || !safeEqual_(p.token, secret_("WEBHOOK_TOKEN"))) return { ok: false };
  let orderId = "";
  try {
    const b = JSON.parse(e.postData.contents);
    const pe = b && b.payload && ((b.payload.payment && b.payload.payment.entity) || (b.payload.order && b.payload.order.entity));
    orderId = pe && (pe.order_id || pe.id) || "";
  } catch (err) { return { ok: true }; }
  if (!/^order_[A-Za-z0-9]+$/.test(orderId)) return { ok: true };
  return withLock_(() => {                                                   // ok: false when the sheet is busy, so the sender knows to retry
    const t = table_(sheet_(REG, REG_HEADERS));
    const r = t.find("Razorpay order ID", orderId);
    if (r && r.get("Payment status") !== PS.PAID) reconcileRow_(t, r);
    return { ok: true };
  });
}

/* ============================ SPOT REGISTRATION ============================ */
/* One access code = one college visit, one day, any number of registrations.
 * The sheet never holds the code itself, only a keyed hash of it and a random nonce. The code is HMAC(SPOT_CODE_SECRET, nonce),
 * so it can't be guessed from the sheet, but the dashboard can work it out again to show and copy it. */
const CODES = "Spot Codes";
const CS = { ACTIVE: "Active", INACTIVE: "Inactive", REVOKED: "Revoked" };
const CODE_HEADERS = ["Access code ID", "College name", "Representative name", "Activation date", "Status", "Created at", "Updated at", "Code hash", "Code nonce"];
const CODE_CHARS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";                       // 32 characters, without the look-alikes 0/O and 1/I

/** "phf 7k2m-9qxt" → "PHF7K2M9QXT". Empty if it can't be a code. */
function spotNormalize_(code) {
  let c = String(code == null ? "" : code).slice(0, 40).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (c.length === 8) c = "PHF" + c;
  return new RegExp("^PHF[" + CODE_CHARS + "]{8}$").test(c) ? c : "";
}
function spotSecret_(create) {
  const s = secret_("SPOT_CODE_SECRET");
  if (s || !create) return s;
  const fresh = [1, 2, 3].map(() => Utilities.getUuid().replace(/-/g, "")).join("");
  PropertiesService.getScriptProperties().setProperty("SPOT_CODE_SECRET", fresh);
  return fresh;
}
function spotCodeFrom_(nonce) {
  const b = Utilities.computeHmacSha256Signature("code|" + nonce, spotSecret_());
  const c = b.slice(0, 8).map(x => CODE_CHARS[x & 31]).join("");
  return "PHF-" + c.slice(0, 4) + "-" + c.slice(4);
}
function spotHash_(normalized) { return "h:" + hmacHex_("lookup|" + normalized, spotSecret_()); }

/** All codes, read without creating the tab. Dates come back as "yyyy-MM-dd" even if someone retyped the cell by hand. */
function spotCodes_() {
  const ss = ss_(), sh = ss.getSheetByName(CODES);
  if (!sh || sh.getLastRow() < 2) return [];
  return table_(sh).rows().filter(r => r.get("Access code ID")).map(r => {
    const raw = r.get("Activation date");
    const date = raw instanceof Date ? Utilities.formatDate(raw, ss.getSpreadsheetTimeZone(), "yyyy-MM-dd") : String(raw).trim();
    return { row: r, id: String(r.get("Access code ID")), college: String(r.get("College name")), rep: String(r.get("Representative name")), date: date,
      status: spotStatus_(r.get("Status"), date), hash: String(r.get("Code hash")), nonce: String(r.get("Code nonce")) };
  });
}

/** What the code is right now, on the server's clock in IST. Anything unexpected in the Status cell counts as switched off. */
function spotStatus_(cell, date, when) {
  const s = String(cell).trim().toLowerCase(), now = (when || new Date()).getTime();
  if (s === "revoked") return "Revoked";
  const from = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(date + "T00:00:00+05:30") : NaN, to = Date.parse(date + "T" + SPOT.EXPIRES_AT + "+05:30");
  if (isNaN(from) || isNaN(to)) return "Inactive";
  if (now >= to) return "Expired";
  if (s !== "active") return "Inactive";
  return now < from ? "Scheduled" : "Active";
}
function spotUsable_(id) { return spotCodes_().some(c => c.id === String(id) && c.status === "Active"); }

/** The only way in: checks a code and returns { ok: true, code } or { ok: false, error }. Used on step 1 and again when the form is submitted. */
function spotAccess_(d) {
  const cache = CacheService.getScriptCache();
  const dev = "spot_d_" + (clean_(d.device, 40).replace(/[^\w-]/g, "") || "none"), all = "spot_g_" + Math.floor(Date.now() / 60000);
  // Apps Script can't see the visitor's IP. The per-device count stops casual guessing; the overall count can't be dodged by faking devices.
  if ((Number(cache.get(dev)) || 0) >= SPOT.DEVICE_FAILS) return { ok: false, code: "rate_limited", error: "Too many wrong codes. Please wait 10 minutes, or ask your representative for help." };
  if ((Number(cache.get(all)) || 0) >= SPOT.GLOBAL_FAILS) return { ok: false, code: "rate_limited", error: "Too many attempts right now. Please try again in a minute." };
  const norm = spotNormalize_(d.accessCode), hash = norm && spotSecret_() ? spotHash_(norm) : "";
  const found = hash ? spotCodes_().find(c => safeEqual_(c.hash, hash)) : null;
  if (!found) {
    cache.put(dev, String((Number(cache.get(dev)) || 0) + 1), 600);
    cache.put(all, String((Number(cache.get(all)) || 0) + 1), 120);
    return { ok: false, code: "invalid", error: "That access code isn't right. Check it with your college representative and try again." };
  }
  if (found.status === "Expired") return { ok: false, code: "expired", error: "This registration access code has expired." };
  if (found.status === "Scheduled") return { ok: false, code: "scheduled", error: "This access code isn't active yet. It works on " + spotDay_(found.date) + "." };
  if (found.status !== "Active") return { ok: false, code: "revoked", error: "This access code is no longer active." };
  return { ok: true, access: found };
}
function spotDay_(date) { return Utilities.formatDate(new Date(date + "T12:00:00+05:30"), "Asia/Kolkata", "d MMM yyyy"); }

function spotVerify_(d) {
  const a = spotAccess_(d);
  if (!a.ok) return a;
  return { ok: true, college: a.access.college, fee: SPOT.FEE, maxTeam: SPOT.MAX_TEAM };
}
function spotRegister_(d) {
  const a = spotAccess_(d);                                                    // checked again here: the code may have been revoked since step 1
  return a.ok ? register_(d, a.access) : a;
}
function spotPlan_(size) {
  if (!(size >= 1 && size <= SPOT.MAX_TEAM)) return null;
  return { group: "spot", size: size, phase: "spot", label: SPOT.LABEL + " · " + (size === 1 ? "Individual" : "Team of " + size), amountInr: SPOT.FEE * size };
}
function isSpot_(r) { return r.get("Registration type") === SPOT.TYPE; }
/** A retry reuses the unpaid registration only if nothing was changed on the form; otherwise corrected details would be lost. */
function spotSameDetails_(r, spot, members, teamName) {
  if (!isSpot_(r) || r.get("Access code ID") !== spot.id || Number(r.get("Team size")) !== members.length) return false;
  if (members.length > 1 && String(r.get("Team name")).replace(/^'/, "") !== teamName) return false;
  return members.every((m, i) => MEMBER_FIELDS.every(f =>
    String(r.get((i === 0 ? "Lead " : "Member " + (i + 1) + " ") + f)).replace(/^'/, "") === String(m[f.toLowerCase()]).replace(/^'/, "")));
}
/** Confirmation to every member. If today's Gmail limit is used up, that is written in Notes so it can be resent with resendConfirmation(). */
function spotConfirmEmail_(r, paymentId) {
  const left = safe_(() => MailApp.getRemainingDailyQuota());
  if (SETTINGS.SEND_EMAILS && left !== undefined && left < members_(r).length) { r.set("Notes", appendNote_(r.get("Notes"), "Confirmation email NOT sent: daily email limit reached " + fmt_(new Date()))); return; }
  confirmEmail_(r, paymentId);
}

/* ---------- dashboard, opened from the Sheet's "HackFest" menu ----------
 * Only people who can edit the Sheet can open it. The public web app never serves HTML or routes to these functions,
 * and each one also refuses to run when there is no open Sheet (which is always the case for a web request). */
function onOpen() {
  SpreadsheetApp.getUi().createMenu("HackFest").addItem("Spot registration", "openSpotAdmin").addToUi();
}
function openSpotAdmin() {
  SpreadsheetApp.getUi().showModalDialog(HtmlService.createHtmlOutputFromFile("SpotAdmin").setWidth(1180).setHeight(760), "Spot registration");
}
function spotAdminOnly_() { try { SpreadsheetApp.getUi(); } catch (err) { throw new Error("Open this from the Google Sheet."); } }
function spotAdminResult_(res) { if (res && res.ok === false) throw new Error(res.error); return res; }

/** Everything the dashboard shows. Plain strings and numbers only: Apps Script can't send Dates to a dialog. */
function spotAdminData() {
  spotAdminOnly_();
  const regs = spotRegs_(), codes = spotCodes_();
  const blank = () => ({ registrations: 0, students: 0, paid: 0, pending: 0, review: 0, revenue: 0 });
  const add = (s, r) => {
    s.registrations++;
    if (r.state === "paid") { s.paid++; s.students += r.size; s.revenue += r.amount; } else if (r.state === "review") s.review++; else s.pending++;
    return s;
  };
  const by = key => {
    const m = new Map();
    regs.forEach(r => { const k = String(r[key]).trim() || "—", id = k.toLowerCase(); if (!m.has(id)) m.set(id, Object.assign({ name: k }, blank())); add(m.get(id), r); });
    return Array.from(m.values()).sort((a, b) => b.revenue - a.revenue || b.registrations - a.registrations);
  };
  const count = s => codes.filter(c => c.status === s).length;
  return {
    today: Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd"), fee: SPOT.FEE, mode: liveKeys_() ? "live" : "test",
    totals: Object.assign(regs.reduce(add, blank()), { codes: codes.length, active: count("Active"), scheduled: count("Scheduled"), inactive: count("Inactive"), expired: count("Expired"), revoked: count("Revoked") }),
    codes: codes.map(c => {
      const code = c.nonce && spotSecret_() ? spotCodeFrom_(c.nonce) : "";
      const good = code && spotHash_(spotNormalize_(code)) === c.hash;        // false only if SPOT_CODE_SECRET was changed
      return Object.assign({ id: c.id, code: good ? code : "", college: c.college, rep: c.rep, date: c.date, day: /^\d{4}-\d{2}-\d{2}$/.test(c.date) ? spotDay_(c.date) : c.date, status: c.status },
        regs.filter(r => r.codeId === c.id).reduce(add, blank()));
    }).reverse(),
    colleges: by("college"), reps: by("rep")
  };
}
/** Spot rows that still count: replaced, cancelled and refunded ones are left out. */
function spotRegs_() {
  const sh = ss_().getSheetByName(REG);
  if (!sh || sh.getLastRow() < 2) return [];
  return table_(sh).rows().filter(r => isSpot_(r) && [RS.SUPERSEDED, RS.CANCELLED].indexOf(r.get("Registration status")) < 0 && r.get("Payment status") !== PS.REFUNDED).map(r => ({
    id: String(r.get("Registration ID")), codeId: String(r.get("Access code ID")), college: r.get("Visit college"), rep: r.get("Representative name"),
    size: Number(r.get("Team size")) || 0, amount: Number(r.get("Amount (INR)")) || 0,
    state: r.get("Registration status") === RS.CONFIRMED && r.get("Payment status") === PS.PAID ? "paid" : r.get("Registration status") === RS.REVIEW ? "review" : "pending", row: r
  }));
}
function spotAdminRecords(codeId) {
  spotAdminOnly_();
  const txt = v => String(v == null ? "" : v).replace(/^'/, "");
  return spotRegs_().filter(r => r.codeId === String(codeId)).reverse().map(r => ({
    id: r.id, at: r.row.get("Registered at") instanceof Date ? fmt_(r.row.get("Registered at")) : txt(r.row.get("Registered at")), state: r.state,
    name: txt(r.row.get("Lead Name")), email: txt(r.row.get("Lead Email")), phone: txt(r.row.get("Lead Phone")), college: txt(r.row.get("Lead College")),
    team: txt(r.row.get("Team name")), members: members_(r.row).slice(1).map(m => txt(m.name)), amount: r.amount,
    paymentStatus: txt(r.row.get("Payment status")), paymentId: txt(r.row.get("Payment transaction ID")), error: txt(r.row.get("Last payment error"))
  }));
}
function spotAdminCreate(f) {
  spotAdminOnly_();
  const college = clean_(f && f.college, 120), rep = clean_(f && f.rep, 80), date = clean_(f && f.date, 10);
  if (!college || !rep) throw new Error("Add the college and the representative's name.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date + "T00:00:00+05:30"))) throw new Error("Choose an activation date.");
  if (spotStatus_(CS.ACTIVE, date) === "Expired") throw new Error("That date is already over. Choose today or a later date.");
  return spotAdminResult_(withLock_(() => {
    spotSecret_(true);
    const sh = sheet_(CODES, CODE_HEADERS), t = table_(sh), used = {};
    t.rows().forEach(r => { used[String(r.get("Code hash"))] = true; });
    let nonce, code, hash;
    do { nonce = "n" + Utilities.getUuid().replace(/-/g, ""); code = spotCodeFrom_(nonce); hash = spotHash_(spotNormalize_(code)); } while (used[hash]);
    const now = new Date(), id = nextId_("SPC-", sh);
    t.append({ "Access code ID": id, "College name": college, "Representative name": rep, "Activation date": "'" + date, "Status": CS.ACTIVE, "Created at": now, "Updated at": now, "Code hash": hash, "Code nonce": nonce });
    return { id: id, code: code };
  }));
}
function spotAdminSetStatus(id, status) {
  spotAdminOnly_();
  if (Object.values(CS).indexOf(status) < 0) throw new Error("Unknown status.");
  return spotAdminResult_(withLock_(() => {
    const c = spotCodes_().find(x => x.id === String(id));
    if (!c) throw new Error("That code no longer exists.");
    if (c.status === "Revoked") throw new Error("This code was revoked. Revoking is permanent, so create a new code instead.");
    c.row.set("Status", status); c.row.set("Updated at", new Date());
    return { id: c.id, status: status };
  }));
}

/* ============================ PARTNERS ============================ */
function partner_(d) {
  const interests = (Array.isArray(d.interests) ? d.interests : []).map(x => clean_(x, 40)).filter(Boolean);
  const org = clean_(d.organisation, 100), name = clean_(d.contactName, 80), desig = clean_(d.designation, 80);
  const email = clean_(d.email, 120).toLowerCase(), phone = clean_(d.phone, 20), msg = clean_(d.message, 1200);
  if (!interests.length) return { ok: false, error: "Pick at least one way to be involved." };
  if (!org || !name || !desig || !email || !phone || !msg) return { ok: false, error: "Please fill in every required field." };
  if (!EMAIL_RE.test(email)) return { ok: false, error: "That email doesn't look right." };
  if (!d.consents || !d.consents.privacy) return { ok: false, error: "Please accept the privacy policy." };
  const sh = sheet_(PARTNERS, PARTNER_HEADERS), t = table_(sh), u = d.utm || {};
  const id = nextId_("HFP-", sh);
  t.append({ "Enquiry ID": id, "Received at": new Date(), "Status": "New", "Interests": interests.join(", "), "Organisation": org,
    "Website": clean_(d.websiteUrl, 200), "Contact name": name, "Designation": desig, "Email": email, "Phone": "'" + phone,
    "City": clean_(d.city, 60), "Budget": clean_(d.budget, 40), "Message": msg, "Consents": "Privacy ✓",
    "UTM source": clean_(u.utm_source, 80), "UTM medium": clean_(u.utm_medium, 80), "UTM campaign": clean_(u.utm_campaign, 80), "Page": clean_(d.page, 200) });
  if (SETTINGS.SEND_EMAILS) safe_(() => mail_(email, SETTINGS.EVENT_NAME + " · thanks for reaching out (" + id + ")",
    "Hi " + first_(name) + ",\n\nThank you for your interest in " + SETTINGS.EVENT_NAME + " (" + interests.join(", ") + ").\nYour reference is " + id +
    ". Someone from Team Peaklyy will get back to you shortly.\n\nNothing is announced publicly until we've agreed it together in writing.\n\n" + sign_()));
  notify_("[HackFest] Partner enquiry " + id + " · " + org, [id, "Interests: " + interests.join(", "), name + " (" + desig + ") <" + email + "> " + phone, "Budget: " + (d.budget || "—"), "", msg].join("\n"));
  return { ok: true, id: id };
}

/* ============================ SETUP ============================ */
/** Run once from the editor: creates/updates tabs, dropdowns, the 10-minute reconciliation trigger, and checks your Razorpay keys. */
function setup() {
  const reg = sheet_(REG, REG_HEADERS), par = sheet_(PARTNERS, PARTNER_HEADERS);
  dropdown_(reg, "Registration status", Object.values(RS));
  dropdown_(reg, "Payment status", Object.values(PS));
  const codes = sheet_(CODES, CODE_HEADERS);
  dropdown_(codes, "Status", Object.values(CS));
  codes.hideColumns(CODE_HEADERS.indexOf("Code hash") + 1, 2);
  withLock_(() => spotSecret_(true));
  dropdown_(par, "Status", ["New", "Contacted", "Meeting scheduled", "Negotiation", "Verbal yes", "Signed / confirmed", "Declined"]);
  [reg, par, codes].forEach(sh => { sh.setFrozenRows(1); sh.setFrozenColumns(1); });
  ScriptApp.getProjectTriggers().filter(tr => tr.getHandlerFunction() === "reconcilePending").forEach(tr => ScriptApp.deleteTrigger(tr));
  ScriptApp.newTrigger("reconcilePending").timeBased().everyMinutes(10).create();
  let msg = "Sheets ready. Reconciliation runs every 10 minutes.";
  if (!secret_("RAZORPAY_KEY_ID") || !secret_("RAZORPAY_KEY_SECRET")) msg += "\n⚠ Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Project Settings → Script Properties.";
  else { try { rzp_("get", "/orders?count=1"); msg += "\n✓ Razorpay keys work (" + (secret_("RAZORPAY_KEY_ID").indexOf("rzp_live_") === 0 ? "LIVE" : "TEST") + " mode)."; }
         catch (err) { msg += "\n✗ Razorpay rejected the keys: " + err.message; } }
  if (!secret_("WEBHOOK_TOKEN")) msg += "\n(Optional) Add WEBHOOK_TOKEN to enable the Razorpay webhook.";
  console.log(msg);
  safe_(() => SpreadsheetApp.getUi().alert(msg));
}

/* ============================ HELPERS ============================ */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^(\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/;

function validateMembers_(members) {
  const seen = {};
  for (let i = 0; i < members.length; i++) {
    const m = members[i] || {}, who = i === 0 ? "the lead" : "member " + (i + 1);
    m.name = clean_(m.name, 80); m.email = clean_(m.email, 120).toLowerCase(); m.phone = clean_(m.phone, 16);
    m.college = clean_(m.college, 120); m.year = clean_(m.year, 40); m.skill = clean_(m.skill, 40); m.city = clean_(m.city, 60); m.link = clean_(m.link, 200);
    if (!m.name || !m.email || !m.phone || !m.college || !m.year || !m.skill || !m.city) return "Some details are missing for " + who + ".";
    if (!EMAIL_RE.test(m.email)) return "The email for " + who + " doesn't look right.";
    if (!PHONE_RE.test(m.phone)) return "The phone number for " + who + " should be a 10-digit Indian mobile number.";
    if (m.link && !/^https?:\/\/\S+\.\S+/.test(m.link)) return "The link for " + who + " should start with https://";
    if (seen[m.email]) return "Each member needs their own email address.";
    seen[m.email] = true;
  }
  return "";
}

function rzp_(method, path, body) {
  const id = secret_("RAZORPAY_KEY_ID"), key = secret_("RAZORPAY_KEY_SECRET");
  const opt = { method: method, muteHttpExceptions: true, contentType: "application/json",
    headers: { Authorization: "Basic " + Utilities.base64Encode(id + ":" + key) } };
  if (body) opt.payload = JSON.stringify(body);
  const res = UrlFetchApp.fetch("https://api.razorpay.com/v1" + path, opt);
  const code = res.getResponseCode(), out = JSON.parse(res.getContentText() || "{}");
  if (code >= 300) throw new Error("Razorpay " + code + ": " + ((out.error && out.error.description) || "request failed"));
  return out;
}

function hmacHex_(msg, key) {
  return Utilities.computeHmacSha256Signature(msg, key).map(b => ((b + 256) % 256).toString(16).padStart(2, "0")).join("");
}
function safeEqual_(a, b) { a = String(a); b = String(b); if (a.length !== b.length) return false; let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i); return x === 0; }
function secret_(k) { return PropertiesService.getScriptProperties().getProperty(k) || ""; }

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  try { lock.waitLock(25000); } catch (err) { return { ok: false, busy: true, error: "We're receiving a lot of registrations right now. Please try again in a minute." }; }
  try { return fn(); } finally { try { SpreadsheetApp.flush(); } finally { lock.releaseLock(); } }   // write to the sheet before the next person reads it
}

function ss_() { return SETTINGS.SHEET_ID ? SpreadsheetApp.openById(SETTINGS.SHEET_ID) : SpreadsheetApp.getActiveSpreadsheet(); }
function sheet_(name, headers) {
  const ss = ss_();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  const last = sh.getLastColumn();
  const have = last ? sh.getRange(1, 1, 1, last).getValues()[0].map(String) : [];
  const missing = headers.filter(h => have.indexOf(h) < 0);
  if (missing.length) {                                                       // new tab, or an older sheet: add missing columns at the end
    const need = last + missing.length, max = sh.getMaxColumns();
    if (max < need) sh.insertColumnsAfter(max, need - max);
    sh.getRange(1, last + 1, 1, missing.length).setValues([missing]);          // after the last used column, so nothing existing is overwritten
    sh.getRange(1, 1, 1, sh.getLastColumn()).setFontWeight("bold").setBackground("#0E0E0E").setFontColor("#F2F1EE").setWrap(true);
  }
  return sh;
}

/** Header-addressed table: rows are read once; set() writes single cells straight back. */
function table_(sh) {
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  const col = h => head.indexOf(h);
  const n = sh.getLastRow() - 1;
  const data = n > 0 ? sh.getRange(2, 1, n, head.length).getValues() : [];
  const mk = (vals, rowNo) => ({
    get: h => { const c = col(h); return c < 0 ? "" : vals[c]; },
    set: (h, v) => { const c = col(h); if (c < 0) return; v = safeCell_(v); vals[c] = v; sh.getRange(rowNo, c + 1).setValue(v); }
  });
  const rows = data.map((vals, i) => mk(vals, i + 2));
  return {
    rows: () => rows,
    find: (h, v) => rows.find(r => String(r.get(h)) === String(v)) || null,
    memberEmails: r => head.map((h, i) => /Email$/.test(h) ? String(r.get(h)).toLowerCase().trim() : "").filter(Boolean),
    append: obj => {
      const vals = head.map(h => safeCell_(obj[h] === undefined ? "" : obj[h]));
      sh.appendRow(vals);
      const r = mk(vals, sh.getLastRow()); rows.push(r); return r;
    }
  };
}

function seatsHeld_(t) {
  const holdMs = SETTINGS.PENDING_HOLD_HOURS * 3600e3;
  return t.rows().reduce((n, r) => {
    const st = r.get("Registration status");
    const held = st === RS.CONFIRMED || st === RS.REVIEW || (st === RS.PENDING && Date.now() - new Date(r.get("Registered at")) < holdMs);
    return n + (held ? Number(r.get("Team size")) || 0 : 0);
  }, 0);
}

function nextId_(prefix, sh) {
  const props = PropertiesService.getScriptProperties(), key = "seq_" + sh.getName();
  const n = Math.max(Number(props.getProperty(key) || 0), sh.getLastRow() - 1) + 1;
  props.setProperty(key, String(n));
  return prefix + String(n).padStart(4, "0");
}

function dropdown_(sh, header, values) {
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const c = head.indexOf(header) + 1; if (!c) return;
  sh.getRange(2, c, sh.getMaxRows() - 1, 1).setDataValidation(SpreadsheetApp.newDataValidation().requireValueInList(values, true).setAllowInvalid(true).build());
}

/** Next team number. Runs inside the script lock, so two payments can never get the same number. */
function nextTeamNo_() {
  const sh = sheet_(REG, REG_HEADERS), head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(String);
  const c = head.indexOf("Team number") + 1, n = sh.getLastRow() - 1;
  const used = c && n > 0 ? sh.getRange(2, c, n, 1).getValues().map(v => Number(v[0]) || 0) : [0];
  const props = PropertiesService.getScriptProperties();
  const next = Math.max(Number(props.getProperty("seq_team") || 0), ...used) + 1;
  props.setProperty("seq_team", String(next));
  return next;
}

/** Members of a registration as [{ name, email }], lead first. */
function members_(r) {
  return [1, 2, 3, 4].map(i => {
    const pre = i === 1 ? "Lead " : "Member " + i + " ";
    return { name: String(r.get(pre + "Name") || ""), email: String(r.get(pre + "Email") || "").trim().toLowerCase() };
  }).filter(m => m.name && EMAIL_RE.test(m.email));
}

/** "You're on the list" email: one personal copy to every member, each listing the whole team for check-in. */
function confirmEmail_(r, paymentId) {
  if (!SETTINGS.SEND_EMAILS) return;
  const team = members_(r);
  team.forEach(m => safe_(() => sendConfirmation_(m, team, {
    teamNo: r.get("Team number"), teamName: r.get("Team name"), regId: r.get("Registration ID"),
    plan: r.get("Plan"), amount: Number(r.get("Amount (INR)")), paymentId: paymentId
  })));
}

function sendConfirmation_(to, team, d) {
  const h = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const tag = "Team #" + d.teamNo, label = d.teamName ? tag + " · " + d.teamName : tag;
  const solo = team.length === 1, inr = "₹" + Number(d.amount).toLocaleString("en-IN");
  const subject = "You're on the list, " + first_(to.name) + "! · " + label + " · " + SETTINGS.EVENT_NAME;
  const text = [
    "Hey " + first_(to.name) + ",", "",
    "You're on the list. Let's meet on the other side!", "",
    "Your payment is verified and your spot at " + SETTINGS.EVENT_NAME + " is confirmed.", "",
    tag + (d.teamName ? "\nTeam name: " + d.teamName : ""),
    (solo ? "Participant: " : "Team members:\n") + team.map(m => (solo ? "" : "  · ") + m.name + " (" + m.email + ")").join("\n"), "",
    "Only " + (solo ? "the person" : "the members") + " listed here can enter with this pass. Keep this email and bring a photo ID to check-in.", "",
    "Registration ID: " + d.regId, "Pass: " + d.plan, "Amount paid: " + inr, "Payment reference: " + d.paymentId, "",
    "Date, venue and the schedule will come to this email. For updates, follow the WhatsApp channel: " + SETTINGS.WHATSAPP_CHANNEL, "",
    sign_()
  ].join("\n");
  const row = (k, v) => '<tr><td style="padding:10px 0;border-bottom:1px solid #d8d6d1;font:13px Courier New,monospace;color:#5e5e5e;width:40%">' + h(k) +
    '</td><td style="padding:10px 0;border-bottom:1px solid #d8d6d1;font:bold 15px Arial,sans-serif;color:#0e0e0e">' + h(v) + '</td></tr>';
  const html =
    '<div style="background:#070707;padding:28px 12px;font-family:Arial,Helvetica,sans-serif">' +
    '<div style="max-width:560px;margin:0 auto">' +
    '<p style="margin:0 0 4px;font:13px Courier New,monospace;color:#8b8b8b">' + h(SETTINGS.EVENT_NAME.toLowerCase()) + '</p>' +
    '<span style="display:inline-block;background:#c8312f;color:#fff;font:13px Courier New,monospace;text-transform:uppercase;padding:6px 10px">Payment verified</span>' +
    '<h1 style="margin:22px 0 0;font:bold 46px/1 Impact,Haettenschweiler,\'Arial Narrow Bold\',sans-serif;color:#f2f1ee;text-transform:uppercase">Hey ' + h(first_(to.name)) + ',<br>you\'re on the list.</h1>' +
    '<p style="margin:16px 0 0;font:bold 19px/1.4 Arial,sans-serif;color:#f2f1ee">Let\'s meet on the other side!</p>' +
    '<p style="margin:8px 0 0;font:15px/1.5 Arial,sans-serif;color:#bdbdbd">Your payment is verified and your spot is confirmed.</p>' +
    '<div style="background:#eeedea;margin:26px 0 0;padding:22px 22px 18px">' +
    '<p style="margin:0;font:13px Courier New,monospace;color:#5e5e5e">your team</p>' +
    '<p style="margin:2px 0 0;font:bold 54px/1 Impact,Haettenschweiler,\'Arial Narrow Bold\',sans-serif;color:#0e0e0e">' + h(tag) + '</p>' +
    (d.teamName ? '<p style="margin:6px 0 0;font:bold 20px Arial,sans-serif;color:#0e0e0e">' + h(d.teamName) + '</p>' : '') +
    '<table role="presentation" style="width:100%;border-collapse:collapse;margin-top:14px;border-top:2px solid #0e0e0e">' +
    team.map((m, i) => row(solo ? "Participant" : i === 0 ? "Team lead" : "Member " + (i + 1), m.name)).join("") +
    row("Registration ID", d.regId) + row("Pass", d.plan) + row("Amount paid", inr) + row("Payment reference", d.paymentId) +
    '</table>' +
    '<p style="margin:14px 0 0;font:14px/1.5 Arial,sans-serif;color:#2e2e2e">Only ' + (solo ? "the person" : "the members") + ' listed above can enter with this pass. Keep this email and bring a photo ID to check-in.</p>' +
    '</div>' +
    '<a href="' + h(SETTINGS.WHATSAPP_CHANNEL) + '" style="display:block;margin:22px 0 0;background:#25d366;color:#0e0e0e;text-decoration:none;padding:16px 18px;font:bold 17px Arial,sans-serif">Join the WhatsApp channel for updates &rarr;</a>' +
    '<p style="margin:22px 0 0;font:14px/1.5 Arial,sans-serif;color:#bdbdbd">Date, venue and the schedule will come to this email.' +
    (SETTINGS.CONTACT_EMAIL ? ' Questions? <a href="mailto:' + h(SETTINGS.CONTACT_EMAIL) + '" style="color:#f2f1ee">' + h(SETTINGS.CONTACT_EMAIL) + '</a>' : '') + '</p>' +
    '<p style="margin:18px 0 0;font:13px Courier New,monospace;color:#8b8b8b">— Team Peaklyy · peaklyy.com</p>' +
    '</div></div>';
  const o = { name: SETTINGS.EVENT_NAME, htmlBody: html };
  if (SETTINGS.REPLY_TO) o.replyTo = SETTINGS.REPLY_TO;
  MailApp.sendEmail(to.email, subject, text, o);
}

/** Run from the editor to preview the confirmation email: sends a sample to NOTIFY_EMAILS. Changes nothing in the sheet. */
function sendTestConfirmation() {
  const to = String(SETTINGS.NOTIFY_EMAILS).split(",")[0].trim();
  if (!to) throw new Error("Set NOTIFY_EMAILS first.");
  sendConfirmation_({ name: "Sample Builder", email: to }, [{ name: "Sample Builder", email: to }, { name: "Second Member", email: "member@example.com" }],
    { teamNo: 1, teamName: "Sample Team", regId: "HF26-0000", plan: "Team of 3 · Early Bird", amount: 699, paymentId: "pay_SAMPLE" });
}

/** Run from the editor to resend the confirmation for one registration, e.g. resendConfirmation("HF26-0007"). */
function resendConfirmation(regId) {
  withLock_(() => {
    const t = table_(sheet_(REG, REG_HEADERS)), r = t.find("Registration ID", regId);
    if (!r || r.get("Payment status") !== PS.PAID) throw new Error("No paid registration " + regId);
    if (!r.get("Team number")) r.set("Team number", nextTeamNo_());
    confirmEmail_(r, r.get("Payment transaction ID"));
  });
}
function mail_(to, subject, body) { const o = { name: SETTINGS.EVENT_NAME }; if (SETTINGS.REPLY_TO) o.replyTo = SETTINGS.REPLY_TO; MailApp.sendEmail(to, subject, body, o); }
function notify_(subject, body) { if (SETTINGS.NOTIFY_EMAILS) safe_(() => MailApp.sendEmail(SETTINGS.NOTIFY_EMAILS, subject, body + "\n\n" + ss_().getUrl())); }
function sign_() { return (SETTINGS.CONTACT_EMAIL ? "Questions? " + SETTINGS.CONTACT_EMAIL + "\n\n" : "") + "— Team Peaklyy\npeaklyy.com"; }
function first_(n) { return String(n || "").split(" ")[0] || "there"; }
function fmt_(d) { return Utilities.formatDate(d, "Asia/Kolkata", "dd MMM yyyy HH:mm"); }
function appendNote_(a, b) { return (a ? a + " | " : "") + b; }
function clean_(v, max) { return String(v == null ? "" : v).replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, max || 200); }
function safeCell_(v) { return (typeof v === "string" && /^[=+\-@]/.test(v)) ? "'" + v : v; }   // block formula injection
function safe_(fn) { try { return fn(); } catch (err) { console.warn(err); } }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
