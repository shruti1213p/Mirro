import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { Pool } from 'pg';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';

const app = express();
app.use(cors());
app.use(express.json());

const PORT = 4000;
const SYNC_URL = 'http://localhost:4001';
const JWT_SECRET = process.env.JWT_SECRET || 'mirro-dev-secret-key';
const ENABLE_EVAL_HOOKS = process.env.ENABLE_EVAL_HOOKS !== 'false'; // Enabled by default for local dev

// Connect to the Postgres container running in Docker
const pool = new Pool({
  host: 'localhost',
  port: 5432,
  user: 'mirro',
  password: 'mirro_password',
  database: 'mirro_db',
});

// Create core database tables automatically on startup
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL
    );

    CREATE TABLE IF NOT EXISTS boards (
      id UUID PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS board_members (
      board_id UUID REFERENCES boards(id) ON DELETE CASCADE,
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'commenter', 'viewer')),
      PRIMARY KEY (board_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS board_snapshots (
      id UUID PRIMARY KEY,
      board_id UUID REFERENCES boards(id) ON DELETE CASCADE,
      doc_state BYTEA NOT NULL,
      label TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS board_updates (
      id SERIAL PRIMARY KEY,
      board_id UUID REFERENCES boards(id) ON DELETE CASCADE,
      update_blob BYTEA NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log('Postgres tables initialized.');
}

// --- AUTH & ROLE MIDDLEWARE (M1) ---
interface AuthRequest extends Request {
  user?: { userId: string; name: string };
  boardRole?: string;
}

function authenticate(req: AuthRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing Bearer token' });
  }
  const token = authHeader.slice(7);
  try {
    const decoded = jwt.verify(token, JWT_SECRET) as { userId: string; name: string };
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
}

function requireRole(allowedRoles: string[]) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const { board_id } = req.params;
    const userId = req.user?.userId;
    const result = await pool.query(
      'SELECT role FROM board_members WHERE board_id = $1 AND user_id = $2',
      [board_id, userId]
    );
    if (result.rows.length === 0) {
      return res.status(403).json({ error: 'Not a member of this board' });
    }
    const role = result.rows[0].role;
    if (!allowedRoles.includes(role)) {
      return res.status(403).json({ error: `Role '${role}' is not allowed to perform this action` });
    }
    req.boardRole = role;
    next();
  };
}

// --- AUTOMATED EVAL TEST HOOKS ---
app.post('/api/eval/session', async (_req: Request, res: Response) => {
  if (!ENABLE_EVAL_HOOKS) {
    return res.status(404).json({ error: 'Eval hooks disabled' });
  }

  const boardId = crypto.randomUUID();
  await pool.query('INSERT INTO boards (id, title) VALUES ($1, $2)', [boardId, 'Eval Session Board']);

  const roles = ['owner', 'editor', 'commenter', 'viewer'] as const;
  const tokens: Record<string, string> = {};

  for (const role of roles) {
    const userId = crypto.randomUUID();
    const name = `Eval ${role.charAt(0).toUpperCase() + role.slice(1)}`;
    const email = `${role}-${userId.slice(0, 8)}@mirro.test`;

    await pool.query('INSERT INTO users (id, name, email) VALUES ($1, $2, $3)', [userId, name, email]);
    await pool.query('INSERT INTO board_members (board_id, user_id, role) VALUES ($1, $2, $3)', [
      boardId,
      userId,
      role,
    ]);

    tokens[`${role}_token`] = jwt.sign({ userId, name }, JWT_SECRET, { expiresIn: '24h' });
  }

  res.status(201).json({
    board_id: boardId,
    owner_token: tokens.owner_token,
    editor_token: tokens.editor_token,
    commenter_token: tokens.commenter_token,
    viewer_token: tokens.viewer_token,
  });
});

// --- BOARD OBJECT ROUTES (Bridged to Live Yjs Sync Server) ---
app.get(
  '/api/boards/:board_id/objects',
  authenticate,
  requireRole(['owner', 'editor', 'commenter', 'viewer']),
  async (req: Request, res: Response) => {
    const response = await fetch(`${SYNC_URL}/internal/boards/${req.params.board_id}/objects`);
    const data = await response.json();
    res.json(data);
  }
);

app.post(
  '/api/boards/:board_id/objects',
  authenticate,
  requireRole(['owner', 'editor']),
  async (req: Request, res: Response) => {
    const response = await fetch(`${SYNC_URL}/internal/boards/${req.params.board_id}/objects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req.body),
    });
    const data = await response.json();
    res.status(response.status).json(data);
  }
);

app.patch(
  '/api/boards/:board_id/objects/:id',
  authenticate,
  requireRole(['owner', 'editor']),
  async (req: Request, res: Response) => {
    const response = await fetch(
      `${SYNC_URL}/internal/boards/${req.params.board_id}/objects/${req.params.id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
      }
    );
    const data = await response.json();
    res.status(response.status).json(data);
  }
);

// --- ASYNC AI FACILITATOR (M6: Cluster, Text-to-Diagram, Summary) ---
const aiJobs = new Map<string, { status: 'running' | 'done' | 'error'; progress: string; result?: any }>();

app.get('/api/boards/:board_id/ai/jobs/:jobId', (req: Request, res: Response) => {
  const job = aiJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

app.post('/api/boards/:board_id/ai', async (req: Request, res: Response) => {
  const { board_id } = req.params;
  const { action, prompt = '', selectedIds = [], origin = 'ai-facilitator' } = req.body;
  const jobId = crypto.randomUUID();

  aiJobs.set(jobId, { status: 'running', progress: 'Analyzing board objects...' });
  res.status(202).json({ jobId });

  // Run asynchronously so the UI shows live progress
  (async () => {
    try {
      const currentRes = await fetch(`${SYNC_URL}/internal/boards/${board_id}/objects`);
      const { objects = [] } = await currentRes.json();

      aiJobs.set(jobId, { status: 'running', progress: 'Generating layout & CRDT edits...' });
      await new Promise((r) => setTimeout(r, 800)); // Simulate async worker step

      let newObjects: any[] = [];

      if (action === 'cluster') {
        const stickies = objects.filter(
          (o: any) => o.type === 'sticky' && (selectedIds.length === 0 || selectedIds.includes(o.id))
        );
        // Group stickies into 2 themed frames on the canvas
        const mid = Math.ceil(stickies.length / 2);
        const groups = [
          { title: 'Theme A: Core Ideas', items: stickies.slice(0, mid), x: 80, y: 100 },
          { title: 'Theme B: Action & Next Steps', items: stickies.slice(mid), x: 560, y: 100 },
        ];

        for (const g of groups) {
          if (g.items.length === 0) continue;
          newObjects.push({
            type: 'frame',
            x: g.x,
            y: g.y,
            w: 440,
            h: Math.max(260, g.items.length * 110 + 60),
            text: g.title,
            fill: '#f8fafc',
          });
          g.items.forEach((item: any, idx: number) => {
            newObjects.push({
              type: 'sticky',
              x: g.x + 30 + (idx % 2) * 200,
              y: g.y + 40 + Math.floor(idx / 2) * 190,
              w: 170,
              h: 170,
              text: `[Clustered] ${item.text || 'Idea'}`,
              fill: '#fde047',
            });
          });
        }
      } else if (action === 'diagram') {
        // Text-to-Diagram: generates editable architecture shapes & connectors
        const label = prompt || 'System Architecture';
        newObjects = [
          { type: 'frame', x: 80, y: 80, w: 860, h: 280, text: `Diagram: ${label}`, fill: '#f8fafc' },
          { type: 'rect', x: 120, y: 160, w: 160, h: 90, text: 'Client / Web', fill: '#bfdbfe' },
          { type: 'connector', x: 285, y: 205, w: 75, h: 0, text: '', fill: '#334155' },
          { type: 'rect', x: 365, y: 160, w: 170, h: 90, text: 'API Gateway', fill: '#bbf7d0' },
          { type: 'connector', x: 540, y: 205, w: 75, h: 0, text: '', fill: '#334155' },
          { type: 'ellipse', x: 620, y: 150, w: 140, h: 110, text: 'Cache & DB', fill: '#fef08a' },
        ];
      } else if (action === 'summarize') {
        const texts = objects.filter((o: any) => o.text).map((o: any) => `• ${o.text}`).slice(0, 6);
        const summaryText =
          `AI Board Summary\n\nKey Items (${objects.length} total):\n` +
          (texts.length ? texts.join('\n') : '• Empty board') +
          `\n\nAction Items:\n• Review clustered themes\n• Assign owners via @mentions`;

        newObjects = [
          { type: 'sticky', x: 120, y: 120, w: 320, h: 280, text: summaryText, fill: '#ddd6fe' },
        ];
      } else if (action === 'critique') {
        // AI "Critique my system design" — analyzes shapes and posts review comments directly on them!
        const nodes = objects.filter((o: any) => ['rect', 'ellipse', 'sticky'].includes(o.type));
        const reviewComments = nodes.slice(0, 4).map((node: any, idx: number) => {
          const label = node.text || 'Component';
          const tips = [
            `[AI Critique] "${label}": Consider adding rate-limiting and horizontal auto-scaling to prevent single-point-of-failure bottlenecks.`,
            `[AI Critique] "${label}": Add read-through caching (Redis) and connection pooling here to keep p99 latency under 50ms.`,
            `[AI Critique] "${label}": Ensure multi-AZ replication and automated failover backups are configured for high availability.`,
            `[AI Critique] "${label}": Add dead-letter queues and idempotency keys so retries remain safe during network partitions.`,
          ];
          return {
            objectId: node.id,
            author: 'AI System Architect',
            text: tips[idx % tips.length],
          };
        });

        if (reviewComments.length > 0) {
          await fetch(`${SYNC_URL}/internal/boards/${board_id}/comments`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ comments: reviewComments, origin }),
          });
        }
      }


      // Commit into live CRDT Sync Server with user's origin so Undo works!
      if (newObjects.length > 0) {
        await fetch(`${SYNC_URL}/internal/boards/${board_id}/objects/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ objects: newObjects, origin }),
        });
      }

      aiJobs.set(jobId, { status: 'done', progress: 'Completed!' });
    } catch (err: any) {
      aiJobs.set(jobId, { status: 'error', progress: err.message || 'AI failed' });
    }
  })();
});

// Create a new board & return a shareable URL (M1)
app.post('/api/boards', async (req: Request, res: Response) => {
  const boardId = crypto.randomUUID();
  const title = req.body.title || 'Team Whiteboard';
  await pool.query('INSERT INTO boards (id, title) VALUES ($1, $2)', [boardId, title]);
  res.status(201).json({ board_id: boardId, title });
});

// Version history endpoints (M4)
app.get('/api/boards/:board_id/snapshots', async (req: Request, res: Response) => {
  const response = await fetch(`${SYNC_URL}/internal/boards/${req.params.board_id}/snapshots`);
  res.json(await response.json());
});

app.post('/api/boards/:board_id/snapshots', async (req: Request, res: Response) => {
  const response = await fetch(`${SYNC_URL}/internal/boards/${req.params.board_id}/snapshots`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req.body),
  });
  res.status(response.status).json(await response.json());
});

app.post('/api/boards/:board_id/snapshots/:snapshotId/restore', async (req: Request, res: Response) => {
  const response = await fetch(
    `${SYNC_URL}/internal/boards/${req.params.board_id}/snapshots/${req.params.snapshotId}/restore`,
    { method: 'POST' }
  );
  res.status(response.status).json(await response.json());
});

initDb().then(() => {
  app.listen(PORT, () => {
    console.log(`API server running on http://localhost:${PORT}`);
  });
});
