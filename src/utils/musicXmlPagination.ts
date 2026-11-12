import { OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import type { NoteMetadata } from "../types/api";

export function buildMeasurePitchQueues(
  notesMetadata: NoteMetadata[]
): Map<string, NoteMetadata[]> {
  const queues = new Map<string, NoteMetadata[]>();
  const sorted = [...notesMetadata]
    .filter((n) => !n.deleted)
    .sort((a, b) => a.onset_sec - b.onset_sec);
  for (const n of sorted) {
    const key = `${n.measure}:${n.midi}`;
    const list = queues.get(key);
    if (list) list.push(n);
    else queues.set(key, [n]);
  }
  return queues;
}

export function resolveGraphicalNoteElements(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gNote: any,
  scopeRoot: ParentNode
): { liveEl: SVGGElement; headEl: SVGGElement } | null {
  const svgNoteEl = gNote.getSVGGElement?.() as SVGGElement | undefined;
  const svgId = gNote.getSVGId?.() as string | undefined;
  const liveEl =
    (svgId ? (scopeRoot.querySelector(`#vf-${svgId}`) as SVGGElement | null) : null) || svgNoteEl;
  if (!liveEl) return null;

  const noteGroup = Array.from(liveEl.children).find((c) => c.classList.contains("vf-note"));
  const noteHeads = (
    noteGroup
      ? Array.from(noteGroup.children).filter((c) => c.classList.contains("vf-notehead"))
      : Array.from(liveEl.querySelectorAll(".vf-notehead"))
  ) as SVGGElement[];
  const vfIdxRaw = gNote.vfnoteIndex ?? gNote.vfnote?.[1];
  const vfIdx = typeof vfIdxRaw === "number" ? vfIdxRaw : null;
  const headEl =
    (vfIdx !== null && vfIdx >= 0 && vfIdx < noteHeads.length ? noteHeads[vfIdx] : null) ||
    (noteHeads.length === 1 ? noteHeads[0] : null) ||
    liveEl;
  return { liveEl, headEl };
}

export function matchAndColorGraphicalNote(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gNote: any,
  liveEl: SVGGElement,
  headEl: SVGGElement,
  mNumber: number,
  isBass: boolean,
  reviewQueues: Map<string, NoteMetadata[]>,
  consumedCounts: Map<string, number>
): { matchedMeta: NoteMetadata | undefined; colorHex: string | null } {
  const srcNote = gNote.sourceNote;
  if (srcNote?.isRest?.()) return { matchedMeta: undefined, colorHex: null };

  const halfTone = srcNote?.halfTone;
  const midi = typeof halfTone === "number" ? Math.round(halfTone) + 12 : null;
  let matchedMeta: NoteMetadata | undefined;
  if (midi !== null) {
    const lookupKey = `${mNumber}:${midi}`;
    const queue = reviewQueues.get(lookupKey);
    if (queue && queue.length > 0) {
      const used = consumedCounts.get(lookupKey) ?? 0;
      matchedMeta = queue[Math.min(used, queue.length - 1)];
      consumedCounts.set(lookupKey, used + 1);
    }
  }

  if (isBass && !liveEl.dataset.bassStyled) {
    liveEl.dataset.bassStyled = "1";
    liveEl.querySelectorAll("path, ellipse, rect").forEach((node) => {
      node.setAttribute("fill", "#3B6E8C");
      node.setAttribute("stroke", "#3B6E8C");
    });
  }
  const colorHex = matchedMeta?.needs_review ? "#C87D20" : isBass ? "#3B6E8C" : null;
  if (colorHex && (headEl !== liveEl || matchedMeta?.needs_review)) {
    headEl.querySelectorAll("path, ellipse, rect").forEach((node) => {
      node.setAttribute("fill", colorHex);
      node.setAttribute("stroke", colorHex);
    });
  }
  return { matchedMeta, colorHex };
}

export interface MusicXmlPageChunk {
  xml: string;
  startMeasure: number;
  endMeasure: number;
  pageNumber: number;
  totalPages: number;
}

interface PartAttrState {
  divisions?: Element;
  key?: Element;
  time?: Element;
  staves?: Element;
  clefs: Map<string, Element>;
}

function cloneAttrState(src: PartAttrState): PartAttrState {
  const clefs = new Map<string, Element>();
  src.clefs.forEach((el, k) => clefs.set(k, el.cloneNode(true) as Element));
  return {
    divisions: src.divisions ? (src.divisions.cloneNode(true) as Element) : undefined,
    key: src.key ? (src.key.cloneNode(true) as Element) : undefined,
    time: src.time ? (src.time.cloneNode(true) as Element) : undefined,
    staves: src.staves ? (src.staves.cloneNode(true) as Element) : undefined,
    clefs,
  };
}

function updateAttrStateFromMeasure(state: PartAttrState, measureEl: Element): void {
  const attrsList = Array.from(measureEl.children).filter(
    (el) => el.tagName.toLowerCase() === "attributes"
  );
  for (const attrs of attrsList) {
    for (const child of Array.from(attrs.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === "divisions") {
        state.divisions = child.cloneNode(true) as Element;
      } else if (tag === "key") {
        state.key = child.cloneNode(true) as Element;
      } else if (tag === "time") {
        state.time = child.cloneNode(true) as Element;
      } else if (tag === "staves") {
        state.staves = child.cloneNode(true) as Element;
      } else if (tag === "clef") {
        const num = child.getAttribute("number") || "1";
        state.clefs.set(num, child.cloneNode(true) as Element);
      }
    }
  }
}

function injectActiveAttributesIntoFirstMeasure(
  doc: Document,
  measureEl: Element,
  state: PartAttrState,
  isContinuationPage: boolean
): void {
  let attrsEl = Array.from(measureEl.children).find(
    (el) => el.tagName.toLowerCase() === "attributes"
  );
  const existingChildren = attrsEl ? Array.from(attrsEl.children) : [];

  if (!attrsEl) {
    attrsEl = doc.createElement("attributes");
    const firstNonPrint = Array.from(measureEl.children).find(
      (el) => el.tagName.toLowerCase() !== "print"
    );
    measureEl.insertBefore(attrsEl, firstNonPrint || null);
  } else {
    while (attrsEl.firstChild) {
      attrsEl.removeChild(attrsEl.firstChild);
    }
  }

  const pickOrState = (tag: string, fallback?: Element): Element | undefined => {
    const existing = existingChildren.find((c) => c.tagName.toLowerCase() === tag);
    if (existing) return existing;
    return fallback ? (fallback.cloneNode(true) as Element) : undefined;
  };

  const divEl = pickOrState("divisions", state.divisions);
  if (divEl) attrsEl.appendChild(divEl);

  const keyEl = pickOrState("key", state.key);
  if (keyEl) attrsEl.appendChild(keyEl);

  const timeEl = pickOrState("time", state.time);
  if (timeEl) {
    if (isContinuationPage && !existingChildren.some((c) => c.tagName.toLowerCase() === "time")) {
      timeEl.setAttribute("print-object", "no");
    }
    attrsEl.appendChild(timeEl);
  }

  const stavesEl = pickOrState("staves", state.staves);
  if (stavesEl) attrsEl.appendChild(stavesEl);

  // Merge clefs preserving sorted clef number order ("1", "2", ...)
  const mergedClefs = new Map<string, Element>();
  state.clefs.forEach((el, k) => mergedClefs.set(k, el.cloneNode(true) as Element));
  for (const c of existingChildren) {
    if (c.tagName.toLowerCase() === "clef") {
      mergedClefs.set(c.getAttribute("number") || "1", c);
    }
  }
  const clefKeys = Array.from(mergedClefs.keys()).sort();
  for (const ck of clefKeys) {
    const cel = mergedClefs.get(ck);
    if (cel) attrsEl.appendChild(cel);
  }

  const handledTags = new Set(["divisions", "key", "time", "staves", "clef"]);
  for (const c of existingChildren) {
    if (!handledTags.has(c.tagName.toLowerCase())) {
      attrsEl.appendChild(c);
    }
  }
}

function getNotePitchKey(noteEl: Element): string | null {
  const pitchEl = Array.from(noteEl.children).find((c) => c.tagName.toLowerCase() === "pitch");
  if (!pitchEl) return null;
  const step = pitchEl.querySelector("step")?.textContent?.trim() || "";
  const alter = pitchEl.querySelector("alter")?.textContent?.trim() || "0";
  const oct = pitchEl.querySelector("octave")?.textContent?.trim() || "4";
  const staff =
    Array.from(noteEl.children).find((c) => c.tagName.toLowerCase() === "staff")?.textContent?.trim() ||
    "1";
  return `${staff}:${step}${alter}:${oct}`;
}

function removeTieTypeFromNote(noteEl: Element, tieType: "start" | "stop"): void {
  Array.from(noteEl.children)
    .filter((c) => c.tagName.toLowerCase() === "tie" && c.getAttribute("type") === tieType)
    .forEach((c) => c.remove());

  const notations = Array.from(noteEl.children).filter(
    (c) => c.tagName.toLowerCase() === "notations"
  );
  for (const n of notations) {
    Array.from(n.children)
      .filter((c) => c.tagName.toLowerCase() === "tied" && c.getAttribute("type") === tieType)
      .forEach((c) => c.remove());
    if (n.children.length === 0) {
      n.remove();
    }
  }
}

function sanitizeChunkTiesForPart(partEl: Element): void {
  const openTies = new Map<string, Element>();
  const measures = Array.from(partEl.children).filter(
    (el) => el.tagName.toLowerCase() === "measure"
  );

  for (const m of measures) {
    const notes = Array.from(m.children).filter((el) => el.tagName.toLowerCase() === "note");
    for (const noteEl of notes) {
      const key = getNotePitchKey(noteEl);
      if (!key) continue;
      const tieTags = Array.from(noteEl.children).filter(
        (c) => c.tagName.toLowerCase() === "tie"
      );
      const hasStop = tieTags.some((t) => t.getAttribute("type") === "stop");
      const hasStart = tieTags.some((t) => t.getAttribute("type") === "start");

      if (hasStop) {
        if (openTies.has(key)) {
          openTies.delete(key);
        } else {
          // Cross-page incoming tie: remove dangling "stop" cleanly
          removeTieTypeFromNote(noteEl, "stop");
        }
      }
      if (hasStart) {
        openTies.set(key, noteEl);
      }
    }
  }

  // Strip unmatched trailing "start" ties that cross into next PDF page
  openTies.forEach((noteEl) => {
    removeTieTypeFromNote(noteEl, "start");
  });
}

const PRINT_HOST_WIDTH_PX = 940;
const PRINT_CONTENT_WIDTH_MM = 194; // A4 portrait (210mm) - 2 * 8mm @page margin
const PAGE1_MAX_SVG_HEIGHT_MM = 247;
const PAGE_N_MAX_SVG_HEIGHT_MM = 264;
const PAGE_PACK_SAFETY_MM = 0;
const PAGE_VERTICAL_PAD_MM = 2.5;

export interface MeasureRangeSpec {
  startIdx: number;
  endIdx: number;
  systemBreakOffsets?: number[];
}

interface MeasuredSystemRange {
  startIdx: number;
  endIdx: number;
  topMm: number;
  bottomMm: number;
}

interface MeasureSliceContext {
  srcDoc: Document;
  partMeasures: Element[][];
  totalMeasures: number;
  attrStatesBefore: PartAttrState[][];
}

function configurePrintOsmdRules(osmd: OpenSheetMusicDisplay): void {
  const rules = osmd.EngravingRules;
  rules.PageTopMargin = 0.8;
  rules.PageTopMarginNarrow = 0.8;
  rules.PageBottomMargin = 0.8;
  rules.PageLeftMargin = 2.0;
  rules.PageRightMargin = 1.2;
  rules.MinimumDistanceBetweenSystems = 3.0;
  rules.MinSkyBottomDistBetweenSystems = 1.8;
}

function normalizeChunkMeasureBreaks(
  doc: Document,
  measures: Element[],
  systemBreakOffsets?: number[]
): void {
  const ns = doc.documentElement?.namespaceURI || null;
  const breakSet =
    systemBreakOffsets && systemBreakOffsets.length > 0
      ? new Set(systemBreakOffsets.filter((offset) => offset > 0 && offset < measures.length))
      : null;

  for (let i = 0; i < measures.length; i++) {
    const m = measures[i];
    const printEls = Array.from(m.children).filter(
      (el) => el.tagName.toLowerCase() === "print"
    );
    for (const p of printEls) {
      p.removeAttribute("new-page");
      p.removeAttribute("new-system");
      if (p.attributes.length === 0 && p.children.length === 0) {
        p.remove();
      }
    }
    if (breakSet && breakSet.has(i)) {
      const printEl = ns ? doc.createElementNS(ns, "print") : doc.createElement("print");
      printEl.setAttribute("new-system", "yes");
      m.insertBefore(printEl, m.firstChild);
    }
  }
}

function serializeXmlDoc(doc: Document, serializer: XMLSerializer): string {
  const rawSerialized = serializer.serializeToString(doc);
  return rawSerialized.trimStart().startsWith("<?xml")
    ? rawSerialized
    : `<?xml version="1.0" encoding="UTF-8"?>\n${rawSerialized}`;
}

function prepareMeasureSliceContext(musicxml: string): MeasureSliceContext | null {
  const parser = new DOMParser();
  const srcDoc = parser.parseFromString(musicxml, "application/xml");
  if (srcDoc.querySelector("parsererror")) {
    return null;
  }

  const srcRoot = srcDoc.documentElement;
  if (!srcRoot || srcRoot.tagName.toLowerCase() !== "score-partwise") {
    return null;
  }

  const srcParts = Array.from(srcRoot.children).filter(
    (el) => el.tagName.toLowerCase() === "part"
  );
  if (srcParts.length === 0) {
    return null;
  }

  const partMeasures = srcParts.map((p) =>
    Array.from(p.children).filter((el) => el.tagName.toLowerCase() === "measure")
  );
  const totalMeasures = Math.max(...partMeasures.map((ms) => ms.length), 0);
  if (totalMeasures === 0) {
    return null;
  }

  const attrStatesBefore: PartAttrState[][] = srcParts.map((_, pIdx) => {
    const states: PartAttrState[] = [];
    const running: PartAttrState = { clefs: new Map() };
    const ms = partMeasures[pIdx] || [];
    for (let mIdx = 0; mIdx < totalMeasures; mIdx++) {
      states.push(cloneAttrState(running));
      if (ms[mIdx]) {
        updateAttrStateFromMeasure(running, ms[mIdx]);
      }
    }
    return states;
  });

  return {
    srcDoc,
    partMeasures,
    totalMeasures,
    attrStatesBefore,
  };
}

function sliceChunkFromContext(
  ctx: MeasureSliceContext,
  range: MeasureRangeSpec,
  pageNumber: number,
  totalPages: number,
  serializer: XMLSerializer
): MusicXmlPageChunk {
  const startIdx = Math.max(0, Math.min(ctx.totalMeasures - 1, range.startIdx));
  const endIdx = Math.max(startIdx + 1, Math.min(ctx.totalMeasures, range.endIdx));

  const chunkDoc = ctx.srcDoc.cloneNode(true) as Document;
  const chunkRoot = chunkDoc.documentElement;
  const chunkParts = Array.from(chunkRoot.children).filter(
    (el) => el.tagName.toLowerCase() === "part"
  );

  for (let pIdx = 0; pIdx < chunkParts.length; pIdx++) {
    const chunkPart = chunkParts[pIdx];
    const srcMs = ctx.partMeasures[pIdx] || [];
    const preState = cloneAttrState(
      ctx.attrStatesBefore[pIdx][startIdx] || { clefs: new Map() }
    );

    while (chunkPart.firstChild) {
      chunkPart.removeChild(chunkPart.firstChild);
    }

    const sliceMeasures: Element[] = [];
    for (let mIdx = startIdx; mIdx < endIdx; mIdx++) {
      const origM = srcMs[mIdx];
      if (!origM) continue;
      sliceMeasures.push(chunkDoc.importNode(origM, true));
    }

    if (sliceMeasures.length > 0) {
      normalizeChunkMeasureBreaks(
        chunkDoc,
        sliceMeasures,
        pIdx === 0 ? range.systemBreakOffsets : undefined
      );
      injectActiveAttributesIntoFirstMeasure(
        chunkDoc,
        sliceMeasures[0],
        preState,
        startIdx > 0
      );
      for (const sm of sliceMeasures) {
        chunkPart.appendChild(sm);
      }
      sanitizeChunkTiesForPart(chunkPart);
    }
  }

  const firstMs = ctx.partMeasures[0] || [];
  const firstM = firstMs[startIdx];
  const lastM = firstMs[Math.max(startIdx, endIdx - 1)];
  const startMeasureNum = Number(firstM?.getAttribute("number")) || startIdx + 1;
  const endMeasureNum = Number(lastM?.getAttribute("number")) || endIdx;

  return {
    xml: serializeXmlDoc(chunkDoc, serializer),
    startMeasure: startMeasureNum,
    endMeasure: endMeasureNum,
    pageNumber,
    totalPages,
  };
}

export function splitMusicXmlIntoMeasureRanges(
  musicxml: string,
  ranges: MeasureRangeSpec[]
): MusicXmlPageChunk[] {
  try {
    const ctx = prepareMeasureSliceContext(musicxml);
    if (!ctx || ranges.length === 0) {
      return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
    }
    const serializer = new XMLSerializer();
    return ranges.map((r, idx) =>
      sliceChunkFromContext(ctx, r, idx + 1, ranges.length, serializer)
    );
  } catch (err) {
    console.warn("splitMusicXmlIntoMeasureRanges fallback:", err);
    return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
  }
}

export function splitMusicXmlIntoPageChunks(
  musicxml: string,
  measuresPerPage = 16
): MusicXmlPageChunk[] {
  try {
    const ctx = prepareMeasureSliceContext(musicxml);
    if (!ctx) {
      return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
    }

    const safePerPage = Math.max(1, measuresPerPage);
    const totalPages = Math.max(1, Math.ceil(ctx.totalMeasures / safePerPage));
    const ranges: MeasureRangeSpec[] = [];
    for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
      const startIdx = pageIdx * safePerPage;
      const endIdx = Math.min(ctx.totalMeasures, startIdx + safePerPage);
      ranges.push({ startIdx, endIdx });
    }
    const serializer = new XMLSerializer();
    return ranges.map((r, idx) =>
      sliceChunkFromContext(ctx, r, idx + 1, ranges.length, serializer)
    );
  } catch (err) {
    console.warn("splitMusicXmlIntoPageChunks fallback:", err);
    return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
  }
}

function buildPrintMeasureRangeSpec(group: MeasuredSystemRange[]): MeasureRangeSpec {
  const startIdx = group[0].startIdx;
  const endIdx = group[group.length - 1].endIdx;
  const systemBreakOffsets = group
    .slice(1)
    .map((sys) => sys.startIdx - startIdx)
    .filter((offset) => offset > 0);
  return { startIdx, endIdx, systemBreakOffsets };
}

function createOffscreenOsmdHost(widthPx: number): HTMLDivElement {
  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.left = "-99999px";
  host.style.top = "0";
  host.style.width = `${widthPx}px`;
  host.style.background = "#FFFFFF";
  host.style.color = "#000000";
  host.style.opacity = "0";
  host.style.pointerEvents = "none";
  document.body.appendChild(host);
  return host;
}

async function packScoreSystemsForA4(
  ctx: MeasureSliceContext,
  serializer: XMLSerializer
): Promise<MeasuredSystemRange[][]> {
  const fallback: MeasuredSystemRange[][] = [
    [{ startIdx: 0, endIdx: ctx.totalMeasures, topMm: 0, bottomMm: 60 }],
  ];
  const fullDoc = ctx.srcDoc.cloneNode(true) as Document;
  const fullParts = Array.from(fullDoc.documentElement.children).filter(
    (el) => el.tagName.toLowerCase() === "part"
  );
  for (const part of fullParts) {
    const ms = Array.from(part.children).filter(
      (el) => el.tagName.toLowerCase() === "measure"
    );
    normalizeChunkMeasureBreaks(fullDoc, ms);
  }
  const normalizedXml = serializeXmlDoc(fullDoc, serializer);

  const measureHost = createOffscreenOsmdHost(PRINT_HOST_WIDTH_PX);
  try {
    const measureOsmd = new OpenSheetMusicDisplay(measureHost, {
      autoResize: false,
      backend: "svg",
      drawTitle: false,
      drawSubtitle: false,
      drawComposer: false,
      drawPartNames: false,
      drawCredits: false,
      drawingParameters: "default",
      newSystemFromXML: false,
      pageFormat: "Endless",
    });
    await measureOsmd.load(normalizedXml);
    configurePrintOsmdRules(measureOsmd);
    measureOsmd.Zoom = 1.0;
    measureOsmd.render();

    const firstPage = measureOsmd.GraphicSheet?.MusicPages?.[0];
    const musicSystems = firstPage?.MusicSystems || [];
    const sourceMeasures = measureOsmd.Sheet?.SourceMeasures || [];
    if (musicSystems.length === 0 || sourceMeasures.length === 0) {
      return fallback;
    }

    const svg = measureHost.querySelector("svg");
    const vb = svg?.viewBox?.baseVal;
    const svgBaseW =
      (vb && vb.width > 0
        ? vb.width
        : Number.parseFloat(svg?.getAttribute("width") || "0")) || PRINT_HOST_WIDTH_PX;
    const pageWidthUnits = firstPage?.PositionAndShape?.Size?.width || 0;
    const mmPerOsmdUnit =
      pageWidthUnits > 0
        ? PRINT_CONTENT_WIDTH_MM / pageWidthUnits
        : (10 * PRINT_CONTENT_WIDTH_MM) / svgBaseW;

    const smIndexMap = new Map<unknown, number>();
    sourceMeasures.forEach((sm, idx) => smIndexMap.set(sm, idx));

    const measuredSystems: MeasuredSystemRange[] = [];
    let cursorIdx = 0;

    for (const sys of musicSystems) {
      if (cursorIdx >= ctx.totalMeasures) break;
      const gms = (sys.GraphicalMeasures || [])
        .flat()
        .filter((gm) => gm && !gm.IsExtraGraphicalMeasure && gm.parentSourceMeasure);

      let maxIdx = -1;
      for (const gm of gms) {
        const mappedIdx = smIndexMap.get(gm.parentSourceMeasure);
        if (typeof mappedIdx === "number" && mappedIdx > maxIdx) {
          maxIdx = mappedIdx;
        }
      }

      const endIdx =
        maxIdx >= cursorIdx
          ? Math.min(ctx.totalMeasures, maxIdx + 1)
          : Math.min(ctx.totalMeasures, cursorIdx + 1);
      const ps = sys.PositionAndShape;
      const topMm = (ps.AbsolutePosition.y + ps.BorderTop) * mmPerOsmdUnit;
      const bottomMm = (ps.AbsolutePosition.y + ps.BorderBottom) * mmPerOsmdUnit;

      measuredSystems.push({
        startIdx: cursorIdx,
        endIdx,
        topMm,
        bottomMm: Math.max(topMm + 12, bottomMm),
      });
      cursorIdx = endIdx;
    }

    if (measuredSystems.length === 0) {
      return fallback;
    }
    if (cursorIdx < ctx.totalMeasures) {
      measuredSystems[measuredSystems.length - 1].endIdx = ctx.totalMeasures;
    }

    const pageGroups: MeasuredSystemRange[][] = [];
    let currentGroup: MeasuredSystemRange[] = [];

    for (const sys of measuredSystems) {
      const targetMaxMm =
        (pageGroups.length === 0 ? PAGE1_MAX_SVG_HEIGHT_MM : PAGE_N_MAX_SVG_HEIGHT_MM) -
        PAGE_PACK_SAFETY_MM;
      if (currentGroup.length > 0) {
        const projectedHeightMm =
          sys.bottomMm - currentGroup[0].topMm + PAGE_VERTICAL_PAD_MM;
        if (projectedHeightMm > targetMaxMm) {
          pageGroups.push(currentGroup);
          currentGroup = [sys];
          continue;
        }
      }
      currentGroup.push(sys);
    }

    if (currentGroup.length > 0) {
      pageGroups.push(currentGroup);
    }
    return pageGroups.length > 0 ? pageGroups : fallback;
  } catch (err) {
    console.warn("packScoreSystemsForA4 fallback:", err);
    return fallback;
  } finally {
    measureHost.remove();
  }
}

export interface PaginatedPrintParams {
  title: string;
  composerSubtitle?: string;
  detectedKey: string;
  detectedTimeSignature: string;
  averageBpm: number;
  tempoUnitSymbol: string;
  musicxmlContent: string;
  notesMetadata: NoteMetadata[];
}

export async function preparePaginatedPrintRoot(
  params: PaginatedPrintParams
): Promise<() => void> {
  let printRoot = document.getElementById("p2s-print-root") as HTMLDivElement | null;
  if (!printRoot) {
    printRoot = document.createElement("div");
    printRoot.id = "p2s-print-root";
    printRoot.className = "hidden print:block";
    document.body.appendChild(printRoot);
  }

  const cleanup = () => {
    document.documentElement.classList.remove("p2s-has-print-pages");
    if (printRoot) {
      printRoot.innerHTML = "";
    }
  };

  printRoot.innerHTML = "";
  const ctx = prepareMeasureSliceContext(params.musicxmlContent);
  const serializer = new XMLSerializer();
  const pageGroups = ctx
    ? await packScoreSystemsForA4(ctx, serializer)
    : null;
  const fallbackChunks = pageGroups
    ? null
    : splitMusicXmlIntoPageChunks(params.musicxmlContent, 16);

  const reviewQueues = buildMeasurePitchQueues(params.notesMetadata);
  const consumedCounts = new Map<string, number>();
  const footerPageSpans: HTMLSpanElement[] = [];

  const totalPageSlots = () =>
    pageGroups ? pageGroups.length : fallbackChunks ? fallbackChunks.length : 1;

  for (let idx = 0; idx < totalPageSlots(); idx++) {
    const chunk =
      ctx && pageGroups
        ? sliceChunkFromContext(
            ctx,
            buildPrintMeasureRangeSpec(pageGroups[idx]),
            idx + 1,
            pageGroups.length,
            serializer
          )
        : fallbackChunks![idx];

    const tempHost = createOffscreenOsmdHost(PRINT_HOST_WIDTH_PX);

    try {
      const chunkOsmd = new OpenSheetMusicDisplay(tempHost, {
        autoResize: false,
        backend: "svg",
        drawTitle: false,
        drawSubtitle: false,
        drawComposer: false,
        drawPartNames: false,
        drawCredits: false,
        drawingParameters: "default",
        newSystemFromXML: true,
        pageFormat: "Endless",
      });
      await chunkOsmd.load(chunk.xml);
      configurePrintOsmdRules(chunkOsmd);
      chunkOsmd.Zoom = 1.0;
      chunkOsmd.render();

      const maxSvgHeightMm =
        idx === 0 ? PAGE1_MAX_SVG_HEIGHT_MM : PAGE_N_MAX_SVG_HEIGHT_MM;
      const svgs = Array.from(tempHost.querySelectorAll("svg"));
      const svgMetrics = svgs.map((svg) => {
        const vb = svg.viewBox?.baseVal;
        const attrW = Number.parseFloat(svg.getAttribute("width") || "0");
        const attrH = Number.parseFloat(svg.getAttribute("height") || "0");
        const baseW = (vb && vb.width > 0 ? vb.width : attrW) || PRINT_HOST_WIDTH_PX;
        const baseH = (vb && vb.height > 0 ? vb.height : attrH) || 560;
        return {
          svg,
          baseW,
          baseH,
          fullWidthHeightMm: (baseH / baseW) * PRINT_CONTENT_WIDTH_MM,
        };
      });
      const totalFullWidthHeightMm = svgMetrics.reduce(
        (acc, item) => acc + item.fullWidthHeightMm,
        0
      );

      // Re-flow trailing system to next page if re-rendering with leading clef/key pushes height > 6% over A4 limit
      if (
        pageGroups &&
        pageGroups[idx].length > 1 &&
        totalFullWidthHeightMm > maxSvgHeightMm * 1.06
      ) {
        const overflowSys = pageGroups[idx].pop()!;
        if (idx + 1 < pageGroups.length) {
          pageGroups[idx + 1].unshift(overflowSys);
        } else {
          pageGroups.push([overflowSys]);
        }
        idx--;
        continue;
      }

      const mList = chunkOsmd.GraphicSheet?.MeasureList || [];
      for (let mIdx = 0; mIdx < mList.length; mIdx++) {
        const staves = mList[mIdx];
        if (!staves || staves.length === 0) continue;
        const validMeasure = staves.find(Boolean);
        const mNumber =
          (validMeasure && validMeasure.MeasureNumber > 0
            ? validMeasure.MeasureNumber
            : chunk.startMeasure + mIdx);
        for (let sIdx = 0; sIdx < staves.length; sIdx++) {
          const gMeasure = staves[sIdx];
          if (!gMeasure) continue;
          const isBass = sIdx === 1;
          for (const se of gMeasure.staffEntries) {
            for (const gve of se.graphicalVoiceEntries) {
              for (const gNote of gve.notes) {
                const resolved = resolveGraphicalNoteElements(gNote, tempHost);
                if (!resolved) continue;
                matchAndColorGraphicalNote(
                  gNote,
                  resolved.liveEl,
                  resolved.headEl,
                  mNumber,
                  isBass,
                  reviewQueues,
                  consumedCounts
                );
              }
            }
          }
        }
      }

      const pageWrapper = document.createElement("section");
      pageWrapper.className = "print-page-sheet";
      pageWrapper.dataset.startMeasure = String(chunk.startMeasure);
      pageWrapper.dataset.endMeasure = String(chunk.endMeasure);

      if (idx === 0) {
        const headerDiv = document.createElement("div");
        headerDiv.style.display = "flex";
        headerDiv.style.alignItems = "flex-end";
        headerDiv.style.justifyContent = "space-between";
        headerDiv.style.borderBottom = "1px solid rgba(128, 125, 118, 0.35)";
        headerDiv.style.paddingBottom = "8px";
        headerDiv.style.marginBottom = "10px";

        const leftDiv = document.createElement("div");
        const h1 = document.createElement("h1");
        h1.className = "serif-music text-2xl font-bold tracking-tight";
        h1.style.color = "#1C1B18";
        h1.textContent = params.title;
        const metaP = document.createElement("p");
        metaP.className = "text-xs mt-1";
        metaP.style.color = "#5A574F";
        metaP.textContent = `调号：${params.detectedKey} · 拍号：${params.detectedTimeSignature} · 速度：${params.tempoUnitSymbol} = ${Math.round(
          params.averageBpm
        )}`;
        leftDiv.appendChild(h1);
        leftDiv.appendChild(metaP);
        headerDiv.appendChild(leftDiv);

        if (params.composerSubtitle) {
          const rightDiv = document.createElement("div");
          rightDiv.className = "serif-music text-sm font-medium";
          rightDiv.style.color = "#1C1B18";
          rightDiv.textContent = params.composerSubtitle;
          headerDiv.appendChild(rightDiv);
        }
        pageWrapper.appendChild(headerDiv);
      }

      const pageBody = document.createElement("div");
      pageBody.style.width = "100%";

      const widthPct =
        totalFullWidthHeightMm > maxSvgHeightMm
          ? Math.max(60, (maxSvgHeightMm / totalFullWidthHeightMm) * 100)
          : 100;

      for (const { svg, baseW, baseH } of svgMetrics) {
        svg.setAttribute("viewBox", `0 0 ${baseW} ${baseH}`);
        svg.removeAttribute("width");
        svg.removeAttribute("height");
        svg.style.width = `${widthPct.toFixed(2)}%`;
        svg.style.height = "auto";
        svg.style.maxWidth = "100%";
        svg.style.margin = widthPct < 100 ? "0 auto" : "0";
        svg.style.display = "block";
        pageBody.appendChild(svg);
      }

      pageWrapper.appendChild(pageBody);

      const footer = document.createElement("div");
      footer.style.marginTop = "auto";
      footer.style.paddingTop = "6px";
      footer.style.display = "flex";
      footer.style.justifyContent = "space-between";
      footer.style.fontSize = "10px";
      footer.style.color = "#6F6C64";
      const leftRange = document.createElement("span");
      leftRange.textContent = `第 ${chunk.startMeasure}–${chunk.endMeasure} 小节`;
      const rightPage = document.createElement("span");
      footerPageSpans.push(rightPage);
      footer.appendChild(leftRange);
      footer.appendChild(rightPage);
      pageWrapper.appendChild(footer);

      printRoot.appendChild(pageWrapper);
    } finally {
      tempHost.remove();
    }
  }

  const finalTotalPages = footerPageSpans.length || 1;
  footerPageSpans.forEach((span, i) => {
    span.textContent = `${i + 1} / ${finalTotalPages}`;
  });

  document.documentElement.classList.add("p2s-has-print-pages");
  return cleanup;
}
