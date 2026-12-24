const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const isScreen = params.has("screen");
const adminKey = params.get("key"); // /?screen&key=XXXX shows remove buttons
document.body.classList.toggle("screen", isScreen);

const SESSION_STORAGE_KEY = "vit_lf_agent_session_id";
let sessionId = localStorage.getItem(SESSION_STORAGE_KEY) || "";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function ago(iso) {
  const s = Math.max(1, Math.round((Date.now() - new Date(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function renderSteps(steps = []) {
  if (!steps.length) return "";
  return `<ul class="steps">${steps
    .map((st) => `<li><code>${esc(st.tool)}</code> ${esc(st.detail)}</li>`)
    .join("")}</ul>`;
}

// Mode, Agent engine & Watchdog badges
async function loadHealth() {
  const b = $("#mode");
  const ab = $("#agentBadge");
  const wb = $("#watchdogBadge");
  try {
    const h = await (await fetch("/api/health")).json();
    b.textContent =
      h.mode === "easy" ? "⚡ Easy Mode · Amplify"
      : h.mode === "local" ? "🧪 Local Demo"
      : "🛠️ Manual Mode · EC2";
    b.dataset.mode = h.mode;
    if (h.agent) {
      ab.textContent = h.agent.mode === "local" ? "🤖 Local Agent" : `🤖 Agent · ${h.agent.modelId.includes("nova") ? "Bedrock Nova" : "Bedrock"}`;
    }
    if (wb && h.watchdog?.lastRunAt) {
      wb.textContent = `🛡️ Watchdog · ${ago(h.watchdog.lastRunAt)}`;
    }
  } catch {
    b.textContent = "Offline";
    ab.textContent = "🤖 Agent Offline";
  }
}

function card(i) {
  const photo = i.photoUrl
    ? `<img src="${i.photoUrl}" alt="${esc(i.title)}" loading="lazy" />`
    : `<div class="nophoto">📦</div>`;
  const action =
    i.status === "claimed"
      ? `<span class="tag">✅ Claimed${i.claimedBy ? " by " + esc(i.claimedBy) : ""}</span>`
      : isScreen ? `<span class="tag wait">Waiting for owner</span>`
      : `<button data-claim="${i.id}" data-question="${esc(i.claimQuestion || "")}">This is mine!</button>`;
  const remove = isScreen && adminKey ? `<button class="remove" data-remove="${i.id}">✕</button>` : "";
  const catPill = i.category ? `<span class="pill">${esc(i.category)}</span>` : "";
  const lockPill = i.claimQuestion && i.status === "waiting" ? `<span class="pill lock">🔒 Verified claim</span>` : "";
  const tagsHtml = (i.tags || []).slice(0, 4).map((t) => `<span class="chip">#${esc(t)}</span>`).join("");
  const safetyHtml = i.aiSafetyNote ? `<p class="safety">⚠️ ${esc(i.aiSafetyNote)}</p>` : "";

  return `<article class="card ${i.status}">${remove}${photo}
    <div class="body">
      <div class="pill-row">${catPill}${lockPill}</div>
      <h3>#${i.id} · ${esc(i.title)}</h3>
      <p>📍 ${esc(i.location)}</p>
      <p class="meta">${i.postedBy ? "by " + esc(i.postedBy) + " · " : ""}${ago(i.createdAt)}</p>
      ${tagsHtml ? `<div class="chips">${tagsHtml}</div>` : ""}
      ${safetyHtml}
      ${action}
    </div></article>`;
}

let allItems = [];
let lastItemsJson = "";

function renderFilteredItems() {
  const q = ($("#searchBox")?.value || "").trim().toLowerCase();
  const cat = $("#categoryFilter")?.value || "";
  const filtered = allItems.filter((i) => {
    if (cat && i.category !== cat) return false;
    if (!q) return true;
    const hay = `${i.id} ${i.title} ${i.location} ${i.category} ${(i.tags || []).join(" ")}`.toLowerCase();
    return hay.includes(q);
  });

  $("#count").textContent = allItems.length;
  $("#items").innerHTML = filtered.length
    ? filtered.map(card).join("")
    : `<p class="empty">${allItems.length ? "No items match your filter." : "Nothing posted yet. Be the first!"}</p>`;
}

async function loadItems() {
  try {
    const r = await fetch("/api/items");
    if (!r.ok) return;
    const items = await r.json();
    const json = JSON.stringify(items);
    if (json === lastItemsJson) return;
    lastItemsJson = json;
    allItems = items;
    renderFilteredItems();
  } catch { /* retry on next poll */ }
}

function renderChatHistory(history = []) {
  const thread = $("#chatThread");
  if (!thread) return;
  if (!history.length) {
    thread.hidden = true;
    thread.innerHTML = "";
    return;
  }
  thread.hidden = false;
  thread.innerHTML = history
    .map((h) => `
      <div class="chat-msg ${h.role === "assistant" ? "bot" : "user"}">
        <div class="chat-role">${h.role === "assistant" ? "🤖 Campus Agent" : "🧑 You"}</div>
        <p>${esc(h.text)}</p>
        ${h.steps?.length ? renderSteps(h.steps) : ""}
      </div>
    `)
    .join("");
  thread.scrollTop = thread.scrollHeight;
}

async function loadSession() {
  if (!sessionId || isScreen) return;
  try {
    const r = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}`);
    if (!r.ok) return;
    const data = await r.json();
    if (data.ownerName && $("#conciergeName") && !$("#conciergeName").value) {
      $("#conciergeName").value = data.ownerName;
    }
    renderChatHistory(data.history || []);
  } catch { /* ignore */ }
}

let lastActionsJson = "";
async function loadActions() {
  try {
    const r = await fetch("/api/agent/actions");
    if (!r.ok) return;
    const actions = await r.json();
    const json = JSON.stringify(actions);
    if (json === lastActionsJson) return;
    lastActionsJson = json;

    const el = $("#actionsList");
    if (!el) return;
    el.innerHTML = actions.length
      ? actions.map((a) => {
          const statusClass = a.status === "pending" ? "wait" : a.status === "approved" ? "match" : "";
          const badge = `<span class="pill ${statusClass}">${esc(a.actionType)} · ${a.confidence}%</span>`;
          const controls = !isScreen && a.status === "pending"
            ? `<div class="action-btns">
                <button type="button" class="mini primary-mini" data-approve-action="${a.id}" data-action-type="${esc(a.actionType)}" data-question="${esc(a.payload?.question || "")}">✓ Approve &amp; Run</button>
                <button type="button" class="mini" data-dismiss-action="${a.id}">Dismiss</button>
              </div>`
            : `<span class="meta">Status: ${esc(a.status)}</span>`;
          return `<div class="feed-item ${a.status === "pending" ? "pending-action" : ""}">
            <div class="feed-top">${badge}<span class="meta">${ago(a.createdAt)}</span></div>
            <p class="feed-title">${esc(a.title)}</p>
            <p class="meta">${esc(a.rationale)}</p>
            ${controls}
          </div>`;
        }).join("")
      : `<p class="empty">No proposed actions yet — the watchdog &amp; concierge add proposals here.</p>`;
  } catch { /* ignore */ }
}

let lastWatchesJson = "";
async function loadWatches() {
  try {
    const r = await fetch("/api/agent/watches");
    if (!r.ok) return;
    const watches = await r.json();
    const json = JSON.stringify(watches);
    if (json === lastWatchesJson) return;
    lastWatchesJson = json;

    const el = $("#watches");
    el.innerHTML = watches.length
      ? watches.map((w) => {
          const badge = w.status === "matched"
            ? `<span class="pill match">✨ MATCHED ${w.matchScore || ""}%</span>`
            : w.status === "resolved"
            ? `<span class="pill">✅ Resolved</span>`
            : `<span class="pill wait">👀 Watching</span>`;
          const matchLine = w.matchedItemTitle
            ? `<p class="match-note">Matched with <strong>${esc(w.matchedItemTitle)}</strong> (${esc(w.matchedItemLocation || "campus")}) · ${esc(w.matchReason || "")}</p>`
            : "";
          const resolveBtn = !isScreen && w.status !== "resolved"
            ? `<button type="button" class="mini" data-resolve-watch="${w.id}">Mark resolved</button>`
            : "";
          return `<div class="feed-item ${esc(w.status)}">
            <div class="feed-top">${badge}<span class="meta">${w.ownerName ? esc(w.ownerName) + " · " : ""}${ago(w.createdAt)}</span></div>
            <p class="feed-title">${esc(w.description)}</p>
            ${matchLine}
            ${resolveBtn}
          </div>`;
        }).join("")
      : `<p class="empty">No active lost watches yet.</p>`;
  } catch { /* ignore */ }
}

let lastActivityJson = "";
async function loadActivity() {
  try {
    const r = await fetch("/api/agent/activity");
    if (!r.ok) return;
    const data = await r.json();
    if (data.watchdog?.lastRunAt && $("#watchdogBadge")) {
      $("#watchdogBadge").textContent = `🛡️ Watchdog · ${ago(data.watchdog.lastRunAt)}`;
    }
    if (data.stats) {
      if ($("#statWaiting")) $("#statWaiting").textContent = data.stats.waitingItems;
      if ($("#statWatches")) $("#statWatches").textContent = data.stats.watchingCount;
      if ($("#statMatched")) $("#statMatched").textContent = data.stats.matchedCount;
      if ($("#statPendingActions")) $("#statPendingActions").textContent = data.stats.pendingActionsCount || 0;
    }
    const json = JSON.stringify(data.logs);
    if (json === lastActivityJson) return;
    lastActivityJson = json;

    $("#activity").innerHTML = (data.logs || []).length
      ? data.logs.map((l) => `
          <div class="feed-item">
            <div class="feed-top">
              <span class="pill">${esc(l.action)}</span>
              <span class="meta">${esc(l.engine)} · ${ago(l.createdAt)}</span>
            </div>
            <p class="feed-title">${esc(l.summary)}</p>
            ${renderSteps((l.steps || []).slice(0, 3))}
          </div>
        `).join("")
      : `<p class="empty">Agent activity will appear here as items are triaged &amp; matched.</p>`;
  } catch { /* ignore */ }
}

// Phone photos are 3-8 MB. Shrink to ~1024px JPEG before upload.
async function shrink(file, max = 1024) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((res) => c.toBlob(res, "image/jpeg", 0.8));
  } catch {
    return file;
  }
}

let userEditedTitle = false;
$("#titleInput")?.addEventListener("input", () => {
  userEditedTitle = $("#titleInput").value.trim().length > 0;
});

async function runPhotoTriage(file) {
  const box = $("#triageBox");
  if (!box) return;
  box.hidden = false;
  box.innerHTML = `<p>🤖 <strong>Agent inspecting photo &amp; checking duplicates…</strong></p>`;
  try {
    const fd = new FormData();
    fd.append("photo", await shrink(file), "photo.jpg");
    const titleVal = $("#titleInput").value.trim();
    const locVal = $("#locationInput").value.trim();
    if (titleVal) fd.append("title", titleVal);
    if (locVal) fd.append("location", locVal);

    const r = await fetch("/api/agent/analyze-photo", { method: "POST", body: fd });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Triage failed");

    const t = data.triage;
    if (!userEditedTitle && t.suggestedTitle) $("#titleInput").value = t.suggestedTitle;
    if (t.category && $("#categorySelect")) $("#categorySelect").value = t.category;
    if (t.tags?.length && $("#tagsInput")) $("#tagsInput").value = t.tags.join(", ");
    if (t.suggestedClaimQuestion && $("#claimHintInput") && !$("#claimHintInput").value.trim()) {
      $("#claimHintInput").value = t.suggestedClaimQuestion;
    }

    const matchAlert = data.potentialMatches?.length
      ? `<p class="match-note">✨ Potential match found: ${esc(data.potentialMatches[0].description)} (${data.potentialMatches[0].score}%)</p>`
      : "";
    const dupAlert = data.potentialDuplicates?.length
      ? `<p class="safety">👯 Possible duplicate already posted: #${data.potentialDuplicates[0].itemId} "${esc(data.potentialDuplicates[0].title)}" (${data.potentialDuplicates[0].score}%)</p>`
      : "";
    const safetyAlert = t.safetyNote ? `<p class="safety">⚠️ ${esc(t.safetyNote)}</p>` : "";

    box.innerHTML = `
      <p>🤖 <strong>Triage complete</strong> <span class="meta">(${esc(data.engine)})</span></p>
      ${matchAlert}${dupAlert}${safetyAlert}${renderSteps(data.steps)}
    `;
  } catch (err) {
    box.innerHTML = `<p class="meta">Agent preview skipped: ${esc(err.message)}</p>`;
  }
}

$("#photo")?.addEventListener("change", (e) => {
  const f = e.target.files[0];
  const p = $("#preview");
  if (!f) {
    p.hidden = true;
    if ($("#triageBox")) $("#triageBox").hidden = true;
    return;
  }
  p.src = URL.createObjectURL(f);
  p.hidden = false;
  $("#photoLabel").textContent = "📷 Retake photo";
  runPhotoTriage(f);
});

$("#form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const btn = $("#submit");
  const msg = $("#msg");
  btn.disabled = true;
  msg.textContent = "Posting & running matchmaker…";
  try {
    const fd = new FormData(form);
    const f = $("#photo").files[0];
    fd.delete("photo");
    if (f) fd.append("photo", await shrink(f), "photo.jpg");
    const r = await fetch("/api/items", { method: "POST", body: fd });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `Error ${r.status}`);
    form.reset();
    userEditedTitle = false;
    $("#preview").hidden = true;
    if ($("#triageBox")) $("#triageBox").hidden = true;
    $("#photoLabel").textContent = "📷 Take a photo (AI auto-triages!)";
    const matchCount = body.agent?.matchedWatches?.length || 0;
    const dupCount = body.agent?.duplicates?.length || 0;
    msg.textContent = matchCount
      ? `Posted & auto-matched ${matchCount} Lost Watch(es)! 🎯`
      : dupCount
      ? "Posted! Flagged a possible duplicate in Action Inbox 👯"
      : "Posted! Look at the big screen 👀";
    await refreshAll();
  } catch (err) {
    msg.textContent = `Could not post: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

$("#conciergeForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#conciergeBtn");
  const out = $("#conciergeOut");
  const msgInput = $("#conciergeMsg");
  const message = msgInput.value.trim();
  const ownerName = $("#conciergeName").value.trim();
  if (!message) return;

  btn.disabled = true;
  out.hidden = false;
  out.innerHTML = `<p>🤖 <strong>Agent thinking &amp; calling tools…</strong></p>`;
  try {
    const r = await fetch("/api/agent/concierge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, ownerName, sessionId }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `Error ${r.status}`);

    if (data.sessionId) {
      sessionId = data.sessionId;
      localStorage.setItem(SESSION_STORAGE_KEY, sessionId);
    }
    msgInput.value = "";
    renderChatHistory(data.history || []);

    const cardsHtml = (data.matchedItems || []).length
      ? `<div class="mini-grid">${data.matchedItems.map(card).join("")}</div>`
      : "";
    const watchHtml = data.createdWatch
      ? `<p class="match-note">🔔 Created Lost Watch #${data.createdWatch.id} — we'll match automatically if someone posts it.</p>`
      : "";
    const actionHtml = data.proposedAction
      ? `<div class="match-note">⚡ Proposed Action: ${esc(data.proposedAction.title)}
          <button type="button" class="mini primary-mini" data-approve-action="${data.proposedAction.id}" data-action-type="${esc(data.proposedAction.actionType)}" data-question="${esc(data.proposedAction.payload?.question || "")}">✓ Confirm &amp; Claim</button>
        </div>`
      : "";

    out.innerHTML = `
      ${watchHtml}
      ${actionHtml}
      ${cardsHtml || `<p class="meta">Ask a follow-up above (e.g. "claim #1" or add location details).</p>`}
    `;
    await refreshAll();
  } catch (err) {
    out.innerHTML = `<p class="safety">Could not reach agent: ${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
});

$("#resetChatBtn")?.addEventListener("click", async () => {
  if (sessionId) {
    await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
  }
  sessionId = "";
  localStorage.removeItem(SESSION_STORAGE_KEY);
  renderChatHistory([]);
  if ($("#conciergeOut")) $("#conciergeOut").hidden = true;
});

async function approveProposedAction(actionId, actionType, question) {
  const payload = {};
  if (actionType === "propose_claim") {
    payload.name = $("#conciergeName")?.value.trim() || prompt("Confirm your first name:") || "";
    if (question) {
      payload.answer = prompt(`Quick owner check:\n${question}`) ?? "";
      if (!payload.answer.trim()) return;
    }
  } else if (actionType === "flag_duplicate" && adminKey && confirm("Delete the duplicate post too?")) {
    payload.removeDuplicate = true;
  }

  let r = await fetch(`/api/agent/actions/${actionId}/approve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(adminKey ? { "x-admin-key": adminKey } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (r.status === 422) {
    const body = await r.json().catch(() => ({}));
    const ans = prompt(`Quick owner check:\n${body.question || "Describe one specific detail"}`) ?? "";
    if (!ans.trim()) return;
    r = await fetch(`/api/agent/actions/${actionId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, answer: ans }),
    });
  }
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    alert(err.error || "Could not approve action");
  }
  await refreshAll();
}

async function handleItemClick(e) {
  const approveBtn = e.target.closest("[data-approve-action]");
  if (approveBtn) {
    await approveProposedAction(
      approveBtn.dataset.approveAction,
      approveBtn.dataset.actionType,
      approveBtn.dataset.question
    );
    return;
  }

  const dismissBtn = e.target.closest("[data-dismiss-action]");
  if (dismissBtn) {
    await fetch(`/api/agent/actions/${dismissBtn.dataset.dismissAction}/dismiss`, { method: "POST" });
    await refreshAll();
    return;
  }

  const claim = e.target.closest("[data-claim]");
  const remove = e.target.closest("[data-remove]");
  if (claim) {
    const name = prompt("Great! What's your first name?") ?? "";
    const question = claim.dataset.question;
    let answer = "";
    if (question) {
      answer = prompt(`Quick owner check:\n${question}`) ?? "";
      if (!answer.trim()) return;
    }

    let r = await fetch(`/api/items/${claim.dataset.claim}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, answer }),
    });
    if (r.status === 422) {
      const body = await r.json().catch(() => ({}));
      const retryAns = prompt(`Quick owner check:\n${body.question || "Describe one specific detail"}`) ?? "";
      if (!retryAns.trim()) return;
      r = await fetch(`/api/items/${claim.dataset.claim}/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, answer: retryAns }),
      });
    }
    if (!r.ok) {
      const errBody = await r.json().catch(() => ({}));
      alert(errBody.error || "Someone already claimed this one 😅");
    }
    await refreshAll();
  }
  if (remove && confirm("Remove this post?")) {
    await fetch(`/api/items/${remove.dataset.remove}`, { method: "DELETE", headers: { "x-admin-key": adminKey } });
    await refreshAll();
  }
}

$("#items")?.addEventListener("click", handleItemClick);
$("#conciergeOut")?.addEventListener("click", handleItemClick);
$("#actionsList")?.addEventListener("click", handleItemClick);

$("#watches")?.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-resolve-watch]");
  if (!btn) return;
  await fetch(`/api/agent/watches/${btn.dataset.resolveWatch}/resolve`, { method: "POST" });
  await refreshAll();
});

$("#sweepBtn")?.addEventListener("click", async () => {
  const btn = $("#sweepBtn");
  const out = $("#sweepOut");
  btn.disabled = true;
  try {
    const r = await fetch("/api/agent/sweep", { method: "POST" });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Sweep failed");
    out.hidden = false;
    const zones = Object.entries(data.byZone || {}).map(([z, n]) => `${z}: ${n}`).join(" · ");
    out.innerHTML = `
      <p><strong>Sweep Report:</strong> ${data.waitingCount} waiting · ${data.openWatchesCount} open watches · ${data.discoveredMatches.length} new match(es)</p>
      ${zones ? `<p class="meta">Zones: ${esc(zones)}</p>` : ""}
      <ul class="steps">${(data.recommendations || []).map((rec) => `<li>${esc(rec)}</li>`).join("")}</ul>
    `;
    await refreshAll();
  } catch (err) {
    out.hidden = false;
    out.innerHTML = `<p class="safety">${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
});

$("#watchdogBtn")?.addEventListener("click", async () => {
  const btn = $("#watchdogBtn");
  const out = $("#watchdogOut");
  btn.disabled = true;
  try {
    const r = await fetch("/api/agent/watchdog", { method: "POST" });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Watchdog failed");
    out.hidden = false;
    out.innerHTML = `
      <p><strong>${esc(data.summary)}</strong></p>
      ${renderSteps(data.steps)}
    `;
    await refreshAll();
  } catch (err) {
    out.hidden = false;
    out.innerHTML = `<p class="safety">${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
});

$("#copilotForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#copilotBtn");
  const out = $("#copilotOut");
  const prompt = $("#copilotInput").value.trim();
  if (!prompt) return;
  btn.disabled = true;
  out.hidden = false;
  out.innerHTML = `<p>🎛️ <strong>Copilot running tools…</strong></p>`;
  try {
    const r = await fetch("/api/agent/copilot", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || "Copilot failed");
    out.innerHTML = `
      <p>🎛️ <strong>Copilot</strong> <span class="meta">(${esc(data.engine)})</span>: ${esc(data.reply)}</p>
      ${renderSteps(data.steps)}
    `;
    await refreshAll();
  } catch (err) {
    out.innerHTML = `<p class="safety">${esc(err.message)}</p>`;
  } finally {
    btn.disabled = false;
  }
});

$("#searchBox")?.addEventListener("input", renderFilteredItems);
$("#categoryFilter")?.addEventListener("change", renderFilteredItems);

if (isScreen) {
  const url = `${location.origin}/`;
  $("#url").textContent = url.replace(/^https?:\/\//, "");
  $("#qr").src = `https://api.qrserver.com/v1/create-qr-code/?size=320x320&margin=8&data=${encodeURIComponent(url)}`;
}

async function refreshAll() {
  await Promise.all([loadItems(), loadActions(), loadWatches(), loadActivity()]);
}

loadHealth();
loadSession();
refreshAll();
setInterval(refreshAll, 3000);
