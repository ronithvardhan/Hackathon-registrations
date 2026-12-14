/**
 * Try the whole spot flow in a browser with nothing real: node tests/dev-server.mjs → http://localhost:5174/spot-registration
 * The dashboard is at /admin-preview (only here; in production it opens inside the Google Sheet). Razorpay is a fake two-button window.
 */
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { createBackend } from "./fake-apps-script.mjs";

const b = createBackend(), read = f => readFileSync(new URL("../" + f, import.meta.url), "utf8");
b.ctx.setup();
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
const first = b.admin("spotAdminCreate", { college: "ABC College of Engineering", rep: "Ravi Kumar", date: today });
const EXEC = /https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec/g;
const checkout = `window.Razorpay=function(o){var on={};this.on=function(k,f){on[k]=f};this.open=function(){
  var d=document.createElement("div");d.id="fakeRzp";d.style.cssText="position:fixed;inset:0;background:#000c;display:grid;place-content:center;gap:12px;z-index:99";
  [["Pay ₹"+o.amount/100+" (test)","captured"],["Fail payment","failed"],["Close",""]].forEach(function(x){var e=document.createElement("button");e.textContent=x[0];e.style.cssText="padding:16px 28px;font-size:18px";
    e.onclick=function(){d.remove();if(!x[1])return o.modal.ondismiss();fetch("/fake-pay?order="+o.order_id+"&status="+x[1]).then(function(r){return r.json()}).then(function(p){
      if(x[1]==="failed"){on["payment.failed"]({error:{description:"Payment declined"}});return o.modal.ondismiss()}o.handler(p)})};d.appendChild(e)});document.body.appendChild(d)}};`;
const bridge = `<script>window.google={script:{run:(function mk(ok,no){return new Proxy({},{get:function(_,k){
  if(k==="withSuccessHandler")return function(f){return mk(f,no)};if(k==="withFailureHandler")return function(f){return mk(ok,f)};
  return function(){fetch("/fake-admin",{method:"POST",body:JSON.stringify([k].concat([].slice.call(arguments)))}).then(function(r){return r.json()}).then(function(j){j.error?no(new Error(j.error)):ok(j.value)})}}})})()}};</script>`;

createServer((req, res) => {
  const u = new URL(req.url, "http://localhost"); let body = "";
  const out = (type, s, code = 200) => { res.writeHead(code, { "Content-Type": type + "; charset=utf-8" }); res.end(s); };
  req.on("data", d => (body += d)).on("end", () => {
    const html = f => out("text/html", read(f).replace(EXEC, "/exec").replace("https://checkout.razorpay.com/v1/checkout.js", "/fake-checkout.js"));
    if (u.pathname === "/exec") return setTimeout(() => out("application/json", JSON.stringify(req.method === "POST" ? b.post(body, Object.fromEntries(u.searchParams)) : b.get({}))), 350);
    if (u.pathname === "/fake-checkout.js") return out("text/javascript", checkout);
    if (u.pathname === "/fake-pay") { const o = u.searchParams.get("order"), p = b.rzp.pay(o, u.searchParams.get("status")); return out("application/json", JSON.stringify({ razorpay_order_id: o, razorpay_payment_id: p.id, razorpay_signature: b.rzp.sign(o, p.id) })); }
    if (u.pathname === "/fake-admin") { const [fn, ...args] = JSON.parse(body); try { out("application/json", JSON.stringify({ value: b.admin(fn, ...args) })); } catch (e) { out("application/json", JSON.stringify({ error: e.message })); } return; }
    if (u.pathname === "/admin-preview") return out("text/html", read("apps-script/SpotAdmin.html").replace("<head>", "<head>" + bridge));
    if (u.pathname === "/") return html("index.html");
    if (u.pathname === "/spot-registration" && existsSync(new URL("../spot-registration.html", import.meta.url))) return html("spot-registration.html");
    out("text/plain", "Not found", 404);
  });
}).listen(5174, "127.0.0.1", () => console.log("http://localhost:5174/spot-registration  access code: " + first.code));
