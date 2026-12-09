/**
 * Zero-dependency V8 HeapSnapshot CDP capture and shortest retaining-path analyzer.
 * Designed for Chrome/Edge DevTools Protocol (HeapProfiler.takeHeapSnapshot).
 */
import {mkdir, writeFile} from 'node:fs/promises';
import {dirname} from 'node:path';

/**
 * Captures a V8 heap snapshot over CDP and optionally persists it to `savePath`.
 * Returns the parsed snapshot object (and byte length).
 */
export async function captureHeapSnapshot(cdp, sid, {savePath = null} = {}) {
  const chunks = [];
  const off = cdp.on('HeapProfiler.addHeapSnapshotChunk', (params, sessionId) => {
    if (sessionId === sid && typeof params?.chunk === 'string') {
      chunks.push(params.chunk);
    }
  });
  try {
    await cdp.send('HeapProfiler.enable', {}, sid);
    await cdp.send(
      'HeapProfiler.takeHeapSnapshot',
      {reportProgress: false, treatGlobalObjectsAsRoots: false},
      sid,
      120000,
    );
  } finally {
    off();
  }
  const raw = chunks.join('');
  if (savePath) {
    await mkdir(dirname(savePath), {recursive: true});
    await writeFile(savePath, raw, 'utf8');
  }
  return {
    bytes: Buffer.byteLength(raw, 'utf8'),
    snapshot: JSON.parse(raw),
    savePath,
  };
}

/**
 * Forces garbage collection via CDP. Must only be used in separate diagnostic passes,
 * never inside natural-run timing loops.
 */
export async function forceGarbageCollection(cdp, sid, passes = 2) {
  await cdp.send('HeapProfiler.enable', {}, sid);
  for (let i = 0; i < passes; i += 1) {
    await cdp.send('HeapProfiler.collectGarbage', {}, sid, 30000);
  }
}

/**
 * Parses a V8 heap snapshot and locates all instances matching `targetNames` (Set or Array of node names),
 * then computes a shortest retaining path from the synthetic root (node 0) to each match (up to `maxPathsPerName`),
 * ignoring weak edges.
 */
export function analyzeHeapSnapshot(snapshot, targetNames, {maxPathsPerName = 3, maxDepth = 40} = {}) {
  const meta = snapshot.snapshot.meta;
  const nodeFields = meta.node_fields;
  const nodeTypes = meta.node_types[nodeFields.indexOf('type')];
  const edgeFields = meta.edge_fields;
  const edgeTypes = meta.edge_types[edgeFields.indexOf('type')];

  const nodeFieldCount = nodeFields.length;
  const edgeFieldCount = edgeFields.length;

  const nodeTypeOff = nodeFields.indexOf('type');
  const nodeNameOff = nodeFields.indexOf('name');
  const nodeIdOff = nodeFields.indexOf('id');
  const nodeSelfSizeOff = nodeFields.indexOf('self_size');
  const nodeEdgeCountOff = nodeFields.indexOf('edge_count');

  const edgeTypeOff = edgeFields.indexOf('type');
  const edgeNameOff = edgeFields.indexOf('name_or_index');
  const edgeToNodeOff = edgeFields.indexOf('to_node');

  const nodes = snapshot.nodes;
  const edges = snapshot.edges;
  const strings = snapshot.strings;
  const nodeCount = snapshot.snapshot.node_count;

  const targetSet = new Set(targetNames);
  const weakEdgeType = edgeTypes.indexOf('weak');

  // Precompute starting edge offset for every node and collect target node indices.
  const firstEdge = new Int32Array(nodeCount + 1);
  const matchesByName = new Map();
  for (const name of targetSet) matchesByName.set(name, []);

  let edgeCursor = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    firstEdge[i] = edgeCursor;
    const base = i * nodeFieldCount;
    const type = nodeTypes[nodes[base + nodeTypeOff]];
    const name = strings[nodes[base + nodeNameOff]];
    if (type === 'object' && targetSet.has(name)) {
      matchesByName.get(name).push(i);
    }
    edgeCursor += nodes[base + nodeEdgeCountOff];
  }
  firstEdge[nodeCount] = edgeCursor;

  const totalMatches = [...matchesByName.values()].reduce((s, arr) => s + arr.length, 0);

  // Only run BFS if there are target nodes to explain.
  const parentNode = new Int32Array(nodeCount);
  const parentEdge = new Int32Array(nodeCount);
  const depth = new Int32Array(nodeCount);
  parentNode.fill(-1);
  parentEdge.fill(-1);
  depth.fill(-1);

  if (totalMatches > 0) {
    const queue = new Int32Array(nodeCount);
    let head = 0;
    let tail = 0;
    depth[0] = 0;
    queue[tail++] = 0;

    while (head < tail) {
      const u = queue[head++];
      const d = depth[u];
      if (d >= maxDepth) continue;
      const eStart = firstEdge[u];
      const eEnd = firstEdge[u + 1];
      for (let e = eStart; e < eEnd; e += 1) {
        const eb = e * edgeFieldCount;
        const eType = edges[eb + edgeTypeOff];
        if (eType === weakEdgeType) continue;
        const v = edges[eb + edgeToNodeOff] / nodeFieldCount;
        if (depth[v] === -1) {
          depth[v] = d + 1;
          parentNode[v] = u;
          parentEdge[v] = e;
          queue[tail++] = v;
        }
      }
    }
  }

  function formatNode(idx) {
    const base = idx * nodeFieldCount;
    const type = nodeTypes[nodes[base + nodeTypeOff]] || 'unknown';
    const name = strings[nodes[base + nodeNameOff]] || '';
    const id = nodes[base + nodeIdOff];
    const selfSize = nodes[base + nodeSelfSizeOff];
    return {index: idx, id, type, name, selfSize};
  }

  function formatEdge(edgeIdx) {
    const eb = edgeIdx * edgeFieldCount;
    const type = edgeTypes[edges[eb + edgeTypeOff]] || 'unknown';
    const raw = edges[eb + edgeNameOff];
    const label = type === 'element' || type === 'hidden' ? `[${raw}]` : String(strings[raw] ?? raw);
    return {type, label};
  }

  function tracePath(targetIdx) {
    if (depth[targetIdx] === -1) return null;
    const chain = [];
    let cur = targetIdx;
    while (cur !== -1) {
      const nodeInfo = formatNode(cur);
      const pEdge = parentEdge[cur];
      chain.push({
        node: `${nodeInfo.type}:${nodeInfo.name}@${nodeInfo.id}`,
        edgeFromParent: pEdge === -1 ? null : `${formatEdge(pEdge).type}:${formatEdge(pEdge).label}`,
      });
      cur = parentNode[cur];
    }
    chain.reverse();
    return chain;
  }

  const summary = {};
  for (const [name, indices] of matchesByName.entries()) {
    const samplePaths = [];
    for (const idx of indices.slice(0, maxPathsPerName)) {
      samplePaths.push({
        nodeId: nodes[idx * nodeFieldCount + nodeIdOff],
        path: tracePath(idx),
      });
    }
    summary[name] = {
      count: indices.length,
      samplePaths,
    };
  }

  return {
    nodeCount,
    edgeCount: snapshot.snapshot.edge_count,
    targets: summary,
  };
}
