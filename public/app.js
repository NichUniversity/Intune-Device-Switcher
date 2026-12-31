const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let costCenters = [];
let lookup = null;        // { user, costCenter } used for the current device list
let previewedKey = "";    // what was last previewed, so Transfer matches it

async function api(url, options) {
  const r = await fetch(url, options);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `Request failed (${r.status})`);
  return body;
}
const post = (url, data) => api(url, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
});

function showError(msg) {
  $("formError").textContent = msg || "";
  $("formError").hidden = !msg;
}

function selectedIds() {
  return [...document.querySelectorAll('input[name="deviceSelect"]:checked')].map(x => x.value);
}

function currentKey() {
  return lookup ? JSON.stringify([lookup.user, $("ccSelect").value, selectedIds()]) : "";
}

function updateButtons() {
  const any = selectedIds().length > 0;
  $("previewBtn").disabled = !any || !$("ccSelect").value;
  $("applyBtn").disabled = !any || previewedKey !== currentKey();
}

function showManager() {
  const cc = costCenters.find(c => c.costCenter === $("ccSelect").value);
  $("managerName").textContent = cc ? cc.manager : "—";
  $("managerEmail").textContent = cc ? cc.email : "";
  previewedKey = "";
  updateButtons();
}

async function loadStatus() {
  const s = await api("/api/status");
  $("modeBadge").hidden = !s.demoMode;
  if (s.demoMode) {
    $("userInput").value = s.demoUser;
    $("resetBtn").hidden = false;
  }
  $("signinCard").hidden = s.signedIn;
  $("workArea").classList.toggle("locked", !s.signedIn);
  $("account").hidden = $("logoutBtn").hidden = !s.account;
  if (s.account) $("account").textContent = `Signed in as ${s.account.upn || s.account.name}`;
  const err = new URLSearchParams(location.search).get("signin_error");
  if (err) {
    $("signinError").textContent = err;
    $("signinError").hidden = false;
    history.replaceState(null, "", "/");
  }
  return s;
}

async function deviceCodeSignIn() {
  $("signinError").hidden = true;
  try {
    const d = await post("/auth/device/start", {});
    $("deviceCodeBox").hidden = false;
    $("deviceCodeBox").innerHTML = `Go to <a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.url)}</a> and enter this code:
      <div class="code">${esc(d.userCode)}</div><small class="muted">Waiting for you to finish signing in…</small>`;
    const poll = async () => {
      const r = await post("/auth/device/poll", {});
      if (r.status === "pending") return setTimeout(poll, (d.interval || 5) * 1000);
      $("deviceCodeBox").hidden = true;
      if (r.status === "done") return start();
      $("signinError").textContent = r.error || "Code expired. Try again.";
      $("signinError").hidden = false;
    };
    setTimeout(poll, (d.interval || 5) * 1000);
  } catch (err) {
    $("signinError").textContent = err.message;
    $("signinError").hidden = false;
  }
}

async function loadCostCenters() {
  costCenters = await api("/api/costcenters");
  $("ccSelect").innerHTML = `<option value="">Select a cost center…</option>` +
    costCenters.map(c => `<option value="${esc(c.costCenter)}">${esc(c.costCenter)} — ${esc(c.manager)}</option>`).join("");
}

async function findDevices(e) {
  e?.preventDefault();
  showError("");
  const user = $("userInput").value.trim();
  if (!$("ccSelect").value) return showError("Choose a cost center.");
  $("deviceBody").innerHTML = `<tr><td colspan="6" class="muted">Searching Intune…</td></tr>`;
  try {
    const cc = $("ccSelect").value;
    const { devices: rows, pending = [], total, pattern } = await api(`/api/devices?user=${encodeURIComponent(user)}&costCenter=${encodeURIComponent(cc)}`);
    lookup = { user };
    previewedKey = "";
    $("selectAll").checked = rows.length > 0;
    $("deviceBody").innerHTML = rows.length ? rows.map(d => `
      <tr>
        <td><input type="checkbox" name="deviceSelect" value="${esc(d.id)}" checked></td>
        <td><strong>${esc(d.deviceName)}</strong></td>
        <td>${esc(d.serialNumber || "—")}</td>
        <td>${esc(d.operatingSystem || "—")}</td>
        <td>${esc(d.userPrincipalName)}</td>
        <td>${d.lastSyncDateTime ? esc(new Date(d.lastSyncDateTime).toLocaleString()) : "—"}</td>
      </tr>`).join("")
      : `<tr><td colspan="6" class="muted">${total
          ? `None of ${esc(user)}'s ${total} devices start with ${esc(pattern)}.`
          : `No Intune devices have ${esc(user)} as their primary user.`}</td></tr>`;
    $("deviceNote").hidden = !total && !pending.length;
    $("deviceNote").textContent = `Showing ${rows.length} of ${total} devices for this user${pattern ? ` — only names starting with ${pattern}` : ""}.` +
      (pending.length ? ` Hidden because they were just transferred (Intune can take a few minutes to update): ${pending.map(p => p.deviceName).join(", ")}.` : "");
    $("results").className = "results empty";
    $("results").textContent = "Preview shows exactly what will change before anything is transferred.";
  } catch (err) {
    lookup = null;
    $("deviceNote").hidden = true;
    $("deviceBody").innerHTML = `<tr><td colspan="6" class="error">${esc(err.message)}</td></tr>`;
  }
  updateButtons();
}

function renderRows(rows, mode) {
  $("results").className = "results";
  $("results").innerHTML = rows.map(r => {
    const status = mode === "preview" ? (r.ok ? "Ready" : "Will skip") : r.status;
    const cls = { Ready: "ok", Done: "ok", Failed: "bad" }[status] || "skip";
    return `<div class="result-row">
      <strong>${esc(r.deviceName || r.id)}</strong> <span class="${cls}">${esc(status)}</span><br>
      ${r.ok && r.fromUser ? `${esc(r.fromUser)} → ${esc(r.toUser)}` : esc(r.message)}
      ${mode !== "preview" && r.status === "Failed" ? `<br><small class="error">${esc(r.message)}</small>` : ""}
    </div>`;
  }).join("");
}

function requestBody() {
  return { user: lookup.user, costCenter: $("ccSelect").value, deviceIds: selectedIds() };
}

async function preview() {
  $("previewBtn").disabled = true;
  $("previewBtn").textContent = "Previewing…";
  try {
    const rows = await post("/api/preview", requestBody());
    renderRows(rows, "preview");
    previewedKey = rows.some(r => r.ok) ? currentKey() : "";
  } catch (err) {
    $("results").className = "results";
    $("results").innerHTML = `<span class="error">${esc(err.message)}</span>`;
  }
  $("previewBtn").textContent = "Preview";
  updateButtons();
  $("results").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function apply() {
  $("applyBtn").disabled = true;
  $("applyBtn").textContent = "Transferring…";
  try {
    renderRows(await post("/api/apply", requestBody()), "apply");
  } catch (err) {
    $("results").className = "results";
    $("results").innerHTML = `<span class="error">${esc(err.message)}</span>`;
  }
  $("applyBtn").textContent = "Transfer devices";
  previewedKey = "";
  await refreshAudit();
  // Refresh the list so transferred devices drop off
  const keepResults = $("results").innerHTML;
  await findDevices();
  $("results").className = "results";
  $("results").innerHTML = keepResults;
}

async function refreshAudit() {
  const rows = await api("/api/audit");
  if (!rows.length) {
    $("audit").className = "results empty";
    $("audit").textContent = "No changes yet.";
    return;
  }
  $("audit").className = "results";
  $("audit").innerHTML = rows.map(r => `<div class="result-row">
    <strong>${esc(r.deviceName)}</strong> (cost center ${esc(r.costCenter)})
    <span class="${r.status === "Done" ? "ok" : "bad"}">${esc(r.status)}</span>
    ${r.mode === "demo" ? `<span class="muted">demo</span>` : r.by ? `<span class="muted">by ${esc(r.by)}</span>` : ""}<br>
    ${esc(r.fromUser)} → ${esc(r.toUser)}${r.error ? `<br><small class="error">${esc(r.error)}</small>` : ""}<br>
    <small class="muted">${esc(new Date(r.time).toLocaleString())}</small>
  </div>`).join("");
}

$("lookupForm").addEventListener("submit", findDevices);
$("ccSelect").addEventListener("change", () => {
  showManager();
  // Re-filter the list for the new cost center if devices were already looked up
  if (lookup && $("ccSelect").value) findDevices();
});
$("userInput").addEventListener("input", () => { previewedKey = ""; updateButtons(); });
$("deviceBody").addEventListener("change", () => { previewedKey = ""; updateButtons(); });
$("selectAll").addEventListener("change", e => {
  document.querySelectorAll('input[name="deviceSelect"]').forEach(cb => { cb.checked = e.target.checked; });
  previewedKey = "";
  updateButtons();
});
$("previewBtn").addEventListener("click", preview);
$("applyBtn").addEventListener("click", apply);
$("resetBtn").addEventListener("click", async () => {
  await post("/api/reset", {});
  lookup = null;
  previewedKey = "";
  $("deviceBody").innerHTML = `<tr><td colspan="6" class="muted">Demo reset. Choose Find devices.</td></tr>`;
  $("results").className = "results empty";
  $("results").textContent = "Preview shows exactly what will change before anything is transferred.";
  updateButtons();
  await refreshAudit();
});

$("deviceCodeBtn").addEventListener("click", deviceCodeSignIn);
$("logoutBtn").addEventListener("click", async () => {
  await post("/auth/logout", {});
  location.reload();
});

async function start() {
  await loadStatus();
  await loadCostCenters().catch(err => showError(err.message));
  await refreshAudit();
}
start().catch(err => showError(err.message));
