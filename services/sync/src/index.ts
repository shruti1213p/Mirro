import express from 'express';
import http from 'http';
import { WebSocketServer } from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import crypto from 'crypto';
import { Pool } from 'pg';

const app = express();
app.use(express.json());

const pool = new Pool({
  host: 'localhost',
  port: 5432,
  user: 'mirro',
  password: 'mirro_password',
  database: 'mirro_db',
});

const docs = new Map<string, Y.Doc>();
const loadingDocs = new Map<string, Promise<Y.Doc>>();
const rooms = new Map<string, Set<any>>();
const updateCounts = new Map<string, number>();

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Compact incremental updates into a single snapshot
async function compactBoard(boardId: string, doc: Y.Doc, label?: string) {
  if (!UUID_REGEX.test(boardId)) return;
  const fullState = Buffer.from(Y.encodeStateAsUpdate(doc));
  const snapshotId = crypto.randomUUID();

  await pool.query(
    'INSERT INTO board_snapshots (id, board_id, doc_state, label) VALUES ($1, $2, $3, $4)',
    [snapshotId, boardId, fullState, label || 'Auto-compacted snapshot']
  );
  await pool.query('DELETE FROM board_updates WHERE board_id = $1', [boardId]);
  updateCounts.set(boardId, 0);
}

// Load latest snapshot + incremental updates from Postgres
async function getOrCreateDoc(boardId: string): Promise<Y.Doc> {
  if (docs.has(boardId)) return docs.get(boardId)!;
  if (loadingDocs.has(boardId)) return loadingDocs.get(boardId)!;

  const loadPromise = (async () => {
    const doc = new Y.Doc();
    doc.getMap('objects');

    if (UUID_REGEX.test(boardId)) {
      // Ensure board row exists if accessed directly
      await pool.query(
        'INSERT INTO boards (id, title) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
        [boardId, 'Untitled Board']
      );

      // 1. Load latest snapshot
      const snapRes = await pool.query(
        'SELECT doc_state FROM board_snapshots WHERE board_id = $1 ORDER BY created_at DESC LIMIT 1',
        [boardId]
      );
      if (snapRes.rows.length > 0) {
        Y.applyUpdate(doc, new Uint8Array(snapRes.rows[0].doc_state));
      }

      // 2. Apply any incremental updates saved after that snapshot
      const updRes = await pool.query(
        'SELECT update_blob FROM board_updates WHERE board_id = $1 ORDER BY id ASC',
        [boardId]
      );
      for (const row of updRes.rows) {
        Y.applyUpdate(doc, new Uint8Array(row.update_blob));
      }
      updateCounts.set(boardId, updRes.rows.length);
    }

    // Persist every new CRDT update to Postgres
    doc.on('update', async (update: Uint8Array) => {
      if (!UUID_REGEX.test(boardId)) return;
      try {
        await pool.query(
          'INSERT INTO board_updates (board_id, update_blob) VALUES ($1, $2)',
          [boardId, Buffer.from(update)]
        );
        const count = (updateCounts.get(boardId) || 0) + 1;
        updateCounts.set(boardId, count);

        // Compact every 50 updates for fast <2s loads
        if (count >= 50) {
          await compactBoard(boardId, doc);
        }
      } catch (err) {
        console.error('Failed to persist update:', err);
      }
    });

    docs.set(boardId, doc);
    loadingDocs.delete(boardId);
    return doc;
  })();

  loadingDocs.set(boardId, loadPromise);
  return loadPromise;
}

// --- INTERNAL API FOR REST SERVER ---
app.get('/internal/boards/:boardId/objects', async (req, res) => {
  const doc = await getOrCreateDoc(req.params.boardId);
  const yObjects = doc.getMap('objects');
  const objects: any[] = [];
  yObjects.forEach((value) => {
    objects.push(value instanceof Y.Map ? value.toJSON() : value);
  });
  res.json({ objects });
});

app.post('/internal/boards/:boardId/objects', async (req, res) => {
  const doc = await getOrCreateDoc(req.params.boardId);
  const yObjects = doc.getMap('objects');
  const id = crypto.randomUUID();

  const newObj = new Y.Map();
  const data = { id, ...req.body };
  for (const [k, v] of Object.entries(data)) {
    newObj.set(k, v);
  }

  doc.transact(() => {
    yObjects.set(id, newObj);
  });

  res.status(201).json({ id });
});

// Create multiple objects in a single undoable CRDT transaction (Used by AI Facilitator)
app.post('/internal/boards/:boardId/objects/batch', async (req, res) => {
  const doc = await getOrCreateDoc(req.params.boardId);
  const yObjects = doc.getMap('objects');
  const { objects = [], origin = 'ai-facilitator' } = req.body;
  const createdIds: string[] = [];

  // Tagging the transaction with 'origin' lets the triggering user Undo the AI edit!
  doc.transact(() => {
    for (const item of objects) {
      const id = item.id || crypto.randomUUID();
      const newObj = new Y.Map();
      const data = { id, ...item };
      for (const [k, v] of Object.entries(data)) {
        newObj.set(k, v);
      }
      yObjects.set(id, newObj);
      createdIds.push(id);
    }
  }, origin);

  res.status(201).json({ ids: createdIds });
});


app.patch('/internal/boards/:boardId/objects/:id', async (req, res) => {
  const doc = await getOrCreateDoc(req.params.boardId);
  const yObjects = doc.getMap('objects');
  const existing = yObjects.get(req.params.id);

  if (!existing || !(existing instanceof Y.Map)) {
    return res.status(404).json({ error: 'Object not found' });
  }

  doc.transact(() => {
    for (const [k, v] of Object.entries(req.body)) {
      existing.set(k, v);
    }
  });

  res.json({ ok: true });
});

// Create a manual named version snapshot
app.post('/internal/boards/:boardId/snapshots', async (req, res) => {
  const doc = await getOrCreateDoc(req.params.boardId);
  await compactBoard(req.params.boardId, doc, req.body.label || 'Manual checkpoint');
  res.status(201).json({ ok: true });
});

// List saved version snapshots for a board
app.get('/internal/boards/:boardId/snapshots', async (req, res) => {
  if (!UUID_REGEX.test(req.params.boardId)) {
    return res.json({ snapshots: [] });
  }
  const result = await pool.query(
    'SELECT id, label, created_at FROM board_snapshots WHERE board_id = $1 ORDER BY created_at DESC LIMIT 20',
    [req.params.boardId]
  );
  res.json({ snapshots: result.rows });
});

// Restore a board to a specific snapshot (broadcasts live to all connected browsers!)
app.post('/internal/boards/:boardId/snapshots/:snapshotId/restore', async (req, res) => {
  const { boardId, snapshotId } = req.params;
  if (!UUID_REGEX.test(boardId)) {
    return res.status(400).json({ error: 'Board must use a valid UUID for Postgres snapshots' });
  }

  const snapRes = await pool.query(
    'SELECT doc_state FROM board_snapshots WHERE id = $1 AND board_id = $2',
    [snapshotId, boardId]
  );
  if (snapRes.rows.length === 0) {
    return res.status(404).json({ error: 'Snapshot not found' });
  }

  const liveDoc = await getOrCreateDoc(boardId);
  const targetDoc = new Y.Doc();
  Y.applyUpdate(targetDoc, new Uint8Array(snapRes.rows[0].doc_state));

  const targetObjects = targetDoc.getMap('objects');
  const liveObjects = liveDoc.getMap('objects');

  // Replace live objects with restored snapshot state inside a single CRDT transaction
  liveDoc.transact(() => {
    Array.from(liveObjects.keys()).forEach((key) => liveObjects.delete(key));
    targetObjects.forEach((val, key) => {
      const cloned = new Y.Map();
      if (val instanceof Y.Map) {
        val.forEach((v, k) => cloned.set(k, v));
      }
      liveObjects.set(key, cloned);
    });
  });

  res.json({ ok: true });
});


// --- WEBSOCKET SERVER FOR LIVE BROWSERS ---
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', async (ws, req) => {
  const boardId = (req.url || '/default').slice(1);
  const doc = await getOrCreateDoc(boardId);

  if (!rooms.has(boardId)) rooms.set(boardId, new Set());
  rooms.get(boardId)!.add(ws);

  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 0);
  syncProtocol.writeSyncStep1(encoder, doc);
  ws.send(encoding.toUint8Array(encoder));

  const updateHandler = (update: Uint8Array, origin: any) => {
    if (origin === ws) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, update);
    const msg = encoding.toUint8Array(enc);
    rooms.get(boardId)?.forEach((client) => {
      if (client.readyState === 1) client.send(msg);
    });
  };
  doc.on('update', updateHandler);

  ws.on('message', (data: Buffer) => {
    const decoder = decoding.createDecoder(new Uint8Array(data));
    const msgType = decoding.readVarUint(decoder);
    if (msgType === 0) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.readSyncMessage(decoder, enc, doc, ws);
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
    }
  });

  ws.on('close', () => {
    rooms.get(boardId)?.delete(ws);
    doc.off('update', updateHandler);
  });
});

server.listen(4001, () => {
  console.log('Sync server (with Postgres persistence) running on http://localhost:4001');
});
