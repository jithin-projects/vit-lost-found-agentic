// Zero-config file-backed store used ONLY in Local Demo mode (when no PGHOST or Amplify backend is set).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, ".local-data");
const STORE_PATH = path.join(DATA_DIR, "store.json");

function defaultSeedState() {
  if (process.env.LOCAL_SEED === "0") {
    return { items: [], watches: [], logs: [], sessions: {}, actions: [], seq: { item: 1, watch: 1, log: 1, action: 1 } };
  }
  const now = Date.now();
  const minsAgo = (m) => new Date(now - m * 60 * 1000).toISOString();
  return {
    items: [
      {
        id: 1,
        title: "Blue Hydro Flask",
        location: "AB1 2nd floor",
        posted_by: "Kabir",
        photo_key: null,
        category: "bottle",
        tags: ["bottle", "blue", "hydro", "flask", "ab1"],
        ai_summary: "Blue Hydro Flask found near AB1 2nd floor",
        ai_safety_note: null,
        claim_hint: "What sticker or dent is on the bottle?",
        status: "waiting",
        claimed_by: null,
        created_at: minsAgo(18),
        claimed_at: null,
      },
      {
        id: 2,
        title: "Sony Black Earbuds Case",
        location: "Cafeteria",
        posted_by: "Meera",
        photo_key: null,
        category: "electronics",
        tags: ["electronics", "sony", "black", "earbuds", "case"],
        ai_summary: "Sony Black Earbuds Case found near Cafeteria",
        ai_safety_note: null,
        claim_hint: "What brand, color case, or sticker identifies this device?",
        status: "waiting",
        claimed_by: null,
        created_at: minsAgo(42),
        claimed_at: null,
      },
      {
        id: 3,
        title: "VIT Student ID Card",
        location: "Library Entrance",
        posted_by: "Security Desk",
        photo_key: null,
        category: "id-card",
        tags: ["id-card", "student", "id", "card", "library"],
        ai_summary: "VIT Student ID Card found near Library Entrance",
        ai_safety_note: "Privacy alert: looks like an ID/wallet. Avoid exposing card numbers in photos and hand over to Campus Security if unclaimed.",
        claim_hint: "What is the full name or registration number on the card?",
        status: "waiting",
        claimed_by: null,
        created_at: minsAgo(1600), // >24h old to demonstrate stale security escalation in Watchdog
        claimed_at: null,
      },
    ],
    watches: [
      {
        id: 1,
        description: "Lost my black backpack near Main Auditorium",
        category: "bag",
        location: "Auditorium",
        owner_name: "Rohan",
        keywords: ["bag", "black", "backpack", "auditorium"],
        status: "watching",
        matched_item_id: null,
        match_score: null,
        match_reason: null,
        created_at: minsAgo(25),
      },
    ],
    logs: [
      {
        id: 1,
        action: "photo_triage",
        engine: "local-agent",
        summary: 'Triaged "VIT Student ID Card" → id-card at Library Entrance',
        steps: [
          { tool: "local_attribute_triage", detail: 'Classified as "id-card" with tags [id-card, student, id, card, library]' },
          { tool: "privacy_guardrail", detail: "Privacy alert: looks like an ID/wallet." },
        ],
        item_id: 3,
        created_at: minsAgo(1600),
      },
    ],
    sessions: {},
    actions: [],
    seq: { item: 4, watch: 2, log: 2, action: 1 },
  };
}

function loadState(filePath = STORE_PATH) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // re-seed if file unreadable
  }
  const initial = defaultSeedState();
  saveState(initial, filePath);
  return initial;
}

function saveState(state, filePath = STORE_PATH) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2));
}

export function createLocalStore(filePath = STORE_PATH) {
  const state = loadState(filePath);

  async function query(sql, params = []) {
    const q = sql.trim().toLowerCase();
    if (q === "select 1") return { rows: [{ "?column?": 1 }] };

    if (q.startsWith("select * from public.items") && q.includes("where id = $1")) {
      return {
        rows: state.items.filter((i) => i.id === params[0] && (!q.includes("waiting") || i.status === "waiting")),
      };
    }
    if (q.startsWith("select * from public.items where status = 'waiting'")) {
      return { rows: state.items.filter((i) => i.status === "waiting") };
    }
    if (q.startsWith("select * from public.items")) {
      return {
        rows: [...state.items].sort(
          (a, b) => Number(a.status === "claimed") - Number(b.status === "claimed") || b.created_at.localeCompare(a.created_at)
        ),
      };
    }
    if (q.startsWith("insert into public.items")) {
      const row = {
        id: state.seq.item++,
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
      state.items.unshift(row);
      saveState(state, filePath);
      return { rows: [row] };
    }
    if (q.startsWith("update public.items") && q.includes("set status = 'claimed'")) {
      const row = state.items.find((i) => i.id === params[0] && i.status === "waiting");
      if (!row) return { rows: [] };
      row.status = "claimed";
      row.claimed_by = params[1];
      row.claimed_at = new Date().toISOString();
      saveState(state, filePath);
      return { rows: [row] };
    }
    if (q.startsWith("update public.items") && q.includes("set ai_safety_note")) {
      const row = state.items.find((i) => i.id === params[0]);
      if (row) {
        row.ai_safety_note = `${row.ai_safety_note ? row.ai_safety_note + " · " : ""}Escalated for Main Gate Security handoff`;
        saveState(state, filePath);
      }
      return { rows: row ? [row] : [] };
    }
    if (q.startsWith("delete from public.items")) {
      const idx = state.items.findIndex((i) => i.id === params[0]);
      if (idx >= 0) {
        state.items.splice(idx, 1);
        saveState(state, filePath);
      }
      return { rows: [] };
    }
    if (q.startsWith("select photo_key from public.items")) {
      const row = state.items.find((i) => i.id === params[0]);
      return { rows: row ? [{ photo_key: row.photo_key }] : [] };
    }

    if (q.startsWith("select * from public.lost_watches where status = 'watching'")) {
      return { rows: state.watches.filter((w) => w.status === "watching") };
    }
    if (q.startsWith("select w.*, i.title as matched_item_title")) {
      return {
        rows: state.watches.map((w) => {
          const item = state.items.find((i) => i.id === w.matched_item_id);
          return {
            ...w,
            matched_item_title: item?.title || null,
            matched_item_location: item?.location || null,
          };
        }),
      };
    }
    if (q.startsWith("select * from public.lost_watches")) {
      return { rows: [...state.watches] };
    }
    if (q.startsWith("insert into public.lost_watches")) {
      const row = {
        id: state.seq.watch++,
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
      state.watches.unshift(row);
      saveState(state, filePath);
      return { rows: [row] };
    }
    if (q.startsWith("update public.lost_watches") && q.includes("matched_item_id = $2")) {
      const w = state.watches.find((x) => x.id === params[0] && x.status === "watching");
      if (w) {
        w.status = "matched";
        w.matched_item_id = params[1];
        w.match_score = params[2];
        w.match_reason = params[3];
        saveState(state, filePath);
      }
      return { rows: w ? [w] : [] };
    }
    if (q.startsWith("update public.lost_watches set status = 'resolved' where matched_item_id")) {
      for (const w of state.watches) {
        if (w.matched_item_id === params[0]) w.status = "resolved";
      }
      saveState(state, filePath);
      return { rows: [] };
    }
    if (q.startsWith("update public.lost_watches set status = 'resolved' where id")) {
      const w = state.watches.find((x) => x.id === params[0]);
      if (w) {
        w.status = "resolved";
        saveState(state, filePath);
      }
      return { rows: w ? [w] : [] };
    }

    if (q.startsWith("select * from public.agent_sessions")) {
      const s = state.sessions[params[0]];
      return { rows: s ? [s] : [] };
    }
    if (q.startsWith("insert into public.agent_sessions")) {
      const existing = state.sessions[params[0]];
      const row = {
        session_id: params[0],
        owner_name: params[1] || existing?.owner_name || null,
        history: JSON.parse(params[2]),
        updated_at: new Date().toISOString(),
      };
      state.sessions[params[0]] = row;
      saveState(state, filePath);
      return { rows: [row] };
    }
    if (q.startsWith("delete from public.agent_sessions")) {
      delete state.sessions[params[0]];
      saveState(state, filePath);
      return { rows: [] };
    }

    if (q.startsWith("insert into public.agent_actions")) {
      if (params[1] && state.actions.some((a) => a.dedupe_key === params[1])) {
        return { rows: [] };
      }
      const row = {
        id: state.seq.action++,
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
      state.actions.unshift(row);
      saveState(state, filePath);
      return { rows: [row] };
    }
    if (q.startsWith("select * from public.agent_actions where dedupe_key")) {
      return { rows: state.actions.filter((a) => a.dedupe_key === params[0]) };
    }
    if (q.startsWith("select * from public.agent_actions where id = $1")) {
      return { rows: state.actions.filter((a) => a.id === params[0]) };
    }
    if (q.startsWith("select * from public.agent_actions")) {
      return {
        rows: [...state.actions].sort(
          (a, b) => Number(a.status !== "pending") - Number(b.status !== "pending") || b.created_at.localeCompare(a.created_at)
        ),
      };
    }
    if (q.startsWith("update public.agent_actions set status =")) {
      const nextStatus = q.includes("'approved'") ? "approved" : "dismissed";
      const row = state.actions.find((a) => a.id === params[0]);
      if (!row) return { rows: [] };
      row.status = nextStatus;
      row.resolved_at = new Date().toISOString();
      saveState(state, filePath);
      return { rows: [row] };
    }

    if (q.startsWith("insert into public.agent_logs")) {
      const row = {
        id: state.seq.log++,
        action: params[0],
        engine: params[1],
        summary: params[2],
        steps: JSON.parse(params[3]),
        item_id: params[4],
        created_at: new Date().toISOString(),
      };
      state.logs.unshift(row);
      state.logs = state.logs.slice(0, 100);
      saveState(state, filePath);
      return { rows: [row] };
    }
    if (q.startsWith("select * from public.agent_logs")) {
      return { rows: state.logs.slice(0, 20) };
    }
    if (q === "select status from public.items") {
      return { rows: state.items.map((i) => ({ status: i.status })) };
    }
    if (q === "select status from public.lost_watches") {
      return { rows: state.watches.map((w) => ({ status: w.status })) };
    }
    if (q === "select status from public.agent_actions") {
      return { rows: state.actions.map((a) => ({ status: a.status })) };
    }
    throw new Error(`Unsupported query in local store: ${sql}`);
  }

  return { query };
}
