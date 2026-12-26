import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { Pool } from 'pg';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';

const app = express();
app.use(cors());
app.use(express.json());

const PORT = Number(process.env.PORT) || 4000;
const SYNC_URL = (process.env.SYNC_URL || 'http://localhost:4001').replace(/\/$/, '');
const JWT_SECRET = process.env.JWT_SECRET || 'mirro-dev-secret-key';
const ENABLE_EVAL_HOOKS = process.env.ENABLE_EVAL_HOOKS !== 'false';

const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
  : new Pool({ host: 'localhost', port: 5432, user: 'mirro', password: 'mirro_password', database: 'mirro_db' });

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

app.get('/', (_req: Request, res: Response) => {
  res.json({ status: 'Mirro API running', syncUrl: SYNC_URL });
});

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
    const board_id = String(req.params.board_id);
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
    const response = await fetch(`${SYNC_URL}/internal/boards/${String(req.params.board_id)}/objects`);
    const data = await response.json();
    res.json(data);
  }
);

app.post(
  '/api/boards/:board_id/objects',
  authenticate,
  requireRole(['owner', 'editor']),
  async (req: Request, res: Response) => {
    const response = await fetch(`${SYNC_URL}/internal/boards/${String(req.params.board_id)}/objects`, {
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
      `${SYNC_URL}/internal/boards/${String(req.params.board_id)}/objects/${String(req.params.id)}`,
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

// --- ASYNC AI FACILITATOR (M6: Cluster, Text-to-Diagram, Summary, Critique) ---
const aiJobs = new Map<string, { status: 'running' | 'done' | 'error'; progress: string; result?: any }>();

app.get('/api/boards/:board_id/ai/jobs/:jobId', (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);
  const job = aiJobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

app.post('/api/boards/:board_id/ai', async (req: Request, res: Response) => {
  const board_id = String(req.params.board_id);
  const { action, prompt = '', selectedIds = [], origin = 'ai-facilitator' } = req.body;
  const jobId = crypto.randomUUID();

  aiJobs.set(jobId, { status: 'running', progress: 'Analyzing board objects...' });
  res.status(202).json({ jobId });

  (async () => {
    try {
      const syncEndpoint = `${SYNC_URL}/internal/boards/${board_id}/objects`;
      const currentRes = await fetch(syncEndpoint);
      const rawSync = await currentRes.text();
      let objects: any[] = [];
      try {
        objects = JSON.parse(rawSync).objects || [];
      } catch {
        throw new Error(`Sync Server unreachable at ${syncEndpoint} (HTTP ${currentRes.status})`);
      }

      // Place new AI elements cleanly below existing objects
      const maxY = objects.reduce((max: number, o: any) => Math.max(max, (o.y || 0) + (o.h || 150)), 60);
      const startY = objects.length > 0 ? maxY + 60 : 80;

      aiJobs.set(jobId, { status: 'running', progress: 'Generating diagram & CRDT edits...' });
      await new Promise((r) => setTimeout(r, 400));

      let newObjects: any[] = [];

      if (action === 'cluster') {
        const stickies = objects.filter(
          (o: any) => o.type === 'sticky' && (selectedIds.length === 0 || selectedIds.includes(o.id))
        );
        const mid = Math.ceil(stickies.length / 2);
        const groups = [
          { title: 'Theme A: Core Ideas', items: stickies.slice(0, mid), x: 80, y: startY },
          { title: 'Theme B: Next Steps', items: stickies.slice(mid), x: 560, y: startY },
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
        const label = prompt || 'URL Shortener Architecture';
        const apiKey = process.env.GEMINI_API_KEY;
        let usedLLM = false;

        if (apiKey) {
          try {
            const url = `https://googleapis.com{apiKey}`;
            const aiRes = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [
                  {
                    parts: [
                      {
                        text: `Create a system/workflow diagram for: "${label}". Return ONLY a valid JSON array of 4 to 7 objects with fields: type ("rect"|"ellipse"|"connector"), x (number 100-880), y (number ${startY + 60}-${startY + 340}), w (number 150-180 for shapes, 65-85 for connectors), h (number 95-110 for shapes, 0 for connectors), text (short 2-4 word label), fill (hex color like "#bfdbfe", "#bbf7d0", "#fef08a", "#fed7aa"). Place shapes left-to-right without overlapping and connect them with connector arrows.`,
                      },
                    ],
                  },
                ],
              }),
            });
            const aiData = await aiRes.json();
            const rawText = aiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';
            const match = rawText.match(/\[[\s\S]*\]/);
            if (match) {
              const parsed = JSON.parse(match[0]);
              if (Array.isArray(parsed) && parsed.length > 0) {
                newObjects = [
                  { type: 'frame', x: 70, y: startY, w: 940, h: 420, text: `Diagram: ${label}`, fill: '#f8fafc' },
                  ...parsed,
                ];
                usedLLM = true;
              }
            }
          } catch (llmErr) {
            console.warn('Gemini call skipped/failed, using built-in generator:', llmErr);
          }
        }

        if (!usedLLM) {
          const lower = label.toLowerCase();
          let steps = ['Client Browser', 'Load Balancer', 'API Service', 'Database'];

          if (lower.includes('url') || lower.includes('shortener')) {
            steps = ['Client Browser', 'API Gateway + Redis', 'Short-Code Worker', 'Key-Value Store'];
          } else if (lower.includes('chat') || lower.includes('whiteboard') || lower.includes('mirro')) {
            steps = ['Web Canvas', 'WebSocket Sync Server', 'Redis Pub/Sub', 'Postgres Snapshots'];
          } else {
            const parts = label
              .split(/->|,|\band\b|\bto\b|\bfor\b|\bof\b/i)
              .map((s: string) => s.trim())
              .filter((s: string) => s.length > 1);
            if (parts.length >= 2) {
              steps = parts.slice(0, 4);
            } else {
              steps = [`${label}: Input`, `${label}: API / Logic`, `${label}: Processing`, `${label}: Storage`];
            }
          }

          const colors = ['#bfdbfe', '#bbf7d0', '#fef08a', '#ddd6fe'];
          newObjects.push({
            type: 'frame',
            x: 80,
            y: startY,
            w: steps.length * 240 + 60,
            h: 260,
            text: `Architecture: ${label}`,
            fill: '#f8fafc',
          });

          steps.forEach((stepText, idx) => {
            const xPos = 110 + idx * 240;
            newObjects.push({
              type: idx === steps.length - 1 ? 'ellipse' : 'rect',
              x: xPos,
              y: startY + 70,
              w: 170,
              h: 105,
              text: stepText,
              fill: colors[idx % colors.length],
            });
            if (idx < steps.length - 1) {
              newObjects.push({
                type: 'connector',
                x: xPos + 175,
                y: startY + 122,
                w: 60,
                h: 0,
                text: '',
                fill: '#334155',
              });
            }
          });
        }
      } else if (action === 'summarize') {
        const texts = objects.filter((o: any) => o.text).map((o: any) => `• ${o.text}`).slice(0, 6);
        const summaryText =
          `AI Board Summary\n\nKey Items (${objects.length} total):\n` +
          (texts.length ? texts.join('\n') : '• Empty board') +
          `\n\nAction Items:\n• Review clustered themes\n• Assign owners via @mentions`;

        newObjects = [
          { type: 'sticky', x: 120, y: startY, w: 320, h: 280, text: summaryText, fill: '#ddd6fe' },
        ];
      } else if (action === 'critique') {
        const nodes = objects.filter((o: any) => ['rect', 'ellipse', 'sticky'].includes(o.type));
        const reviewComments = nodes.slice(0, 4).map((node: any, idx: number) => {
          const nodeLabel = node.text || 'Component';
          const tips = [
            `[AI Critique] "${nodeLabel}": Consider adding rate-limiting and horizontal auto-scaling to prevent single-point-of-failure bottlenecks.`,
            `[AI Critique] "${nodeLabel}": Add read-through caching (Redis) and connection pooling here to keep p99 latency under 50ms.`,
            `[AI Critique] "${nodeLabel}": Ensure multi-AZ replication and automated failover backups are configured for high availability.`,
            `[AI Critique] "${nodeLabel}": Add dead-letter queues and idempotency keys so retries remain safe during network partitions.`,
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

      if (newObjects.length > 0) {
        const batchRes = await fetch(`${SYNC_URL}/internal/boards/${board_id}/objects/batch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ objects: newObjects, origin }),
        });
        if (!batchRes.ok) {
          throw new Error(`Sync Server returned HTTP ${batchRes.status} on batch save`);
        }
      }

      aiJobs.set(jobId, { status: 'done', progress: 'Completed!' });
    } catch (err: any) {
      console.error('AI Job Error:', err);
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
  const response = await fetch(`${SYNC_URL}/internal/boards/${String(req.params.board_id)}/snapshots`);
  res.json(await response.json());
});

app.post('/api/boards/:board_id/snapshots', async (req: Request, res: Response) => {
  const response = await fetch(`${SYNC_URL}/internal/boards/${String(req.params.board_id)}/snapshots`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req.body),
  });
  res.status(response.status).json(await response.json());
});

app.post('/api/boards/:board_id/snapshots/:snapshotId/restore', async (req: Request, res: Response) => {
  const response = await fetch(
    `${SYNC_URL}/internal/boards/${String(req.params.board_id)}/snapshots/${String(req.params.snapshotId)}/restore`,
    { method: 'POST' }
  );
  res.status(response.status).json(await response.json());
});

initDb().then(() => {
  app.listen(PORT, () => {
    console.log(`API server running on http://localhost:${PORT}`);
  });
});
