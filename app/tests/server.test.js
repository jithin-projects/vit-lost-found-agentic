import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.VIT_LOST_FOUND_NO_LISTEN = "1";
process.env.AGENT_MODE = "local";
process.env.ADMIN_KEY = "test-secret";

const { createApp } = await import("../server.js");
const { createLocalStore } = await import("../local-store.js");

function createMockDb() {
  const items = [];
  const watches = [];
  const logs = [];
  const sessions = new Map();
  const actions = [];
  let itemSeq = 1;
  let watchSeq = 1;
  let logSeq = 1;
  let actionSeq = 1;

  async function query(sql, params = []) {
    const q = sql.trim().toLowerCase();
    if (q === "select 1") return { rows: [{ "?column?": 1 }] };

    if (q.startsWith("select * from public.items") && q.includes("where id = $1")) {
      return { rows: items.filter((i) => i.id === params[0] && (!q.includes("waiting") || i.status === "waiting")) };
    }
    if (q.startsWith("select * from public.items where status = 'waiting'")) {
      return { rows: items.filter((i) => i.status === "waiting") };
    }
    if (q.startsWith("select * from public.items")) {
      return { rows: [...items] };
    }
    if (q.startsWith("insert into public.items")) {
      const row = {
        id: itemSeq++,
        title: params[0],
        location: params[1],
        posted_by: params[2],
        photo_key: params[3],
        category: params[4],
        tags: params[5],
        ai_summary: params[6],
        ai_safety_note: params[7],
        claim_hint: params[8],
        status: "waiting",
        claimed_by: null,
        created_at: new Date().toISOString(),
        claimed_at: null,
      };
      items.unshift(row);
      return { rows: [row] };
    }
    if (q.startsWith("update public.items") && q.includes("set status = 'claimed'")) {
      const row = items.find((i) => i.id === params[0] && i.status === "waiting");
      if (!row) return { rows: [] };
      row.status = "claimed";
      row.claimed_by = params[1];
      row.claimed_at = new Date().toISOString();
      return { rows: [row] };
    }
    if (q.startsWith("update public.items") && q.includes("set ai_safety_note")) {
      const row = items.find((i) => i.id === params[0]);
      if (row) row.ai_safety_note = `${row.ai_safety_note ? row.ai_safety_note + " · " : ""}Escalated for Main Gate Security handoff`;
      return { rows: row ? [row] : [] };
    }
    if (q.startsWith("delete from public.items")) {
      const idx = items.findIndex((i) => i.id === params[0]);
      if (idx >= 0) items.splice(idx, 1);
      return { rows: [] };
    }

    if (q.startsWith("select * from public.lost_watches where status = 'watching'")) {
      return { rows: watches.filter((w) => w.status === "watching") };
    }
    if (q.startsWith("select w.*, i.title as matched_item_title")) {
      return {
        rows: watches.map((w) => {
          const item = items.find((i) => i.id === w.matched_item_id);
          return {
            ...w,
            matched_item_title: item?.title || null,
            matched_item_location: item?.location || null,
          };
        }),
      };
    }
    if (q.startsWith("select * from public.lost_watches")) {
      return { rows: [...watches] };
    }
    if (q.startsWith("insert into public.lost_watches")) {
      const row = {
        id: watchSeq++,
        description: params[0],
        category: params[1],
        location: params[2],
        owner_name: params[3],
        keywords: params[4],
        status: "watching",
        matched_item_id: null,
        match_score: null,
        match_reason: null,
        created_at: new Date().toISOString(),
      };
      watches.unshift(row);
      return { rows: [row] };
    }
    if (q.startsWith("update public.lost_watches") && q.includes("matched_item_id = $2")) {
      const w = watches.find((x) => x.id === params[0] && x.status === "watching");
      if (w) {
        w.status = "matched";
        w.matched_item_id = params[1];
        w.match_score = params[2];
        w.match_reason = params[3];
      }
      return { rows: w ? [w] : [] };
    }
    if (q.startsWith("update public.lost_watches set status = 'resolved' where matched_item_id")) {
      for (const w of watches) {
        if (w.matched_item_id === params[0]) w.status = "resolved";
      }
      return { rows: [] };
    }
    if (q.startsWith("update public.lost_watches set status = 'resolved' where id")) {
      const w = watches.find((x) => x.id === params[0]);
      if (w) w.status = "resolved";
      return { rows: w ? [w] : [] };
    }

    if (q.startsWith("select * from public.agent_sessions")) {
      const s = sessions.get(params[0]);
      return { rows: s ? [s] : [] };
    }
    if (q.startsWith("insert into public.agent_sessions")) {
      const row = {
        session_id: params[0],
        owner_name: params[1] || sessions.get(params[0])?.owner_name || null,
        history: JSON.parse(params[2]),
        updated_at: new Date().toISOString(),
      };
      sessions.set(params[0], row);
      return { rows: [row] };
    }
    if (q.startsWith("delete from public.agent_sessions")) {
      sessions.delete(params[0]);
      return { rows: [] };
    }

    if (q.startsWith("insert into public.agent_actions")) {
      if (params[1] && actions.some((a) => a.dedupe_key === params[1])) {
        return { rows: [] };
      }
      const row = {
        id: actionSeq++,
        action_type: params[0],
        dedupe_key: params[1],
        title: params[2],
        rationale: params[3],
        confidence: params[4],
        payload: JSON.parse(params[5]),
        item_id: params[6],
        status: "pending",
        created_at: new Date().toISOString(),
        resolved_at: null,
      };
      actions.unshift(row);
      return { rows: [row] };
    }
    if (q.startsWith("select * from public.agent_actions where dedupe_key")) {
      return { rows: actions.filter((a) => a.dedupe_key === params[0]) };
    }
    if (q.startsWith("select * from public.agent_actions where id = $1")) {
      return { rows: actions.filter((a) => a.id === params[0]) };
    }
    if (q.startsWith("select * from public.agent_actions")) {
      return { rows: [...actions] };
    }
    if (q.startsWith("update public.agent_actions set status =")) {
      const nextStatus = q.includes("'approved'") ? "approved" : "dismissed";
      const row = actions.find((a) => a.id === params[0]);
      if (!row) return { rows: [] };
      row.status = nextStatus;
      row.resolved_at = new Date().toISOString();
      return { rows: [row] };
    }

    if (q.startsWith("insert into public.agent_logs")) {
      const row = {
        id: logSeq++,
        action: params[0],
        engine: params[1],
        summary: params[2],
        steps: JSON.parse(params[3]),
        item_id: params[4],
        created_at: new Date().toISOString(),
      };
      logs.unshift(row);
      return { rows: [row] };
    }
    if (q.startsWith("select * from public.agent_logs")) {
      return { rows: [...logs] };
    }
    if (q === "select status from public.items") {
      return { rows: items.map((i) => ({ status: i.status })) };
    }
    if (q === "select status from public.lost_watches") {
      return { rows: watches.map((w) => ({ status: w.status })) };
    }
    if (q === "select status from public.agent_actions") {
      return { rows: actions.map((a) => ({ status: a.status })) };
    }
    throw new Error(`Unhandled SQL in mock: ${sql}`);
  }

  return { query, items, watches, logs, sessions, actions };
}

async function startTestServer() {
  const db = createMockDb();
  const app = createApp({
    mode: "manual",
    query: db.query,
    putPhoto: async () => {},
    getPhoto: async () => { throw new Error("not used"); },
  });
  const server = http.createServer(app);
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}`, db };
}

test("end-to-end agentic Lost & Found workflow (concierge -> auto-match -> verified claim -> sweep)", async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.mode, "manual");
    assert.equal(health.agent.mode, "local");

    // Concierge searches empty inventory and creates Lost Watch #1 + stateful session
    const conciergeResp = await fetch(`${baseUrl}/api/agent/concierge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "I lost my blue water bottle in AB1", ownerName: "Priya" }),
    });
    assert.equal(conciergeResp.status, 200);
    const conciergeBody = await conciergeResp.json();
    assert.equal(conciergeBody.createdWatch.id, 1);
    assert.ok(conciergeBody.sessionId);

    const sessionData = await (await fetch(`${baseUrl}/api/agent/sessions/${conciergeBody.sessionId}`)).json();
    assert.equal(sessionData.history.length, 2);

    // Finder posts matching item; auto-triages & auto-matches Lost Watch #1
    const fd = new FormData();
    fd.append("title", "Blue Water Bottle");
    fd.append("location", "AB1 1st floor");
    fd.append("postedBy", "Kabir");
    fd.append("claimHint", "What color is the cap or sticker?");
    const postResp = await fetch(`${baseUrl}/api/items`, { method: "POST", body: fd });
    assert.equal(postResp.status, 201);
    const postBody = await postResp.json();
    assert.equal(postBody.category, "bottle");
    assert.equal(postBody.agent.matchedWatches.length, 1);
    assert.equal(postBody.agent.matchedWatches[0].watchId, 1);

    // Watch status is now 'matched'
    const watches = await (await fetch(`${baseUrl}/api/agent/watches`)).json();
    assert.equal(watches[0].status, "matched");
    assert.equal(watches[0].matchedItemTitle, "Blue Water Bottle");

    // Claim requires verification answer (422) then succeeds (200)
    const noAnsResp = await fetch(`${baseUrl}/api/items/${postBody.id}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Priya" }),
    });
    assert.equal(noAnsResp.status, 422);

    const claimResp = await fetch(`${baseUrl}/api/items/${postBody.id}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Priya", answer: "Red cap and dent at bottom" }),
    });
    assert.equal(claimResp.status, 200);
    const claimBody = await claimResp.json();
    assert.equal(claimBody.status, "claimed");

    const sweep = await (await fetch(`${baseUrl}/api/agent/sweep`, { method: "POST" })).json();
    assert.equal(sweep.waitingCount, 0);

    const activity = await (await fetch(`${baseUrl}/api/agent/activity`)).json();
    assert.ok(activity.logs.length >= 3);

    const forbidden = await fetch(`${baseUrl}/api/items/${postBody.id}`, { method: "DELETE" });
    assert.equal(forbidden.status, 403);
    const deleted = await fetch(`${baseUrl}/api/items/${postBody.id}`, {
      method: "DELETE",
      headers: { "x-admin-key": "test-secret" },
    });
    assert.equal(deleted.status, 204);
  } finally {
    server.close();
  }
});

test("multi-turn concierge claim proposal, duplicate guard, watchdog escalation, and ops copilot", async () => {
  const { server, baseUrl, db } = await startTestServer();
  try {
    // Seed an item + a second similar item to trigger duplicate guard
    const fd1 = new FormData();
    fd1.append("title", "Sony Black Earbuds");
    fd1.append("location", "AB2 Ground Floor");
    fd1.append("claimHint", "What color case?");
    const r1 = await (await fetch(`${baseUrl}/api/items`, { method: "POST", body: fd1 })).json();

    // Preview duplicate check before posting
    const previewFd = new FormData();
    previewFd.append("title", "Black Sony Earbuds");
    previewFd.append("location", "AB2");
    const preview = await (await fetch(`${baseUrl}/api/agent/analyze-photo`, { method: "POST", body: previewFd })).json();
    assert.equal(preview.potentialDuplicates.length, 1);
    assert.equal(preview.potentialDuplicates[0].itemId, r1.id);

    // Multi-turn concierge: turn 1 finds #1 and proposes claim; turn 2 explicitly asks to claim #1
    const t1 = await (await fetch(`${baseUrl}/api/agent/concierge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Lost my Sony earbuds near AB2", ownerName: "Ananya" }),
    })).json();
    assert.equal(t1.matchedItems.length, 1);
    assert.ok(t1.proposedAction);

    // Approving proposed claim respects verification challenge (422 -> 200)
    const noAns = await fetch(`${baseUrl}/api/agent/actions/${t1.proposedAction.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Ananya" }),
    });
    assert.equal(noAns.status, 422);

    const approved = await fetch(`${baseUrl}/api/agent/actions/${t1.proposedAction.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Ananya", answer: "Matte black silicone case" }),
    });
    assert.equal(approved.status, 200);
    const approvedBody = await approved.json();
    assert.equal(approvedBody.action.status, "approved");
    assert.equal(approvedBody.execution.item.status, "claimed");

    // Seed an old ID card to trigger watchdog stale security escalation
    const fdId = new FormData();
    fdId.append("title", "Student ID Card");
    fdId.append("location", "Library");
    const idPost = await (await fetch(`${baseUrl}/api/items`, { method: "POST", body: fdId })).json();
    const rawIdRow = db.items.find((i) => i.id === idPost.id);
    rawIdRow.created_at = new Date(Date.now() - 36 * 3600 * 1000).toISOString();

    const watchdog = await (await fetch(`${baseUrl}/api/agent/watchdog`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ staleHours: 24 }),
    })).json();
    assert.equal(watchdog.escalationProposals.length, 1);

    const copilot = await (await fetch(`${baseUrl}/api/agent/copilot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Audit queue for duplicates and resolve claimed watches" }),
    })).json();
    assert.equal(copilot.engine, "local-agent");
    assert.ok(copilot.steps.some((s) => s.tool === "run_watchdog_scan"));
    assert.ok(copilot.steps.some((s) => s.tool === "resolve_stale_matched_watches"));
  } finally {
    server.close();
  }
});

test("createLocalStore runs real app routes end-to-end without Postgres", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vit-lf-"));
  const storePath = path.join(tmpDir, "store.json");
  const prevSeed = process.env.LOCAL_SEED;
  process.env.LOCAL_SEED = "1";
  const store = createLocalStore(storePath);
  const app = createApp({
    mode: "local",
    query: store.query,
    putPhoto: async () => {},
    getPhoto: async () => { throw new Error("not used"); },
  });
  const server = http.createServer(app);
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.mode, "local");

    const items = await (await fetch(`${baseUrl}/api/items`)).json();
    assert.equal(items.length, 3);

    const watchdog = await (await fetch(`${baseUrl}/api/agent/watchdog`, { method: "POST" })).json();
    assert.equal(watchdog.escalationProposals.length, 1);

    const actions = await (await fetch(`${baseUrl}/api/agent/actions`)).json();
    assert.equal(actions.length, 1);
  } finally {
    server.close();
    if (prevSeed === undefined) delete process.env.LOCAL_SEED;
    else process.env.LOCAL_SEED = prevSeed;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
