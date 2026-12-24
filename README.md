# VIT Bhopal Lost & Found (Fallback · Agentic Edition)

Autonomous, stateful multi-agent Campus Lost & Found built on Node.js + Express + PostgreSQL + S3 + Amazon Bedrock Converse API (with an automatic local multi-step tool-calling fallback when Bedrock is unavailable or unconfigured).

## Agentic Features

1. **Multi-Turn Stateful Concierge & Claim Proposals (`POST /api/agent/concierge`, `GET /api/agent/sessions/:id`)**
   - Persists conversation history per user session (`public.agent_sessions`).
   - Executes a multi-step tool-calling loop (`search_found_items`, `list_recent_items`, `get_item_details`, `create_lost_watch`, `propose_claim`).
   - Proactively creates a **Lost Watch** when no item matches yet, or creates a human-in-the-loop **Proposed Claim** action when the user confirms an item.

2. **Autonomous Photo Triage & Duplicate Guard (`POST /api/agent/analyze-photo`, `POST /api/items`)**
   - Inspects uploaded photos/text via Amazon Bedrock (`ConverseCommand`) or local fallback triage.
   - Auto-fills title, category, tags, summary, privacy/security guardrails, and optional owner verification question (`claimHint`).
   - Checks active unclaimed items for likely **duplicates** before/during submission and auto-matches open **Lost Watches**.

3. **Human-in-the-Loop Action Inbox (`GET /api/agent/actions`, `POST /api/agent/actions/:id/approve`, `dismiss`)**
   - Collects proposed claims, duplicate flags, and stale security escalations in `public.agent_actions` so users or organizers can approve or dismiss them cleanly.

4. **Autonomous Background Watchdog (`POST /api/agent/watchdog` + periodic loop)**
   - Runs automatically on an interval (`AGENT_WATCHDOG_MS`, default `60000`, `0` to disable) and on demand.
   - Discovers new watch matches, flags pairwise duplicate posts, and escalates unclaimed sensitive/high-value items older than `STALE_ESCALATION_HOURS` (default `24`) for Campus Security handoff.

5. **Ops Copilot (`POST /api/agent/copilot`) & Live Activity Feed (`GET /api/agent/activity`)**
   - Coordinator agent with tools to inspect live zone/category metrics, trigger watchdog scans, and resolve matched watches whose items are already claimed.
   - Streams live agent actions and stats to both phones and the Big Screen (`/?screen`).

## Environment Variables

- `AGENT_MODE`: `auto` (default, tries Bedrock with 5s timeout and falls back cleanly), `bedrock`, or `local`
- `BEDROCK_MODEL_ID`: defaults to `us.amazon.nova-lite-v1:0`
- `AGENT_WATCHDOG_MS`: background watchdog interval in ms (default `60000`, set `0` to disable)
- `STALE_ESCALATION_HOURS`: hours before priority items escalate to Security (default `24`)
- `AWS_REGION` / `BUCKET_REGION`: AWS region for Bedrock and S3 (uses IAM role credentials, no hardcoded keys)
- `BUCKET_NAME`, `ADMIN_KEY`, and PostgreSQL (`PG*` or Amplify `AMPLIFY_BACKEND_*`)

## Local Verification

```bash
cd app
npm install
npm test
```
