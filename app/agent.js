// Autonomous Campus Lost & Found Agent
// Primary engine: Amazon Bedrock Converse API (multimodal + native tool use).
// Automatic fallback: deterministic multi-step local tool agent when Bedrock is unavailable.

export const CATEGORIES = [
  "electronics",
  "bottle",
  "id-card",
  "keys",
  "wallet",
  "accessories",
  "books",
  "clothing",
  "bag",
  "other",
];

const CATEGORY_KEYWORDS = {
  electronics: ["airpod", "airpods", "earbud", "earbuds", "headphone", "headphones", "charger", "cable", "adapter", "laptop", "macbook", "phone", "iphone", "android", "powerbank", "mouse", "keyboard", "pendrive", "usb", "calculator", "watch", "smartwatch"],
  bottle: ["bottle", "flask", "tumbler", "sipper", "thermos", "milton", "cello", "stanley", "hydro"],
  "id-card": ["id", "card", "identity", "hostel", "library", "aadhaar", "pan", "license", "badge", "lanyard", "smartcard"],
  keys: ["key", "keys", "keychain", "keyring", "fob", "bike", "scooter", "room"],
  wallet: ["wallet", "purse", "cardholder", "pouch", "cash", "credit", "debit"],
  accessories: ["glasses", "spectacles", "sunglasses", "specs", "umbrella", "ring", "bracelet", "watch", "belt", "cap"],
  books: ["book", "notebook", "diary", "journal", "register", "record", "manual", "notes", "pen", "pencil", "folder"],
  clothing: ["hoodie", "jacket", "sweater", "shirt", "tshirt", "scarf", "blazer", "coat", "gloves"],
  bag: ["bag", "backpack", "rucksack", "tote", "sling", "suitcase", "laptopbag"],
};

const STOP_WORDS = new Set([
  "a", "an", "the", "my", "i", "me", "near", "at", "in", "on", "of", "for", "to",
  "is", "was", "were", "with", "and", "or", "lost", "found", "missing", "left",
  "forgot", "dropped", "anyone", "see", "seen", "did", "has", "have", "please",
  "help", "find", "item", "something", "around", "campus", "floor", "room",
]);

const SENSITIVE_CATEGORIES = new Set(["id-card", "wallet", "keys"]);

export function getAgentConfig() {
  return {
    mode: (process.env.AGENT_MODE || "auto").toLowerCase(), // auto | bedrock | local
    modelId: process.env.BEDROCK_MODEL_ID || "us.amazon.nova-lite-v1:0",
    region: process.env.AWS_REGION || process.env.BUCKET_REGION || "us-east-1",
  };
}

let cachedSdk;
async function getBedrockRuntime() {
  if (cachedSdk !== undefined) return cachedSdk;
  try {
    cachedSdk = await import("@aws-sdk/client-bedrock-runtime");
  } catch {
    cachedSdk = null;
  }
  return cachedSdk;
}

async function resolveClient(explicitClient) {
  const cfg = getAgentConfig();
  if (cfg.mode === "local") return { client: null, cfg };
  if (explicitClient) return { client: explicitClient, cfg };
  const sdk = await getBedrockRuntime();
  if (!sdk) return { client: null, cfg };
  return { client: new sdk.BedrockRuntimeClient({ region: cfg.region }), cfg };
}

async function sendConverse(client, payload) {
  const sdk = await getBedrockRuntime();
  const ConverseCommand = sdk?.ConverseCommand;
  if (!ConverseCommand && typeof client.send !== "function") {
    throw new Error("Bedrock Converse client unavailable");
  }
  const timeoutMs = Number(process.env.BEDROCK_TIMEOUT_MS || 5000);
  const command = ConverseCommand ? new ConverseCommand(payload) : payload;
  return client.send(command, { abortSignal: AbortSignal.timeout(timeoutMs) });
}

export function tokenize(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
}

export function inferCategory(text, fallback = "other") {
  const tokens = tokenize(text);
  let best = fallback;
  let bestHits = 0;
  for (const [cat, words] of Object.entries(CATEGORY_KEYWORDS)) {
    const hits = tokens.filter((t) => words.some((w) => t === w || t.includes(w))).length;
    if (hits > bestHits) {
      bestHits = hits;
      best = cat;
    }
  }
  return best;
}

export function extractTags(text, category = "other") {
  const tokens = Array.from(new Set(tokenize(text)));
  if (category !== "other" && !tokens.includes(category)) tokens.unshift(category);
  return tokens.slice(0, 8);
}

export function safetyNoteForCategory(category) {
  if (category === "id-card" || category === "wallet") {
    return "Privacy alert: looks like an ID/wallet. Avoid exposing card numbers in photos and hand over to Campus Security if unclaimed.";
  }
  if (category === "keys") {
    return "Security tip: keep room/vehicle numbers vague until the owner confirms a key detail.";
  }
  return null;
}

export function defaultClaimQuestion(category) {
  switch (category) {
    case "electronics": return "What brand, color case, or wallpaper/sticker identifies this device?";
    case "bottle": return "What color/brand or sticker/dent is on this bottle?";
    case "id-card": return "What is the full name or registration number on the card?";
    case "wallet": return "What color is the wallet and what cards/items are inside?";
    case "keys": return "Describe the keychain or number of keys on the ring.";
    case "bag": return "What color/brand is the bag and what is inside the main pocket?";
    default: return "Mention one specific detail (color, brand, or sticker) to confirm it's yours.";
  }
}

export function scoreMatch(item, watch) {
  const itemText = `${item.title || ""} ${item.aiSummary || ""} ${(item.tags || []).join(" ")}`;
  const itemTokens = new Set(tokenize(itemText));
  const watchTokens = Array.from(new Set([...(watch.keywords || []), ...tokenize(watch.description || "")]));

  let score = 0;
  const reasons = [];

  if (item.category && watch.category && item.category === watch.category && item.category !== "other") {
    score += 35;
    reasons.push(`same category (${item.category})`);
  }

  const shared = watchTokens.filter((t) => itemTokens.has(t));
  if (shared.length) {
    score += Math.min(50, shared.length * 20);
    reasons.push(`matching keywords: ${shared.slice(0, 4).join(", ")}`);
  }

  const itemLocTokens = new Set(tokenize(item.location || ""));
  const watchLocTokens = tokenize(watch.location || "");
  const locShared = watchLocTokens.filter((t) => itemLocTokens.has(t));
  if (locShared.length) {
    score += 15;
    reasons.push(`same area (${locShared.join(", ")})`);
  }

  return {
    score: Math.min(100, score),
    reason: reasons.join(" · ") || "partial attribute overlap",
  };
}

/**
 * Detect likely duplicate unclaimed posts so finders/organizers avoid double-listing the same item.
 */
export function detectDuplicates(candidate, existingItems = []) {
  const candTokens = new Set(tokenize(`${candidate.title || ""} ${(candidate.tags || []).join(" ")}`));
  if (!candTokens.size) return [];
  const candLoc = new Set(tokenize(candidate.location || ""));
  const out = [];

  for (const item of existingItems) {
    if (item.status && item.status !== "waiting") continue;
    if (candidate.id && item.id === candidate.id) continue;
    const itemTokens = new Set(tokenize(`${item.title || ""} ${(item.tags || []).join(" ")}`));
    const shared = Array.from(candTokens).filter((t) => itemTokens.has(t));
    if (!shared.length) continue;

    const overlapRatio = shared.length / Math.max(1, Math.min(candTokens.size, itemTokens.size));
    let score = Math.round(overlapRatio * 55);
    const reasons = [`shared terms: ${shared.slice(0, 3).join(", ")}`];

    if (candidate.category && item.category && candidate.category === item.category && candidate.category !== "other") {
      score += 25;
      reasons.push(`same category (${item.category})`);
    }
    const itemLoc = new Set(tokenize(item.location || ""));
    const sharedLoc = Array.from(candLoc).filter((l) => itemLoc.has(l));
    if (sharedLoc.length) {
      score += 20;
      reasons.push(`same area (${sharedLoc.join(", ")})`);
    }

    if (score >= 65) {
      out.push({ item, score: Math.min(100, score), reason: reasons.join(" · ") });
    }
  }

  return out.sort((a, b) => b.score - a.score).slice(0, 3);
}

function parseJsonObject(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

function imageFormatFromMime(mimeType) {
  if (mimeType === "image/png") return "png";
  if (mimeType === "image/webp") return "webp";
  return "jpeg";
}

function localTriage({ title, location, mimeType }) {
  const combined = `${title || ""} ${location || ""}`.trim();
  const category = inferCategory(combined);
  const tags = extractTags(combined, category);
  const cleanTitle = (title || "").trim();
  const suggestedTitle = cleanTitle || (mimeType ? `Found ${category === "other" ? "item" : category.replace("-", " ")}` : "");
  return {
    suggestedTitle,
    category,
    tags,
    summary: cleanTitle
      ? `${cleanTitle}${location ? ` found near ${location}` : ""}`
      : `Photo uploaded${location ? ` near ${location}` : ""} — review and confirm title`,
    safetyNote: safetyNoteForCategory(category),
    suggestedClaimQuestion: SENSITIVE_CATEGORIES.has(category) || category === "electronics"
      ? defaultClaimQuestion(category)
      : null,
  };
}

/**
 * Autonomous Vision & Attribute Triage + Lost-Watch Matchmaker.
 */
export async function triageFoundItem({
  title = "",
  location = "",
  imageBuffer = null,
  mimeType = null,
  existingWatches = [],
  existingItems = [],
  bedrockClient = null,
}) {
  const steps = [];
  const { client, cfg } = await resolveClient(bedrockClient);
  let engine = "local-agent";
  let triage = null;

  if (client && (imageBuffer || title)) {
    try {
      const content = [
        {
          text:
            `You are an autonomous Campus Lost & Found triage agent. Inspect the provided photo and/or text.\n` +
            `Existing title hint: "${title || "(none)"}". Location hint: "${location || "(none)"}".\n` +
            `Respond ONLY with valid JSON matching:\n` +
            `{"suggestedTitle":"short concise item name <=60 chars","category":"one of: ${CATEGORIES.join(", ")}",` +
            `"tags":["3-6 lowercase keywords"],"summary":"one concise sentence","safetyNote":"privacy/security warning or null",` +
            `"suggestedClaimQuestion":"one verification question for the true owner or null"}`,
        },
      ];
      if (imageBuffer) {
        content.push({
          image: {
            format: imageFormatFromMime(mimeType),
            source: { bytes: new Uint8Array(imageBuffer) },
          },
        });
      }
      const resp = await sendConverse(client, {
        modelId: cfg.modelId,
        messages: [{ role: "user", content }],
        inferenceConfig: { maxTokens: 350, temperature: 0.1 },
      });
      const text = (resp?.output?.message?.content || []).map((b) => b.text || "").join("\n");
      const parsed = parseJsonObject(text);
      if (parsed && parsed.suggestedTitle) {
        engine = "bedrock";
        const category = CATEGORIES.includes(parsed.category) ? parsed.category : inferCategory(parsed.suggestedTitle);
        triage = {
          suggestedTitle: String(parsed.suggestedTitle).slice(0, 80),
          category,
          tags: Array.isArray(parsed.tags) ? parsed.tags.map((t) => String(t).toLowerCase()).slice(0, 8) : extractTags(parsed.suggestedTitle, category),
          summary: String(parsed.summary || "").slice(0, 200) || null,
          safetyNote: parsed.safetyNote ? String(parsed.safetyNote).slice(0, 200) : safetyNoteForCategory(category),
          suggestedClaimQuestion: parsed.suggestedClaimQuestion ? String(parsed.suggestedClaimQuestion).slice(0, 140) : null,
        };
        steps.push({
          tool: "bedrock_vision_triage",
          detail: `Identified "${triage.suggestedTitle}" in category "${triage.category}" using ${cfg.modelId}`,
        });
      }
    } catch (err) {
      steps.push({
        tool: "bedrock_fallback",
        detail: `Bedrock unavailable (${err.name || "error"}), switched to local triage agent`,
      });
    }
  }

  if (!triage) {
    triage = localTriage({ title, location, mimeType });
    steps.push({
      tool: "local_attribute_triage",
      detail: `Classified as "${triage.category}" with tags [${triage.tags.join(", ")}]`,
    });
  }

  if (triage.safetyNote) {
    steps.push({ tool: "privacy_guardrail", detail: triage.safetyNote });
  }

  const candidateItem = {
    title: title || triage.suggestedTitle,
    location,
    category: triage.category,
    tags: triage.tags,
    aiSummary: triage.summary,
  };

  const matches = (existingWatches || [])
    .filter((w) => w.status === "watching")
    .map((watch) => {
      const { score, reason } = scoreMatch(candidateItem, watch);
      return { watch, score, reason };
    })
    .filter((m) => m.score >= 40)
    .sort((a, b) => b.score - a.score);

  steps.push({
    tool: "match_lost_watches",
    detail: matches.length
      ? `Found ${matches.length} matching lost watch(es) (top score ${matches[0].score}%)`
      : `Checked ${existingWatches.length} active lost watch(es) — no match yet`,
  });

  const duplicates = detectDuplicates(candidateItem, existingItems);
  if (duplicates.length) {
    steps.push({
      tool: "duplicate_guard",
      detail: `Warning: resembles existing item #${duplicates[0].item.id} "${duplicates[0].item.title}" (${duplicates[0].score}%)`,
    });
  }

  return { engine, triage, matches, duplicates, steps };
}

const CONCIERGE_TOOL_SPEC = [
  {
    toolSpec: {
      name: "search_found_items",
      description: "Search currently unclaimed found items in the campus database using keywords, optional category, and optional location.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            keywords: { type: "array", items: { type: "string" }, description: "Search keywords like color, brand, object type" },
            category: { type: "string", description: `Optional category: ${CATEGORIES.join(", ")}` },
            location: { type: "string", description: "Optional campus building or spot" },
          },
          required: ["keywords"],
        },
      },
    },
  },
  {
    toolSpec: {
      name: "list_recent_items",
      description: "List the most recent unclaimed items posted on campus.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            limit: { type: "integer", description: "Max items to return (1-15)" },
          },
        },
      },
    },
  },
  {
    toolSpec: {
      name: "create_lost_watch",
      description: "Create a proactive Lost Watch alert so the student gets matched automatically if a matching item is posted later.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            description: { type: "string", description: "Concise description of what was lost" },
            category: { type: "string" },
            location: { type: "string" },
            keywords: { type: "array", items: { type: "string" } },
          },
          required: ["description"],
        },
      },
    },
  },
  {
    toolSpec: {
      name: "get_item_details",
      description: "Inspect full details of a specific found item by ID, including any verification question.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            itemId: { type: "integer", description: "Item ID to inspect" },
          },
          required: ["itemId"],
        },
      },
    },
  },
  {
    toolSpec: {
      name: "propose_claim",
      description: "Propose a human-in-the-loop claim action for an item when the student confirms it matches theirs.",
      inputSchema: {
        json: {
          type: "object",
          properties: {
            itemId: { type: "integer", description: "ID of the matching found item" },
            reason: { type: "string", description: "Why this item appears to match the student's description" },
            confidence: { type: "integer", description: "Confidence percentage 0-100" },
          },
          required: ["itemId", "reason"],
        },
      },
    },
  },
];

async function executeConciergeTool(name, input, ownerName, dbTools) {
  if (name === "search_found_items") {
    const keywords = Array.isArray(input?.keywords) ? input.keywords : tokenize(input?.query || "");
    const items = await dbTools.searchFoundItems({
      keywords,
      category: input?.category || null,
      location: input?.location || null,
    });
    return {
      result: { count: items.length, items },
      summary: `Searched found items (${keywords.join(", ") || "all"}) → ${items.length} candidate(s)`,
    };
  }
  if (name === "list_recent_items") {
    const items = await dbTools.listRecentItems({ limit: Math.min(15, Number(input?.limit || 8)) });
    return {
      result: { count: items.length, items },
      summary: `Inspected ${items.length} recent unclaimed item(s)`,
    };
  }
  if (name === "create_lost_watch") {
    const watch = await dbTools.createLostWatch({
      description: String(input?.description || "").slice(0, 240),
      category: CATEGORIES.includes(input?.category) ? input.category : inferCategory(input?.description),
      location: input?.location ? String(input.location).slice(0, 80) : null,
      ownerName: ownerName ? String(ownerName).slice(0, 40) : null,
      keywords: Array.isArray(input?.keywords) && input.keywords.length
        ? input.keywords.map((k) => String(k).toLowerCase()).slice(0, 8)
        : extractTags(input?.description || ""),
    });
    return {
      result: { watch },
      summary: `Registered Lost Watch #${watch.id} for "${watch.description}"`,
    };
  }
  if (name === "get_item_details" && dbTools.getItemById) {
    const item = await dbTools.getItemById(Number(input?.itemId));
    return {
      result: { found: Boolean(item), item: item || null },
      summary: item ? `Loaded details for #${item.id} "${item.title}"` : `Item #${input?.itemId} not found`,
    };
  }
  if (name === "propose_claim" && dbTools.createProposedAction) {
    const itemId = Number(input?.itemId);
    const item = dbTools.getItemById ? await dbTools.getItemById(itemId) : null;
    if (!item || item.status !== "waiting") {
      return {
        result: { error: "Item is no longer waiting to be claimed" },
        summary: `Skipped claim proposal — item #${itemId} unavailable`,
      };
    }
    const action = await dbTools.createProposedAction({
      actionType: "propose_claim",
      dedupeKey: `claim:${itemId}:${ownerName || "anon"}`,
      title: `Confirm claim on #${item.id} "${item.title}"`,
      rationale: String(input?.reason || "Matched student's description").slice(0, 300),
      confidence: Math.min(100, Math.max(40, Number(input?.confidence || 85))),
      itemId: item.id,
      payload: {
        itemId: item.id,
        itemTitle: item.title,
        claimantName: ownerName || null,
        question: item.claimQuestion || null,
      },
    });
    return {
      result: { action },
      summary: `Proposed claim action #${action.id} for "${item.title}"`,
    };
  }
  return { result: { error: `Unknown tool: ${name}` }, summary: `Skipped unknown tool ${name}` };
}

function buildConversationMessages(history, cleanMsg, ownerName) {
  const msgs = [];
  for (const turn of (history || []).slice(-6)) {
    if (!turn?.text) continue;
    msgs.push({
      role: turn.role === "assistant" ? "assistant" : "user",
      content: [{ text: String(turn.text).slice(0, 500) }],
    });
  }
  msgs.push({
    role: "user",
    content: [
      {
        text:
          `Student message: "${cleanMsg}"` +
          (ownerName ? `\nStudent name: "${ownerName}"` : ""),
      },
    ],
  });
  return msgs;
}

/**
 * Multi-turn stateful tool-calling Concierge Agent for students looking for lost items.
 */
export async function runConciergeAgent({ message, ownerName = null, history = [], dbTools, bedrockClient = null }) {
  const cleanMsg = String(message || "").trim();
  if (!cleanMsg) {
    throw new Error("Please describe what you lost.");
  }

  const steps = [];
  const collectedMatches = new Map();
  let createdWatch = null;
  let proposedAction = null;
  const { client, cfg } = await resolveClient(bedrockClient);

  if (client) {
    try {
      const messages = buildConversationMessages(history, cleanMsg, ownerName);
      const system = [
        {
          text:
            "You are the VIT Bhopal Lost & Found Concierge Agent. " +
            "Always call search_found_items first to check current inventory (combining details from conversation history if the student is clarifying). " +
            "If the student explicitly asks to claim a specific matching item or confirms it is theirs, call get_item_details and then propose_claim. " +
            "If nothing matches well, call list_recent_items to double-check, and then call create_lost_watch so the student is notified automatically when someone finds it. " +
            "Be concise, helpful, and reference exact item titles, IDs, and locations returned by tools.",
        },
      ];

      for (let turn = 0; turn < 5; turn++) {
        const resp = await sendConverse(client, {
          modelId: cfg.modelId,
          system,
          messages,
          toolConfig: { tools: CONCIERGE_TOOL_SPEC },
          inferenceConfig: { maxTokens: 450, temperature: 0.2 },
        });
        const msgOut = resp?.output?.message;
        if (!msgOut) break;
        messages.push(msgOut);

        const toolUses = (msgOut.content || []).filter((b) => b.toolUse);
        if (resp.stopReason === "tool_use" && toolUses.length) {
          const toolResultBlocks = [];
          for (const block of toolUses) {
            const { toolUseId, name, input } = block.toolUse;
            const { result, summary } = await executeConciergeTool(name, input, ownerName, dbTools);
            steps.push({ tool: name, input, detail: summary });
            if (Array.isArray(result.items)) {
              for (const item of result.items) collectedMatches.set(item.id, item);
            }
            if (result.item) collectedMatches.set(result.item.id, result.item);
            if (result.watch) createdWatch = result.watch;
            if (result.action) proposedAction = result.action;
            toolResultBlocks.push({
              toolResult: {
                toolUseId,
                content: [{ json: result }],
              },
            });
          }
          messages.push({ role: "user", content: toolResultBlocks });
          continue;
        }

        const reply = (msgOut.content || []).map((b) => b.text || "").join("\n").trim();
        return {
          engine: "bedrock",
          reply: reply || "Checked current found items for you.",
          matchedItems: Array.from(collectedMatches.values()),
          createdWatch,
          proposedAction,
          steps,
        };
      }
    } catch (err) {
      steps.push({
        tool: "bedrock_fallback",
        detail: `Bedrock unavailable (${err.name || "error"}), running local multi-step tool agent`,
      });
    }
  }

  // Deterministic multi-turn local tool loop
  const priorUserContext = (history || [])
    .filter((h) => h.role === "user")
    .slice(-2)
    .map((h) => h.text)
    .join(" ");
  const priorMatchIds = (history || [])
    .flatMap((h) => h.matchedItemIds || [])
    .filter((id) => Number.isInteger(Number(id)));

  const explicitIdMatch = cleanMsg.match(/#(\d+)\b/);
  const wantsClaim = /\b(claim|that one|this is mine|reserve|yes.*mine|confirm)\b/i.test(cleanMsg);

  if (wantsClaim && (explicitIdMatch || priorMatchIds.length) && dbTools.getItemById && dbTools.createProposedAction) {
    const targetId = Number(explicitIdMatch ? explicitIdMatch[1] : priorMatchIds[0]);
    const detailRes = await executeConciergeTool("get_item_details", { itemId: targetId }, ownerName, dbTools);
    steps.push({ tool: "get_item_details", input: { itemId: targetId }, detail: detailRes.summary });

    if (detailRes.result.item && detailRes.result.item.status === "waiting") {
      collectedMatches.set(detailRes.result.item.id, detailRes.result.item);
      const claimRes = await executeConciergeTool(
        "propose_claim",
        { itemId: targetId, reason: `User confirmed item #${targetId} matches their lost report`, confidence: 90 },
        ownerName,
        dbTools
      );
      steps.push({ tool: "propose_claim", input: { itemId: targetId }, detail: claimRes.summary });
      proposedAction = claimRes.result.action || null;
      return {
        engine: "local-agent",
        reply: proposedAction
          ? `Prepared claim confirmation for #${detailRes.result.item.id} "${detailRes.result.item.title}" — tap "Confirm & Claim" below to complete it.`
          : `Item #${targetId} is ready on the board — tap "This is mine!" to claim it.`,
        matchedItems: [detailRes.result.item],
        createdWatch: null,
        proposedAction,
        steps,
      };
    }
  }

  const combinedQuery = priorUserContext && cleanMsg.split(/\s+/).length <= 5
    ? `${priorUserContext} ${cleanMsg}`
    : cleanMsg;
  const keywords = extractTags(combinedQuery);
  const category = inferCategory(combinedQuery);
  const wantsWatch = /\b(watch|alert|notify|ping|tell me|let me know)\b/i.test(cleanMsg);

  const searchRes = await executeConciergeTool(
    "search_found_items",
    { keywords, category: category === "other" ? undefined : category },
    ownerName,
    dbTools
  );
  steps.push({ tool: "search_found_items", input: { keywords, category }, detail: searchRes.summary });
  for (const item of searchRes.result.items) collectedMatches.set(item.id, item);

  if (collectedMatches.size === 0) {
    const recentRes = await executeConciergeTool("list_recent_items", { limit: 8 }, ownerName, dbTools);
    steps.push({ tool: "list_recent_items", input: { limit: 8 }, detail: recentRes.summary });
    const querySet = new Set(keywords);
    for (const item of recentRes.result.items) {
      const itemTokens = tokenize(`${item.title} ${item.location} ${(item.tags || []).join(" ")}`);
      if (itemTokens.some((t) => querySet.has(t)) || (category !== "other" && item.category === category)) {
        collectedMatches.set(item.id, item);
      }
    }
  }

  const matchedItems = Array.from(collectedMatches.values());
  if (matchedItems.length === 1 && dbTools.createProposedAction && dbTools.getItemById) {
    const top = matchedItems[0];
    const propRes = await executeConciergeTool(
      "propose_claim",
      { itemId: top.id, reason: `Strong single match for "${cleanMsg.slice(0, 80)}"`, confidence: 82 },
      ownerName,
      dbTools
    );
    steps.push({ tool: "propose_claim", input: { itemId: top.id }, detail: propRes.summary });
    proposedAction = propRes.result.action || null;
  }

  if (matchedItems.length === 0 || wantsWatch) {
    const watchRes = await executeConciergeTool(
      "create_lost_watch",
      {
        description: combinedQuery.slice(0, 240),
        category,
        keywords,
      },
      ownerName,
      dbTools
    );
    steps.push({ tool: "create_lost_watch", input: { description: combinedQuery.slice(0, 80), category }, detail: watchRes.summary });
    createdWatch = watchRes.result.watch;
  }

  let reply;
  if (matchedItems.length > 0 && createdWatch) {
    reply = `Found ${matchedItems.length} possible match(es) right now, and also set up Lost Watch #${createdWatch.id} so you catch new posts too.`;
  } else if (matchedItems.length > 0) {
    const top = matchedItems.slice(0, 3).map((i) => `#${i.id} "${i.title}" (${i.location})`).join(", ");
    reply = proposedAction
      ? `Found a strong match: ${top}. Confirm the proposed claim below or ask a follow-up question!`
      : `Good news! Found ${matchedItems.length} possible match(es): ${top}. Reply with "#id claim" or tap "This is mine!" on a card.`;
  } else {
    reply = `No matching item has been posted yet, so I created Lost Watch #${createdWatch.id}. The moment someone posts a matching ${category === "other" ? "item" : category}, I'll flag it automatically.`;
  }

  return {
    engine: "local-agent",
    reply,
    matchedItems,
    createdWatch,
    proposedAction,
    steps,
  };
}

/**
 * Claim verification step when an item has a verification question / hint.
 */
export async function verifyClaim({ item, claimantName = "", answer = "", bedrockClient = null }) {
  const hint = (item?.claimQuestion || item?.claimHint || item?.claim_hint || "").trim();
  if (!hint) {
    return { verified: true, engine: "local-agent", note: "No verification challenge configured" };
  }

  const cleanAnswer = String(answer || "").trim();
  if (!cleanAnswer) {
    return {
      verified: false,
      requiresAnswer: true,
      question: hint,
      engine: "local-agent",
      note: "Verification answer required before claiming",
    };
  }

  const { client, cfg } = await resolveClient(bedrockClient);
  if (client) {
    try {
      const resp = await sendConverse(client, {
        modelId: cfg.modelId,
        messages: [
          {
            role: "user",
            content: [
              {
                text:
                  `You are verifying ownership of a lost item.\n` +
                  `Item: "${item.title}" at "${item.location}".\n` +
                  `Finder's question/hint: "${hint}".\n` +
                  `Claimant (${claimantName || "anonymous"}) answered: "${cleanAnswer}".\n` +
                  `Is this a plausible, specific good-faith answer (not gibberish or empty)? Respond ONLY JSON: {"verified": true|false, "note": "short reason"}`,
              },
            ],
          },
        ],
        inferenceConfig: { maxTokens: 120, temperature: 0 },
      });
      const text = (resp?.output?.message?.content || []).map((b) => b.text || "").join("\n");
      const parsed = parseJsonObject(text);
      if (parsed && typeof parsed.verified === "boolean") {
        return {
          verified: parsed.verified,
          engine: "bedrock",
          note: String(parsed.note || "Verified by Bedrock agent"),
        };
      }
    } catch {
      // fall through to local verifier
    }
  }

  const ok = cleanAnswer.length >= 2 && !/^(test|idk|na|none|\?+)$/i.test(cleanAnswer);
  return {
    verified: ok,
    engine: "local-agent",
    note: ok
      ? `Recorded verification response from ${claimantName || "claimant"}`
      : "Please provide a specific identifying detail",
  };
}

/**
 * Proactive campus sweep: detects cross-matches, groups by building, and recommends volunteer actions.
 */
export function runCampusSweep({ items = [], watches = [] }) {
  const waiting = items.filter((i) => i.status === "waiting");
  const openWatches = watches.filter((w) => w.status === "watching");

  const discoveredMatches = [];
  for (const watch of openWatches) {
    let best = null;
    for (const item of waiting) {
      const m = scoreMatch(item, watch);
      if (m.score >= 45 && (!best || m.score > best.score)) {
        best = { item, watch, score: m.score, reason: m.reason };
      }
    }
    if (best) discoveredMatches.push(best);
  }

  const byZone = {};
  const priorityItems = [];
  for (const item of waiting) {
    const zone = (item.location || "Unknown").split(/[,/-]/)[0].trim() || "Unknown";
    byZone[zone] = (byZone[zone] || 0) + 1;
    if (SENSITIVE_CATEGORIES.has(item.category) || item.category === "electronics") {
      priorityItems.push({ id: item.id, title: item.title, category: item.category, location: item.location });
    }
  }

  const recommendations = [];
  if (discoveredMatches.length) {
    recommendations.push(`Connect ${discoveredMatches.length} newly matched lost watch(es) with posted items.`);
  }
  if (priorityItems.length) {
    recommendations.push(`${priorityItems.length} sensitive/high-value item(s) waiting (IDs, keys, wallets, electronics) — consider handing unclaimed ones to Main Gate Security after the event.`);
  }
  if (!recommendations.length) {
    recommendations.push(waiting.length ? "All waiting items are triaged and monitored against incoming lost watches." : "Queue is clear — no unclaimed items waiting.");
  }

  return {
    engine: getAgentConfig().mode === "local" ? "local-agent" : "auto",
    waitingCount: waiting.length,
    openWatchesCount: openWatches.length,
    discoveredMatches,
    byZone,
    priorityItems,
    recommendations,
  };
}

/**
 * Autonomous background watchdog: matches open watches, flags duplicate posts,
 * and escalates stale sensitive/high-value items to Campus Security.
 */
export function runAutonomousWatchdog({
  items = [],
  watches = [],
  staleHours = Number(process.env.STALE_ESCALATION_HOURS || 24),
  nowMs = Date.now(),
}) {
  const sweep = runCampusSweep({ items, watches });
  const waiting = items.filter((i) => i.status === "waiting");
  const steps = [];

  steps.push({
    tool: "watchdog_match_scan",
    detail: `Scanned ${waiting.length} waiting item(s) vs ${sweep.openWatchesCount} watch(es) → ${sweep.discoveredMatches.length} match(es)`,
  });

  const duplicateProposals = [];
  const seenPairs = new Set();
  for (let i = 0; i < waiting.length; i++) {
    const item = waiting[i];
    const dups = detectDuplicates(item, waiting.slice(i + 1));
    for (const d of dups) {
      const low = Math.min(item.id, d.item.id);
      const high = Math.max(item.id, d.item.id);
      const pairKey = `dup:${low}:${high}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      duplicateProposals.push({
        actionType: "flag_duplicate",
        dedupeKey: pairKey,
        title: `Possible duplicate: #${high} "${item.title}" & #${low} "${d.item.title}"`,
        rationale: `${d.score}% overlap (${d.reason})`,
        confidence: d.score,
        itemId: high,
        payload: { itemId: high, duplicateOfId: low, score: d.score },
      });
    }
  }
  steps.push({
    tool: "watchdog_duplicate_scan",
    detail: duplicateProposals.length
      ? `Detected ${duplicateProposals.length} likely duplicate post pair(s)`
      : "No duplicate posts detected",
  });

  const staleThresholdMs = Math.max(1, staleHours) * 3600 * 1000;
  const escalationProposals = [];
  for (const item of waiting) {
    const isPriority = SENSITIVE_CATEGORIES.has(item.category) || item.category === "electronics";
    const ageMs = nowMs - new Date(item.createdAt || item.created_at || nowMs).getTime();
    if (isPriority && ageMs >= staleThresholdMs) {
      const ageHrs = Math.round(ageMs / 3600000);
      escalationProposals.push({
        actionType: "escalate_security",
        dedupeKey: `stale:${item.id}`,
        title: `Forward unclaimed ${item.category} #${item.id} "${item.title}" to Security`,
        rationale: `Waiting ${ageHrs}h at ${item.location} (exceeds ${staleHours}h safety threshold)`,
        confidence: 92,
        itemId: item.id,
        payload: { itemId: item.id, ageHours: ageHrs, location: item.location },
      });
    }
  }
  steps.push({
    tool: "watchdog_stale_escalation",
    detail: escalationProposals.length
      ? `Flagged ${escalationProposals.length} stale priority item(s) for Main Gate Security handoff`
      : `No priority items older than ${staleHours}h`,
  });

  return {
    engine: sweep.engine,
    matchedPairs: sweep.discoveredMatches,
    duplicateProposals,
    escalationProposals,
    byZone: sweep.byZone,
    priorityItems: sweep.priorityItems,
    recommendations: sweep.recommendations,
    steps,
  };
}

const COPILOT_TOOL_SPEC = [
  {
    toolSpec: {
      name: "get_inventory_snapshot",
      description: "Get live Lost & Found metrics, counts by building/zone, category breakdown, and pending agent proposals.",
      inputSchema: { json: { type: "object", properties: {} } },
    },
  },
  {
    toolSpec: {
      name: "run_watchdog_scan",
      description: "Run the autonomous watchdog to match watches, detect duplicate posts, and propose stale security escalations.",
      inputSchema: { json: { type: "object", properties: {} } },
    },
  },
  {
    toolSpec: {
      name: "resolve_stale_matched_watches",
      description: "Automatically resolve matched watches whose item has already been claimed.",
      inputSchema: { json: { type: "object", properties: {} } },
    },
  },
];

/**
 * Organizer / Stage Ops Copilot using Bedrock tool-calling or deterministic intent routing.
 */
export async function runOpsCopilot({ prompt, dbTools, bedrockClient = null }) {
  const cleanPrompt = String(prompt || "").trim();
  if (!cleanPrompt) throw new Error("Enter an ops question or command.");

  const steps = [];
  let snapshot = null;
  let watchdogReport = null;
  let resolvedCount = 0;
  const { client, cfg } = await resolveClient(bedrockClient);

  async function runCopilotTool(name) {
    if (name === "get_inventory_snapshot") {
      snapshot = await dbTools.getInventorySnapshot();
      return {
        result: snapshot,
        summary: `Snapshot: ${snapshot.waitingCount} waiting, ${snapshot.claimedCount} claimed, ${snapshot.pendingActionsCount} pending action(s)`,
      };
    }
    if (name === "run_watchdog_scan") {
      watchdogReport = await dbTools.runWatchdogScan();
      return {
        result: {
          matches: watchdogReport.matchedPairs.length,
          duplicates: watchdogReport.duplicateProposals.length,
          escalations: watchdogReport.escalationProposals.length,
          recommendations: watchdogReport.recommendations,
        },
        summary: `Watchdog scan: ${watchdogReport.matchedPairs.length} match(es), ${watchdogReport.duplicateProposals.length} duplicate(s), ${watchdogReport.escalationProposals.length} escalation(s)`,
      };
    }
    if (name === "resolve_stale_matched_watches") {
      resolvedCount = await dbTools.resolveClaimedWatches();
      return {
        result: { resolvedCount },
        summary: `Resolved ${resolvedCount} watch(es) linked to already-claimed items`,
      };
    }
    return { result: { error: `Unknown tool: ${name}` }, summary: `Skipped unknown tool ${name}` };
  }

  if (client) {
    try {
      const messages = [{ role: "user", content: [{ text: cleanPrompt }] }];
      const system = [
        {
          text:
            "You are the Campus Lost & Found Ops Copilot for event organizers. " +
            "Use your tools to inspect live inventory, run watchdog scans for duplicates/escalations, or clean up claimed watches. " +
            "Give concise, actionable operational answers grounded in tool outputs.",
        },
      ];
      for (let turn = 0; turn < 4; turn++) {
        const resp = await sendConverse(client, {
          modelId: cfg.modelId,
          system,
          messages,
          toolConfig: { tools: COPILOT_TOOL_SPEC },
          inferenceConfig: { maxTokens: 420, temperature: 0.2 },
        });
        const msgOut = resp?.output?.message;
        if (!msgOut) break;
        messages.push(msgOut);
        const toolUses = (msgOut.content || []).filter((b) => b.toolUse);
        if (resp.stopReason === "tool_use" && toolUses.length) {
          const results = [];
          for (const block of toolUses) {
            const { toolUseId, name } = block.toolUse;
            const { result, summary } = await runCopilotTool(name);
            steps.push({ tool: name, detail: summary });
            results.push({ toolResult: { toolUseId, content: [{ json: result }] } });
          }
          messages.push({ role: "user", content: results });
          continue;
        }
        const reply = (msgOut.content || []).map((b) => b.text || "").join("\n").trim();
        return { engine: "bedrock", reply, snapshot, watchdogReport, resolvedCount, steps };
      }
    } catch (err) {
      steps.push({
        tool: "bedrock_fallback",
        detail: `Bedrock unavailable (${err.name || "error"}), running local Ops Copilot`,
      });
    }
  }

  const snap = await runCopilotTool("get_inventory_snapshot");
  steps.push({ tool: "get_inventory_snapshot", detail: snap.summary });

  if (/\b(scan|watchdog|duplicate|escalat|sweep|check|audit|clean)\b/i.test(cleanPrompt)) {
    const scan = await runCopilotTool("run_watchdog_scan");
    steps.push({ tool: "run_watchdog_scan", detail: scan.summary });
  }
  if (/\b(resolve|clean|cleanup|tidy|stale)\b/i.test(cleanPrompt)) {
    const res = await runCopilotTool("resolve_stale_matched_watches");
    steps.push({ tool: "resolve_stale_matched_watches", detail: res.summary });
  }

  const zonesText = Object.entries(snapshot.byZone || {})
    .map(([z, n]) => `${z} (${n})`)
    .join(", ");
  const parts = [
    `Queue status: ${snapshot.waitingCount} waiting, ${snapshot.claimedCount} claimed, ${snapshot.openWatchesCount} open watches, ${snapshot.pendingActionsCount} pending action(s).`,
  ];
  if (zonesText) parts.push(`Top zones: ${zonesText}.`);
  if (watchdogReport) {
    parts.push(
      `Watchdog found ${watchdogReport.matchedPairs.length} new match(es), ${watchdogReport.duplicateProposals.length} possible duplicate(s), and ${watchdogReport.escalationProposals.length} stale escalation(s).`
    );
  }
  if (resolvedCount > 0) parts.push(`Cleaned up ${resolvedCount} claimed watch(es).`);

  return {
    engine: "local-agent",
    reply: parts.join(" "),
    snapshot,
    watchdogReport,
    resolvedCount,
    steps,
  };
}
