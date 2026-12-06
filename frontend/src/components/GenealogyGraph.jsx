import React, { useEffect, useMemo, useRef, useState } from "react";

/**
 * Compute Sugiyama-style layered DAG layout with:
 * 1. Multi-layer edge splitting via invisible dummy waypoints (zero edge-through-node collisions)
 * 2. Bidirectional barycenter + adjacent-transpose crossing minimization (eliminates criss-cross tangles)
 * 3. Iterative parent/child coordinate relaxation with strict non-overlap packing (straight vertical trunks & balanced forks)
 */
function computePedigreeLayout(graph) {
  if (!graph || !graph.nodes || graph.nodes.length === 0) {
    return {
      nodes: [],
      edges: [],
      rows: [],
      width: 960,
      height: 520,
      focusPos: { x: 480, y: 260 },
      bounds: { minX: 0, maxX: 960, minY: 0, maxY: 520 },
    };
  }

  const NODE_W = 216;
  const NODE_H = 74;
  const LAUREATE_H = 92;
  const DUMMY_W = 26;
  const GAP_X = 34;
  const DUMMY_GAP = 20;
  const ROW_STEP = 156;
  const PAD_X = 128; // room for subtle generation labels on left margin
  const PAD_Y = 72;

  const nodeMap = new Map();
  for (const n of graph.nodes) {
    const hasHonors = Array.isArray(n.honors) && n.honors.length > 0;
    nodeMap.set(n.id, { ...n, isDummy: false, w: NODE_W, h: hasHonors ? LAUREATE_H : NODE_H });
  }

  // Keep only strictly downward edges (advisor level < student level) and deduplicate
  const logicalEdges = [];
  const edgeDedup = new Set();
  for (const e of graph.edges || []) {
    const src = nodeMap.get(e.source);
    const tgt = nodeMap.get(e.target);
    if (!src || !tgt || src.level >= tgt.level) continue;
    const key = `${e.source}->${e.target}`;
    if (edgeDedup.has(key)) continue;
    edgeDedup.add(key);
    logicalEdges.push({ ...e, key });
  }

  // Determine contiguous level range
  let minLevel = Infinity;
  let maxLevel = -Infinity;
  for (const n of nodeMap.values()) {
    if (n.level < minLevel) minLevel = n.level;
    if (n.level > maxLevel) maxLevel = n.level;
  }

  // Group real nodes into layers
  const layerMap = new Map();
  for (let lvl = minLevel; lvl <= maxLevel; lvl++) {
    layerMap.set(lvl, []);
  }
  for (const n of nodeMap.values()) {
    layerMap.get(n.level).push(n);
  }

  // Split long edges (span > 1) using invisible dummy nodes so edges curve cleanly around cards
  const allItems = new Map(nodeMap);
  const segDown = new Map(); // id -> [nextId]
  const segUp = new Map(); // id -> [prevId]
  const ensureAdj = (id) => {
    if (!segDown.has(id)) segDown.set(id, []);
    if (!segUp.has(id)) segUp.set(id, []);
  };
  for (const id of allItems.keys()) ensureAdj(id);

  let dummySeq = 1;
  const edgeChains = []; // { edge, chain: [id0, id1, ..., idk] }

  for (const e of logicalEdges) {
    const src = nodeMap.get(e.source);
    const tgt = nodeMap.get(e.target);
    const chain = [src.id];
    for (let lvl = src.level + 1; lvl < tgt.level; lvl++) {
      const did = `__d_${dummySeq++}`;
      const dummy = { id: did, level: lvl, isDummy: true, w: DUMMY_W, h: 0 };
      allItems.set(did, dummy);
      ensureAdj(did);
      layerMap.get(lvl).push(dummy);
      chain.push(did);
    }
    chain.push(tgt.id);
    for (let i = 0; i < chain.length - 1; i++) {
      const a = chain[i];
      const b = chain[i + 1];
      segDown.get(a).push(b);
      segUp.get(b).push(a);
    }
    edgeChains.push({ edge: e, chain });
  }

  const levels = [];
  for (let lvl = minLevel; lvl <= maxLevel; lvl++) {
    if (layerMap.get(lvl).length > 0) levels.push(lvl);
  }

  // Initial DFS-seeded ordering from focus node so subtrees start cleanly contiguous
  const dfsOrder = new Map();
  let tick = 0;
  const seedVisited = new Set();
  const dfsUp = (id) => {
    if (seedVisited.has(id)) return;
    seedVisited.add(id);
    const parents = (segUp.get(id) || []).slice().sort((a, b) => {
      const na = allItems.get(a);
      const nb = allItems.get(b);
      return (na?.year || 9999) - (nb?.year || 9999) || String(na?.name || a).localeCompare(String(nb?.name || b));
    });
    for (const p of parents) dfsUp(p);
    dfsOrder.set(id, tick++);
  };
  const dfsDown = (id) => {
    if (seedVisited.has(id)) return;
    seedVisited.add(id);
    dfsOrder.set(id, tick++);
    const kids = (segDown.get(id) || []).slice().sort((a, b) => {
      const na = allItems.get(a);
      const nb = allItems.get(b);
      return (na?.year || 9999) - (nb?.year || 9999) || String(na?.name || a).localeCompare(String(nb?.name || b));
    });
    for (const k of kids) dfsDown(k);
  };

  if (allItems.has(graph.focus_id)) {
    dfsUp(graph.focus_id);
    seedVisited.delete(graph.focus_id);
    dfsDown(graph.focus_id);
  }
  for (const lvl of levels) {
    const arr = layerMap.get(lvl);
    arr.sort((a, b) => {
      const oa = dfsOrder.has(a.id) ? dfsOrder.get(a.id) : 1e9;
      const ob = dfsOrder.has(b.id) ? dfsOrder.get(b.id) : 1e9;
      if (oa !== ob) return oa - ob;
      return (a.year || 9999) - (b.year || 9999) || String(a.name || a.id).localeCompare(String(b.name || b.id));
    });
  }

  // Helper: count exact edge crossings between two adjacent layers
  const countPairCrossings = (upperArr, lowerArr) => {
    const posU = new Map();
    const posL = new Map();
    upperArr.forEach((n, i) => posU.set(n.id, i));
    lowerArr.forEach((n, i) => posL.set(n.id, i));

    const pairs = [];
    for (const u of upperArr) {
      const ui = posU.get(u.id);
      for (const vid of segDown.get(u.id) || []) {
        const vi = posL.get(vid);
        if (vi !== undefined) pairs.push([ui, vi]);
      }
    }
    let crossings = 0;
    for (let i = 0; i < pairs.length; i++) {
      const [u1, v1] = pairs[i];
      for (let j = i + 1; j < pairs.length; j++) {
        const [u2, v2] = pairs[j];
        if ((u1 < u2 && v1 > v2) || (u1 > u2 && v1 < v2)) crossings++;
      }
    }
    return crossings;
  };

  const totalCrossings = () => {
    let sum = 0;
    for (let i = 0; i < levels.length - 1; i++) {
      sum += countPairCrossings(layerMap.get(levels[i]), layerMap.get(levels[i + 1]));
    }
    return sum;
  };

  // Bidirectional barycenter + adjacent-swap crossing minimization (10 sweeps)
  let bestOrders = new Map(levels.map((l) => [l, layerMap.get(l).slice()]));
  let bestCross = totalCrossings();

  const sortLayerByNeighbors = (lvlIdx, neighborLvlIdx, useUp) => {
    const arr = layerMap.get(levels[lvlIdx]);
    const refArr = layerMap.get(levels[neighborLvlIdx]);
    const refPos = new Map();
    refArr.forEach((n, i) => refPos.set(n.id, i));

    const curPos = new Map();
    arr.forEach((n, i) => curPos.set(n.id, i));

    const scoreMap = new Map();
    for (const n of arr) {
      const nbrs = (useUp ? segUp.get(n.id) : segDown.get(n.id)) || [];
      let sum = 0;
      let cnt = 0;
      for (const nb of nbrs) {
        const p = refPos.get(nb);
        if (p !== undefined) {
          sum += p;
          cnt++;
        }
      }
      scoreMap.set(n.id, cnt > 0 ? sum / cnt : curPos.get(n.id));
    }
    arr.sort((a, b) => scoreMap.get(a.id) - scoreMap.get(b.id) || curPos.get(a.id) - curPos.get(b.id));
  };

  const transposeLayer = (lvlIdx) => {
    const arr = layerMap.get(levels[lvlIdx]);
    if (arr.length < 2) return;
    let improved = true;
    let guard = 0;
    while (improved && guard < 12) {
      improved = false;
      guard++;
      for (let i = 0; i < arr.length - 1; i++) {
        const before =
          (lvlIdx > 0 ? countPairCrossings(layerMap.get(levels[lvlIdx - 1]), arr) : 0) +
          (lvlIdx < levels.length - 1 ? countPairCrossings(arr, layerMap.get(levels[lvlIdx + 1])) : 0);
        // swap
        const tmp = arr[i];
        arr[i] = arr[i + 1];
        arr[i + 1] = tmp;
        const after =
          (lvlIdx > 0 ? countPairCrossings(layerMap.get(levels[lvlIdx - 1]), arr) : 0) +
          (lvlIdx < levels.length - 1 ? countPairCrossings(arr, layerMap.get(levels[lvlIdx + 1])) : 0);
        if (after < before) {
          improved = true;
        } else {
          // revert
          arr[i + 1] = arr[i];
          arr[i] = tmp;
        }
      }
    }
  };

  for (let sweep = 0; sweep < 10; sweep++) {
    // Top-down sweep
    for (let i = 1; i < levels.length; i++) {
      sortLayerByNeighbors(i, i - 1, true);
      transposeLayer(i);
    }
    // Bottom-up sweep
    for (let i = levels.length - 2; i >= 0; i--) {
      sortLayerByNeighbors(i, i + 1, false);
      transposeLayer(i);
    }
    const c = totalCrossings();
    if (c < bestCross) {
      bestCross = c;
      bestOrders = new Map(levels.map((l) => [l, layerMap.get(l).slice()]));
      if (bestCross === 0) break;
    }
  }

  for (const l of levels) {
    layerMap.set(l, bestOrders.get(l));
  }

  // Coordinate Assignment: iterative parent/child alignment with strict non-overlap packing
  const cxMap = new Map();
  const minGapBetween = (a, b) => {
    const gap = a.isDummy || b.isDummy ? DUMMY_GAP : GAP_X;
    return (a.w + b.w) / 2 + gap;
  };

  // Seed initial centered positions per row
  for (const lvl of levels) {
    const arr = layerMap.get(lvl);
    let cursor = 0;
    const raw = [];
    for (let i = 0; i < arr.length; i++) {
      if (i > 0) cursor += minGapBetween(arr[i - 1], arr[i]);
      raw.push(cursor);
    }
    const mid = raw.length > 0 ? (raw[0] + raw[raw.length - 1]) / 2 : 0;
    arr.forEach((n, i) => cxMap.set(n.id, raw[i] - mid));
  }

  // Resolve horizontal overlaps while preserving desired centers as closely as possible
  const packRow = (arr) => {
    if (arr.length <= 1) return;
    // Left-to-right push
    for (let i = 1; i < arr.length; i++) {
      const minX = cxMap.get(arr[i - 1].id) + minGapBetween(arr[i - 1], arr[i]);
      if (cxMap.get(arr[i].id) < minX) cxMap.set(arr[i].id, minX);
    }
    // Gentle balanced right-to-left pull to avoid rightward drift
    for (let i = arr.length - 2; i >= 0; i--) {
      const maxX = cxMap.get(arr[i + 1].id) - minGapBetween(arr[i], arr[i + 1]);
      if (cxMap.get(arr[i].id) > maxX) cxMap.set(arr[i].id, maxX);
    }
  };

  const relaxLayer = (lvl, dir) => {
    const arr = layerMap.get(lvl);
    const desired = new Map();
    for (const n of arr) {
      const ups = segUp.get(n.id) || [];
      const downs = segDown.get(n.id) || [];
      let sum = 0;
      let wSum = 0;
      if (dir === "down" || dir === "both") {
        for (const p of ups) {
          if (cxMap.has(p)) {
            const w = n.isDummy ? 2.4 : 1.2;
            sum += cxMap.get(p) * w;
            wSum += w;
          }
        }
      }
      if (dir === "up" || dir === "both") {
        for (const k of downs) {
          if (cxMap.has(k)) {
            const w = n.isDummy ? 2.4 : 1.0;
            sum += cxMap.get(k) * w;
            wSum += w;
          }
        }
      }
      if (wSum > 0) {
        const cur = cxMap.get(n.id);
        const target = sum / wSum;
        desired.set(n.id, cur + (target - cur) * (n.isDummy ? 0.85 : 0.65));
      } else {
        desired.set(n.id, cxMap.get(n.id));
      }
    }
    for (const n of arr) cxMap.set(n.id, desired.get(n.id));
    packRow(arr);
  };

  for (let iter = 0; iter < 18; iter++) {
    for (let i = 1; i < levels.length; i++) relaxLayer(levels[i], "down");
    for (let i = levels.length - 2; i >= 0; i--) relaxLayer(levels[i], "up");
    for (let i = 0; i < levels.length; i++) relaxLayer(levels[i], "both");
  }

  // Normalize coordinates into positive canvas space
  let minLeft = Infinity;
  let maxRight = -Infinity;
  for (const n of allItems.values()) {
    const cx = cxMap.get(n.id) || 0;
    const left = cx - n.w / 2;
    const right = cx + n.w / 2;
    if (left < minLeft) minLeft = left;
    if (right > maxRight) maxRight = right;
  }
  const shiftX = PAD_X - minLeft;
  const contentW = maxRight - minLeft;
  const canvasW = Math.max(920, contentW + PAD_X * 1.65);
  const extraCenterShift = Math.max(0, (canvasW - (contentW + PAD_X * 1.65)) / 2);

  const posMap = new Map();
  const rows = [];
  levels.forEach((lvl, rowIdx) => {
    const y = PAD_Y + rowIdx * ROW_STEP;
    rows.push({ level: lvl, y, cy: y + NODE_H / 2 });
    for (const n of layerMap.get(lvl)) {
      const cx = (cxMap.get(n.id) || 0) + shiftX + extraCenterShift;
      const cy = y + NODE_H / 2;
      posMap.set(n.id, {
        ...n,
        cx,
        cy,
        x: cx - n.w / 2,
        y: n.isDummy ? cy : y,
      });
    }
  });

  const canvasH = Math.max(500, PAD_Y * 2 + (levels.length - 1) * ROW_STEP + NODE_H);

  // Build smooth multi-segment calligraphic Bézier paths for every logical edge
  const buildSplinePath = (pts) => {
    if (pts.length < 2) return "";
    if (pts.length === 2) {
      const [p0, p1] = pts;
      const dy = p1.y - p0.y;
      const c = Math.max(36, dy * 0.48);
      return `M ${p0.x.toFixed(1)} ${p0.y.toFixed(1)} C ${p0.x.toFixed(1)} ${(p0.y + c).toFixed(1)}, ${p1.x.toFixed(1)} ${(p1.y - c).toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const dy = p1.y - p0.y;
      const c = Math.max(28, dy * 0.46);
      d += ` C ${p0.x.toFixed(1)} ${(p0.y + c).toFixed(1)}, ${p1.x.toFixed(1)} ${(p1.y - c).toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    return d;
  };

  const positionedEdges = edgeChains
    .map(({ edge, chain }) => {
      const pts = [];
      for (let i = 0; i < chain.length; i++) {
        const p = posMap.get(chain[i]);
        if (!p) return null;
        if (i === 0) pts.push({ x: p.cx, y: p.y + p.h });
        else if (i === chain.length - 1) pts.push({ x: p.cx, y: p.y });
        else pts.push({ x: p.cx, y: p.cy });
      }
      const startPt = pts[0];
      const endPt = pts[pts.length - 1];
      return {
        ...edge,
        d: buildSplinePath(pts),
        x1: startPt.x,
        y1: startPt.y,
        x2: endPt.x,
        y2: endPt.y,
      };
    })
    .filter(Boolean);

  const positionedNodes = Array.from(posMap.values()).filter((n) => !n.isDummy);
  const focusNode = posMap.get(graph.focus_id) || positionedNodes[0];

  let bMinX = Infinity,
    bMaxX = -Infinity,
    bMinY = Infinity,
    bMaxY = -Infinity;
  for (const n of positionedNodes) {
    if (n.x < bMinX) bMinX = n.x;
    if (n.x + n.w > bMaxX) bMaxX = n.x + n.w;
    if (n.y < bMinY) bMinY = n.y;
    if (n.y + n.h > bMaxY) bMaxY = n.y + n.h;
  }

  return {
    nodes: positionedNodes,
    edges: positionedEdges,
    rows,
    width: canvasW,
    height: canvasH,
    crossings: bestCross,
    focusPos: focusNode ? { x: focusNode.cx, y: focusNode.cy } : { x: canvasW / 2, y: canvasH / 2 },
    bounds: {
      minX: Number.isFinite(bMinX) ? bMinX : 0,
      maxX: Number.isFinite(bMaxX) ? bMaxX : canvasW,
      minY: Number.isFinite(bMinY) ? bMinY : 0,
      maxY: Number.isFinite(bMaxY) ? bMaxY : canvasH,
    },
  };
}

function generationLabel(level, mode = "scholar") {
  if (mode === "relation") {
    if (level === 0) return "Common Root";
    return `Gen +${level}`;
  }
  if (level === 0) return "Subject";
  if (level === -1) return "Advisor";
  if (level === -2) return "Grand-Advisor";
  if (level < -2) return `Gen ${level}`;
  if (level === 1) return "Students";
  return `Gen +${level}`;
}

/**
 * Interactive Kraft-Paper Family Tree SVG Canvas.
 * - Crossing-minimized Sugiyama DAG layout with smooth multi-segment calligraphic branches
 * - Full ancestor/descendant lineage path highlighting on hover
 * - Native non-passive single-finger touch pan & two-finger pinch zoom for mobile
 * - Supports both single-scholar pedigrees and two-scholar relative pedigrees (common root -> both subjects)
 */
export default function GenealogyGraph({
  graph,
  onSelectScholar,
  ancestorDepth,
  descendantDepth,
  onDepthChange,
  mode = "scholar",
  title = "Pedigree Scroll",
  subtitle = "",
  exportTitle = "",
  exportSubtitle = "",
  exportSlug = "",
  extraControls = null,
}) {
  const [transform, setTransform] = useState({ x: 0, y: 0, k: 1 });
  const [hoveredId, setHoveredId] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [exportingPng, setExportingPng] = useState(false);
  const containerRef = useRef(null);
  const svgRef = useRef(null);
  const transformRef = useRef(transform);
  transformRef.current = transform;

  const gestureRef = useRef({
    mode: null,
    startX: 0,
    startY: 0,
    tx: 0,
    ty: 0,
    moved: 0,
    tappedNodeId: null,
    pinchDist: 0,
    pinchK: 1,
    pinchMidX: 0,
    pinchMidY: 0,
  });

  const onSelectRef = useRef(onSelectScholar);
  onSelectRef.current = onSelectScholar;

  const layout = useMemo(() => computePedigreeLayout(graph), [graph]);

  // Precompute full ancestor & descendant reachability from hovered node for graceful lineage highlighting
  const highlightedSet = useMemo(() => {
    if (!hoveredId) return null;
    const up = new Map();
    const down = new Map();
    for (const e of layout.edges) {
      if (!up.has(e.target)) up.set(e.target, []);
      up.get(e.target).push(e.source);
      if (!down.has(e.source)) down.set(e.source, []);
      down.get(e.source).push(e.target);
    }
    const nodes = new Set([hoveredId]);
    const edgeKeys = new Set();

    // Walk ancestors
    const qUp = [hoveredId];
    while (qUp.length) {
      const cur = qUp.pop();
      for (const p of up.get(cur) || []) {
        edgeKeys.add(`${p}->${cur}`);
        if (!nodes.has(p)) {
          nodes.add(p);
          qUp.push(p);
        }
      }
    }
    // Walk descendants
    const qDown = [hoveredId];
    while (qDown.length) {
      const cur = qDown.pop();
      for (const c of down.get(cur) || []) {
        edgeKeys.add(`${cur}->${c}`);
        if (!nodes.has(c)) {
          nodes.add(c);
          qDown.push(c);
        }
      }
    }
    return { nodes, edgeKeys };
  }, [hoveredId, layout.edges]);

  const fitAll = () => {
    const el = containerRef.current;
    if (!el || !layout.bounds) return;
    const vw = el.clientWidth || 880;
    const vh = el.clientHeight || 540;
    const bw = Math.max(240, layout.bounds.maxX - layout.bounds.minX + 140);
    const bh = Math.max(160, layout.bounds.maxY - layout.bounds.minY + 90);
    const k = Math.max(0.11, Math.min(1.02, Math.min((vw - 36) / bw, (vh - 36) / bh)));
    const midX = (layout.bounds.minX + layout.bounds.maxX) / 2;
    const midY = (layout.bounds.minY + layout.bounds.maxY) / 2;
    setTransform({
      k,
      x: vw / 2 - midX * k,
      y: vh / 2 - midY * k,
    });
  };

  const centerOnFocus = () => {
    if (mode === "relation") {
      fitAll();
      return;
    }
    const el = containerRef.current;
    if (!el || !layout.focusPos) return;
    const vw = el.clientWidth || 880;
    const vh = el.clientHeight || 540;
    const isMobile = vw < 640;

    // If the entire tree already fits comfortably, show it framed cleanly; otherwise focus nicely on the subject
    const bw = Math.max(240, layout.bounds.maxX - layout.bounds.minX + 130);
    const bh = Math.max(160, layout.bounds.maxY - layout.bounds.minY + 90);
    const fitK = Math.min((vw - 32) / bw, (vh - 32) / bh);
    if (fitK >= (isMobile ? 0.56 : 0.72) && layout.nodes.length <= 28) {
      const k = Math.min(0.98, fitK);
      const midX = (layout.bounds.minX + layout.bounds.maxX) / 2;
      const midY = (layout.bounds.minY + layout.bounds.maxY) / 2;
      setTransform({
        k,
        x: vw / 2 - midX * k,
        y: vh / 2 - midY * k,
      });
      return;
    }

    const k = isMobile ? 0.74 : 0.9;
    setTransform({
      x: vw / 2 - layout.focusPos.x * k,
      y: vh * 0.58 - layout.focusPos.y * k,
      k,
    });
  };

  useEffect(() => {
    centerOnFocus();
  }, [layout, mode]);

  // Native non-passive touch & wheel listeners for buttery-smooth mobile drag & pinch zoom
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const getDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    const onTouchStart = (e) => {
      if (e.touches.length === 1) {
        const t = e.touches[0];
        const nodeEl = e.target.closest?.("[data-node-id]");
        gestureRef.current = {
          mode: "pan",
          startX: t.clientX,
          startY: t.clientY,
          tx: transformRef.current.x,
          ty: transformRef.current.y,
          moved: 0,
          tappedNodeId: nodeEl ? Number(nodeEl.getAttribute("data-node-id")) : null,
          pinchDist: 0,
          pinchK: transformRef.current.k,
          pinchMidX: 0,
          pinchMidY: 0,
        };
      } else if (e.touches.length === 2) {
        e.preventDefault();
        const [t1, t2] = [e.touches[0], e.touches[1]];
        const rect = el.getBoundingClientRect();
        gestureRef.current = {
          mode: "pinch",
          startX: 0,
          startY: 0,
          tx: transformRef.current.x,
          ty: transformRef.current.y,
          moved: 999,
          tappedNodeId: null,
          pinchDist: Math.max(10, getDist(t1, t2)),
          pinchK: transformRef.current.k,
          pinchMidX: (t1.clientX + t2.clientX) / 2 - rect.left,
          pinchMidY: (t1.clientY + t2.clientY) / 2 - rect.top,
        };
      }
    };

    const onTouchMove = (e) => {
      const g = gestureRef.current;
      if (g.mode === "pan" && e.touches.length === 1) {
        e.preventDefault();
        const t = e.touches[0];
        const dx = t.clientX - g.startX;
        const dy = t.clientY - g.startY;
        g.moved = Math.max(g.moved, Math.hypot(dx, dy));
        setTransform((prev) => ({ ...prev, x: g.tx + dx, y: g.ty + dy }));
      } else if (g.mode === "pinch" && e.touches.length === 2) {
        e.preventDefault();
        const [t1, t2] = [e.touches[0], e.touches[1]];
        const dist = getDist(t1, t2);
        const nextK = Math.max(0.11, Math.min(2.2, g.pinchK * (dist / g.pinchDist)));
        const scaleRatio = nextK / g.pinchK;
        setTransform({
          k: nextK,
          x: g.pinchMidX - (g.pinchMidX - g.tx) * scaleRatio,
          y: g.pinchMidY - (g.pinchMidY - g.ty) * scaleRatio,
        });
      }
    };

    const onTouchEnd = (e) => {
      const g = gestureRef.current;
      if (g.mode === "pan" && g.moved < 10 && g.tappedNodeId) {
        onSelectRef.current?.(g.tappedNodeId);
      }
      if (e.touches.length === 0) {
        g.mode = null;
      }
    };

    const onWheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 0.91;
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      setTransform((prev) => {
        const nextK = Math.max(0.11, Math.min(2.2, prev.k * factor));
        return {
          k: nextK,
          x: mx - ((mx - prev.x) * nextK) / prev.k,
          y: my - ((my - prev.y) * nextK) / prev.k,
        };
      });
    };

    el.addEventListener("touchstart", onTouchStart, { passive: false });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  const handleMouseDown = (e) => {
    const nodeEl = e.target.closest?.("[data-node-id]");
    gestureRef.current = {
      ...gestureRef.current,
      mode: "mouse",
      startX: e.clientX,
      startY: e.clientY,
      tx: transform.x,
      ty: transform.y,
      moved: 0,
      tappedNodeId: nodeEl ? Number(nodeEl.getAttribute("data-node-id")) : null,
    };
  };

  const handleMouseMove = (e) => {
    const g = gestureRef.current;
    if (g.mode !== "mouse") return;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    g.moved = Math.max(g.moved, Math.hypot(dx, dy));
    setTransform((prev) => ({ ...prev, x: g.tx + dx, y: g.ty + dy }));
  };

  const handleMouseUp = () => {
    const g = gestureRef.current;
    if (g.mode === "mouse" && g.moved < 6 && g.tappedNodeId) {
      onSelectScholar(g.tappedNodeId);
    }
    g.mode = null;
  };

  const buildExportPoster = () => {
    if (!svgRef.current || !layout.nodes.length) return null;

    const SVG_NS = "http://www.w3.org/2000/svg";
    const clone = svgRef.current.cloneNode(true);

    // Compute full uncropped bounding box of the ENTIRE pedigree (all generations + left labels + header room)
    const headerH = 122;
    const marginX = 64;
    const marginBottom = 64;
    const contentLeft = Math.min(guideLeft, layout.bounds.minX) - marginX;
    const contentRight = Math.max(guideRight, layout.bounds.maxX) + marginX;
    const contentTop = layout.bounds.minY - headerH;
    const contentBottom = layout.bounds.maxY + marginBottom;

    const exportW = Math.max(900, Math.ceil(contentRight - contentLeft));
    const exportH = Math.max(600, Math.ceil(contentBottom - contentTop));

    clone.setAttribute("xmlns", SVG_NS);
    clone.setAttribute("width", String(exportW));
    clone.setAttribute("height", String(exportH));
    clone.setAttribute("viewBox", `0 0 ${exportW} ${exportH}`);

    // Reset any hover dimming so the exported file is 100% crisp & full-contrast
    clone.querySelectorAll("[opacity]").forEach((el) => {
      const op = Number(el.getAttribute("opacity"));
      if (!Number.isNaN(op) && op < 0.5) {
        el.setAttribute("opacity", "1");
      }
    });

    // Replace interactive preview pan/zoom transform with full 1:1 uncropped pedigree coordinates
    const rootG = clone.querySelector("[data-pedigree-root]");
    if (rootG) {
      rootG.setAttribute("transform", `translate(${(-contentLeft).toFixed(1)}, ${(-contentTop).toFixed(1)})`);
    }

    // Add kraft-paper backdrop gradient & fiber grain into <defs>
    let defs = clone.querySelector("defs");
    if (!defs) {
      defs = document.createElementNS(SVG_NS, "defs");
      clone.insertBefore(defs, clone.firstChild);
    }

    const bgGrad = document.createElementNS(SVG_NS, "radialGradient");
    bgGrad.setAttribute("id", "export-kraft-bg");
    bgGrad.setAttribute("cx", "50%");
    bgGrad.setAttribute("cy", "45%");
    bgGrad.setAttribute("r", "70%");
    [
      ["0%", "#E7D1A9"],
      ["58%", "#D7B889"],
      ["100%", "#BE9761"],
    ].forEach(([offset, color]) => {
      const stop = document.createElementNS(SVG_NS, "stop");
      stop.setAttribute("offset", offset);
      stop.setAttribute("stop-color", color);
      bgGrad.appendChild(stop);
    });
    defs.appendChild(bgGrad);

    const grainFilter = document.createElementNS(SVG_NS, "filter");
    grainFilter.setAttribute("id", "export-kraft-grain");
    grainFilter.setAttribute("x", "0%");
    grainFilter.setAttribute("y", "0%");
    grainFilter.setAttribute("width", "100%");
    grainFilter.setAttribute("height", "100%");
    const turb = document.createElementNS(SVG_NS, "feTurbulence");
    turb.setAttribute("type", "fractalNoise");
    turb.setAttribute("baseFrequency", "0.72");
    turb.setAttribute("numOctaves", "4");
    turb.setAttribute("seed", "11");
    const cm = document.createElementNS(SVG_NS, "feColorMatrix");
    cm.setAttribute("type", "matrix");
    cm.setAttribute("values", "0.36 0 0 0 0.44  0.26 0 0 0 0.30  0.12 0 0 0 0.14  0 0 0 0.14 0");
    grainFilter.appendChild(turb);
    grainFilter.appendChild(cm);
    defs.appendChild(grainFilter);

    // Build kraft backdrop + double engraved frame + archival masthead title
    const backdrop = document.createElementNS(SVG_NS, "g");
    backdrop.setAttribute("id", "kraft-backdrop");

    const bgRect = document.createElementNS(SVG_NS, "rect");
    bgRect.setAttribute("x", "0");
    bgRect.setAttribute("y", "0");
    bgRect.setAttribute("width", String(exportW));
    bgRect.setAttribute("height", String(exportH));
    bgRect.setAttribute("fill", "url(#export-kraft-bg)");
    backdrop.appendChild(bgRect);

    const grainRect = document.createElementNS(SVG_NS, "rect");
    grainRect.setAttribute("x", "0");
    grainRect.setAttribute("y", "0");
    grainRect.setAttribute("width", String(exportW));
    grainRect.setAttribute("height", String(exportH));
    grainRect.setAttribute("filter", "url(#export-kraft-grain)");
    backdrop.appendChild(grainRect);

    // Outer & inner engraved archival frame
    [
      { inset: 16, sw: "1.6", op: "0.52" },
      { inset: 24, sw: "0.8", op: "0.32" },
    ].forEach(({ inset, sw, op }) => {
      const fr = document.createElementNS(SVG_NS, "rect");
      fr.setAttribute("x", String(inset));
      fr.setAttribute("y", String(inset));
      fr.setAttribute("width", String(exportW - inset * 2));
      fr.setAttribute("height", String(exportH - inset * 2));
      fr.setAttribute("fill", "none");
      fr.setAttribute("stroke", "#5C3D1E");
      fr.setAttribute("stroke-width", sw);
      fr.setAttribute("stroke-opacity", op);
      backdrop.appendChild(fr);
    });

    // Centered archival title header
    const focusNode = layout.nodes.find((n) => n.is_focus) || layout.nodes[0];
    const focusName = focusNode?.name || "Scholar";
    const titleEl = document.createElementNS(SVG_NS, "text");
    titleEl.setAttribute("x", String(exportW / 2));
    titleEl.setAttribute("y", "56");
    titleEl.setAttribute("text-anchor", "middle");
    titleEl.setAttribute("font-family", "Cinzel, Georgia, serif");
    titleEl.setAttribute("font-size", "20");
    titleEl.setAttribute("font-weight", "600");
    titleEl.setAttribute("letter-spacing", "0.14em");
    titleEl.setAttribute("fill", "#22160C");
    titleEl.textContent = (exportTitle || `ACADEMIC PEDIGREE OF ${focusName}`).toUpperCase();
    backdrop.appendChild(titleEl);

    const subEl = document.createElementNS(SVG_NS, "text");
    subEl.setAttribute("x", String(exportW / 2));
    subEl.setAttribute("y", "78");
    subEl.setAttribute("text-anchor", "middle");
    subEl.setAttribute("font-family", "EB Garamond, Georgia, serif");
    subEl.setAttribute("font-style", "italic");
    subEl.setAttribute("font-size", "13.5");
    subEl.setAttribute("fill", "#5C432B");
    subEl.textContent =
      exportSubtitle ||
      `${maxAncDepth} generations upward · ${layout.nodes.length} scholars · The Mathematics Genealogy`;
    backdrop.appendChild(subEl);

    const rule = document.createElementNS(SVG_NS, "line");
    rule.setAttribute("x1", String(Math.max(48, exportW / 2 - 240)));
    rule.setAttribute("x2", String(Math.min(exportW - 48, exportW / 2 + 240)));
    rule.setAttribute("y1", "90");
    rule.setAttribute("y2", "90");
    rule.setAttribute("stroke", "#6E4F30");
    rule.setAttribute("stroke-width", "0.9");
    rule.setAttribute("stroke-opacity", "0.45");
    backdrop.appendChild(rule);

    if (rootG) {
      clone.insertBefore(backdrop, rootG);
    } else {
      clone.appendChild(backdrop);
    }

    const slug = (exportSlug || focusName)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const filenameBase = exportSlug
      ? `pedigree-${slug}`
      : `pedigree-${slug || graph?.focus_id || "tree"}-${maxAncDepth}gen`;
    const svgString = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(clone);

    return { svgString, width: exportW, height: exportH, filenameBase };
  };

  const handleExportSvg = () => {
    const poster = buildExportPoster();
    if (!poster) return;
    const blob = new Blob([poster.svgString], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${poster.filenameBase}.svg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExportPng = () => {
    if (exportingPng) return;
    const poster = buildExportPoster();
    if (!poster) return;

    setExportingPng(true);
    const { svgString, width, height, filenameBase } = poster;

    // Target crisp 2x print DPI, automatically clamped to safe browser canvas limits
    const maxDim = 8192;
    const maxArea = 36000000;
    let scale = 2;
    if (width * scale > maxDim) scale = Math.min(scale, maxDim / width);
    if (height * scale > maxDim) scale = Math.min(scale, maxDim / height);
    if (width * height * scale * scale > maxArea) {
      scale = Math.min(scale, Math.sqrt(maxArea / (width * height)));
    }
    scale = Math.max(0.5, scale);

    const canvasW = Math.max(1, Math.round(width * scale));
    const canvasH = Math.max(1, Math.round(height * scale));

    const svgBlob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
    const svgUrl = URL.createObjectURL(svgBlob);
    const img = new Image();
    img.decoding = "async";

    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = canvasW;
        canvas.height = canvasH;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas 2D unavailable");

        // Solid warm kraft fallback before drawing SVG
        ctx.fillStyle = "#D7B889";
        ctx.fillRect(0, 0, canvasW, canvasH);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, 0, 0, canvasW, canvasH);

        canvas.toBlob(
          (pngBlob) => {
            URL.revokeObjectURL(svgUrl);
            if (pngBlob) {
              const pngUrl = URL.createObjectURL(pngBlob);
              const a = document.createElement("a");
              a.href = pngUrl;
              a.download = `${filenameBase}.png`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(pngUrl), 1500);
            }
            setExportingPng(false);
          },
          "image/png"
        );
      } catch {
        URL.revokeObjectURL(svgUrl);
        setExportingPng(false);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(svgUrl);
      setExportingPng(false);
    };

    img.src = svgUrl;
  };

  const getNodeTheme = (n) => {
    if (n.role === "common_root") {
      return {
        fill: "url(#cartouche-root)",
        stroke: "#5E3B0A",
        innerStroke: "rgba(255, 240, 194, 0.55)",
        accent: "#F3D382",
        divider: "rgba(255, 240, 194, 0.35)",
        text: "#FFF7E2",
        sub: "#F3DFB0",
      };
    }
    if (n.is_focus) {
      return {
        fill: "url(#cartouche-focus)",
        stroke: "#3D1010",
        innerStroke: "rgba(232, 198, 134, 0.58)",
        accent: "#D8B373",
        divider: "rgba(232, 198, 134, 0.32)",
        text: "#FBF2DF",
        sub: "#E6CFA6",
      };
    }
    if (n.verification_status === "verified_dissertation") {
      return {
        fill: "url(#cartouche-verified)",
        stroke: "#21523F",
        innerStroke: "rgba(33, 82, 63, 0.3)",
        accent: "#21523F",
        divider: "rgba(33, 82, 63, 0.22)",
        text: "#1E140B",
        sub: "#21523F",
      };
    }
    return {
      fill: "url(#cartouche-kraft)",
      stroke: "#6E4F30",
      innerStroke: "rgba(110, 79, 48, 0.28)",
      accent: "#8C622B",
      divider: "rgba(110, 79, 48, 0.2)",
      text: "#22160C",
      sub: "#5B422A",
    };
  };

  const truncate = (str, n) => (str && str.length > n ? str.slice(0, n - 1) + "…" : str || "");

  const guideLeft = Math.max(16, layout.bounds.minX - 96);
  const guideRight = layout.bounds.maxX + 54;

  const maxAncDepth = useMemo(() => {
    let m = 0;
    for (const r of layout.rows) {
      if (r.level < 0 && Math.abs(r.level) > m) m = Math.abs(r.level);
    }
    return m;
  }, [layout.rows]);

  return (
    <section className="tree-frame" aria-label="Academic Family Tree">
      <div className="tree-toolbar">
        <span className="tree-toolbar-title">
          {title}
          {subtitle ? (
            <span style={{ fontFamily: "var(--font-body)", fontStyle: "italic", textTransform: "none", letterSpacing: "0.02em", fontWeight: 400, marginLeft: 10, color: "var(--ink-muted)" }}>
              ({subtitle})
            </span>
          ) : (
            maxAncDepth > 0 && (
              <span style={{ fontFamily: "var(--font-body)", fontStyle: "italic", textTransform: "none", letterSpacing: "0.02em", fontWeight: 400, marginLeft: 10, color: "var(--ink-muted)" }}>
                ({maxAncDepth} {maxAncDepth === 1 ? "generation" : "generations"} upward · {layout.nodes.length} scholars)
              </span>
            )
          )}
        </span>
        <div className="tree-controls">
          {extraControls}
          {mode !== "relation" && onDepthChange && (
            <>
              <label style={{ fontSize: "0.82rem", color: "var(--ink-body)" }}>
                Ancestors{" "}
                <select
                  className="parchment-select"
                  style={{ padding: "3px 6px", fontSize: "0.82rem" }}
                  value={ancestorDepth}
                  onChange={(e) => onDepthChange(Number(e.target.value), descendantDepth)}
                >
                  <option value={4}>4</option>
                  <option value={8}>8</option>
                  <option value={12}>12</option>
                  <option value={20}>20</option>
                  <option value={99}>All (to root)</option>
                </select>
              </label>
              <label style={{ fontSize: "0.82rem", color: "var(--ink-body)" }}>
                Descendants{" "}
                <select
                  className="parchment-select"
                  style={{ padding: "3px 6px", fontSize: "0.82rem" }}
                  value={descendantDepth}
                  onChange={(e) => onDepthChange(ancestorDepth, Number(e.target.value))}
                >
                  {[1, 2, 3, 4].map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </label>
            </>
          )}
          <button
            className="btn btn-xs"
            onClick={() => setTransform((p) => ({ ...p, k: Math.min(2.2, p.k * 1.18) }))}
            aria-label="Zoom in"
          >
            +
          </button>
          <button
            className="btn btn-xs"
            onClick={() => setTransform((p) => ({ ...p, k: Math.max(0.11, p.k * 0.85) }))}
            aria-label="Zoom out"
          >
            −
          </button>
          {mode !== "relation" && (
            <button className="btn btn-xs" onClick={centerOnFocus}>
              Center
            </button>
          )}
          <button className="btn btn-xs" onClick={fitAll}>
            Fit All
          </button>
          <button
            className="btn btn-xs"
            onClick={() => setExpanded((v) => !v)}
            title="Toggle taller scroll view"
          >
            {expanded ? "Compact" : "Tall"}
          </button>
          <button
            className="btn btn-xs btn-seal"
            onClick={handleExportSvg}
            title="Download full uncropped vector SVG of the entire pedigree"
          >
            Save SVG
          </button>
          <button
            className="btn btn-xs btn-verdigris"
            onClick={handleExportPng}
            disabled={exportingPng}
            title="Download full high-resolution PNG image of the entire pedigree"
          >
            {exportingPng ? "Exporting…" : "Save PNG"}
          </button>
        </div>
      </div>

      <div
        ref={containerRef}
        className={`tree-viewport ${expanded ? "expanded" : ""}`}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
      >
        {layout.nodes.length === 0 ? (
          <div style={{ padding: 48, textAlign: "center", color: "var(--ink-muted)", fontStyle: "italic" }}>
            No recorded lineage connections yet.
          </div>
        ) : (
          <svg ref={svgRef} width="100%" height="100%" xmlns="http://www.w3.org/2000/svg">
            <defs>
              {/* Tactile warm paper shadow lifting cartouches off the kraft scroll */}
              <filter id="plaque-shadow" x="-12%" y="-14%" width="124%" height="136%">
                <feDropShadow dx="0" dy="3.5" stdDeviation="3.2" floodColor="#2C1A0B" floodOpacity="0.24" />
              </filter>
              <filter id="plaque-shadow-focus" x="-14%" y="-16%" width="128%" height="142%">
                <feDropShadow dx="0" dy="5" stdDeviation="4.5" floodColor="#241007" floodOpacity="0.36" />
              </filter>
              <linearGradient id="cartouche-root" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#8E5F1B" />
                <stop offset="100%" stopColor="#65400D" />
              </linearGradient>
              <linearGradient id="cartouche-focus" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#722323" />
                <stop offset="100%" stopColor="#4E1515" />
              </linearGradient>
              <linearGradient id="cartouche-verified" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#F5EAD2" />
                <stop offset="100%" stopColor="#E6D2AE" />
              </linearGradient>
              <linearGradient id="cartouche-kraft" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#F0E1C2" />
                <stop offset="100%" stopColor="#DEC59B" />
              </linearGradient>
              <linearGradient id="laureate-ribbon" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#F7E5B4" />
                <stop offset="100%" stopColor="#DFBC70" />
              </linearGradient>
            </defs>

            <g data-pedigree-root="true" transform={`translate(${transform.x}, ${transform.y}) scale(${transform.k})`}>
              {/* Faint archival generation rules & marginalia */}
              {layout.rows.map((row) => (
                <g key={`row-${row.level}`} pointerEvents="none">
                  <line
                    x1={guideLeft}
                    y1={row.cy}
                    x2={guideRight}
                    y2={row.cy}
                    stroke="#5C3D1E"
                    strokeOpacity={row.level === 0 ? 0.17 : 0.08}
                    strokeWidth={row.level === 0 ? 1 : 0.8}
                    strokeDasharray={row.level === 0 ? "4 4" : "2 5"}
                  />
                  <text
                    x={guideLeft}
                    y={row.cy - 6}
                    fontSize="9.5"
                    letterSpacing="0.14em"
                    fontFamily="Cinzel, Georgia, serif"
                    fill="#4E341A"
                    fillOpacity={row.level === 0 ? 0.72 : 0.48}
                    style={{ textTransform: "uppercase" }}
                  >
                    {generationLabel(row.level, mode)}
                  </text>
                </g>
              ))}

              {/* Smooth Crossing-Minimized Calligraphic Ink Branches */}
              {layout.edges.map((e, idx) => {
                const isVerified = e.source_type === "dissertation_verified";
                const isInPath = highlightedSet ? highlightedSet.edgeKeys.has(e.key) : false;
                const dimmed = Boolean(highlightedSet && !isInPath);
                const strokeColor = isInPath
                  ? "#641E1E"
                  : isVerified
                  ? "#21523F"
                  : "#684B2C";
                return (
                  <g key={`${e.key}-${idx}`}>
                    {/* Soft warm kraft-ink under-halo so crossing intersections read cleanly if any exist */}
                    <path
                      d={e.d}
                      fill="none"
                      stroke="#D9BC8E"
                      strokeWidth={isInPath ? 5.2 : 3.8}
                      strokeLinecap="round"
                      opacity={dimmed ? 0.15 : 0.72}
                    />
                    <path
                      d={e.d}
                      fill="none"
                      stroke={strokeColor}
                      strokeWidth={isInPath ? 2.4 : isVerified ? 1.85 : 1.4}
                      strokeLinecap="round"
                      opacity={dimmed ? 0.18 : 0.9}
                    />
                    {/* Delicate exit finial dot on advisor */}
                    <circle
                      cx={e.x1}
                      cy={e.y1}
                      r={2.1}
                      fill={strokeColor}
                      opacity={dimmed ? 0.18 : 0.85}
                    />
                    {/* Small engraved arrowhead / diamond terminal into student */}
                    <polygon
                      points={`${e.x2},${e.y2 - 0.5} ${e.x2 - 3.6},${e.y2 - 6.5} ${e.x2 + 3.6},${e.y2 - 6.5}`}
                      fill={strokeColor}
                      opacity={dimmed ? 0.18 : 0.92}
                    />
                  </g>
                );
              })}

              {/* Engraved Kraft Cartouche Scholar Plaques */}
              {layout.nodes.map((n) => {
                const st = getNodeTheme(n);
                const isHov = hoveredId === n.id;
                const isInPath = highlightedSet ? highlightedSet.nodes.has(n.id) : true;
                const dimmed = Boolean(highlightedSet && !isInPath);
                const isVerified = n.verification_status === "verified_dissertation";
                const isRoot = n.role === "common_root";
                const isDarkPlaque = n.is_focus || isRoot;
                const honors = n.honors || [];
                const hasHonors = honors.length > 0;
                const honorText = hasHonors
                  ? truncate(
                      honors
                        .slice(0, 2)
                        .map((h) => h.compact)
                        .join(" · "),
                      27
                    )
                  : "";

                return (
                  <g
                    key={n.id}
                    data-node-id={n.id}
                    transform={`translate(${n.x}, ${n.y})`}
                    style={{ cursor: "pointer", transition: "opacity 0.15s ease" }}
                    opacity={dimmed ? 0.34 : 1}
                    onMouseEnter={() => setHoveredId(n.id)}
                    onMouseLeave={() => setHoveredId(null)}
                  >
                    {/* Main paper cartouche with warm shadow */}
                    <rect
                      width={n.w}
                      height={n.h}
                      rx={3.5}
                      fill={st.fill}
                      stroke={isHov ? "#641E1E" : hasHonors && !isDarkPlaque ? "#8F6018" : st.stroke}
                      strokeWidth={isDarkPlaque || isHov ? 1.9 : hasHonors ? 1.45 : 1.15}
                      filter={isDarkPlaque ? "url(#plaque-shadow-focus)" : "url(#plaque-shadow)"}
                    />
                    {/* Top archival accent band for focus, common root, laureate & thesis-verified plaques */}
                    {(isDarkPlaque || isVerified || hasHonors) && (
                      <line
                        x1={8}
                        y1={4}
                        x2={n.w - 8}
                        y2={4}
                        stroke={hasHonors && !isDarkPlaque ? "#A3701E" : st.accent}
                        strokeWidth={isDarkPlaque ? 1.4 : 1.6}
                        strokeOpacity={isDarkPlaque ? 0.72 : 0.7}
                      />
                    )}
                    {/* Hairline engraved double border */}
                    <rect
                      x={4}
                      y={4}
                      width={n.w - 8}
                      height={n.h - 8}
                      rx={2}
                      fill="none"
                      stroke={hasHonors && !isDarkPlaque ? "rgba(143, 96, 24, 0.42)" : st.innerStroke}
                      strokeWidth={0.8}
                    />
                    {/* Subtle brass/sepia corner dots */}
                    <circle cx={8} cy={8} r={1.15} fill={hasHonors && !isDarkPlaque ? "#9C6919" : st.accent} opacity={0.7} />
                    <circle cx={n.w - 8} cy={8} r={1.15} fill={hasHonors && !isDarkPlaque ? "#9C6919" : st.accent} opacity={0.7} />
                    <circle cx={8} cy={n.h - 8} r={1.15} fill={hasHonors && !isDarkPlaque ? "#9C6919" : st.accent} opacity={0.7} />
                    <circle cx={n.w - 8} cy={n.h - 8} r={1.15} fill={hasHonors && !isDarkPlaque ? "#9C6919" : st.accent} opacity={0.7} />

                    {/* Focus / Common Root crown diamond flourish */}
                    {isDarkPlaque && (
                      <polygon
                        points={`${n.w / 2},-4.5 ${n.w / 2 + 4.5},0 ${n.w / 2},4.5 ${n.w / 2 - 4.5},0`}
                        fill={isRoot ? "#F7E5B4" : "#D8B373"}
                        stroke={isRoot ? "#5E3B0A" : "#4E1515"}
                        strokeWidth={0.9}
                      />
                    )}

                    {/* Verified official thesis seal glyph */}
                    {isVerified && !isDarkPlaque && (
                      <text
                        x={n.w - 13}
                        y={17}
                        textAnchor="middle"
                        fontSize="10"
                        fill="#21523F"
                      >
                        ✦
                      </text>
                    )}

                    {/* Scholar Name */}
                    <text
                      x={n.w / 2}
                      y={26}
                      textAnchor="middle"
                      fontSize="14.5"
                      fontWeight="700"
                      fontFamily="Cormorant Garamond, Georgia, serif"
                      fill={st.text}
                    >
                      {truncate(n.name, 26)}
                    </text>

                    {/* Delicate separator hairline */}
                    <line
                      x1={28}
                      y1={34}
                      x2={n.w - 28}
                      y2={34}
                      stroke={st.divider}
                      strokeWidth={0.75}
                    />

                    {/* University */}
                    <text
                      x={n.w / 2}
                      y={48}
                      textAnchor="middle"
                      fontSize="11"
                      fontStyle="italic"
                      fontFamily="EB Garamond, Georgia, serif"
                      fill={st.sub}
                    >
                      {truncate(n.university || "Institution unrecorded", 30)}
                    </text>

                    {/* Year & student count */}
                    <text
                      x={n.w / 2}
                      y={61.5}
                      textAnchor="middle"
                      fontSize="10"
                      fontFamily="EB Garamond, Georgia, serif"
                      fill={st.sub}
                      opacity={0.9}
                    >
                      {n.year ? n.year : "—"}
                      {n.student_count > 0
                        ? ` · ${n.student_count.toLocaleString()} ${n.student_count === 1 ? "student" : "students"}`
                        : ""}
                    </text>

                    {/* Engraved antique-gold major prize laurel ribbon (Fields / Abel / Turing / Wolf / Nobel) */}
                    {hasHonors && (
                      <g>
                        <rect
                          x={14}
                          y={68}
                          width={n.w - 28}
                          height={16.5}
                          rx={2}
                          fill="url(#laureate-ribbon)"
                          stroke={isDarkPlaque ? "#F3D382" : "#8F6018"}
                          strokeWidth={0.8}
                        />
                        <text
                          x={n.w / 2}
                          y={79.5}
                          textAnchor="middle"
                          fontSize="9.6"
                          fontWeight="700"
                          fontFamily="EB Garamond, Georgia, serif"
                          letterSpacing="0.03em"
                          fill="#4F2D06"
                        >
                          ⚜ {honorText}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        )}
      </div>

      <div className="tree-legend-bar">
        <div className="legend-items">
          {mode === "relation" && (
            <span>
              <span className="legend-swatch" style={{ background: "#7C5214" }} />
              Common Root (LCA)
            </span>
          )}
          <span>
            <span className="legend-swatch" style={{ background: "#641E1E" }} />
            {mode === "relation" ? "Compared Scholars" : "Selected Scholar"}
          </span>
          <span>
            <span className="legend-swatch" style={{ background: "#21523F" }} />
            ✦ Official Thesis Verified
          </span>
          <span>
            <span className="legend-swatch" style={{ background: "#C49234", border: "1px solid #7B4E12" }} />
            ⚜ Major Prize Laureate
          </span>
          <span>
            <span className="legend-swatch" style={{ background: "#6E4F30" }} />
            Historical Record
          </span>
        </div>
        <span style={{ fontStyle: "italic" }}>
          Drag to pan · Pinch or scroll to zoom · Hover to trace lineage · Tap any name
        </span>
      </div>
    </section>
  );
}
