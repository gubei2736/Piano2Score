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

function normalizeChunkMeasureBreaks(
  doc: Document,
  measures: Element[],
  insertSystemBreak: boolean
): void {
  const ns = doc.documentElement?.namespaceURI || null;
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
    // 2 measures on top grand-staff system + 2 measures on bottom grand-staff system
    if (insertSystemBreak && i === 2 && measures.length >= 3) {
      const printEl = ns ? doc.createElementNS(ns, "print") : doc.createElement("print");
      printEl.setAttribute("new-system", "yes");
      m.insertBefore(printEl, m.firstChild);
    }
  }
}

export function splitMusicXmlIntoPageChunks(
  musicxml: string,
  measuresPerPage = 4
): MusicXmlPageChunk[] {
  const safePerPage = Math.max(1, measuresPerPage);
  try {
    const parser = new DOMParser();
    const srcDoc = parser.parseFromString(musicxml, "application/xml");
    if (srcDoc.querySelector("parsererror")) {
      return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
    }

    const srcRoot = srcDoc.documentElement;
    if (!srcRoot || srcRoot.tagName.toLowerCase() !== "score-partwise") {
      return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
    }

    const srcParts = Array.from(srcRoot.children).filter(
      (el) => el.tagName.toLowerCase() === "part"
    );
    if (srcParts.length === 0) {
      return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
    }

    const partMeasures = srcParts.map((p) =>
      Array.from(p.children).filter((el) => el.tagName.toLowerCase() === "measure")
    );
    const totalMeasures = Math.max(...partMeasures.map((ms) => ms.length), 0);
    if (totalMeasures === 0) {
      return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
    }

    const totalPages = Math.max(1, Math.ceil(totalMeasures / safePerPage));
    const attrStates: PartAttrState[] = srcParts.map(() => ({ clefs: new Map() }));
    const serializer = new XMLSerializer();
    const chunks: MusicXmlPageChunk[] = [];

    for (let pageIdx = 0; pageIdx < totalPages; pageIdx++) {
      const startIdx = pageIdx * safePerPage;
      const endIdx = Math.min(totalMeasures, startIdx + safePerPage);

      const chunkDoc = srcDoc.cloneNode(true) as Document;
      const chunkRoot = chunkDoc.documentElement;
      const chunkParts = Array.from(chunkRoot.children).filter(
        (el) => el.tagName.toLowerCase() === "part"
      );

      for (let pIdx = 0; pIdx < chunkParts.length; pIdx++) {
        const chunkPart = chunkParts[pIdx];
        const srcMs = partMeasures[pIdx] || [];
        const preState = cloneAttrState(attrStates[pIdx]);

        // Clear all existing children inside this part clone
        while (chunkPart.firstChild) {
          chunkPart.removeChild(chunkPart.firstChild);
        }

        const sliceMeasures: Element[] = [];
        for (let mIdx = startIdx; mIdx < endIdx; mIdx++) {
          const origM = srcMs[mIdx];
          if (!origM) continue;
          const mClone = chunkDoc.importNode(origM, true);
          updateAttrStateFromMeasure(attrStates[pIdx], origM);
          sliceMeasures.push(mClone);
        }

        if (sliceMeasures.length > 0) {
          normalizeChunkMeasureBreaks(chunkDoc, sliceMeasures, pIdx === 0);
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

      const firstMs = partMeasures[0] || [];
      const firstM = firstMs[startIdx];
      const lastM = firstMs[Math.max(startIdx, endIdx - 1)];
      const startMeasureNum = Number(firstM?.getAttribute("number")) || startIdx + 1;
      const endMeasureNum = Number(lastM?.getAttribute("number")) || endIdx;
      const rawSerialized = serializer.serializeToString(chunkDoc);
      const chunkXml = rawSerialized.trimStart().startsWith("<?xml")
        ? rawSerialized
        : `<?xml version="1.0" encoding="UTF-8"?>\n${rawSerialized}`;

      chunks.push({
        xml: chunkXml,
        startMeasure: startMeasureNum,
        endMeasure: endMeasureNum,
        pageNumber: pageIdx + 1,
        totalPages,
      });
    }

    return chunks;
  } catch (err) {
    console.warn("splitMusicXmlIntoPageChunks fallback:", err);
    return [{ xml: musicxml, startMeasure: 1, endMeasure: 1, pageNumber: 1, totalPages: 1 }];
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
  const chunks = splitMusicXmlIntoPageChunks(params.musicxmlContent, 4);
  const reviewQueues = buildMeasurePitchQueues(params.notesMetadata);
  const consumedCounts = new Map<string, number>();

  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx];
    const tempHost = document.createElement("div");
    tempHost.style.position = "fixed";
    tempHost.style.left = "-99999px";
    tempHost.style.top = "0";
    tempHost.style.width = "718px";
    tempHost.style.background = "#FFFFFF";
    tempHost.style.color = "#000000";
    tempHost.style.opacity = "0";
    tempHost.style.pointerEvents = "none";
    document.body.appendChild(tempHost);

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
      chunkOsmd.Zoom = 1.0;
      chunkOsmd.render();

      const mList = chunkOsmd.GraphicSheet?.MeasureList || [];
      for (let mIdx = 0; mIdx < mList.length; mIdx++) {
        const staves = mList[mIdx];
        if (!staves || staves.length === 0) continue;
        const mNumber = chunk.startMeasure + mIdx;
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

      // Guard against tall vertical chords overflowing onto a second A4 page
      const maxSvgHeightMm = idx === 0 ? 236 : 254;
      tempHost.querySelectorAll("svg").forEach((svg) => {
        const vb = svg.viewBox?.baseVal;
        const attrW = Number.parseFloat(svg.getAttribute("width") || "0");
        const attrH = Number.parseFloat(svg.getAttribute("height") || "0");
        const baseW = (vb && vb.width > 0 ? vb.width : attrW) || 718;
        const baseH = (vb && vb.height > 0 ? vb.height : attrH) || 560;
        svg.setAttribute("viewBox", `0 0 ${baseW} ${baseH}`);
        svg.removeAttribute("width");
        svg.removeAttribute("height");

        const fullWidthHeightMm = (baseH / baseW) * 190;
        const widthPct =
          fullWidthHeightMm > maxSvgHeightMm
            ? Math.max(55, (maxSvgHeightMm / fullWidthHeightMm) * 100)
            : 100;
        svg.style.width = `${widthPct.toFixed(2)}%`;
        svg.style.height = "auto";
        svg.style.maxWidth = "100%";
        svg.style.margin = widthPct < 100 ? "0 auto" : "0";
        svg.style.display = "block";
        pageBody.appendChild(svg);
      });

      pageWrapper.appendChild(pageBody);

      const footer = document.createElement("div");
      footer.style.marginTop = "8px";
      footer.style.display = "flex";
      footer.style.justifyContent = "space-between";
      footer.style.fontSize = "10px";
      footer.style.color = "#6F6C64";
      const leftRange = document.createElement("span");
      leftRange.textContent = `第 ${chunk.startMeasure}–${chunk.endMeasure} 小节`;
      const rightPage = document.createElement("span");
      rightPage.textContent = `${chunk.pageNumber} / ${chunk.totalPages}`;
      footer.appendChild(leftRange);
      footer.appendChild(rightPage);
      pageWrapper.appendChild(footer);

      printRoot.appendChild(pageWrapper);
    } finally {
      tempHost.remove();
    }
  }

  document.documentElement.classList.add("p2s-has-print-pages");
  return cleanup;
}
