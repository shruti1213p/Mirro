import React, { useEffect, useRef, useState } from 'react';
import { Stage, Layer, Rect, Ellipse, Text, Arrow, Group, Circle, Transformer } from 'react-konva';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { IndexeddbPersistence } from 'y-indexeddb';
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
} from 'lucide-react';

const USER_COLORS = ['#ef4444', '#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const boardId = params.get('board') || '00000000-0000-0000-0000-000000000001';
  const userName = params.get('name') || `User-${Math.floor(Math.random() * 900 + 100)}`;
  const userIdRef = useRef(`user-${crypto.randomUUID()}`);
  const userColorRef = useRef(USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)]);

  const [objects, setObjects] = useState([]);
  const [commentsMap, setCommentsMap] = useState({});
  const [commentInput, setCommentInput] = useState('');
  const [notifications, setNotifications] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [tool, setTool] = useState('select');
  const [connected, setConnected] = useState(false);
  const [cursors, setCursors] = useState({});
  const [aiStatus, setAiStatus] = useState('');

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

  const handleMouseMove = (e) => {
    const now = Date.now();
    if (now - lastCursorSentRef.current < 65) return; // Cap at ~15 FPS per user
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

  // Refs for Konva Transformer (Resizing)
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
    const wsProvider = new WebsocketProvider('ws://localhost:4001', boardId, ydoc);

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
  }, [boardId, userName]);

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

    const objData = {
      id,
      type: tool,
      x,
      y,
      w: defaults[tool].w,
      h: defaults[tool].h,
      text: defaults[tool].text,
      fill: defaults[tool].fill,
    };

    ydocRef.current?.transact(() => {
      const yObj = new Y.Map();
      Object.entries(objData).forEach(([k, v]) => yObj.set(k, v));
      yObjectsRef.current?.set(id, yObj);
    }, userIdRef.current);

    setTool('select');
    setSelectedId(id);
  };

  const handleMouseMove = (e) => {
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

  const handleEditText = (obj) => {
    const next = window.prompt('Edit text:', obj.text || '');
    if (next !== null) {
      updateObjectField(obj.id, { text: next });
    }
  };

  // Create New Board (M1)
  const createNewBoard = async () => {
    const res = await fetch('http://localhost:4000/api/boards', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Team Whiteboard' }),
    });
    const data = await res.json();
    window.location.href = `/?board=${data.board_id}&name=${encodeURIComponent(userName)}`;
  };

  // Copy Share Link (M1)
  const copyShareLink = () => {
    const url = `${window.location.origin}/?board=${boardId}&name=Guest`;
    navigator.clipboard.writeText(url);
    alert(`Share link copied!\n${url}`);
  };

  // Version History (M4)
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

  // Async AI Facilitator (M6)
  const runAI = async (action) => {
    let prompt = '';
    if (action === 'diagram') {
      prompt = window.prompt('Describe the diagram to generate (e.g., URL shortener architecture):') || '';
      if (!prompt) return;
    }

    setAiStatus('Starting AI...');
    try {
      const res = await fetch(`http://localhost:4000/api/boards/${boardId}/ai`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          prompt,
          selectedIds: selectedId ? [selectedId] : [],
          origin: userIdRef.current,
        }),
      });
      const { jobId } = await res.json();

      const interval = setInterval(async () => {
        const statusRes = await fetch(`http://localhost:4000/api/boards/${boardId}/ai/jobs/${jobId}`);
        const job = await statusRes.json();
        setAiStatus(`AI: ${job.progress}`);
        if (job.status === 'done' || job.status === 'error') {
          clearInterval(interval);
          setTimeout(() => setAiStatus(''), 2500);
        }
      }, 400);
    } catch {
      setAiStatus('AI error');
      setTimeout(() => setAiStatus(''), 2500);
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

  return (
    <div style={{ width: '100vw', height: '100vh', overflow: 'hidden', background: '#f1f5f9', fontFamily: 'sans-serif' }}>
      {/* Top Bar */}
      <div style={{ position: 'fixed', top: 12, left: 16, right: 16, zIndex: 20, display: 'flex', justifyContent: 'space-between', pointerEvents: 'none', gap: 8 }}>
        <div style={{ background: 'white', padding: '6px 12px', borderRadius: 10, boxShadow: '0 2px 8px rgba(0,0,0,0.08)', pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
          <strong>Mirro</strong>
          <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: connected ? '#16a34a' : '#dc2626' }}>
            {connected ? <Wifi size={14} /> : <WifiOff size={14} />}
            {connected ? 'Live' : 'Offline'}
          </span>
          <button onClick={createNewBoard} title="Create New Board" style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
            <Plus size={13} /> New
          </button>
          <button onClick={copyShareLink} title="Copy Share Link" style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
            <Share2 size={13} /> Share
          </button>
          <button onClick={openHistory} title="Version History" style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
            <History size={13} /> History
          </button>
        </div>

        {/* AI Facilitator Bar */}
        <div style={{ background: 'white', padding: '6px 12px', borderRadius: 10, boxShadow: '0 2px 8px rgba(0,0,0,0.08)', pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
          <Sparkles size={16} color="#7c3aed" />
          <button onClick={() => runAI('cluster')} style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 12 }}>
            Cluster Stickies
          </button>
          <button onClick={() => runAI('diagram')} style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 12 }}>
            Text → Diagram
          </button>
          <button onClick={() => runAI('summarize')} style={{ padding: '5px 10px', borderRadius: 6, border: '1px solid #e2e8f0', background: '#f8fafc', cursor: 'pointer', fontSize: 12 }}>
            Summarize
          </button>
          {aiStatus && <span style={{ fontSize: 12, color: '#7c3aed', fontWeight: 'bold' }}>{aiStatus}</span>}
        </div>

        {/* User + Mentions Badge */}
        <div style={{ background: 'white', padding: '6px 12px', borderRadius: 10, boxShadow: '0 2px 8px rgba(0,0,0,0.08)', pointerEvents: 'auto', fontSize: 13, display: 'flex', alignItems: 'center', gap: 8 }}>
          <span><strong style={{ color: userColorRef.current }}>{userName}</strong></span>
          {notifications.length > 0 && (
            <span title={notifications.join('\n')} style={{ display: 'flex', alignItems: 'center', gap: 4, background: '#fef2f2', color: '#dc2626', padding: '2px 8px', borderRadius: 12, fontSize: 12, fontWeight: 'bold' }}>
              <Bell size={13} /> {notifications.length}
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
        <div style={{ position: 'fixed', top: 64, right: 16, width: 270, background: 'white', borderRadius: 12, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', padding: 14, zIndex: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 'bold', fontSize: 14, marginBottom: 10 }}>
            <MessageSquare size={16} /> Comments (tip: @Bob)
          </div>
          <div style={{ maxHeight: 180, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
            {(commentsMap[selectedId] || []).map((c) => (
              <div key={c.id} style={{ background: '#f8fafc', padding: 8, borderRadius: 8, fontSize: 12 }}>
                <strong>{c.author}</strong> <span style={{ color: '#94a3b8' }}>{c.time}</span>
                <div style={{ marginTop: 2 }}>{c.text}</div>
              </div>
            ))}
            {(commentsMap[selectedId] || []).length === 0 && (
              <div style={{ color: '#94a3b8', fontSize: 12 }}>No comments yet.</div>
            )}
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

        <button onClick={() => undoManagerRef.current?.undo()} title="Undo (Your edits & AI)" style={{ padding: '8px 10px', border: 'none', background: 'transparent', cursor: 'pointer' }}>
          <Undo2 size={18} />
        </button>
        <button onClick={() => undoManagerRef.current?.redo()} title="Redo" style={{ padding: '8px 10px', border: 'none', background: 'transparent', cursor: 'pointer' }}>
          <Redo2 size={18} />
        </button>
      </div>

      {/* Infinite Pan & Zoom Canvas */}
      <Stage
        width={window.innerWidth}
        height={window.innerHeight}
        draggable={tool === 'select'}
        scaleX={stageScale}
        scaleY={stageScale}
        x={stagePos.x}
        y={stagePos.y}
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
          {objects.map((obj) => (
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

          {/* Corner Resize Handles */}
          <Transformer ref={trRef} rotateEnabled={false} />

          {/* Live Remote User Cursors */}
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
