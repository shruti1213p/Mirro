# Mirro — Realtime Collaborative Whiteboard with AI Facilitator

Mirro is an infinite-canvas collaborative whiteboard built for team retrospectives, brainstorming, and system design sessions. Multiple users can edit simultaneously without conflicts, work offline with automatic state merging on reconnect, and invoke an asynchronous AI Facilitator that clusters sticky notes, generates editable diagrams from text, and summarizes boards—with every AI action synced live and undoable per user.

## Live Deployment

The application is live in production—no local setup is required to use it:

- **Web App (Vercel):** https://mirro-omega.vercel.app/
- **API & AI Server (Render):** `https://<your-api-service>.onrender.com` *(Replace with your Render API URL)*
- **Realtime CRDT Sync Server (Render):** `wss://<your-sync-service>.onrender.com` *(Replace with your Render Sync URL)*

> **Note on Render Free Tier:** If the Render backend services have been idle for 15+ minutes, the initial API request or WebSocket connection may take **30–50 seconds** to wake up from cold start.

## Architecture Overview

| Service | Directory | Hosting (Prod) | Local Port | Tech Stack | Responsibility |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Web Client** | `apps/web` | Vercel | `5173` | React, Vite, Konva (`react-konva`), `yjs`, `y-websocket`, `y-indexeddb` | Infinite pan/zoom canvas, shapes, sticky notes, connectors, frames, corner resizing, viewport culling, offline persistence, live cursors, comments/mentions, and per-user `UndoManager`. |
| **Sync Server** | `services/sync` | Render (Web Service) | `4001` | Node.js, TypeScript, `ws`, `yjs`, `y-protocols`, `pg` | Authoritative CRDT room host, WebSocket sync, internal REST-to-CRDT bridge, snapshot compaction, and version restore. |
| **API Server** | `services/api` | Render (Web Service) | `4000` | Node.js, TypeScript, Express, `pg`, `jsonwebtoken` | JWT authentication, server-side RBAC (`owner`, `editor`, `commenter`, `viewer`), board/snapshot endpoints, automated eval hooks, and async AI Facilitator jobs. |
| **Infrastructure** | `docker-compose.yml` | Render Postgres & Key Value | `5432` / `6379` | PostgreSQL 16, Redis 7 | Persistent storage for users, boards, roles, CRDT snapshots, incremental updates, and pub/sub messaging. |

## Walkthrough Architecture Notes

### 1. How the CRDT Resolves Conflicts
- Each board is backed by a `Y.Doc` containing an `objects` `Y.Map`, where every object (`sticky`, `rect`, `ellipse`, `text`, `connector`, `frame`) is stored as a nested `Y.Map` keyed by its UUID.
- **Property-Level Merging:** Because object attributes (`x`, `y`, `w`, `h`, `text`, `fill`) are separate keys inside a nested `Y.Map`, concurrent edits to different properties on the same object (for example, User A moves a sticky note while User B edits its text) merge cleanly with zero data loss.
- **Deterministic Tie-Breaking:** If two users modify the exact same property on the same object simultaneously, Yjs resolves the conflict deterministically across all replicas using Lamport timestamps and unique `clientID` ordering.

### 2. How Snapshots and Incremental Updates Are Stored
- **Incremental Write Path (`board_updates`):** Every incoming CRDT binary delta emitted by `doc.on('update')` is persisted as a `BYTEA` row in PostgreSQL (`board_updates`).
- **Snapshot Compaction (`board_snapshots`):** Every 50 incremental updates (or when a user saves a manual checkpoint), the Sync Server encodes the full compacted document state using `Y.encodeStateAsUpdate(doc)`, inserts it into `board_snapshots`, and deletes the compacted `board_updates` rows.
- **Fast Load & Restore (< 2s for 2,000 objects):** When a board opens, `getOrCreateDoc` loads only the single latest snapshot plus any uncompacted updates, applies them in memory in milliseconds, and sends one compact binary sync payload over WebSocket. Restoring a historical snapshot replaces the live `Y.Map` entries inside a single `doc.transact(...)` block so all connected browsers update live.

### 3. How AI Facilitator Edits Stay Synced and Undoable
- **Async Job Execution:** Clicking **Cluster Stickies**, **Text → Diagram**, or **Summarize** sends a request to `POST /api/boards/:board_id/ai` with the triggering user's origin ID, returning a `jobId` immediately while progress is polled asynchronously.
- **Origin-Tracked CRDT Transactions:** When the AI worker finishes generating shapes, frames, and connectors, it commits them into the live `Y.Doc` via `POST /internal/boards/:boardId/objects/batch` using `doc.transact(..., origin)`.
- **Live Broadcast + Single-Step Undo:** Because the mutation runs through the authoritative `Y.Doc`, every connected browser receives the AI elements live. On the client, `Y.UndoManager` tracks `[localUserId, 'ai-facilitator']`, allowing the user who triggered the AI action to press **Undo** and revert the entire AI generation cleanly in one step.

## Cloud Deployment Architecture (Vercel & Render)

In production, all services run in the cloud:

1. **Frontend (Vercel):** Hosts the `apps/web` Vite SPA and connects to Render via environment variables:
   - `VITE_API_URL` → `https://<your-api-service>.onrender.com`
   - `VITE_WS_URL` → `wss://<your-sync-service>.onrender.com`
2. **Backend Services (Render):**
   - **API Web Service (`services/api`):** Handles HTTP REST requests, auth, and AI Facilitator jobs.
   - **Sync Web Service (`services/sync`):** Handles persistent WebSocket connections (`wss://`) for real-time Yjs CRDT synchronization.
   - **Managed Data Stores:** Render Postgres (`DATABASE_URL`) and Render Key Value (`REDIS_URL`).

## Local Development (Optional)

> *Skip this section if you are using the live Vercel deployment. Run these steps only if you want to develop or test locally without connecting to Render.*

### Start the Realtime Sync Server (Port 4001)
```bash
cd services/sync
npm install
npx tsx src/index.ts
```

### Start the API & AI Server (Port 4000)
```bash
cd services/api
npm install
npx tsx src/index.ts
Use code with caution.
```

### Start the Web Client (Port 5173)
```bash
cd apps/web
npm install
npm run dev
```

### Prerequisites
- Node.js v20+
- Docker Desktop

### 1. Start PostgreSQL & Redis
```bash
docker compose up -d
