/**
 * Runs the real apps-script/Code.gs in Node against an in-memory Google Sheet, cache, lock, mailer and Razorpay.
 * No network, no real keys, no real money.
 */
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const CODE = new URL("../apps-script/Code.gs", import.meta.url);
export const KEY_SECRET = "test_secret", WEBHOOK_TOKEN = "test_token";

export function createBackend({ now = Date.now(), source = readFileSync(CODE, "utf8"), columns = 26 } = {}) {
  const env = { now, uiOpen: false, lockBusy: false, quota: 1500, mails: [], triggers: [], keyId: "rzp_test_fake", failOrders: false };
  const ctx = vm.createContext({ console: { log() {}, warn() {}, error() {} }, __now: () => env.now });
  vm.runInContext("globalThis.Date = class extends Date { constructor(...a) { a.length ? super(...a) : super(__now()); } static now() { return __now(); } };", ctx);
  const CtxDate = vm.runInContext("Date", ctx);

  /* ---------- Google Sheets ---------- */
  const sheets = new Map();
  // Like Sheets: a leading ' means "keep as text"; otherwise numbers and dates are converted.
  const coerce = v => {
    if (typeof v !== "string") return v instanceof Date ? new CtxDate(v.getTime()) : v;
    if (v[0] === "'") return v.slice(1);
    if (v.trim() !== "" && !isNaN(Number(v))) return Number(v);
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return new CtxDate(v + "T00:00:00+05:30");
    return v;
  };
  function makeSheet(name) {
    const g = []; let maxCols = columns;
    const at = (r, c) => (g[r - 1] && g[r - 1][c - 1] !== undefined ? g[r - 1][c - 1] : "");
    const put = (r, c, v) => { while (g.length < r) g.push([]); g[r - 1][c - 1] = coerce(v); };
    const filled = v => v !== "" && v !== undefined && v !== null;
    const sh = {
      hidden: [], getName: () => name, getMaxRows: () => 1000, getMaxColumns: () => maxCols,
      insertColumnsAfter: (_, n) => { maxCols += n; },
      getLastRow: () => { let n = g.length; while (n && !g[n - 1].some(filled)) n--; return n; },
      getLastColumn: () => g.reduce((m, r) => { let n = r.length; while (n && !filled(r[n - 1])) n--; return Math.max(m, n); }, 0),
      getRange: (r, c, nr = 1, nc = 1) => {
        if (c + nc - 1 > maxCols) throw new Error("The coordinates of the range are outside the dimensions of the sheet.");
        const range = {
          getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => at(r + i, c + j))),
          setValues: vals => { vals.forEach((row, i) => row.forEach((v, j) => put(r + i, c + j, v))); return range; },
          setValue: v => { put(r, c, v); return range; }
        };
        for (const m of ["setFontWeight", "setBackground", "setFontColor", "setWrap", "setDataValidation"]) range[m] = () => range;
        return range;
      },
      appendRow: vals => { const r = sh.getLastRow() + 1; vals.forEach((v, i) => put(r, i + 1, v)); },
      setFrozenRows() {}, setFrozenColumns() {}, hideColumns: (c, n) => sh.hidden.push([c, n]),
      grid: g
    };
    return sh;
  }
  const ss = {
    getSheetByName: n => sheets.get(n) || null, insertSheet: n => { const s = makeSheet(n); sheets.set(n, s); return s; },
    getSpreadsheetTimeZone: () => "Asia/Kolkata", getUrl: () => "https://sheet.example"
  };

  /* ---------- Razorpay ---------- */
  const rzp = { orders: new Map(), payments: new Map(), seq: 0 };
  rzp.pay = (orderId, status = "captured", over = {}) => {
    const o = rzp.orders.get(orderId), id = "pay_" + String(++rzp.seq).padStart(6, "0");
    const p = { id, order_id: orderId, amount: o.amount, currency: o.currency, status, method: "upi", created_at: Math.floor(env.now / 1000), error_description: status === "failed" ? "Payment declined" : null, ...over };
    rzp.payments.set(id, p); return p;
  };
  rzp.sign = (orderId, paymentId) => createHmac("sha256", KEY_SECRET).update(orderId + "|" + paymentId).digest("hex");
  function api(url, opt) {
    const path = new URL(url).pathname.replace("/v1", ""), body = opt.payload && JSON.parse(opt.payload);
    let m;
    if (opt.method === "post" && path === "/orders") {
      if (env.failOrders) return [500, { error: { description: "down" } }];
      const o = { id: "order_" + String(++rzp.seq).padStart(6, "0"), amount: body.amount, currency: body.currency, receipt: body.receipt, notes: body.notes }; rzp.orders.set(o.id, o); return [200, o];
    }
    if ((m = path.match(/^\/orders\/([^/]+)\/payments$/))) return [200, { items: [...rzp.payments.values()].filter(p => p.order_id === m[1]) }];
    if ((m = path.match(/^\/payments\/([^/]+)\/capture$/))) { const p = rzp.payments.get(m[1]); p.status = "captured"; return [200, p]; }
    if ((m = path.match(/^\/payments\/([^/]+)$/))) { const p = rzp.payments.get(m[1]); return p ? [200, p] : [400, { error: { description: "The id provided does not exist" } }]; }
    return [200, { items: [] }];
  }

  /* ---------- other Apps Script services ---------- */
  const props = new Map([["RAZORPAY_KEY_SECRET", KEY_SECRET], ["WEBHOOK_TOKEN", WEBHOOK_TOKEN]]), cache = new Map();
  const fmt = (d, tz, f) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(d.getTime())).map(x => [x.type, x.value]));
    const mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][p.month - 1];
    return f.replace(/yyyy|MMM|MM|dd|d|HH|mm/g, t => ({ yyyy: p.year, MMM: mon, MM: p.month, dd: p.day, d: String(+p.day), HH: p.hour, mm: p.minute })[t]);
  };
  const ui = { alert() {}, createMenu: () => { const m = { addItem: () => m, addToUi() {} }; return m; }, showModalDialog() {} };
  Object.assign(ctx, {
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss, openById: () => ss, flush() {},
      getUi: () => { if (!env.uiOpen) throw new Error("Cannot call SpreadsheetApp.getUi() from this context."); return ui; },
      newDataValidation: () => { const v = { requireValueInList: () => v, setAllowInvalid: () => v, build: () => ({}) }; return v; }
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (k === "RAZORPAY_KEY_ID" ? env.keyId : props.has(k) ? props.get(k) : null), setProperty: (k, v) => props.set(k, v) }) },
    CacheService: { getScriptCache: () => ({ get: k => { const e = cache.get(k); return e && e.until > env.now ? e.v : null; }, put: (k, v, s) => cache.set(k, { v, until: env.now + s * 1000 }) }) },
    LockService: { getScriptLock: () => ({ waitLock() { if (env.lockBusy) throw new Error("Lock timeout"); }, releaseLock() {} }) },
    UrlFetchApp: { fetch: (u, o) => { const [code, out] = api(u, o); return { getResponseCode: () => code, getContentText: () => JSON.stringify(out) }; } },
    MailApp: { getRemainingDailyQuota: () => env.quota, sendEmail: (to, subject, body) => { if (env.quota <= 0) throw new Error("Service invoked too many times for one day: email."); env.quota--; env.mails.push({ to, subject, body }); } },
    ContentService: { MimeType: { JSON: "json" }, createTextOutput: t => ({ text: t, setMimeType() { return this; } }) },
    HtmlService: { createHtmlOutputFromFile: () => { const h = { setWidth: () => h, setHeight: () => h }; return h; } },
    ScriptApp: { getProjectTriggers: () => [], deleteTrigger() {}, newTrigger: n => { const t = { timeBased: () => t, everyMinutes: () => t, create: () => env.triggers.push(n) }; return t; } },
    Utilities: {
      getUuid: () => randomUUID(), formatDate: fmt, base64Encode: s => Buffer.from(s).toString("base64"),
      computeHmacSha256Signature: (msg, key) => [...createHmac("sha256", key).update(msg).digest()].map(b => (b > 127 ? b - 256 : b))      // signed bytes, like Java
    }
  });
  vm.runInContext(source, ctx);

  const post = (body, parameter = {}) => JSON.parse(ctx.doPost({ parameter, postData: { contents: typeof body === "string" ? body : JSON.stringify(body) } }).text);
  return {
    env, ctx, rzp, sheets, props, post,
    get: parameter => JSON.parse(ctx.doGet({ parameter }).text),
    /** Calls a dashboard function the way google.script.run does: from an open Sheet, with plain JSON in and out. */
    admin: (fn, ...args) => { env.uiOpen = true; try { return JSON.parse(JSON.stringify(ctx[fn](...args))); } finally { env.uiOpen = false; } },
    /** Rows of a tab as objects keyed by header. */
    rows: name => { const s = sheets.get(name); if (!s) return []; const [head, ...rest] = s.grid; return rest.map(r => Object.fromEntries(head.map((h, i) => [h, r[i] === undefined ? "" : r[i]]))); },
    webhook: orderId => post({ payload: { payment: { entity: { order_id: orderId } } } }, { action: "webhook", token: WEBHOOK_TOKEN })
  };
}
