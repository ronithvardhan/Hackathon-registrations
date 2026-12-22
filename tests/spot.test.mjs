/* Run with: node --test   (Node 20 or later, nothing to install) */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createBackend } from "./fake-apps-script.mjs";
import { POST as webhook } from "../api/razorpay-webhook.mjs";

const ist = s => Date.parse(s + "+05:30");
const DAY = "2026-12-20", NOON = ist(DAY + "T12:00:00");
let n = 0;
const person = (over = {}) => { n++; return { name: "Student " + n, email: `s${n}@example.com`, phone: "98765" + String(10000 + n), college: "ABC College", year: "2nd year", skill: "Developer", city: "Hyderabad", link: "", ...over }; };
const details = (members, over = {}) => ({ teamName: members.length > 1 ? "Byte Force" : "", mode: "offline", members, heardFrom: "College visit", consents: { terms: true, privacy: true, payment: true }, ...over });
const spot = (code, members = [person()], over = {}) => ({ action: "spot_register", accessCode: code, device: "d" + n, ...details(members), ...over });
const early = (plan, members, over = {}) => ({ action: "register", plan, ...details(members), ...over });
function setup(now = NOON) {
  const b = createBackend({ now });
  b.newCode = (o = {}) => b.admin("spotAdminCreate", { college: "ABC College", rep: "Ravi Kumar", date: DAY, ...o });
  b.verify = (code, device = "phone") => b.post({ action: "spot_verify", accessCode: code, device });
  b.confirm = (j, p, sig) => b.post({ action: "verify", id: j.id, razorpay_order_id: j.orderId, razorpay_payment_id: p.id, razorpay_signature: sig || b.rzp.sign(j.orderId, p.id) });
  b.payFor = j => b.confirm(j, b.rzp.pay(j.orderId));
  b.reg = id => b.rows("Registrations").find(r => r["Registration ID"] === id);
  return b;
}

/* ---------- access codes ---------- */
test("codes are unique, well formed, and never stored in the sheet", () => {
  const b = setup(), seen = new Set();
  for (let i = 0; i < 200; i++) { const c = b.newCode().code; assert.match(c, /^PHF-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/); seen.add(c); }
  assert.equal(seen.size, 200);
  const sheet = JSON.stringify(b.rows("Spot Codes"));
  for (const c of seen) assert.ok(!sheet.includes(c) && !sheet.includes(c.replace(/-/g, "")));
  assert.deepEqual(new Set(b.admin("spotAdminData").codes.map(c => c.code)), seen);                       // the dashboard can still show them
});

test("a code works only on its date and stops at 11:59 PM IST", () => {
  const b = setup(ist("2026-12-19T12:00:00")), { code } = b.newCode();
  const at = t => { b.env.now = ist(t); return b.verify(code); };
  assert.match(at("2026-12-19T23:59:59").error, /isn't active yet.*20 Dec 2026/);
  assert.equal(at("2026-12-20T00:00:00").ok, true);
  assert.equal(at("2026-12-20T23:58:59").ok, true);
  assert.equal(at("2026-12-20T23:59:00").error, "This registration access code has expired.");
  assert.equal(at("2026-12-21T09:00:00").code, "expired");
  assert.equal(b.post(spot(code)).code, "expired");                                                        // not just step 1: submitting is blocked too
  assert.equal(b.rows("Registrations").length, 0);
});

test("a date retyped by hand in the sheet still works", () => {
  const b = setup(), { code } = b.newCode(), sh = b.sheets.get("Spot Codes");
  sh.getRange(2, 4).setValue("2026-12-21");                                                                // becomes a real Date cell
  assert.equal(b.verify(code).code, "scheduled");
  b.env.now = ist("2026-12-21T10:00:00");
  assert.equal(b.verify(code).ok, true);
});

test("revoking works at once and is permanent; deactivating can be undone", () => {
  const b = setup(), { id, code } = b.newCode();
  b.admin("spotAdminSetStatus", id, "Inactive");
  assert.equal(b.verify(code).error, "This access code is no longer active.");
  b.admin("spotAdminSetStatus", id, "Active");
  assert.equal(b.verify(code).ok, true);
  b.admin("spotAdminSetStatus", id, "Revoked");
  assert.equal(b.verify(code).error, "This access code is no longer active.");
  assert.equal(b.post(spot(code)).code, "revoked");                                                        // also for someone already on the form
  assert.throws(() => b.admin("spotAdminSetStatus", id, "Active"), /permanent/);
});

test("invalid codes are rejected; typing style doesn't matter", () => {
  const b = setup(), { code } = b.newCode();
  for (const bad of ["PHF-AAAA-AAAA", "", null, {}, "<script>", "PHF-0000-0000", code.slice(0, -1)]) assert.equal(b.verify(bad, "x" + Math.random()).code, "invalid");
  for (const ok of [code.toLowerCase(), code.replace(/-/g, " "), code.slice(4)]) assert.equal(b.verify(ok).ok, true);
});

test("wrong codes are rate limited per device and overall", () => {
  const b = setup(), { code } = b.newCode();
  for (let i = 0; i < 10; i++) assert.equal(b.verify("PHF-AAAA-AAAA", "bad").code, "invalid");
  assert.equal(b.verify(code, "bad").code, "rate_limited");
  assert.equal(b.verify(code, "other").ok, true);
  b.env.now += 601e3;
  assert.equal(b.verify(code, "bad").ok, true);
  for (let i = 0; i < 200; i++) b.verify("PHF-AAAA-AAAA", "faked" + i);                                    // a new "device" every time
  assert.equal(b.verify(code, "fresh").code, "rate_limited");
  b.env.now += 60e3;
  assert.equal(b.verify(code, "fresh").ok, true);
});

/* ---------- registration and price ---------- */
test("one code takes any number of registrations, each with its own ID", () => {
  const b = setup(), { code, id } = b.newCode(), ids = new Set();
  for (let i = 0; i < 150; i++) { const j = b.post(spot(code)); assert.equal(b.payFor(j).status, "paid"); ids.add(j.id); }
  assert.equal(ids.size, 150);
  const c = b.admin("spotAdminData").codes.find(x => x.id === id);
  assert.deepEqual([c.registrations, c.paid, c.pending, c.revenue, c.status], [150, 150, 0, 150 * 180, "Active"]);
});

test("the fee is ₹180 per person whatever the browser sends", () => {
  const b = setup(), { code } = b.newCode();
  for (let size = 1; size <= 4; size++) {
    const j = b.post(spot(code, Array.from({ length: size }, () => person()), { amount: 1, fee: 1, plan: "solo", size: 1, "Registration type": "REGULAR" }));
    assert.deepEqual([j.amount, j.amountPaise, b.rzp.orders.get(j.orderId).amount, j.plan], [180 * size, 18000 * size, 18000 * size, "spot"]);
    assert.equal(b.reg(j.id)["Registration type"], "SPOT");
  }
  assert.equal(b.post(spot(code, [])).ok, false);
  assert.equal(b.post(spot(code, Array.from({ length: 5 }, () => person()))).ok, false);
});

test("₹180 can't be reached without a valid code", () => {
  const b = setup(), { code } = b.newCode();
  for (const plan of ["spot", "SPOT", "Spot Registration", "__proto__", "constructor"]) assert.equal(b.post(early(plan, [person()], { accessCode: code })).ok, false);
  const j = b.post(early("solo", [person()], { accessCode: code, spot: { id: "SPC-0001" }, registrationType: "SPOT" }));
  assert.equal(j.amount, 249);
  assert.equal(b.reg(j.id)["Registration type"], "EARLY BIRD");
  assert.equal(b.post(spot("PHF-AAAA-AAAA")).code, "invalid");
});

test("the sheet gets every tracking field", () => {
  const b = setup(), { code, id } = b.newCode(), team = [person(), person()], j = b.post(spot(code, team));
  let r = b.reg(j.id);
  assert.deepEqual([r["Payment status"], r["Registration status"]], ["Pending", "Pending payment"]);       // saved before payment
  const p = b.rzp.pay(j.orderId); b.confirm(j, p); r = b.reg(j.id);
  assert.match(j.id, /^HF26-S\d{4}$/);
  assert.deepEqual([r["Lead Name"], r["Lead Email"], r["Lead Phone"], r["Lead College"], r["Member 2 Name"], r["Team name"], r["Team size"]], [team[0].name, team[0].email, Number(team[0].phone) && team[0].phone, "ABC College", team[1].name, "Byte Force", 2]);
  assert.deepEqual([r["Registration type"], r["Fee per person (INR)"], r["Amount (INR)"], r["Access code ID"], r["Representative name"], r["Visit college"]], ["SPOT", 180, 360, id, "Ravi Kumar", "ABC College"]);
  assert.deepEqual([r["Payment transaction ID"], r["Razorpay order ID"], r["Payment status"], r["Registration status"]], [p.id, j.orderId, "Paid", "Confirmed"]);
  assert.ok(r["Registered at"].getTime() === NOON);
});

test("retries and double taps don't create duplicates; corrected details do replace the old ones", () => {
  const b = setup(), { code } = b.newCode(), me = person(), a = b.post(spot(code, [me], { idempotencyKey: "k1" }));
  assert.equal(b.post(spot(code, [me], { idempotencyKey: "k1" })).id, a.id);
  assert.equal(b.post(spot(code, [me])).id, a.id);
  assert.equal(b.rows("Registrations").length, 1);
  const c = b.post(spot(code, [{ ...me, name: "Corrected Name" }]));
  assert.notEqual(c.id, a.id);
  assert.equal(b.reg(a.id)["Registration status"], "Superseded");
  b.payFor(c);
  assert.match(b.post(spot(code, [me])).error, /already registered and paid/);
  assert.equal(b.admin("spotAdminData").totals.registrations, 1);
});

test("bad input is refused and spreadsheet formulas are neutralised", () => {
  const b = setup(), { code } = b.newCode();
  for (const m of [{ email: "nope" }, { phone: "12345" }, { name: "" }, { link: "javascript:alert(1)" }]) assert.equal(b.post(spot(code, [person(m)])).ok, false);
  assert.equal(b.post(spot(code, [person()], { consents: {} })).ok, false);
  const j = b.post(spot(code, [person({ name: "=IMPORTXML(1)" })]));
  const cell = b.sheets.get("Registrations").grid[1]; assert.ok(cell.includes("=IMPORTXML(1)"));          // stored as text: the fake sheet strips the leading ' exactly as Sheets does
  assert.equal(j.ok, true);
});

/* ---------- payments ---------- */
test("failed, forged and replayed payments never confirm a registration", () => {
  const b = setup(), { code } = b.newCode(), a = b.post(spot(code)), other = b.post(spot(code));
  const failed = b.rzp.pay(a.orderId, "failed");
  assert.equal(b.confirm(a, failed).status, "failed");
  const good = b.rzp.pay(other.orderId);
  assert.equal(b.confirm(other, good, "0".repeat(64)).ok, false);                                          // forged signature
  assert.equal(b.confirm(a, good).status, "failed");                                                           // signature made for another order
  assert.equal(b.post({ action: "verify", id: a.id, razorpay_order_id: other.orderId, razorpay_payment_id: good.id, razorpay_signature: b.rzp.sign(other.orderId, good.id) }).ok, false);   // someone else's payment
  assert.equal(b.post({ action: "payment_failed", id: a.id, razorpay_order_id: a.orderId, reason: "x" }).ok, true);
  assert.notEqual(b.reg(a.id)["Registration status"], "Confirmed");
  assert.notEqual(b.reg(other.id)["Registration status"], "Confirmed");
  assert.equal(b.confirm(other, good).status, "paid");
  const before = JSON.stringify(b.reg(other.id)), mails = b.env.mails.length;
  assert.equal(b.confirm(other, good).status, "paid");                                                     // replay: same answer, nothing changes
  assert.equal(JSON.stringify(b.reg(other.id)), before); assert.equal(b.env.mails.length, mails);
  assert.equal(b.post({ action: "verify", id: other.id }).ok, false);                                      // knowing an ID alone reveals nothing
  assert.equal(b.payFor(a).status, "paid");                                                                // retry on the same order works
});

test("a payment of the wrong amount goes to review, not confirmed", () => {
  const b = setup(), j = b.post(spot(b.newCode().code)), p = b.rzp.pay(j.orderId, "captured", { amount: 100 });
  assert.equal(b.confirm(j, p).status, "failed");
  assert.equal(b.reg(j.id)["Registration status"], "Needs review");
  assert.equal(b.admin("spotAdminData").totals.revenue, 0);
});

test("webhook and the 10-minute job confirm people who closed the page, once", () => {
  const b = setup(), { code } = b.newCode(), j = b.post(spot(code)), k = b.post(spot(code));
  b.rzp.pay(j.orderId); b.rzp.pay(k.orderId);
  for (let i = 0; i < 5; i++) assert.equal(b.webhook(j.orderId).ok, true);
  assert.equal(b.reg(j.id)["Registration status"], "Confirmed");
  assert.equal(b.rows("Registrations").length, 2);
  assert.equal(b.env.mails.length, 1);
  b.ctx.reconcilePending(); b.ctx.reconcilePending();
  assert.equal(b.reg(k.id)["Registration status"], "Confirmed");
  assert.equal(b.env.mails.length, 2);
  assert.notEqual(b.reg(j.id)["Team number"], b.reg(k.id)["Team number"]);
  assert.equal(b.post({}, { action: "webhook", token: "wrong" }).ok, false);
  b.env.lockBusy = true; assert.equal(b.webhook(j.orderId).ok, false);                                     // busy: tells the sender to retry
});

test("someone who started before the code ended can still pay, but can't start a new order", () => {
  const b = setup(), { code, id } = b.newCode(), j = b.post(spot(code));
  b.env.failOrders = true; const me = person(); assert.equal(b.post(spot(code, [me])).ok, false); b.env.failOrders = false;
  const stuck = b.rows("Registrations")[1];
  b.admin("spotAdminSetStatus", id, "Revoked");
  assert.equal(b.payFor(j).status, "paid");
  assert.match(b.post({ action: "status", id: stuck["Registration ID"], email: me.email }).error, /no longer active/);
});

test("if the daily email limit is used up, the row says so", () => {
  const b = setup(), j = b.post(spot(b.newCode().code)); b.env.quota = 0;
  assert.equal(b.payFor(j).status, "paid");
  assert.match(b.reg(j.id).Notes, /Confirmation email NOT sent/);
});

/* ---------- admin ---------- */
test("the public web app can't reach any admin function", () => {
  const b = setup(), { id, code } = b.newCode();
  for (const action of ["spotAdminCreate", "spotAdminData", "spotAdminSetStatus", "spotAdminRecords", "openSpotAdmin", "setup"]) {
    assert.equal(b.post({ action, accessCode: code, id, status: "Revoked" }).error, "Unknown request.");
    assert.equal(b.get({ action }).service, "Peaklyy's HackFest 2026");
  }
  for (const fn of ["spotAdminData", "spotAdminRecords", "spotAdminCreate", "spotAdminSetStatus"]) assert.throws(() => b.ctx[fn]({}), /Open this from the Google Sheet/);
});

test("creating a code checks its details", () => {
  const b = setup();
  assert.throws(() => b.newCode({ date: "2026-12-19" }), /already over/);
  assert.throws(() => b.newCode({ date: "soon" }), /date/);
  assert.throws(() => b.newCode({ college: " " }), /college/);
});

test("analytics add up and never include normal registrations", () => {
  const b = setup(), a = b.newCode(), c = b.newCode({ college: "XYZ Institute", rep: "Priya" }), later = b.newCode({ date: "2026-12-25" }), gone = b.newCode();
  b.admin("spotAdminSetStatus", gone.id, "Revoked");
  b.payFor(b.post(spot(a.code))); b.payFor(b.post(spot(a.code, [person(), person(), person()]))); b.post(spot(a.code)); b.payFor(b.post(spot(c.code)));
  b.payFor(b.post(early("solo", [person()])));
  const d = b.admin("spotAdminData"), t = d.totals;
  assert.deepEqual([t.codes, t.active, t.scheduled, t.revoked, t.expired], [4, 2, 1, 1, 0]);
  assert.deepEqual([t.registrations, t.paid, t.pending, t.students, t.revenue], [4, 3, 1, 5, 900]);
  assert.deepEqual(d.colleges.map(x => [x.name, x.registrations, x.paid, x.pending, x.revenue]), [["ABC College", 3, 2, 1, 720], ["XYZ Institute", 1, 1, 0, 180]]);
  assert.deepEqual(d.reps.map(x => [x.name, x.revenue]), [["Ravi Kumar", 720], ["Priya", 180]]);
  const rec = b.admin("spotAdminRecords", a.id);
  assert.equal(rec.length, 3); assert.equal(rec.filter(r => r.state === "paid").length, 2);
  assert.equal(b.admin("spotAdminRecords", later.id).length, 0);
  b.env.now = ist("2026-12-21T00:00:00");
  assert.deepEqual((({ active, expired, revoked }) => [active, expired, revoked])(b.admin("spotAdminData").totals), [0, 2, 1]);
});

/* ---------- Early Bird keeps working ---------- */
test("Early Bird and Regular prices and flow are unchanged", () => {
  const b = setup(ist("2026-12-15T12:00:00"));
  for (const [plan, size, eb, reg] of [["early_bird", 1, 249, 299], ["team_3", 3, 699, 849], ["team_4", 4, 899, 1099]]) {
    b.env.now = ist("2026-12-31T23:59:59"); let j = b.post(early(plan, Array.from({ length: size }, () => person())));
    assert.deepEqual([j.amount, j.phase, b.reg(j.id)["Registration type"]], [eb, "earlyBird", "EARLY BIRD"]); assert.match(j.id, /^HF26-\d{4}$/);
    assert.equal(b.payFor(j).status, "paid");
    b.env.now = ist("2027-01-01T00:00:00"); j = b.post(early(plan, Array.from({ length: size }, () => person())));
    assert.deepEqual([j.amount, j.phase], [reg, "regular"]);
  }
});

test("setup keeps existing rows and columns, and adds new columns only at the end", () => {
  const b = setup(), old = b.ctx.SpreadsheetApp.getActiveSpreadsheet().insertSheet("Registrations");
  old.getRange(1, 1, 1, 4).setValues([["Registration ID", "Registered at", "", "My own column"]]); old.appendRow(["HF26-0001", "x", "keep", "mine"]);
  b.ctx.setup(); const secret = b.props.get("SPOT_CODE_SECRET"); b.ctx.setup();
  assert.deepEqual([...old.grid[0].slice(0, 4)], ["Registration ID", "Registered at", "", "My own column"]);
  assert.deepEqual([...old.grid[1].slice(0, 4)], ["HF26-0001", "x", "keep", "mine"]);
  assert.equal(new Set(old.grid[0]).size, old.grid[0].length);
  assert.equal(b.props.get("SPOT_CODE_SECRET"), secret); assert.ok(secret.length >= 64);
});

/* ---------- website ---------- */
test("the spot page uses the same backend as the main site, and no file contains a secret", () => {
  const read = f => readFileSync(new URL("../" + f, import.meta.url), "utf8"), url = /https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec/;
  assert.equal(read("spot-registration.html").match(url)[0], read("index.html").match(url)[0]);
  for (const f of ["spot-registration.html", "index.html", "api/razorpay-webhook.mjs", "apps-script/Code.gs", "apps-script/SpotAdmin.html"]) assert.doesNotMatch(read(f), /rzp_(live|test)_[A-Za-z0-9]{10,}/);
});

test("webhook function: checks Razorpay's signature, forwards only the order, reports failures for retry", async () => {
  const b = setup(), j = b.post(spot(b.newCode().code)); b.rzp.pay(j.orderId);
  const got = []; let mode = "ok";
  const server = createServer((req, res) => { let s = ""; req.on("data", d => (s += d)).on("end", () => {
    got.push(s); if (mode === "html") return res.end("<html>error</html>");
    res.end(JSON.stringify(mode === "busy" ? { ok: false } : b.post(s, Object.fromEntries(new URL(req.url, "http://x").searchParams)))); }); });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  Object.assign(process.env, { RAZORPAY_WEBHOOK_SECRET: "whsec", WEBHOOK_TOKEN: "test_token", APPS_SCRIPT_URL: `http://127.0.0.1:${server.address().port}/exec` });
  const quiet = console.error; console.error = () => {};
  try {
    const raw = JSON.stringify({ event: "payment.captured", payload: { payment: { entity: { order_id: j.orderId, email: "private@example.com" } } } });
    const call = (body, sig) => webhook(new Request("https://x/api/razorpay-webhook", { method: "POST", body, headers: sig ? { "x-razorpay-signature": sig } : {} })).then(r => r.status);
    const sign = s => createHmac("sha256", "whsec").update(s).digest("hex");
    assert.equal(await call(raw), 401);
    assert.equal(await call(raw, "0".repeat(64)), 401);
    assert.equal(await call(raw + " ", sign(raw)), 401);
    assert.equal(got.length, 0);
    assert.equal(await call(raw, sign(raw)), 200); assert.equal(await call(raw, sign(raw)), 200);
    assert.ok(!got.join().includes("private@example.com"));
    assert.equal(b.reg(j.id)["Registration status"], "Confirmed"); assert.equal(b.env.mails.length, 1);
    mode = "busy"; assert.equal(await call(raw, sign(raw)), 503);
    mode = "html"; assert.equal(await call(raw, sign(raw)), 503);
    delete process.env.RAZORPAY_WEBHOOK_SECRET; assert.equal(await call(raw, sign(raw)), 500);
  } finally { console.error = quiet; server.close(); server.closeAllConnections(); }
});
