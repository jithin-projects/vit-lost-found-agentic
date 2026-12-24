// VIT Bhopal Lost & Found (Agentic Edition)
// The SAME file runs on EC2 (Manual Mode) and on Amplify Gen 3 (Easy Mode).
import express from "express";
import multer from "multer";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as defaultDb from "./db.js";
import * as defaultStorage from "./storage.js";
import {
  CATEGORIES,
  getAgentConfig,
  triageFoundItem,
  runConciergeAgent,
  verifyClaim,
  runCampusSweep,
  runAutonomousWatchdog,
  runOpsCopilot,
  scoreMatch,
} from "./agent.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const toId = (v) => (/^\d+$/.test(v) ? Number(v) : null);

function parseTags(raw) {
  if (Array.isArray(raw)) {
    return raw.map((t) => clean(String(t), 24).toLowerCase()).filter(Boolean).slice(0, 8);
  }
  if (typeof raw === "string" && raw.trim()) {
    return raw
      .split(",")
      .map((t) => clean(t, 24).toLowerCase())
      .filter(Boolean)
      .slice(0, 8);
  }
  return null;
}

export function toItem(r) {
  return {
    id: Number(r.id),
    title: r.title,
    location: r.location,
    postedBy: r.posted_by,
    status: r.status,
    claimedBy: r.claimed_by,
    createdAt: r.created_at,
    photoUrl: r.photo_key ? `/api/items/${r.id}/photo` : null,
    category: r.category || "other",
    tags: Array.isArray(r.tags) ? r.tags : [],
    aiSummary: r.ai_summary || null,
    aiSafetyNote: r.ai_safety_note || null,
    claimQuestion: r.claim_hint || null,
  };
}

export function toWatch(r) {
  return {
    id: Number(r.id),
    description: r.description,
    category: r.category || "other",
    location: r.location || null,
    ownerName: r.owner_name || null,
    keywords: Array.isArray(r.keywords) ? r.keywords : [],
    status: r.status,
    matchedItemId: r.matched_item_id ? Number(r.matched_item_id) : null,
    matchedItemTitle: r.matched_item_title || null,
    matchedItemLocation: r.matched_item_location || null,
    matchScore: r.match_score ? Number(r.match_score) : null,
    matchReason: r.match_reason || null,
    createdAt: r.created_at,
  };
}

export function toAction(r) {
  return {
    id: Number(r.id),
    actionType: r.action_type,
    dedupeKey: r.dedupe_key || null,
    title: r.title,
    rationale: r.rationale,
    confidence: Number(r.confidence ?? 70),
    payload: r.payload || {},
    status: r.status,
    itemId: r.item_id ? Number(r.item_id) : null,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at || null,
  };
}

export function createApp(deps = {}) {
  const mode = deps.mode ?? defaultDb.MODE;
  const query = deps.query ?? defaultDb.query;
  const putPhoto = deps.putPhoto ?? defaultStorage.putPhoto;
  const getPhoto = deps.getPhoto ?? defaultStorage.getPhoto;
  const bedrockClient = deps.bedrockClient ?? null;

  const app = express();
  app.use(express.json({ limit: "24kb" }));
  // On EC2 Express serves the frontend. On Amplify the CDN serves public/ and only /api reaches this server.
  app.use(express.static(path.join(__dirname, "public")));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }, // Amplify caps request bodies at 6 MB
  });

  const watchdogState = {
    lastRunAt: null,
    lastSummary: null,
  };

  async function logAgentAction({ action, engine, summary, steps = [], itemId = null }) {
    try {
      await query(
        `insert into public.agent_logs (action, engine, summary, steps, item_id)
         values ($1, $2, $3, $4::jsonb, $5)`,
        [action, engine, summary.slice(0, 300), JSON.stringify(steps), itemId]
      );
    } catch (err) {
      console.warn("agent_logs insert skipped:", err.message);
    }
  }

  async function getActiveWatches() {
    const { rows } = await query(
      `select * from public.lost_watches where status = 'watching' order by created_at desc limit 50`
    );
    return rows.map(toWatch);
  }

  async function getWaitingItems() {
    const { rows } = await query(
      `select * from public.items where status = 'waiting' order by created_at desc limit 60`
    );
    return rows.map(toItem);
  }

  async function recordWatchMatch(watchId, itemId, score, reason) {
    await query(
      `update public.lost_watches
          set status = 'matched', matched_item_id = $2, match_score = $3, match_reason = $4
        where id = $1 and status = 'watching'`,
      [watchId, itemId, score, reason.slice(0, 240)]
    );
  }

  async function createProposedAction({ actionType, dedupeKey = null, title, rationale, confidence = 70, itemId = null, payload = {} }) {
    try {
      const { rows } = await query(
        `insert into public.agent_actions
           (action_type, dedupe_key, title, rationale, confidence, payload, item_id)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7)
         on conflict (dedupe_key) do nothing
         returning *`,
        [actionType, dedupeKey, title.slice(0, 160), rationale.slice(0, 320), confidence, JSON.stringify(payload), itemId]
      );
      if (rows.length) return { action: toAction(rows[0]), created: true };
      if (dedupeKey) {
        const existing = await query(`select * from public.agent_actions where dedupe_key = $1`, [dedupeKey]);
        if (existing.rows.length) return { action: toAction(existing.rows[0]), created: false };
      }
      return { action: null, created: false };
    } catch (err) {
      console.warn("agent_actions insert skipped:", err.message);
      return { action: null, created: false };
    }
  }

  async function loadSession(sessionId) {
    if (!sessionId) return { sessionId: randomUUID(), ownerName: null, history: [] };
    try {
      const { rows } = await query(
        `select * from public.agent_sessions where session_id = $1`,
        [sessionId]
      );
      if (!rows.length) return { sessionId, ownerName: null, history: [] };
      return {
        sessionId: rows[0].session_id,
        ownerName: rows[0].owner_name || null,
        history: Array.isArray(rows[0].history) ? rows[0].history : [],
      };
    } catch {
      return { sessionId, ownerName: null, history: [] };
    }
  }

  async function saveSession(sessionId, ownerName, history) {
    try {
      const trimmed = history.slice(-12);
      await query(
        `insert into public.agent_sessions (session_id, owner_name, history, updated_at)
         values ($1, $2, $3::jsonb, now())
         on conflict (session_id) do update
           set owner_name = coalesce($2, public.agent_sessions.owner_name),
               history = $3::jsonb,
               updated_at = now()`,
        [sessionId, ownerName || null, JSON.stringify(trimmed)]
      );
    } catch (err) {
      console.warn("agent_sessions save skipped:", err.message);
    }
  }

  async function claimItem({ id, claimedBy, answer }) {
    const { rows: existingRows } = await query(
      `select * from public.items where id = $1 and status = 'waiting'`,
      [id]
    );
    if (!existingRows.length) return { status: 409, body: { error: "Already claimed or not found" } };

    const existing = existingRows[0];
    const verification = await verifyClaim({
      item: toItem(existing),
      claimantName: claimedBy,
      answer,
      bedrockClient,
    });

    if (verification.requiresAnswer) {
      return {
        status: 422,
        body: { error: "Verification required", requiresAnswer: true, question: verification.question },
      };
    }
    if (!verification.verified) {
      return { status: 400, body: { error: verification.note || "Verification failed" } };
    }

    const { rows } = await query(
      `update public.items
          set status = 'claimed', claimed_by = $2, claimed_at = now()
        where id = $1 and status = 'waiting'
        returning *`,
      [id, claimedBy]
    );
    if (!rows.length) return { status: 409, body: { error: "Already claimed or not found" } };

    await query(
      `update public.lost_watches set status = 'resolved' where matched_item_id = $1`,
      [id]
    );

    if (existing.claim_hint) {
      await logAgentAction({
        action: "claim_verified",
        engine: verification.engine,
        summary: `Verified claim on "${existing.title}"${claimedBy ? ` by ${claimedBy}` : ""}`,
        steps: [{ tool: "verify_claim_challenge", detail: verification.note }],
        itemId: id,
      });
    }

    return { status: 200, body: { ...toItem(rows[0]), verification } };
  }

  async function executeWatchdog({ manual = false, staleHours } = {}) {
    const [itemsRes, watchesRes] = await Promise.all([
      query(`select * from public.items order by created_at desc limit 100`),
      query(`select * from public.lost_watches order by created_at desc limit 100`),
    ]);
    const items = itemsRes.rows.map(toItem);
    const watches = watchesRes.rows.map(toWatch);
    const report = runAutonomousWatchdog({
      items,
      watches,
      ...(staleHours !== undefined ? { staleHours } : {}),
    });

    for (const m of report.matchedPairs) {
      await recordWatchMatch(m.watch.id, m.item.id, m.score, m.reason);
    }

    let createdProposals = 0;
    for (const prop of [...report.duplicateProposals, ...report.escalationProposals]) {
      const res = await createProposedAction(prop);
      if (res.created) createdProposals += 1;
    }

    const summary = `Watchdog: ${report.matchedPairs.length} new match(es), ${report.duplicateProposals.length} duplicate(s), ${report.escalationProposals.length} escalation(s)`;
    watchdogState.lastRunAt = new Date().toISOString();
    watchdogState.lastSummary = summary;

    if (manual || report.matchedPairs.length > 0 || createdProposals > 0) {
      await logAgentAction({
        action: "autonomous_watchdog",
        engine: report.engine,
        summary,
        steps: report.steps,
      });
    }

    return { ...report, createdProposals, lastRunAt: watchdogState.lastRunAt, summary };
  }

  app.locals.runWatchdog = executeWatchdog;

  // Which mode and agent engine are active?
  app.get("/api/health", async (_req, res) => {
    try {
      await query("select 1");
      res.json({ ok: true, mode, agent: getAgentConfig(), watchdog: watchdogState });
    } catch (err) {
      console.error("health check failed", err);
      res.status(503).json({ ok: false, mode, agent: getAgentConfig(), watchdog: watchdogState });
    }
  });

  // List items: unclaimed first, newest first
  app.get("/api/items", async (_req, res, next) => {
    try {
      const { rows } = await query(
        `select * from public.items
         order by (status = 'claimed'), created_at desc
         limit 60`
      );
      res.json(rows.map(toItem));
    } catch (err) { next(err); }
  });

  // Autonomous vision, metadata, duplicate guard & match preview before posting
  app.post("/api/agent/analyze-photo", upload.single("photo"), async (req, res, next) => {
    try {
      const title = clean(req.body?.title, 80);
      const location = clean(req.body?.location, 80);
      if (!req.file && !title) {
        return res.status(400).json({ error: "Attach a photo or enter a title for the agent to analyze" });
      }
      if (req.file && !["image/jpeg", "image/png", "image/webp"].includes(req.file.mimetype)) {
        return res.status(400).json({ error: "Photo must be JPEG, PNG or WebP" });
      }

      const [watches, waitingItems] = await Promise.all([getActiveWatches(), getWaitingItems()]);
      const result = await triageFoundItem({
        title,
        location,
        imageBuffer: req.file?.buffer || null,
        mimeType: req.file?.mimetype || null,
        existingWatches: watches,
        existingItems: waitingItems,
        bedrockClient,
      });

      res.json({
        engine: result.engine,
        triage: result.triage,
        potentialMatches: result.matches.map((m) => ({
          watchId: m.watch.id,
          description: m.watch.description,
          ownerName: m.watch.ownerName,
          score: m.score,
          reason: m.reason,
        })),
        potentialDuplicates: result.duplicates.map((d) => ({
          itemId: d.item.id,
          title: d.item.title,
          location: d.item.location,
          score: d.score,
          reason: d.reason,
        })),
        steps: result.steps,
      });
    } catch (err) { next(err); }
  });

  // Post a found item: AI triage + S3 photo + Postgres + autonomous watch matching + duplicate guard
  app.post("/api/items", upload.single("photo"), async (req, res, next) => {
    try {
      const rawTitle = clean(req.body.title, 80);
      const location = clean(req.body.location, 80);
      const postedBy = clean(req.body.postedBy, 40) || null;
      const requestedCategory = clean(req.body.category, 30);
      const requestedTags = parseTags(req.body.tags);
      const requestedClaimHint = clean(req.body.claimHint, 140) || null;

      if (req.file && !["image/jpeg", "image/png", "image/webp"].includes(req.file.mimetype)) {
        return res.status(400).json({ error: "Photo must be JPEG, PNG or WebP" });
      }
      if (!location || (!rawTitle && !req.file)) {
        return res.status(400).json({ error: "Title (or photo) and location are required" });
      }

      const [watches, waitingItems] = await Promise.all([getActiveWatches(), getWaitingItems()]);
      const agentResult = await triageFoundItem({
        title: rawTitle,
        location,
        imageBuffer: req.file?.buffer || null,
        mimeType: req.file?.mimetype || null,
        existingWatches: watches,
        existingItems: waitingItems,
        bedrockClient,
      });

      const title = clean(rawTitle || agentResult.triage.suggestedTitle, 80);
      if (!title) {
        return res.status(400).json({ error: "Title and location are required" });
      }
      const category = CATEGORIES.includes(requestedCategory)
        ? requestedCategory
        : agentResult.triage.category;
      const tags = requestedTags || agentResult.triage.tags || [];
      const aiSummary = agentResult.triage.summary || null;
      const aiSafetyNote = agentResult.triage.safetyNote || null;
      const claimHint = requestedClaimHint || agentResult.triage.suggestedClaimQuestion || null;

      let photoKey = null;
      if (req.file) {
        const ext = req.file.mimetype === "image/png" ? "png" : req.file.mimetype === "image/webp" ? "webp" : "jpg";
        photoKey = `${mode}/${randomUUID()}.${ext}`;
        await putPhoto(photoKey, req.file.buffer, req.file.mimetype);
      }

      const { rows } = await query(
        `insert into public.items
           (title, location, posted_by, photo_key, category, tags, ai_summary, ai_safety_note, claim_hint)
         values ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9)
         returning *`,
        [title, location, postedBy, photoKey, category, tags, aiSummary, aiSafetyNote, claimHint]
      );
      const item = toItem(rows[0]);

      const matchedWatches = [];
      for (const m of agentResult.matches) {
        if (m.score >= 45) {
          await recordWatchMatch(m.watch.id, item.id, m.score, m.reason);
          matchedWatches.push({
            watchId: m.watch.id,
            ownerName: m.watch.ownerName,
            description: m.watch.description,
            score: m.score,
            reason: m.reason,
          });
        }
      }

      for (const dup of agentResult.duplicates) {
        const low = Math.min(item.id, dup.item.id);
        const high = Math.max(item.id, dup.item.id);
        await createProposedAction({
          actionType: "flag_duplicate",
          dedupeKey: `dup:${low}:${high}`,
          title: `Possible duplicate: #${item.id} "${item.title}" & #${dup.item.id} "${dup.item.title}"`,
          rationale: `${dup.score}% overlap (${dup.reason})`,
          confidence: dup.score,
          itemId: item.id,
          payload: { itemId: item.id, duplicateOfId: dup.item.id, score: dup.score },
        });
      }

      const logSummary = matchedWatches.length
        ? `Triaged "${item.title}" (${item.category}) & auto-matched ${matchedWatches.length} lost watch(es)!`
        : `Triaged "${item.title}" → ${item.category} at ${item.location}`;

      await logAgentAction({
        action: matchedWatches.length ? "auto_match" : "photo_triage",
        engine: agentResult.engine,
        summary: logSummary,
        steps: agentResult.steps,
        itemId: item.id,
      });

      res.status(201).json({
        ...item,
        agent: {
          engine: agentResult.engine,
          triage: agentResult.triage,
          matchedWatches,
          duplicates: agentResult.duplicates.map((d) => ({
            itemId: d.item.id,
            title: d.item.title,
            score: d.score,
            reason: d.reason,
          })),
          steps: agentResult.steps,
        },
      });
    } catch (err) { next(err); }
  });

  // "This is mine!" with optional agentic verification question
  app.post("/api/items/:id/claim", async (req, res, next) => {
    try {
      const id = toId(req.params.id);
      if (!id) return res.status(400).json({ error: "Bad id" });
      const claimedBy = clean(req.body?.name, 40) || null;
      const answer = clean(req.body?.answer, 200);
      const outcome = await claimItem({ id, claimedBy, answer });
      res.status(outcome.status).json(outcome.body);
    } catch (err) { next(err); }
  });

  // Multi-turn stateful tool-calling Concierge Agent
  app.post("/api/agent/concierge", async (req, res, next) => {
    try {
      const message = clean(req.body?.message, 240);
      const requestedOwner = clean(req.body?.ownerName, 40) || null;
      const reqSessionId = clean(req.body?.sessionId, 80);
      if (!message) return res.status(400).json({ error: "Describe what you lost first" });

      const session = await loadSession(reqSessionId);
      const ownerName = requestedOwner || session.ownerName;

      const dbTools = {
        async searchFoundItems({ keywords = [], category = null, location = null }) {
          const all = await getWaitingItems();
          const syntheticWatch = { keywords, category, location, description: keywords.join(" ") };
          return all
            .map((item) => ({ item, ...scoreMatch(item, syntheticWatch) }))
            .filter((x) => {
              if (x.score > 0) return true;
              const hay = `${x.item.title} ${x.item.location} ${(x.item.tags || []).join(" ")}`.toLowerCase();
              return keywords.some((k) => hay.includes(String(k).toLowerCase()));
            })
            .sort((a, b) => b.score - a.score)
            .slice(0, 6)
            .map((x) => x.item);
        },
        async listRecentItems({ limit = 8 }) {
          const { rows } = await query(
            `select * from public.items where status = 'waiting' order by created_at desc limit $1`,
            [Math.min(15, Math.max(1, Number(limit || 8)))]
          );
          return rows.map(toItem);
        },
        async getItemById(id) {
          const { rows } = await query(`select * from public.items where id = $1`, [id]);
          return rows.length ? toItem(rows[0]) : null;
        },
        async createLostWatch({ description, category, location, ownerName: watchOwner, keywords }) {
          const { rows } = await query(
            `insert into public.lost_watches (description, category, location, owner_name, keywords)
             values ($1, $2, $3, $4, $5::text[])
             returning *`,
            [description, category || "other", location || null, watchOwner || null, keywords || []]
          );
          return toWatch(rows[0]);
        },
        async createProposedAction(actionData) {
          const { action } = await createProposedAction(actionData);
          return action;
        },
      };

      const result = await runConciergeAgent({
        message,
        ownerName,
        history: session.history,
        dbTools,
        bedrockClient,
      });

      const updatedHistory = [
        ...session.history,
        { role: "user", text: message, createdAt: new Date().toISOString() },
        {
          role: "assistant",
          text: result.reply,
          matchedItemIds: result.matchedItems.map((i) => i.id),
          steps: result.steps,
          createdAt: new Date().toISOString(),
        },
      ];
      await saveSession(session.sessionId, ownerName, updatedHistory);

      await logAgentAction({
        action: result.createdWatch
          ? "lost_watch_created"
          : result.proposedAction
          ? "claim_proposed"
          : "concierge_search",
        engine: result.engine,
        summary: result.createdWatch
          ? `Concierge logged Lost Watch #${result.createdWatch.id}: "${message.slice(0, 80)}"`
          : result.proposedAction
          ? `Concierge proposed claim on "${result.proposedAction.payload?.itemTitle || "item"}"`
          : `Concierge searched "${message.slice(0, 80)}" → ${result.matchedItems.length} match(es)`,
        steps: result.steps,
      });

      res.json({
        sessionId: session.sessionId,
        history: updatedHistory,
        ...result,
      });
    } catch (err) { next(err); }
  });

  app.get("/api/agent/sessions/:sessionId", async (req, res, next) => {
    try {
      const sessionId = clean(req.params.sessionId, 80);
      if (!sessionId) return res.status(400).json({ error: "Missing sessionId" });
      const session = await loadSession(sessionId);
      res.json(session);
    } catch (err) { next(err); }
  });

  app.delete("/api/agent/sessions/:sessionId", async (req, res, next) => {
    try {
      const sessionId = clean(req.params.sessionId, 80);
      if (sessionId) {
        await query(`delete from public.agent_sessions where session_id = $1`, [sessionId]);
      }
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // Human-in-the-loop Agent Action Inbox
  app.get("/api/agent/actions", async (_req, res, next) => {
    try {
      const { rows } = await query(
        `select * from public.agent_actions
         order by (status != 'pending'), created_at desc
         limit 30`
      );
      res.json(rows.map(toAction));
    } catch (err) { next(err); }
  });

  app.post("/api/agent/actions/:id/approve", async (req, res, next) => {
    try {
      const id = toId(req.params.id);
      if (!id) return res.status(400).json({ error: "Bad id" });

      const { rows } = await query(`select * from public.agent_actions where id = $1`, [id]);
      if (!rows.length) return res.status(404).json({ error: "Action not found" });
      const action = toAction(rows[0]);
      if (action.status !== "pending") return res.status(409).json({ error: `Action already ${action.status}` });

      let execution = { message: "Approved" };
      if (action.actionType === "propose_claim") {
        const itemId = Number(action.payload?.itemId || action.itemId);
        const claimedBy = clean(req.body?.name || action.payload?.claimantName, 40) || null;
        const answer = clean(req.body?.answer, 200);
        const outcome = await claimItem({ id: itemId, claimedBy, answer });
        if (outcome.status !== 200) return res.status(outcome.status).json(outcome.body);
        execution = { item: outcome.body };
      } else if (action.actionType === "flag_duplicate" && req.body?.removeDuplicate) {
        const key = process.env.ADMIN_KEY;
        if (!key || req.get("x-admin-key") !== key) {
          return res.status(403).json({ error: "Admin key required to delete duplicate post" });
        }
        const dupId = Number(action.payload?.itemId || action.itemId);
        await query(`delete from public.items where id = $1`, [dupId]);
        execution = { deletedItemId: dupId };
      } else if (action.actionType === "escalate_security" && action.itemId) {
        await query(
          `update public.items
              set ai_safety_note = coalesce(ai_safety_note || ' · ', '') || 'Escalated for Main Gate Security handoff'
            where id = $1`,
          [action.itemId]
        );
        execution = { escalatedItemId: action.itemId };
      }

      const { rows: updated } = await query(
        `update public.agent_actions set status = 'approved', resolved_at = now() where id = $1 returning *`,
        [id]
      );
      await logAgentAction({
        action: "action_approved",
        engine: "human-in-the-loop",
        summary: `Approved agent proposal: ${action.title}`,
        steps: [{ tool: action.actionType, detail: `Confidence ${action.confidence}% approved` }],
        itemId: action.itemId,
      });

      res.json({ action: toAction(updated[0] || rows[0]), execution });
    } catch (err) { next(err); }
  });

  app.post("/api/agent/actions/:id/dismiss", async (req, res, next) => {
    try {
      const id = toId(req.params.id);
      if (!id) return res.status(400).json({ error: "Bad id" });
      const { rows } = await query(
        `update public.agent_actions set status = 'dismissed', resolved_at = now() where id = $1 returning *`,
        [id]
      );
      if (!rows.length) return res.status(404).json({ error: "Action not found" });
      res.json(toAction(rows[0]));
    } catch (err) { next(err); }
  });

  // List active/matched Lost Watches
  app.get("/api/agent/watches", async (_req, res, next) => {
    try {
      const { rows } = await query(
        `select w.*, i.title as matched_item_title, i.location as matched_item_location
           from public.lost_watches w
           left join public.items i on i.id = w.matched_item_id
          order by (w.status = 'resolved'), (w.status = 'watching'), w.created_at desc
          limit 30`
      );
      res.json(rows.map(toWatch));
    } catch (err) { next(err); }
  });

  app.post("/api/agent/watches/:id/resolve", async (req, res, next) => {
    try {
      const id = toId(req.params.id);
      if (!id) return res.status(400).json({ error: "Bad id" });
      const { rows } = await query(
        `update public.lost_watches set status = 'resolved' where id = $1 returning *`,
        [id]
      );
      if (!rows.length) return res.status(404).json({ error: "Watch not found" });
      res.json(toWatch(rows[0]));
    } catch (err) { next(err); }
  });

  // Live agent activity feed + summary stats (used by phones & Big Screen)
  app.get("/api/agent/activity", async (_req, res, next) => {
    try {
      const [logsRes, itemsRes, watchesRes, actionsRes] = await Promise.all([
        query(`select * from public.agent_logs order by created_at desc limit 20`),
        query(`select status from public.items`),
        query(`select status from public.lost_watches`),
        query(`select status from public.agent_actions`),
      ]);
      const waitingItems = itemsRes.rows.filter((r) => r.status === "waiting").length;
      const claimedItems = itemsRes.rows.filter((r) => r.status === "claimed").length;
      const watchingCount = watchesRes.rows.filter((r) => r.status === "watching").length;
      const matchedCount = watchesRes.rows.filter((r) => r.status === "matched").length;
      const pendingActionsCount = actionsRes.rows.filter((r) => r.status === "pending").length;

      res.json({
        agent: getAgentConfig(),
        watchdog: watchdogState,
        stats: { waitingItems, claimedItems, watchingCount, matchedCount, pendingActionsCount },
        logs: logsRes.rows.map((r) => ({
          id: Number(r.id),
          action: r.action,
          engine: r.engine,
          summary: r.summary,
          steps: Array.isArray(r.steps) ? r.steps : [],
          itemId: r.item_id ? Number(r.item_id) : null,
          createdAt: r.created_at,
        })),
      });
    } catch (err) { next(err); }
  });

  // Proactive Campus Digest & Cross-Match Sweep
  app.post("/api/agent/sweep", async (_req, res, next) => {
    try {
      const [itemsRes, watchesRes] = await Promise.all([
        query(`select * from public.items order by created_at desc limit 100`),
        query(`select * from public.lost_watches order by created_at desc limit 100`),
      ]);
      const items = itemsRes.rows.map(toItem);
      const watches = watchesRes.rows.map(toWatch);
      const sweep = runCampusSweep({ items, watches });

      for (const m of sweep.discoveredMatches) {
        await recordWatchMatch(m.watch.id, m.item.id, m.score, m.reason);
      }

      const summary = `Sweep scanned ${sweep.waitingCount} waiting item(s) & ${sweep.openWatchesCount} watch(es) → ${sweep.discoveredMatches.length} new match(es)`;
      await logAgentAction({
        action: "campus_sweep",
        engine: sweep.engine,
        summary,
        steps: sweep.recommendations.map((r) => ({ tool: "campus_sweep", detail: r })),
      });

      res.json({
        ...sweep,
        discoveredMatches: sweep.discoveredMatches.map((m) => ({
          watchId: m.watch.id,
          watchDescription: m.watch.description,
          itemId: m.item.id,
          itemTitle: m.item.title,
          score: m.score,
          reason: m.reason,
        })),
      });
    } catch (err) { next(err); }
  });

  // On-demand Autonomous Watchdog run (matches + duplicate scan + stale escalations)
  app.post("/api/agent/watchdog", async (req, res, next) => {
    try {
      const staleHours = req.body?.staleHours !== undefined ? Number(req.body.staleHours) : undefined;
      const report = await executeWatchdog({ manual: true, staleHours });
      res.json({
        ...report,
        matchedPairs: report.matchedPairs.map((m) => ({
          watchId: m.watch.id,
          itemId: m.item.id,
          itemTitle: m.item.title,
          score: m.score,
          reason: m.reason,
        })),
      });
    } catch (err) { next(err); }
  });

  // Organizer / Stage Ops Copilot
  app.post("/api/agent/copilot", async (req, res, next) => {
    try {
      const prompt = clean(req.body?.prompt, 240);
      if (!prompt) return res.status(400).json({ error: "Enter an ops question or command" });

      const dbTools = {
        async getInventorySnapshot() {
          const [itemsRes, watchesRes, actionsRes] = await Promise.all([
            query(`select * from public.items order by created_at desc limit 100`),
            query(`select * from public.lost_watches order by created_at desc limit 100`),
            query(`select status from public.agent_actions`),
          ]);
          const items = itemsRes.rows.map(toItem);
          const watches = watchesRes.rows.map(toWatch);
          const sweep = runCampusSweep({ items, watches });
          return {
            waitingCount: sweep.waitingCount,
            claimedCount: items.filter((i) => i.status === "claimed").length,
            openWatchesCount: sweep.openWatchesCount,
            pendingActionsCount: actionsRes.rows.filter((r) => r.status === "pending").length,
            byZone: sweep.byZone,
            priorityItems: sweep.priorityItems,
          };
        },
        async runWatchdogScan() {
          return executeWatchdog({ manual: false });
        },
        async resolveClaimedWatches() {
          const [itemsRes, watchesRes] = await Promise.all([
            query(`select * from public.items`),
            query(`select * from public.lost_watches`),
          ]);
          const claimedIds = new Set(itemsRes.rows.filter((i) => i.status === "claimed").map((i) => Number(i.id)));
          let count = 0;
          for (const w of watchesRes.rows) {
            if (w.status === "matched" && claimedIds.has(Number(w.matched_item_id))) {
              await query(`update public.lost_watches set status = 'resolved' where id = $1`, [w.id]);
              count += 1;
            }
          }
          return count;
        },
      };

      const result = await runOpsCopilot({ prompt, dbTools, bedrockClient });
      await logAgentAction({
        action: "ops_copilot",
        engine: result.engine,
        summary: `Copilot: "${prompt.slice(0, 70)}"`,
        steps: result.steps,
      });
      res.json(result);
    } catch (err) { next(err); }
  });

  // Stream the photo from the private S3 bucket
  app.get("/api/items/:id/photo", async (req, res, next) => {
    try {
      const id = toId(req.params.id);
      if (!id) return res.status(400).end();
      const { rows } = await query("select photo_key from public.items where id = $1", [id]);
      if (!rows.length || !rows[0].photo_key) return res.status(404).end();
      const obj = await getPhoto(rows[0].photo_key);
      res.set("Content-Type", obj.ContentType || "image/jpeg");
      res.set("Cache-Control", "public, max-age=86400");
      obj.Body.pipe(res);
    } catch (err) { next(err); }
  });

  // Stage safety: remove a post from the big screen (needs ADMIN_KEY)
  app.delete("/api/items/:id", async (req, res, next) => {
    try {
      const key = process.env.ADMIN_KEY;
      if (!key || req.get("x-admin-key") !== key) return res.status(403).json({ error: "Forbidden" });
      const id = toId(req.params.id);
      if (!id) return res.status(400).end();
      await query("delete from public.items where id = $1", [id]);
      res.status(204).end();
    } catch (err) { next(err); }
  });

  // Errors
  app.use((err, _req, res, _next) => {
    if (err?.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "Photo is too large (max 5 MB)" });
    console.error(err);
    res.status(500).json({ error: "Something went wrong" });
  });

  return app;
}

if (!process.env.VIT_LOST_FOUND_NO_LISTEN) {
  // Manual Mode creates/migrates tables on RDS at startup; Local Mode initializes the JSON store.
  // Easy Mode: Amplify applies migrations/ during every deploy, so we skip it.
  if (defaultDb.MODE !== "easy") await defaultDb.initSchema();

  const app = createApp();
  const watchdogMs = Number(process.env.AGENT_WATCHDOG_MS ?? 60000);
  if (watchdogMs > 0) {
    const timer = setInterval(() => {
      app.locals.runWatchdog({ manual: false }).catch((err) => console.warn("watchdog tick failed:", err.message));
    }, watchdogMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || "0.0.0.0";
  app.listen(port, host, () => console.log(`Lost & Found (${defaultDb.MODE} mode) listening on ${host}:${port}`));
}
