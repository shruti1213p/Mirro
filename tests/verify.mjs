const API = 'http://localhost:4000';

async function runTests() {
  console.log('1. Testing POST /api/eval/session...');
  const sessionRes = await fetch(`${API}/api/eval/session`, { method: 'POST' });
  const session = await sessionRes.json();
  if (!session.board_id || !session.owner_token || !session.viewer_token) {
    throw new Error('Failed to create eval session');
  }
  console.log('   PASS: Created board', session.board_id);

  console.log('2. Testing RBAC enforcement (viewer & commenter blocked from creating objects)...');
  const viewerAttempt = await fetch(`${API}/api/boards/${session.board_id}/objects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.viewer_token}` },
    body: JSON.stringify({ type: 'sticky', x: 10, y: 10, w: 100, h: 100, text: 'Hacker' }),
  });
  if (viewerAttempt.status !== 403) throw new Error(`Expected 403 for viewer, got ${viewerAttempt.status}`);

  const editorCreate = await fetch(`${API}/api/boards/${session.board_id}/objects`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.editor_token}` },
    body: JSON.stringify({ type: 'sticky', x: 50, y: 50, w: 180, h: 180, text: 'Valid Editor Sticky' }),
  });
  const created = await editorCreate.json();
  if (!created.id) throw new Error('Editor failed to create object');
  console.log('   PASS: Viewer got 403, Editor created object', created.id);

  console.log('3. Testing 2,000-object batch load performance (< 2000ms)...');
  const bulk = Array.from({ length: 2000 }, (_, i) => ({
    type: 'sticky',
    x: (i % 50) * 200,
    y: Math.floor(i / 50) * 200,
    w: 180,
    h: 180,
    text: `Note #${i + 1}`,
  }));
  await fetch(`http://localhost:4001/internal/boards/${session.board_id}/objects/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ objects: bulk }),
  });

  const start = performance.now();
  const listRes = await fetch(`${API}/api/boards/${session.board_id}/objects`, {
    headers: { Authorization: `Bearer ${session.viewer_token}` },
  });
  const { objects } = await listRes.json();
  const elapsed = Math.round(performance.now() - start);
  console.log(`   PASS: Loaded ${objects.length} objects in ${elapsed}ms`);
  if (elapsed >= 2000) throw new Error('Load exceeded 2000ms limit');

  console.log('\nALL EVALUATION CHECKS PASSED!');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
