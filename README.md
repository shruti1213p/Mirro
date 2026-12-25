**Mirro — Realtime Collaborative Whiteboard with AI Facilitator**

Mirro is an infinite-canvas collaborative whiteboard built for team retrospectives, brainstorming, and system design sessions. Multiple users can edit simultaneously without conflicts, work offline with automatic state merging on reconnect, and invoke an asynchronous AI Facilitator that clusters sticky notes, generates editable diagrams from text, and summarizes boards—with every AI action synced live and undoable per user.

Architecture Overview


Service	Directory	Port	Tech Stack	Responsibility
Web Client
	apps/web	5173	React, Vite, Konva (react-konva), yjs, y-websocket, y-indexeddb	Infinite pan/zoom canvas, shapes, sticky notes, connectors, frames, corner resizing, viewport culling, offline persistence, live cursors, comments/mentions, and per-user UndoManager.
Sync Server
	services/sync	4001	Node.js, TypeScript, ws, yjs, y-protocols, pg	Authoritative CRDT room host, WebSocket sync, internal REST-to-CRDT bridge, snapshot compaction, and version restore.
API Server
	services/api	4000	Node.js, TypeScript, Express, pg, jsonwebtoken	JWT authentication, server-side RBAC (owner, editor, commenter, viewer), board/snapshot endpoints, automated eval hooks, and async AI Facilitator jobs.
Infrastructure
	docker-compose.yml	5432 / 6379	PostgreSQL 16, Redis 7	Persistent storage for users, boards, roles, CRDT snapshots, incremental updates, and pub/sub messaging.


Walkthrough Architecture Notes


1. How the CRDT Resolves Conflicts

• Each board is backed by a Y.Doc containing an objects Y.Map, where every object (sticky, rect, ellipse, text, connector, frame) is stored as a nested Y.Map keyed by its UUID.
• Property-Level Merging: Because object attributes (x, y, w, h, text, fill) are separate keys inside a nested Y.Map, concurrent edits to different properties on the same object (for example, User A moves a sticky note while User B edits its text) merge cleanly with zero data loss.
• Deterministic Tie-Breaking: If two users modify the exact same property on the same object simultaneously, Yjs resolves the conflict deterministically across all replicas using Lamport timestamps and unique clientID ordering.

2. How Snapshots and Incremental Updates Are Stored

• Incremental Write Path (board_updates): Every incoming CRDT binary delta emitted by doc.on('update') is persisted as a BYTEA row in PostgreSQL (board_updates).
• Snapshot Compaction (board_snapshots): Every 50 incremental updates (or when a user saves a manual checkpoint), the Sync Server encodes the full compacted document state using Y.encodeStateAsUpdate(doc), inserts it into board_snapshots, and deletes the compacted board_updates rows.
• Fast Load & Restore (< 2s for 2,000 objects): When a board opens, getOrCreateDoc loads only the single latest snapshot plus any uncompacted updates, applies them in memory in milliseconds, and sends one compact binary sync payload over WebSocket. Restoring a historical snapshot replaces the live Y.Map entries inside a single doc.transact(...) block so all connected browsers update live.

3. How AI Facilitator Edits Stay Synced and Undoable

• Async Job Execution: Clicking Cluster Stickies, Text → Diagram, or Summarize sends a request to POST /api/boards/:board_id/ai with the triggering user's origin ID, returning a jobId immediately while progress is polled asynchronously.
• Origin-Tracked CRDT Transactions: When the AI worker finishes generating shapes, frames, and connectors, it commits them into the live Y.Doc via POST /internal/boards/:boardId/objects/batch using doc.transact(..., origin).
• Live Broadcast + Single-Step Undo: Because the mutation runs through the authoritative Y.Doc, every connected browser receives the AI elements live. On the client, Y.UndoManager tracks [localUserId, 'ai-facilitator'], allowing the user who triggered the AI action to press Undo and revert the entire AI generation cleanly in one step.

Local Setup & Running


Prerequisites

• Node.js v20+
• Docker Desktop

1. Start PostgreSQL & Redis

bash
docker compose up -d
Use code with caution.

2. Start the Realtime Sync Server (Port 4001)

bash
cd services/sync
npm install
npx tsx src/index.ts
Use code with caution.

3. Start the API & AI Server (Port 4000)

bash
cd services/api
npm install
npx tsx src/index.ts
Use code with caution.

4. Start the Web Client (Port 5173)

bash
cd apps/web
npm install
npm run dev
Use code with caution.
Open two browser tabs to test realtime collaboration, live cursors, comments (@Bob), offline edits, and the AI Facilitator:
• http://localhost:5173/?board=00000000-0000-0000-0000-000000000001&name=Alice
• http://localhost:5173/?board=00000000-0000-0000-0000-000000000001&name=Bob

Automated Evaluation Endpoints

Enabled by default in development (ENABLE_EVAL_HOOKS=true):
• POST /api/eval/session — Creates a test board with four users and returns {"board_id", "owner_token", "editor_token", "commenter_token", "viewer_token"}.
• GET /api/boards/{board_id}/objects — Returns {"objects": [...]} from the live CRDT state (requires Authorization: Bearer <token>).
• POST /api/boards/{board_id}/objects — Creates a board object (owner/editor only) in the live CRDT and broadcasts to connected clients.
• PATCH /api/boards/{board_id}/objects/{id} — Updates object fields (owner/editor only) in the live CRDT.
