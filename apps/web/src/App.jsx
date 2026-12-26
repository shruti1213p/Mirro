import React, { useEffect, useRef, useState } from 'react';
import { Stage, Layer, Rect, Ellipse, Text, Arrow, Line, Group, Circle, Transformer } from 'react-konva';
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
  Pencil,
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
  ZoomIn,
  ZoomOut,
  Maximize2,
  Trash2,
} from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:4000';
const WS_BASE = import.meta.env.VITE_WS_URL || 'ws://localhost:4001';
const USER_COLORS = ['#ef4444', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const initialBoard = params.get('board') || '00000000-0000-0000-0000-000000000001';
  const initialName = params.get('name') || localStorage.getItem('mirro_user_name') || '';
  const hasDirectLink = Boolean(params.get('name') || params.get('token'));

  const [boardId, setBoardId] = useState(initialBoard);
  const [userName, setUserName] = useState(initialName);
  const [workspaceName, setWorkspaceName] = useState('Product & Engineering');
  const [hasJoined, setHasJoined] = useState(hasDirectLink);

  const userIdRef = useRef(`user-${crypto.randomUUID()}`);
  const userColorRef = useRef(USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)]);

  const [objects, setObjects] = useState([]);
  const [commentsMap, setCommentsMap] = useState({});
  const [commentInput, setCommentInput] = useState('');
  const [notifications, setNotifications] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [editingObj, setEditingObj] = useState(null);
  const [tool, setTool] = useState('select');
  const [spacePressed, setSpacePressed] = useState(false);
  const [connected, setConnected] = useState(false);
  const [cursors, setCursors] = useState({});
  const [aiStatus, setAiStatus] = useState('');
  const [listening, setListening] = useState(false);
  const [draftShape, setDraftShape] = useState(null);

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
  const isDrawingRef = useRef(false);

  // Attach Transformer resize handles
  useEffect(() => {
    if (trRef.current) {
      const node = selectedId ? shapeRefs.current[selectedId] : null;
      const selectedObj = objects.find((o) => o.id === selectedId);
      if (node && selectedObj && selectedObj.type !== 'connector' && selectedObj.type !== 'pen') {
        trRef.current.nodes([node]);
      } else {
        trRef.current.nodes([]);
      }
      trRef.current.getLayer()?.batchDraw();
    }
  }, [selectedId, objects]);

  // Keyboard shortcuts (Miro-style)
  useEffect(() => {
    const onKeyDown = (e) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        setSpacePressed(true);
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        deleteObject(selectedId);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) undoManagerRef.current?.redo();
        else undoManagerRef.current?.undo();
        return;
      }

      const keyMap = { v: 'select', s: 'sticky', r: 'rect', o: 'ellipse', t: 'text', a: 'connector', p: 'pen', f: 'frame' };
      if (keyMap[e.key.toLowerCase()]) {
        setTool(keyMap[e.key.toLowerCase()]);
      }
    };

    const onKeyUp = (e) => {
      if (e.code === 'Space') setSpacePressed(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [selectedId]);

  // Connect Yjs CRDT + WebSocket + IndexedDB
  useEffect(() => {
    if (!hasJoined) return;

    const ydoc = new Y.Doc();
    const yObjects = ydoc.getMap('objects');
    const yComments = ydoc.getMap('comments');

    const indexeddbProvider = new IndexeddbPersistence(`mirro-${boardId}`, ydoc);
    const wsProvider = new WebsocketProvider(WS_BASE, boardId, ydoc);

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
  }, [boardId, userName, hasJoined]);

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

  // Helper: Find nearby shape to snap connectors to
  const findNearestShape = (px, py) => {
    return objects.find(
      (o) =>
        ['rect', 'ellipse', 'sticky'].includes(o.type) &&
        px >= o.x - 20 &&
        px <= o.x + o.w + 20 &&
        py >= o.y - 20 &&
        py <= o.y + o.h + 20
    );
  };

  // Drag-to-Draw & Pen Sketching handlers
  const getCanvasCoords = (stage) => {
    const pointer = stage.getPointerPosition();
    return {
      x: (pointer.x - stagePos.x) / stageScale,
      y: (pointer.y - stagePos.y) / stageScale,
    };
  };

  const handleMouseDown = (e) => {
    if (spacePressed || tool === 'select') {
      if (e.target === e.target.getStage()) setSelectedId(null);
      return;
    }

    const stage = e.target.getStage();
    const { x, y } = getCanvasCoords(stage);
    isDrawingRef.current = true;

    if (tool === 'sticky' || tool === 'text') {
      const id = crypto.randomUUID();
      const isSticky = tool === 'sticky';
      addBatchObjects([
        {
          id,
          type: tool,
          x,
          y,
          w: isSticky ? 190 : 220,
          h: isSticky ? 190 : 44,
          text: isSticky ? '' : 'Type here...',
          fill: isSticky ? '#fef08a' : 'transparent',
        },
      ]);
      isDrawingRef.current = false;
      setTool('select');
      setSelectedId(id);
      if (isSticky) {
        setEditingObj({ id, type: 'sticky', x, y, w: 190, h: 190, text: '' });
      }
      return;
    }

    if (tool === 'pen') {
      setDraftShape({
        id: crypto.randomUUID(),
        type: 'pen',
        x: 0,
        y: 0,
        w: 100,
        h: 100,
        points: [x, y],
        fill: '#1e293b',
      });
      return;
    }

    const startShape = tool === 'connector' ? findNearestShape(x, y) : null;
    setDraftShape({
      id: crypto.randomUUID(),
      type: tool,
      x: startShape ? startShape.x + startShape.w / 2 : x,
      y: startShape ? startShape.y + startShape.h / 2 : y,
      w: 1,
      h: 1,
      startId: startShape?.id || null,
      text: tool === 'frame' ? 'Frame' : '',
      fill:
        tool === 'rect'
          ? '#bfdbfe'
          : tool === 'ellipse'
          ? '#bbf7d0'
          : tool === 'frame'
          ? 'rgba(255,255,255,0.75)'
          : '#334155',
    });
  };

  const handleMouseMove = (e) => {
    const stage = e.target.getStage();
    const pointer = stage.getPointerPosition();
    if (!pointer) return;

    const x = (pointer.x - stagePos.x) / stageScale;
    const y = (pointer.y - stagePos.y) / stageScale;

    // Broadcast throttled cursor position
    const now = Date.now();
    if (providerRef.current && now - lastCursorSentRef.current >= 65) {
      lastCursorSentRef.current = now;
      providerRef.current.awareness.setLocalStateField('user', {
        name: userName,
        color: userColorRef.current,
        x,
        y,
      });
    }

    if (!isDrawingRef.current || !draftShape) return;

    if (draftShape.type === 'pen') {
      setDraftShape((prev) => ({
        ...prev,
        points: [...prev.points, x, y],
      }));
    } else {
      setDraftShape((prev) => ({
        ...prev,
        w: x - prev.x,
        h: y - prev.y,
      }));
    }
  };

  const handleMouseUp = () => {
    if (!isDrawingRef.current || !draftShape) return;
    isDrawingRef.current = false;

    if (draftShape.type === 'pen') {
      if (draftShape.points.length >= 4) {
        addBatchObjects([draftShape]);
      }
      setDraftShape(null);
      return;
    }

    // Normalize negative width/height if dragged up/left (except connectors)
    let finalObj = { ...draftShape };
    if (finalObj.type !== 'connector') {
      if (finalObj.w < 0) {
        finalObj.x += finalObj.w;
        finalObj.w = Math.abs(finalObj.w);
      }
      if (finalObj.h < 0) {
        finalObj.y += finalObj.h;
        finalObj.h = Math.abs(finalObj.h);
      }
      if (finalObj.w < 20 && finalObj.h < 20) {
        finalObj.w = finalObj.type === 'frame' ? 420 : 170;
        finalObj.h = finalObj.type === 'frame' ? 300 : 110;
      }
    } else {
      const endX = finalObj.x + finalObj.w;
      const endY = finalObj.y + finalObj.h;
      const endShape = findNearestShape(endX, endY);
      if (endShape && endShape.id !== finalObj.startId) {
        finalObj.endId = endShape.id;
        finalObj.w = endShape.x + endShape.w / 2 - finalObj.x;
        finalObj.h = endShape.y + endShape.h / 2 - finalObj.y;
      } else if (Math.abs(finalObj.w) < 15 && Math.abs(finalObj.h) < 15) {
        finalObj.w = 160;
        finalObj.h = 0;
      }
    }

    addBatchObjects([finalObj]);
    setSelectedId(finalObj.id);
    setDraftShape(null);
    setTool('select');
  };

  // Move shape + automatically stretch any connected arrows!
  const handleShapeDragMove = (obj, newX, newY) => {
    const dx = newX - obj.x;
    const dy = newY - obj.y;

    ydocRef.current?.transact(() => {
      const yObj = yObjectsRef.current?.get(obj.id);
      if (yObj) {
        yObj.set('x', newX);
        yObj.set('y', newY);
      }
      objects.forEach((other) => {
        if (other.type === 'connector') {
          const yConn = yObjectsRef.current?.get(other.id);
          if (!yConn) return;
          if (other.startId === obj.id) {
            yConn.set('x', other.x + dx);
            yConn.set('y', other.y + dy);
            yConn.set('w', other.w - dx);
            yConn.set('h', other.h - dy);
          } else if (other.endId === obj.id) {
            yConn.set('w', other.w + dx);
            yConn.set('h', other.h + dy);
          }
        }
      });
    }, userIdRef.current);
  };

  const zoomTo = (nextScale) => {
    const clamped = Math.min(3, Math.max(0.2, nextScale));
    const center = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    const mousePointTo = {
      x: (center.x - stagePos.x) / stageScale,
      y: (center.y - stagePos.y) / stageScale,
    };
    setStageScale(clamped);
    setStagePos({
      x: center.x - mousePointTo.x * clamped,
      y: center.y - mousePointTo.y * clamped,
    });
  };

  const resetCamera = () => {
    setStageScale(1);
    setStagePos({ x: 0, y: 0 });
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

    const newScale = Math.min(3, Math.max(0.2, e.evt.deltaY < 0 ? oldScale * scaleBy : oldScale / scaleBy));
    setStageScale(newScale);
    setStagePos({
      x: pointer.x - mousePointTo.x * newScale,
      y: pointer.y - mousePointTo.y * newScale,
    });
  };

  const handleEditText = (obj) => {
    if (obj.type === 'connector' || obj.type === 'pen') return;
    setEditingObj({ ...obj });
  };

  const commitInlineText = () => {
    if (!editingObj) return;
    updateObjectField(editingObj.id, { text: editingObj.text });
    setEditingObj(null);
  };

  // Voice to Sticky Note (Bonus)
  const handleVoiceToSticky = () => {
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      const fallback = window.prompt('Type your voice sticky note:');
      if (fallback) {
        addBatchObjects([{ type: 'sticky', x: 220, y: 200, w: 190, h: 190, text: `🎙️ ${fallback}`, fill: '#fed7aa' }]);
      }
      return;
    }
    const recognition = new SpeechRecognition();
    recognition.lang = 'en-US';
    setListening(true);
    setAiStatus('Listening...');
    recognition.onresult = (event) => {
      const transcript = event.results[0][0].transcript;
      addBatchObjects([
        {
          type: 'sticky',
          x: (-stagePos.x + 260) / stageScale,
          y: (-stagePos.y + 200) / stageScale,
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
    recognition.onend = () => setListening(false);
    recognition.start();
  };

  // Templates (G1)
  const insertTemplate = (type) => {
    const baseX = (-stagePos.x + 120) / stageScale;
    const baseY = (-stagePos.y + 110) / stageScale;
    if (type === 'retro') {
      addBatchObjects([
        { type: 'frame', x: baseX, y: baseY, w: 300, h: 420, text: '🟢 What Went Well', fill: '#f0fdf4' },
        { type: 'sticky', x: baseX + 30, y: baseY + 50, w: 230, h: 130, text: 'Zero-conflict CRDT sync shipped!', fill: '#bbf7d0' },
        { type: 'frame', x: baseX + 330, y: baseY, w: 300, h: 420, text: '🟡 To Improve', fill: '#fefce8' },
        { type: 'sticky', x: baseX + 360, y: baseY + 50, w: 230, h: 130, text: 'Add more load tests at 2,000 objects', fill: '#fef08a' },
        { type: 'frame', x: baseX + 660, y: baseY, w: 300, h: 420, text: '🔵 Action Items', fill: '#eff6ff' },
        { type: 'sticky', x: baseX + 690, y: baseY + 50, w: 230, h: 130, text: 'Deploy multi-instance Redis cluster', fill: '#bfdbfe' },
      ]);
    } else if (type === 'journey') {
      addBatchObjects([
        { type: 'frame', x: baseX, y: baseY, w: 960, h: 320, text: 'User Journey Map', fill: '#f8fafc' },
        { type: 'rect', x: baseX + 30, y: baseY + 60, w: 180, h: 100, text: '1. Discover & Open Link', fill: '#bfdbfe' },
        { type: 'connector', x: baseX + 215, y: baseY + 110, w: 60, h: 0, text: '', fill: '#334155' },
        { type: 'rect', x: baseX + 280, y: baseY + 60, w: 180, h: 100, text: '2. Brainstorm Stickies', fill: '#fef08a' },
        { type: 'connector', x: baseX + 465, y: baseY + 110, w: 60, h: 0, text: '', fill: '#334155' },
        { type: 'rect', x: baseX + 530, y: baseY + 60, w: 180, h: 100, text: '3. AI Cluster & Diagram', fill: '#ddd6fe' },
        { type: 'connector', x: baseX + 715, y: baseY + 110, w: 60, h: 0, text: '', fill: '#334155' },
        { type: 'rect', x: baseX + 780, y: baseY + 60, w: 150, h: 100, text: '4. Export PDF', fill: '#bbf7d0' },
      ]);
    }
  };

  // Export PNG, SVG, PDF (G1)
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
    const res = await fetch(`${API_BASE}/api/boards`, {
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
    alert(`Invite link copied!\n${url}`);
  };

  const openHistory = async () => {
    setShowHistory(true);
    const res = await fetch(`${API_BASE}/api/boards/${boardId}/snapshots`);
    const data = await res.json();
    setSnapshots(data.snapshots || []);
  };

  const saveCheckpoint = async () => {
    const label = window.prompt('Checkpoint name:', `Checkpoint ${new Date().toLocaleTimeString()}`);
    if (!label) return;
    await fetch(`${API_BASE}/api/boards/${boardId}/snapshots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    });
    openHistory();
  };

  const restoreSnapshot = async (snapshotId) => {
    await fetch(`${API_BASE}/api/boards/${boardId}/snapshots/${snapshotId}/restore`, {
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

    setAiStatus('AI thinking...');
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
        setAiStatus(job.progress);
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
      setAiStatus(`AI error: ${err.message}`);
      setTimeout(() => setAiStatus(''), 3500);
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

  // FIRST PAGE: Miro-style Clean Lobby
  if (!hasJoined) {
    const handleEnterBoard = (e) => {
      e.preventDefault();
      const cleanName = userName.trim() || `Guest-${Math.floor(Math.random() * 900 + 100)}`;
      setUserName(cleanName);
      localStorage.setItem('mirro_user_name', cleanName);
      window.history.replaceState({}, '', `${window.location.pathname}?board=${encodeURIComponent(boardId)}`);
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
      <div style={{ width: '100vw', height: '100vh', background: '#f8fafc', backgroundImage: 'radial-gradient(#cbd5e1 1.2px, transparent 1.2px)', backgroundSize: '24px 24px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'Inter, system-ui, sans-serif' }}>
        <form onSubmit={handleEnterBoard} style={{ background: 'white', padding: 36, borderRadius: 16, boxShadow: '0 12px 32px rgba(15,23,42,0.08)', border: '1px solid #e2e8f0', width: 420, display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ width: 36, height: 36, borderRadius: 10, background: '#ffd02f', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900, fontSize: 18, color: '#050038' }}>M</div>
            <div>
              <h1 style={{ fontSize: 22, margin: 0, color: '#050038' }}>Mirro</h1>
              <p style={{ fontSize: 13, color: '#64748b', margin: 0 }}>Collaborative visual workspace</p>
            </div>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#334155', marginBottom: 6 }}>Your Name</label>
            <input
              required
              value={userName}
              onChange={(e) => setUserName(e.target.value)}
              placeholder="Enter your display name"
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 14 }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#334155', marginBottom: 6 }}>Workspace</label>
            <select
              value={workspaceName}
              onChange={(e) => setWorkspaceName(e.target.value)}
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 14, background: 'white' }}
            >
              <option value="Product & Engineering">Product & Engineering</option>
              <option value="Design & Retros">Design & Retros</option>
              <option value="System Architecture">System Architecture</option>
            </select>
          </div>

          <div>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#334155', marginBottom: 6 }}>Board ID</label>
            <input
              value={boardId}
              onChange={(e) => setBoardId(e.target.value)}
              style={{ width: '100%', padding: '10px 12px', borderRadius: 8, border: '1px solid #cbd5e1', fontSize: 13, color: '#475569' }}
            />
          </div>

          <button type="submit" style={{ padding: '12px', borderRadius: 8, border: 'none', background: '#4262ff', color: 'white', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}>
            Enter Board
          </button>

          <button type="button" onClick={handleCreateFreshBoard} style={{ padding: '10px', borderRadius: 8, border: '1px solid #cbd5e1', background: 'white', color: '#050038', fontWeight: 600, fontSize: 13, cursor: 'pointer' }}>
            + Create New Blank Board
          </button>
        </form>
      </div>
    );
  }

  // Viewport Culling for smooth 60FPS at 2,000+ objects
  const visibleObjects = objects.filter((obj) => {
    const viewLeft = -stagePos.x / stageScale - 250;
    const viewTop = -stagePos.y / stageScale - 250;
    const viewRight = viewLeft + window.innerWidth / stageScale + 500;
    const viewBottom = viewTop + window.innerHeight / stageScale + 500;
    return (
      obj.x + Math.abs(obj.w || 250) >= viewLeft &&
      obj.x - Math.abs(obj.w || 250) <= viewRight &&
      obj.y + Math.abs(obj.h || 250) >= viewTop &&
      obj.y - Math.abs(obj.h || 250) <= viewBottom
    );
  });

  const gridSpacing = 28 * stageScale;

  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        overflow: 'hidden',
        backgroundColor: '#f8fafc',
        backgroundImage: 'radial-gradient(#cbd5e1 1.25px, transparent 1.25px)',
        backgroundSize: `${gridSpacing}px ${gridSpacing}px`,
        backgroundPosition: `${stagePos.x}px ${stagePos.y}px`,
        fontFamily: 'Inter, system-ui, sans-serif',
        cursor: spacePressed ? 'grab' : tool === 'select' ? 'default' : 'crosshair',
      }}
    >
      {/* TOP LEFT: Miro Brand & Board Header */}
      <div style={{ position: 'fixed', top: 14, left: 16, zIndex: 20, background: 'white', padding: '7px 14px', borderRadius: 10, boxShadow: '0 2px 10px rgba(5,0,56,0.08)', border: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ width: 26, height: 26, borderRadius: 6, background: '#ffd02f', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900, fontSize: 14, color: '#050038' }}>M</div>
        <strong style={{ color: '#050038', fontSize: 14 }}>Mirro</strong>
        <span style={{ color: '#cbd5e1' }}>|</span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: connected ? '#16a34a' : '#dc2626', fontWeight: 500 }}>
          {connected ? <Wifi size={14} /> : <WifiOff size={14} />}
          {connected ? 'Synced' : 'Offline'}
        </span>
        <button onClick={createNewBoard} title="New Board" style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
          <Plus size={13} /> New
        </button>
        <button onClick={openHistory} title="Version History" style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
          <History size={13} /> History
        </button>
      </div>

      {/* TOP CENTER: AI Facilitator Pill */}
      <div style={{ position: 'fixed', top: 14, left: '50%', transform: 'translateX(-50%)', zIndex: 20, background: 'white', padding: '6px 12px', borderRadius: 10, boxShadow: '0 2px 10px rgba(5,0,56,0.08)', border: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', gap: 6 }}>
        <Sparkles size={15} color="#6d28d9" />
        <button onClick={() => runAI('cluster')} style={{ padding: '5px 9px', borderRadius: 6, border: 'none', background: '#f5f3ff', color: '#5b21b6', cursor: 'pointer', fontSize: 12, fontWeight: 500 }}>
          Cluster Stickies
        </button>
        <button onClick={() => runAI('diagram')} style={{ padding: '5px 9px', borderRadius: 6, border: 'none', background: '#f5f3ff', color: '#5b21b6', cursor: 'pointer', fontSize: 12, fontWeight: 500 }}>
          Text → Diagram
        </button>
        <button onClick={() => runAI('summarize')} style={{ padding: '5px 9px', borderRadius: 6, border: 'none', background: '#f5f3ff', color: '#5b21b6', cursor: 'pointer', fontSize: 12, fontWeight: 500 }}>
          Summarize
        </button>
        <button onClick={() => runAI('critique')} style={{ padding: '5px 9px', borderRadius: 6, border: '1px solid #ddd6fe', background: '#ede9fe', color: '#4c1d95', cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
          Critique Design
        </button>
        {aiStatus && <span style={{ fontSize: 12, color: '#6d28d9', fontWeight: 600, marginLeft: 4 }}>{aiStatus}</span>}
      </div>

      {/* TOP RIGHT: Share, Export & Avatars */}
      <div style={{ position: 'fixed', top: 14, right: 16, zIndex: 20, background: 'white', padding: '6px 12px', borderRadius: 10, boxShadow: '0 2px 10px rgba(5,0,56,0.08)', border: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <Download size={14} color="#64748b" />
          <button onClick={() => exportBoard('png')} style={{ padding: '4px 6px', borderRadius: 5, border: '1px solid #e2e8f0', background: 'white', cursor: 'pointer', fontSize: 11 }}>PNG</button>
          <button onClick={() => exportBoard('svg')} style={{ padding: '4px 6px', borderRadius: 5, border: '1px solid #e2e8f0', background: 'white', cursor: 'pointer', fontSize: 11 }}>SVG</button>
          <button onClick={() => exportBoard('pdf')} style={{ padding: '4px 6px', borderRadius: 5, border: '1px solid #e2e8f0', background: 'white', cursor: 'pointer', fontSize: 11 }}>PDF</button>
        </div>

        {/* Avatar Badge */}
        <div
          onClick={() => {
            const next = window.prompt('Change display name:', userName);
            if (next && next.trim()) {
              setUserName(next.trim());
              localStorage.setItem('mirro_user_name', next.trim());
            }
          }}
          title="Click to rename"
          style={{ width: 28, height: 28, borderRadius: '50%', background: userColorRef.current, color: 'white', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 700, fontSize: 12, cursor: 'pointer' }}
        >
          {userName.slice(0, 2).toUpperCase()}
        </div>

        {notifications.length > 0 && (
          <span title={notifications.join('\n')} style={{ display: 'flex', alignItems: 'center', gap: 3, background: '#fef2f2', color: '#dc2626', padding: '3px 8px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
            <Bell size={12} /> {notifications.length}
          </span>
        )}

        <button onClick={copyShareLink} style={{ padding: '6px 12px', borderRadius: 8, border: 'none', background: '#4262ff', color: 'white', cursor: 'pointer', fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 5 }}>
          <Share2 size={13} /> Share
        </button>
      </div>

      {/* LEFT VERTICAL TOOL DOCK */}
      <div style={{ position: 'fixed', left: 16, top: '50%', transform: 'translateY(-50%)', zIndex: 20, background: 'white', padding: '10px 8px', borderRadius: 14, boxShadow: '0 4px 20px rgba(5,0,56,0.1)', border: '1px solid #e2e8f0', display: 'flex', flexDirection: 'column', gap: 6 }}>
        {[
          { id: 'select', icon: MousePointer2, label: 'Select / Pan (V or Space+Drag)' },
          { id: 'sticky', icon: StickyNote, label: 'Sticky Note (S)' },
          { id: 'rect', icon: Square, label: 'Rectangle — Drag to draw (R)' },
          { id: 'ellipse', icon: CircleIcon, label: 'Circle — Drag to draw (O)' },
          { id: 'text', icon: Type, label: 'Text (T)' },
          { id: 'connector', icon: ArrowRight, label: 'Smart Connector — Drag between shapes (A)' },
          { id: 'pen', icon: Pencil, label: 'Freehand Pen (P)' },
          { id: 'frame', icon: Frame, label: 'Frame — Drag to draw (F)' },
        ].map((item) => {
          const Icon = item.icon;
          const active = tool === item.id;
          return (
            <button
              key={item.id}
              onClick={() => setTool(item.id)}
              title={item.label}
              style={{
                padding: '9px',
                borderRadius: 9,
                border: 'none',
                cursor: 'pointer',
                background: active ? '#4262ff' : 'transparent',
                color: active ? 'white' : '#334155',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Icon size={19} />
            </button>
          );
        })}

        <div style={{ height: 1, background: '#e2e8f0', margin: '2px 0' }} />

        <button
          onClick={handleVoiceToSticky}
          title="Voice to Sticky Note"
          style={{
            padding: '9px',
            borderRadius: 9,
            border: 'none',
            cursor: 'pointer',
            background: listening ? '#dc2626' : '#fef3c7',
            color: listening ? 'white' : '#b45309',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <Mic size={19} />
        </button>

        <button
          onClick={() => insertTemplate('retro')}
          title="Insert Sprint Retro Template"
          style={{ padding: '9px', borderRadius: 9, border: 'none', background: 'transparent', color: '#334155', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        >
          <LayoutTemplate size={19} />
        </button>
      </div>

      {/* BOTTOM RIGHT: Zoom & Undo/Redo Controls */}
      <div style={{ position: 'fixed', bottom: 16, right: 16, zIndex: 20, background: 'white', padding: '6px 10px', borderRadius: 12, boxShadow: '0 4px 16px rgba(5,0,56,0.1)', border: '1px solid #e2e8f0', display: 'flex', alignItems: 'center', gap: 6 }}>
        <button onClick={() => undoManagerRef.current?.undo()} title="Undo (Ctrl+Z)" style={{ padding: 6, border: 'none', background: 'transparent', cursor: 'pointer', color: '#334155' }}>
          <Undo2 size={17} />
        </button>
        <button onClick={() => undoManagerRef.current?.redo()} title="Redo (Ctrl+Shift+Z)" style={{ padding: 6, border: 'none', background: 'transparent', cursor: 'pointer', color: '#334155' }}>
          <Redo2 size={17} />
        </button>
        <div style={{ width: 1, height: 18, background: '#e2e8f0' }} />
        <button onClick={() => zoomTo(stageScale / 1.2)} title="Zoom Out" style={{ padding: 6, border: 'none', background: 'transparent', cursor: 'pointer', color: '#334155' }}>
          <ZoomOut size={17} />
        </button>
        <span onClick={resetCamera} title="Reset Zoom" style={{ fontSize: 12, fontWeight: 600, color: '#334155', minWidth: 42, textAlign: 'center', cursor: 'pointer' }}>
          {Math.round(stageScale * 100)}%
        </span>
        <button onClick={() => zoomTo(stageScale * 1.2)} title="Zoom In" style={{ padding: 6, border: 'none', background: 'transparent', cursor: 'pointer', color: '#334155' }}>
          <ZoomIn size={17} />
        </button>
        <button onClick={resetCamera} title="Fit / Reset View" style={{ padding: 6, border: 'none', background: 'transparent', cursor: 'pointer', color: '#334155' }}>
          <Maximize2 size={16} />
        </button>
      </div>

      {/* Version History Modal */}
      {showHistory && (
        <div style={{ position: 'fixed', top: 62, left: 72, width: 300, background: 'white', borderRadius: 12, boxShadow: '0 8px 24px rgba(5,0,56,0.14)', border: '1px solid #e2e8f0', padding: 14, zIndex: 30 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <strong style={{ fontSize: 14, color: '#050038' }}>Version History</strong>
            <button onClick={() => setShowHistory(false)} style={{ border: 'none', background: 'transparent', cursor: 'pointer' }}>✕</button>
          </div>
          <button onClick={saveCheckpoint} style={{ width: '100%', padding: '8px', borderRadius: 8, border: 'none', background: '#4262ff', color: 'white', fontSize: 12, fontWeight: 600, cursor: 'pointer', marginBottom: 10 }}>
            + Save Snapshot Now
          </button>
          <div style={{ maxHeight: 220, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {snapshots.map((s) => (
              <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#f8fafc', padding: 8, borderRadius: 8, fontSize: 12 }}>
                <div>
                  <div style={{ fontWeight: 600 }}>{s.label}</div>
                  <div style={{ color: '#64748b', fontSize: 11 }}>{new Date(s.created_at).toLocaleTimeString()}</div>
                </div>
                <button onClick={() => restoreSnapshot(s.id)} style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #cbd5e1', background: 'white', cursor: 'pointer', fontSize: 11 }}>
                  Restore
                </button>
              </div>
            ))}
            {snapshots.length === 0 && <div style={{ color: '#94a3b8', fontSize: 12 }}>No snapshots saved yet.</div>}
          </div>
        </div>
      )}

      {/* Selected Object Floating Palette & Comments Sidebar */}
      {selectedId && (
        <div style={{ position: 'fixed', top: 62, right: 16, width: 280, background: 'white', borderRadius: 12, boxShadow: '0 8px 24px rgba(5,0,56,0.14)', border: '1px solid #e2e8f0', padding: 14, zIndex: 25 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, paddingBottom: 10, borderBottom: '1px solid #e2e8f0' }}>
            <div style={{ display: 'flex', gap: 5 }}>
              {['#fef08a', '#bfdbfe', '#bbf7d0', '#fbcfe8', '#ddd6fe', '#fed7aa', '#fca5a5'].map((c) => (
                <button
                  key={c}
                  onClick={() => updateObjectField(selectedId, { fill: c })}
                  title="Change Color"
                  style={{ width: 20, height: 20, borderRadius: '50%', background: c, border: '1px solid #94a3b8', cursor: 'pointer' }}
                />
              ))}
            </div>
            <button
              onClick={() => deleteObject(selectedId)}
              title="Delete (Del)"
              style={{ padding: '4px 8px', borderRadius: 6, border: 'none', background: '#fee2e2', color: '#dc2626', fontSize: 11, fontWeight: 600, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 3 }}
            >
              <Trash2 size={12} /> Delete
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13, color: '#050038', marginBottom: 8 }}>
            <MessageSquare size={15} /> Comments & AI Critique
          </div>
          <div style={{ maxHeight: 190, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
            {(commentsMap[selectedId] || []).map((c) => (
              <div key={c.id} style={{ background: c.author === 'AI System Architect' ? '#f5f3ff' : '#f8fafc', padding: 8, borderRadius: 8, fontSize: 12 }}>
                <strong>{c.author}</strong> <span style={{ color: '#94a3b8' }}>{c.time}</span>
                <div style={{ marginTop: 2 }}>{c.text}</div>
              </div>
            ))}
            {(commentsMap[selectedId] || []).length === 0 && (
              <div style={{ color: '#94a3b8', fontSize: 12 }}>No comments yet. Mention teammates with @Name.</div>
            )}
          </div>
          <form onSubmit={handleAddComment} style={{ display: 'flex', gap: 6 }}>
            <input
              value={commentInput}
              onChange={(e) => setCommentInput(e.target.value)}
              placeholder="Write a comment..."
              style={{ flex: 1, padding: '6px 8px', borderRadius: 6, border: '1px solid #cbd5e1', fontSize: 12 }}
            />
            <button type="submit" style={{ padding: '6px 10px', borderRadius: 6, border: 'none', background: '#4262ff', color: 'white', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
              Post
            </button>
          </form>
        </div>
      )}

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
            fontFamily: 'Inter, system-ui, sans-serif',
            background: 'rgba(255, 255, 255, 0.96)',
            color: '#050038',
            border: '2px solid #4262ff',
            borderRadius: 8,
            padding: 8,
            resize: 'none',
            outline: 'none',
            zIndex: 40,
            boxShadow: '0 6px 16px rgba(5,0,56,0.15)',
          }}
        />
      )}

      {/* Infinite Pan & Zoom Canvas */}
      <Stage
        ref={stageRef}
        width={window.innerWidth}
        height={window.innerHeight}
        draggable={tool === 'select' || spacePressed}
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
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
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
              draggable={tool === 'select' && !spacePressed}
              onClick={(e) => {
                e.cancelBubble = true;
                setSelectedId(obj.id);
              }}
              onDblClick={() => handleEditText(obj)}
              onDragMove={(e) => {
                if (obj.type !== 'connector' && obj.type !== 'pen') {
                  handleShapeDragMove(obj, e.target.x(), e.target.y());
                }
              }}
              onDragEnd={(e) => {
                if (obj.type === 'connector' || obj.type === 'pen') {
                  updateObjectField(obj.id, { x: e.target.x(), y: e.target.y() });
                }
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
                <Rect
                  width={obj.w}
                  height={obj.h}
                  fill={obj.fill || '#fef08a'}
                  cornerRadius={4}
                  shadowColor="#050038"
                  shadowBlur={12}
                  shadowOffsetY={4}
                  shadowOpacity={0.14}
                />
              )}
              {obj.type === 'rect' && (
                <Rect
                  width={obj.w}
                  height={obj.h}
                  fill={obj.fill || '#bfdbfe'}
                  cornerRadius={8}
                  stroke="#475569"
                  strokeWidth={1.5}
                />
              )}
              {obj.type === 'frame' && (
                <Rect
                  width={obj.w}
                  height={obj.h}
                  fill="rgba(255,255,255,0.7)"
                  cornerRadius={10}
                  stroke="#94a3b8"
                  strokeWidth={2}
                  dash={[8, 4]}
                />
              )}
              {obj.type === 'ellipse' && (
                <Ellipse
                  x={obj.w / 2}
                  y={obj.h / 2}
                  radiusX={obj.w / 2}
                  radiusY={obj.h / 2}
                  fill={obj.fill || '#bbf7d0'}
                  stroke="#475569"
                  strokeWidth={1.5}
                />
              )}
              {obj.type === 'connector' && (
                <Arrow
                  points={[0, 0, obj.w, obj.h]}
                  stroke={obj.fill || '#334155'}
                  fill={obj.fill || '#334155'}
                  strokeWidth={3}
                  pointerLength={10}
                  pointerWidth={10}
                />
              )}
              {obj.type === 'pen' && obj.points && (
                <Line
                  points={obj.points}
                  stroke={obj.fill || '#1e293b'}
                  strokeWidth={3}
                  tension={0.4}
                  lineCap="round"
                  lineJoin="round"
                />
              )}
              {obj.type !== 'connector' && obj.type !== 'pen' && (
                <Text
                  text={obj.text || ''}
                  width={obj.w - 24}
                  x={12}
                  y={obj.type === 'frame' ? -24 : 14}
                  fontSize={obj.type === 'frame' ? 14 : 16}
                  fontStyle={obj.type === 'frame' ? 'bold' : 'normal'}
                  fill="#050038"
                  lineHeight={1.35}
                />
              )}
            </Group>
          ))}

          {/* Live Draft Preview While Drag-Drawing */}
          {draftShape && (
            <Group x={draftShape.x} y={draftShape.y}>
              {draftShape.type === 'rect' && (
                <Rect
                  x={draftShape.w < 0 ? draftShape.w : 0}
                  y={draftShape.h < 0 ? draftShape.h : 0}
                  width={Math.abs(draftShape.w)}
                  height={Math.abs(draftShape.h)}
                  fill="rgba(191,219,254,0.6)"
                  stroke="#4262ff"
                  strokeWidth={2}
                  cornerRadius={8}
                />
              )}
              {draftShape.type === 'ellipse' && (
                <Ellipse
                  x={draftShape.w / 2}
                  y={draftShape.h / 2}
                  radiusX={Math.abs(draftShape.w / 2)}
                  radiusY={Math.abs(draftShape.h / 2)}
                  fill="rgba(187,247,208,0.6)"
                  stroke="#4262ff"
                  strokeWidth={2}
                />
              )}
              {draftShape.type === 'frame' && (
                <Rect
                  x={draftShape.w < 0 ? draftShape.w : 0}
                  y={draftShape.h < 0 ? draftShape.h : 0}
                  width={Math.abs(draftShape.w)}
                  height={Math.abs(draftShape.h)}
                  fill="rgba(255,255,255,0.5)"
                  stroke="#4262ff"
                  strokeWidth={2}
                  dash={[8, 4]}
                  cornerRadius={10}
                />
              )}
              {draftShape.type === 'connector' && (
                <Arrow
                  points={[0, 0, draftShape.w, draftShape.h]}
                  stroke="#4262ff"
                  fill="#4262ff"
                  strokeWidth={3}
                  pointerLength={10}
                  pointerWidth={10}
                />
              )}
              {draftShape.type === 'pen' && draftShape.points && (
                <Line
                  points={draftShape.points}
                  stroke="#1e293b"
                  strokeWidth={3}
                  tension={0.4}
                  lineCap="round"
                  lineJoin="round"
                />
              )}
            </Group>
          )}

          {/* Corner Resize Handles */}
          <Transformer ref={trRef} rotateEnabled={false} />

          {/* Live Remote User Cursors */}
          {Object.entries(cursors).map(([clientId, cursor]) => (
            <Group key={clientId} x={cursor.x} y={cursor.y}>
              <Circle radius={6} fill={cursor.color} />
              <Rect x={10} y={4} width={cursor.name.length * 7 + 12} height={20} fill={cursor.color} cornerRadius={6} />
              <Text text={cursor.name} x={16} y={8} fontSize={11} fontStyle="bold" fill="#ffffff" />
            </Group>
          ))}
        </Layer>
      </Stage>
    </div>
  );
}
