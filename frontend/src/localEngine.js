/**
 * High-Performance Client-Side Genealogy Engine (v2 Columnar + Typed-Array CSR).
 * Handles 265,000+ scholars and 290,000+ advisor-student edges instantaneously
 * on both mobile Safari and desktop browsers using native gzip DecompressionStream
 * and Int32Array CSR adjacency graphs.
 */

import { HONORS_BY_MGP, HONORS_BY_NAME } from "./data/honors.js";

const LS_SUBMISSIONS_KEY = "mathlineage_local_submissions_v2";
const LS_ADDED_KEY = "mathlineage_local_added_v2";
export const GITHUB_REPO_URL = "https://github.com/zlyfunction/math-lineage";

const FEATURED_TARGETS = [
  // Author
  { name: "leyi zhu", group: "author" },
  // Great historical mathematicians
  { mgp: "18231", name: "carl friedrich gauss", group: "greats" },
  { mgp: "38586", name: "leonhard euler", group: "greats" },
  { mgp: "7298", name: "david hilbert", group: "greats" },
  { mgp: "6967", name: "emmy noether", group: "greats" },
  { mgp: "34227", name: "henri poincare", group: "greats" },
  // 2026 Fields Medalists (ICM Philadelphia)
  { mgp: "263482", name: "hong wang", group: "fields" },
  { mgp: "212291", name: "yu deng", group: "fields" },
  { mgp: "196713", name: "john pardon", group: "fields" },
  { mgp: "184290", name: "jacob tsimerman", group: "fields" },
  // 2022 Fields Medalists & iconic modern laureates
  { mgp: "201884", name: "maryna viazovska", group: "fields" },
  { mgp: "185855", name: "june huh", group: "fields" },
  { mgp: "178890", name: "james maynard", group: "fields" },
  { mgp: "168435", name: "hugo duminil copin", group: "fields" },
  { mgp: "43967", name: "terence tao", group: "fields" },
  { mgp: "70976", name: "pat hanrahan", group: "laureates" },
];

const HONOR_PRESTIGE = {
  Fields: 0,
  Abel: 1,
  Turing: 2,
  Abacus: 3,
  Wolf: 4,
  "Nobel Physics": 5,
  "Nobel Econ": 6,
};

function formatHonorTuples(list) {
  if (!list || list.length === 0) return [];
  return list.map(([title, shortLabel, year]) => ({
    title,
    short: shortLabel,
    year: year || null,
    label: year ? `${title} (${year})` : title,
    compact: year ? `${shortLabel} ${year}` : shortLabel,
  }));
}

let _storePromise = null;
let _store = null;

function stripAccents(str) {
  return (str || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

function cleanPersonName(raw) {
  if (!raw) return "";
  let s = String(raw).trim().replace(/[\s.;:]+$/, "");
  s = s.replace(/,?\s*\b\d{4}\s*-\s*(\d{4})?\b/g, "");
  s = s.replace(/\([^)]*\)/g, "");
  s = s.replace(/\s+/g, " ").replace(/^[\s,.;:]+|[\s,.;:]+$/g, "");
  if (s.includes(",")) {
    const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length === 2) s = `${parts[1]} ${parts[0]}`;
  }
  return s.replace(/^(prof\.?|professor|dr\.?)\s+/i, "").trim();
}

function normalizeKey(name) {
  return stripAccents(cleanPersonName(name))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function readLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLS(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

async function fetchGzipJson(url) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to fetch ${url} (HTTP ${resp.status})`);
  const buf = await resp.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (isGzip) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser does not support DecompressionStream for compressed genealogy data.");
    }
    const ds = new DecompressionStream("gzip");
    const stream = new Response(buf).body.pipeThrough(ds);
    return await new Response(stream).json();
  }
  return JSON.parse(new TextDecoder("utf-8").decode(bytes));
}

function flagToStatus(flag) {
  if (flag === 1) return "verified_dissertation";
  if (flag === 2) return "historical_wikidata";
  return "advisor_inferred";
}

function edgeTypeToStr(t) {
  if (t === 1) return "dissertation_verified";
  if (t === 2) return "mgp_official";
  return "wikidata_p184";
}

/** Build CSR typed-array adjacency lists for O(1) neighbor iteration across 265K+ nodes. */
function buildCSRStore(core, edges, theses) {
  const localAdded = readLS(LS_ADDED_KEY, { scholars: [], edges: [], theses: {} });

  // Clone base arrays lightly if local additions exist
  const u = core.u.slice();
  const n = core.n.slice();
  const m = core.m.slice();
  const ui = core.ui.slice();
  const y = core.y.slice();
  const f = core.f.slice();

  const aArr = edges.a.slice();
  const sArr = edges.s.slice();
  const tArr = edges.t.slice();
  const isV3Theses = theses && theses.v === 3 && theses.d;
  const repoList = isV3Theses ? theses.r : ["MGP", "HAL/TEL", "theses.fr", "DataCite", "MIT DSpace", "NYU Courant"];
  const rawThesesDict = isV3Theses ? theses.d : theses || {};
  const thesesMap = { ...rawThesesDict, ...(localAdded.theses || {}) };

  const uIndex = new Map();
  for (let i = 0; i < u.length; i++) uIndex.set(u[i], i);

  for (const ls of localAdded.scholars || []) {
    let uid = -1;
    if (ls.university) {
      uid = uIndex.has(ls.university) ? uIndex.get(ls.university) : u.push(ls.university) - 1;
      uIndex.set(ls.university, uid);
    }
    n.push(ls.name);
    m.push(ls.mgp || "");
    ui.push(uid);
    y.push(ls.year || 0);
    f.push(ls.flag ?? 1);
  }
  for (const le of localAdded.edges || []) {
    aArr.push(le.a);
    sArr.push(le.s);
    tArr.push(le.t ?? 1);
  }

  const N = n.length;
  const E = aArr.length;

  // Lowercase ASCII name array for fast substring search across 440K+ names
  const lowerN = new Array(N);
  const lowerU = u.map((x) => stripAccents(x).toLowerCase());
  for (let i = 0; i < N; i++) {
    lowerN[i] = stripAccents(n[i]).toLowerCase();
  }

  // CSR: advisor -> students
  const stuDeg = new Int32Array(N);
  const advDeg = new Int32Array(N);
  for (let i = 0; i < E; i++) {
    const ai = aArr[i];
    const si = sArr[i];
    if (ai >= 0 && ai < N && si >= 0 && si < N) {
      stuDeg[ai]++;
      advDeg[si]++;
    }
  }

  const stuOff = new Int32Array(N + 1);
  const advOff = new Int32Array(N + 1);
  for (let i = 0; i < N; i++) {
    stuOff[i + 1] = stuOff[i] + stuDeg[i];
    advOff[i + 1] = advOff[i] + advDeg[i];
  }

  const stuData = new Int32Array(E);
  const stuType = new Uint8Array(E);
  const advData = new Int32Array(E);
  const advType = new Uint8Array(E);

  const stuCursor = stuOff.slice(0, N);
  const advCursor = advOff.slice(0, N);

  for (let i = 0; i < E; i++) {
    const ai = aArr[i];
    const si = sArr[i];
    const ty = tArr[i] || 0;
    if (ai >= 0 && ai < N && si >= 0 && si < N) {
      const p1 = stuCursor[ai]++;
      stuData[p1] = si;
      stuType[p1] = ty;

      const p2 = advCursor[si]++;
      advData[p2] = ai;
      advType[p2] = ty;
    }
  }

  const _thesesLower = new Map();
  for (const [k, th] of Object.entries(thesesMap)) {
    const title = Array.isArray(th) ? th[0] : th?.t;
    if (title) _thesesLower.set(Number(k), stripAccents(title).toLowerCase());
  }

  // Two-pass major prize indexing (Fields, Abel, Turing, Abacus, Wolf, Nobel):
  // Pass 1: exact MGP ID match (100% disambiguated).
  // Pass 2: unique best-match name fallback ONLY for laureates not already claimed by Pass 1.
  const _honorsMap = new Map();
  const _honorsLower = new Map();
  const mgpToIdx = new Map();
  const claimedNames = new Set();
  const nameCandidates = new Map();

  for (let i = 0; i < N; i++) {
    const mid = m[i];
    if (mid) {
      mgpToIdx.set(mid, i);
      const tuples = HONORS_BY_MGP[mid];
      if (tuples) {
        const formatted = formatHonorTuples(tuples);
        _honorsMap.set(i, formatted);
        _honorsLower.set(i, formatted.map((h) => `${h.title} ${h.short} ${h.year || ""}`).join(" ").toLowerCase());
        claimedNames.add(normalizeKey(n[i]));
        continue;
      }
    }
    const nk = normalizeKey(n[i]);
    if (nk && HONORS_BY_NAME[nk]) {
      const prev = nameCandidates.get(nk);
      const score = stuDeg[i] * 10 + advDeg[i] * 3 + (f[i] === 1 ? 5 : 0) + (y[i] > 0 ? 1 : 0);
      if (!prev || score > prev.score) {
        nameCandidates.set(nk, { idx: i, score });
      }
    }
  }

  for (const [nk, best] of nameCandidates.entries()) {
    if (claimedNames.has(nk) || _honorsMap.has(best.idx)) continue;
    const formatted = formatHonorTuples(HONORS_BY_NAME[nk]);
    _honorsMap.set(best.idx, formatted);
    _honorsLower.set(best.idx, formatted.map((h) => `${h.title} ${h.short} ${h.year || ""}`).join(" ").toLowerCase());
  }

  // Sorted laureate index: Fields -> Abel -> Turing -> Abacus -> Wolf -> Nobel, newest year first
  const _laureateIndices = Array.from(_honorsMap.keys());
  _laureateIndices.sort((a, b) => {
    const ha = _honorsMap.get(a);
    const hb = _honorsMap.get(b);
    const pa = Math.min(...ha.map((h) => HONOR_PRESTIGE[h.short] ?? 9));
    const pb = Math.min(...hb.map((h) => HONOR_PRESTIGE[h.short] ?? 9));
    if (pa !== pb) return pa - pb;
    const ya = Math.max(...ha.map((h) => h.year || 0));
    const yb = Math.max(...hb.map((h) => h.year || 0));
    if (ya !== yb) return yb - ya;
    return stuDeg[b] - stuDeg[a] || n[a].localeCompare(n[b]);
  });

  // Curated homepage featured scholars (author + great mathematicians + recent 2026/2022 Fields Medalists)
  const featuredMeta = [];
  const featuredSeen = new Set();
  for (const target of FEATURED_TARGETS) {
    let foundIdx = -1;
    if (target.mgp && mgpToIdx.has(target.mgp)) {
      foundIdx = mgpToIdx.get(target.mgp);
    }
    if (foundIdx < 0 && target.name) {
      let bestScore = -1;
      for (let i = 0; i < N; i++) {
        if (lowerN[i] === target.name || normalizeKey(n[i]) === target.name) {
          const sc = stuDeg[i] * 10 + (f[i] === 1 ? 50 : 0) + (m[i] ? 20 : 0);
          if (sc > bestScore) {
            bestScore = sc;
            foundIdx = i;
          }
        }
      }
    }
    if (foundIdx >= 0 && !featuredSeen.has(foundIdx)) {
      featuredSeen.add(foundIdx);
      featuredMeta.push({ idx: foundIdx, group: target.group });
    }
  }
  const feat = featuredMeta.length > 0 ? featuredMeta.map((x) => x.idx) : core.feat || [];

  return {
    N,
    E,
    u,
    lowerU,
    n,
    lowerN,
    m,
    ui,
    y,
    f,
    feat,
    featuredMeta,
    stats: {
      ...(core.stats || {}),
      total_scholars: N,
      total_edges: E,
      total_laureates: _laureateIndices.length,
    },
    repoList,
    theses: thesesMap,
    _thesesLower,
    _honorsMap,
    _honorsLower,
    _laureateIndices,
    stuDeg,
    advDeg,
    stuOff,
    stuData,
    stuType,
    advOff,
    advData,
    advType,
    _visStamp: new Int32Array(N),
    _visGen: 0,
    _bfsQueue: new Int32Array(N),
    _descCache: new Map(),
  };
}

function decodeThesis(st, idx) {
  const raw = st.theses[idx];
  if (!raw) return null;
  if (!Array.isArray(raw)) return raw;
  const [title, rIdx, rid, customUrl, customPdf, doi, flags] = raw;
  const repo = st.repoList[rIdx] || "MGP";
  let url = customUrl || "";
  let pdf = customPdf || "";
  if (!url && rid) {
    if (repo === "HAL/TEL") url = `https://theses.hal.science/${rid}`;
    else if (repo === "UC eScholarship") url = `https://escholarship.org/uc/item/${rid}`;
    else if (repo === "Stanford SDR") url = `https://purl.stanford.edu/${rid}`;
    else if (repo === "theses.fr") url = `https://theses.fr/${rid}`;
    else if (repo === "DataCite") url = `https://doi.org/${rid}`;
    else if (repo === "EPFL Infoscience") url = `https://infoscience.epfl.ch/entities/publication/${rid}`;
    else if (
      repo === "MIT DSpace" ||
      repo === "Cornell eCommons" ||
      repo === "Georgia Tech" ||
      repo === "Virginia Tech" ||
      repo === "DukeSpace"
    ) {
      url = `https://hdl.handle.net/${rid}`;
    } else if (repo === "MGP") {
      url = `https://www.genealogy.math.ndsu.nodak.edu/id.php?id=${rid}`;
    }
  }
  if (pdf === "1" && rid) {
    if (repo === "HAL/TEL") pdf = `https://theses.hal.science/${rid}/document`;
    else if (repo === "UC eScholarship") pdf = `https://escholarship.org/content/qt${rid}/qt${rid}.pdf`;
  }
  return {
    t: title || "",
    r: repo,
    id: rid || "",
    url,
    pdf,
    doi: doi || "",
    verified: Boolean((flags || 0) & 1),
  };
}

export async function ensureLocalStore(forceReload = false) {
  if (_store && !forceReload) return _store;
  if (!_storePromise || forceReload) {
    _storePromise = Promise.all([
      fetchGzipJson("./data/core.json.gz"),
      fetchGzipJson("./data/edges.json.gz"),
      fetchGzipJson("./data/theses.json.gz"),
    ]).then(([core, edges, theses]) => {
      _store = buildCSRStore(core, edges, theses);
      return _store;
    });
  }
  return _storePromise;
}

function scholarSummary(st, idx) {
  const th = decodeThesis(st, idx);
  const univ = st.ui[idx] >= 0 ? st.u[st.ui[idx]] : "";
  const advisors = [];
  const aStart = st.advOff[idx];
  const aEnd = st.advOff[idx + 1];
  for (let p = aStart; p < aEnd; p++) {
    const ai = st.advData[p];
    advisors.push({ id: ai + 1, name: st.n[ai] });
  }
  return {
    id: idx + 1, // 1-based public ID
    name: st.n[idx],
    degree: "Ph.D.",
    university: univ,
    country: "",
    year: st.y[idx] || null,
    thesis_title: th?.t || "",
    mgp_id: st.m[idx] || null,
    verification_status: flagToStatus(st.f[idx]),
    direct_students: st.stuDeg[idx],
    advisor_count: st.advDeg[idx],
    advisors,
    honors: st._honorsMap.get(idx) || [],
    source_repo: th?.verified ? th.r : null,
    dissertation_url: th?.verified ? th.url : null,
    pdf_url: th?.verified ? th.pdf : null,
    doi: th?.doi || null,
  };
}

function countTotalDescendants(st, startIdx) {
  const direct = st.stuDeg[startIdx];
  if (direct === 0) return [0, 0];
  if (st._descCache.has(startIdx)) return [direct, st._descCache.get(startIdx)];

  st._visGen += 1;
  const gen = st._visGen;
  const stamp = st._visStamp;
  const queue = st._bfsQueue;
  let head = 0;
  let tail = 0;
  stamp[startIdx] = gen;
  queue[tail++] = startIdx;
  let total = 0;

  while (head < tail) {
    const cur = queue[head++];
    const s0 = st.stuOff[cur];
    const s1 = st.stuOff[cur + 1];
    for (let p = s0; p < s1; p++) {
      const nxt = st.stuData[p];
      if (stamp[nxt] !== gen) {
        stamp[nxt] = gen;
        total++;
        queue[tail++] = nxt;
      }
    }
  }
  st._descCache.set(startIdx, total);
  return [direct, total];
}

function findMatchingIdx(st, rawName) {
  const nk = normalizeKey(rawName);
  if (!nk) return -1;
  for (let i = 0; i < st.N; i++) {
    if (st.lowerN[i] === nk) return i;
  }
  const toks = nk.split(" ");
  if (toks.length === 2) {
    const pre = `${toks[0]} `;
    const suf = ` ${toks[1]}`;
    for (let i = 0; i < st.N; i++) {
      const ln = st.lowerN[i];
      if (ln.startsWith(pre) && ln.endsWith(suf)) {
        const mid = ln.slice(pre.length, ln.length - suf.length).replace(/\./g, "").trim();
        if (mid.length === 1) return i;
      }
    }
  }
  return -1;
}

export const localEngine = {
  async getStats() {
    const st = await ensureLocalStore();
    const subs = readLS(LS_SUBMISSIONS_KEY, []);
    const featured = (st.featuredMeta?.length > 0
      ? st.featuredMeta.map(({ idx, group }) => ({ ...scholarSummary(st, idx), featured_group: group }))
      : st.feat.map((idx) => ({ ...scholarSummary(st, idx), featured_group: "greats" })));
    return {
      ...st.stats,
      pending_submissions: subs.filter((s) => s.status === "pending").length,
      featured_scholars: featured,
    };
  },

  async searchScholars(params = {}) {
    const st = await ensureLocalStore();
    const q = (params.q || "").trim();
    const status = params.status || "all";
    const repo = params.repo || "all";
    const page = Math.max(1, Number(params.page || 1));
    const pageSize = Math.max(1, Number(params.page_size || 20));

    const laureatesOnly = status === "laureates";
    const statusFlag = status === "verified_dissertation" ? 1 : status === "historical_wikidata" ? 2 : -1;
    const qNorm = stripAccents(q).toLowerCase();
    const tokens = qNorm ? qNorm.split(/\s+/).filter(Boolean) : [];
    const isNumericMGP = /^\d+$/.test(q);

    // Fast path when no query and no repo filter: supports full pagination across all 586,000+ scholars
    if (!q && repo === "all") {
      const start = (page - 1) * pageSize;
      const end = start + pageSize;

      if (laureatesOnly) {
        return {
          total: st._laureateIndices.length,
          page,
          page_size: pageSize,
          items: st._laureateIndices.slice(start, end).map((idx) => scholarSummary(st, idx)),
        };
      }

      if (statusFlag === 1) {
        const verified = [];
        for (let i = 0; i < st.N; i++) {
          if (st.f[i] === 1) verified.push(i);
        }
        verified.sort((a, b) => (st.y[b] || 0) - (st.y[a] || 0) || st.n[a].localeCompare(st.n[b]));
        return {
          total: verified.length,
          page,
          page_size: pageSize,
          items: verified.slice(start, end).map((idx) => scholarSummary(st, idx)),
        };
      }

      if (statusFlag === 2) {
        const items = [];
        let seen = 0;
        for (let i = 0; i < st.N; i++) {
          if (st.f[i] !== 2) continue;
          if (seen >= start && seen < end) items.push(scholarSummary(st, i));
          seen++;
        }
        return { total: seen, page, page_size: pageSize, items };
      }

      // Default 'all' browse: curated featured landmarks first, then all scholars in out-degree descending order
      const featSet = new Set(st.feat);
      const items = [];
      let cursor = 0;
      for (const fi of st.feat) {
        if (cursor >= start && cursor < end) items.push(scholarSummary(st, fi));
        cursor++;
      }
      if (items.length < pageSize) {
        for (let i = 0; i < st.N; i++) {
          if (featSet.has(i)) continue;
          if (cursor >= start && cursor < end) {
            items.push(scholarSummary(st, i));
            if (items.length >= pageSize) break;
          }
          cursor++;
        }
      }
      return { total: st.N, page, page_size: pageSize, items };
    }

    // Scored scan across all scholars (~12ms hot loop)
    const scored = [];
    const t0 = tokens[0] || "";
    const thesesLower = st._thesesLower;
    const honorsLower = st._honorsLower;
    for (let i = 0; i < st.N; i++) {
      if (laureatesOnly && !st._honorsMap.has(i)) continue;
      if (statusFlag !== -1 && st.f[i] !== statusFlag) continue;

      if (repo !== "all") {
        const th = decodeThesis(st, i);
        if (!th || !th.verified || th.r !== repo) continue;
      }

      if (tokens.length === 0) {
        scored.push([i, st.y[i] || 0]);
        continue;
      }

      if (isNumericMGP && st.m[i] === q) {
        scored.push([i, 1000000]);
        continue;
      }

      const ln = st.lowerN[i];
      const hStr = honorsLower.get(i) || "";
      let score = 0;
      if (ln === qNorm) {
        score = 100000 + st.stuDeg[i] * 100;
      } else if (ln.endsWith(` ${qNorm}`)) {
        score = 65000 + st.stuDeg[i] * 80;
      } else if (ln.startsWith(`${qNorm} `)) {
        score = 52000 + st.stuDeg[i] * 50;
      } else if (ln.startsWith(qNorm)) {
        score = 45000 + st.stuDeg[i] * 20;
      } else if (ln.includes(qNorm)) {
        score = 20000 + st.stuDeg[i] * 20;
      } else if (hStr && hStr.includes(qNorm)) {
        // Direct match on major award name (e.g. "fields medal", "turing award", "abel prize", "fields 2026")
        const honors = st._honorsMap.get(i);
        const latestYr = honors ? Math.max(...honors.map((h) => h.year || 0)) : 0;
        score = 30000 + latestYr * 10 + st.stuDeg[i] * 5;
      } else {
        // Fast reject: first token MUST appear in name, university, thesis title, or major honor
        const uIdx = st.ui[i];
        const uStr = uIdx >= 0 ? st.lowerU[uIdx] : "";
        const tStr = thesesLower.get(i) || "";
        if (!ln.includes(t0) && !uStr.includes(t0) && (!tStr || !tStr.includes(t0)) && (!hStr || !hStr.includes(t0))) {
          continue;
        }
        let allInName = true;
        let matchedHonor = false;
        let ok = true;
        for (let t = 0; t < tokens.length; t++) {
          const tok = tokens[t];
          const inName = ln.includes(tok);
          if (!inName) {
            allInName = false;
            const inHonor = Boolean(hStr && hStr.includes(tok));
            if (inHonor) matchedHonor = true;
            if (!inHonor && !uStr.includes(tok) && (!tStr || !tStr.includes(tok))) {
              ok = false;
              break;
            }
          }
        }
        if (!ok) continue;
        score = allInName
          ? 12000 + st.stuDeg[i] * 20
          : matchedHonor
          ? 24000 + st.stuDeg[i] * 10
          : (st.f[i] === 1 ? 2000 : 500) + st.stuDeg[i] * 10;
      }
      if (st.f[i] === 1) score += 200;
      if (hStr) score += 2500;
      scored.push([i, score]);
    }

    scored.sort((a, b) => b[1] - a[1]);
    const total = scored.length;
    const start = (page - 1) * pageSize;
    return {
      total,
      page,
      page_size: pageSize,
      items: scored.slice(start, start + pageSize).map(([idx]) => scholarSummary(st, idx)),
    };
  },

  async autocomplete(q) {
    const res = await this.searchScholars({ q, page: 1, page_size: 8 });
    return res.items;
  },

  async getScholar(id) {
    const st = await ensureLocalStore();
    const idx = Number(id) - 1;
    if (idx < 0 || idx >= st.N) throw new Error("Scholar not found");

    const th = decodeThesis(st, idx);
    const univ = st.ui[idx] >= 0 ? st.u[st.ui[idx]] : "";
    const mscFull = th?.msc || "";
    const mscParts = mscFull ? mscFull.split(/\s*[—–-]\s*/) : [];

    const scholar = {
      id: idx + 1,
      name: st.n[idx],
      degree: "Ph.D.",
      university: univ,
      country: "",
      year: st.y[idx] || null,
      thesis_title: th?.t || "",
      msc_code: mscParts[0] || "",
      msc_label: mscParts[1] || "",
      mgp_id: st.m[idx] || null,
      orcid: null,
      verification_status: flagToStatus(st.f[idx]),
      honors: st._honorsMap.get(idx) || [],
    };

    const dissertations =
      th && th.verified
        ? [
            {
              id: idx + 1,
              scholar_id: idx + 1,
              title: th.t,
              title_en: th.te || "",
              author_raw: st.n[idx],
              advisors_raw: th.advs || [],
              institution: th.inst || univ,
              year: th.yr || scholar.year,
              source_repo: th.r,
              source_record_id: th.id,
              doi: th.doi || "",
              landing_url: th.url,
              pdf_url: th.pdf || "",
              raw_metadata: th,
            },
          ]
        : [];

    const advisors = [];
    for (let p = st.advOff[idx]; p < st.advOff[idx + 1]; p++) {
      const ai = st.advData[p];
      advisors.push({
        id: ai + 1,
        name: st.n[ai],
        university: st.ui[ai] >= 0 ? st.u[st.ui[ai]] : "",
        year: st.y[ai] || null,
        mgp_id: st.m[ai] || null,
        verification_status: flagToStatus(st.f[ai]),
        source_type: edgeTypeToStr(st.advType[p]),
        honors: st._honorsMap.get(ai) || [],
      });
    }

    const students = [];
    const sStart = st.stuOff[idx];
    const sEnd = st.stuOff[idx + 1];
    // Cap student table rendering at 120 for super-hubs while showing accurate total counts
    const limitEnd = Math.min(sEnd, sStart + 120);
    for (let p = sStart; p < limitEnd; p++) {
      const si = st.stuData[p];
      const sth = decodeThesis(st, si);
      const [dCnt, totDesc] = countTotalDescendants(st, si);
      students.push({
        id: si + 1,
        name: st.n[si],
        university: st.ui[si] >= 0 ? st.u[st.ui[si]] : "",
        year: st.y[si] || null,
        thesis_title: sth?.t || "",
        verification_status: flagToStatus(st.f[si]),
        source_type: edgeTypeToStr(st.stuType[p]),
        direct_students: dCnt,
        total_descendants: totDesc,
        dissertation_url: sth?.verified ? sth.url : null,
        source_repo: sth?.verified ? sth.r : null,
        honors: st._honorsMap.get(si) || [],
      });
    }
    students.sort((a, b) => (b.year || 0) - (a.year || 0) || a.name.localeCompare(b.name));

    const [direct_students_count, total_descendants_count] = countTotalDescendants(st, idx);

    return {
      scholar,
      dissertations,
      advisors,
      students,
      direct_students_count,
      total_descendants_count,
    };
  },

  async getLineage(id, ancestorDepth = 99, descendantDepth = 2) {
    const st = await ensureLocalStore();
    const focusIdx = Number(id) - 1;
    if (focusIdx < 0 || focusIdx >= st.N) throw new Error("Scholar not found");

    const unlimitedAncestors = ancestorDepth >= 50;
    const maxAncNodes = unlimitedAncestors ? 450 : 220;
    const maxDescNodes = 90;
    const levels = new Map([[focusIdx, 0]]);
    const edgeKeys = new Set();
    const edges = [];

    // Upward BFS (ancestors all the way to earliest root!)
    const qUp = [[focusIdx, 0]];
    let hUp = 0;
    let ancCount = 0;
    while (hUp < qUp.length) {
      const [cur, lvl] = qUp[hUp++];
      if (!unlimitedAncestors && Math.abs(lvl) >= ancestorDepth) continue;
      for (let p = st.advOff[cur]; p < st.advOff[cur + 1]; p++) {
        const ai = st.advData[p];
        if (!levels.has(ai)) {
          if (ancCount >= maxAncNodes) continue;
          levels.set(ai, lvl - 1);
          ancCount++;
          qUp.push([ai, lvl - 1]);
        }
        const key = `${ai}->${cur}`;
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key);
          edges.push({ source: ai + 1, target: cur + 1, source_type: edgeTypeToStr(st.advType[p]) });
        }
      }
    }

    // Downward BFS (descendants) with its own budget so it never starves ancestors
    const qDown = [[focusIdx, 0]];
    let hDown = 0;
    let descCount = 0;
    while (hDown < qDown.length && descCount < maxDescNodes) {
      const [cur, lvl] = qDown[hDown++];
      if (lvl >= descendantDepth) continue;
      const sStart = st.stuOff[cur];
      const sEnd = Math.min(st.stuOff[cur + 1], sStart + 30);
      for (let p = sStart; p < sEnd; p++) {
        const si = st.stuData[p];
        if (!levels.has(si)) {
          if (descCount >= maxDescNodes) continue;
          levels.set(si, lvl + 1);
          descCount++;
          qDown.push([si, lvl + 1]);
        }
        const key = `${cur}->${si}`;
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key);
          edges.push({ source: cur + 1, target: si + 1, source_type: edgeTypeToStr(st.stuType[p]) });
        }
      }
    }

    const nodes = [];
    for (const [idx, level] of levels.entries()) {
      const th = decodeThesis(st, idx);
      nodes.push({
        id: idx + 1,
        name: st.n[idx],
        university: st.ui[idx] >= 0 ? st.u[st.ui[idx]] : "",
        year: st.y[idx] || null,
        thesis_title: th?.t || "",
        verification_status: flagToStatus(st.f[idx]),
        mgp_id: st.m[idx] || null,
        honors: st._honorsMap.get(idx) || [],
        level,
        is_focus: idx === focusIdx,
        student_count: st.stuDeg[idx],
        advisor_count: st.advDeg[idx],
      });
    }

    const validIds = new Set(nodes.map((x) => x.id));
    return {
      focus_id: focusIdx + 1,
      nodes,
      edges: edges.filter((e) => validIds.has(e.source) && validIds.has(e.target)),
    };
  },

  /** Blazing-fast undirected BFS across 265,000+ scholars using Int32Array (<15ms!). */
  async findPath(fromId, toId) {
    const st = await ensureLocalStore();
    const fIdx = Number(fromId) - 1;
    const tIdx = Number(toId) - 1;
    if (fIdx < 0 || fIdx >= st.N || tIdx < 0 || tIdx >= st.N) {
      return { found: false, distance: null, nodes: [], steps: [] };
    }
    if (fIdx === tIdx) {
      return { found: true, distance: 0, nodes: [scholarSummary(st, fIdx)], steps: [] };
    }

    const visited = new Uint8Array(st.N);
    const parentNode = new Int32Array(st.N).fill(-1);
    const parentRel = new Uint8Array(st.N); // 1 = advised, 2 = advised_by
    const parentType = new Uint8Array(st.N);

    const queue = new Int32Array(st.N);
    let head = 0;
    let tail = 0;
    visited[fIdx] = 1;
    queue[tail++] = fIdx;
    let found = false;

    while (head < tail) {
      const cur = queue[head++];
      if (cur === tIdx) {
        found = true;
        break;
      }
      // Outgoing students (cur advised nxt)
      for (let p = st.stuOff[cur]; p < st.stuOff[cur + 1]; p++) {
        const nxt = st.stuData[p];
        if (!visited[nxt]) {
          visited[nxt] = 1;
          parentNode[nxt] = cur;
          parentRel[nxt] = 1;
          parentType[nxt] = st.stuType[p];
          if (nxt === tIdx) {
            found = true;
            head = tail;
            break;
          }
          queue[tail++] = nxt;
        }
      }
      if (found) break;
      // Incoming advisors (cur advised_by nxt)
      for (let p = st.advOff[cur]; p < st.advOff[cur + 1]; p++) {
        const nxt = st.advData[p];
        if (!visited[nxt]) {
          visited[nxt] = 1;
          parentNode[nxt] = cur;
          parentRel[nxt] = 2;
          parentType[nxt] = st.advType[p];
          if (nxt === tIdx) {
            found = true;
            head = tail;
            break;
          }
          queue[tail++] = nxt;
        }
      }
    }

    if (!found) return { found: false, distance: null, nodes: [], steps: [] };

    const pathIdx = [];
    const stepsRev = [];
    let cur = tIdx;
    while (cur !== fIdx) {
      pathIdx.push(cur);
      const prev = parentNode[cur];
      const rel = parentRel[cur] === 1 ? "advised" : "advised_by";
      const stuIdx = rel === "advised" ? cur : prev;
      const th = decodeThesis(st, stuIdx);
      stepsRev.push({
        from_id: prev + 1,
        to_id: cur + 1,
        relation: rel,
        source_type: edgeTypeToStr(parentType[cur]),
        dissertation: th?.verified ? { source_repo: th.r, landing_url: th.url, title: th.t } : null,
      });
      cur = prev;
    }
    pathIdx.push(fIdx);
    pathIdx.reverse();

    return {
      found: true,
      distance: stepsRev.length,
      nodes: pathIdx.map((idx) => scholarSummary(st, idx)),
      steps: stepsRev.reverse(),
    };
  },

  /**
   * Compute academic relationship between two scholars:
   * - Traces all ancestors of both scholars to find true Lowest Common Ancestors (common roots).
   * - Builds the exact relative pedigree DAG from the common root(s) downward to both scholars.
   * - Also includes shortest undirected mentorship chain as companion reference.
   */
  async findRelation(fromId, toId, options = {}) {
    const st = await ensureLocalStore();
    const fIdx = Number(fromId) - 1;
    const tIdx = Number(toId) - 1;
    if (fIdx < 0 || fIdx >= st.N || tIdx < 0 || tIdx >= st.N) {
      return { found_common_ancestor: false, from: null, to: null, common_roots: [], all_lcas: [], graph: null, shortest_path: null };
    }

    const fromSummary = scholarSummary(st, fIdx);
    const toSummary = scholarSummary(st, tIdx);
    const shortestPath = await this.findPath(fromId, toId);

    const ordinal = (k) => {
      const mod100 = k % 100;
      if (mod100 >= 11 && mod100 <= 13) return `${k}th`;
      const mod10 = k % 10;
      if (mod10 === 1) return `${k}st`;
      if (mod10 === 2) return `${k}nd`;
      if (mod10 === 3) return `${k}rd`;
      return `${k}th`;
    };

    const describeKinship = (m, n, nameA, nameB) => {
      if (m === 0 && n === 0) return { label: "Same Scholar", detail: `${nameA} is the same mathematician.` };
      if (m === 0 && n === 1) return { label: "Direct Doctoral Advisor", detail: `${nameA} directly advised ${nameB}.` };
      if (m === 1 && n === 0) return { label: "Direct Doctoral Student", detail: `${nameB} directly advised ${nameA}.` };
      if (m === 0 && n === 2) return { label: "Doctoral Grand-Advisor", detail: `${nameA} is 2 generations above ${nameB}.` };
      if (m === 2 && n === 0) return { label: "Doctoral Grand-Student", detail: `${nameB} is 2 generations above ${nameA}.` };
      if (m === 0) return { label: "Direct Academic Ancestor", detail: `${nameA} is ${n} generations above ${nameB}.` };
      if (n === 0) return { label: "Direct Academic Descendant", detail: `${nameB} is ${m} generations above ${nameA}.` };
      if (m === 1 && n === 1) return { label: "Academic Siblings", detail: `${nameA} and ${nameB} share the same doctoral advisor.` };
      const minG = Math.min(m, n);
      const diff = Math.abs(m - n);
      if (minG === 1) {
        return {
          label: diff === 1 ? "Academic Avuncular Kin" : "Collateral Academic Kin",
          detail: `${nameA} is ${m} ${m === 1 ? "generation" : "generations"} below the common root; ${nameB} is ${n} ${n === 1 ? "generation" : "generations"} below.`,
        };
      }
      const deg = ordinal(minG - 1);
      const label = diff === 0 ? `Academic ${deg} Cousins` : `Academic ${deg} Cousins, ${diff}× Removed`;
      return {
        label,
        detail: `${nameA} is ${m} generations below the common root; ${nameB} is ${n} generations below.`,
      };
    };

    // Upward BFS from a scholar to all ancestors (with minimum upward distance)
    const collectAncestors = (startIdx) => {
      const dist = new Map([[startIdx, 0]]);
      const q = [startIdx];
      let head = 0;
      while (head < q.length) {
        const cur = q[head++];
        const d = dist.get(cur);
        for (let p = st.advOff[cur]; p < st.advOff[cur + 1]; p++) {
          const ai = st.advData[p];
          if (!dist.has(ai)) {
            dist.set(ai, d + 1);
            q.push(ai);
          }
        }
      }
      return dist;
    };

    const distA = collectAncestors(fIdx);
    const distB = collectAncestors(tIdx);

    const commonSet = new Set();
    for (const idx of distA.keys()) {
      if (distB.has(idx)) commonSet.add(idx);
    }

    if (commonSet.size === 0) {
      return {
        found_common_ancestor: false,
        from: fromSummary,
        to: toSummary,
        relationship_label: shortestPath?.found ? "Connected via Shared Descendants / Lateral Chain" : "No Common Ancestor Found",
        relationship_detail: shortestPath?.found
          ? `${fromSummary.name} and ${toSummary.name} share no recorded doctoral ancestor, but are connected laterally across ${shortestPath.distance} steps.`
          : `No common doctoral ancestor recorded between ${fromSummary.name} and ${toSummary.name}.`,
        common_roots: [],
        all_lcas: [],
        total_common_ancestors: 0,
        graph: null,
        shortest_path: shortestPath,
      };
    }

    // True Lowest Common Ancestors (LCAs): common ancestors with no student also in commonSet
    let lcas = [];
    for (const c of commonSet) {
      let hasCommonChild = false;
      for (let p = st.stuOff[c]; p < st.stuOff[c + 1]; p++) {
        const si = st.stuData[p];
        if (si !== c && commonSet.has(si)) {
          hasCommonChild = true;
          break;
        }
      }
      if (!hasCommonChild) lcas.push(c);
    }
    if (lcas.length === 0) {
      lcas = Array.from(commonSet);
    }

    lcas.sort((a, b) => {
      const sa = distA.get(a) + distB.get(a);
      const sb = distA.get(b) + distB.get(b);
      if (sa !== sb) return sa - sb;
      const ma = Math.max(distA.get(a), distB.get(a));
      const mb = Math.max(distA.get(b), distB.get(b));
      if (ma !== mb) return ma - mb;
      return st.stuDeg[b] - st.stuDeg[a] || st.n[a].localeCompare(st.n[b]);
    });

    const minSpan = distA.get(lcas[0]) + distB.get(lcas[0]);
    const includeAllLcas = Boolean(options.includeAllLcas);
    const selectedRoots = includeAllLcas
      ? lcas.slice(0, 5)
      : lcas.filter((c) => distA.get(c) + distB.get(c) === minSpan).slice(0, 3);
    const selectedRootSet = new Set(selectedRoots);

    // Collect all nodes & directed edges on shortest downward paths from root -> target
    const subNodeSet = new Set([fIdx, tIdx, ...selectedRoots]);
    const subEdgeMap = new Map(); // "u->v" -> { source, target, source_type }

    const collectShortestBranch = (rootIdx, targetIdx, ancDistMap) => {
      if (rootIdx === targetIdx) return;
      // Forward BFS from rootIdx restricted to ancestors of targetIdx
      const dFromRoot = new Map([[rootIdx, 0]]);
      const q = [rootIdx];
      let head = 0;
      while (head < q.length) {
        const u = q[head++];
        const du = dFromRoot.get(u);
        if (u === targetIdx) continue;
        for (let p = st.stuOff[u]; p < st.stuOff[u + 1]; p++) {
          const v = st.stuData[p];
          if (!ancDistMap.has(v)) continue;
          if (!dFromRoot.has(v)) {
            dFromRoot.set(v, du + 1);
            q.push(v);
          }
        }
      }
      const targetDist = dFromRoot.get(targetIdx);
      if (targetDist === undefined) return;

      // Backward walk from targetIdx keeping every shortest-path edge (dFromRoot[u] + 1 === dFromRoot[v])
      const visitedBack = new Set([targetIdx]);
      const bq = [targetIdx];
      let bh = 0;
      while (bh < bq.length) {
        const v = bq[bh++];
        const dv = dFromRoot.get(v);
        if (dv === undefined || dv <= 0) continue;
        for (let p = st.advOff[v]; p < st.advOff[v + 1]; p++) {
          const u = st.advData[p];
          if (dFromRoot.get(u) === dv - 1) {
            subNodeSet.add(u);
            subNodeSet.add(v);
            const ek = `${u}->${v}`;
            if (!subEdgeMap.has(ek)) {
              subEdgeMap.set(ek, {
                source: u + 1,
                target: v + 1,
                source_type: edgeTypeToStr(st.advType[p]),
              });
            }
            if (!visitedBack.has(u)) {
              visitedBack.add(u);
              bq.push(u);
            }
          }
        }
      }
    };

    for (const r of selectedRoots) {
      collectShortestBranch(r, fIdx, distA);
      collectShortestBranch(r, tIdx, distB);
    }

    // Topological longest-path layering from selected roots (Level 0 = Common Root)
    const adjOut = new Map();
    const inDeg = new Map();
    for (const idx of subNodeSet) {
      adjOut.set(idx, []);
      inDeg.set(idx, 0);
    }
    for (const e of subEdgeMap.values()) {
      const u = e.source - 1;
      const v = e.target - 1;
      if (u !== v && subNodeSet.has(u) && subNodeSet.has(v)) {
        adjOut.get(u).push(v);
        inDeg.set(v, (inDeg.get(v) || 0) + 1);
      }
    }

    const levelMap = new Map();
    const topoQ = [];
    for (const idx of subNodeSet) {
      if (inDeg.get(idx) === 0) {
        levelMap.set(idx, 0);
        topoQ.push(idx);
      }
    }
    let th = 0;
    while (th < topoQ.length) {
      const u = topoQ[th++];
      const lu = levelMap.get(u) || 0;
      for (const v of adjOut.get(u) || []) {
        const nextL = lu + 1;
        if (!levelMap.has(v) || nextL > levelMap.get(v)) {
          levelMap.set(v, nextL);
        }
        const rem = inDeg.get(v) - 1;
        inDeg.set(v, rem);
        if (rem === 0) topoQ.push(v);
      }
    }
    for (const idx of subNodeSet) {
      if (!levelMap.has(idx)) levelMap.set(idx, 1);
    }

    const nodes = [];
    for (const idx of subNodeSet) {
      const thRec = decodeThesis(st, idx);
      const isFrom = idx === fIdx;
      const isTo = idx === tIdx;
      const isRoot = selectedRootSet.has(idx);
      nodes.push({
        id: idx + 1,
        name: st.n[idx],
        university: st.ui[idx] >= 0 ? st.u[st.ui[idx]] : "",
        year: st.y[idx] || null,
        thesis_title: thRec?.t || "",
        verification_status: flagToStatus(st.f[idx]),
        mgp_id: st.m[idx] || null,
        honors: st._honorsMap.get(idx) || [],
        level: levelMap.get(idx) || 0,
        is_focus: isFrom || isTo,
        role: isRoot && !isFrom && !isTo ? "common_root" : isRoot ? "common_root_focus" : isFrom || isTo ? "subject" : "lineage",
        student_count: st.stuDeg[idx],
        advisor_count: st.advDeg[idx],
      });
    }

    const primaryRoot = lcas[0];
    const m = distA.get(primaryRoot);
    const n = distB.get(primaryRoot);
    const kinship = describeKinship(m, n, fromSummary.name, toSummary.name);

    const formatRootInfo = (idx) => ({
      ...scholarSummary(st, idx),
      dist_from: distA.get(idx),
      dist_to: distB.get(idx),
      total_span: distA.get(idx) + distB.get(idx),
    });

    return {
      found_common_ancestor: true,
      from: fromSummary,
      to: toSummary,
      relationship_label: kinship.label,
      relationship_detail: kinship.detail,
      dist_from_root: m,
      dist_to_root: n,
      common_roots: selectedRoots.map(formatRootInfo),
      all_lcas: lcas.slice(0, 8).map(formatRootInfo),
      total_common_ancestors: commonSet.size,
      graph: {
        focus_id: primaryRoot + 1,
        nodes,
        edges: Array.from(subEdgeMap.values()),
      },
      shortest_path: shortestPath,
    };
  },

  /** Direct browser CORS verification against DataCite, HAL/TEL, and theses.fr. */
  async verifyDissertation(identifier) {
    const st = await ensureLocalStore();
    const raw = (identifier || "").trim();
    let cand = null;

    if (/10\.\d{4,9}\//.test(raw)) {
      const doi = raw.match(/(10\.\d{4,9}\/[^\s]+)/)[1].replace(/[.,;)]$/, "");
      const r = await fetch(`https://api.datacite.org/dois/${encodeURIComponent(doi)}`);
      if (r.ok) {
        const { data } = await r.json();
        const a = data?.attributes || {};
        const creators = a.creators || [];
        const supervisors = (a.contributors || [])
          .filter((c) => c.contributorType === "Supervisor")
          .map((c) => cleanPersonName(c.name))
          .filter(Boolean);
        if (creators.length && a.titles?.length) {
          cand = {
            scholar_name: cleanPersonName(creators[0].name || `${creators[0].givenName || ""} ${creators[0].familyName || ""}`),
            advisors: Array.from(new Set(supervisors)),
            university: a.publisher || "",
            country: "",
            degree: "Ph.D.",
            year: a.publicationYear ? Number(a.publicationYear) : null,
            thesis_title: a.titles[0].title || "",
            thesis_title_en: "",
            source_repo: "DataCite",
            source_record_id: doi,
            doi,
            landing_url: a.url || `https://doi.org/${doi}`,
            pdf_url: "",
            raw_metadata: { doi, publisher: a.publisher, publicationYear: a.publicationYear },
          };
        }
      }
    } else if (/\b(tel|hal)-\d+/i.test(raw) || raw.includes("hal.science")) {
      const hid = raw.replace(/\/$/, "").split("/").pop().replace(/v\d+$/, "");
      const r = await fetch(
        `https://api.archives-ouvertes.fr/search/?q=${encodeURIComponent(`halId_s:"${hid}"`)}&fl=halId_s,title_s,en_title_s,authFullName_s,director_s,producedDateY_i,authorityInstitution_s,uri_s,fileMain_s,doiId_s&rows=1&wt=json`
      );
      if (r.ok) {
        const d = (await r.json())?.response?.docs?.[0];
        if (d && d.authFullName_s?.length && d.title_s?.length) {
          cand = {
            scholar_name: cleanPersonName(d.authFullName_s[0]),
            advisors: (d.director_s || []).map(cleanPersonName).filter(Boolean),
            university: d.authorityInstitution_s?.[0] || "",
            country: "France",
            degree: "Ph.D.",
            year: d.producedDateY_i || null,
            thesis_title: d.title_s[0],
            thesis_title_en: d.en_title_s?.[0] || "",
            source_repo: "HAL/TEL",
            source_record_id: d.halId_s,
            doi: d.doiId_s || "",
            landing_url: d.uri_s || `https://theses.hal.science/${d.halId_s}`,
            pdf_url: d.fileMain_s || "",
            raw_metadata: d,
          };
        }
      }
    } else if (raw.includes("theses.fr") || /^(s\d{5,}|\d{4}[A-Z]{2,}\w+)$/.test(raw)) {
      const tid = raw.includes("theses.fr/") ? raw.split("theses.fr/")[1].split(/[/?]/)[0] : raw;
      const r = await fetch(`https://theses.fr/api/v1/theses/recherche/?q=${encodeURIComponent(`id:"${tid}"`)}&nombre=1`);
      if (r.ok) {
        const rec = (await r.json())?.theses?.[0];
        if (rec && rec.auteurs?.length && rec.titrePrincipal) {
          const yrMatch = String(rec.dateSoutenance || rec.datePremiereInscriptionDoctorat || "").match(/\b(19\d{2}|20\d{2})\b/);
          cand = {
            scholar_name: cleanPersonName(`${rec.auteurs[0].prenom || ""} ${rec.auteurs[0].nom || ""}`),
            advisors: (rec.directeurs || []).map((d) => cleanPersonName(`${d.prenom || ""} ${d.nom || ""}`)).filter(Boolean),
            university: rec.etabSoutenanceN || "",
            country: "France",
            degree: "Ph.D.",
            year: yrMatch ? Number(yrMatch[1]) : null,
            thesis_title: rec.titrePrincipal,
            thesis_title_en: rec.titreEN || "",
            source_repo: "theses.fr",
            source_record_id: tid,
            doi: "",
            landing_url: `https://theses.fr/${tid}`,
            pdf_url: rec.accessible === "oui" ? `https://theses.fr/${tid}/document` : "",
            raw_metadata: rec,
          };
        }
      }
    } else {
      throw new Error("Live browser verification supports DataCite DOIs, HAL/TEL IDs, and theses.fr IDs. For MIT Handles or direct thesis PDFs, submit via GitHub.");
    }

    if (!cand) {
      throw new Error("Could not find this identifier in DataCite, HAL/TEL, or theses.fr.");
    }

    const existingIdx = findMatchingIdx(st, cand.scholar_name);
    const already = existingIdx >= 0 && st.theses[String(existingIdx)]?.id === cand.source_record_id;
    return {
      ...cand,
      existing_scholar_match: existingIdx >= 0 ? scholarSummary(st, existingIdx) : null,
      already_ingested: already,
    };
  },

  async listSubmissions(status = "all") {
    const subs = readLS(LS_SUBMISSIONS_KEY, []);
    return status === "all" ? subs : subs.filter((s) => s.status === status);
  },

  async createSubmission(payload) {
    const subs = readLS(LS_SUBMISSIONS_KEY, []);
    const nextId = subs.reduce((m, s) => Math.max(m, s.id), 0) + 1;
    const item = {
      id: nextId,
      status: "pending",
      ...payload,
      created_at: new Date().toISOString().replace("T", " ").slice(0, 19),
      matched_scholar_id: null,
    };
    subs.unshift(item);
    writeLS(LS_SUBMISSIONS_KEY, subs);
    return item;
  },

  async reviewSubmission(id, action) {
    const subs = readLS(LS_SUBMISSIONS_KEY, []);
    const idx = subs.findIndex((s) => s.id === Number(id));
    if (idx === -1) throw new Error("Submission not found");
    const sub = subs[idx];

    if (action === "reject") {
      sub.status = "rejected";
      writeLS(LS_SUBMISSIONS_KEY, subs);
      return { id: sub.id, status: "rejected" };
    }

    const st = await ensureLocalStore();
    const localAdded = readLS(LS_ADDED_KEY, { scholars: [], edges: [], theses: {} });

    let sIdx = findMatchingIdx(st, sub.scholar_name);
    if (sIdx < 0) {
      sIdx = st.N + localAdded.scholars.length;
      localAdded.scholars.push({
        name: cleanPersonName(sub.scholar_name),
        university: sub.university || "",
        year: sub.year || 0,
        flag: 1,
      });
    }

    localAdded.theses[String(sIdx)] = {
      t: sub.thesis_title,
      r: sub.source_repo,
      id: sub.source_record_id,
      url: sub.landing_url,
      pdf: sub.pdf_url || "",
      doi: sub.doi || "",
      advs: sub.advisors || [],
      yr: sub.year || null,
      inst: sub.university || "",
      verified: true,
    };

    for (const advName of sub.advisors || []) {
      let aIdx = findMatchingIdx(st, advName);
      if (aIdx < 0) {
        aIdx = st.N + localAdded.scholars.length;
        localAdded.scholars.push({
          name: cleanPersonName(advName),
          university: "",
          year: 0,
          flag: 0,
        });
      }
      if (aIdx !== sIdx) {
        localAdded.edges.push({ a: aIdx, s: sIdx, t: 1 });
      }
    }

    writeLS(LS_ADDED_KEY, localAdded);
    sub.status = "approved";
    sub.matched_scholar_id = sIdx + 1;
    writeLS(LS_SUBMISSIONS_KEY, subs);

    await ensureLocalStore(true);
    return { id: sub.id, status: "approved", scholar_id: sIdx + 1 };
  },
};

export function buildGitHubSubmissionIssueUrl(cand) {
  const title = `[Verified Dissertation] ${cand.scholar_name} (${cand.year || "n/a"}) — ${cand.source_repo}`;
  const body = [
    "### Verified Doctoral Dissertation Submission",
    "",
    `- **Scholar**: ${cand.scholar_name}`,
    `- **Advisor(s)**: ${(cand.advisors || []).join(", ")}`,
    `- **University**: ${cand.university || "—"}`,
    `- **Year**: ${cand.year || "—"}`,
    `- **Thesis Title**: ${cand.thesis_title}`,
    `- **Archive**: ${cand.source_repo} (\`${cand.source_record_id}\`)`,
    `- **Official Thesis URL**: ${cand.landing_url}`,
    cand.pdf_url ? `- **PDF URL**: ${cand.pdf_url}` : "",
    cand.doi ? `- **DOI**: ${cand.doi}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return `${GITHUB_REPO_URL}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}
