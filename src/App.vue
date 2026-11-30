<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { DependencyEngine } from "@baklavajs/engine";
import { BaklavaEditor, Components, setNodePosition, useBaklava } from "@baklavajs/renderer-vue";
import type { NodeInterface } from "@baklavajs/core";
import Idef0Node from "./components/Idef0Node.vue";
import ResourceNodeVue from "./components/ResourceNode.vue";
import CompactNodeVue from "./components/CompactNode.vue";
import TmConnection from "./components/TmConnection.vue";
import TmTempConnection from "./components/TmTempConnection.vue";
import { ProcessNode } from "./nodes/ProcessNode";
import { ResourceNode } from "./nodes/ResourceNode";
import { getStoredAuthToken, getStoredEmail, setTokenCallback, openReownModal } from "./services/reownAppkit";

const baklava = useBaklava();
const showInstructions = ref(false); // Start with instructions hidden
const debugEnabled = false;
const saveStatus = ref("");
const isSaving = ref(false);
const currentFlowId = ref<string | null>(null);
const suppressAutoArrange = ref(false);

/* Mobile focus mode: all nodes render as compact chips; the node the user
   taps gets expanded and centered. expandedNodeId === null → all compact. */
const expandedNodeId = ref<string | null>(null);
let tapDown: { x: number; y: number; t: number; nodeId: string } | null = null;
let backgroundDown: { x: number; y: number } | null = null;
let viewAnimId = 0;

/* Bumped whenever node positions change, so the custom connection edges
   (TmConnection) recompute their endpoints live (dragging, arrange, focus). */
const connectionVersion = ref(0);

const COMPACT_PROCESS_WIDTH = 168;
const COMPACT_RESOURCE_WIDTH = 156;
const EXPANDED_WIDTH = 200;

const spawnVer = ref(0);
const spawnedNodeIds = new Set<string>();
const authToken = ref<string | null>(null);
const pendingSave = ref(false);
const draftStorageKey = "flow-editor-draft";
const contactEmailStorageKey = "flow-editor-contact-email";
const contactPhoneStorageKey = "flow-editor-contact-phone";
const contactEmail = ref("");
const contactPhone = ref("");
const saveError = ref("");

const FLOW_API_BASE = import.meta.env.VITE_FLOW_API_BASE || "";

const getAuthToken = () => authToken.value || getStoredAuthToken();
const readStoredEmail = () => getStoredEmail() || "";

// Restore contact fields from localStorage
const restoreContactFields = () => {
  if (typeof window === "undefined") return;
  const storedEmail = window.localStorage.getItem(contactEmailStorageKey);
  if (storedEmail) {
    contactEmail.value = storedEmail;
  }
  const storedPhone = window.localStorage.getItem(contactPhoneStorageKey);
  if (storedPhone) {
    contactPhone.value = storedPhone;
  }
};

// Setup watchers for auto-save on field changes.
// NOTE: Do NOT use { immediate: true } — it fires during setup with the
// initial "" value, which calls removeItem and deletes the stored values
// BEFORE restoreContactFields() can read them in onMounted().
watch(
  () => contactEmail.value,
  (newEmail) => {
    if (typeof window === "undefined") return;
    if (newEmail?.trim()) {
      window.localStorage.setItem(contactEmailStorageKey, newEmail.trim());
    } else {
      window.localStorage.removeItem(contactEmailStorageKey);
    }
  }
);

watch(
  () => contactPhone.value,
  (newPhone) => {
    if (typeof window === "undefined") return;
    if (newPhone?.trim()) {
      window.localStorage.setItem(contactPhoneStorageKey, newPhone.trim());
    } else {
      window.localStorage.removeItem(contactPhoneStorageKey);
    }
  }
);

const isValidEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

const parseFlowIdFromUrl = () => {
  if (typeof window === "undefined") return null;
  const match = window.location.pathname.match(/^\/s\/([^/]+)$/);
  return match ? match[1] : null;
};

const updateUrlWithId = (id: string) => {
  if (typeof window === "undefined") return;
  const nextPath = `/s/${id}`;
  if (window.location.pathname !== nextPath) {
    window.history.replaceState({}, "", nextPath);
  }
};

type SavedNodeMeta = {
  id: string;
  type: string;
  title?: string;
  position: { x: number; y: number };
  resourceType?: string;
  fields?: Record<string, unknown>;
  details?: string;
};

type FlowPayload = {
  version: number;
  graph: any;
  nodes: SavedNodeMeta[];
  view?: { scaling?: number; panning?: { x: number; y: number } };
  contact?: { email?: string; phone?: string };
  orientation?: "portrait" | "landscape";
  updatedAt: string;
};

const buildFlowPayload = (): FlowPayload => {
  const graph = baklava.displayedGraph;
  const nodes = graph.nodes.map((node: any) => {
    const meta: SavedNodeMeta = {
      id: node.id,
      type: node.type,
      title: node.title,
      position: { x: node.position.x, y: node.position.y },
    };

    if (node.type === "ResourceNode") {
      meta.resourceType = node.resourceType;
      meta.fields = node.fields;
    }

    if (node.type === "ProcessNode") {
      meta.details = node.details;
    }

    return meta;
  });

  return {
    version: 1,
    graph: graph.save(),
    nodes,
    view: {
      scaling: graph.scaling,
      panning: graph.panning ? { x: graph.panning.x, y: graph.panning.y } : undefined,
    },
    contact: {
      email: contactEmail.value.trim() || undefined,
      phone: contactPhone.value.trim() || undefined,
    },
    orientation: (typeof window !== "undefined" && window.innerHeight > window.innerWidth) ? "portrait" : "landscape",
    updatedAt: new Date().toISOString(),
  };
};

const storeDraftToSession = () => {
  if (typeof window === "undefined") return;
  window.sessionStorage.setItem(draftStorageKey, JSON.stringify(buildFlowPayload()));
};

const restoreDraftFromSession = () => {
  if (typeof window === "undefined") return false;
  const raw = window.sessionStorage.getItem(draftStorageKey);
  if (!raw) return false;
  try {
    const payload = JSON.parse(raw) as FlowPayload;
    applyFlowPayload(payload);
    return true;
  } catch (error) {
    console.warn("[Flow] Failed to restore draft", error);
    return false;
  } finally {
    window.sessionStorage.removeItem(draftStorageKey);
  }
};

const applyFlowPayload = (payload: FlowPayload) => {
  const graph = baklava.displayedGraph;
  suppressAutoArrange.value = true;

  // Enrich graph node states with metadata from payload.nodes
  // so that node.load() can restore resourceType, portMeta, etc.
  // This covers both old saves (no resourceType in graph state) and new saves.
  const metaById = new Map(payload.nodes.map((meta) => [meta.id, meta]));
  const enrichedGraph = { ...payload.graph };
  if (enrichedGraph.nodes && Array.isArray(enrichedGraph.nodes)) {
    enrichedGraph.nodes = enrichedGraph.nodes.map((nodeState: any) => {
      const meta = metaById.get(nodeState.id);
      if (!meta) return nodeState;
      const enriched = { ...nodeState };
      if (meta.resourceType && !enriched.resourceType) {
        enriched.resourceType = meta.resourceType;
      }
      if (meta.fields && !enriched.fields) {
        enriched.fields = meta.fields;
      }
      if (meta.details !== undefined && enriched.details === undefined) {
        enriched.details = meta.details;
      }
      return enriched;
    });
  }

  // Ensure graph state has required arrays before loading
  if (!enrichedGraph.nodes) enrichedGraph.nodes = [];
  if (!enrichedGraph.connections) enrichedGraph.connections = [];

  graph.load(enrichedGraph);

  graph.nodes.forEach((node: any) => {
    const meta = metaById.get(node.id);
    if (!meta) return;
    if (meta.title) node.title = meta.title;
    if (meta.position) {
      node.position.x = meta.position.x;
      node.position.y = meta.position.y;
      setNodePosition(node, meta.position.x, meta.position.y);
    }
    if (node.type === "ResourceNode") {
      node.resourceType = meta.resourceType ?? node.resourceType;
      node.fields = meta.fields ?? node.fields;
    }
    if (node.type === "ProcessNode") {
      node.details = meta.details ?? node.details;
    }
  });

  if (payload.view?.scaling) {
    graph.scaling = payload.view.scaling;
  }
  if (payload.view?.panning) {
    graph.panning = { x: payload.view.panning.x, y: payload.view.panning.y } as any;
  }

  if (payload.contact?.email && !contactEmail.value.trim()) {
    // Only use backend email if localStorage doesn't have a newer value
    const localEmail = window.localStorage.getItem(contactEmailStorageKey);
    contactEmail.value = localEmail || payload.contact.email;
  }
  if (payload.contact?.phone && !contactPhone.value.trim()) {
    // Only use backend phone if localStorage doesn't have a newer value
    const localPhone = window.localStorage.getItem(contactPhoneStorageKey);
    contactPhone.value = localPhone || payload.contact.phone;
  }

  // Nodes need time to render in DOM before BaklavaJS can compute
  // port coordinates for connections. Use multiple retries with increasing delays.
  const scheduleRefresh = () => {
    suppressAutoArrange.value = false;

    // If the saved orientation doesn't match the current screen orientation,
    // re-run auto-arrange so positions are correct for the viewer's viewport.
    const currentOrientation = (typeof window !== "undefined" && window.innerHeight > window.innerWidth)
      ? "portrait"
      : "landscape";
    const needsRearrange = payload.orientation && payload.orientation !== currentOrientation;

    const delays = [0, 50, 150, 400, 800];
    delays.forEach((delay) => {
      setTimeout(() => {
        refreshConnectionCoords();
        updateConnectionArrows();
      }, delay);
    });

    if (needsRearrange) {
      // Give DOM time to settle before re-arranging
      setTimeout(() => autoArrangeNodes(), 200);
      setTimeout(() => autoArrangeNodes(), 600);
    }
  };
  nextTick(scheduleRefresh);
};

const loadFlowById = async (id: string) => {
  const response = await fetch(`${FLOW_API_BASE}/api/flows/${id}`);
  if (!response.ok) {
    saveStatus.value = "Failed to load flow";
    return;
  }
  const payload = (await response.json()) as FlowPayload;
  applyFlowPayload(payload);

  // Permalink loads: if no orientation was saved (legacy) or orientation mismatches,
  // always auto-arrange so connection sides and positions fit the current screen.
  if (!payload.orientation) {
    setTimeout(() => autoArrangeNodes(), 300);
    setTimeout(() => autoArrangeNodes(), 700);
  }
};

const handleSaveFlow = async () => {
  if (isSaving.value) return;
  saveError.value = "";
  const trimmedPhone = contactPhone.value.trim();
  if (!trimmedPhone) {
    saveError.value = "Phone number is required.";
    return;
  }

  if (!contactEmail.value.trim()) {
    const storedEmail = readStoredEmail();
    if (storedEmail) {
      contactEmail.value = storedEmail;
    }
  }

  if (!contactEmail.value.trim()) {
    const token = getAuthToken();
    if (!currentFlowId.value && !token) {
      pendingSave.value = true;
      storeDraftToSession();
      await openReownModal();
      return;
    }
    saveError.value = "Email is required.";
    return;
  }

  if (!isValidEmail(contactEmail.value.trim())) {
    saveError.value = "Enter a valid email address.";
    return;
  }

  const token = getAuthToken();
  if (!currentFlowId.value && !token) {
    pendingSave.value = true;
    storeDraftToSession();
    await openReownModal();
    return;
  }

  try {
    isSaving.value = true;
    saveStatus.value = "Saving...";
    const payload = buildFlowPayload();
    const isUpdate = Boolean(currentFlowId.value);
    const endpoint = isUpdate ? `/api/flows/${currentFlowId.value}` : "/api/flows";
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    const response = await fetch(`${FLOW_API_BASE}${endpoint}`, {
      method: isUpdate ? "PUT" : "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      saveStatus.value = "Save failed";
      return;
    }

    const result = await response.json();
    if (!isUpdate && result?.id) {
      currentFlowId.value = result.id;
      updateUrlWithId(result.id);
    }
    saveStatus.value = "Saved";
    if (typeof window !== "undefined") {
      window.sessionStorage.removeItem(draftStorageKey);
    }
  } catch (error) {
    console.error(error);
    if (error instanceof DOMException && error.name === "AbortError") {
      saveStatus.value = "Save timed out";
    } else {
      saveStatus.value = "Save failed";
    }
  } finally {
    isSaving.value = false;
    setTimeout(() => {
      if (saveStatus.value === "Saved") saveStatus.value = "";
    }, 2000);
  }
};

// Configure editor options - disable sidebar, toolbar, and palette
baklava.settings.sidebar.enabled = false;
baklava.settings.sidebar.resizable = false;
baklava.settings.toolbar.enabled = false; // Disable toolbar with subgraph commands
baklava.settings.palette.enabled = false; // Disable node palette
baklava.settings.useStraightConnections = false; // Smooth bezier curves (React-Flow-style), not rigid straight lines

const applyMobileSettings = () => {
  if (typeof window === "undefined") return;
  const isTouch = "ontouchstart" in window || navigator.maxTouchPoints > 0;
  const isNarrow = window.matchMedia("(max-width: 768px)").matches;
  if (!isTouch && !isNarrow) return;

  baklava.settings.panZoom.minScale = 0.3;
  baklava.settings.panZoom.maxScale = 2.5;
  baklava.settings.background.gridSize = 80;
  baklava.settings.background.gridDivision = 4;
  baklava.settings.nodes.resizable = false;
  baklava.settings.nodes.defaultWidth = 200;
  baklava.settings.nodes.minWidth = 110;
  baklava.settings.nodes.maxWidth = 260;
};

applyMobileSettings();

baklava.editor.registerNodeType(ProcessNode, {
  category: "Trace Market",
  title: "Process Node",
});

baklava.editor.registerNodeType(ResourceNode, {
  category: "Trace Market",
  title: "Resource Node",
});

const engine = new DependencyEngine(baklava.editor);
engine.start();

type PortMeta = {
  fieldPath?: string;
  location?: "left" | "right" | "top" | "bottom";
};

const getMeta = (intf: NodeInterface<unknown>) => (intf as NodeInterface<unknown> & { data?: PortMeta }).data;

const findOutputByField = (node: ProcessNode, fieldPath: string) =>
  Object.values(node.outputs).find((intf) => getMeta(intf)?.fieldPath === fieldPath);

const findInputByField = (node: ProcessNode, fieldPath: string) =>
  Object.values(node.inputs).find((intf) => getMeta(intf)?.fieldPath === fieldPath);

// Improved auto-layout algorithm - minimizes line length and crossings
const logGraphState = (label: string) => {
  if (!debugEnabled) return;
  const graph = baklava.displayedGraph;
  console.log(`[IDEF0] ${label}`, {
    nodes: graph.nodes.length,
    connections: graph.connections.length,
    scaling: graph.scaling,
    panning: graph.panning,
  });
};

const installConnectionMarkers = () => {
  // .connections-container IS the <svg> element (not a wrapper div)
  const svg = document.querySelector(".connections-container") as SVGSVGElement | null;
  if (!svg) return false;

  const existing = svg.querySelector("#connection-arrow") as SVGMarkerElement | null;
  if (existing) return true;

  let defs = svg.querySelector("defs");
  if (!defs) {
    defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
    svg.prepend(defs);
  }

  const marker = document.createElementNS("http://www.w3.org/2000/svg", "marker");
  marker.setAttribute("id", "connection-arrow");
  marker.setAttribute("viewBox", "0 0 10 10");
  marker.setAttribute("refX", "5");
  marker.setAttribute("refY", "5");
  marker.setAttribute("markerWidth", "6");
  marker.setAttribute("markerHeight", "6");
  marker.setAttribute("markerUnits", "userSpaceOnUse");
  marker.setAttribute("orient", "auto");

  const arrowPath = document.createElementNS("http://www.w3.org/2000/svg", "path");
  arrowPath.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
  arrowPath.setAttribute("fill", "hsl(152, 76%, 42%)");

  marker.appendChild(arrowPath);
  defs.appendChild(marker);
  return true;
};

/**
 * Calculate the midpoint and tangent angle of a cubic bezier at t=0.5
 */
const bezierMidpoint = (x1: number, y1: number, cx1: number, cy1: number, cx2: number, cy2: number, x2: number, y2: number) => {
  const t = 0.5;
  const t2 = t * t;
  const t3 = t2 * t;
  const mt = 1 - t;
  const mt2 = mt * mt;
  const mt3 = mt2 * mt;

  const mx = mt3 * x1 + 3 * mt2 * t * cx1 + 3 * mt * t2 * cx2 + t3 * x2;
  const my = mt3 * y1 + 3 * mt2 * t * cy1 + 3 * mt * t2 * cy2 + t3 * y2;

  // Tangent at t=0.5
  const dx = 3 * mt2 * (cx1 - x1) + 6 * mt * t * (cx2 - cx1) + 3 * t2 * (x2 - cx2);
  const dy = 3 * mt2 * (cy1 - y1) + 6 * mt * t * (cy2 - cy1) + 3 * t2 * (y2 - cy2);
  const angle = Math.atan2(dy, dx) * (180 / Math.PI);

  return { mx, my, angle };
};

/**
 * Parse a connection path.
 * Cubic bezier: "M x1 y1 C cx1 cy1, cx2 cy2, x2 y2" → 8 numbers
 * Straight line: "M x1 y1 L x2 y2" → 4 numbers (control points = endpoints)
 */
const parseBezierPath = (d: string) => {
  const nums = d.match(/-?[\d.]+/g);
  if (!nums) return null;
  if (nums.length >= 8) {
    return nums.slice(0, 8).map(Number) as [number, number, number, number, number, number, number, number];
  }
  if (nums.length >= 4) {
    // Straight line: treat as bezier with control points at endpoints
    const [x1, y1, x2, y2] = nums.map(Number);
    return [x1, y1, x1, y1, x2, y2, x2, y2] as [number, number, number, number, number, number, number, number];
  }
  return null;
};

/**
 * Update arrow overlays at the midpoint of each connection path.
 * Called after node positions change.
 */
const updateConnectionArrows = () => {
  const svg = document.querySelector(".connections-container") as SVGSVGElement | null;
  if (!svg) return;

  // Remove stale arrows
  svg.querySelectorAll(".connection-arrow-overlay").forEach((el) => el.remove());

  const paths = svg.querySelectorAll<SVGPathElement>(".baklava-connection");
  paths.forEach((pathEl) => {
    const d = pathEl.getAttribute("d");
    if (!d) return;
    const coords = parseBezierPath(d);
    if (!coords) return;

    const [x1, y1, cx1, cy1, cx2, cy2, x2, y2] = coords;
    const { mx, my, angle } = bezierMidpoint(x1, y1, cx1, cy1, cx2, cy2, x2, y2);

    const arrow = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
    arrow.setAttribute("class", "connection-arrow-overlay");
    arrow.setAttribute("points", "-8,-6 8,0 -8,6");
    arrow.setAttribute("fill", "hsl(152, 76%, 42%)");
    arrow.setAttribute("transform", `translate(${mx},${my}) rotate(${angle})`);
    arrow.style.pointerEvents = "none";
    svg.appendChild(arrow);
  });
};

const ensureDemoConnections = () => {
  const graph = baklava.displayedGraph;
  if (graph.connections.length > 0) return false;

  const processes = graph.nodes.filter((n) => n.type === "ProcessNode") as ProcessNode[];
  const process =
    processes.find((n) => n.title === "Process") ||
    processes[0];
  const wasteProcess = processes.find((n) => n.title === "Hulladékkezelés");
  const resources = graph.nodes.filter((n) => n.type === "ResourceNode") as ResourceNode[];
  if (!process || resources.length === 0) return false;

  const findResource = (title: string, type: string) =>
    resources.find((n) => (n as any).resourceType === type && n.title === title);

  const inputs = resources.filter((n) => (n as any).resourceType === "input");
  const outputs = resources.filter((n) => (n as any).resourceType === "output");
  const machines = resources.filter((n) => (n as any).resourceType === "machine");
  const energies = resources.filter((n) => (n as any).resourceType === "energy");
  const gases = resources.filter((n) => (n as any).resourceType === "gas");
  const waters = resources.filter((n) => (n as any).resourceType === "water");
  const services = resources.filter((n) => (n as any).resourceType === "service");
  const properties = resources.filter((n) => (n as any).resourceType === "property");

  const input1 = findResource("Steel Sheet", "input") || inputs[0];
  const input2 = findResource("Paint", "input") || inputs[1] || inputs[0];
  const machine = findResource("Press Machine", "machine") || machines[0];
  const energy = findResource("Electricity", "energy") || energies[0];
  const gas = findResource("Gáz (m3)", "gas") || gases[0];
  const water = findResource("Víz (m3)", "water") || waters[0];
  const service = findResource("Szolgáltatás", "service") || services[0];
  const property = findResource("Ingatlan", "property") || properties[0];
  const output1 = findResource("Car Door", "output") || outputs[0];
  const output2 = findResource("Scrap Metal", "output") || outputs[1] || outputs[0];

  if (!input1 || !input2 || !machine || !energy || !gas || !water || !service || !property || !output1 || !output2) return false;

  const hasConnection = (from: NodeInterface<unknown>, to: NodeInterface<unknown>) =>
    graph.connections.some((c) => c.from === from && c.to === to);

  const input1Output = Object.values(input1.outputs)[0];
  const input2Output = Object.values(input2.outputs)[0];
  const processInput1 = findInputByField(process, "inputInstance.material");
  const processInput2 = findInputByField(process, "inputInstance.quantity");

  if (input1Output && processInput1 && !hasConnection(input1Output, processInput1)) {
    graph.addConnection(input1Output, processInput1);
  }
  if (input2Output && processInput2 && !hasConnection(input2Output, processInput2)) {
    graph.addConnection(input2Output, processInput2);
  }

  const machineOutput = Object.values(machine.outputs)[0];
  const energyOutput = Object.values(energy.outputs)[0];
  const processMachine = findInputByField(process, "machineInstance.category");
  const processEnergy = findInputByField(process, "machineInstance.quantity");
  const processGas = findInputByField(process, "serviceInstance.gas");
  const processWater = findInputByField(process, "serviceInstance.water");
  const processService = findInputByField(process, "serviceInstance.service");
  const processProperty = findInputByField(process, "serviceInstance.property");

  if (machineOutput && processMachine && !hasConnection(machineOutput, processMachine)) {
    graph.addConnection(machineOutput, processMachine);
  }
  if (energyOutput && processEnergy && !hasConnection(energyOutput, processEnergy)) {
    graph.addConnection(energyOutput, processEnergy);
  }
  const gasOutput = Object.values(gas.outputs)[0];
  const waterOutput = Object.values(water.outputs)[0];
  const serviceOutput = Object.values(service.outputs)[0];
  const propertyOutput = Object.values(property.outputs)[0];

  if (gasOutput && processGas && !hasConnection(gasOutput, processGas)) {
    graph.addConnection(gasOutput, processGas);
  }
  if (waterOutput && processWater && !hasConnection(waterOutput, processWater)) {
    graph.addConnection(waterOutput, processWater);
  }
  if (serviceOutput && processService && !hasConnection(serviceOutput, processService)) {
    graph.addConnection(serviceOutput, processService);
  }
  if (propertyOutput && processProperty && !hasConnection(propertyOutput, processProperty)) {
    graph.addConnection(propertyOutput, processProperty);
  }

  const processOutput1 = findOutputByField(process, "output.mainProduct");
  const processOutput2 = findOutputByField(process, "output.byproduct");
  const output1Input = Object.values(output1.inputs)[0];
  const output2Input = Object.values(output2.inputs)[0];
  const output2Output = Object.values(output2.outputs)[0];

  if (processOutput1 && output1Input && !hasConnection(processOutput1, output1Input)) {
    graph.addConnection(processOutput1, output1Input);
  }
  if (processOutput2 && output2Input && !hasConnection(processOutput2, output2Input)) {
    graph.addConnection(processOutput2, output2Input);
  }

  if (output2Output && wasteProcess) {
    const wasteInput = findInputByField(wasteProcess, "inputInstance.material");
    if (wasteInput && !hasConnection(output2Output, wasteInput)) {
      graph.addConnection(output2Output, wasteInput);
    }
  }

  return true;
};

const isInteractiveTarget = (target: EventTarget | null) => {
  if (!target || !(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest("input, textarea, select, button, option, [contenteditable='true'], .baklava-node-interface")
  );
};

const handleNodePointerDown = (
  event: PointerEvent,
  node: any,
  onStartDrag?: (event: PointerEvent) => void,
  onSelect?: (event?: any) => void,
) => {
  if (!onStartDrag) return;
  if (isInteractiveTarget(event.target)) {
    tapDown = null;
    return;
  }
  const selectedNodes = baklava.displayedGraph.selectedNodes as any[];
  if (!selectedNodes.includes(node)) {
    selectedNodes.length = 0;
    selectedNodes.push(node);
  }
  /* Record for tap-to-expand detection (short press without movement) */
  tapDown = { x: event.clientX, y: event.clientY, t: performance.now(), nodeId: node.id };
  event.stopPropagation();
  onStartDrag(event);
};

/** Short press on a node body toggles mobile focus mode (expand / collapse). */
const handleNodePointerUp = (event: PointerEvent) => {
  if (!tapDown) return;
  const down = tapDown;
  tapDown = null;
  const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y);
  if (moved > 8 || performance.now() - down.t > 450) return;
  setExpanded(expandedNodeId.value === down.nodeId ? null : down.nodeId);
};

const clearTapDown = () => {
  tapDown = null;
};

/** Background press (no movement) collapses the focused node. */
const handleBackgroundPointerDown = (event: PointerEvent) => {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  if (target.closest(".baklava-node")) return;
  if (target.closest(".save-toolbar, .instructions-overlay, .save-error, .baklava-minimap, .edge-indicators")) return;
  backgroundDown = { x: event.clientX, y: event.clientY };
};

const handleBackgroundPointerUp = (event: PointerEvent) => {
  if (!backgroundDown) return;
  const down = backgroundDown;
  backgroundDown = null;
  const moved = Math.hypot(event.clientX - down.x, event.clientY - down.y);
  if (moved > 10) return;
  if (expandedNodeId.value) setExpanded(null);
};

const clearBackgroundDown = () => {
  backgroundDown = null;
};

/** Keep node wrapper widths in sync with the focus mode state. */
const normalizeNodeWidths = () => {
  baklava.displayedGraph.nodes.forEach((node: any) => {
    const isProcess = node.type === "ProcessNode";
    const expanded = node.id === expandedNodeId.value;
    const target = expanded ? EXPANDED_WIDTH : (isProcess ? COMPACT_PROCESS_WIDTH : COMPACT_RESOURCE_WIDTH);
    if (node.width !== target) node.width = target;
  });
};

/** Smoothly animate viewport pan/zoom so (cx, cy) ends up centered at `scale`. */
const animateViewTo = (targetScale: number, cx: number, cy: number) => {
  const graph = baklava.displayedGraph;
  const scale = Math.min(
    Math.max(targetScale, baklava.settings.panZoom.minScale),
    baklava.settings.panZoom.maxScale
  );
  const targetPan = {
    x: window.innerWidth / (2 * scale) - cx,
    y: window.innerHeight / (2 * scale) - cy,
  };
  const startPan = { x: graph.panning.x, y: graph.panning.y };
  const startScale = graph.scaling;

  cancelAnimationFrame(viewAnimId);
  const startTime = performance.now();
  const duration = 280;
  const step = (now: number) => {
    const k = Math.min(1, (now - startTime) / duration);
    const eased = 1 - Math.pow(1 - k, 3);
    graph.panning.x = startPan.x + (targetPan.x - startPan.x) * eased;
    graph.panning.y = startPan.y + (targetPan.y - startPan.y) * eased;
    graph.scaling = startScale + (scale - startScale) * eased;
    if (k < 1) {
      viewAnimId = requestAnimationFrame(step);
    } else {
      /* Camera settled: guarantee one final endpoint recompute. Vue skips
         reactive triggers when a frame writes the same value, so the last
         animation frame alone is not a reliable trigger. */
      connectionVersion.value += 1;
    }
  };
  viewAnimId = requestAnimationFrame(step);
};

/** Scale/center that fits the whole graph on screen (used when collapsing). */
const computeFitView = () => {
  const graph = baklava.displayedGraph;
  if (graph.nodes.length === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  graph.nodes.forEach((node: any) => {
    const size = getNodeSizeForLayout(node);
    minX = Math.min(minX, node.position.x);
    minY = Math.min(minY, node.position.y);
    maxX = Math.max(maxX, node.position.x + size.width);
    maxY = Math.max(maxY, node.position.y + size.height);
  });

  const pad = 70;
  const width = maxX - minX + pad * 2;
  const height = maxY - minY + pad * 2;
  const availW = window.innerWidth - 24;
  const availH = window.innerHeight - 150;
  const scale = Math.max(0.25, Math.min(1, Math.min(availW / width, availH / height)));
  return { scale, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
};

/**
 * Mobile focus mode switch.
 *  - id !== null: that node is expanded (full editor UI), the standard
 *    auto-arrange runs (clean lines everywhere) and the viewport animates
 *    to fit the focused node plus its direct partners; all other nodes
 *    stay compact chips.
 *  - id === null: everything collapses back, the full auto-arrange runs and
 *    the view fits the whole map.
 */
type EdgeIndicator = {
  id: string;
  title: string;
  values: string;
  style: Record<string, string>;
};

/** Condensed field line for an off-screen edge chip (same idea as CompactNode). */
const edgeValueLine = (node: any) => {
  if (node.type === "ProcessNode") {
    const details = String(node.details ?? "").replace(/\s+/g, " ").trim();
    if (details) return details;
    return `${Object.keys(node.inputs || {}).length} in · ${Object.keys(node.outputs || {}).length} out`;
  }
  const fields = node.fields ?? {};
  const num = (value: unknown, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? String(parsed) : String(fallback);
  };
  const text = (value: unknown) => String(value ?? "").trim() || "—";
  switch (node.resourceType) {
    case "input":
      return `${num(fields.inputQuantity)} · ${text(fields.origin)}`;
    case "output":
      return `${num(fields.outputKg, 1)} kg · ${text(fields.destination)}`;
    case "machine":
    case "service":
    case "property":
      return `${text(fields.duration)} · ${text(fields.parameters)}`;
    case "energy":
    case "gas":
    case "water":
      return num(fields.quantity);
    default:
      return "";
  }
};

/**
 * Clickable titles pinned to the screen edge for nodes that sit outside the
 * current view, so far nodes can be opened without hunting the canvas.
 */
const edgeIndicators = computed<EdgeIndicator[]>(() => {
  const graph = baklava.displayedGraph;
  const scale = graph.scaling || 1;
  const panX = graph.panning?.x ?? 0;
  const panY = graph.panning?.y ?? 0;
  void connectionVersion.value;

  const viewLeft = -panX;
  const viewTop = -panY;
  const viewRight = viewLeft + window.innerWidth / scale;
  const viewBottom = viewTop + window.innerHeight / scale;
  const inset = 24;

  const buckets: Record<"left" | "right" | "top" | "bottom", Array<{ id: string; title: string; values: string; along: number }>> = {
    left: [],
    right: [],
    top: [],
    bottom: [],
  };

  graph.nodes.forEach((node: any) => {
    const size = getNodeSizeForLayout(node, { width: 160, height: 48 });
    const left = node.position.x;
    const top = node.position.y;
    const right = left + size.width;
    const bottom = top + size.height;
    const visible = right > viewLeft + inset && left < viewRight - inset && bottom > viewTop + inset && top < viewBottom - inset;
    if (visible) return;

    const cx = left + size.width / 2;
    const cy = top + size.height / 2;
    const screenX = (cx + panX) * scale;
    const screenY = (cy + panY) * scale;
    const dxLeft = viewLeft + inset - cx;
    const dxRight = cx - (viewRight - inset);
    const dyTop = viewTop + inset - cy;
    const dyBottom = cy - (viewBottom - inset);
    const overflow = [
      { edge: "left" as const, amount: dxLeft, along: screenY },
      { edge: "right" as const, amount: dxRight, along: screenY },
      { edge: "top" as const, amount: dyTop, along: screenX },
      { edge: "bottom" as const, amount: dyBottom, along: screenX },
    ].sort((a, b) => b.amount - a.amount)[0]!;

    buckets[overflow.edge].push({
      id: node.id,
      title: node.title || node.type,
      values: edgeValueLine(node),
      along: overflow.along,
    });
  });

  const topInset = 72;
  const sidePad = 8;
  const result: EdgeIndicator[] = [];

  (["left", "right", "top", "bottom"] as const).forEach((edge) => {
    const vertical = edge === "left" || edge === "right";
    const limit = (vertical ? window.innerHeight : window.innerWidth) - 48;
    const min = vertical ? topInset : sidePad;
    const placed: number[] = [];
    buckets[edge]
      .sort((a, b) => a.along - b.along)
      .forEach((item) => {
        let pos = Math.min(limit, Math.max(min, item.along - 18));
        while (placed.some((p) => Math.abs(p - pos) < 42)) pos += 42;
        if (pos > limit) pos = Math.min(limit, min + placed.length * 42);
        placed.push(pos);

        const style: Record<string, string> = {};
        if (edge === "left") {
          style.left = `${sidePad}px`;
          style.top = `${pos}px`;
        } else if (edge === "right") {
          style.right = `${sidePad}px`;
          style.top = `${pos}px`;
        } else if (edge === "top") {
          style.top = `${topInset}px`;
          style.left = `${pos}px`;
        } else {
          style.bottom = `${sidePad}px`;
          style.left = `${pos}px`;
        }
        result.push({ id: item.id, title: item.title, values: item.values, style });
      });
  });

  return result;
});

const openEdgeNode = (id: string) => {
  setExpanded(id);
};

const colorLegend = [
  { label: "Process", color: "hsl(158 70% 94%)", border: "hsl(158 64% 32%)" },
  { label: "Input", color: "hsl(152 60% 94%)", border: "hsl(152 55% 32%)" },
  { label: "Output", color: "hsl(42 90% 94%)", border: "hsl(38 70% 38%)" },
  { label: "Machine", color: "hsl(280 45% 95%)", border: "hsl(280 40% 42%)" },
  { label: "Energy", color: "hsl(24 90% 94%)", border: "hsl(20 70% 40%)" },
  { label: "Gas", color: "hsl(200 70% 94%)", border: "hsl(200 55% 38%)" },
  { label: "Water", color: "hsl(190 75% 94%)", border: "hsl(190 60% 36%)" },
  { label: "Service", color: "hsl(260 40% 95%)", border: "hsl(260 30% 46%)" },
  { label: "Property", color: "hsl(340 55% 95%)", border: "hsl(340 40% 42%)" },
];

const setExpanded = (id: string | null) => {
  if (expandedNodeId.value === id) return;
  const graph = baklava.displayedGraph;
  expandedNodeId.value = id;
  normalizeNodeWidths();

  void nextTick(() => {
    if (suppressAutoArrange.value) return;

    /* Re-read portrait vs landscape, then lay out. Port sides on the nodes
       follow the same window check via their resize listener. */
    window.dispatchEvent(new Event("resize"));
    autoArrangeNodes();

    void nextTick(() => {
      const delays = [0, 120, 280];
      delays.forEach((d) => setTimeout(() => refreshConnectionCoords(), d));
      /* Belt-and-suspenders: one guaranteed recompute after everything
         (width swap, arrange, view animation) has fully settled. */
      setTimeout(() => {
        connectionVersion.value += 1;
      }, 450);

      if (id) {
        const node = graph.findNodeById(id);
        if (node) {
          /* Fit the focused node AND its gathered partners on screen, so the
             whole neighborhood (and its short lines) is visible at once. */
          const partnerIds = new Set<string>();
          graph.connections.forEach((c: any) => {
            if (c.from.nodeId === id) partnerIds.add(c.to.nodeId);
            else if (c.to.nodeId === id) partnerIds.add(c.from.nodeId);
          });
          const involved = [node, ...graph.nodes.filter((n: any) => partnerIds.has(n.id))];

          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          involved.forEach((n: any) => {
            const size = getNodeSizeForLayout(n);
            minX = Math.min(minX, n.position.x);
            minY = Math.min(minY, n.position.y);
            maxX = Math.max(maxX, n.position.x + size.width);
            maxY = Math.max(maxY, n.position.y + size.height);
          });

          const pad = 40;
          const width = maxX - minX + pad * 2;
          const height = maxY - minY + pad * 2;
          const availW = window.innerWidth - 24;
          const availH = window.innerHeight - 150;
          const scale = Math.max(
            baklava.settings.panZoom.minScale,
            Math.min(1, Math.min(availW / width, availH / height))
          );
          animateViewTo(scale, (minX + maxX) / 2, (minY + maxY) / 2);
        }
      } else {
        const fit = computeFitView();
        if (fit) animateViewTo(fit.scale, fit.cx, fit.cy);
      }
    });
  });
};

const refreshConnectionCoords = () => {
  const graph = baklava.displayedGraph;
  if (graph.nodes.length === 0) return;

  const epsilon = 0.01;
  requestAnimationFrame(() => {
    graph.nodes.forEach((node) => {
      setNodePosition(node as any, node.position.x + epsilon, node.position.y + epsilon);
    });
    requestAnimationFrame(() => {
      graph.nodes.forEach((node) => {
        setNodePosition(node as any, node.position.x - epsilon, node.position.y - epsilon);
      });
      // Update arrows after positions settle
      requestAnimationFrame(() => updateConnectionArrows());
    });
  });
};

const getNodeSizeForLayout = (node: any, fallback = { width: 200, height: 180 }) => {
  const el = document.getElementById(node.id);
  if (!el) return fallback;
  const rect = el.getBoundingClientRect();
  const scale = baklava.displayedGraph?.scaling || 1;
  return {
    width: rect.width / scale,
    height: rect.height / scale,
  };
};

const rectsOverlap = (
  first: { left: number; top: number; right: number; bottom: number },
  second: { left: number; top: number; right: number; bottom: number }
) => first.left < second.right && first.right > second.left && first.top < second.bottom && first.bottom > second.top;

const placeNodeAvoidingOverlap = (
  graph: any,
  node: any,
  startX: number,
  startY: number,
  axis: "x" | "y",
  ignoreNodeIds: string[] = []
) => {
  const gap = 24;
  const size = getNodeSizeForLayout(node);
  let x = startX;
  let y = startY;

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const nextRect = { left: x, top: y, right: x + size.width, bottom: y + size.height };
    const collides = graph.nodes.some((other: any) => {
      if (!other || other.id === node.id || ignoreNodeIds.includes(other.id)) return false;
      const otherSize = getNodeSizeForLayout(other);
      const otherRect = {
        left: other.position.x,
        top: other.position.y,
        right: other.position.x + otherSize.width,
        bottom: other.position.y + otherSize.height,
      };
      return rectsOverlap(nextRect, otherRect);
    });
    if (!collides) break;
    if (axis === "y") {
      y += size.height + gap;
    } else {
      x += size.width + gap;
    }
  }

  node.position.x = x;
  node.position.y = y;
  setNodePosition(node, x, y);
};

const deleteNode = (node: ProcessNode | ResourceNode) => {
  const graph = baklava.displayedGraph as any;
  if (graph?.removeNode) {
    spawnedNodeIds.delete(node.id);
    graph.removeNode(node);
    spawnVer.value++;
    refreshConnectionCoords();
  }
};

/** True when this output-type resource already has a downstream spawned process. */
const resourceHasRightSpawn = (node: any): boolean => {
  void spawnVer.value;
  const graph = baklava.displayedGraph as any;
  if (!graph?.connections) return false;
  const outputPortIds = new Set<string>();
  if (node.outputs) {
    Object.values(node.outputs).forEach((intf: any) => {
      if (intf?.id) outputPortIds.add(intf.id);
    });
  }
  if (outputPortIds.size === 0) return false;
  return graph.connections.some((c: any) => {
    if (!outputPortIds.has(c.from?.id)) return false;
    const toNode = graph.nodes.find((n: any) => n.id === c.to?.nodeId);
    return toNode && spawnedNodeIds.has(toNode.id);
  });
};

/** True when this input-type resource already has an upstream spawned process. */
const resourceHasLeftSpawn = (node: any): boolean => {
  void spawnVer.value;
  const graph = baklava.displayedGraph as any;
  if (!graph?.connections) return false;
  const inputPortIds = new Set<string>();
  if (node.inputs) {
    Object.values(node.inputs).forEach((intf: any) => {
      if (intf?.id) inputPortIds.add(intf.id);
    });
  }
  if (inputPortIds.size === 0) return false;
  return graph.connections.some((c: any) => {
    if (!inputPortIds.has(c.to?.id)) return false;
    const fromNode = graph.nodes.find((n: any) => n.id === c.from?.nodeId);
    return fromNode && spawnedNodeIds.has(fromNode.id);
  });
};

const addInputPort = (process: ProcessNode) => {
  const graph = baklava.displayedGraph;
  const existingInputs = Object.values(process.inputs).filter((intf) => getMeta(intf)?.location === "left");
  const nextIndex = existingInputs.length + 1;

  const resource = graph.addNode(new ResourceNode("input"));
  if (!resource) return;

  (resource as any).title = `Input ${nextIndex}`;
  const outputPort = Object.values(resource.outputs)[0];
  const processPort = process.addFlowInterface(`Input ${nextIndex}`, "material", "input");

  if (outputPort && processPort) {
    graph.addConnection(outputPort, processPort);
  }

  /* Place the new resource: left in landscape, above in portrait */
  const isPortraitMode = typeof window !== "undefined" && window.innerHeight > window.innerWidth;
  const startX = isPortraitMode ? process.position.x : process.position.x - 200 - 80;
  const startY = isPortraitMode ? process.position.y - 180 - 80 : process.position.y;
  placeNodeAvoidingOverlap(graph, resource, startX, startY, isPortraitMode ? "x" : "y", [process.id]);

  nextTick(() => {
    const delays = [0, 120, 280];
    delays.forEach((d) => setTimeout(() => refreshConnectionCoords(), d));
  });
};

const addOutputPort = (process: ProcessNode) => {
  const graph = baklava.displayedGraph;
  const existingOutputs = Object.values(process.outputs).filter((intf) => getMeta(intf)?.location === "right");
  const nextIndex = existingOutputs.length + 1;

  const resource = graph.addNode(new ResourceNode("output"));
  if (!resource) return;

  (resource as any).title = `Output ${nextIndex}`;
  const inputPort = Object.values(resource.inputs)[0];
  const processPort = process.addFlowInterface(`Output ${nextIndex}`, "product", "output");

  if (processPort && inputPort) {
    graph.addConnection(processPort, inputPort);
  }

  /* Place the new resource: right in landscape, below in portrait */
  const processSize = getNodeSizeForLayout(process);
  const isPortraitMode = typeof window !== "undefined" && window.innerHeight > window.innerWidth;
  const startX = isPortraitMode ? process.position.x : process.position.x + processSize.width + 80;
  const startY = isPortraitMode ? process.position.y + processSize.height + 80 : process.position.y;
  placeNodeAvoidingOverlap(graph, resource, startX, startY, isPortraitMode ? "x" : "y", [process.id]);

  nextTick(() => {
    const delays = [0, 120, 280];
    delays.forEach((d) => setTimeout(() => refreshConnectionCoords(), d));
  });
};

const addMechanismPort = (process: ProcessNode) => {
  const graph = baklava.displayedGraph;
  const existingMechanisms = Object.values(process.inputs).filter((intf) => getMeta(intf)?.location === "bottom");
  const nextIndex = existingMechanisms.length + 1;

  const resource = graph.addNode(new ResourceNode("service"));
  if (!resource) return;

  (resource as any).title = `Szolgáltatás ${nextIndex}`;
  const outputPort = Object.values(resource.outputs)[0];
  const processPort = process.addFlowInterface(`Szolgáltatás ${nextIndex}`, "service", "service");

  if (outputPort && processPort) {
    graph.addConnection(outputPort, processPort);
  }

  /* Place the mechanism: below in landscape, to the right in portrait */
  const processSize = getNodeSizeForLayout(process);
  const isPortraitMode = typeof window !== "undefined" && window.innerHeight > window.innerWidth;
  const startX = isPortraitMode ? process.position.x + processSize.width + 80 : process.position.x;
  const startY = isPortraitMode ? process.position.y : process.position.y + processSize.height + 80;
  placeNodeAvoidingOverlap(graph, resource, startX, startY, isPortraitMode ? "y" : "x", [process.id]);

  nextTick(() => {
    const delays = [0, 120, 280];
    delays.forEach((d) => setTimeout(() => refreshConnectionCoords(), d));
  });
};

const addProcessFromOutput = (resource: ResourceNode, intf: NodeInterface<unknown>) => {
  const graph = baklava.displayedGraph;
  if (!graph || !resource || !intf) return;

  const processCount = graph.nodes.filter((n) => n.type === "ProcessNode").length;
  const process = graph.addNode(new ProcessNode());
  if (!process) return;

  (process as any).title = `Process ${processCount + 1}`;
  const processInput = Object.values(process.inputs).find((port) => getMeta(port)?.location === "left") as
    | NodeInterface<unknown>
    | undefined;

  if (processInput) {
    graph.addConnection(intf, processInput);
  }

  spawnedNodeIds.add(process.id);
  spawnVer.value++;

  /* Place the new process: right in landscape, below in portrait */
  const nodeSize = getNodeSizeForLayout(resource);
  const isPortraitMode = typeof window !== "undefined" && window.innerHeight > window.innerWidth;
  const startX = isPortraitMode ? resource.position.x : resource.position.x + nodeSize.width + 80;
  const startY = isPortraitMode ? resource.position.y + nodeSize.height + 80 : resource.position.y;
  placeNodeAvoidingOverlap(graph, process, startX, startY, isPortraitMode ? "x" : "y", [resource.id]);

  nextTick(() => {
    const delays = [0, 120, 280];
    delays.forEach((d) => setTimeout(() => refreshConnectionCoords(), d));
  });
};

const addProcessBeforeInput = (resource: ResourceNode, _intf: NodeInterface<unknown>) => {
  const graph = baklava.displayedGraph;
  if (!graph || !resource) return;
  if ((resource as ResourceNode).resourceType !== "input") return;

  const processCount = graph.nodes.filter((n) => n.type === "ProcessNode").length;
  const upstream = graph.addNode(new ProcessNode());
  if (!upstream) return;

  (upstream as any).title = `Process ${processCount + 1}`;

  /* Give the spawned process a left input port and a right output port */
  const upstreamInput = upstream.addFlowInterface("Input 1", "material", "input");
  const upstreamOutput = upstream.addFlowInterface("Output 1", "material", "output");

  /* Add a left-side input port on the resource node and connect it */
  const leftPortOnResource = (resource as ResourceNode).addInputPort("Source", "left");
  if (upstreamOutput && leftPortOnResource) {
    graph.addConnection(upstreamOutput, leftPortOnResource);
  }

  spawnedNodeIds.add(upstream.id);
  spawnVer.value++;

  /* Place upstream: left in landscape, above in portrait */
  const processSize = getNodeSizeForLayout(upstream);
  const isPortraitMode = typeof window !== "undefined" && window.innerHeight > window.innerWidth;
  const startX = isPortraitMode ? resource.position.x : resource.position.x - processSize.width - 80;
  const startY = isPortraitMode ? resource.position.y - processSize.height - 80 : resource.position.y;
  placeNodeAvoidingOverlap(graph, upstream, startX, startY, isPortraitMode ? "x" : "y", [resource.id]);

  nextTick(() => {
    const delays = [0, 120, 280];
    delays.forEach((d) => setTimeout(() => refreshConnectionCoords(), d));
  });
};

// Types for lifecycle tree
type LifecycleTreeNode = {
  activity: {
    uuid: string;
    name: string;
    location?: string;
    unit?: string;
    product?: string | null;
    database?: string;
  };
  production?: {
    product?: string | null;
    amount?: number;
    unit?: string;
  } | null;
  technosphere_inputs?: Array<{
    uuid: string;
    amount: number;
    unit?: string;
    location?: string;
    database?: string;
    product?: string | null;
    child?: LifecycleTreeNode;
  }>;
  depth?: number;
};

type LifecycleTreeResponse = {
  query: string;
  mode: string;
  combine_matches: boolean;
  roots_count: number;
  forest: Array<{
    selected_root?: {
      production_name: string;
      activity_name: string;
      uuid: string;
    };
    lifecycle?: {
      upstream?: {
        tree?: LifecycleTreeNode;
      };
    };
  }>;
};

const isProductionMaterial = (productName: string): boolean => {
  const lowerName = productName.toLowerCase();
  
  // Exclude: energy, transport, chemicals, utilities
  const excludeKeywords = [
    'heat', 'electricity', 'energy',
    'transport', 'car', 'lorry', 'aircraft', 'ship', 'train',
    'chemical', 'sodium', 'hydroxide', 'organic', 'factory',
    'water', 'tap water', 'water supply', 'network',
    'oil', 'lubricating', 'sulfur', 'operation', 'transmission'
  ];
  
  // Include: feed, crops, agricultural, food products
  const includeKeywords = [
    'yarn', 'fibre',
    'feed', 'grain', 'silage', 'hay', 'straw',
    'maize', 'barley', 'wheat', 'oat', 'soy', 'alfalfa', 'grass',
    'crop', 'seed',
    'sugar', 'starch', 'protein',
    'fruit', 'strawberry', 'vegetable', 'herb', 'spice',
    'whey', 'milk', 'yogurt', 'cream', 'butter', 'cheese', 'meat', 'beef', 'pork', 'chicken',
    'evaporation', 'spray-drying'
  ];
  
  // Check if explicitly excluded
  for (const keyword of excludeKeywords) {
    if (lowerName.includes(keyword)) return false;
  }
  
  // Must contain at least one include keyword
  for (const keyword of includeKeywords) {
    if (lowerName.includes(keyword)) return true;
  }
  
  return false;
};

type LifecycleMaterial = {
  product: string;
  amount: number;
};

const getTopLevelPrimaryMaterials = (response: LifecycleTreeResponse): LifecycleMaterial[] => {
  const materials: LifecycleMaterial[] = [];
  const seen = new Set<string>();

  response.forest.forEach((entry) => {
    const tree = entry.lifecycle?.upstream?.tree;
    const inputs = tree?.technosphere_inputs ?? [];
    inputs.forEach((input) => {
      if (input.amount <= 0 || !input.child) return;
      const productRaw = input.child.production?.product ?? input.child.activity?.product ?? input.product;
      const product = typeof productRaw === "string" ? productRaw.trim() : "";
      if (!product || !isProductionMaterial(product)) return;
      const key = product.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      materials.push({ product, amount: input.amount });
    });
  });

  return materials;
};

const resourceFeedsProcess = (graph: any, resource: ResourceNode, process: ProcessNode) => {
  const output = Object.values(resource.outputs || {})[0] as NodeInterface<unknown> | undefined;
  if (!output) return false;
  const processInputs = new Set(Object.values(process.inputs || {}));
  return graph.connections.some((c: any) => c.from === output && processInputs.has(c.to));
};

const ensureResourceConnectedToProcess = (graph: any, resource: ResourceNode, process: ProcessNode) => {
  const output = Object.values(resource.outputs || {})[0] as NodeInterface<unknown> | undefined;
  if (!output) return;
  const processInputs = new Set(Object.values(process.inputs || {}));
  const alreadyConnected = graph.connections.some((c: any) => c.from === output && processInputs.has(c.to));
  if (alreadyConnected) return;

  const existingInputs = Object.values(process.inputs).filter((intf) => getMeta(intf)?.location === "left");
  const processInput = process.addFlowInterface(`Input ${existingInputs.length + 1}`, "material", "input");
  if (processInput) {
    graph.addConnection(output, processInput);
  }
};

// Helper function to generate intelligent process name from activity/product
const generateProcessName = (activity: any, product: string): string => {
  if (activity?.name) {
    const name = activity.name.split(" | ")[0]?.trim() ?? "";
    if (name.length > 0) return name;
  }
  
  // Heuristic: infer verb from product name or activity
  const productLower = product.toLowerCase();
  const activityLower = activity?.name?.toLowerCase() ?? "";
  
  // Check activity name first  
  if (activityLower.includes("cooking")) return "Cooking";
  if (activityLower.includes("baking")) return "Baking";
  if (activityLower.includes("roasting")) return "Roasting";
  if (activityLower.includes("drying")) return "Drying";
  if (activityLower.includes("milling")) return "Milling";
  if (activityLower.includes("grinding")) return "Grinding";
  if (productLower.includes("flour")) return "Milling";
  if (productLower.includes("dough")) return "Kneading";
  if (productLower.includes("bread")) return "Baking";
  if (productLower.includes("cheese")) return "Cheese Making";
  if (productLower.includes("milk")) return "Processing";
  if (productLower.includes("butter")) return "Churning";
  if (productLower.includes("yogurt")) return "Fermentation";
  if (productLower.includes("jam")) return "Cooking";
  if (productLower.includes("juice")) return "Pressing";
  if (productLower.includes("oil")) return "Pressing";
  if (productLower.includes("sugar")) return "Refining";
  if (productLower.includes("starch")) return "Extraction";
  if (productLower.includes("dried")) return "Drying";
  if (productLower.includes("roasted")) return "Roasting";
  
  // Default to generic transformation
  return "Processing";
};

// Recursively build chain of resources and processes
type ChainNode = {
  type: "resource" | "process";
  node: ResourceNode | ProcessNode;
  product: string;
  amount: number;
};

const buildChainRecursively = (
  tree: any,
  visited: Set<string>,
  depth: number,
  maxDepth: number = 5
): ChainNode[] => {
  if (depth >= maxDepth) return [];
  if (!tree) return [];

  const chain: ChainNode[] = [];
  const inputs = tree.technosphere_inputs ?? [];

  inputs.forEach((input: any) => {
    if (input.amount <= 0 || !input.child) return;

    const productRaw = input.child.production?.product ?? input.child.activity?.product ?? input.product;
    const product = typeof productRaw === "string" ? productRaw.trim() : "";
    if (!product) return;

    // For depth 1 (direct inputs to root), allow all products
    // For deeper levels, keep filtering to production materials only
    const isDirectInput = depth === 1;
    if (!isDirectInput && !isProductionMaterial(product)) return;

    const key = `${product.toLowerCase()}_${depth}`;
    if (visited.has(key)) return;
    visited.add(key);

    // For processing steps (like "Cooking"), create as ProcessNode instead of ResourceNode
    const isProcessingStep = ["cooking", "baking", "roasting", "drying", "milling", "grinding", "pressing", "fermentation", "churning", "kneading"].some(
      (keyword) => product.toLowerCase().includes(keyword)
    );

    if (isProcessingStep) {
      // Create as ProcessNode for processing steps
      const processNode = graph.addNode(new ProcessNode());
      if (processNode) {
        (processNode as any).title = generateProcessName(input.child.activity, product);
        chain.push({ type: "process", node: processNode, product, amount: input.amount });

        // Recursively process child's inputs
        if (input.child.lifecycle?.upstream?.tree?.technosphere_inputs?.length > 0) {
          const childChain = buildChainRecursively(input.child.lifecycle.upstream.tree, visited, depth + 1, maxDepth);
          chain.push(...childChain);
        }
      }
    } else {
      // Create as ResourceNode for materials
      const resourceNode = graph.addNode(new ResourceNode("input"));
      if (resourceNode) {
        (resourceNode as any).title = product;
        (resourceNode as any).fields = {
          ...((resourceNode as any).fields || {}),
          inputQuantity: input.amount,
        };
        chain.push({ type: "resource", node: resourceNode, product, amount: input.amount });

        // If this input has its own inputs, create intermediate process
        if (input.child.lifecycle?.upstream?.tree?.technosphere_inputs?.length > 0) {
          const processName = generateProcessName(input.child.activity, product);
          const processNode = graph.addNode(new ProcessNode());
          if (processNode) {
            (processNode as any).title = processName;
            chain.push({ type: "process", node: processNode, product, amount: input.amount });

            // Recursively process child's inputs
            const childChain = buildChainRecursively(input.child.lifecycle.upstream.tree, visited, depth + 1, maxDepth);
            chain.push(...childChain);
          }
        }
      }
    }
  });

  return chain;
};

const buildLifecycleTree = (response: LifecycleTreeResponse) => {
  const graph = baklava.displayedGraph;
  if (!graph) return;

  const forest = response.forest || [];
  if (forest.length === 0) return;

  const firstForest = forest[0];
  const lifecycle = firstForest.lifecycle;
  if (!lifecycle || !lifecycle.upstream || !lifecycle.upstream.tree) return;

  const treeRoot = lifecycle.upstream.tree;
  const rootActivityName = (treeRoot.activity.name || "").split(" | ")[0]?.trim();
  const rootProductName = treeRoot.production?.product || treeRoot.activity.product || "";

  const processNodes = graph.nodes.filter((n: any) => n.type === "ProcessNode") as ProcessNode[];
  const outputResources = graph.nodes.filter((n: any) => n.type === "ResourceNode" && (n as any).resourceType === "output") as ResourceNode[];
  const inputResources = graph.nodes.filter((n: any) => n.type === "ResourceNode" && (n as any).resourceType === "input") as ResourceNode[];

  const centralProcess =
    processNodes.find((n) => n.title === "Folyamat" || n.title === "Process") ||
    processNodes[0];
  if (!centralProcess) return;

  if (rootActivityName) {
    centralProcess.title = rootActivityName;
  }

  const mainOutput =
    outputResources.find((n: any) => Boolean(n.fields?.lcaAutocompleteMainProduct)) ||
    outputResources.find((n) => n.title === "Főtermék") ||
    outputResources.find((n) => {
      const processOutputs = new Set(Object.values(centralProcess.outputs || {}));
      const resourceInputs = new Set(Object.values(n.inputs || {}));
      return graph.connections.some((c: any) => processOutputs.has(c.from) && resourceInputs.has(c.to));
    }) ||
    outputResources[0];

  if (mainOutput && rootProductName) {
    (mainOutput as any).title = rootProductName;
  }

  const materials = getTopLevelPrimaryMaterials(response);
  if (materials.length === 0) {
    nextTick(() => refreshConnectionCoords());
    return;
  }

  const primaryInput =
    inputResources.find((n) => n.title === "Fő összetevő") ||
    inputResources.find((n) => resourceFeedsProcess(graph, n, centralProcess)) ||
    inputResources[0];

  if (primaryInput) {
    const firstMaterial = materials[0]!;
    (primaryInput as any).title = firstMaterial.product;
    (primaryInput as any).fields = {
      ...((primaryInput as any).fields || {}),
      inputQuantity: firstMaterial.amount,
    };
    ensureResourceConnectedToProcess(graph, primaryInput, centralProcess);
  }

  const existingInputByTitle = new Map(
    inputResources.map((n) => [n.title.toLowerCase(), n])
  );

  const baseX = primaryInput ? primaryInput.position.x : centralProcess.position.x - 280;
  const baseY = primaryInput ? primaryInput.position.y : centralProcess.position.y + 120;
  const ignoreIds = [centralProcess.id];
  if (primaryInput) ignoreIds.push(primaryInput.id);

  let yOffset = 0;
  let createdCount = 0;

  // Find the forest entry that actually has inputs to build upstream chain
  const forestWithInputs = forest.find((entry) => {
    const tree = entry.lifecycle?.upstream?.tree;
    return tree && (tree.technosphere_inputs?.length ?? 0) > 0;
  });

  // Process primary input's full upstream chain
  if (primaryInput && forestWithInputs?.lifecycle?.upstream?.tree?.technosphere_inputs?.length > 0) {
    const visited = new Set<string>();
    const parentChain = buildChainRecursively(forestWithInputs.lifecycle.upstream.tree, visited, 1, 5);

    let lastNode: ResourceNode | ProcessNode | undefined = primaryInput;
    let currentX = baseX - 400;
    let currentY = baseY;

    parentChain.forEach((chainNode) => {
      if (!chainNode.node) return;

      yOffset += 1;
      const x = currentX - (chainNode.type === "process" ? 0 : 140);
      const y = currentY - yOffset * 180;

      placeNodeAvoidingOverlap(graph, chainNode.node, x, y, "y", [...ignoreIds, ...(lastNode ? [lastNode.id] : [])]);

      // Connect last node to this node
      if (lastNode) {
        const lastOutput = Object.values(lastNode.outputs || {})[0] as NodeInterface<unknown> | undefined;
        let nextInput: NodeInterface<unknown> | undefined;

        if (chainNode.type === "process") {
          const proc = chainNode.node as ProcessNode;
          const inputs = Object.values(proc.inputs || {});
          nextInput = inputs.find((i) => getMeta(i)?.location === "left") ?? inputs[0];
          if (!nextInput) {
            nextInput = proc.addFlowInterface("Input 1", "material", "input");
          }
        } else {
          nextInput = Object.values(chainNode.node.inputs || {})[0];
          if (!nextInput) {
            const res = chainNode.node as ResourceNode;
            nextInput = res.addFlowInterface("Input 1", "material", "input");
          }
        }

        if (lastOutput && nextInput) {
          graph.addConnection(lastOutput, nextInput);
        }
      }

      lastNode = chainNode.node;
      createdCount += 1;
    });
  }

  // Add sibling materials (non-primary)
  materials.slice(1).forEach((material, index) => {
    const key = material.product.toLowerCase();
    const existing = existingInputByTitle.get(key);
    const node = existing ?? graph.addNode(new ResourceNode("input"));
    if (!node) return;

    (node as any).title = material.product;
    (node as any).fields = {
      ...((node as any).fields || {}),
      inputQuantity: material.amount,
    };

    if (!existing) {
      createdCount += 1;
      const startX = baseX;
      const startY = baseY + (index + 1) * 140;
      placeNodeAvoidingOverlap(graph, node, startX, startY, "y", ignoreIds);
      existingInputByTitle.set(key, node);
    }

    ensureResourceConnectedToProcess(graph, node, centralProcess);
  });

  if (createdCount > 0) {
    spawnVer.value++;
  }

  nextTick(() => {
    const delays = [0, 120, 280];
    delays.forEach((d) => setTimeout(() => refreshConnectionCoords(), d));
  });
};

const autoArrangeNodes = () => {
  const graph = baklava.displayedGraph;
  const nodes = graph.nodes;

  if (nodes.length === 0) return;

  if (debugEnabled) {
    console.group("[IDEF0] autoArrangeNodes");
    console.log("graph", {
      scaling: graph.scaling,
      panning: graph.panning,
      nodes: graph.nodes.length,
      connections: graph.connections.length,
    });
  }

  const processNodes = nodes.filter((n) => n.type === "ProcessNode") as ProcessNode[];
  const resourceNodes = nodes.filter((n) => n.type === "ResourceNode") as ResourceNode[];

  const getNodeSize = (node: any, fallback: { width: number; height: number }) => {
    const el = document.getElementById(node.id);
    if (!el) return fallback;
    const rect = el.getBoundingClientRect();
    const scale = graph.scaling || 1;
    return {
      width: rect.width / scale,
      height: rect.height / scale,
    };
  };

  const centerX = window.innerWidth / (2 * graph.scaling) - graph.panning.x;
  const centerY = window.innerHeight / (2 * graph.scaling) - graph.panning.y;

  const setPos = (node: any, x: number, y: number) => {
    node.position.x = x;
    node.position.y = y;
    setNodePosition(node, x, y);
    if (debugEnabled) {
      console.log("setPos", node.type, node.title, { x, y });
    }
  };

  const isPortrait = window.innerHeight > window.innerWidth;

  const portOrder = (processNode: any, intf: any) => {
    if (!processNode || !intf) return 999;
    const location = intf.data?.location ?? "left";
    const collection = intf.isInput
      ? Object.values(processNode.inputs || {})
      : Object.values(processNode.outputs || {});
    const group = (collection as any[]).filter((item) => (item.data?.location ?? "left") === location);
    const index = group.findIndex((item) => item === intf);
    return index < 0 ? 999 : index;
  };

  /** Keep partners in the same order as the process ports they use, so fans stay parallel. */
  const sortByProcessPort = (items: ResourceNode[], owner: any, towardOwner: boolean) => {
    return [...items].sort((a, b) => {
      const portOf = (node: ResourceNode) => {
        if (towardOwner) {
          const output = Object.values(node.outputs || {})[0] as NodeInterface<unknown> | undefined;
          return graph.connections.find((c) => c.from === output && (c.to as any).nodeId === owner?.id)?.to;
        }
        const input = Object.values(node.inputs || {})[0] as NodeInterface<unknown> | undefined;
        return graph.connections.find((c) => c.to === input && (c.from as any).nodeId === owner?.id)?.from;
      };
      return portOrder(owner, portOf(a)) - portOrder(owner, portOf(b));
    });
  };

  if (isPortrait) {
    const mainProcess = processNodes.find((node) => node.title === "Process") || processNodes[0];

    if (mainProcess) {
      const size = getNodeSize(mainProcess, { width: 200, height: 180 });
      const x = centerX - size.width / 2;
      const y = centerY - size.height / 2 - 20;
      setPos(mainProcess, x, y);
    }

    const inputs: ResourceNode[] = [];
    const outputs: ResourceNode[] = [];
    const mechanisms: ResourceNode[] = [];

    resourceNodes.forEach((resNode) => {
      const resType = (resNode as any).resourceType;
      if (resType === "input") inputs.push(resNode as ResourceNode);
      else if (resType === "output") outputs.push(resNode as ResourceNode);
      else mechanisms.push(resNode as ResourceNode);
    });

    const offsetFromProcess = 180;
    const mechanismGap = 140;
    const rowGap = 20;
    const columnGap = 20;

    const interfaceNodeMap = new Map<NodeInterface<unknown>, any>();
    nodes.forEach((node: any) => {
      (Object.values(node.inputs || {}) as NodeInterface<unknown>[]).forEach((intf) => interfaceNodeMap.set(intf, node));
      (Object.values(node.outputs || {}) as NodeInterface<unknown>[]).forEach((intf) => interfaceNodeMap.set(intf, node));
    });

    const inputGroups = new Map<ProcessNode, ResourceNode[]>();
    inputs.forEach((inputNode) => {
      const outputIntf = Object.values(inputNode.outputs || {})[0] as NodeInterface<unknown> | undefined;
      const connection = graph.connections.find((c) => c.from === outputIntf);
      const owner = connection ? interfaceNodeMap.get(connection.to) : mainProcess;
      const ownerProcess = (owner && owner.type === "ProcessNode") ? (owner as ProcessNode) : mainProcess;
      if (!ownerProcess) return;
      if (!inputGroups.has(ownerProcess)) inputGroups.set(ownerProcess, []);
      inputGroups.get(ownerProcess)?.push(inputNode);
    });

    const outputGroups = new Map<ProcessNode, ResourceNode[]>();
    outputs.forEach((outputNode) => {
      const inputIntf = Object.values(outputNode.inputs || {})[0] as NodeInterface<unknown> | undefined;
      const connection = graph.connections.find((c) => c.to === inputIntf);
      const owner = connection ? interfaceNodeMap.get(connection.from) : mainProcess;
      const ownerProcess = (owner && owner.type === "ProcessNode") ? (owner as ProcessNode) : mainProcess;
      if (!ownerProcess) return;
      if (!outputGroups.has(ownerProcess)) outputGroups.set(ownerProcess, []);
      outputGroups.get(ownerProcess)?.push(outputNode);
    });

    const getRowMetrics = (items: any[], fallback: { width: number; height: number } = { width: 200, height: 120 }) => {
      const sizes = items.map((node) => getNodeSize(node, fallback));
      const totalWidth = sizes.reduce((sum, size) => sum + size.width, 0) + Math.max(0, items.length - 1) * rowGap;
      const maxHeight = sizes.reduce((max, size) => Math.max(max, size.height), 0);
      return { sizes, totalWidth, maxHeight };
    };

    const placeRowFromMetrics = (items: any[], metrics: { sizes: { width: number; height: number }[]; totalWidth: number }, centerXPos: number, y: number) => {
      if (!items.length) return;
      let currentX = centerXPos - metrics.totalWidth / 2;
      items.forEach((node, index) => {
        const size = metrics.sizes[index]!;
        setPos(node, currentX, y);
        currentX += size.width + rowGap;
      });
    };

    const placeColumnRight = (items: ResourceNode[], x: number, centerYPos: number) => {
      if (!items.length) return;
      const sizes = items.map((node) => getNodeSize(node, { width: 200, height: 120 }));
      const totalHeight = sizes.reduce((sum, size) => sum + size.height, 0) + Math.max(0, items.length - 1) * columnGap;
      let currentY = centerYPos - totalHeight / 2;
      items.forEach((node, index) => {
        const size = sizes[index]!;
        setPos(node, x, currentY);
        currentY += size.height + columnGap;
      });
    };

    const processRect = mainProcess ? getNodeSize(mainProcess, { width: 200, height: 180 }) : { width: 200, height: 180 };
    const processX = mainProcess ? mainProcess.position.x + processRect.width / 2 : centerX;
    const processY = mainProcess ? mainProcess.position.y + processRect.height / 2 : centerY;

    const inputGroup = sortByProcessPort(mainProcess ? (inputGroups.get(mainProcess) || []) : [], mainProcess, true);
    const inputMetrics = getRowMetrics(inputGroup);
    const inputRowY = processY - processRect.height / 2 - offsetFromProcess - inputMetrics.maxHeight;
    placeRowFromMetrics(inputGroup, inputMetrics, processX, inputRowY);

    const outputGroup = sortByProcessPort(mainProcess ? (outputGroups.get(mainProcess) || []) : [], mainProcess, false);
    const outputMetrics = getRowMetrics(outputGroup);
    const outputRowY = processY + processRect.height / 2 + offsetFromProcess;
    placeRowFromMetrics(outputGroup, outputMetrics, processX, outputRowY);

    const secondaryProcesses = processNodes.filter((node) => node !== mainProcess);
    if (secondaryProcesses.length > 0) {
      const secondaryInputsMax = Math.max(
        0,
        ...secondaryProcesses.map((node) => getRowMetrics(inputGroups.get(node as ProcessNode) || []).maxHeight)
      );
      const outputsBottom = outputRowY + outputMetrics.maxHeight;
      const secondaryRowY = outputsBottom + offsetFromProcess + secondaryInputsMax + 40;
      const secondaryMetrics = getRowMetrics(secondaryProcesses as any[], { width: 200, height: 180 });
      placeRowFromMetrics(secondaryProcesses as any[], secondaryMetrics, processX, secondaryRowY);

      secondaryProcesses.forEach((processNode) => {
        const procSize = getNodeSize(processNode, { width: 200, height: 180 });
        const procX = processNode.position.x + procSize.width / 2;
        const procY = processNode.position.y + procSize.height / 2;

        const procOutputs = sortByProcessPort(outputGroups.get(processNode as ProcessNode) || [], processNode, false);
        const procOutputsMetrics = getRowMetrics(procOutputs);
        const procOutputY = procY + procSize.height / 2 + offsetFromProcess;
        placeRowFromMetrics(procOutputs, procOutputsMetrics, procX, procOutputY);

        const procInputs = sortByProcessPort(inputGroups.get(processNode as ProcessNode) || [], processNode, true);
        const procInputsMetrics = getRowMetrics(procInputs);
        const procInputY = procY - procSize.height / 2 - offsetFromProcess - procInputsMetrics.maxHeight;
        placeRowFromMetrics(procInputs, procInputsMetrics, procX, procInputY);
      });
    }

    const orderedPortraitMechanisms = sortByProcessPort(mechanisms, mainProcess, true);
    const portraitMechWidth = Math.max(
      148,
      ...orderedPortraitMechanisms.map((node) => getNodeSize(node, { width: 160, height: 48 }).width)
    );
    const processLeft = mainProcess ? mainProcess.position.x : centerX - processRect.width / 2;
    /* Feeders sit on the left so the arrow into the process runs left-to-right. */
    const mechanismX = processLeft - mechanismGap - portraitMechWidth;

    // Normalise mechanism column: give energy/gas/water the same width as the
    // widest sibling so the column stays visually uniform in portrait mode.
    // Skipped while a mechanism is focused (expanded): the focused node's
    // larger width must not inflate its compact siblings.
    const anyMechanismExpanded = mechanisms.some((n: any) => n.id === expandedNodeId.value);
    if (mechanisms.length > 0 && !anyMechanismExpanded) {
      const mechWidths = mechanisms.map((n) => getNodeSize(n, { width: 200, height: 120 }).width);
      const maxMechWidth = Math.max(...mechWidths);
      mechanisms.forEach((n) => {
        const resType = (n as any).resourceType as string;
        if (["energy", "gas", "water"].includes(resType)) {
          (n as any).width = maxMechWidth;
        }
      });
    }

    placeColumnRight(orderedPortraitMechanisms, mechanismX, processY);

    if (debugEnabled) {
      console.groupEnd();
    }
    refreshConnectionCoords();
    return;
  }

  const mainProcess = processNodes.find((node) => node.title === "Process") || processNodes[0];

  if (mainProcess) {
    const size = getNodeSize(mainProcess, { width: 200, height: 180 });
    const x = centerX - size.width / 2;
    const y = centerY - size.height / 2 - 40;
    setPos(mainProcess, x, y);
  }


  const inputs: any[] = [];
  const outputs: any[] = [];
  const mechanisms: any[] = [];

  resourceNodes.forEach((resNode) => {
    const resType = (resNode as any).resourceType;
    if (resType === "input") inputs.push(resNode);
    else if (resType === "output") outputs.push(resNode);
    else mechanisms.push(resNode);
  });

  const offsetFromProcess = 220;
  const verticalGap = 30;
  const mechanismGap = 40;
  const primaryProcess = mainProcess || processNodes[0];
  const processSize = primaryProcess ? getNodeSize(primaryProcess, { width: 200, height: 180 }) : { width: 200, height: 180 };
  const processRight = centerX + processSize.width / 2;
  const processTop = centerY - processSize.height / 2 - 40;
  const processBottom = centerY + processSize.height / 2 - 40;

  const interfaceNodeMap = new Map<NodeInterface<unknown>, any>();
  nodes.forEach((node: any) => {
    (Object.values(node.inputs || {}) as NodeInterface<unknown>[]).forEach((intf) => interfaceNodeMap.set(intf, node));
    (Object.values(node.outputs || {}) as NodeInterface<unknown>[]).forEach((intf) => interfaceNodeMap.set(intf, node));
  });

  const inputGroups = new Map<ProcessNode, ResourceNode[]>();
  inputs.forEach((inputNode) => {
    const outputIntf = Object.values(inputNode.outputs || {})[0] as NodeInterface<unknown> | undefined;
    const connection = graph.connections.find((c) => c.from === outputIntf);
    const owner = connection ? interfaceNodeMap.get(connection.to) : mainProcess;
    const ownerProcess = (owner && owner.type === "ProcessNode") ? (owner as ProcessNode) : mainProcess;
    if (!ownerProcess) return;
    if (!inputGroups.has(ownerProcess)) inputGroups.set(ownerProcess, []);
    inputGroups.get(ownerProcess)?.push(inputNode);
  });

  const placeLeftOfProcess = (processNode: ProcessNode, items: ResourceNode[]) => {
    if (!items.length) return { bottom: processTop };
    const processRect = getNodeSize(processNode, { width: 200, height: 180 });
    const processX = processNode.position.x + processRect.width / 2;
    const processY = processNode.position.y + processRect.height / 2;
    const sizes = items.map((node) => getNodeSize(node, { width: 200, height: 120 }));
    const totalHeight = sizes.reduce((sum, size) => sum + size.height, 0) + Math.max(0, items.length - 1) * verticalGap;
    let currentY = processY - totalHeight / 2;
    let bottom = currentY;
    items.forEach((node, index) => {
      const size = sizes[index]!;
      const x = processX - processRect.width / 2 - offsetFromProcess - size.width;
      const y = currentY;
      setPos(node, x, y);
      currentY += size.height + verticalGap;
      bottom = y + size.height;
    });
    return { bottom };
  };

  let inputsBottom = -Infinity;
  inputGroups.forEach((group, ownerProcess) => {
    const result = placeLeftOfProcess(ownerProcess, sortByProcessPort(group, ownerProcess, true));
    inputsBottom = Math.max(inputsBottom, result.bottom);
  });

  const outputGroups = new Map<ProcessNode, ResourceNode[]>();
  outputs.forEach((outputNode) => {
    const inputIntf = Object.values(outputNode.inputs || {})[0] as NodeInterface<unknown> | undefined;
    const connection = graph.connections.find((c) => c.to === inputIntf);
    const owner = connection ? interfaceNodeMap.get(connection.from) : mainProcess;
    const ownerProcess = (owner && owner.type === "ProcessNode") ? (owner as ProcessNode) : mainProcess;
    if (!ownerProcess) return;
    if (!outputGroups.has(ownerProcess)) outputGroups.set(ownerProcess, []);
    outputGroups.get(ownerProcess)?.push(outputNode);
  });

  const placeRightOfProcess = (processNode: ProcessNode, items: ResourceNode[]) => {
    if (!items.length) return { maxRight: processRight, top: processTop, bottom: processTop };
    const processRect = getNodeSize(processNode, { width: 200, height: 180 });
    const processX = processNode.position.x + processRect.width / 2;
    const processY = processNode.position.y + processRect.height / 2;
    const sizes = items.map((node) => getNodeSize(node, { width: 200, height: 120 }));
    const totalHeight = sizes.reduce((sum, size) => sum + size.height, 0) + Math.max(0, items.length - 1) * verticalGap;
    let currentY = processY - totalHeight / 2;
    let maxRight = -Infinity;
    const top = currentY;
    let bottom = currentY;
    items.forEach((node, index) => {
      const size = sizes[index]!;
      const x = processX + processRect.width / 2 + offsetFromProcess;
      const y = currentY;
      setPos(node, x, y);
      maxRight = Math.max(maxRight, x + size.width);
      currentY += size.height + verticalGap;
      bottom = y + size.height;
    });
    return { maxRight, top, bottom };
  };

  let outputColumnRight = processRight;
  let outputsBottom = -Infinity;
  outputGroups.forEach((group, ownerProcess) => {
    const result = placeRightOfProcess(ownerProcess, sortByProcessPort(group, ownerProcess, false));
    outputColumnRight = Math.max(outputColumnRight, result.maxRight);
    outputsBottom = Math.max(outputsBottom, result.bottom);
  });

  const orderedMechanisms = sortByProcessPort(mechanisms, primaryProcess, true);
  const mechSizes = orderedMechanisms.map((node) => getNodeSize(node, { width: 200, height: 120 }));
  const totalMechWidth = mechSizes.reduce((sum, size) => sum + size.width, 0) + Math.max(0, mechanisms.length - 1) * mechanismGap;
  let currentX = centerX - totalMechWidth / 2;
  const safeInputsBottom = Number.isFinite(inputsBottom) ? inputsBottom : processBottom;
  const safeOutputsBottom = Number.isFinite(outputsBottom) ? outputsBottom : inputsBottom;
  const bottomRowTarget = Math.max(safeInputsBottom, safeOutputsBottom) + 10;
  const bottomRowY = Math.max(processBottom + 20, bottomRowTarget);

  orderedMechanisms.forEach((node, index) => {
    const size = mechSizes[index]!;
    const x = currentX;
    const y = bottomRowY;
    setPos(node, x, y);
    currentX += size.width + mechanismGap;
  });

  const secondaryProcesses = processNodes.filter((node) => node !== mainProcess);
  if (secondaryProcesses.length > 0) {
    const processColumnGap = 40;
    const columnCenterX = Math.max(outputColumnRight + 220, centerX + 520);
    const sizes = secondaryProcesses.map((node) => getNodeSize(node, { width: 200, height: 180 }));
    const totalHeight = sizes.reduce((sum, size) => sum + size.height, 0) + Math.max(0, sizes.length - 1) * processColumnGap;
    let currentY = centerY - totalHeight / 2 - 40;
    secondaryProcesses.forEach((node, index) => {
      const size = sizes[index]!;
      const x = columnCenterX - size.width / 2;
      const y = currentY;
      setPos(node, x, y);
      currentY += size.height + processColumnGap;
    });
  }

  if (debugEnabled) {
    console.groupEnd();
  }
  refreshConnectionCoords();
};

const handleAutoArrange = () => {
  autoArrangeNodes();
  refreshConnectionCoords();
};

let markerObserver: MutationObserver | null = null;

onMounted(() => {
  authToken.value = getStoredAuthToken();
  
  // Restore contact fields from localStorage
  restoreContactFields();
  
  // Set callback for when user connects (but don't initialize Web3 yet)
  // Web3 will only initialize when user explicitly opens the ReOwn modal
  setTokenCallback((token) => {
    authToken.value = token;
    if (!contactEmail.value.trim()) {
      const storedEmail = readStoredEmail();
      if (storedEmail) {
        contactEmail.value = storedEmail;
      }
    }
    if (pendingSave.value) {
      pendingSave.value = false;
      restoreDraftFromSession();
      setTimeout(() => {
        handleSaveFlow();
      }, 0);
    }
  });

  const initialFlowId = parseFlowIdFromUrl();
  if (initialFlowId) {
    currentFlowId.value = initialFlowId;
  }

  const tryInstall = () => {
    if (installConnectionMarkers()) return;
    requestAnimationFrame(tryInstall);
  };

  tryInstall();
  let arrowUpdateTimer: number | null = null;
  markerObserver = new MutationObserver(() => {
    installConnectionMarkers();
    // Throttle arrow updates to avoid excessive DOM work
    if (arrowUpdateTimer) cancelAnimationFrame(arrowUpdateTimer);
    arrowUpdateTimer = requestAnimationFrame(() => updateConnectionArrows());
  });
  markerObserver.observe(document.body, { childList: true, subtree: true });

  const graph = baklava.displayedGraph;
  if (currentFlowId.value) {
    loadFlowById(currentFlowId.value).catch((error) => console.error(error));
    return;
  }
  if (restoreDraftFromSession()) {
    nextTick(() => refreshConnectionCoords());
    return;
  }
  if (graph.nodes.length > 0) {
    const wired = ensureDemoConnections();
    if (wired) {
      setTimeout(() => autoArrangeNodes(), 50);
    }
    nextTick(() => refreshConnectionCoords());
    /* Fit the whole map on screen (React-Flow fitView pattern) */
    setTimeout(() => {
      const fit = computeFitView();
      if (fit) animateViewTo(fit.scale, fit.cx, fit.cy);
    }, 350);
    return;
  }

  logGraphState("mounted-before");

  // Create demo: Manufacturing process with all resource types
  const input1 = graph.addNode(new ResourceNode("input"));
  const input2 = graph.addNode(new ResourceNode("input"));
  const machine = graph.addNode(new ResourceNode("machine"));
  const energy = graph.addNode(new ResourceNode("energy"));
  const gas = graph.addNode(new ResourceNode("gas"));
  const water = graph.addNode(new ResourceNode("water"));
  const service = graph.addNode(new ResourceNode("service"));
  const property = graph.addNode(new ResourceNode("property"));
  
  const manufacturingNode = graph.addNode(new ProcessNode());
  const wasteNode = graph.addNode(new ProcessNode());
  
  const output1 = graph.addNode(new ResourceNode("output"));
  const output2 = graph.addNode(new ResourceNode("output"));

  if (!manufacturingNode || !wasteNode || !input1 || !input2 || !machine || !energy || !gas || !water || !service || !property || !output1 || !output2) {
    return;
  }


  // Set titles
  (input1 as any).title = "Fő összetevő";
  (input2 as any).title = "Csomagolás";
  (machine as any).title = "Géphasználat";
  (energy as any).title = "Villany (kWh)";
  (gas as any).title = "Gáz (m3)";
  (water as any).title = "Víz (m3)";
  (service as any).title = "Szolgáltatás";
  (property as any).title = "Ingatlan";
  manufacturingNode.title = "Folyamat";
  wasteNode.title = "Hulladékkezelés";
  (output1 as any).title = "Főtermék";
  (output1 as any).fields = {
    ...((output1 as any).fields || {}),
    lcaAutocompleteMainProduct: true,
  };
  (output2 as any).title = "Melléktermék";

  // Connect resources to process node
  // Inputs to left side
  const input1Output = Object.values(input1.outputs)[0];
  const input2Output = Object.values(input2.outputs)[0];
  const processInput1 = findInputByField(manufacturingNode, "inputInstance.material");
  const processInput2 = findInputByField(manufacturingNode, "inputInstance.quantity");
  
  if (input1Output && processInput1) graph.addConnection(input1Output, processInput1);
  if (input2Output && processInput2) graph.addConnection(input2Output, processInput2);

  // Machine and Energy to bottom
  const machineOutput = Object.values(machine.outputs)[0];
  const energyOutput = Object.values(energy.outputs)[0];
  const processMachine = findInputByField(manufacturingNode, "machineInstance.category");
  const processEnergy = findInputByField(manufacturingNode, "machineInstance.quantity");
  const processGas = findInputByField(manufacturingNode, "serviceInstance.gas");
  const processWater = findInputByField(manufacturingNode, "serviceInstance.water");
  const processService = findInputByField(manufacturingNode, "serviceInstance.service");
  const processProperty = findInputByField(manufacturingNode, "serviceInstance.property");
  
  if (machineOutput && processMachine) graph.addConnection(machineOutput, processMachine);
  if (energyOutput && processEnergy) graph.addConnection(energyOutput, processEnergy);
  const gasOutput = Object.values(gas.outputs)[0];
  const waterOutput = Object.values(water.outputs)[0];
  const serviceOutput = Object.values(service.outputs)[0];
  const propertyOutput = Object.values(property.outputs)[0];

  if (gasOutput && processGas) graph.addConnection(gasOutput, processGas);
  if (waterOutput && processWater) graph.addConnection(waterOutput, processWater);
  if (serviceOutput && processService) graph.addConnection(serviceOutput, processService);
  if (propertyOutput && processProperty) graph.addConnection(propertyOutput, processProperty);

  // Outputs from right side
  const processOutput1 = findOutputByField(manufacturingNode, "output.mainProduct");
  const processOutput2 = findOutputByField(manufacturingNode, "output.byproduct");
  const output1Input = Object.values(output1.inputs)[0];
  const output2Input = Object.values(output2.inputs)[0];
  const output2Output = Object.values(output2.outputs)[0];
  const wasteInput = findInputByField(wasteNode, "inputInstance.material");
  
  if (processOutput1 && output1Input) graph.addConnection(processOutput1, output1Input);
  if (processOutput2 && output2Input) graph.addConnection(processOutput2, output2Input);
  if (output2Output && wasteInput) graph.addConnection(output2Output, wasteInput);

  // Auto-arrange after setup
  setTimeout(() => autoArrangeNodes(), 100);
  setTimeout(() => autoArrangeNodes(), 500);
  setTimeout(() => refreshConnectionCoords(), 200);
  /* Fit the whole map on screen (React-Flow fitView pattern) */
  setTimeout(() => {
    const fit = computeFitView();
    if (fit) animateViewTo(fit.scale, fit.cx, fit.cy);
  }, 350);
  setTimeout(() => logGraphState("mounted-after"), 600);
});

onUnmounted(() => {
  window.removeEventListener("tm-open-node", onOpenNode);
  if (markerObserver) {
    markerObserver.disconnect();
    markerObserver = null;
  }
});

// Watch for changes and refresh connections
watch(
  () => [baklava.displayedGraph.nodes.length, baklava.displayedGraph.connections.length],
  () => {
    /* Avoid re-running full auto-arrange on every graph mutation; this was
       causing spawned process position jumps during + actions. */
    refreshConnectionCoords();
  }
);

/* Mobile focus mode upkeep:
   - newly added nodes (spawn buttons, LCA chain builder, loaded flows) get
     compact widths automatically
   - if the focused node gets deleted, fall back to all-compact view */
watch(
  () => baklava.displayedGraph.nodes.map((n) => n.id).join("|"),
  () => {
    if (expandedNodeId.value && !baklava.displayedGraph.findNodeById(expandedNodeId.value)) {
      expandedNodeId.value = null;
    }
    normalizeNodeWidths();
  }
);

/* Any node position change (dragging, auto-arrange, focus gathering) makes
   the custom edges re-anchor to the live port DOM. Raw (unrounded) values:
   the arrange can reproduce identical rounded positions, which would hide
   the mutation and leave stale endpoints (measured as ~120px detach). */
watch(
  () =>
    baklava.displayedGraph.nodes
      .map((n: any) => `${n.position.x}:${n.position.y}`)
      .join("|") + `|${baklava.displayedGraph.scaling}|${baklava.displayedGraph.panning.x}|${baklava.displayedGraph.panning.y}`,
  () => {
    connectionVersion.value += 1;
    requestAnimationFrame(markOffscreenNodes);
  }
);

const markOffscreenNodes = () => {
  const editor = document.querySelector(".baklava-editor");
  if (!editor) return;
  const er = editor.getBoundingClientRect();
  document.querySelectorAll(".baklava-node").forEach((el) => {
    const rect = el.getBoundingClientRect();
    const outside =
      rect.right < er.left + 8 ||
      rect.left > er.right - 8 ||
      rect.bottom < er.top + 8 ||
      rect.top > er.bottom - 8;
    el.classList.toggle("tm-offscreen", outside);
  });
};

const onOpenNode = (event: Event) => {
  const id = (event as CustomEvent<string>).detail;
  if (id) setExpanded(id);
};

onMounted(() => {
  window.addEventListener("tm-open-node", onOpenNode);
});
</script>
<template>
  <div
    class="editor-shell"
    @pointerdown.capture="handleBackgroundPointerDown"
    @pointerup="handleBackgroundPointerUp"
    @pointercancel="clearBackgroundDown"
  >
    <div v-if="showInstructions" class="instructions-overlay">
      <div class="instructions-panel">
        <button class="close-btn" @click="showInstructions = false">✕</button>
        <h2>IDEF0 Process Flow Editor</h2>
        <div class="instruction-section">
          <h3>Getting Started</h3>
          <ul>
            <li>Drag nodes by their center title area</li>
            <li>Connect ports by dragging from one port to another</li>
            <li>Click <strong>Auto-Arrange</strong> to organize the layout automatically</li>
            <li>Click <strong>Save</strong> to store your flow (sign in required)</li>
          </ul>
        </div>
        <div class="instruction-section">
          <h3>Node Types (IDEF0)</h3>
          <ul>
            <li><strong>Process Node:</strong> Central activity box — add inputs on the left, outputs on the right, controls on top, mechanisms on the bottom via the glowing <strong>+</strong> buttons</li>
            <li><strong>Input / Output:</strong> Material or information flowing in or out of the process</li>
            <li><strong>Machine / Energy / Gas / Water:</strong> Supporting resources connected at the bottom of the process</li>
            <li><strong>Service / Property:</strong> Additional mechanism resources</li>
          </ul>
        </div>
        <div class="instruction-section">
          <h3>Editing</h3>
          <ul>
            <li>Click any node title or field to edit it inline</li>
            <li>Use the glowing <strong>+</strong> buttons on a Process node to add new ports</li>
            <li>The <strong>✕</strong> delete button is visible only when the node has no connections</li>
            <li>Delete a connection by clicking it and pressing <kbd>Delete</kbd></li>
          </ul>
        </div>
        <div class="instruction-section">
          <h3>Navigation</h3>
          <ul>
            <li>Pan: Click and drag on empty canvas</li>
            <li>Zoom: Mouse wheel or pinch gesture</li>
            <li>Portrait / mobile: layout switches to vertical automatically</li>
          </ul>
        </div>
        <div class="instruction-section">
          <h3>Mobile Focus Mode</h3>
          <ul>
            <li>All nodes are shown as <strong>compact chips</strong> to save space</li>
            <li><strong>Tap a chip</strong> to expand it, center the view on it and pull its connected nodes close — lines stay short</li>
            <li>Tap the empty canvas (or tap it again) to collapse and restore the full layout</li>
            <li>Drag a chip to move it; drag from a dot to connect</li>
          </ul>
        </div>
        <button class="got-it-btn" @click="showInstructions = false">Got it!</button>
      </div>
    </div>

    <div class="save-toolbar">
      <button v-if="!showInstructions" class="help-btn" @click="showInstructions = true" title="Show instructions">?</button>
      <button class="save-btn" @click="handleSaveFlow" :disabled="isSaving" title="Save flow">
        {{ isSaving ? "Saving..." : "Save" }}
      </button>
      <input
        id="save-email"
        v-model="contactEmail"
        class="save-input"
        type="email"
        placeholder="Email"
        autocomplete="email"
        aria-label="Email address"
      />
      <input
        id="save-phone"
        v-model="contactPhone"
        class="save-input save-input--phone"
        type="tel"
        placeholder="Phone"
        autocomplete="tel"
        aria-label="Phone number"
      />
      <span v-if="saveStatus" class="save-status">{{ saveStatus }}</span>
    </div>
    <div v-if="saveError" class="save-error">{{ saveError }}</div>
    <div class="color-legend" aria-label="Node color legend">
      <span v-for="item in colorLegend" :key="item.label" class="legend-item">
        <span class="legend-swatch" :style="{ background: item.color, borderColor: item.border }"></span>
        {{ item.label }}
      </span>
    </div>
    <button v-if="false" class="arrange-btn" @click="handleAutoArrange" title="Auto-arrange nodes">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <rect x="3" y="3" width="7" height="7" />
        <rect x="14" y="3" width="7" height="7" />
        <rect x="3" y="14" width="7" height="7" />
        <rect x="14" y="14" width="7" height="7" />
      </svg>
      Auto-Arrange
    </button>


    <BaklavaEditor :view-model="baklava">
      <template #node="{ node, selected, dragging, onStartDrag, onSelect }">
        <!-- Hide subgraph nodes completely -->
        <template v-if="node.type && (node.type.includes('Subgraph') || node.type.includes('__baklava'))">
          <div style="display: none;"></div>
        </template>
        <!-- Render custom Process nodes -->
        <template v-else-if="node instanceof ProcessNode || node.type === 'ProcessNode'">
          <Components.Node
            :node="node"
            :selected="selected"
            :dragging="dragging"
            :on-start-drag="onStartDrag"
            :on-select="(event?: any) => onSelect(event)"
          >
            <template #title></template>
            <template #nodeInterface></template>
            <template #content>
              <div
                class="tm-node-drag-surface"
                @pointerdown="(event) => handleNodePointerDown(event as PointerEvent, node, onStartDrag, onSelect)"
                @pointerup="handleNodePointerUp"
                @pointercancel="clearTapDown"
              >
                <CompactNodeVue
                  v-if="node.id !== expandedNodeId"
                  :node="node"
                  :selected="selected"
                  :view-model="baklava"
                />
                <Idef0Node
                  v-else
                  :node="node"
                  :on-add-input="() => addInputPort(node as ProcessNode)"
                  :on-add-output="() => addOutputPort(node as ProcessNode)"
                  :on-add-mechanism="() => addMechanismPort(node as ProcessNode)"
                  :on-delete="() => deleteNode(node as ProcessNode)"
                />
              </div>
            </template>
          </Components.Node>
        </template>
        <!-- Render custom Resource nodes -->
        <template v-else-if="node instanceof ResourceNode || node.type === 'ResourceNode'">
          <Components.Node
            :node="node"
            :selected="selected"
            :dragging="dragging"
            :on-start-drag="onStartDrag"
            :on-select="(event?: any) => onSelect(event)"
          >
            <template #title></template>
            <template #nodeInterface></template>
            <template #content>
              <div
                class="tm-node-drag-surface"
                @pointerdown="(event) => handleNodePointerDown(event as PointerEvent, node, onStartDrag, onSelect)"
                @pointerup="handleNodePointerUp"
                @pointercancel="clearTapDown"
              >
                <CompactNodeVue
                  v-if="node.id !== expandedNodeId"
                  :node="node"
                  :selected="selected"
                  :view-model="baklava"
                />
                <ResourceNodeVue
                  v-else
                  :node="node"
                  :on-delete="() => deleteNode(node as ResourceNode)"
                  :on-output-connector="resourceHasRightSpawn(node) ? undefined : (intf) => addProcessFromOutput(node as ResourceNode, intf)"
                  :on-input-connector="resourceHasLeftSpawn(node) ? undefined : (intf) => addProcessBeforeInput(node as ResourceNode, intf)"
                  :on-lifecycle-tree="buildLifecycleTree"
                />
              </div>
            </template>
          </Components.Node>
        </template>
        <!-- Fallback for any other node types (shouldn't happen) -->
        <template v-else>
          <Components.Node
            :node="node"
            :selected="selected"
            :dragging="dragging"
            :on-start-drag="onStartDrag"
            :on-select="(event?: any) => onSelect(event)"
          />
        </template>
      </template>
      <template #connection="{ connection }">
        <TmConnection
          :connection="connection"
          :scaling="baklava.displayedGraph.scaling"
          :pan-x="baklava.displayedGraph.panning.x"
          :pan-y="baklava.displayedGraph.panning.y"
          :version="connectionVersion"
        />
      </template>
      <template #temporaryConnection="{ temporaryConnection }">
        <TmTempConnection
          v-if="temporaryConnection"
          :temporary-connection="temporaryConnection"
        />
      </template>
    </BaklavaEditor>

  </div>
</template>

<style>
/* Global styles to fix BaklavaJS node containers */
[data-node-type="ResourceNode"] {
  width: auto !important;
  max-width: 200px !important;
}

/* display:contents so the drag-surface wrapper doesn't introduce an extra box –
   Baklava computes port positions relative to .baklava-node via offsetLeft chain
   and an intermediate box would break the calculation. */
.tm-node-drag-surface {
  display: contents;
}

/* Grab cursor on the node content areas */
.idef0-node,
.resource-node {
  cursor: grab;
}

.idef0-node:active,
.resource-node:active {
  cursor: grabbing;
}
</style>

<style scoped>
.editor-shell {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  overflow: hidden;
}

.instructions-overlay {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background: hsl(160 30% 10% / 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10000;
  backdrop-filter: blur(6px);
}

.instructions-panel {
  background: hsl(var(--card));
  color: hsl(var(--foreground));
  border: 1.5px solid hsl(var(--border));
  border-radius: 12px;
  padding: 24px;
  max-width: 500px;
  max-height: 80vh;
  overflow-y: auto;
  box-shadow: var(--shadow-lg);
  position: relative;
}

.instructions-panel h2 {
  margin: 0 0 20px 0;
  font-size: 22px;
  font-family: 'Space Grotesk', sans-serif;
  color: hsl(var(--primary));
  text-align: center;
  border-bottom: 1.5px solid hsl(var(--border));
  padding-bottom: 12px;
}

.instructions-panel h3 {
  margin: 16px 0 8px 0;
  font-size: 15px;
  font-family: 'Space Grotesk', sans-serif;
  color: hsl(var(--accent));
}

.instruction-section {
  margin-bottom: 20px;
}

.instructions-panel ul {
  margin: 8px 0;
  padding-left: 20px;
  list-style: disc;
}

.instructions-panel li {
  margin: 6px 0;
  font-size: 14px;
  line-height: 1.5;
  color: hsl(var(--foreground));
}

.instructions-panel strong {
  color: hsl(var(--primary));
  font-weight: 600;
}

.close-btn {
  position: absolute;
  top: 12px;
  right: 12px;
  width: 30px;
  height: 30px;
  border: 1px solid hsl(var(--border));
  background: hsl(var(--secondary));
  color: hsl(var(--foreground));
  border-radius: 6px;
  cursor: pointer;
  font-size: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background 0.15s;
}

.close-btn:hover {
  background: hsl(var(--muted));
}

.got-it-btn {
  display: block;
  width: 100%;
  margin-top: 20px;
  padding: 11px;
  background: hsl(var(--primary));
  color: hsl(var(--primary-fg));
  border: none;
  border-radius: var(--radius);
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s;
}

.got-it-btn:hover {
  background: hsl(var(--accent));
}

.help-btn {
  width: 40px;
  height: 40px;
  padding: 0;
  border-radius: 50%;
  background: hsl(var(--primary));
  color: hsl(var(--primary-fg));
  border: none;
  font-size: 22px;
  font-weight: bold;
  cursor: pointer;
  box-shadow: var(--shadow-md);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: all 0.15s;
  flex-shrink: 0;
}

.help-btn:hover {
  background: hsl(var(--accent));
  transform: scale(1.08);
}

.save-toolbar {
  position: fixed;
  top: 16px;
  right: 16px;
  display: flex;
  align-items: center;
  gap: 8px;
  z-index: 1000;
}

.save-btn {
  padding: 7px 14px;
  background: hsl(var(--primary));
  color: hsl(var(--primary-fg));
  border: none;
  border-radius: var(--radius);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: var(--shadow-md);
  transition: all 0.15s;
}

.save-btn:hover {
  background: hsl(var(--accent));
  transform: translateY(-1px);
}

.save-btn:disabled {
  opacity: 0.6;
  cursor: default;
  transform: none;
}

.save-status {
  padding: 5px 10px;
  background: hsl(var(--secondary));
  color: hsl(var(--muted-fg));
  border: 1px solid hsl(var(--border));
  border-radius: 20px;
  font-size: 12px;
}

.save-input {
  padding: 6px 10px;
  border-radius: var(--radius);
  border: 1px solid hsl(var(--border));
  background: hsl(var(--card));
  color: hsl(var(--foreground));
  font-size: 13px;
  min-width: 72px;
  box-shadow: inset 0 1px 2px hsl(160 30% 10% / 0.04);
}

.save-input--phone {
  min-width: 43px;
}

.save-input:focus {
  outline: none;
  border-color: hsl(var(--primary));
  box-shadow: 0 0 0 2px hsl(var(--primary) / 0.15);
}

.save-error {
  position: fixed;
  top: 56px;
  right: 16px;
  color: hsl(var(--destructive));
  font-size: 12px;
  z-index: 1000;
}

.edge-indicators {
  position: fixed;
  inset: 0;
  pointer-events: none;
  z-index: 1100;
}

.edge-chip {
  position: fixed;
  pointer-events: auto;
  max-width: 180px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  padding: 6px 10px;
  border-radius: 12px;
  border: 1.5px solid hsl(var(--primary));
  background: #fff;
  color: hsl(160 30% 12%);
  box-shadow: var(--shadow-md);
  cursor: pointer;
  z-index: 1100;
  text-align: left;
}

.edge-chip-title,
.edge-chip-values {
  max-width: 160px;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
  line-height: 1.25;
}

.edge-chip-title {
  font-size: 11px;
  font-weight: 700;
  font-family: 'Space Grotesk', sans-serif;
}

.edge-chip-values {
  font-size: 9px;
  color: hsl(160 18% 28%);
}

.color-legend {
  position: fixed;
  left: 8px;
  bottom: 8px;
  z-index: 1000;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 8px;
  max-width: min(92vw, 420px);
  padding: 6px 8px;
  border-radius: 10px;
  background: hsl(160 22% 12% / 0.88);
  color: #fff;
  font-size: 10px;
  line-height: 1.2;
  pointer-events: none;
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}

.legend-swatch {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  border: 1.5px solid;
  flex-shrink: 0;
}


.arrange-btn {
  position: fixed;
  top: 16px;
  left: 16px;
  padding: 9px 14px;
  background: hsl(var(--primary));
  color: hsl(var(--primary-fg));
  border: none;
  border-radius: var(--radius);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  z-index: 1000;
  box-shadow: var(--shadow-md);
  display: flex;
  align-items: center;
  gap: 8px;
  transition: all 0.15s;
}

.arrange-btn:hover {
  background: hsl(var(--accent));
  transform: translateY(-1px);
  box-shadow: var(--shadow-lg);
}

.arrange-btn:active {
  transform: translateY(0);
}

.arrange-btn svg {
  width: 18px;
  height: 18px;
}


@media (max-width: 768px) {
  .instructions-panel {
    max-width: 90vw;
    max-height: 85vh;
    padding: 20px;
  }

  .instructions-panel h2 {
    font-size: 19px;
  }

  .instructions-panel h3 {
    font-size: 14px;
  }

  .instructions-panel li {
    font-size: 13px;
  }

  .help-btn {
    width: 36px;
    height: 36px;
    font-size: 20px;
  }

  .save-btn {
    padding: 7px 11px;
    font-size: 12px;
  }

  .save-toolbar {
    top: 12px;
    right: 12px;
    flex-wrap: wrap;
  }

  .save-input {
    min-width: 60px;
  }

  .save-input--phone {
    min-width: 38px;
  }

  .save-error {
    top: 68px;
    right: 12px;
  }
}
</style>
