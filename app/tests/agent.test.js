import test from "node:test";
import assert from "node:assert/strict";
import {
  triageFoundItem,
  runConciergeAgent,
  verifyClaim,
  runCampusSweep,
  detectDuplicates,
  runAutonomousWatchdog,
  runOpsCopilot,
} from "../agent.js";

test("triageFoundItem classifies electronics, generates verification question, and matches watch", async () => {
  const watches = [
    {
      id: 7,
      status: "watching",
      category: "electronics",
      location: "AB1",
      description: "Lost white earbuds near AB1",
      keywords: ["earbuds", "white", "ab1"],
    },
  ];

  const res = await triageFoundItem({
    title: "White Earbuds Case",
    location: "AB1 2nd floor",
    existingWatches: watches,
  });

  assert.equal(res.engine, "local-agent");
  assert.equal(res.triage.category, "electronics");
  assert.ok(res.triage.suggestedClaimQuestion);
  assert.equal(res.matches.length, 1);
  assert.equal(res.matches[0].watch.id, 7);
  assert.ok(res.matches[0].score >= 45);
});

test("triageFoundItem attaches privacy safety note for ID cards", async () => {
  const res = await triageFoundItem({
    title: "Student ID Card",
    location: "Library",
  });

  assert.equal(res.triage.category, "id-card");
  assert.match(res.triage.safetyNote, /Privacy alert/i);
});

test("triageFoundItem uses Bedrock response when valid JSON returned and falls back on error", async () => {
  const mockOkBedrock = {
    async send() {
      return {
        output: {
          message: {
            content: [
              {
                text: JSON.stringify({
                  suggestedTitle: "Blue Insulated Flask",
                  category: "bottle",
                  tags: ["blue", "flask", "steel"],
                  summary: "Blue insulated steel bottle found near cafeteria.",
                  safetyNote: null,
                  suggestedClaimQuestion: "What sticker is on the cap?",
                }),
              },
            ],
          },
        },
      };
    },
  };

  const okRes = await triageFoundItem({
    title: "Bottle",
    location: "Cafeteria",
    imageBuffer: Buffer.from("fake-jpeg"),
    mimeType: "image/jpeg",
    bedrockClient: mockOkBedrock,
  });
  assert.equal(okRes.engine, "bedrock");
  assert.equal(okRes.triage.suggestedTitle, "Blue Insulated Flask");
  assert.equal(okRes.triage.category, "bottle");

  const mockFailBedrock = {
    async send() {
      const err = new Error("Access denied");
      err.name = "AccessDeniedException";
      throw err;
    },
  };

  const fallbackRes = await triageFoundItem({
    title: "Blue Bottle",
    location: "Cafeteria",
    bedrockClient: mockFailBedrock,
  });
  assert.equal(fallbackRes.engine, "local-agent");
  assert.equal(fallbackRes.triage.category, "bottle");
  assert.ok(fallbackRes.steps.some((s) => s.tool === "bedrock_fallback"));
});

test("runConciergeAgent executes multi-step search and creates Lost Watch when unmatched", async () => {
  const prevMode = process.env.AGENT_MODE;
  process.env.AGENT_MODE = "local";
  let created = null;
  const dbTools = {
    async searchFoundItems() {
      return [];
    },
    async listRecentItems() {
      return [
        { id: 1, title: "Red Umbrella", location: "Main Gate", category: "accessories", tags: ["umbrella"] },
      ];
    },
    async createLostWatch(payload) {
      created = { id: 12, ...payload, status: "watching" };
      return created;
    },
  };

  try {
    const res = await runConciergeAgent({
      message: "I lost my black AirPods in AB2",
      ownerName: "Riya",
      dbTools,
    });

    assert.equal(res.engine, "local-agent");
    assert.equal(res.matchedItems.length, 0);
    assert.equal(res.createdWatch.id, 12);
    assert.deepEqual(
      res.steps.map((s) => s.tool),
      ["search_found_items", "list_recent_items", "create_lost_watch"]
    );
  } finally {
    if (prevMode === undefined) delete process.env.AGENT_MODE;
    else process.env.AGENT_MODE = prevMode;
  }
});

test("runConciergeAgent drives Bedrock tool_use loop", async () => {
  let turn = 0;
  const mockBedrock = {
    async send() {
      turn += 1;
      if (turn === 1) {
        return {
          stopReason: "tool_use",
          output: {
            message: {
              role: "assistant",
              content: [
                {
                  toolUse: {
                    toolUseId: "call-1",
                    name: "search_found_items",
                    input: { keywords: ["bottle", "blue"], category: "bottle" },
                  },
                },
              ],
            },
          },
        };
      }
      return {
        stopReason: "end_turn",
        output: {
          message: {
            role: "assistant",
            content: [{ text: 'Found "Blue Hydro Flask" near AB1!' }],
          },
        },
      };
    },
  };

  const dbTools = {
    async searchFoundItems() {
      return [{ id: 3, title: "Blue Hydro Flask", location: "AB1", category: "bottle", tags: ["blue"] }];
    },
    async listRecentItems() {
      return [];
    },
    async createLostWatch() {
      throw new Error("should not create watch");
    },
  };

  const res = await runConciergeAgent({
    message: "Did anyone find a blue bottle?",
    dbTools,
    bedrockClient: mockBedrock,
  });

  assert.equal(res.engine, "bedrock");
  assert.equal(res.matchedItems.length, 1);
  assert.equal(res.steps.length, 1);
  assert.equal(res.steps[0].tool, "search_found_items");
  assert.match(res.reply, /Blue Hydro Flask/);
});

test("verifyClaim enforces challenge question and rejects placeholder answers", async () => {
  const item = { id: 4, title: "MacBook Charger", location: "Lab 2", claimHint: "What sticker is on the brick?" };

  const missing = await verifyClaim({ item, claimantName: "Aarav", answer: "" });
  assert.equal(missing.verified, false);
  assert.equal(missing.requiresAnswer, true);
  assert.equal(missing.question, "What sticker is on the brick?");

  const weak = await verifyClaim({ item, claimantName: "Aarav", answer: "idk" });
  assert.equal(weak.verified, false);

  const valid = await verifyClaim({ item, claimantName: "Aarav", answer: "AWS Community sticker" });
  assert.equal(valid.verified, true);
});

test("runCampusSweep detects cross-matches and summarizes zones", () => {
  const report = runCampusSweep({
    items: [
      { id: 1, title: "Student ID Card", location: "AB1 - Lobby", category: "id-card", tags: ["id", "card"], status: "waiting" },
      { id: 2, title: "Black Backpack", location: "Cafeteria", category: "bag", tags: ["black", "backpack"], status: "waiting" },
    ],
    watches: [
      { id: 10, description: "Lost my black backpack in cafeteria", category: "bag", location: "Cafeteria", keywords: ["black", "backpack"], status: "watching" },
    ],
  });

  assert.equal(report.waitingCount, 2);
  assert.equal(report.openWatchesCount, 1);
  assert.equal(report.discoveredMatches.length, 1);
  assert.equal(report.discoveredMatches[0].item.id, 2);
  assert.equal(report.byZone.AB1, 1);
  assert.equal(report.byZone.Cafeteria, 1);
  assert.equal(report.priorityItems.length, 1);
});

test("detectDuplicates and triageFoundItem flag likely duplicate waiting posts", async () => {
  const prevMode = process.env.AGENT_MODE;
  process.env.AGENT_MODE = "local";
  try {
    const existing = [
      { id: 5, title: "Blue Hydro Bottle", location: "AB1 Lobby", category: "bottle", tags: ["blue", "bottle"], status: "waiting" },
    ];
    const dups = detectDuplicates(
      { title: "Blue Bottle", location: "AB1 1st floor", category: "bottle", tags: ["blue", "bottle"] },
      existing
    );
    assert.equal(dups.length, 1);
    assert.equal(dups[0].item.id, 5);

    const triage = await triageFoundItem({
      title: "Blue Bottle",
      location: "AB1",
      existingItems: existing,
    });
    assert.equal(triage.duplicates.length, 1);
    assert.ok(triage.steps.some((s) => s.tool === "duplicate_guard"));
  } finally {
    if (prevMode === undefined) delete process.env.AGENT_MODE;
    else process.env.AGENT_MODE = prevMode;
  }
});

test("runConciergeAgent supports multi-turn follow-up claim proposal", async () => {
  const prevMode = process.env.AGENT_MODE;
  process.env.AGENT_MODE = "local";
  try {
    const item = { id: 9, title: "Silver MacBook Charger", location: "Lab 3", category: "electronics", status: "waiting", claimQuestion: "Any sticker?" };
    const dbTools = {
      async searchFoundItems() { return [item]; },
      async listRecentItems() { return [item]; },
      async getItemById(id) { return id === 9 ? item : null; },
      async createLostWatch() { throw new Error("unexpected watch"); },
      async createProposedAction(data) { return { id: 21, status: "pending", ...data }; },
    };

    const res = await runConciergeAgent({
      message: "Yes, claim #9 for me",
      ownerName: "Vikram",
      history: [
        { role: "user", text: "Lost my MacBook charger near Lab 3" },
        { role: "assistant", text: "Found #9 Silver MacBook Charger", matchedItemIds: [9] },
      ],
      dbTools,
    });

    assert.equal(res.proposedAction.id, 21);
    assert.equal(res.proposedAction.actionType, "propose_claim");
    assert.deepEqual(res.steps.map((s) => s.tool), ["get_item_details", "propose_claim"]);
  } finally {
    if (prevMode === undefined) delete process.env.AGENT_MODE;
    else process.env.AGENT_MODE = prevMode;
  }
});

test("runAutonomousWatchdog detects duplicates and escalates stale sensitive items", () => {
  const now = Date.parse("2026-12-25T00:00:00Z");
  const staleTime = new Date(now - 30 * 3600 * 1000).toISOString();
  const freshTime = new Date(now - 10 * 60 * 1000).toISOString();

  const report = runAutonomousWatchdog({
    items: [
      { id: 1, title: "Student ID Card", location: "AB1", category: "id-card", tags: ["id", "card"], status: "waiting", createdAt: staleTime },
      { id: 2, title: "Black Bottle", location: "Cafeteria", category: "bottle", tags: ["black", "bottle"], status: "waiting", createdAt: freshTime },
      { id: 3, title: "Black Water Bottle", location: "Cafeteria", category: "bottle", tags: ["black", "bottle"], status: "waiting", createdAt: freshTime },
    ],
    watches: [],
    staleHours: 24,
    nowMs: now,
  });

  assert.equal(report.duplicateProposals.length, 1);
  assert.equal(report.escalationProposals.length, 1);
  assert.equal(report.escalationProposals[0].itemId, 1);
});

test("runOpsCopilot runs inventory snapshot, watchdog scan, and watch cleanup", async () => {
  const prevMode = process.env.AGENT_MODE;
  process.env.AGENT_MODE = "local";
  try {
    const res = await runOpsCopilot({
      prompt: "Audit queue for duplicates and resolve stale watches",
      dbTools: {
        async getInventorySnapshot() {
          return { waitingCount: 2, claimedCount: 1, openWatchesCount: 1, pendingActionsCount: 1, byZone: { AB1: 2 }, priorityItems: [] };
        },
        async runWatchdogScan() {
          return { matchedPairs: [], duplicateProposals: [{ id: 1 }], escalationProposals: [], recommendations: [] };
        },
        async resolveClaimedWatches() {
          return 2;
        },
      },
    });

    assert.equal(res.engine, "local-agent");
    assert.equal(res.resolvedCount, 2);
    assert.deepEqual(
      res.steps.map((s) => s.tool),
      ["get_inventory_snapshot", "run_watchdog_scan", "resolve_stale_matched_watches"]
    );
  } finally {
    if (prevMode === undefined) delete process.env.AGENT_MODE;
    else process.env.AGENT_MODE = prevMode;
  }
});
