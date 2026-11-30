<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { Components } from "@baklavajs/renderer-vue";
import type { AbstractNode, NodeInterface } from "@baklavajs/core";
import { loadReferences } from "../utils/references";
import { currentLang, loadNomenclature, nomenclatureValue, searchNomenclature } from "../utils/nomenclature";
import PhotoAttach from "./PhotoAttach.vue";

type Location = "left" | "right" | "top" | "bottom";
type PortMeta = {
  location?: Location;
};

type LifecycleTreeNode = {
  activity: {
    uuid: string;
    name: string;
    location: string;
    unit: string;
    product: string;
    database: string;
  };
  production: {
    product: string;
    amount: number;
    unit: string;
  };
  technosphere_inputs?: Array<{
    uuid: string;
    amount: number;
    unit: string;
    location: string;
    database: string;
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

const props = defineProps<{
  node: AbstractNode;
  onDelete?: () => void;
  onOutputConnector?: (intf: NodeInterface<unknown>) => void;
  onInputConnector?: (intf: NodeInterface<unknown>) => void;
  onLifecycleTree?: (tree: LifecycleTreeResponse) => void;
}>();

type ResourceFields = {
  origin?: string;
  inputQuantity?: number;
  unit?: string;
  harvestedAt?: string;
  bio?: boolean;
  location?: string;
  unitPriceFt?: number;
  currency?: string;
  buyer?: string;
  usedPercent?: number;
  grade?: string;
  format?: string;
  size?: string;
  expiryDate?: string;
  description?: string;
  owner?: string;
  details?: string;
  outputKg?: number;
  outputQuantity?: number;
  outputPercent?: number;
  outputUnit?: string;
  productType?: string;
  category?: string;
  images?: string[];
  notes?: string;
  destination?: string;
  quantity?: number;
  duration?: string;
  parameters?: string;
  lcaAutocompleteMainProduct?: boolean;
};

type ProductionOption = {
  uuid: string;
  production_name?: string;
  activity_name?: string;
  location?: string;
  unit?: string;
  similarity?: number;
};

const readFields = () => (props.node as AbstractNode & { fields?: ResourceFields }).fields ?? {};
/** Fields created before photos existed may lack the array; create it lazily. */
const ensureImages = () => {
  const fields = readFields();
  if (!Array.isArray(fields.images)) fields.images = [];
  return fields.images;
};
const saveField = (key: keyof ResourceFields, value: string | boolean) => {
  const fields = readFields();
  if (key === "bio") {
    fields.bio = Boolean(value);
  } else if (key === "inputQuantity" || key === "unitPriceFt" || key === "outputKg" || key === "outputQuantity" || key === "outputPercent" || key === "quantity" || key === "usedPercent") {
    const parsed = Number(value);
    (fields as any)[key] = Number.isFinite(parsed) ? parsed : 0;
  } else {
    (fields as any)[key] = String(value).trim();
  }
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
};
const readResourceType = () => (props.node as AbstractNode & { resourceType?: string }).resourceType ?? "";
const readTitle = () => (props.node as AbstractNode & { title?: string }).title ?? "";

const titleDraft = ref(readTitle());
const syncTitle = () => {
  (props.node as AbstractNode & { title?: string }).title = titleDraft.value.trim();
};

const isMainProductAutocompleteNode = computed(() => {
  return Boolean(readFields().lcaAutocompleteMainProduct) && readResourceType() === "output";
});

const autocompleteOptions = ref<ProductionOption[]>([]);
const autocompleteLoading = ref(false);
const autocompleteOpen = ref(false);
let autocompleteTimer: ReturnType<typeof setTimeout> | undefined;
let autocompleteAbort: AbortController | undefined;

const AUTOCOMPLETE_URL = "https://lca.trace.market/api/v1/production-options/autocomplete";
const LIFECYCLE_TREE_RESOLVE_URL = "https://lca.trace.market/api/v1/lifecycle-tree-resolve";

const clearAutocomplete = () => {
  autocompleteOptions.value = [];
  autocompleteOpen.value = false;
};

const fetchAutocomplete = async (query: string) => {
  if (!isMainProductAutocompleteNode.value) return;
  const trimmed = query.trim();
  if (trimmed.length < 2) {
    clearAutocomplete();
    return;
  }

  try {
    autocompleteAbort?.abort();
    const controller = new AbortController();
    autocompleteAbort = controller;
    autocompleteLoading.value = true;

    const response = await fetch(`${AUTOCOMPLETE_URL}?q=${encodeURIComponent(trimmed)}&limit=10`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Autocomplete request failed: ${response.status}`);
    }
    const payload = await response.json();
    const results = Array.isArray(payload?.results) ? (payload.results as ProductionOption[]) : [];
    autocompleteOptions.value = results;
    autocompleteOpen.value = results.length > 0;
  } catch (error) {
    if ((error as Error).name !== "AbortError") {
      console.error("[LCA] autocomplete failed", error);
      clearAutocomplete();
    }
  } finally {
    autocompleteLoading.value = false;
  }
};

const scheduleAutocomplete = (query: string) => {
  if (autocompleteTimer) {
    clearTimeout(autocompleteTimer);
  }
  autocompleteTimer = setTimeout(() => {
    fetchAutocomplete(query);
  }, 250);
};

const requestLifecycleTreeResolve = async (q: string) => {
  const query = q.trim();
  if (!query) return;

  try {
    const response = await fetch(LIFECYCLE_TREE_RESOLVE_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        q: query,
        mode: "upstream",
        flow_only: true,
        combine_matches: true,
        include_candidates: true,
        prefer_raw_material_roots: true,
    //    service: "ecoinvent_3_12_cutoff_fixed",
        max_candidates: 4,
        max_roots: 5,
        max_depth: 4,
        
        // Server-side filtering instructions for production materials supply chain
        exclude_categories: [
          "energy", "electricity", "heat", "power", "fuel",
          "transport", "logistics", "shipping", "vehicle",
          "chemical", "solvent", "lubricant", "additive",
          "water", "utility", "network", "infrastructure"
        ],
        
        // Optimize response payload
        max_children_per_node: 15,
        min_amount_threshold: 0.01,  // Ignore flows below 1%
        include_location: false,      // Skip detailed location info
        only_essential_fields: true,  // Return only: uuid, name, activity_name, production_name, amount, product
        
        // Response hints for backend optimization
        simplify_activity_names: true,  // Remove Cutoff/Region suffixes
        deduplicate_similar_inputs: true,  // Merge similar materials
        sort_by_amount_desc: true,  // Most important inputs first
      }),
    });

    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok) {
      console.error("[LCA] lifecycle-tree-resolve request failed", response.status, payload);
      return;
    }

    console.log("[LCA] lifecycle-tree-resolve response", payload);
    
    // Call the lifecycle tree callback if provided
    if (props.onLifecycleTree && payload) {
      props.onLifecycleTree(payload as LifecycleTreeResponse);
    }
  } catch (error) {
    console.error("[LCA] lifecycle-tree-resolve request error", error);
  }
};

const selectAutocompleteOption = async (option: ProductionOption) => {
  const label = (option.production_name || option.activity_name || "").trim();
  if (label) {
    titleDraft.value = label;
    syncTitle();
  }
  clearAutocomplete();
  await requestLifecycleTreeResolve(label || titleDraft.value);
};

const handleTitleInput = () => {
  syncTitle();
  if (isMainProductAutocompleteNode.value) {
    scheduleAutocomplete(titleDraft.value);
    return;
  }
  if (isInput.value || isOutput.value) scheduleRefSuggestions(titleDraft.value);
};

const handleTitleFocus = () => {
  if (isMainProductAutocompleteNode.value) {
    if (autocompleteOptions.value.length > 0) {
      autocompleteOpen.value = true;
    }
    return;
  }
  if (isInput.value || isOutput.value) void buildRefSuggestions(titleDraft.value);
};

const handleTitleBlur = () => {
  syncTitle();
  window.setTimeout(() => {
    autocompleteOpen.value = false;
    refOpen.value = false;
  }, 120);
};

watch(
  () => readTitle(),
  (next) => {
    if (next !== titleDraft.value) {
      titleDraft.value = next;
    }
  }
);

/* Reference autocomplete: already-recorded products (via /api/records) and
   CN 2026 / Taric suggestions for material and output titles; already-added
   tools for tool titles (via datalist). */
type RefSuggestion = { kind: "record" | "cn"; main: string; sub: string; value: string };
const refSuggestions = ref<RefSuggestion[]>([]);
const refOpen = ref(false);
const refLoading = ref(false);
let refTimer: ReturnType<typeof setTimeout> | undefined;
const toolRefs = ref<string[]>([]);
const toolDlId = `tm-tools-${String(props.node.id).replace(/[^a-zA-Z0-9-]/g, "")}`;
loadReferences().then((refs) => {
  toolRefs.value = refs.tools;
});

const buildRefSuggestions = async (query: string) => {
  const type = readResourceType();
  if (type !== "input" && type !== "output") return;
  const refs = await loadReferences();
  const q = query.trim().toLowerCase();
  const recordMatches = (q ? refs.products.filter((t) => t.toLowerCase().includes(q)) : refs.products)
    .slice(0, 5)
    .map((t) => ({ kind: "record" as const, main: t, sub: "Already recorded", value: t }));
  const cnMatches: RefSuggestion[] = [];
  if (q.length >= 2) {
    refLoading.value = true;
    try {
      const rows = await loadNomenclature(currentLang());
      cnMatches.push(
        ...searchNomenclature(rows, query, 10).map((row) => ({
          kind: "cn" as const,
          main: row.label,
          sub: `CN ${row.code} · 2026`,
          value: nomenclatureValue(row),
        }))
      );
    } catch {
      /* catalogue unavailable: record matches only */
    }
    refLoading.value = false;
  }
  refSuggestions.value = [...recordMatches, ...cnMatches];
  refOpen.value = refSuggestions.value.length > 0;
};

const scheduleRefSuggestions = (query: string) => {
  if (refTimer) clearTimeout(refTimer);
  refTimer = setTimeout(() => {
    void buildRefSuggestions(query);
  }, 250);
};

const selectRefOption = (option: RefSuggestion) => {
  titleDraft.value = option.value;
  syncTitle();
  refOpen.value = false;
};

const editingOrigin = ref(false);
const originDraft = ref("");
const startEditOrigin = () => {
  originDraft.value = readFields().origin ?? "";
  editingOrigin.value = true;
};
const saveOrigin = () => {
  const fields = readFields();
  fields.origin = originDraft.value.trim();
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
  editingOrigin.value = false;
};

const editingOutputKg = ref(false);
const outputKgDraft = ref("1");
const startEditOutputKg = () => {
  const current = readFields().outputKg;
  outputKgDraft.value = current === undefined || Number.isNaN(current) ? "1" : String(current);
  editingOutputKg.value = true;
};
const saveOutputKg = () => {
  const parsed = Number(outputKgDraft.value);
  const safeValue = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  const fields = readFields();
  fields.outputKg = safeValue;
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
  outputKgDraft.value = String(safeValue);
  editingOutputKg.value = false;
};

const editingDestination = ref(false);
const destinationDraft = ref("");
const startEditDestination = () => {
  destinationDraft.value = readFields().destination ?? "";
  editingDestination.value = true;
};
const saveDestination = () => {
  const fields = readFields();
  fields.destination = destinationDraft.value.trim();
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
  editingDestination.value = false;
};

const editingInputQuantity = ref(false);
const inputQuantityDraft = ref("0");
const startEditInputQuantity = () => {
  const current = readFields().inputQuantity;
  inputQuantityDraft.value = current === undefined || Number.isNaN(current) ? "0" : String(current);
  editingInputQuantity.value = true;
};
const saveInputQuantity = () => {
  const parsed = Number(inputQuantityDraft.value);
  const safeValue = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  const fields = readFields();
  fields.inputQuantity = safeValue;
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
  inputQuantityDraft.value = String(safeValue);
  editingInputQuantity.value = false;
};

const detailsDraft = ref("");
const syncDetails = () => {
  const fields = readFields();
  fields.details = detailsDraft.value;
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
};

watch(
  () => readFields().details,
  (next) => {
    detailsDraft.value = next ?? "";
  },
  { immediate: true }
);

const editingQuantity = ref(false);
const quantityDraft = ref("0");
const startEditQuantity = () => {
  const current = readFields().quantity;
  quantityDraft.value = current === undefined || Number.isNaN(current) ? "0" : String(current);
  editingQuantity.value = true;
};
const saveQuantity = () => {
  const parsed = Number(quantityDraft.value);
  const safeValue = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  const fields = readFields();
  fields.quantity = safeValue;
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
  quantityDraft.value = String(safeValue);
  editingQuantity.value = false;
};

const editingDuration = ref(false);
const durationDraft = ref("");
const startEditDuration = () => {
  durationDraft.value = readFields().duration ?? "";
  editingDuration.value = true;
};
const saveDuration = () => {
  const fields = readFields();
  fields.duration = durationDraft.value.trim();
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
  editingDuration.value = false;
};

const parametersDraft = ref("");
const syncParameters = () => {
  const fields = readFields();
  fields.parameters = parametersDraft.value;
  (props.node as AbstractNode & { fields?: ResourceFields }).fields = fields;
};

watch(
  () => readFields().parameters,
  (next) => {
    parametersDraft.value = next ?? "";
  },
  { immediate: true }
);

const readLocation = (intf: NodeInterface<unknown>) =>
  (intf as NodeInterface<unknown> & { data?: PortMeta }).data?.location;

/** Detect portrait / vertical screen orientation */
const isVertical = ref(false);
const updateOrientation = () => {
  isVertical.value = typeof window !== "undefined" && window.innerHeight > window.innerWidth;
};

// Track total connections across all ports to conditionally show the delete button
const totalConnectionCount = ref(0);
const connectionToken = Symbol("ResourceNode.connectionCount");

const syncConnectionCount = () => {
  totalConnectionCount.value = [
    ...Object.values(props.node.inputs),
    ...Object.values(props.node.outputs),
  ].reduce((sum, intf) => sum + (intf as NodeInterface).connectionCount, 0);
};

const hasMultipleConnections = computed(() => totalConnectionCount.value > 1);

onMounted(() => {
  updateOrientation();
  window.addEventListener("resize", updateOrientation);

  syncConnectionCount();
  const allIntfs = [...Object.values(props.node.inputs), ...Object.values(props.node.outputs)] as NodeInterface[];
  allIntfs.forEach((intf) => {
    intf.events.setConnectionCount.subscribe(connectionToken, () => syncConnectionCount());
  });
});
onUnmounted(() => {
  window.removeEventListener("resize", updateOrientation);

  if (autocompleteTimer) {
    clearTimeout(autocompleteTimer);
  }
  autocompleteAbort?.abort();

  const allIntfs = [...Object.values(props.node.inputs), ...Object.values(props.node.outputs)] as NodeInterface[];
  allIntfs.forEach((intf) => {
    intf.events.setConnectionCount.unsubscribe(connectionToken);
  });
});

/**
 * In portrait mode, remap resource-node port sides so a horizontal
 * arrow still leaves toward the right:
 *   right (input outputs)     → bottom  (face the process from above)
 *   left  (output inputs)     → top     (face the process from below)
 *   top   (mechanism outputs) → right   (mechanisms sit left of the process)
 *   bottom                    → bottom
 */
const remapSide = (side: Location): Location => {
  if (!isVertical.value) return side;
  const map: Record<Location, Location> = { right: "bottom", left: "top", top: "right", bottom: "bottom" };
  return map[side] ?? side;
};

const allPorts = computed(() => [...Object.values(props.node.inputs), ...Object.values(props.node.outputs)]);
const leftPorts = computed(() => allPorts.value.filter((intf) => readLocation(intf) === "left"));
const rightPorts = computed(() => allPorts.value.filter((intf) => readLocation(intf) === "right"));
const topPorts = computed(() => allPorts.value.filter((intf) => readLocation(intf) === "top"));
const bottomPorts = computed(() => allPorts.value.filter((intf) => readLocation(intf) === "bottom"));

const resourceType = computed(() => readResourceType());
const isInput = computed(() => resourceType.value === "input");
const isOutput = computed(() => resourceType.value === "output");
const isQuantityNode = computed(() => ["energy", "gas", "water"].includes(resourceType.value));
const isTimedNode = computed(() => ["machine", "service", "property"].includes(resourceType.value));
const isTool = computed(() => resourceType.value === "tool");

const outputPointerStart = ref<{ x: number; y: number } | null>(null);
const handleOutputPointerDown = (event: PointerEvent, intf: NodeInterface<unknown>) => {
  if (!isOutput.value) return;
  if (readLocation(intf) !== "right") return;
  outputPointerStart.value = { x: event.clientX, y: event.clientY };
};

const handleOutputPointerUp = (event: PointerEvent, intf: NodeInterface<unknown>) => {
  if (!isOutput.value) return;
  if (readLocation(intf) !== "right") return;
  const start = outputPointerStart.value;
  outputPointerStart.value = null;
  if (!start) return;
  const dx = event.clientX - start.x;
  const dy = event.clientY - start.y;
  if (Math.hypot(dx, dy) > 6) return;
  props.onOutputConnector?.(intf);
};

/* Input connector: + badge on the left side of "input" type nodes */
const inputPointerStart = ref<{ x: number; y: number } | null>(null);
const handleInputPointerDown = (event: PointerEvent, intf: NodeInterface<unknown>) => {
  if (!isInput.value) return;
  event.stopPropagation();
  event.preventDefault();
  inputPointerStart.value = { x: event.clientX, y: event.clientY };
};

const handleInputPointerUp = (event: PointerEvent, intf: NodeInterface<unknown>) => {
  if (!isInput.value) return;
  event.stopPropagation();
  event.preventDefault();
  const start = inputPointerStart.value;
  inputPointerStart.value = null;
  if (!start) return;
  const dx = event.clientX - start.x;
  const dy = event.clientY - start.y;
  if (Math.hypot(dx, dy) > 6) return;
  props.onInputConnector?.(intf);
};

/* Standalone input connector handlers (when no left ports exist yet) */
const handleInputPointerDownStandalone = (event: PointerEvent) => {
  if (!isInput.value) return;
  event.stopPropagation();
  event.preventDefault();
  inputPointerStart.value = { x: event.clientX, y: event.clientY };
};

const handleInputPointerUpStandalone = (event: PointerEvent) => {
  if (!isInput.value) return;
  event.stopPropagation();
  event.preventDefault();
  const start = inputPointerStart.value;
  inputPointerStart.value = null;
  if (!start) return;
  const dx = event.clientX - start.x;
  const dy = event.clientY - start.y;
  if (Math.hypot(dx, dy) > 6) return;
  /* Pass the right-side output as the interface reference; App.vue will
     create the actual left-side input port on this resource node. */
  const rightIntf = rightPorts.value[0];
  if (rightIntf) props.onInputConnector?.(rightIntf);
};

const clampCount = (count: number) => (count > 0 ? count : 1);
const getPortStyle = (side: Location, index: number, count: number) => {
  const safeCount = clampCount(count);
  const fraction = (index + 1) / (safeCount + 1);

  if (side === "left") {
    return {
      position: "absolute",
      left: "0%",
      top: `${fraction * 100}%`,
      transform: "translate(-50%, -50%)",
    };
  }

  if (side === "right") {
    return {
      position: "absolute",
      left: "100%",
      top: `${fraction * 100}%`,
      transform: "translate(-50%, -50%)",
    };
  }

  if (side === "top") {
    return {
      position: "absolute",
      left: `${fraction * 100}%`,
      top: "0%",
      transform: "translate(-50%, -50%)",
    };
  }

  return {
    position: "absolute",
    left: `${fraction * 100}%`,
    top: "100%",
    transform: "translate(-50%, -50%)",
  };
};

const NodeInterfaceView = Components.NodeInterface;
</script>

<template>
  <div class="resource-node">
    <template v-for="(intf, index) in leftPorts" :key="intf.id">
      <NodeInterfaceView
        :node="node"
        :intf="intf"
        :style="getPortStyle(remapSide('left'), index, leftPorts.length)"
      />
      <!-- + badge to the left of existing left-side ports (upstream spawn) -->
      <span
        v-if="isInput && props.onInputConnector"
        class="output-add-badge"
        :style="{ position: 'absolute', left: 'calc(0% - 26px)', top: `${((index + 1) / (leftPorts.length + 1)) * 100}%`, transform: 'translate(0, -50%)', zIndex: 100 }"
        @pointerdown.capture.stop.prevent="handleInputPointerDown($event, intf)"
        @pointerup.capture.stop.prevent="handleInputPointerUp($event, intf)"
      >+</span>
    </template>

    <!-- Standalone + badge for input nodes that have no left ports yet -->
    <span
      v-if="isInput && leftPorts.length === 0 && props.onInputConnector"
      class="output-add-badge"
      :style="{ position: 'absolute', left: 'calc(0% - 26px)', top: '50%', transform: 'translate(0, -50%)', zIndex: 100 }"
      @pointerdown.capture.stop.prevent="handleInputPointerDownStandalone($event)"
      @pointerup.capture.stop.prevent="handleInputPointerUpStandalone($event)"
    >+</span>

    <template v-for="(intf, index) in rightPorts" :key="intf.id">
      <NodeInterfaceView
        :node="node"
        :intf="intf"
        :style="getPortStyle(remapSide('right'), index, rightPorts.length)"
        @pointerdown.capture="handleOutputPointerDown($event, intf)"
        @pointerup.capture="handleOutputPointerUp($event, intf)"
      />
      <!-- + badge to the right of right-side ports on output nodes (downstream spawn) -->
      <span
        v-if="isOutput"
        class="output-add-badge"
        :style="{ position: 'absolute', left: 'calc(100% + 10px)', top: `${((index + 1) / (rightPorts.length + 1)) * 100}%`, transform: 'translate(0, -50%)', zIndex: 100 }"
        @pointerdown.capture.stop.prevent="handleOutputPointerDown($event, intf)"
        @pointerup.capture.stop.prevent="handleOutputPointerUp($event, intf)"
      >+</span>
    </template>

    <NodeInterfaceView
      v-for="(intf, index) in topPorts"
      :key="intf.id"
      :node="node"
      :intf="intf"
      :style="getPortStyle(remapSide('top'), index, topPorts.length)"
    />

    <NodeInterfaceView
      v-for="(intf, index) in bottomPorts"
      :key="intf.id"
      :node="node"
      :intf="intf"
      :style="getPortStyle(remapSide('bottom'), index, bottomPorts.length)"
    />

    <div class="resource-title">
      <div class="title-input-wrap">
        <input
          v-model="titleDraft"
          class="title-input"
          type="text"
          :list="isTool ? toolDlId : undefined"
          @input="handleTitleInput"
          @focus="handleTitleFocus"
          @blur="handleTitleBlur"
        />
        <datalist v-if="isTool" :id="toolDlId">
          <option v-for="tool in toolRefs" :key="tool" :value="tool"></option>
        </datalist>
        <div
          v-if="isMainProductAutocompleteNode && (autocompleteOpen || autocompleteLoading)"
          class="title-autocomplete-panel"
        >
          <div v-if="autocompleteLoading" class="title-autocomplete-hint">Keresés…</div>
          <button
            v-for="option in autocompleteOptions"
            :key="option.uuid"
            type="button"
            class="title-autocomplete-option"
            @pointerdown.prevent="selectAutocompleteOption(option)"
          >
            <template v-if="option.production_name && option.production_name.includes(' | ')">
              <span class="title-autocomplete-main">{{ option.production_name.split(' | ')[0] }}</span>
              <span class="title-autocomplete-sub">{{ option.production_name.split(' | ').slice(1).join(' | ') }}</span>
            </template>
            <template v-else>
              <span class="title-autocomplete-main">{{ option.production_name || option.activity_name || option.uuid }}</span>
            </template>
          </button>
          <div v-if="!autocompleteLoading && autocompleteOptions.length === 0" class="title-autocomplete-hint">Nincs találat</div>
        </div>
        <div
          v-else-if="(isInput || isOutput) && (refOpen || refLoading)"
          class="title-autocomplete-panel"
        >
          <div v-if="refLoading" class="title-autocomplete-hint">Keresés…</div>
          <button
            v-for="(option, index) in refSuggestions"
            :key="index"
            type="button"
            class="title-autocomplete-option"
            @pointerdown.prevent="selectRefOption(option)"
          >
            <span class="title-autocomplete-main">{{ option.main }}</span>
            <span class="title-autocomplete-sub">{{ option.sub }}</span>
          </button>
          <div v-if="!refLoading && refSuggestions.length === 0" class="title-autocomplete-hint">Nincs találat</div>
        </div>
      </div>
      <button v-show="!hasMultipleConnections" class="delete-btn" type="button" title="Delete" @click.stop="props.onDelete?.()">
        ×
      </button>
    </div>

    <div v-if="isInput" class="resource-fields">
      <div class="field-row">
        <span class="field-label">Product type</span>
        <template v-if="editingOrigin">
          <input
            v-model="originDraft"
            class="field-input"
            type="text"
            placeholder=""
            @keyup.enter="saveOrigin"
            @blur="saveOrigin"
          />
        </template>
        <button v-else type="button" class="field-value" @click.stop="startEditOrigin">
          {{ readFields().origin || "-" }}
        </button>
      </div>
      <div class="field-row">
        <span class="field-label">Quantity</span>
        <template v-if="editingInputQuantity">
          <input
            v-model="inputQuantityDraft"
            class="field-input"
            type="number"
            min="0"
            step="0.01"
            @keyup.enter="saveInputQuantity"
            @blur="saveInputQuantity"
          />
        </template>
        <button v-else type="button" class="field-value" @click.stop="startEditInputQuantity">
          {{ readFields().inputQuantity ?? 0 }}
        </button>
      </div>
      <div class="field-row">
        <span class="field-label">Unit</span>
        <select class="field-input" :value="readFields().unit || 'g'" @change="saveField('unit', ($event.target as HTMLSelectElement).value)">
          <option value="g">g</option>
          <option value="ml">ml</option>
          <option value="db">db</option>
        </select>
      </div>
      <div class="field-row">
        <span class="field-label">Harvested</span>
        <input class="field-input" type="date" :value="readFields().harvestedAt || ''" @change="saveField('harvestedAt', ($event.target as HTMLInputElement).value)" />
      </div>
      <label class="field-row field-check">
        <input type="checkbox" :checked="Boolean(readFields().bio)" @change="saveField('bio', ($event.target as HTMLInputElement).checked)" />
        <span class="field-label">Bio / organic</span>
      </label>
      <div class="field-row">
        <span class="field-label">Location</span>
        <input class="field-input" :value="readFields().location || ''" placeholder="Only if harvested there" @blur="saveField('location', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Item price</span>
        <input class="field-input" type="number" min="0" :value="readFields().unitPriceFt ?? 0" @blur="saveField('unitPriceFt', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Currency</span>
        <select class="field-input" :value="readFields().currency || 'HUF'" @change="saveField('currency', ($event.target as HTMLSelectElement).value)">
          <option>HUF</option>
          <option>EUR</option>
          <option>USD</option>
        </select>
      </div>
      <div class="field-row">
        <span class="field-label">Buyer</span>
        <input class="field-input" :value="readFields().buyer || ''" @blur="saveField('buyer', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Used %</span>
        <input class="field-input" type="number" min="0" max="100" step="any" :value="readFields().usedPercent ?? ''" @blur="saveField('usedPercent', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Grade</span>
        <input class="field-input" :value="readFields().grade || ''" @blur="saveField('grade', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Format</span>
        <input class="field-input" :value="readFields().format || ''" @blur="saveField('format', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Size</span>
        <input class="field-input" :value="readFields().size || ''" @blur="saveField('size', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Expiry date</span>
        <input class="field-input" type="date" :value="readFields().expiryDate || ''" @change="saveField('expiryDate', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Description</span>
        <textarea class="field-textarea" rows="2" :value="readFields().description || ''" @blur="saveField('description', ($event.target as HTMLTextAreaElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Notes</span>
        <textarea
          v-model="detailsDraft"
          class="field-textarea"
          rows="2"
          @blur="syncDetails"
        />
      </div>
      <PhotoAttach :images="readFields().images ?? ensureImages()" />
    </div>

    <div v-else-if="isTool" class="resource-fields">
      <div class="field-row">
        <span class="field-label">Quantity</span>
        <input class="field-input" type="number" min="0" step="any" :value="readFields().quantity ?? 1" @blur="saveField('quantity', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Unit</span>
        <input class="field-input" :value="readFields().unit || 'db'" @blur="saveField('unit', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Owner</span>
        <input class="field-input" :value="readFields().owner || ''" @blur="saveField('owner', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="text-caption">Tools are reusable. Assignment records usage, not a transfer.</div>
    </div>

    <div v-else-if="isOutput" class="resource-fields">
      <div class="field-row">
        <span class="field-label">Category</span>
        <select class="field-input" :value="readFields().category || 'food'" @change="saveField('category', ($event.target as HTMLSelectElement).value)">
          <option value="food">food</option>
          <option value="non-food">non-food</option>
        </select>
      </div>
      <div class="field-row">
        <span class="field-label">Output share %</span>
        <input class="field-input" type="number" min="0" max="100" step="any" :value="readFields().outputPercent ?? 0" @blur="saveField('outputPercent', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Output quantity</span>
        <input class="field-input" type="number" min="0" step="any" :value="readFields().outputQuantity ?? readFields().outputKg ?? 0" @blur="saveField('outputQuantity', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Unit</span>
        <select class="field-input" :value="readFields().outputUnit || 'g'" @change="saveField('outputUnit', ($event.target as HTMLSelectElement).value)">
          <option value="g">g</option>
          <option value="ml">ml</option>
          <option value="db">db</option>
        </select>
      </div>
      <div class="field-row">
        <span class="field-label">Output product type</span>
        <input class="field-input" :value="readFields().productType || ''" placeholder="CN lookup on the title" @blur="saveField('productType', ($event.target as HTMLInputElement).value)" />
      </div>
      <label class="field-row field-check">
        <input type="checkbox" :checked="Boolean(readFields().bio)" @change="saveField('bio', ($event.target as HTMLInputElement).checked)" />
        <span class="field-label">Bio / organic</span>
      </label>
      <div class="field-row">
        <span class="field-label">Grade</span>
        <input class="field-input" :value="readFields().grade || ''" @blur="saveField('grade', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Size</span>
        <input class="field-input" :value="readFields().size || ''" @blur="saveField('size', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Format</span>
        <input class="field-input" :value="readFields().format || ''" @blur="saveField('format', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Expiry date</span>
        <input class="field-input" type="date" :value="readFields().expiryDate || ''" @change="saveField('expiryDate', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Item price</span>
        <input class="field-input" type="number" min="0" step="any" :value="readFields().unitPriceFt ?? 0" @blur="saveField('unitPriceFt', ($event.target as HTMLInputElement).value)" />
      </div>
      <div class="field-row">
        <span class="field-label">Currency</span>
        <select class="field-input" :value="readFields().currency || 'HUF'" @change="saveField('currency', ($event.target as HTMLSelectElement).value)">
          <option>HUF</option>
          <option>EUR</option>
          <option>USD</option>
        </select>
      </div>
      <div class="field-row">
        <span class="field-label">Notes</span>
        <textarea class="field-textarea" rows="2" :value="readFields().notes || ''" @blur="saveField('notes', ($event.target as HTMLTextAreaElement).value)" />
      </div>
      <PhotoAttach :images="readFields().images ?? ensureImages()" />
    </div>

    <div v-else-if="isQuantityNode" class="resource-fields">
      <div class="field-row">
        <span class="field-label">mennyiség</span>
        <template v-if="editingQuantity">
          <input
            v-model="quantityDraft"
            class="field-input"
            type="number"
            min="0"
            step="0.01"
            @keyup.enter="saveQuantity"
            @blur="saveQuantity"
          />
        </template>
        <button v-else type="button" class="field-value" @click.stop="startEditQuantity">
          {{ readFields().quantity ?? 0 }}
        </button>
      </div>
    </div>

    <div v-else-if="isTimedNode" class="resource-fields">
      <div class="field-row">
        <span class="field-label">duration</span>
        <template v-if="editingDuration">
          <input
            v-model="durationDraft"
            class="field-input"
            type="text"
            placeholder=""
            @keyup.enter="saveDuration"
            @blur="saveDuration"
          />
        </template>
        <button v-else type="button" class="field-value" @click.stop="startEditDuration">
          {{ readFields().duration || "-" }}
        </button>
      </div>
      <div class="field-row">
        <span class="field-label">parameters</span>
        <textarea
          v-model="parametersDraft"
          class="field-textarea"
          rows="2"
          @blur="syncParameters"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.resource-node {
  display: flex;
  align-items: center;
  background: #fff;
  border: 1.5px solid hsl(var(--primary));
  color: hsl(160 30% 12%);
  border-radius: var(--radius);
  padding: 8px 12px;
  min-width: 100px;
  max-width: 200px;
  width: var(--width, auto);
  cursor: move;
  position: relative;
  gap: 8px;
  flex-wrap: wrap;
  box-shadow: var(--shadow-md);
}

.resource-node.selected {
  border-color: hsl(var(--accent));
  box-shadow: 0 0 0 3px hsl(var(--accent) / 0.2), var(--shadow-md);
}

.resource-node:active {
  cursor: grabbing;
}

.resource-title {
  flex: 1;
  text-align: center;
  color: hsl(var(--foreground));
  font-size: 11px;
  font-weight: 600;
  padding: 0 8px;
  white-space: nowrap;
  width: 100%;
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 6px;
}

.title-input-wrap {
  position: relative;
  width: 100%;
}

.title-input {
  width: 100%;
  background: hsl(var(--secondary));
  border: 1px solid hsl(var(--border));
  color: hsl(var(--foreground));
  font-size: 12px;
  font-weight: 700;
  font-family: 'Space Grotesk', sans-serif;
  padding: 4px 6px;
  border-radius: calc(var(--radius) - 2px);
  text-align: center;
  transition: border-color 0.15s;
}

.title-input:focus {
  outline: none;
  border-color: hsl(var(--primary));
  box-shadow: 0 0 0 2px hsl(var(--primary) / 0.15);
}

.title-autocomplete-panel {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(100% + 4px);
  z-index: 250;
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 220px;
  overflow: auto;
  background: hsl(var(--card));
  border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 2px);
  box-shadow: var(--shadow-md);
  padding: 4px;
}

.title-autocomplete-option {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  width: 100%;
  text-align: left;
  background: transparent;
  border: 0;
  border-radius: calc(var(--radius) - 4px);
  color: hsl(var(--foreground));
  cursor: pointer;
  padding: 6px;
}

.title-autocomplete-option:hover {
  background: hsl(var(--primary) / 0.1);
}

.title-autocomplete-main {
  font-size: 11px;
  font-weight: 600;
}

.title-autocomplete-sub {
  font-size: 10px;
  color: hsl(var(--muted-fg));
}

.title-autocomplete-hint {
  font-size: 10px;
  color: hsl(var(--muted-fg));
  padding: 4px 6px;
}

.delete-btn {
  width: 22px;
  height: 22px;
  min-width: 22px;
  min-height: 22px;
  aspect-ratio: 1;
  flex-shrink: 0;
  border-radius: 50%;
  border: 1px solid hsl(var(--border));
  background: hsl(var(--secondary));
  color: hsl(var(--foreground));
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  padding: 0;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}

.delete-btn:hover {
  background: hsl(var(--destructive) / 0.1);
  border-color: hsl(var(--destructive));
  color: hsl(var(--destructive));
}

.resource-fields {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}

.field-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 10px;
  color: hsl(var(--foreground));
}

.field-check {
  flex-direction: row;
  align-items: center;
  gap: 6px;
}

.field-label {
  font-weight: 600;
  color: hsl(var(--muted-fg));
}

.field-value {
  background: transparent;
  border: 1px dashed hsl(var(--primary) / 0.5);
  color: hsl(var(--foreground));
  font-size: 10px;
  padding: 4px 6px;
  border-radius: calc(var(--radius) - 2px);
  text-align: left;
  cursor: text;
  transition: background 0.12s;
}

.field-value:hover {
  background: hsl(var(--primary) / 0.07);
}

.field-input {
  background: hsl(var(--secondary));
  border: 1px solid hsl(var(--border));
  color: hsl(var(--foreground));
  font-size: 10px;
  padding: 4px 6px;
  border-radius: calc(var(--radius) - 2px);
  outline: none;
  transition: border-color 0.15s;
}

.field-input:focus {
  border-color: hsl(var(--primary));
  box-shadow: 0 0 0 2px hsl(var(--primary) / 0.12);
}

.field-textarea {
  background: hsl(var(--secondary));
  border: 1px solid hsl(var(--border));
  color: hsl(var(--foreground));
  font-size: 10px;
  padding: 4px 6px;
  border-radius: calc(var(--radius) - 2px);
  outline: none;
  resize: vertical;
  min-height: 40px;
  transition: border-color 0.15s;
}

.field-textarea:focus {
  border-color: hsl(var(--primary));
  box-shadow: 0 0 0 2px hsl(var(--primary) / 0.12);
}

.resource-node :deep(.baklava-node-interface) {
  width: 12px;
  height: 12px;
  padding: 0;
  margin: 0;
  line-height: 0;
  font-size: 0;
}

@media (max-width: 768px) {
  .resource-node {
    padding: 10px 14px;
  }

  .resource-node :deep(.baklava-node-interface) {
    width: 16px;
    height: 16px;
  }

  .title-input {
    font-size: 13px;
  }

  .field-input,
  .field-textarea,
  .field-value {
    font-size: 12px;
  }
}

.resource-node :deep(.baklava-node-interface > span) {
  display: none;
}

.output-add-badge {
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: hsl(var(--accent));
  color: hsl(var(--background));
  font-size: 14px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: auto;
  cursor: pointer;
  z-index: 100;
  box-shadow: 0 0 0 2px hsl(var(--accent) / 0.35);
  transition: transform 0.15s, box-shadow 0.15s;
}

.output-add-badge:hover {
  box-shadow: 0 0 0 4px hsl(var(--accent) / 0.55);
  background: hsl(var(--primary));
}

</style>
