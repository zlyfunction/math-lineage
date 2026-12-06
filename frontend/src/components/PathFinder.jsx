import React, { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import GenealogyGraph from "./GenealogyGraph";

function ScholarPicker({ label, value, onChange, inputId }) {
  const [text, setText] = useState(value ? value.name : "");
  const [options, setOptions] = useState([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setText(value ? value.name : "");
  }, [value]);

  useEffect(() => {
    if (!text.trim() || (value && text === value.name)) {
      setOptions([]);
      return;
    }
    let active = true;
    const t = setTimeout(async () => {
      try {
        const res = await api.autocomplete(text);
        if (active) setOptions(res);
      } catch {
        // ignore
      }
    }, 160);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [text, value]);

  return (
    <div className="picker-wrap">
      <label className="picker-label" htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        type="text"
        className="parchment-input"
        placeholder="Type a mathematician's name…"
        value={text}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 180)}
        onChange={(e) => {
          setText(e.target.value);
          onChange(null);
          setOpen(true);
        }}
      />
      {open && options.length > 0 && (
        <div className="picker-menu">
          {options.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className="picker-item"
              onMouseDown={(e) => {
                e.preventDefault();
                onChange(opt);
                setText(opt.name);
                setOpen(false);
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span style={{ fontFamily: "var(--font-heading)", fontWeight: 600, fontSize: "1.06rem" }}>
                  {opt.name}
                </span>
                {opt.honors?.slice(0, 1).map((h, i) => (
                  <span key={i} className="honor-badge honor-badge-sm">
                    ⚜ {h.compact}
                  </span>
                ))}
              </div>
              <div style={{ fontSize: "0.8rem", color: "var(--ink-muted)", fontStyle: "italic" }}>
                {opt.university || "Institution unrecorded"}{opt.year ? `, ${opt.year}` : ""}
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const PRESETS = [
  { label: "Leyi Zhu ↔ Yiping Lu", a: "Leyi Zhu", b: "Yiping Lu" },
  { label: "Leyi Zhu ↔ Tianrui Dai", a: "Leyi Zhu", b: "Tianrui Dai" },
  { label: "Leyi Zhu ↔ Terence Tao", a: "Leyi Zhu", b: "Terence Tao" },
  { label: "Hong Wang ↔ Terence Tao", a: "Hong Wang", b: "Terence Tao" },
  { label: "Leyi Zhu ↔ Carl Friedrich Gauss", a: "Leyi Zhu", b: "Carl Friedrich Gauss" },
];

export default function PathFinder({ initialFrom, initialFromId, initialToId, onSelectScholar }) {
  const [fromScholar, setFromScholar] = useState(initialFrom || null);
  const [toScholar, setToScholar] = useState(null);
  const [includeAllLcas, setIncludeAllLcas] = useState(false);
  const [showChain, setShowChain] = useState(false);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (initialFrom) setFromScholar(initialFrom);
  }, [initialFrom]);

  const computeRelation = useCallback(async (idA, idB, allLcas = false, updateHash = true) => {
    setLoading(true);
    setError("");
    try {
      const data = await api.findRelation(idA, idB, { includeAllLcas: allLcas });
      setResult(data);
      if (data.from) setFromScholar(data.from);
      if (data.to) setToScholar(data.to);
      if (updateHash) {
        const targetHash = `#/path?from=${idA}&to=${idB}`;
        if (window.location.hash !== targetHash) {
          window.history.replaceState(null, "", targetHash);
        }
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  // Load directly if URL has ?from=...&to=...
  useEffect(() => {
    if (initialFromId && initialToId) {
      computeRelation(initialFromId, initialToId, false, false);
    }
  }, [initialFromId, initialToId, computeRelation]);

  const runPreset = async (preset) => {
    setLoading(true);
    setError("");
    setIncludeAllLcas(false);
    setShowChain(false);
    try {
      const [ra, rb] = await Promise.all([api.autocomplete(preset.a), api.autocomplete(preset.b)]);
      const a = ra[0];
      const b = rb[0];
      if (!a || !b) {
        setError("Could not locate one of the scholars.");
        setLoading(false);
        return;
      }
      setFromScholar(a);
      setToScholar(b);
      await computeRelation(a.id, b.id, false, true);
    } catch (err) {
      setError(err.message);
      setLoading(false);
    }
  };

  const handleCompute = async (e) => {
    e.preventDefault();
    if (!fromScholar || !toScholar) {
      setError("Please select both scholars from the suggestions.");
      return;
    }
    setIncludeAllLcas(false);
    setShowChain(false);
    await computeRelation(fromScholar.id, toScholar.id, false, true);
  };

  const handleToggleAllLcas = async () => {
    if (!result?.from || !result?.to) return;
    const next = !includeAllLcas;
    setIncludeAllLcas(next);
    await computeRelation(result.from.id, result.to.id, next, false);
  };

  const handleSwap = () => {
    const prevFrom = fromScholar;
    const prevTo = toScholar;
    setFromScholar(prevTo);
    setToScholar(prevFrom);
    if (prevFrom && prevTo && result) {
      computeRelation(prevTo.id, prevFrom.id, includeAllLcas, true);
    }
  };

  const primaryRootNames = result?.common_roots?.map((r) => r.name).join(" & ") || "";
  const exportTitle =
    result?.from && result?.to
      ? `RELATIVE PEDIGREE: ${result.from.name} & ${result.to.name}`
      : "RELATIVE ACADEMIC PEDIGREE";
  const exportSubtitle = result?.found_common_ancestor
    ? `Common Root: ${primaryRootNames} · ${result.relationship_label} · The Mathematics Genealogy`
    : "The Mathematics Genealogy";
  const exportSlug =
    result?.from && result?.to ? `${result.from.name}-and-${result.to.name}` : "relative-pedigree";

  return (
    <div>
      <section className="index-hero" style={{ marginBottom: 20 }}>
        <h1 className="index-title">Compare Lineages &amp; Common Roots</h1>
        <p className="index-subtitle">
          Discover the academic relationship between any two mathematicians, find their closest common doctoral ancestor, and chart their relative pedigree.
        </p>
      </section>

      <section className="parchment-panel" style={{ marginBottom: 22 }}>
        <form onSubmit={handleCompute} className="path-grid">
          <ScholarPicker label="Scholar A" value={fromScholar} onChange={setFromScholar} inputId="path-from-input" />
          <button
            type="button"
            className="btn btn-xs"
            onClick={handleSwap}
            title="Swap scholars"
            style={{ height: 43, padding: "0 12px" }}
          >
            ⇄
          </button>
          <ScholarPicker label="Scholar B" value={toScholar} onChange={setToScholar} inputId="path-to-input" />
          <button type="submit" className="btn btn-seal" disabled={loading} id="btn-find-path" style={{ height: 43 }}>
            {loading ? "Tracing…" : "Compare"}
          </button>
        </form>

        <div className="notable-line" style={{ marginBottom: 0, marginTop: 14 }}>
          <span style={{ fontStyle: "italic", marginRight: 6 }}>Examples:</span>
          {PRESETS.map((p, i) => (
            <React.Fragment key={p.label}>
              <button
                type="button"
                className="notable-name"
                style={{ fontSize: "0.94rem" }}
                onClick={() => runPreset(p)}
                disabled={loading}
              >
                {p.label}
              </button>
              {i < PRESETS.length - 1 && <span>·</span>}
            </React.Fragment>
          ))}
        </div>

        {error && <div className="notice notice-err">{error}</div>}
      </section>

      {result && (
        <div>
          {/* Engraved Relationship & Common Root Summary Plate */}
          <section className="scholar-plate relation-plate">
            <div className="relation-kicker">Academic Relationship</div>
            <h2 className="plate-name" style={{ fontSize: "clamp(1.6rem, 3.2vw, 2.2rem)" }}>
              {result.relationship_label}
            </h2>
            <p className="plate-degree" style={{ marginTop: 6 }}>
              {result.relationship_detail}
            </p>

            {result.found_common_ancestor && result.common_roots?.length > 0 && (
              <div className="relation-roots-box">
                <div className="relation-roots-heading">
                  {result.common_roots.length > 1 ? "Closest Common Roots (LCAs)" : "Closest Common Root (LCA)"}
                </div>
                <div className="relation-roots-list">
                  {result.common_roots.map((root) => (
                    <div key={root.id} className="relation-root-item">
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "center" }}>
                        <button
                          className="text-link-btn"
                          style={{ fontFamily: "var(--font-heading)", fontSize: "1.28rem", fontWeight: 700 }}
                          onClick={() => onSelectScholar(root.id)}
                        >
                          {root.name}
                        </button>
                        {root.honors?.map((h, i) => (
                          <span key={i} className="honor-badge honor-badge-sm">
                            ⚜ {h.compact}
                          </span>
                        ))}
                      </span>
                      <span className="relation-root-meta">
                        {root.university || "Institution unrecorded"}
                        {root.year ? `, ${root.year}` : ""} · {root.dist_from} {root.dist_from === 1 ? "gen" : "gens"} to {result.from.name} · {root.dist_to} {root.dist_to === 1 ? "gen" : "gens"} to {result.to.name}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="plate-tally">
              {result.found_common_ancestor && (
                <>
                  <span>
                    <strong>{result.total_common_ancestors.toLocaleString()}</strong>{" "}
                    {result.total_common_ancestors === 1 ? "Common Ancestor" : "Common Ancestors"}
                  </span>
                  <span>·</span>
                  <span>
                    <strong>{result.all_lcas.length}</strong>{" "}
                    {result.all_lcas.length === 1 ? "Lowest Common Root" : "Lowest Common Roots"}
                  </span>
                </>
              )}
              {result.shortest_path?.found && (
                <>
                  {result.found_common_ancestor && <span>·</span>}
                  <span>
                    <strong>{result.shortest_path.distance}</strong>{" "}
                    {result.shortest_path.distance === 1 ? "Step" : "Steps"} (Shortest Chain)
                  </span>
                </>
              )}
            </div>
          </section>

          {/* Full Interactive Kraft-Paper Relative Pedigree Tree */}
          {result.found_common_ancestor && result.graph && (
            <GenealogyGraph
              graph={result.graph}
              onSelectScholar={onSelectScholar}
              mode="relation"
              title="Relative Pedigree Scroll"
              subtitle={`Common Root: ${primaryRootNames} · ${result.graph.nodes.length} scholars`}
              exportTitle={exportTitle}
              exportSubtitle={exportSubtitle}
              exportSlug={exportSlug}
              extraControls={
                result.all_lcas.length > 1 ? (
                  <button
                    type="button"
                    className="btn btn-xs"
                    onClick={handleToggleAllLcas}
                    title="Switch between closest common root and all lowest common ancestors"
                  >
                    {includeAllLcas
                      ? "Closest Root Only"
                      : `Show All LCAs (${Math.min(5, result.all_lcas.length)})`}
                  </button>
                ) : null
              }
            />
          )}

          {/* Companion Step-by-Step Shortest Mentorship Chain */}
          {result.shortest_path?.found && (
            <section className="parchment-panel" style={{ marginTop: 20 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                <h3 className="panel-heading" style={{ margin: 0, padding: 0, border: "none" }}>
                  Shortest Undirected Mentorship Chain ({result.shortest_path.distance}{" "}
                  {result.shortest_path.distance === 1 ? "generation" : "generations"})
                </h3>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => setShowChain((v) => !v)}
                >
                  {showChain || !result.found_common_ancestor ? "Hide Steps" : "Show Step-by-Step Chain"}
                </button>
              </div>

              {(showChain || !result.found_common_ancestor) && (
                <div className="lineage-scroll" style={{ marginTop: 18 }}>
                  {result.shortest_path.nodes.map((node, idx) => {
                    const step = result.shortest_path.steps[idx];
                    return (
                      <React.Fragment key={node.id}>
                        <div className="scroll-step-node">
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                              <button
                                className="text-link-btn"
                                style={{ fontFamily: "var(--font-heading)", fontSize: "1.24rem", fontWeight: 600 }}
                                onClick={() => onSelectScholar(node.id)}
                              >
                                {node.name}
                              </button>
                              {node.honors?.map((h, i) => (
                                <span key={i} className="honor-badge honor-badge-sm">
                                  ⚜ {h.compact}
                                </span>
                              ))}
                            </span>
                            <span style={{ fontSize: "0.88rem", color: "var(--ink-muted)" }}>
                              {node.university || ""}{node.year ? `, ${node.year}` : ""}
                            </span>
                          </div>
                          {node.thesis_title && (
                            <div style={{ fontStyle: "italic", fontSize: "0.9rem", color: "var(--ink-muted)", marginTop: 2 }}>
                              “{node.thesis_title}”
                            </div>
                          )}
                        </div>

                        {step && (
                          <div className={`scroll-step-link ${step.source_type === "dissertation_verified" ? "verified" : ""}`}>
                            <span>
                              {step.relation === "advised" ? "↓ advised" : "↑ advised by"}
                            </span>
                            {step.dissertation?.landing_url ? (
                              <a href={step.dissertation.landing_url} target="_blank" rel="noreferrer" className="verified-mark">
                                ✦ Thesis ({step.dissertation.source_repo}) ↗
                              </a>
                            ) : (
                              <span>(MGP Record)</span>
                            )}
                          </div>
                        )}
                      </React.Fragment>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
