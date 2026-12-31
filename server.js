require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
// `npm start` passes --live, `npm run demo` passes --demo; otherwise DEMO_MODE in .env decides.
const DEMO_MODE = process.argv.includes("--demo") ? true
  : process.argv.includes("--live") ? false
  : String(process.env.DEMO_MODE || "true").toLowerCase() === "true";
// Optional: TENANT_ID pins sign-in to your tenant. CLIENT_ID overrides the sign-in app.
const { TENANT_ID, CLIENT_ID } = process.env;

// Demo mode always uses the fake example list, so real names never show up in a demo.
const MAPPINGS_FILE = path.join(__dirname, "data", DEMO_MODE ? "mappings.example.json" : "mappings.json");
const AUDIT_FILE = path.join(__dirname, "data", "audit.log");
const GRAPH = "https://graph.microsoft.com";

// ---------------------------------------------------------------------------
// Cost center -> manager list
// Copy data/mappings.example.json to data/mappings.json and add your own. Each entry can be either
//   "1001": "manager@domain"                                  or
//   "1001": { "manager": "Display Name", "email": "manager@domain" }
// The file is re-read on every request, so new entries show up without a restart.
// ---------------------------------------------------------------------------
function loadMappings() {
  if (!fs.existsSync(MAPPINGS_FILE)) {
    throw httpError(500, "No cost centers yet. Copy data/mappings.example.json to data/mappings.json, add your managers, then refresh.");
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(MAPPINGS_FILE, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw httpError(500, `data/${path.basename(MAPPINGS_FILE)} isn't valid JSON: ${err.message}`);
  }
  const out = Object.create(null);
  for (const [cc, v] of Object.entries(raw)) {
    const email = typeof v === "string" ? v : v.email;
    const manager = typeof v === "string" ? v : v.manager || v.email;
    if (email) out[String(cc).trim()] = { costCenter: String(cc).trim(), manager, email: email.trim() };
  }
  return out;
}

// Which devices belong to a cost center is decided by the device name.
// DEVICE_NAME_PREFIX is a name prefix with {cc} standing for the cost center,
// e.g. "PC-{cc}-" means cost center 1001 owns devices named PC-1001-...
// Leave it empty to list every device the user has.
const DEVICE_NAME_PREFIX = process.env.DEVICE_NAME_PREFIX ?? "PC-{cc}-";
const prefixFor = costCenter => DEVICE_NAME_PREFIX.split("{cc}").join(costCenter);
const matchesCostCenter = (deviceName, costCenter) =>
  !DEVICE_NAME_PREFIX || String(deviceName || "").toUpperCase().startsWith(prefixFor(costCenter).toUpperCase());

const EMAIL_RE = /^[^\s@'"]+@[^\s@'"]+\.[^\s@'"]+$/;
const norm = s => String(s || "").trim().toLowerCase();

// ---------------------------------------------------------------------------
// Audit log (data/audit.log, one JSON object per line) so changes survive restarts
// ---------------------------------------------------------------------------
function writeAudit(event) {
  fs.appendFileSync(AUDIT_FILE, JSON.stringify(event) + "\n");
}
function readAudit(limit = 100) {
  if (!fs.existsSync(AUDIT_FILE)) return [];
  return fs.readFileSync(AUDIT_FILE, "utf8").split("\n").filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean).reverse().slice(0, limit);
}

// ---------------------------------------------------------------------------
// DEMO backend: in-memory fake devices, no Microsoft calls
// ---------------------------------------------------------------------------
const DEMO_USER = "demo.user@contoso.com";
const demoSeed = [
  { id: "demo-1", deviceName: "PC-1001-0042", serialNumber: "SN100142", operatingSystem: "Windows" },
  { id: "demo-2", deviceName: "PC-1001-0057", serialNumber: "SN100157", operatingSystem: "Windows" },
  { id: "demo-3", deviceName: "PC-2002-0013", serialNumber: "SN200213", operatingSystem: "Windows" },
  { id: "demo-4", deviceName: "PC-3003-0101", serialNumber: "SN300301", operatingSystem: "Windows" },
  { id: "demo-5", deviceName: "LAPTOP-SPARE-01", serialNumber: "SN999901", operatingSystem: "Windows" }
];
let demoDevices = demoSeed.map(d => ({ ...d, userPrincipalName: DEMO_USER }));

const demo = {
  async findDevices(upn) {
    return demoDevices.filter(d => norm(d.userPrincipalName) === norm(upn)).map(d => ({ ...d }));
  },
  async getDevice(id) {
    const d = demoDevices.find(x => x.id === id);
    return d ? { ...d } : null;
  },
  async getUser(upn) {
    return { id: `demo-user:${norm(upn)}`, displayName: upn, userPrincipalName: upn };
  },
  async setPrimaryUser(deviceId, user) {
    const d = demoDevices.find(x => x.id === deviceId);
    d.userPrincipalName = user.userPrincipalName;
  }
};

// ---------------------------------------------------------------------------
// LIVE backend: Microsoft Graph, signed in as the person using the page.
// No app registration needed: it uses Microsoft's own "Microsoft Graph Command Line
// Tools" sign-in app (the same one Connect-MgGraph uses). Changes are made with the
// signed-in person's Intune rights and show under their name in Intune's audit log.
// ---------------------------------------------------------------------------
const SIGNIN_CLIENT_ID = CLIENT_ID || "14d82eec-204b-4c2f-b7e8-296a70dab67e";
const AUTHORITY = `https://login.microsoftonline.com/${TENANT_ID || "organizations"}/oauth2/v2.0`;
const SCOPES = [
  "https://graph.microsoft.com/DeviceManagementManagedDevices.ReadWrite.All",
  "https://graph.microsoft.com/User.ReadBasic.All",
  "offline_access", "openid", "profile"
].join(" ");
const REDIRECT_URI = `http://localhost:${PORT}`;

let session = null;      // { access, refresh, expires, account: { name, upn } }
let pendingLogin = null; // { state, verifier }
let deviceFlow = null;   // { device_code, interval, expires }

function decodeIdToken(idToken) {
  try {
    const c = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
    return { name: c.name || "", upn: c.preferred_username || c.upn || "" };
  } catch { return { name: "", upn: "" }; }
}

async function tokenRequest(params) {
  const r = await fetch(`${AUTHORITY}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: SIGNIN_CLIENT_ID, scope: SCOPES, ...params })
  });
  return { ok: r.ok, body: await r.json() };
}

function saveSession(t) {
  session = {
    access: t.access_token,
    refresh: t.refresh_token || session?.refresh,
    expires: Date.now() + t.expires_in * 1000,
    account: t.id_token ? decodeIdToken(t.id_token) : session?.account
  };
}

async function getToken() {
  if (!session) throw httpError(401, "Sign in with your work account first.");
  if (Date.now() < session.expires - 60_000) return session.access;
  const { ok, body } = await tokenRequest({ grant_type: "refresh_token", refresh_token: session.refresh });
  if (!ok) { session = null; throw httpError(401, "Your sign-in expired. Sign in again."); }
  saveSession(body);
  return session.access;
}

async function graph(method, url, body) {
  const full = url.startsWith("http") ? url : GRAPH + url;
  const r = await fetch(full, {
    method,
    headers: {
      Authorization: `Bearer ${await getToken()}`,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (r.status === 404) return null;
  if (!r.ok) {
    let msg = `${r.status}`;
    try { const j = await r.json(); msg = j.error?.message || msg; } catch {}
    throw new Error(`Graph ${method} failed: ${msg}`);
  }
  return r.status === 204 ? {} : r.json();
}

const DEVICE_FIELDS = "id,deviceName,serialNumber,userPrincipalName,operatingSystem,model,lastSyncDateTime";

const live = {
  async findDevices(upn) {
    const filter = encodeURIComponent(`userPrincipalName eq '${upn.replace(/'/g, "''")}'`);
    let url = `/v1.0/deviceManagement/managedDevices?$filter=${filter}&$select=${DEVICE_FIELDS}`;
    const out = [];
    while (url) {
      const page = await graph("GET", url);
      out.push(...(page?.value || []));
      url = page?.["@odata.nextLink"];
    }
    return out;
  },
  async getDevice(id) {
    return graph("GET", `/v1.0/deviceManagement/managedDevices/${encodeURIComponent(id)}?$select=${DEVICE_FIELDS}`);
  },
  async getUser(upn) {
    return graph("GET", `/v1.0/users/${encodeURIComponent(upn)}?$select=id,displayName,userPrincipalName`);
  },
  async setPrimaryUser(deviceId, user) {
    // Setting the primary user is only exposed on the Graph beta endpoint.
    await graph("POST", `/beta/deviceManagement/managedDevices('${encodeURIComponent(deviceId)}')/users/$ref`, {
      "@odata.id": `${GRAPH}/beta/users/${user.id}`
    });
  }
};

const backend = DEMO_MODE ? demo : live;

// Intune's device search can keep showing the old primary user for a few minutes after a
// change. Use the audit log to recognise devices this app already moved, so they aren't
// listed (or transferred) again while Intune catches up.
const PENDING_WINDOW_MS = 2 * 60 * 60 * 1000;
function recentTransfer(device) {
  const cutoff = Date.now() - PENDING_WINDOW_MS;
  const mode = DEMO_MODE ? "demo" : "live";
  return readAudit(1000).find(e =>
    e.status === "Done" && e.mode === mode && Date.parse(e.time) > cutoff &&
    (e.deviceId ? e.deviceId === device.id : e.deviceName === device.deviceName) &&
    norm(e.fromUser) === norm(device.userPrincipalName)
  ) || null;
}

// ---------------------------------------------------------------------------
// Shared transfer logic
// ---------------------------------------------------------------------------
function validateRequest(body) {
  const user = String(body.user || "").trim();
  const costCenter = String(body.costCenter || "").trim();
  const deviceIds = Array.isArray(body.deviceIds) ? body.deviceIds.map(String) : [];
  const mappings = loadMappings();
  if (!EMAIL_RE.test(user)) throw httpError(400, "Enter a valid email for the current primary user.");
  if (!mappings[costCenter]) throw httpError(400, `Cost center "${costCenter}" isn't in the list.`);
  if (!deviceIds.length) throw httpError(400, "Select at least one device.");
  return { user, costCenter, deviceIds, target: mappings[costCenter] };
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// Builds the plan for each device and re-checks that the device really belongs
// to the user that was entered, so the page can't be used to move other devices.
async function plan({ user, costCenter, deviceIds, target }) {
  const rows = [];
  for (const id of deviceIds) {
    const d = await backend.getDevice(id);
    if (!d) { rows.push({ id, ok: false, message: "Device not found in Intune." }); continue; }
    const base = {
      id, deviceName: d.deviceName, serialNumber: d.serialNumber,
      fromUser: d.userPrincipalName, toUser: target.email, toManager: target.manager, costCenter
    };
    if (norm(d.userPrincipalName) !== norm(user)) {
      rows.push({ ...base, ok: false, message: `Primary user is ${d.userPrincipalName || "(none)"}, not ${user}.` });
      continue;
    }
    if (norm(d.userPrincipalName) === norm(target.email)) {
      rows.push({ ...base, ok: false, message: "Already assigned to this manager." });
      continue;
    }
    const done = recentTransfer(d);
    if (done) {
      rows.push({ ...base, ok: false, message: `Already moved to ${done.toUser} at ${new Date(done.time).toLocaleTimeString()} — Intune is still updating.` });
      continue;
    }
    if (!matchesCostCenter(d.deviceName, costCenter)) {
      rows.push({ ...base, ok: false, message: `Name doesn't start with ${prefixFor(costCenter)}, so it isn't a ${costCenter} device.` });
      continue;
    }
    rows.push({ ...base, ok: true, message: `Will move to ${target.manager} (${target.email})` });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
const app = express();
app.disable("x-powered-by");

// Only answer requests from this computer (IPv4 or IPv6 localhost). Everyone using the
// page acts as whoever is signed in, so it shouldn't be reachable from the network.
// Set ALLOW_NETWORK=true in .env to turn this off.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
// The Host check stops a malicious website from pointing its own domain name at this
// computer and using the app through your browser (DNS rebinding).
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
app.use((req, res, next) => {
  if (String(process.env.ALLOW_NETWORK).toLowerCase() === "true") return next();
  if (LOOPBACK.has(req.socket.remoteAddress) && LOCAL_HOST.test(req.headers.host || "")) return next();
  res.status(403).send("This app can only be used on the computer it is running on.");
});
app.use(express.json());

const wrap = fn => (req, res) => fn(req, res).catch(err => {
  res.status(err.status || 500).json({ error: err.message });
});

// --- Sign-in (browser redirect, PKCE) ---------------------------------------
// Microsoft sends the browser back to http://localhost:<port>/?code=...
app.get("/", wrap(async (req, res) => {
  if (!req.query.code && !req.query.error) return res.sendFile(path.join(__dirname, "public", "index.html"));
  const fail = msg => res.redirect("/?signin_error=" + encodeURIComponent(msg));
  if (req.query.error) return fail(req.query.error_description || req.query.error);
  if (!pendingLogin || req.query.state !== pendingLogin.state) return fail("Sign-in expired. Try again.");
  const { ok, body } = await tokenRequest({
    grant_type: "authorization_code", code: req.query.code,
    redirect_uri: REDIRECT_URI, code_verifier: pendingLogin.verifier
  });
  pendingLogin = null;
  if (!ok) return fail(body.error_description || body.error);
  saveSession(body);
  res.redirect("/");
}));

app.get("/auth/login", (_req, res) => {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const state = crypto.randomBytes(16).toString("base64url");
  pendingLogin = { verifier, state };
  const q = new URLSearchParams({
    client_id: SIGNIN_CLIENT_ID, response_type: "code", redirect_uri: REDIRECT_URI,
    scope: SCOPES, state, prompt: "select_account",
    code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256"
  });
  res.redirect(`${AUTHORITY}/authorize?${q}`);
});

// --- Sign-in fallback: device code (if the redirect is blocked) --------------
app.post("/auth/device/start", wrap(async (_req, res) => {
  const r = await fetch(`${AUTHORITY}/devicecode`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: SIGNIN_CLIENT_ID, scope: SCOPES })
  });
  const b = await r.json();
  if (!r.ok) throw httpError(400, b.error_description || b.error);
  deviceFlow = { device_code: b.device_code, interval: b.interval, expires: Date.now() + b.expires_in * 1000 };
  res.json({ userCode: b.user_code, url: b.verification_uri, interval: b.interval });
}));

app.post("/auth/device/poll", wrap(async (_req, res) => {
  if (!deviceFlow || Date.now() > deviceFlow.expires) return res.json({ status: "expired" });
  const { ok, body } = await tokenRequest({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: deviceFlow.device_code
  });
  if (ok) { saveSession(body); deviceFlow = null; return res.json({ status: "done" }); }
  if (body.error === "authorization_pending" || body.error === "slow_down") return res.json({ status: "pending" });
  deviceFlow = null;
  res.json({ status: "error", error: body.error_description || body.error });
}));

app.post("/auth/logout", (_req, res) => { session = null; res.json({ ok: true }); });

app.use(express.static(path.join(__dirname, "public")));

app.get("/api/status", (_req, res) => {
  res.json({
    demoMode: DEMO_MODE,
    demoUser: DEMO_MODE ? DEMO_USER : "",
    signedIn: DEMO_MODE || Boolean(session),
    account: session?.account || null
  });
});

app.get("/api/costcenters", wrap(async (_req, res) => {
  res.json(Object.values(loadMappings()).sort((a, b) => a.costCenter.localeCompare(b.costCenter)));
}));

app.get("/api/devices", wrap(async (req, res) => {
  const user = String(req.query.user || "").trim();
  if (!EMAIL_RE.test(user)) throw httpError(400, "Enter a valid email address.");
  const costCenter = String(req.query.costCenter || "").trim();
  if (!loadMappings()[costCenter]) throw httpError(400, "Choose a cost center from the list.");
  const all = await backend.findDevices(user);
  const matching = all
    .filter(d => matchesCostCenter(d.deviceName, costCenter))
    .sort((a, b) => String(a.deviceName).localeCompare(String(b.deviceName)));
  const devices = [], pending = [];
  for (const d of matching) {
    const done = recentTransfer(d);
    if (done) pending.push({ deviceName: d.deviceName, toUser: done.toUser, time: done.time });
    else devices.push(d);
  }
  res.json({ devices, pending, total: all.length - pending.length, pattern: DEVICE_NAME_PREFIX ? prefixFor(costCenter) : "" });
}));

app.post("/api/preview", wrap(async (req, res) => {
  res.json(await plan(validateRequest(req.body)));
}));

app.post("/api/apply", wrap(async (req, res) => {
  const by = DEMO_MODE ? "demo" : session?.account?.upn || "";
  const reqd = validateRequest(req.body);
  const targetUser = await backend.getUser(reqd.target.email);
  if (!targetUser) throw httpError(400, `Manager account ${reqd.target.email} wasn't found in Entra ID. Check data/mappings.json.`);

  const rows = await plan(reqd);
  const results = [];
  for (const row of rows) {
    if (!row.ok) { results.push({ ...row, status: "Skipped" }); continue; }
    try {
      await backend.setPrimaryUser(row.id, targetUser);
      results.push({ ...row, status: "Done" });
      writeAudit({
        time: new Date().toISOString(), mode: DEMO_MODE ? "demo" : "live",
        deviceId: row.id, deviceName: row.deviceName, serialNumber: row.serialNumber, costCenter: row.costCenter,
        fromUser: row.fromUser, toUser: targetUser.userPrincipalName, status: "Done", by
      });
    } catch (err) {
      results.push({ ...row, status: "Failed", message: err.message });
      writeAudit({
        time: new Date().toISOString(), mode: DEMO_MODE ? "demo" : "live",
        deviceId: row.id, deviceName: row.deviceName, serialNumber: row.serialNumber, costCenter: row.costCenter,
        fromUser: row.fromUser,
        toUser: targetUser.userPrincipalName, status: "Failed", error: err.message, by
      });
    }
  }
  res.json(results);
}));

app.get("/api/audit", (_req, res) => res.json(readAudit()));

app.post("/api/reset", (_req, res) => {
  if (!DEMO_MODE) return res.status(400).json({ error: "Reset is only available in demo mode." });
  demoDevices = demoSeed.map(d => ({ ...d, userPrincipalName: DEMO_USER }));
  if (fs.existsSync(AUDIT_FILE)) {
    const keep = fs.readFileSync(AUDIT_FILE, "utf8").split("\n").filter(Boolean)
      .filter(l => { try { return JSON.parse(l).mode !== "demo"; } catch { return true; } });
    fs.writeFileSync(AUDIT_FILE, keep.map(l => l + "\n").join(""));
  }
  res.json({ ok: true });
});

module.exports = { app, live, demo, _setSession: s => { session = s; } };

if (require.main === module) {
  const server = app.listen(PORT, () => {
    console.log(`The Intune Switcher 3000 is running at http://localhost:${PORT}`);
    console.log(DEMO_MODE ? "DEMO MODE - no Intune changes will be made" : "LIVE MODE - changes are made in Intune");
    console.log("Leave this window open. Press Ctrl+C to stop.");
  });
  server.on("error", err => {
    if (err.code === "EADDRINUSE") {
      console.error(`\nPort ${PORT} is already in use - another copy of the app is probably still running.`);
      console.error("Close it (or run: Stop-Process -Name node -Force) and try again.");
    } else {
      console.error(err);
    }
    process.exit(1);
  });
}
