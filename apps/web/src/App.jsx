import React, { useEffect, useRef, useState } from 'react';
import { Stage, Layer, Rect, Ellipse, Text, Arrow, Group, Circle, Transformer } from 'react-konva';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';
import { jsPDF } from 'jspdf';
import {
  MousePointer2,
  StickyNote,
  Square,
  Circle as CircleIcon,
  Type,
  ArrowRight,
  Frame,
  Undo2,
  Redo2,
  Wifi,
  WifiOff,
  Sparkles,
  MessageSquare,
  Bell,
  History,
  Share2,
  Plus,
  Mic,
  Download,
  LayoutTemplate,
} from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';
const WS_BASE = import.meta.env.VITE_WS_URL || 'ws://localhost:4001';

const USER_COLORS = ['#ef4444', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const boardId = params.get('board') || '00000000-0000-0000-0000-000000000001';
  const initialName = params.get('name') || localStorage.getItem('mirro_user_name') || '';
  const urlToken = params.get('token') || '';
  const hasDirectLink = Boolean(params.get('name') || params.get('token'));

  const [userName, setUserName] = useState(initialName);
  const [workspaceName, setWorkspaceName] = useState('Product & Engineering');
  const [boardInput, setBoardInput] = useState(boardId);
  const [hasJoined, setHasJoined] = useState(hasDirectLink);

  const syncPort = params.get('syncPort') || '4001';
  const userIdRef = useRef(`user-${crypto.randomUUID()}`);
  const userColorRef = useRef(USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)]);

  const [objects, setObjects] = useState([]);
  const [commentsMap, setCommentsMap] = useState({});
  const [commentInput, setCommentInput] = useState('');
  const [notifications, setNotifications] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [editingObj, setEditingObj] = useState(null);
  const [tool, setTool] = useState('select');
  const [connected, setConnected] = useState(false);
  const [cursors, setCursors] = useState({});
  const [aiStatus, setAiStatus] = useState('');
  const [listening, setListening] = useState(false);

  // Version History Modal state
  const [showHistory, setShowHistory] = useState(false);
  const [snapshots, setSnapshots] = useState([]);

  // Infinite Pan & Zoom state
  const [stageScale, setStageScale] = useState(1);
  const [stagePos, setStagePos] = useState({ x: 0, y: 0 });

  const ydocRef = useRef(null);
  const yObjectsRef = useRef(null);
  const yCommentsRef = useRef(null);
  const undoManagerRef = useRef(null);
  const providerRef = useRef(null);
  const lastCursorSentRef = useRef(0);
  const stageRef = useRef(null);
  const shapeRefs = useRef({});
  const trRef = useRef(null);

  useEffect(() => {
    if (trRef.current) {
      const node = selectedId ? shapeRefs.current[selectedId] : null;
      trRef.current.nodes(node ? [node] : []);
      trRef.current.getLayer()?.batchDraw();
    }
  }, [selectedId, objects]);

  useEffect(() => {
    const ydoc = new Y.Doc();
    const yObjects = ydoc.getMap('objects');
    const yComments = ydoc.getMap('comments');

    const indexeddbProvider = new IndexeddbPersistence(`mirro-${boardId}`, ydoc);
    const wsProvider = new WebsocketProvider(`ws://localhost:${syncPort}`, boardId, ydoc);

    wsProvider.on('status', (event) => {
      setConnected(event.status === 'connected');
    });

    const undoManager = new Y.UndoManager(yObjects, {
      trackedOrigins: new Set([userIdRef.current, 'ai-facilitator']),
    });

    wsProvider.awareness.setLocalStateField('user', {
      name: userName,
      color: userColorRef.current,
      x: 0,
      y: 0,
    });

    wsProvider.awareness.on('change', () => {
      const states = {};
      wsProvider.awareness.getStates().forEach((state, clientId) => {
        if (clientId !== wsProvider.awareness.clientID && state.user) {
          states[clientId] = state.user;
        }
      });
      setCursors(states);
    });

    const syncObjects = () => {
      const list = [];
      yObjects.forEach((val) => {
        if (val instanceof Y.Map) list.push(val.toJSON());
      });
      setObjects(list);
    };

    const syncComments = () => {
      const mapObj = {};
      const mentions = [];
      yComments.forEach((val, objId) => {
        const arr = val instanceof Y.Array ? val.toArray() : [];
        mapObj[objId] = arr;
        arr.forEach((c) => {
          if (c.text && c.text.toLowerCase().includes(`@${userName.toLowerCase()}`)) {
            mentions.push(`${c.author} mentioned you: "${c.text}"`);
          }
        });
      });
      setCommentsMap(mapObj);
      setNotifications(mentions);
    };

    yObjects.observeDeep(syncObjects);
    yComments.observeDeep(syncComments);
    syncObjects();
    syncComments();

    ydocRef.current = ydoc;
    yObjectsRef.current = yObjects;
    yCommentsRef.current = yComments;
    undoManagerRef.current = undoManager;
    providerRef.current = wsProvider;

    return () => {
      wsProvider.destroy();
      indexeddbProvider.destroy();
      ydoc.destroy();
    };
  }, [boardId, userName, syncPort]);

  const addBatchObjects = (items) => {
    ydocRef.current?.transact(() => {
      items.forEach((item) => {
        const id = item.id || crypto.randomUUID();
        const yObj = new Y.Map();
        Object.entries({ id, ...item }).forEach(([k, v]) => yObj.set(k, v));
        yObjectsRef.current?.set(id, yObj);
      });
    }, userIdRef.current);
  };

  const handleStageClick = (e) => {
    if (e.target === e.target.getStage()) {
      setSelectedId(null);
    }
    if (tool === 'select') return;

    const stage = e.target.getStage();
    const pointer = stage.getPointerPosition();
    const x = (pointer.x - stagePos.x) / stageScale;
    const y = (pointer.y - stagePos.y) / stageScale;

    const id = crypto.randomUUID();
    const defaults = {
      sticky: { w: 180, h: 180, text: 'Double-click to edit', fill: '#fef08a' },
      rect: { w: 180, h: 120, text: 'Box', fill: '#bfdbfe' },
      ellipse: { w: 150, h: 150, text: 'Node', fill: '#bbf7d0' },
      text: { w: 200, h: 40, text: 'Text label', fill: 'transparent' },
      connector: { w: 160, h: 0, text: '', fill: '#334155' },
      frame: { w: 420, h: 320, text: 'Frame', fill: '#f8fafc' },
    };

    addBatchObjects([
      {
        id,
        type: tool,
        x,
        y,
        w: defaults[tool].w,
        h: defaults[tool].h,
        text: defaults[tool].text,
        fill: defaults[tool].fill,
      },
    ]);

    setTool('select');
    setSelectedId(id);
  };

  const handleMouseMove = (e) => {
    const now = Date.now();
    if (now - lastCursorSentRef.current < 65) return;
    lastCursorSentRef.current = now;

    const stage = e.target.getStage();
    const pointer = stage.getPointerPosition();
    if (!pointer || !providerRef.current) return;
    const x = (pointer.x - stagePos.x) / stageScale;
    const y = (pointer.y - stagePos.y) / stageScale;
    providerRef.current.awareness.setLocalStateField('user', {
      name: userName,
      color: userColorRef.current,
      x,
      y,
    });
  };

  const handleWheel = (e) => {
    e.evt.preventDefault();
    const scaleBy = 1.08;
    const stage = e.target.getStage();
    const oldScale = stage.scaleX();
    const pointer = stage.getPointerPosition();

    const mousePointTo = {
      x: (pointer.x - stage.x()) / oldScale,
      y: (pointer.y - stage.y()) / oldScale,
    };

    const newScale = e.evt.deltaY < 0 ? oldScale * scaleBy : oldScale / scaleBy;
    setStageScale(newScale);
    setStagePos({
      x: pointer.x - mousePointTo.x * newScale,
      y: pointer.y - mousePointTo.y * newScale,
    });
  };

  const updateObjectField = (id, updates) => {
    const yObj = yObjectsRef.current?.get(id);
    if (!yObj) return;
    ydocRef.current?.transact(() => {
      Object.entries(updates).forEach(([k, v]) => yObj.set(k, v));
    }, userIdRef.current);
  };

  const deleteObject = (id) => {
    if (!id) return;
    ydocRef.current?.transact(() => {
      yObjectsRef.current?.delete(id);
    }, userIdRef.current);
    if (selectedId === id) setSelectedId(null);
  };

  useEffect(() => {
    const onKeyDown = (e) => {
      const tag = document.activeElement?.tagName;
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId && tag !== 'INPUT' && tag !== 'TEXTAREA') {
        deleteObject(selectedId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId]);

  const handleEditText = (obj) => {
    if (obj.type === 'connector') return;
    setEditingObj({ ...obj });
  };

  const commitInlineText = () => {
    if (!editingObj) return;
    updateObjectField(editingObj.id, { text: editingObj.text });
    setEditingObj(null);
  };

  // --- BONUS: VOICE TO STICKY NOTES ---
  const handleVoiceToSticky = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      const fallback = window.prompt('Speech API unavailable in this browser. Type your voice sticky note:');
      if (fallback) {
        addBatchObjects([{ type: 'sticky', x: 200, y: 200, w: 190, h: 190, text: `🎙️ ${fallback}`, fill: '#fed7aa' }]);
      }
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.lang = 'en-US';
    setListening(true);
    setAiStatus('Listening... speak now');

    recognition.onresult = (event) => {
      const transcript = event.results[0][0].transcript;
      addBatchObjects([
        {
          type: 'sticky',
          x: 220 + Math.random() * 120,
          y: 180 + Math.random() * 120,
          w: 190,
          h: 190,
          text: `🎙️ ${transcript}`,
          fill: '#fed7aa',
        },
      ]);
      setListening(false);
      setAiStatus('');
    };

    recognition.onerror = () => {
      setListening(false);
      setAiStatus('');
    };
    recognition.onend = () => {
      setListening(false);
    };
    recognition.start();
  };

  // --- G1: TEMPLATES (RETRO & USER JOURNEY) ---
  const insertTemplate = (type) => {
    if (type === 'retro') {
      addBatchObjects([
        { type: 'frame', x: 60, y: 100, w: 300, h: 420, text: '🟢 What Went Well', fill: '#f0fdf4' },
        { type: 'sticky', x: 90, y: 150, w: 230, h: 130, text: 'Zero-conflict CRDT sync shipped!', fill: '#bbf7d0' },
        { type: 'frame', x: 390, y: 100, w: 300, h: 420, text: '🟡 To Improve', fill: '#fefce8' },
        { type: 'sticky', x: 420, y: 150, w: 230, h: 130, text: 'Add more load tests at 2,000 objects', fill: '#fef08a' },
        { type: 'frame', x: 720, y: 100, w: 300, h: 420, text: '🔵 Action Items', fill: '#eff6ff' },
        { type: 'sticky', x: 750, y: 150, w: 230, h: 130, text: 'Deploy multi-instance Redis cluster', fill: '#bfdbfe' },
      ]);
    } else if (type === 'journey') {
      addBatchObjects([
        { type: 'frame', x: 60, y: 100, w: 960, h: 320, text: 'User Journey Map', fill: '#f8fafc' },
        { type: 'rect', x: 90, y: 160, w: 180, h: 100, text: '1. Discover & Open Link', fill: '#bfdbfe' },
        { type: 'connector', x: 275, y: 210, w: 60, h: 0, text: '', fill: '#334155' },
        { type: 'rect', x: 340, y: 160, w: 180, h: 100, text: '2. Brainstorm Stickies', fill: '#fef08a' },
        { type: 'connector', x: 525, y: 210, w: 60, h: 0, text: '', fill: '#334155' },
        { type: 'rect', x: 590, y: 160, w: 180, h: 100, text: '3. AI Cluster & Diagram', fill: '#ddd6fe' },
        { type: 'connector', x: 775, y: 210, w: 60, h: 0, text: '', fill: '#334155' },
        { type: 'rect', x: 840, y: 160, w: 150, h: 100, text: '4. Export PDF', fill: '#bbf7d0' },
      ]);
    }
  };

  // --- G1: EXPORT TO PNG, SVG, AND PDF ---
  const exportBoard = (format) => {
    if (format === 'png' && stageRef.current) {
      const uri = stageRef.current.toDataURL({ pixelRatio: 2 });
      const link = document.createElement('a');
      link.download = `mirro-${boardId}.png`;
      link.href = uri;
      link.click();
    } else if (format === 'pdf' && stageRef.current) {
      const uri = stageRef.current.toDataURL({ pixelRatio: 2 });
      const pdf = new jsPDF({ orientation: 'landscape', unit: 'px', format: [window.innerWidth, window.innerHeight] });
      pdf.addImage(uri, 'PNG', 0, 0, window.innerWidth, window.innerHeight);
      pdf.save(`mirro-${boardId}.pdf`);
    } else if (format === 'svg') {
      const svgShapes = objects
        .map((o) => {
          const esc = (o.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
          if (o.type === 'ellipse') {
            return `<ellipse cx="${o.x + o.w / 2}" cy="${o.y + o.h / 2}" rx="${o.w / 2}" ry="${o.h / 2}" fill="${o.fill || '#bbf7d0'}" stroke="#334155"/><text x="${o.x + 12}" y="${o.y + 28}" font-size="14">${esc}</text>`;
          }
          if (o.type === 'connector') {
            return `<line x1="${o.x}" y1="${o.y}" x2="${o.x + o.w}" y2="${o.y + o.h}" stroke="#334155" stroke-width="3"/>`;
          }
          return `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="8" fill="${o.fill || '#fef08a'}" stroke="#64748b"/><text x="${o.x + 12}" y="${o.y + 28}" font-size="14">${esc}</text>`;
        })
        .join('\n');
      const svg = `<svg xmlns="http://w3.org" width="2000" height="1400" viewBox="0 0 2000 1400">${svgShapes}</svg>`;
      const blob = new Blob([svg], { type: 'image/svg+xml' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.download = `mirro-${boardId}.svg`;
      link.href = url;
      link.click();
    }
  };

  const createNewBoard = async () => {
    const res = await fetch('http://localhost:4000/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Team Whiteboard' }),
    });
    const data = await res.json();
    window.location.href = `/?board=${data.board_id}&name=${encodeURIComponent(userName)}`;
  };

  const copyShareLink = () => {
    const url = `${window.location.origin}/?board=${boardId}`;
    navigator.clipboard.writeText(url);
    alert(`Share link copied!\n${url}`);
  };

  const openHistory = async () => {
    setShowHistory(true);
    const res = await fetch(`http://localhost:4000/api/boards/${boardId}/snapshots`);
    const data = await res.json();
    setSnapshots(data.snapshots || []);
  };

  const saveCheckpoint = async () => {
    const label = window.prompt('Checkpoint name:', `Checkpoint ${new Date().toLocaleTimeString()}`);
    if (!label) return;
    await fetch(`http://localhost:4000/api/boards/${boardId}/snapshots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    });
    openHistory();
  };

  const restoreSnapshot = async (snapshotId) => {
    await fetch(`http://localhost:4000/api/boards/${boardId}/snapshots/${snapshotId}/restore`, {
      method: 'POST',
    });
    setShowHistory(false);
  };

  const runAI = async (action) => {
    let prompt = '';
    if (action === 'diagram') {
      prompt = window.prompt('Describe the diagram to generate (e.g., URL shortener architecture):') || '';
      if (!prompt) return;
    }

    setAiStatus('Starting AI...');
    try {
      const res = await fetch(`${API_BASE}/api/boards/${boardId}/ai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          prompt,
          selectedIds: selectedId ? [selectedId] : [],
          origin: userIdRef.current,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { jobId } = await res.json();

      const interval = setInterval(async () => {
        const statusRes = await fetch(`${API_BASE}/api/boards/${boardId}/ai/jobs/${jobId}`);
        const job = await statusRes.json();
        setAiStatus(`AI: ${job.progress}`);
        if (job.status === 'done' || job.status === 'error') {
          clearInterval(interval);
          if (action === 'critique' && objects.length > 0) {
            const firstNode = objects.find((o) => ['rect', 'ellipse', 'sticky'].includes(o.type));
            if (firstNode) setSelectedId(firstNode.id);
          }
          setTimeout(() => setAiStatus(''), 2500);
        }
      }, 400);
    } catch (err) {
      console.error('runAI failed:', err);
      setAiStatus(`AI error: ${err.message}`);
      setTimeout(() => setAiStatus(''), 4000);
    }
  };

  const handleAddComment = (e) => {
    e.preventDefault();
    if (!selectedId || !commentInput.trim()) return;
    ydocRef.current?.transact(() => {
      let arr = yCommentsRef.current?.get(selectedId);
      if (!(arr instanceof Y.Array)) {
        arr = new Y.Array();
        yCommentsRef.current?.set(selectedId, arr);
      }
      arr.push([{ id: crypto.randomUUID(), author: userName, text: commentInput.trim(), time: new Date().toLocaleTimeString() }]);
    }, userIdRef.current);
    setCommentInput('');
  };

  const visibleObjects = objects.filter((obj) => {
    const viewLeft = -stagePos.x / stageScale - 200;
    const viewTop = -stagePos.y / stageScale - 200;
    const viewRight = viewLeft + window.innerWidth / stageScale + 400;
    const viewBottom = viewTop + window.innerHeight / stageScale + 400;
    return (
      obj.x + (obj.w || 200) >= viewLeft &&
      obj.x <= viewRight &&
      obj.y + (obj.h || 200) >= viewTop &&
      obj.y <= viewBottom
    );
  });
  // FIRST PAGE: Clean Lobby for Name, Workspace & Board Selection (M1)
  if (!hasJoined) {
    const handleEnterBoard = async (e) => {
      e.preventDefault();
      const cleanName = userName.trim() || `Guest-${Math.floor(Math.random() * 900 + 100)}`;
      setUserName(cleanName);
      localStorage.setItem('mirro_user_name', cleanName);

      // Update URL cleanly without page reload so Share links work immediately
      const nextUrl = `${window.location.pathname}?board=${encodeURIComponent(boardInput)}`;
      window.history.replaceState({}, '', nextUrl);
      setHasJoined(true);
    };

    const handleCreateFreshBoard = async () => {
      const cleanName = userName.trim() || `Guest-${Math.floor(Math.random() * 900 + 100)}`;
      setUserName(cleanName);
      localStorage.setItem('mirro_user_name', cleanName);

      const res = await fetch(`${API_BASE}/api/boards`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `${workspaceName} Board` }),
      });
      const data = await res.json();
      window.location.href = `/?board=${data.board_id}&name=${encodeURIComponent(cleanName)}`;
    };

    return (
      <div style={{ width: '100vw', height: '100vh', background: 'linear-gradient(135deg, #eff6ff 0%, #f5f3ff 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'sans-serif' }}>
        <form onSubmit={handleEnterBoard} style={{ background: 'white', padding: 32, borderRadius: 16, boxShadow: '0 10px 30px rgba(0,0,0,0.08)', width: 400, display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <h1 style={{ fontSize: 24, margin: 0, color: '#0f172a' }}>Welcome to Mirro</h1>
            <p style={{ fontSize: 13, color: '#64748b', marginTop: 4 }}>Realtime collaborative whiteboard & AI facilitator</p>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 'bold', color: '#334155', marginBottom: 4 }}>Your Display Name</label>
            <input
              required
              value={userName}
              onChange={(e) => setUserName(e.target.value)}
              placeholder="e.g., Shruti"
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 14 }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 'bold', color: '#334155', marginBottom: 4 }}>Workspace</label>
            <select
              value={workspaceName}
              onChange={(e) => setWorkspaceName(e.target.value)}
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 14, background: 'white' }}
            >
              <option value="Product & Engineering">Product & Engineering</option>
              <option value="Design & Retros">Design & Retros</option>
              <option value="Architecture Reviews">Architecture Reviews</option>
            </select>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 'bold', color: '#334155', marginBottom: 4 }}>Board ID (or paste invite ID)</label>
            <input
              value={boardInput}
              onChange={(e) => setBoardInput(e.target.value)}
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 13, color: '#475569' }}
            />
          </div>

          <button type="submit" style={{ padding: '12px', borderRadius: 8, border: 'none', background: '#2563eb', color: 'white', fontWeight: 'bold', fontSize: 14, cursor: 'pointer' }}>
            Join Board →
          </button>

          <button type="button" onClick={handleCreateFreshBoard} style={{ padding: '10px', borderRadius: 8, border: '1px solid #cbd5e1', background: '#f8fafc', color: '#334155', fontWeight: 'bold', fontSize: 13, cursor: 'pointer' }}>
            + Create New Blank Board
          </button>
        </form>
      </div>
    );
  }

  return (
    <div style={{ width: '100vw', height: '100vh', overflow: 'hidden', background: '#f1f5f9', fontFamily: 'sans-serif' }}>
      {/* Top Bar */}
      <div style={{ position: 'fixed', top: 12, left: 16, right: 16, zIndex: 20, display: 'flex', justifyContent: 'space-between', pointerEvents: 'none', gap: 6, flexWrap: 'wrap' }}>
        <div style={{ background: 'white', padding: '6px 10px', borderRadius: 10, boxShadow: '0 2px 8px rgba(0,0,0,0.08)', pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
          <strong>Mirro</strong>
          <span style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 12, color: connected ? '#16a34a' : '#dc2626' }}>
            {connected ? <Wifi size={14} /> : <WifiOff size={14} />}
          </span>
          <button onClick={createNewBoard} style={{ padding: '4px 7px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11, display: 'flex', alignItems: 'center', gap: 3 }}>
            <Plus size={12} /> New
          </button>
          <button onClick={copyShareLink} style={{ padding: '4px 7px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11, display: 'flex', alignItems: 'center', gap: 3 }}>
            <Share2 size={12} /> Share
          </button>
          <button onClick={openHistory} style={{ padding: '4px 7px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11, display: 'flex', alignItems: 'center', gap: 3 }}>
            <History size={12} /> History
          </button>
        </div>

        {/* AI Facilitator Bar (including +30 Bonus Critique) */}
        <div style={{ background: 'white', padding: '6px 10px', borderRadius: 10, boxShadow: '0 2px 8px rgba(0,0,0,0.08)', pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 5 }}>
          <Sparkles size={15} color="#7c3aed" />
          <button onClick={() => runAI('cluster')} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11 }}>
            Cluster
          </button>
          <button onClick={() => runAI('diagram')} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11 }}>
            Text→Diagram
          </button>
          <button onClick={() => runAI('summarize')} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11 }}>
            Summarize
          </button>
          <button onClick={() => runAI('critique')} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #ddd6fe', background: '#f5f3ff', color: '#6d28d9', cursor: 'pointer', fontSize: 11, fontWeight: 'bold' }}>
            Critique Design
          </button>
          {aiStatus && <span style={{ fontSize: 11, color: '#7c3aed', fontWeight: 'bold' }}>{aiStatus}</span>}
        </div>

        {/* G1: Templates & Export + User Badge */}
        <div style={{ background: 'white', padding: '6px 10px', borderRadius: 10, boxShadow: '0 2px 8px rgba(0,0,0,0.08)', pointerEvents: 'auto', fontSize: 12, display: 'flex', alignItems: 'center', gap: 5 }}>
          <LayoutTemplate size={14} color="#475569" />
          <button onClick={() => insertTemplate('retro')} style={{ padding: '4px 7px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11 }}>
            Retro
          </button>
          <button onClick={() => insertTemplate('journey')} style={{ padding: '4px 7px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11 }}>
            Journey
          </button>
          <Download size={14} color="#475569" style={{ marginLeft: 4 }} />
          <button onClick={() => exportBoard('png')} style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11 }}>
            PNG
          </button>
          <button onClick={() => exportBoard('svg')} style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11 }}>
            SVG
          </button>
          <button onClick={() => exportBoard('pdf')} style={{ padding: '4px 6px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 11 }}>
            PDF
          </button>
          <strong style={{ color: userColorRef.current, marginLeft: 4 }}>{userName}</strong>
          {notifications.length > 0 && (
            <span title={notifications.join('\n')} style={{ display: 'flex', alignItems: 'center', gap: 3, background: '#fef2f2', color: '#dc2626', padding: '2px 6px', borderRadius: 12, fontSize: 11, fontWeight: 'bold' }}>
              <Bell size={12} /> {notifications.length}
            </span>
          )}
        </div>
      </div>

      {/* Version History Modal */}
      {showHistory && (
        <div style={{ position: 'fixed', top: 64, left: 16, width: 300, background: 'white', borderRadius: 12, boxShadow: '0 4px 16px rgba(0,0,0,0.15)', padding: 14, zIndex: 30 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <strong style={{ fontSize: 14 }}>Version History</strong>
            <button onClick={() => setShowHistory(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer' }}>✕</button>
          </div>
          <button onClick={saveCheckpoint} style={{ width: '100%', padding: '7px', borderRadius: 6, border: 'none', background: '#2563eb', color: 'white', fontSize: 12, cursor: 'pointer', marginBottom: 10 }}>
            + Save Snapshot Now
          </button>
          <div style={{ maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {snapshots.map((s) => (
              <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#f8fafc', padding: 8, borderRadius: 6, fontSize: 12 }}>
                <div>
                  <div style={{ fontWeight: 'bold' }}>{s.label}</div>
                  <div style={{ color: '#64748b', fontSize: 11 }}>{new Date(s.created_at).toLocaleTimeString()}</div>
                </div>
                <button onClick={() => restoreSnapshot(s.id)} style={{ padding: '4px 8px', borderRadius: 4, border: '1px solid #cbd5e1', background: 'white', cursor: 'pointer', fontSize: 11 }}>
                  Restore
                </button>
              </div>
            ))}
            {snapshots.length === 0 && <div style={{ color: '#94a3b8', fontSize: 12 }}>No snapshots saved yet.</div>}
          </div>
        </div>
      )}

      {/* Comments Sidebar */}
      {selectedId && (
        <div style={{ position: 'fixed', top: 64, right: 16, width: 280, background: 'white', borderRadius: 12, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', padding: 14, zIndex: 20 }}>
          {/* Color Picker + Delete Controls */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, paddingBottom: 10, borderBottom: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', gap: 5 }}>
              {['#fef08a', '#bfdbfe', '#bbf7d0', '#fbcfe8', '#ddd6fe', '#fed7aa', '#fca5a5'].map((c) => (
                <button
                  key={c}
                  onClick={() => updateObjectField(selectedId, { fill: c })}
                  title="Change color"
                  style={{ width: 20, height: 20, borderRadius: '50%', background: c, border: '1px solid #94a3b8', cursor: 'pointer' }}
                />
              ))}
            </div>
            <button
              onClick={() => deleteObject(selectedId)}
              style={{ padding: '4px 8px', borderRadius: 6, border: 'none', background: '#fee2e2', color: '#dc2626', fontSize: 11, fontWeight: 'bold', cursor: 'pointer' }}
            >
              Delete
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 'bold', fontSize: 14, marginBottom: 10 }}>
            <MessageSquare size={16} /> Comments & AI Critique
          </div>

          <form onSubmit={handleAddComment} style={{ display: 'flex', gap: 6 }}>
            <input
              value={commentInput}
              onChange={(e) => setCommentInput(e.target.value)}
              placeholder="Write a comment..."
              style={{ flex: 1, padding: '6px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12 }}
            />
            <button type="submit" style={{ padding: '6px 10px', borderRadius: 6, border: 'none', background: '#2563eb', color: 'white', fontSize: 12, cursor: 'pointer' }}>
              Post
            </button>
          </form>
        </div>
      )}

      {/* Bottom Floating Toolbar */}
      <div style={{ position: 'fixed', bottom: 20, left: '50%', transform: 'translateX(-50%)', zIndex: 20, background: 'white', padding: '8px 12px', borderRadius: 14, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', display: 'flex', gap: 6 }}>
        {[
          { id: 'select', icon: MousePointer2, label: 'Select / Pan' },
          { id: 'sticky', icon: StickyNote, label: 'Sticky Note' },
          { id: 'rect', icon: Square, label: 'Rectangle' },
          { id: 'ellipse', icon: CircleIcon, label: 'Circle' },
          { id: 'text', icon: Type, label: 'Text' },
          { id: 'connector', icon: ArrowRight, label: 'Arrow' },
          { id: 'frame', icon: Frame, label: 'Frame' },
        ].map((item) => {
          const Icon = item.icon;
          const active = tool === item.id;
          return (
            <button
              key={item.id}
              onClick={() => setTool(item.id)}
              title={item.label}
              style={{
                padding: '8px 10px',
                borderRadius: 8,
                border: 'none',
                cursor: 'pointer',
                background: active ? '#2563eb' : 'transparent',
                color: active ? 'white' : '#334155',
              }}
            >
              <Icon size={18} />
            </button>
          );
        })}

        <div style={{ width: 1, background: '#e2e8f0', margin: '0 4px' }} />

        {/* Bonus: Voice to Sticky Note */}
        <button
          onClick={handleVoiceToSticky}
          title="Voice to Sticky Note"
          style={{
            padding: '8px 10px',
            borderRadius: 8,
            border: 'none',
            cursor: 'pointer',
            background: listening ? '#dc2626' : '#fef3c7',
            color: listening ? 'white' : '#b45309',
          }}
        >
          <Mic size={18} />
        </button>

        <button onClick={() => undoManagerRef.current?.undo()} title="Undo (Your edits & AI)" style={{ padding: '8px 10px', border: 'none', background: 'transparent', cursor: 'pointer' }}>
          <Undo2 size={18} />
        </button>
        <button onClick={() => undoManagerRef.current?.redo()} title="Redo" style={{ padding: '8px 10px', border: 'none', background: 'transparent', cursor: 'pointer' }}>
          <Redo2 size={18} />
        </button>
      </div>

      {/* Inline On-Canvas Text Editor */}
      {editingObj && (
        <textarea
          autoFocus
          value={editingObj.text || ''}
          onChange={(e) => setEditingObj({ ...editingObj, text: e.target.value })}
          onBlur={commitInlineText}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              commitInlineText();
            }
            if (e.key === 'Escape') setEditingObj(null);
          }}
          style={{
            position: 'fixed',
            left: editingObj.x * stageScale + stagePos.x + 8,
            top: editingObj.y * stageScale + stagePos.y + (editingObj.type === 'frame' ? -28 : 8),
            width: Math.max(130, (editingObj.w - 16) * stageScale),
            height: editingObj.type === 'frame' ? 30 : Math.max(70, (editingObj.h - 16) * stageScale),
            fontSize: `${16 * stageScale}px`,
            fontFamily: 'sans-serif',
            background: 'rgba(255, 255, 255, 0.95)',
            color: '#0f172a',
            border: '2px solid #2563eb',
            borderRadius: 6,
            padding: 8,
            resize: 'none',
            outline: 'none',
            zIndex: 40,
            boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
          }}
        />
      )}

      <Stage
        ref={stageRef}
        width={window.innerWidth}
        height={window.innerHeight}
        draggable={tool === 'select'}
        scaleX={stageScale}
        scaleY={stageScale}
        x={stagePos.x}
        y={stagePos.y}
        onDragMove={(e) => {
          if (e.target === e.target.getStage()) {
            setStagePos({ x: e.target.x(), y: e.target.y() });
          }
        }}
        onDragEnd={(e) => {
          if (e.target === e.target.getStage()) {
            setStagePos({ x: e.target.x(), y: e.target.y() });
          }
        }}
        onWheel={handleWheel}
        onClick={handleStageClick}
        onMouseMove={handleMouseMove}
      >

        <Layer>
          {visibleObjects.map((obj) => (
            <Group
              key={obj.id}
              ref={(node) => {
                if (node) shapeRefs.current[obj.id] = node;
              }}
              x={obj.x}
              y={obj.y}
              draggable
              onClick={(e) => {
                e.cancelBubble = true;
                setSelectedId(obj.id);
              }}
              onDblClick={() => handleEditText(obj)}
              onDragEnd={(e) => {
                updateObjectField(obj.id, { x: e.target.x(), y: e.target.y() });
              }}
              onTransformEnd={(e) => {
                const node = e.target;
                const scaleX = node.scaleX();
                const scaleY = node.scaleY();
                node.scaleX(1);
                node.scaleY(1);
                updateObjectField(obj.id, {
                  x: node.x(),
                  y: node.y(),
                  w: Math.max(30, Math.round(obj.w * scaleX)),
                  h: Math.max(30, Math.round(obj.h * scaleY)),
                });
              }}
            >
              {obj.type === 'sticky' && (
                <Rect width={obj.w} height={obj.h} fill={obj.fill || '#fef08a'} cornerRadius={6} shadowBlur={6} shadowOpacity={0.15} />
              )}
              {obj.type === 'rect' && (
                <Rect width={obj.w} height={obj.h} fill={obj.fill || '#bfdbfe'} cornerRadius={8} stroke="#64748b" strokeWidth={2} />
              )}
              {obj.type === 'frame' && (
                <Rect width={obj.w} height={obj.h} fill="rgba(255,255,255,0.6)" cornerRadius={10} stroke="#94a3b8" strokeWidth={2} dash={[8, 4]} />
              )}
              {obj.type === 'ellipse' && (
                <Ellipse x={obj.w / 2} y={obj.h / 2} radiusX={obj.w / 2} radiusY={obj.h / 2} fill={obj.fill || '#bbf7d0'} stroke="#64748b" strokeWidth={2} />
              )}
              {obj.type === 'connector' && (
                <Arrow points={[0, 0, obj.w, obj.h]} stroke="#334155" fill="#334155" strokeWidth={3} pointerLength={10} pointerWidth={10} />
              )}
              {obj.type !== 'connector' && (
                <Text
                  text={obj.text || ''}
                  width={obj.w - 20}
                  x={10}
                  y={obj.type === 'frame' ? -22 : 12}
                  fontSize={obj.type === 'frame' ? 14 : 16}
                  fontStyle={obj.type === 'frame' ? 'bold' : 'normal'}
                  fill="#1e293b"
                />
              )}
            </Group>
          ))}

          <Transformer ref={trRef} rotateEnabled={false} />

          {Object.entries(cursors).map(([clientId, cursor]) => (
            <Group key={clientId} x={cursor.x} y={cursor.y}>
              <Circle radius={6} fill={cursor.color} />
              <Text text={cursor.name} x={10} y={-6} fontSize={13} fontStyle="bold" fill={cursor.color} />
            </Group>
          ))}
        </Layer>
      </Stage>
    </div>
  );
}
