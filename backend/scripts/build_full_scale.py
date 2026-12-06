"""Build mega-scale v5 (~580,000+ scholars, ~640,000+ edges, ~140,000+ verified dissertations,
~165,000+ total thesis titles) compact gzipped columnar bundles for MathLineage.

Sources (11 Official Open Doctoral Dissertation Repositories + Full Wikidata Academic Graph):
1. QLever Wikidata SPARQL mirror (CC0):
   - ALL ~404,000 global academics in P549 U P184 U P185
   - Universities (P69), Ph.D. graduation years (P512/P585 + P69/P582), historical theses (P1026)
   - Verified MGP hub metadata (Euler->Lagrange, Lexing Ying, Jose Blanchet->Peter W. Glynn, etc.)
2. Eleven authoritative open doctoral dissertation repositories (parallel bulk harvest):
   - HAL / TEL: ALL ~90,000+ STEM Ph.D. theses (Math, CS, Stat, Physics, Engineering/SPI, QFin, QBio) + PDFs
   - DataCite: ALL ~38,800 Math/CS/Stats/Physics Thesis & Dissertation records w/ Supervisor
     + University of Cambridge (10.17863, 15K) + University of Oxford (10.5287, 20.8K) w/ Supervisor
   - UC eScholarship: ALL 9 UC campuses (UCLA, UC Berkeley, UCSD, UCI, UCR, UCSB, UCD, UCSC, UCM) + PDFs
   - MIT DSpace: Math, EECS, Operations Research, and Physics Ph.D. theses (~5,000+ MIT Ph.D.s)
   - Stanford Digital Repository (purl.stanford.edu): Official Cocina JSON ETDs (incl. Yiping Lu 2023!)
   - Georgia Tech SMARTech (repository.gatech.edu): Math, CS, ISyE & Physics Ph.D.s w/ dc.contributor.advisor
   - Virginia Tech VTechWorks (vtechworks.lib.vt.edu): Math, CS & Statistics Ph.D.s w/ committeechair
   - EPFL Infoscience (infoscience.epfl.ch): Math, CS & Engineering doctoral theses w/ dc.contributor.advisor
   - DukeSpace (dukespace.lib.duke.edu): Math, CS & Statistics Ph.D.s w/ dc.contributor.advisor
   - Cornell eCommons (ecommons.cornell.edu): Math, CS & Statistics Ph.D.s w/ dc.contributor.chair
   - NYU Courant (cs.nyu.edu): 2016-2026 Ph.D. archive + PDF Page-1 title-page verification (incl. Leyi Zhu 2026)
"""

from __future__ import annotations

import concurrent.futures
import gzip
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.connectors.nyu_courant import fetch_nyu_courant_phds
from app.normalizer import clean_person_name, normalize_key

PROJECT_ROOT = Path(__file__).resolve().parents[2]
OUT_DIR = PROJECT_ROOT / "frontend" / "public" / "data"
CACHE_DIR = PROJECT_ROOT / "data" / "qlever_cache"
QLEVER_API = "https://qlever.cs.uni-freiburg.de/api/wikidata"
HAL_API = "https://api.archives-ouvertes.fr/search/"
DATACITE_API = "https://api.datacite.org/dois"
UC_ESCHOLARSHIP_GQL = "https://escholarship.org/graphql"
USER_AGENT = "MathLineage/5.0 (https://github.com/zlyfunction/math-lineage; open academic genealogy)"

REPO_LIST = [
    "MGP",
    "HAL/TEL",
    "theses.fr",
    "DataCite",
    "MIT DSpace",
    "NYU Courant",
    "UC eScholarship",
    "Cornell eCommons",
    "Stanford SDR",
    "Georgia Tech",
    "Virginia Tech",
    "DukeSpace",
    "EPFL Infoscience",
]
REPO_TO_ID = {name: i for i, name in enumerate(REPO_LIST)}

UC_CAMPUSES = [
    ("ucla_etd", "University of California, Los Angeles", 16000),
    ("ucb_etd", "University of California, Berkeley", 15000),
    ("ucsd_etd", "University of California, San Diego", 15000),
    ("uci_etd", "University of California, Irvine", 8000),
    ("ucr_etd", "University of California, Riverside", 6500),
    ("ucsb_etd", "University of California, Santa Barbara", 5000),
    ("ucd_etd", "University of California, Davis", 4500),
    ("ucsc_etd", "University of California, Santa Cruz", 4000),
    ("ucm_etd", "University of California, Merced", 2000),
]

_STEM_RE = re.compile(
    r"\b(math|applied math|computational|computer science|computing|statistics|biostatistics|"
    r"probability|stochastic|physics|theoretical physics|astrophysics|quantum|operations research|"
    r"data science|machine learning|artificial intelligence|cryptography|combinatorics|geometry|"
    r"topology|algebra|numerical|differential equation|pde|optimization|algorithm|control|"
    r"information theory|signal processing|robotics|electrical engineering|computer engineering|"
    r"logic|icme|management science|quantitative|fluid|mechanics)\b",
    re.I,
)

_SKIP_SCHOOL_RE = re.compile(
    r"\b(high school|secondary school|gymnasium|middle school|elementary school|grammar school|preparatory|lycée|lyceum)\b",
    re.I,
)


def _http_get_text(
    url: str,
    headers: Dict[str, str],
    *,
    data: Optional[bytes] = None,
    timeout: int = 90,
    retries: int = 5,
) -> str:
    last_err: Optional[Exception] = None
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            last_err = exc
            if attempt < retries - 1:
                if exc.code == 429:
                    wait_s = 12.0 * (attempt + 1)
                elif exc.code >= 500:
                    wait_s = 4.0 * (2**attempt)
                else:
                    raise
                print(f"      [retry {attempt+1}/{retries-1}] HTTP {exc.code}; sleeping {wait_s:.0f}s...", flush=True)
                time.sleep(wait_s)
        except Exception as exc:
            last_err = exc
            if attempt < retries - 1:
                wait_s = 3.0 * (2**attempt)
                print(f"      [retry {attempt+1}/{retries-1}] {exc}; sleeping {wait_s:.0f}s...", flush=True)
                time.sleep(wait_s)
    raise RuntimeError(f"HTTP request failed after {retries} attempts: {last_err}") from last_err


def _qlever_tsv(cache_key: str, query: str, timeout: int = 120) -> List[List[str]]:
    use_cache = os.environ.get("MATHLINEAGE_USE_CACHE", "0") == "1"
    cache_path = CACHE_DIR / f"{cache_key}.tsv.gz"
    if use_cache and cache_path.exists():
        raw = gzip.open(cache_path, "rt", encoding="utf-8", errors="replace").read()
        print(f"      (loaded {cache_key} from local cache)", flush=True)
    else:
        url = f"{QLEVER_API}?query={urllib.parse.quote(query)}"
        raw = _http_get_text(
            url,
            {"User-Agent": USER_AGENT, "Accept": "text/tab-separated-values"},
            timeout=timeout,
            retries=5,
        )
        if use_cache:
            CACHE_DIR.mkdir(parents=True, exist_ok=True)
            with gzip.open(cache_path, "wt", encoding="utf-8", compresslevel=5) as fh:
                fh.write(raw)
        time.sleep(3.5)

    rows: List[List[str]] = []
    for line in raw.splitlines()[1:]:
        if line:
            rows.append(line.split("\t"))
    return rows


def _unquote_sparql(val: str) -> str:
    if not val:
        return ""
    s = val.strip()
    if s.startswith("<") and s.endswith(">"):
        return s[1:-1].rsplit("/", 1)[-1]
    if '"@' in s:
        s = s.rsplit('"@', 1)[0] + '"'
    elif '"^^' in s:
        s = s.rsplit('"^^', 1)[0] + '"'
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        s = s[1:-1]
    return s.replace('\\"', '"').replace("\\\\", "\\").strip()


def _parse_mgp_description(desc: str) -> Tuple[str, Optional[int], str]:
    if not desc:
        return "", None, ""
    m1 = re.search(
        r'(?:Ph\.?D\.?|Doctorat|Dr\.?\s*rer\.?\s*nat\.?|Sc\.?D\.?)\s+from\s+([^,]+?)\s+in\s+(1[5-9]\d{2}|20\d{2})(?:\s+on\s+"([^"]+)")?',
        desc,
        re.I,
    )
    if m1:
        return m1.group(1).strip(" .,;"), int(m1.group(2)), (m1.group(3) or "").strip()

    m2 = re.search(
        r'(?:Ph\.?D\.?|Doctorat|Dr\.?\s*rer\.?\s*nat\.?|Dr\.?\s*phil\.?|D\.?\s*Phil\.?|Sc\.?D\.?|Candidate of Sciences)\s+([A-ZÀ-Ÿ][^,;\d]{2,90}?)\s+(1[5-9]\d{2}|20\d{2})\b',
        desc,
        re.I,
    )
    if m2:
        return m2.group(1).strip(" .,;-"), int(m2.group(2)), ""

    m3 = re.search(
        r'(?:Ph\.?D\.?|Doctorat|Dr\.?)\s+(1[5-9]\d{2}|20\d{2})\s+([A-ZÀ-Ÿ][^,;\d]{2,90})',
        desc,
        re.I,
    )
    if m3:
        return m3.group(2).strip(" .,;-"), int(m3.group(1)), ""

    return "", None, ""


def _harvest_hal_bulk(max_docs: int = 95000) -> List[Dict[str, Any]]:
    """Harvest ALL STEM PhD theses (Math, CS, Stat, Physics, Engineering/SPI, QFin, QBio) with advisors from HAL/TEL."""
    fq = (
        "docType_s:THESE AND "
        "(domain_s:0.math OR domain_s:0.info OR domain_s:0.stat OR domain_s:0.phys OR domain_s:0.spi OR domain_s:0.qfin OR domain_s:0.qbio) "
        "AND director_s:*"
    )
    fl = "halId_s,title_s,en_title_s,authFullName_s,director_s,authorityInstitution_s,defenseDateY_i,uri_s,fileMain_s"
    cursor = "*"
    batch_size = 2500
    results: List[Dict[str, Any]] = []
    seen_ids: Set[str] = set()

    while len(results) < max_docs:
        params = urllib.parse.urlencode({
            "q": "*:*",
            "fq": fq,
            "fl": fl,
            "rows": str(batch_size),
            "sort": "docid asc",
            "cursorMark": cursor,
            "wt": "json",
        })
        raw = _http_get_text(f"{HAL_API}?{params}", {"User-Agent": USER_AGENT}, timeout=45, retries=4)
        payload = json.loads(raw)
        docs = payload.get("response", {}).get("docs", [])
        if not docs:
            break
        for doc in docs:
            hal_id = (doc.get("halId_s") or "").strip()
            if not hal_id or hal_id in seen_ids:
                continue
            authors = doc.get("authFullName_s") or []
            directors = doc.get("director_s") or []
            titles = doc.get("en_title_s") or doc.get("title_s") or []
            if not authors or not directors or not titles:
                continue
            scholar = clean_person_name(authors[0])
            advisors = [clean_person_name(d) for d in directors if clean_person_name(d)]
            title = str(titles[0]).strip()
            if not scholar or not advisors or not title:
                continue
            seen_ids.add(hal_id)
            insts = doc.get("authorityInstitution_s") or []
            univ = str(insts[0]).strip() if insts else ""
            yr = doc.get("defenseDateY_i")
            year = int(yr) if isinstance(yr, int) and 1900 <= yr <= 2027 else 0
            uri = (doc.get("uri_s") or f"https://theses.hal.science/{hal_id}").strip()
            pdf = (doc.get("fileMain_s") or "").strip()
            results.append({
                "scholar_name": scholar,
                "university": univ,
                "year": year,
                "thesis_title": title,
                "advisors": advisors,
                "source_repo": "HAL/TEL",
                "source_record_id": hal_id,
                "landing_url": uri,
                "pdf_url": pdf,
                "doi": "",
            })
        next_cursor = payload.get("nextCursorMark")
        if not next_cursor or next_cursor == cursor or len(docs) < batch_size:
            break
        cursor = next_cursor
    return results


def _harvest_datacite_stream(
    query: str,
    max_pages: int,
    page_size: int = 500,
    *,
    stem_or_graph_filter: bool = False,
    known_advisor_keys: Optional[Set[str]] = None,
    default_univ: str = "",
) -> List[Dict[str, Any]]:
    next_url: Optional[str] = (
        f"{DATACITE_API}?query={urllib.parse.quote(query)}&page[cursor]=1&page[size]={page_size}"
    )
    results: List[Dict[str, Any]] = []
    seen_dois: Set[str] = set()

    for page_idx in range(max_pages):
        if not next_url:
            break
        try:
            raw = _http_get_text(next_url, {"User-Agent": USER_AGENT}, timeout=45, retries=3)
            payload = json.loads(raw)
        except Exception as exc:
            print(f"      DataCite stream stopped at page {page_idx+1}: {exc}", flush=True)
            break
        items = payload.get("data") or []
        if not items:
            break
        for item in items:
            attrs = item.get("attributes") or {}
            doi = (attrs.get("doi") or item.get("id") or "").strip()
            if not doi or doi in seen_dois:
                continue
            creators = attrs.get("creators") or []
            contribs = attrs.get("contributors") or []
            titles = attrs.get("titles") or []
            if not creators or not contribs or not titles:
                continue
            c0 = creators[0]
            raw_author = c0.get("name") or f"{c0.get('givenName', '')} {c0.get('familyName', '')}".strip()
            scholar = clean_person_name(raw_author)
            advisors = []
            for c in contribs:
                if (c.get("contributorType") or "").lower() == "supervisor":
                    rn = c.get("name") or f"{c.get('givenName', '')} {c.get('familyName', '')}".strip()
                    cn = clean_person_name(rn)
                    if cn and cn not in advisors:
                        advisors.append(cn)
            title = (titles[0].get("title") or "").strip()
            if not scholar or not advisors or not title:
                continue

            if stem_or_graph_filter:
                subjs = " ".join(
                    (s.get("subject") or "") for s in (attrs.get("subjects") or []) if isinstance(s, dict)
                )
                is_stem = bool(_STEM_RE.search(f"{title} {subjs}"))
                in_graph = bool(known_advisor_keys and any(normalize_key(a) in known_advisor_keys for a in advisors))
                if not is_stem and not in_graph:
                    continue

            seen_dois.add(doi)
            univ = default_univ or (attrs.get("publisher") or "").strip()
            if isinstance(univ, dict):
                univ = (univ.get("name") or "").strip()
            yr = attrs.get("publicationYear")
            year = int(yr) if isinstance(yr, int) and 1900 <= yr <= 2027 else 0
            url = (attrs.get("url") or f"https://doi.org/{doi}").strip()
            results.append({
                "scholar_name": scholar,
                "university": univ,
                "year": year,
                "thesis_title": title,
                "advisors": advisors,
                "source_repo": "DataCite",
                "source_record_id": doi,
                "landing_url": url,
                "pdf_url": "",
                "doi": doi,
            })
        next_url = (payload.get("links") or {}).get("next")
    return results


def _harvest_datacite_mega(known_advisor_keys: Set[str]) -> List[Dict[str, Any]]:
    """Harvest ALL DataCite Math/CS/Stats/Physics Thesis & Dissertation records w/ Supervisor
    PLUS Cambridge (10.17863) and Oxford (10.5287) full Supervisor streams in parallel!"""
    q_stem = (
        '(types.resourceTypeGeneral:Dissertation OR types.resourceType:*Thesis* OR types.resourceType:*Dissertation*) '
        'AND contributors.contributorType:Supervisor AND '
        '(mathematics OR mathematical OR algebra OR geometry OR topology OR "computer science" '
        'OR algorithm OR "partial differential" OR probability OR statistics OR stochastic '
        'OR optimization OR "machine learning" OR cryptography OR combinatorics '
        'OR physics OR quantum OR "numerical analysis" OR "graph theory" OR neural)'
    )
    streams = [
        ("DataCite STEM Theses+Diss (up to 40K)", q_stem, 80, False, ""),
        ("DataCite Cambridge 10.17863 (15K)", "prefix:10.17863 AND contributors.contributorType:Supervisor", 32, True, "University of Cambridge"),
        ("DataCite Oxford 10.5287 (20K)", "prefix:10.5287 AND contributors.contributorType:Supervisor", 42, True, "University of Oxford"),
    ]
    out: List[Dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        futs = {
            pool.submit(
                _harvest_datacite_stream,
                q,
                mp,
                500,
                stem_or_graph_filter=filt,
                known_advisor_keys=known_advisor_keys,
                default_univ=du,
            ): lbl
            for lbl, q, mp, filt, du in streams
        }
        for fut in concurrent.futures.as_completed(futs):
            lbl = futs[fut]
            try:
                recs = fut.result()
                out.extend(recs)
                print(f"        - {lbl}: {len(recs):,} verified dissertations", flush=True)
            except Exception as exc:
                print(f"        - {lbl}: WARN {exc}", flush=True)
    return out


def _harvest_one_uc_campus(
    unit_id: str,
    univ_name: str,
    max_scan: int,
    known_advisor_keys: Set[str],
) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    seen_ids: Set[str] = set()
    more: Optional[str] = None
    scanned = 0
    batch = 500

    while scanned < max_scan:
        after_arg = f', more: "{more}"' if more else ""
        q = (
            f'{{ unit(id: "{unit_id}") {{ items(first: {batch}{after_arg}) {{ '
            'more nodes { id title published subjects '
            'authors { nodes { name } } '
            'contributors { nodes { name role } } '
            'permalink contentLink } } } }'
        )
        try:
            raw = _http_get_text(
                UC_ESCHOLARSHIP_GQL,
                {"User-Agent": USER_AGENT, "Content-Type": "application/json"},
                data=json.dumps({"query": q}).encode("utf-8"),
                timeout=35,
                retries=3,
            )
            payload = json.loads(raw)
        except Exception as exc:
            print(f"      UC {unit_id} stopped at {scanned}: {exc}", flush=True)
            break

        items_obj = ((payload.get("data") or {}).get("unit") or {}).get("items") or {}
        nodes = items_obj.get("nodes") or []
        if not nodes:
            break
        scanned += len(nodes)

        for n in nodes:
            raw_id = (n.get("id") or "").strip()
            short_id = raw_id.rsplit("/qt", 1)[-1] if "/qt" in raw_id else raw_id
            if not short_id or short_id in seen_ids:
                continue
            authors = (n.get("authors") or {}).get("nodes") or []
            contribs = (n.get("contributors") or {}).get("nodes") or []
            title = (n.get("title") or "").strip()
            if not authors or not contribs or not title:
                continue
            advisors = []
            for c in contribs:
                if (c.get("role") or "").upper() == "ADVISOR":
                    cn = clean_person_name(c.get("name") or "")
                    if cn and cn not in advisors:
                        advisors.append(cn)
            if not advisors:
                continue

            subjs_str = " ".join(n.get("subjects") or [])
            is_stem = bool(_STEM_RE.search(subjs_str))
            advisor_in_graph = any(normalize_key(a) in known_advisor_keys for a in advisors)
            if not is_stem and not advisor_in_graph:
                continue

            scholar = clean_person_name(authors[0].get("name") or "")
            if not scholar:
                continue
            seen_ids.add(short_id)

            pub = str(n.get("published") or "")
            year = int(pub[:4]) if len(pub) >= 4 and pub[:4].isdigit() else 0
            permalink = (n.get("permalink") or f"https://escholarship.org/uc/item/{short_id}").strip()
            pdf = (n.get("contentLink") or "").strip()
            results.append({
                "scholar_name": scholar,
                "university": univ_name,
                "year": year,
                "thesis_title": title,
                "advisors": advisors,
                "source_repo": "UC eScholarship",
                "source_record_id": short_id,
                "landing_url": permalink,
                "pdf_url": pdf,
                "doi": "",
            })

        more = items_obj.get("more")
        if not more or len(nodes) < batch:
            break

    return results


def _harvest_uc_all(known_advisor_keys: Set[str]) -> List[Dict[str, Any]]:
    all_uc: List[Dict[str, Any]] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        futs = {
            pool.submit(_harvest_one_uc_campus, uid, uname, cap, known_advisor_keys): uid
            for uid, uname, cap in UC_CAMPUSES
        }
        for fut in concurrent.futures.as_completed(futs):
            uid = futs[fut]
            try:
                recs = fut.result()
                all_uc.extend(recs)
                print(f"        - UC {uid}: {len(recs):,} PhDs", flush=True)
            except Exception as exc:
                print(f"        - UC {uid}: WARN {exc}", flush=True)
    return all_uc


def _harvest_dspace7_repo(
    base_api: str,
    repo_name: str,
    university: str,
    queries: List[Tuple[str, int, Dict[str, str]]],
    advisor_fields: List[str],
    *,
    require_thesis_type: bool = True,
    url_builder=None,
) -> List[Dict[str, Any]]:
    """Generic fast DSpace 7 REST harvester (powers MIT, Georgia Tech, Virginia Tech, Duke, Cornell, EPFL)."""
    results: List[Dict[str, Any]] = []
    seen_ids: Set[str] = set()
    page_size = 100

    for q, max_pages, extra_params in queries:
        for pg in range(max_pages):
            params_dict = {"query": q, "size": str(page_size), "page": str(pg)}
            params_dict.update(extra_params)
            params = urllib.parse.urlencode(params_dict)
            try:
                raw = _http_get_text(f"{base_api}?{params}", {"User-Agent": USER_AGENT}, timeout=30, retries=3)
                payload = json.loads(raw)
            except Exception:
                break
            objs = (
                payload.get("_embedded", {})
                .get("searchResult", {})
                .get("_embedded", {})
                .get("objects", [])
            )
            if not objs:
                break
            for o in objs:
                item = (o.get("_embedded") or {}).get("indexableObject") or {}
                md = item.get("metadata") or {}
                if require_thesis_type:
                    types = " ".join(
                        x.get("value", "").lower()
                        for f in ("dc.type", "dc.description.degree", "epfl.legacy.itemtype")
                        for x in md.get(f, [])
                    )
                    if not any(w in types for w in ("dissertation", "thesis", "theses", "ph.d", "doctoral", "sc.d")):
                        continue
                # Skip master's theses when degree metadata explicitly says Master/S.M./M.S.
                deg_str = " ".join(x.get("value", "").lower() for x in md.get("dc.description.degree", []))
                if deg_str and not any(w in deg_str for w in ("ph.d", "phd", "doctor", "sc.d", "d.sc")) and any(
                    w in deg_str for w in ("master", "s.m.", "m.s.", "m.eng", "bachelor", "s.b.")
                ):
                    continue

                handle = (item.get("handle") or item.get("uuid") or "").strip()
                if not handle or handle in seen_ids:
                    continue
                authors = [x.get("value", "") for x in md.get("dc.contributor.author", [])]
                adv_raw: List[str] = []
                for af in advisor_fields:
                    vals = [x.get("value", "") for x in md.get(af, [])]
                    if vals:
                        adv_raw.extend(vals)
                titles = [x.get("value", "") for x in md.get("dc.title", [])]
                if not authors or not adv_raw or not titles:
                    continue
                scholar = clean_person_name(authors[0])
                advisors: List[str] = []
                for a in adv_raw:
                    # Clean MIT-style "Dennis Gaitsgory." or "Advisor: ..."
                    ca = clean_person_name(re.sub(r"^(thesis\s+)?(advisor|supervisor)s?:\s*", "", a, flags=re.I))
                    if ca and ca not in advisors:
                        advisors.append(ca)
                title = titles[0].strip()
                if not scholar or not advisors or not title:
                    continue
                seen_ids.add(handle)
                dates = [x.get("value", "") for x in md.get("dc.date.issued", [])]
                year = 0
                if dates:
                    m = re.search(r"(19|20)\d{2}", dates[0])
                    if m:
                        year = int(m.group(0))
                if url_builder:
                    landing = url_builder(handle, item)
                else:
                    landing = f"https://hdl.handle.net/{handle}" if "/" in handle else f"{base_api.split('/server/')[0]}/items/{handle}"
                results.append({
                    "scholar_name": scholar,
                    "university": university,
                    "year": year,
                    "thesis_title": title,
                    "advisors": advisors,
                    "source_repo": repo_name,
                    "source_record_id": handle,
                    "landing_url": landing,
                    "pdf_url": "",
                    "doi": "",
                })
            if len(objs) < page_size:
                break
    return results


def _parse_stanford_cocina(druid: str, payload: Dict[str, Any], known_advisor_keys: Set[str], *, force_keep: bool = False) -> Optional[Dict[str, Any]]:
    desc = payload.get("description") or {}
    contribs = desc.get("contributor") or []
    author = ""
    advisors: List[str] = []
    orgs: List[str] = []

    for c in contribs:
        ctype = c.get("type")
        names = [n.get("value", "") for n in (c.get("name") or []) if isinstance(n, dict) and n.get("value")]
        if not names:
            continue
        if ctype == "organization":
            orgs.extend(names)
            continue
        roles = [r.get("value", "").lower() for r in (c.get("role") or []) if isinstance(r, dict)]
        if "author" in roles and not author:
            author = clean_person_name(names[0])
        elif any("degree supervisor" in r or "primary advisor" in r for r in roles):
            cn = clean_person_name(names[0])
            if cn and cn not in advisors:
                advisors.append(cn)

    # Fallback: if no explicit 'degree supervisor', accept 'thesis advisor' excluding 'degree committee member'
    if not advisors:
        for c in contribs:
            roles = [r.get("value", "").lower() for r in (c.get("role") or []) if isinstance(r, dict)]
            if "thesis advisor" in roles and "degree committee member" not in roles:
                names = [n.get("value", "") for n in (c.get("name") or []) if isinstance(n, dict) and n.get("value")]
                if names:
                    cn = clean_person_name(names[0])
                    if cn and cn not in advisors:
                        advisors.append(cn)

    titles = [t.get("value", "") for t in (desc.get("title") or []) if isinstance(t, dict) and t.get("value")]
    title = titles[0].strip() if titles else ""
    if not author or not advisors or not title:
        return None

    if not force_keep:
        org_title_str = " ".join(orgs) + " " + title
        is_stem = bool(_STEM_RE.search(org_title_str))
        in_graph = any(normalize_key(a) in known_advisor_keys for a in advisors)
        if not is_stem and not in_graph:
            return None

    year = 0
    for ev in desc.get("event") or []:
        for dt in ev.get("date") or []:
            val = str(dt.get("value") or "")
            m = re.search(r"(19|20)\d{2}", val)
            if m:
                year = int(m.group(0))
                break
        if year:
            break

    return {
        "scholar_name": author,
        "university": "Stanford University",
        "year": year,
        "thesis_title": title,
        "advisors": advisors,
        "source_repo": "Stanford SDR",
        "source_record_id": druid,
        "landing_url": f"https://purl.stanford.edu/{druid}",
        "pdf_url": "",
        "doi": "",
    }


def _harvest_stanford_sdr(known_advisor_keys: Set[str], max_fetch: int = 2400) -> List[Dict[str, Any]]:
    """Harvest Stanford Ph.D. dissertations via polite keep-alive Cocina JSON requests on purl.stanford.edu.
    Always includes key verified Stanford Math/ICME/CS/Stats PURLs (incl. Yiping Lu pp190dc8926)
    plus a large slice of the July 2026 ETD sitemap block."""
    seed_druids = ["pp190dc8926"]  # Yiping Lu (2023, Stanford ICME, Lexing Ying & Jose Blanchet)
    candidate_druids: List[str] = list(seed_druids)
    try:
        req = urllib.request.Request(
            "https://purl.stanford.edu/system/sitemap/sitemap2.xml.gz",
            headers={"User-Agent": USER_AGENT},
        )
        with urllib.request.urlopen(req, timeout=30) as r:
            s2_xml = gzip.decompress(r.read()).decode("utf-8", errors="ignore")
        entries = re.findall(r"<url><loc>https://purl\.stanford\.edu/([a-z]{2}\d{3}[a-z]{2}\d{4})</loc><lastmod>([^<]+)</lastmod></url>", s2_xml)
        # Prioritize the July 2026 ETD reindex block (where pp190dc8926 and ~28.9K Stanford ETDs live)
        july_druids = [dr for dr, lm in entries if lm.startswith("2026-07")]
        if "pp190dc8926" in july_druids:
            idx = july_druids.index("pp190dc8926")
            lo = max(0, idx - max_fetch // 2)
            hi = min(len(july_druids), lo + max_fetch)
            window = july_druids[lo:hi]
        else:
            window = july_druids[:max_fetch]
        seen = set(candidate_druids)
        for dr in window:
            if dr not in seen:
                seen.add(dr)
                candidate_druids.append(dr)
    except Exception as exc:
        print(f"      Stanford sitemap WARN: {exc}", flush=True)

    # Split across 4 polite keep-alive HTTPS connections (reuses 4 sockets total -> ~30-35 items/sec!)
    num_workers = 4
    chunks = [candidate_druids[i::num_workers] for i in range(num_workers)]
    seed_set = set(seed_druids)
    results: List[Dict[str, Any]] = []

    def worker(druids: List[str]) -> List[Dict[str, Any]]:
        local_out: List[Dict[str, Any]] = []
        conn: Optional[http.client.HTTPSConnection] = None
        for dr in druids:
            for attempt in range(2):
                try:
                    if conn is None:
                        conn = http.client.HTTPSConnection("purl.stanford.edu", timeout=12)
                    conn.request("GET", f"/{dr}.json", headers={"User-Agent": USER_AGENT})
                    resp = conn.getresponse()
                    body = resp.read()
                    if resp.status == 200:
                        j = json.loads(body.decode("utf-8", errors="replace"))
                        rec = _parse_stanford_cocina(dr, j, known_advisor_keys, force_keep=(dr in seed_set))
                        if rec:
                            local_out.append(rec)
                    break
                except Exception:
                    try:
                        if conn:
                            conn.close()
                    except Exception:
                        pass
                    conn = None
        try:
            if conn:
                conn.close()
        except Exception:
            pass
        return local_out

    with concurrent.futures.ThreadPoolExecutor(max_workers=num_workers) as pool:
        for res in pool.map(worker, chunks):
            results.extend(res)
    return results


def _pack_thesis_tuple(
    title: str,
    repo: str,
    rid: str,
    url: str,
    pdf: str,
    doi: str,
    verified: bool,
) -> List[Any]:
    r_idx = REPO_TO_ID.get(repo, 0)
    custom_url = url
    custom_pdf = pdf
    if repo == "HAL/TEL" and rid:
        if url in (f"https://theses.hal.science/{rid}", f"https://theses.hal.science/{rid}v1", f"https://hal.science/{rid}"):
            custom_url = ""
        if pdf == f"https://theses.hal.science/{rid}/document":
            custom_pdf = "1"
    elif repo == "UC eScholarship" and rid:
        if url == f"https://escholarship.org/uc/item/{rid}":
            custom_url = ""
        if pdf == f"https://escholarship.org/content/qt{rid}/qt{rid}.pdf":
            custom_pdf = "1"
    elif repo == "Stanford SDR" and rid and url == f"https://purl.stanford.edu/{rid}":
        custom_url = ""
    elif repo == "theses.fr" and rid and url == f"https://theses.fr/{rid}":
        custom_url = ""
    elif repo == "DataCite" and rid and url == f"https://doi.org/{rid}":
        custom_url = ""
    elif repo in ("MIT DSpace", "Cornell eCommons", "Georgia Tech", "Virginia Tech", "DukeSpace") and rid and url == f"https://hdl.handle.net/{rid}":
        custom_url = ""
    elif repo == "EPFL Infoscience" and rid and url == f"https://infoscience.epfl.ch/entities/publication/{rid}":
        custom_url = ""
    elif repo == "MGP" and rid and url == f"https://www.genealogy.math.ndsu.nodak.edu/id.php?id={rid}":
        custom_url = ""
    flags = 1 if verified else 0
    return [title, r_idx, rid, custom_url, custom_pdf, doi, flags]


def main() -> None:
    t_start = time.time()
    print("=== MathLineage Mega-Scale v5 Builder (11 Official Thesis Repos + 404K Global Graph) ===", flush=True)

    # ------------------------------------------------------------------
    # 1. Fetch ALL MGP scholars (P549) from QLever
    # ------------------------------------------------------------------
    t0 = time.time()
    print("[1/6] Querying QLever for all Wikidata P549 (MGP) scholars...", flush=True)
    q_scholars = """PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX schema: <http://schema.org/>
SELECT ?p ?mgp ?name ?desc WHERE {
  ?p wdt:P549 ?mgp .
  ?p rdfs:label ?name . FILTER(LANG(?name) = "en")
  OPTIONAL { ?p schema:description ?desc . FILTER(LANG(?desc) = "en") }
}"""
    scholar_rows = _qlever_tsv("p549_scholars", q_scholars)
    print(f"      Fetched {len(scholar_rows):,} P549 rows in {time.time()-t0:.1f}s", flush=True)

    qid_data: Dict[str, Dict[str, Any]] = {}
    for row in scholar_rows:
        if len(row) < 3:
            continue
        qid = _unquote_sparql(row[0])
        mgp = _unquote_sparql(row[1])
        name = _unquote_sparql(row[2])
        desc = _unquote_sparql(row[3]) if len(row) > 3 else ""
        if not qid or not name or qid in qid_data:
            continue
        univ, yr, thesis = _parse_mgp_description(desc)
        qid_data[qid] = {
            "qid": qid,
            "mgp": mgp,
            "name": name,
            "univ": univ,
            "year": yr or 0,
            "thesis": thesis,
            "flag": 2,
        }
    print(f"      Unique P549 scholars: {len(qid_data):,}", flush=True)

    # ------------------------------------------------------------------
    # 2. Fetch ALL global doctoral advisor/student edges (P184 U P185) + non-P549 labels
    # ------------------------------------------------------------------
    t0 = time.time()
    print("[2/6] Querying QLever for FULL global P184 U P185 doctoral graph...", flush=True)
    q_edges = """PREFIX wdt: <http://www.wikidata.org/prop/direct/>
SELECT DISTINCT ?s ?a WHERE {
  { ?s wdt:P184 ?a } UNION { ?a wdt:P185 ?s }
}"""
    raw_edges: List[Tuple[str, str]] = []
    needed_qids: Set[str] = set()
    for row in _qlever_tsv("all_p184_p185_edges", q_edges):
        if len(row) < 2:
            continue
        sq = _unquote_sparql(row[0])
        aq = _unquote_sparql(row[1])
        if sq and aq and sq != aq:
            raw_edges.append((aq, sq))
            if sq not in qid_data:
                needed_qids.add(sq)
            if aq not in qid_data:
                needed_qids.add(aq)
    print(f"      Fetched {len(raw_edges):,} global P184/P185 edges ({len(needed_qids):,} non-P549 QIDs) in {time.time()-t0:.1f}s", flush=True)

    t0 = time.time()
    q_extra_labels = """PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT DISTINCT ?p ?name WHERE {
  { ?p wdt:P184 ?x } UNION { ?y wdt:P184 ?p } UNION { ?p wdt:P185 ?z } UNION { ?w wdt:P185 ?p }
  FILTER NOT EXISTS { ?p wdt:P549 ?m }
  ?p rdfs:label ?name . FILTER(LANG(?name) = "en")
}"""
    try:
        added_extra = 0
        for row in _qlever_tsv("non_p549_labels", q_extra_labels):
            if len(row) < 2:
                continue
            qid = _unquote_sparql(row[0])
            name = _unquote_sparql(row[1])
            if qid in needed_qids and name and qid not in qid_data:
                qid_data[qid] = {
                    "qid": qid,
                    "mgp": "",
                    "name": name,
                    "univ": "",
                    "year": 0,
                    "thesis": "",
                    "flag": 2,
                }
                added_extra += 1
        print(f"      Added {added_extra:,} non-P549 global academics (total QLever nodes: {len(qid_data):,}) in {time.time()-t0:.1f}s", flush=True)
    except Exception as exc:
        print(f"      WARN non-P549 labels skipped: {exc}", flush=True)

    # ------------------------------------------------------------------
    # 3. Enrich universities (P69), Ph.D. degree years (P512/P69), & thesis titles (P1026)
    # ------------------------------------------------------------------
    t0 = time.time()
    print("[3/6] Querying QLever for P69 universities, P512/P69 years, and P1026 thesis titles...", flush=True)
    q_univ = """PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT ?p ?univName WHERE {
  { ?p wdt:P549 ?m } UNION { ?p wdt:P184 ?a }
  ?p wdt:P69 ?u .
  ?u rdfs:label ?univName . FILTER(LANG(?univName) = "en")
}"""
    try:
        for row in _qlever_tsv("p69_univs", q_univ):
            if len(row) < 2:
                continue
            qid = _unquote_sparql(row[0])
            uname = _unquote_sparql(row[1])
            rec = qid_data.get(qid)
            if rec and not rec["univ"] and uname and not _SKIP_SCHOOL_RE.search(uname):
                rec["univ"] = uname
    except Exception as exc:
        print(f"      WARN P69 universities skipped: {exc}", flush=True)

    q_years = """PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX p: <http://www.wikidata.org/prop/>
PREFIX pq: <http://www.wikidata.org/prop/qualifier/>
SELECT ?p ?yr ?kind WHERE {
  { ?p wdt:P549 ?m } UNION { ?p wdt:P184 ?a }
  {
    ?p p:P512 ?st . ?st pq:P585 ?yr .
    BIND("deg" AS ?kind)
  }
  UNION
  {
    ?p p:P69 ?st2 . ?st2 pq:P582 ?yr .
    BIND("edu" AS ?kind)
  }
}"""
    qid_cand_years: Dict[str, List[Tuple[int, int]]] = {}
    try:
        for row in _qlever_tsv("p512_p69_years", q_years):
            if len(row) < 2:
                continue
            qid = _unquote_sparql(row[0])
            raw_yr = _unquote_sparql(row[1])
            kind = _unquote_sparql(row[2]) if len(row) > 2 else "edu"
            if len(raw_yr) >= 4 and raw_yr[:4].isdigit():
                y = int(raw_yr[:4])
                if 1400 <= y <= 2026:
                    qid_cand_years.setdefault(qid, []).append((1 if kind == "deg" else 0, y))

        # First pass: assign preliminary Ph.D. year (prefer earliest P512 degree year, else latest P69 end year)
        yr_added = 0
        for qid, pairs in qid_cand_years.items():
            rec = qid_data.get(qid)
            if not rec or rec["year"]:
                continue
            deg_yrs = sorted({y for is_deg, y in pairs if is_deg})
            edu_yrs = sorted({y for is_deg, y in pairs if not is_deg})
            chosen_y = deg_yrs[0] if deg_yrs else (edu_yrs[-1] if edu_yrs else 0)
            if chosen_y:
                rec["year"] = chosen_y
                yr_added += 1

        # Second pass: refine any honorary-doctorate / post-student year using student graduation years
        qid_students: Dict[str, List[str]] = {}
        for aq, sq in raw_edges:
            if aq in qid_data and sq in qid_data:
                qid_students.setdefault(aq, []).append(sq)
        refined_yr = 0
        for qid, stus in qid_students.items():
            rec = qid_data.get(qid)
            if not rec or not rec["year"]:
                continue
            stu_yrs = [qid_data[sq]["year"] for sq in stus if qid_data[sq]["year"] > 0]
            if not stu_yrs:
                continue
            min_stu_yr = min(stu_yrs)
            if rec["year"] > min_stu_yr + 3:
                pairs = qid_cand_years.get(qid, [])
                valid = sorted({y for _, y in pairs if y <= min_stu_yr + 3})
                if valid:
                    rec["year"] = valid[-1]
                else:
                    rec["year"] = 0
                refined_yr += 1
        print(f"      Added {yr_added:,} graduation years from P512/P69 (refined {refined_yr:,} honorary-degree outliers)", flush=True)
    except Exception as exc:
        print(f"      WARN P512/P69 years skipped: {exc}", flush=True)

    q_theses = """PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
SELECT ?p ?tLabel WHERE {
  { ?p wdt:P549 ?m } UNION { ?p wdt:P184 ?a }
  ?p wdt:P1026 ?t .
  ?t rdfs:label ?tLabel . FILTER(LANG(?tLabel) IN ("en", "fr", "de", "la", "mul"))
}"""
    try:
        th_added = 0
        for row in _qlever_tsv("p1026_theses", q_theses):
            if len(row) < 2:
                continue
            qid = _unquote_sparql(row[0])
            tlabel = _unquote_sparql(row[1])
            rec = qid_data.get(qid)
            if rec and not rec["thesis"] and tlabel:
                rec["thesis"] = tlabel
                th_added += 1
        print(f"      Added {th_added:,} historical thesis titles from Wikidata P1026 in {time.time()-t0:.1f}s", flush=True)
    except Exception as exc:
        print(f"      WARN P1026 theses skipped: {exc}", flush=True)

    # ------------------------------------------------------------------
    # 4. Build dense 0-based index & verified MGP hub fixes
    # ------------------------------------------------------------------
    print("[4/6] Indexing global graph and applying verified MGP hub metadata...", flush=True)
    scholars: List[Dict[str, Any]] = []
    qid_to_idx: Dict[str, int] = {}
    mgp_to_idx: Dict[str, int] = {}
    norm_to_indices: Dict[str, List[int]] = {}
    first_last_mid1_to_indices: Dict[Tuple[str, str], List[int]] = {}
    edge_set: Dict[Tuple[int, int], int] = {}
    theses_map: Dict[str, List[Any]] = {}

    qid_out_deg: Dict[str, int] = {}
    for aq, sq in raw_edges:
        if aq in qid_data and sq in qid_data:
            qid_out_deg[aq] = qid_out_deg.get(aq, 0) + 1

    def index_name_alias(idx: int, name_str: str) -> None:
        nk = normalize_key(name_str)
        if not nk:
            return
        lst = norm_to_indices.setdefault(nk, [])
        if idx not in lst:
            lst.append(idx)
        toks = nk.split()
        if len(toks) == 3 and len(toks[1]) == 1:
            ml = first_last_mid1_to_indices.setdefault((toks[0], toks[2]), [])
            if idx not in ml:
                ml.append(idx)

    def add_scholar(
        name: str,
        *,
        mgp: str = "",
        univ: str = "",
        year: int = 0,
        flag: int = 2,
        thesis: str = "",
        qid: str = "",
    ) -> int:
        idx = len(scholars)
        cleaned = clean_person_name(name) or name.strip()
        scholars.append({
            "name": cleaned,
            "mgp": mgp,
            "univ": univ,
            "year": year or 0,
            "flag": flag,
        })
        if qid:
            qid_to_idx[qid] = idx
        if mgp:
            mgp_to_idx[mgp] = idx
        index_name_alias(idx, cleaned)
        if thesis:
            theses_map[str(idx)] = _pack_thesis_tuple(
                thesis, "MGP", mgp or qid,
                f"https://www.genealogy.math.ndsu.nodak.edu/id.php?id={mgp}" if mgp else "",
                "", "", False,
            )
        return idx

    sorted_qids = sorted(qid_data.keys(), key=lambda q: (-qid_out_deg.get(q, 0), qid_data[q]["name"]))
    for q in sorted_qids:
        d = qid_data[q]
        add_scholar(
            d["name"],
            mgp=d["mgp"],
            univ=d["univ"],
            year=d["year"],
            flag=d["flag"],
            thesis=d["thesis"],
            qid=q,
        )

    for aq, sq in raw_edges:
        ai = qid_to_idx.get(aq)
        si = qid_to_idx.get(sq)
        if ai is not None and si is not None and ai != si:
            edge_set[(ai, si)] = 0

    eff_year: List[int] = [sc["year"] for sc in scholars]
    min_stu_yr: List[int] = [0] * len(scholars)
    min_adv_yr: List[int] = [0] * len(scholars)
    max_adv_yr: List[int] = [0] * len(scholars)
    adv_name_keys: List[Set[str]] = [set() for _ in range(len(scholars))]
    stu_count_hint: List[int] = [0] * len(scholars)

    def _sync_aux_arrays() -> None:
        while len(eff_year) < len(scholars):
            idx = len(eff_year)
            eff_year.append(scholars[idx]["year"])
            min_stu_yr.append(0)
            min_adv_yr.append(0)
            max_adv_yr.append(0)
            adv_name_keys.append(set())
            stu_count_hint.append(0)

    def _univ_overlap(u1: str, u2: str) -> bool:
        if not u1 or not u2:
            return False
        a = normalize_key(u1)
        b = normalize_key(u2)
        if not a or not b:
            return False
        if a in b or b in a:
            return True
        stop = {"university", "universite", "universitat", "universita", "of", "de", "la", "du", "des", "institute", "technology", "college", "school", "state", "national", "center", "centre", "the", "et", "and", "fur", "di", "del", "della"}
        ta = {t for t in a.split() if len(t) > 2 and t not in stop}
        tb = {t for t in b.split() if len(t) > 2 and t not in stop}
        return bool(ta and tb and (ta & tb))

    def _record_edge(ai: int, si: int, etype: int) -> None:
        if ai == si:
            return
        _sync_aux_arrays()
        prev = edge_set.get((ai, si))
        if prev is None or etype > prev:
            edge_set[(ai, si)] = etype
        if prev is None:
            stu_count_hint[ai] += 1
        ank = normalize_key(scholars[ai]["name"])
        if ank:
            adv_name_keys[si].add(ank)
        ay = scholars[ai]["year"]
        sy = scholars[si]["year"]
        if sy > 0 and (min_stu_yr[ai] == 0 or sy < min_stu_yr[ai]):
            min_stu_yr[ai] = sy
        if ay > 0:
            if min_adv_yr[si] == 0 or ay < min_adv_yr[si]:
                min_adv_yr[si] = ay
            if ay > max_adv_yr[si]:
                max_adv_yr[si] = ay

    def match_or_create(
        name: str,
        *,
        mgp: str = "",
        univ: str = "",
        year: int = 0,
        flag: int = 0,
        role: str = "generic",
        student_year: int = 0,
        expected_advisors: Optional[List[str]] = None,
    ) -> int:
        _sync_aux_arrays()
        if mgp and mgp in mgp_to_idx:
            idx = mgp_to_idx[mgp]
            sc = scholars[idx]
            if univ and not sc["univ"]:
                sc["univ"] = univ
            if year and not sc["year"]:
                sc["year"] = year
                eff_year[idx] = year
            if flag == 1:
                sc["flag"] = 1
            return idx

        nk = normalize_key(name)
        cands = list(norm_to_indices.get(nk, []))
        if not cands and nk:
            toks = nk.split()
            if len(toks) == 2:
                cands = list(first_last_mid1_to_indices.get((toks[0], toks[1]), []))
            elif len(toks) == 3 and len(toks[1]) == 1:
                cands = list(norm_to_indices.get(f"{toks[0]} {toks[2]}", []))
            elif len(toks) == 3:
                # Match Hispanic double surnames ("jose blanchet mancilla" -> "jose blanchet") or middle names ("terence chi shen tao" -> "terence tao")
                cands = list(norm_to_indices.get(f"{toks[0]} {toks[1]}", []) or norm_to_indices.get(f"{toks[0]} {toks[2]}", []))

        if cands and role == "author":
            exp_adv_keys = {normalize_key(a) for a in (expected_advisors or []) if normalize_key(a)}
            best_ci = -1
            best_score = -10**9
            for ci in cands:
                sc = scholars[ci]
                cy = sc["year"]
                cey = eff_year[ci]
                shared_adv = bool(exp_adv_keys and (adv_name_keys[ci] & exp_adv_keys))
                univ_ok = _univ_overlap(univ, sc["univ"])

                # Strict chronological guards: NEVER merge a modern thesis into a historical namesake!
                if year > 0:
                    if cy > 0 and abs(cy - year) > 6:
                        continue
                    if cy == 0 and cey > 0 and abs(cey - year) > 40:
                        continue
                    if min_stu_yr[ci] > 0 and year > min_stu_yr[ci] + 5:
                        continue
                    if max_adv_yr[ci] > 0 and (year - max_adv_yr[ci] > 75 or year < min_adv_yr[ci] - 5):
                        continue

                # Never overwrite another verified dissertation by a different namesake
                if sc["flag"] == 1:
                    same_yr = (year == 0 or cy == 0 or abs(cy - year) <= 2)
                    if not (same_yr and (shared_adv or univ_ok)):
                        continue

                # For completely undated historical MGP records, require either a shared advisor
                # or compatible university when both records have universities so modern namesakes do not hijack them.
                if sc["flag"] == 2 and cy == 0 and cey == 0 and not shared_adv:
                    if sc["univ"] and univ and not univ_ok:
                        continue

                score = 0
                if shared_adv:
                    score += 2000
                if year > 0 and cy > 0 and abs(cy - year) <= 2:
                    score += 600
                elif year > 0 and cy > 0:
                    score += 250
                if univ_ok:
                    score += 350
                if year > 0 and cey > 0 and abs(cey - year) <= 12:
                    score += 150
                if sc["mgp"]:
                    score += 40
                if score > best_score:
                    best_score = score
                    best_ci = ci

            if best_ci >= 0:
                if flag == 1:
                    scholars[best_ci]["flag"] = 1
                    if univ and (not scholars[best_ci]["univ"] or scholars[best_ci]["year"] == 0 or _univ_overlap(univ, scholars[best_ci]["univ"]) or scholars[best_ci]["flag"] == 1):
                        scholars[best_ci]["univ"] = univ
                    if year:
                        scholars[best_ci]["year"] = year
                        eff_year[best_ci] = year
                return best_ci

            new_idx = add_scholar(name, mgp=mgp, univ=univ, year=year, flag=flag)
            _sync_aux_arrays()
            if year > 0:
                eff_year[new_idx] = year
            return new_idx

        if cands and role == "advisor":
            best_ci = -1
            best_score = -10**9
            for ci in cands:
                sc = scholars[ci]
                cy = sc["year"]
                cey = eff_year[ci]

                # Strict chronological guards: an advisor must be from a plausible era relative to student_year!
                if student_year > 0:
                    if cy > 0 and not (student_year - 75 <= cy <= student_year + 5):
                        continue
                    if cy == 0 and cey > 0 and not (student_year - 90 <= cey <= student_year + 15):
                        continue
                    if min_adv_yr[ci] > 0 and student_year - min_adv_yr[ci] > 140:
                        continue

                score = stu_count_hint[ci] * 3
                ref_y = cy or cey
                if student_year > 0 and ref_y > 0:
                    gap = student_year - ref_y
                    if 2 <= gap <= 50:
                        score += 1000 - abs(gap - 22) * 4
                    else:
                        score += 200
                if univ and _univ_overlap(univ, sc["univ"]):
                    score += 400
                if sc["mgp"]:
                    score += 150
                if score > best_score:
                    best_score = score
                    best_ci = ci

            if best_ci >= 0:
                return best_ci

            new_idx = add_scholar(name, mgp=mgp, univ="", year=0, flag=flag)
            _sync_aux_arrays()
            if student_year > 0:
                eff_year[new_idx] = max(1400, student_year - 25)
            return new_idx

        if cands:
            chosen = cands[0]
            if univ and len(cands) > 1:
                for ci in cands:
                    if _univ_overlap(univ, scholars[ci]["univ"]):
                        chosen = ci
                        break
            if flag == 1:
                scholars[chosen]["flag"] = 1
                if univ:
                    scholars[chosen]["univ"] = univ
                if year:
                    scholars[chosen]["year"] = year
                    eff_year[chosen] = year
            return chosen

        new_idx = add_scholar(name, mgp=mgp, univ=univ, year=year, flag=flag)
        _sync_aux_arrays()
        return new_idx

    mgp_fixes = [
        ("17864", "Joseph-Louis Lagrange", "University of Turin", 0, "", [("38586", "Leonhard Euler")]),
        ("38586", "Leonhard Euler", "University of Basel", 1726, "Dissertatio physica de sono", [("53410", "Johann Bernoulli")]),
        ("18231", "Carl Friedrich Gauss", "University of Helmstedt", 1799, "Demonstratio nova theorematis omnem functionem algebraicam rationalem integram unius variabilis in factores reales primi vel secundi gradus resolvi posse", [("18230", "Johann Friedrich Pfaff")]),
        ("7298", "David Hilbert", "University of Königsberg", 1885, "Über invariante Eigenschaften spezieller binärer Formen, insbesondere der Kugelfunktionen", [("7404", "Ferdinand von Lindemann"), ("16915", "Heinrich Martin Weber")]),
        ("6967", "Emmy Noether", "University of Erlangen-Nuremberg", 1907, "Über die Bildung des Formensystems der ternären biquadratischen Form", []),
        ("43967", "Terence Tao", "Princeton University", 1996, "Three Regularity Results in Harmonic Analysis", []),
        ("55821", "Yves Capdeboscq", "Université Pierre-et-Marie-Curie - Paris VI", 1999, "Homogénéisation des modèles de diffusion en neutronique", []),
        ("70976", "Pat Hanrahan", "University of Wisconsin-Madison", 1985, "Topological Shape Models", [("35097", "Antony O. W. Stretton"), ("82321", "Leonard Merrick Uhr")]),
        ("69407", "Denis N. Zorin", "California Institute of Technology", 1998, "Stationary Subdivision and Multiresolution Surface Representations", [("73621", "Peter Schröder"), ("76722", "Alan Howard Barr")]),
        ("73621", "Peter Schröder", "Princeton University", 1994, "Wavelet Algorithms for Illumination Computations", [("70976", "Pat Hanrahan")]),
        ("76722", "Alan Howard Barr", "Rensselaer Polytechnic Institute", 1983, "Geometric Modeling and Fluid Dynamic Analysis of Swimming Spermatozoa", [("97349", "Garrett Mitchell Odell")]),
        ("322238", "Enrico Puppo", "Università di Genova", 1986, "", []),
        ("275795", "Daniele Panozzo", "Università di Genova", 2012, "From Irregular Meshes to Structured Models", [("322238", "Enrico Puppo")]),
        ("168211", "Yotam Gingold", "New York University", 2009, "", [("69407", "Denis N. Zorin")]),
        ("69417", "Aaron Hertzmann", "New York University", 2001, "", [("69407", "Denis N. Zorin")]),
        ("111539", "Lexing Ying", "New York University", 2004, "A Kernel-Independent Adaptive Fast Multipole Method in Two and Three Dimensions", [("69407", "Denis N. Zorin")]),
        ("87045", "Jose Blanchet", "Stanford University", 2004, "", [("39913", "Peter W. Glynn")]),
        ("275772", "Hans-Christian Ebke", "RWTH Aachen University", 2017, "", [("275795", "Daniele Panozzo")]),
        ("294752", "Zachary Ferguson", "New York University", 2023, "", [("275795", "Daniele Panozzo")]),
    ]
    for mid, nm, univ, yr, th, advs in mgp_fixes:
        si = match_or_create(nm, mgp=mid, univ=univ, year=yr, flag=2)
        scholars[si]["name"] = nm
        index_name_alias(si, nm)
        if univ:
            scholars[si]["univ"] = univ
        if yr:
            scholars[si]["year"] = yr
            eff_year[si] = yr
        if th:
            theses_map[str(si)] = _pack_thesis_tuple(
                th, "MGP", mid, f"https://www.genealogy.math.ndsu.nodak.edu/id.php?id={mid}", "", "", False
            )
        for amid, anm in advs:
            ai = match_or_create(anm, mgp=amid, flag=2)
            _record_edge(ai, si, 2)

    # Populate neighbor metadata & propagate inferred chronological eras across historical graph
    # so undated 16th-20th century scholars (e.g. Philipp Muller -> Erhard Weigel 1650 -> Leibniz 1667)
    # are never overwritten by modern 2020s thesis authors who share the same name!
    _sync_aux_arrays()
    hist_N = len(scholars)
    hist_advs: List[List[int]] = [[] for _ in range(hist_N)]
    hist_stus: List[List[int]] = [[] for _ in range(hist_N)]
    for (ai, si) in edge_set.keys():
        if ai < hist_N and si < hist_N:
            hist_advs[si].append(ai)
            hist_stus[ai].append(si)
            stu_count_hint[ai] += 1
            ank = normalize_key(scholars[ai]["name"])
            if ank:
                adv_name_keys[si].add(ank)
            ay = scholars[ai]["year"]
            sy = scholars[si]["year"]
            if sy > 0 and (min_stu_yr[ai] == 0 or sy < min_stu_yr[ai]):
                min_stu_yr[ai] = sy
            if ay > 0:
                if min_adv_yr[si] == 0 or ay < min_adv_yr[si]:
                    min_adv_yr[si] = ay
                if ay > max_adv_yr[si]:
                    max_adv_yr[si] = ay

    # Iterative chronological propagation (25 yrs per generation) for undated historical scholars
    for _pass in range(36):
        changed = 0
        updates: List[Tuple[int, int]] = []
        for i in range(hist_N):
            if eff_year[i] > 0:
                continue
            ests: List[int] = []
            for s in hist_stus[i]:
                if eff_year[s] > 0:
                    ests.append(eff_year[s] - 25)
            for a in hist_advs[i]:
                if eff_year[a] > 0:
                    ests.append(eff_year[a] + 25)
            if ests:
                ests.sort()
                updates.append((i, max(1250, min(2026, ests[len(ests) // 2]))))
        if not updates:
            break
        for i, val in updates:
            eff_year[i] = val
            changed += 1
    inferred_era_cnt = sum(1 for i in range(hist_N) if scholars[i]["year"] == 0 and eff_year[i] > 0)
    print(f"      Propagated chronological eras for {inferred_era_cnt:,} undated historical scholars", flush=True)

    known_advisor_keys: Set[str] = set(norm_to_indices.keys())

    # ------------------------------------------------------------------
    # 5. Parallel bulk harvest across 11 official doctoral dissertation repositories!
    # ------------------------------------------------------------------
    print("[5/6] Parallel bulk harvesting from 11 official doctoral dissertation repositories...", flush=True)

    def _run_nyu_all() -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        out.extend(fetch_nyu_courant_phds("", limit=100, years=[2026, 2025, 2024, 2023], parse_pdf_when_missing_advisor=True))
        out.extend(fetch_nyu_courant_phds("", limit=200, years=[2022, 2021, 2020, 2019, 2018, 2017, 2016], parse_pdf_when_missing_advisor=False))
        return out

    def _run_mit_mega() -> List[Dict[str, Any]]:
        return _harvest_dspace7_repo(
            "https://dspace.mit.edu/server/api/discover/search/objects",
            "MIT DSpace",
            "Massachusetts Institute of Technology",
            [
                ('"Department of Mathematics" AND "Ph.D."', 18, {"f.itemtype": "Thesis,equals"}),
                ('"Electrical Engineering and Computer Science" AND "Ph.D."', 35, {"f.itemtype": "Thesis,equals"}),
                ('"Operations Research Center" AND "Ph.D."', 9, {"f.itemtype": "Thesis,equals"}),
                ('"Department of Physics" AND "Ph.D."', 15, {"f.itemtype": "Thesis,equals"}),
            ],
            ["dc.contributor.advisor"],
        )

    def _run_gatech() -> List[Dict[str, Any]]:
        return _harvest_dspace7_repo(
            "https://repository.gatech.edu/server/api/discover/search/objects",
            "Georgia Tech",
            "Georgia Institute of Technology",
            [
                ("mathematics dissertation", 14, {}),
                ('"computer science" dissertation', 16, {}),
                ("statistics OR optimization dissertation", 8, {}),
            ],
            ["dc.contributor.advisor"],
        )

    def _run_vtech() -> List[Dict[str, Any]]:
        return _harvest_dspace7_repo(
            "https://vtechworks.lib.vt.edu/server/api/discover/search/objects",
            "Virginia Tech",
            "Virginia Tech",
            [
                ("mathematics dissertation", 10, {}),
                ('"computer science" dissertation', 12, {}),
                ("statistics dissertation", 8, {}),
            ],
            ["dc.contributor.committeechair", "dc.contributor.advisor"],
        )

    def _run_duke() -> List[Dict[str, Any]]:
        return _harvest_dspace7_repo(
            "https://dukespace.lib.duke.edu/server/api/discover/search/objects",
            "DukeSpace",
            "Duke University",
            [
                ("mathematics dissertation", 8, {}),
                ('"computer science" dissertation', 8, {}),
                ("statistics dissertation", 6, {}),
            ],
            ["dc.contributor.advisor"],
        )

    def _run_cornell() -> List[Dict[str, Any]]:
        return _harvest_dspace7_repo(
            "https://ecommons.cornell.edu/server/api/discover/search/objects",
            "Cornell eCommons",
            "Cornell University",
            [
                ("dissertation mathematics", 8, {}),
                ('dissertation "computer science"', 8, {}),
                ("dissertation statistics OR applied mathematics", 6, {}),
            ],
            ["dc.contributor.chair", "dc.contributor.advisor"],
        )

    def _run_epfl() -> List[Dict[str, Any]]:
        return _harvest_dspace7_repo(
            "https://infoscience.epfl.ch/server/api/discover/search/objects",
            "EPFL Infoscience",
            "École Polytechnique Fédérale de Lausanne",
            [
                ("epfl.legacy.itemtype:Theses AND mathematics", 14, {}),
                ('epfl.legacy.itemtype:Theses AND "computer science"', 14, {}),
                ("epfl.legacy.itemtype:Theses AND physics", 10, {}),
            ],
            ["dc.contributor.advisor"],
            require_thesis_type=True,
            url_builder=lambda h, item: f"https://infoscience.epfl.ch/entities/publication/{item.get('uuid') or h}",
        )

    tasks = {
        "NYU Courant (2016-2026)": _run_nyu_all,
        "HAL/TEL (ALL STEM PhDs ~90K)": lambda: _harvest_hal_bulk(max_docs=95000),
        "DataCite (STEM+Cambridge+Oxford)": lambda: _harvest_datacite_mega(known_advisor_keys),
        "UC eScholarship (ALL 9 Campuses)": lambda: _harvest_uc_all(known_advisor_keys),
        "MIT DSpace (Math+EECS+ORC+Phys)": _run_mit_mega,
        "Stanford SDR (purl.stanford.edu)": lambda: _harvest_stanford_sdr(known_advisor_keys, max_fetch=2400),
        "Georgia Tech SMARTech": _run_gatech,
        "Virginia Tech VTechWorks": _run_vtech,
        "DukeSpace": _run_duke,
        "Cornell eCommons": _run_cornell,
        "EPFL Infoscience": _run_epfl,
    }

    t_harv = time.time()
    results_by_task: Dict[str, List[Dict[str, Any]]] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=9) as pool:
        future_map = {pool.submit(fn): label for label, fn in tasks.items()}
        for fut in concurrent.futures.as_completed(future_map):
            label = future_map[fut]
            try:
                recs = fut.result()
                results_by_task[label] = recs
                print(f"      {label}: {len(recs):,} verified dissertations (elapsed {time.time()-t_harv:.1f}s)", flush=True)
            except Exception as exc:
                results_by_task[label] = []
                print(f"      {label}: WARN {exc}", flush=True)

    merge_order = [
        "NYU Courant (2016-2026)",
        "Stanford SDR (purl.stanford.edu)",
        "MIT DSpace (Math+EECS+ORC+Phys)",
        "UC eScholarship (ALL 9 Campuses)",
        "HAL/TEL (ALL STEM PhDs ~90K)",
        "EPFL Infoscience",
        "Georgia Tech SMARTech",
        "DukeSpace",
        "Cornell eCommons",
        "Virginia Tech VTechWorks",
        "DataCite (STEM+Cambridge+Oxford)",
    ]
    harvested_theses: List[Dict[str, Any]] = []
    for label in merge_order:
        harvested_theses.extend(results_by_task.get(label, []))

    seen_diss_keys: Set[Tuple[str, str]] = set()
    verified_scholar_indices: Set[int] = set()
    verified_count = 0
    linked_to_existing_advisor = 0
    repo_counts: Dict[str, int] = {}

    for rec in harvested_theses:
        repo = rec.get("source_repo") or "Unknown"
        rid = str(rec.get("source_record_id") or "")
        url = (rec.get("landing_url") or "").strip()
        title = (rec.get("thesis_title") or "").strip()
        advisors = rec.get("advisors") or []
        if not url.startswith(("http://", "https://")) or not title or not advisors:
            continue
        if (repo, rid) in seen_diss_keys:
            continue
        seen_diss_keys.add((repo, rid))

        stu_univ = rec.get("university") or ""
        stu_yr = rec.get("year") or 0

        si = match_or_create(
            rec["scholar_name"],
            univ=stu_univ,
            year=stu_yr,
            flag=1,
            role="author",
            expected_advisors=advisors,
        )
        scholars[si]["flag"] = 1
        if stu_univ:
            scholars[si]["univ"] = stu_univ
        if stu_yr:
            scholars[si]["year"] = stu_yr
            eff_year[si] = stu_yr

        existing_th = theses_map.get(str(si))
        already_has_verified_pdf = bool(existing_th and (existing_th[6] & 1) and existing_th[4])
        if not already_has_verified_pdf or rec.get("pdf_url"):
            theses_map[str(si)] = _pack_thesis_tuple(
                title,
                repo,
                rid,
                url,
                rec.get("pdf_url") or "",
                rec.get("doi") or "",
                True,
            )
            if si not in verified_scholar_indices:
                verified_scholar_indices.add(si)
                verified_count += 1
                repo_counts[repo] = repo_counts.get(repo, 0) + 1

        for adv_name in advisors:
            ai = match_or_create(
                adv_name,
                univ=stu_univ,
                year=0,
                flag=0,
                role="advisor",
                student_year=stu_yr,
            )
            if ai < hist_N:
                linked_to_existing_advisor += 1
            if ai != si:
                _record_edge(ai, si, 1)

    # Chronological sanity audit
    future_adv_edges = 0
    ancient_adv_edges = 0
    for (ai, si) in edge_set.keys():
        ay = scholars[ai]["year"]
        sy = scholars[si]["year"]
        if ay > 0 and sy > 0:
            if ay > sy + 5:
                future_adv_edges += 1
            elif sy - ay > 85:
                ancient_adv_edges += 1

    print(
        f"      Merged {verified_count:,} unique verified dissertations "
        f"({linked_to_existing_advisor:,} advisor links connected into historical graph; "
        f"chronology check: future_adv={future_adv_edges}, ancient_adv={ancient_adv_edges})",
        flush=True,
    )

    # ------------------------------------------------------------------
    # 6. Export ultra-compact gzipped columnar bundles
    # ------------------------------------------------------------------
    print("[6/6] Exporting ultra-compact gzipped columnar bundles...", flush=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    univ_to_id: Dict[str, int] = {}
    univ_list: List[str] = []
    ui_arr: List[int] = []
    n_arr: List[str] = []
    m_arr: List[str] = []
    y_arr: List[int] = []
    f_arr: List[int] = []

    for sc in scholars:
        n_arr.append(sc["name"])
        m_arr.append(sc["mgp"])
        y_arr.append(sc["year"])
        f_arr.append(sc["flag"])
        u = sc["univ"]
        if not u:
            ui_arr.append(-1)
        else:
            uid = univ_to_id.get(u)
            if uid is None:
                uid = len(univ_list)
                univ_to_id[u] = uid
                univ_list.append(u)
            ui_arr.append(uid)

    featured_targets = [
        ("Leyi Zhu", None),
        ("Tianrui Dai", None),
        ("Yiping Lu", None),
        ("Carl Friedrich Gauss", "18231"),
        ("Leonhard Euler", "38586"),
        ("David Hilbert", "7298"),
        ("Emmy Noether", "6967"),
        ("Pat Hanrahan", "70976"),
        ("Terence Tao", "43967"),
    ]
    feat_indices: List[int] = []
    for fname, fmgp in featured_targets:
        idx = mgp_to_idx.get(fmgp) if fmgp else None
        if idx is None:
            c = norm_to_indices.get(normalize_key(fname), [])
            if c:
                idx = c[0]
        if idx is not None and idx not in feat_indices:
            feat_indices.append(idx)

    e_adv: List[int] = []
    e_stu: List[int] = []
    e_typ: List[int] = []
    for (ai, si), typ in edge_set.items():
        e_adv.append(ai)
        e_stu.append(si)
        e_typ.append(typ)

    stats_summary = {
        "total_scholars": len(scholars),
        "verified_scholars": len(verified_scholar_indices),
        "total_dissertations": verified_count,
        "total_edges": len(edge_set),
        "verified_edges": sum(1 for typ in e_typ if typ == 1),
        "repo_breakdown": [
            {"source_repo": r, "count": c}
            for r, c in sorted(repo_counts.items(), key=lambda x: -x[1])
        ],
    }

    core_payload = {
        "v": 3,
        "u": univ_list,
        "n": n_arr,
        "m": m_arr,
        "ui": ui_arr,
        "y": y_arr,
        "f": f_arr,
        "feat": feat_indices,
        "stats": stats_summary,
    }
    edges_payload = {"a": e_adv, "s": e_stu, "t": e_typ}
    theses_payload = {"v": 3, "r": REPO_LIST, "d": theses_map}

    def write_gz(filename: str, obj: Any) -> float:
        p = OUT_DIR / filename
        raw_bytes = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with gzip.open(p, "wb", compresslevel=9) as gz:
            gz.write(raw_bytes)
        mb = p.stat().st_size / (1024 * 1024)
        print(f"      Wrote {p.name}: {mb:.2f} MB gzipped ({len(raw_bytes)/(1024*1024):.2f} MB raw)", flush=True)
        return mb

    total_mb = (
        write_gz("core.json.gz", core_payload)
        + write_gz("edges.json.gz", edges_payload)
        + write_gz("theses.json.gz", theses_payload)
    )

    print(f"\n=== BUILD COMPLETE in {time.time()-t_start:.1f}s ===", flush=True)
    print(f"Total Scholars:              {stats_summary['total_scholars']:,}", flush=True)
    print(f"Total Advisor-Student Edges: {stats_summary['total_edges']:,}", flush=True)
    print(f"Verified Official Theses:    {stats_summary['total_dissertations']:,}", flush=True)
    print(f"Total Thesis Titles (All):   {len(theses_map):,}", flush=True)
    print(f"Total Gzipped Payload:       {total_mb:.2f} MB", flush=True)
    for rb in stats_summary["repo_breakdown"]:
        print(f"  - {rb['source_repo']}: {rb['count']:,}", flush=True)

    for label, key, mgp in [
        ("Leyi Zhu", "leyi zhu", None),
        ("Tianrui Dai", "tianrui dai", None),
        ("Yiping Lu", "yiping lu", None),
        ("Lexing Ying", "lexing ying", "111539"),
        ("Jose Blanchet", "jose blanchet", "87045"),
        ("Terence Tao", "terence tao", "43967"),
        ("Leonhard Euler", "leonhard euler", "38586"),
        ("Pat Hanrahan", "pat hanrahan", "70976"),
        ("Carl Friedrich Gauss", "carl friedrich gauss", "18231"),
    ]:
        idx = mgp_to_idx.get(mgp) if mgp else (norm_to_indices.get(key) or [None])[0]
        if idx is None:
            print(f"  [WARN] {label} not found!")
            continue
        adv_names = [n_arr[a] for (a, s) in edge_set if s == idx]
        stu_cnt = sum(1 for (a, s) in edge_set if a == idx)
        print(f"  [OK] #{idx} {n_arr[idx]} ({univ_list[ui_arr[idx]] if ui_arr[idx]>=0 else '—'}, {y_arr[idx] or '—'}) | advisors={adv_names[:4]} | students={stu_cnt}")


if __name__ == "__main__":
    main()
