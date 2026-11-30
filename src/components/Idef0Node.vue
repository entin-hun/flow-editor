<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import type { CSSProperties } from "vue";
import type { AbstractNode, NodeInterface } from "@baklavajs/core";
import { Components } from "@baklavajs/renderer-vue";
import { loadReferences } from "../utils/references";
import PhotoAttach from "./PhotoAttach.vue";

type Location = "left" | "right" | "top" | "bottom";

type PortMeta = {
  location?: Location;
};

const props = defineProps<{
  node: AbstractNode;
  onAddInput?: () => void;
  onAddOutput?: () => void;
  onAddMechanism?: () => void;
  onDelete?: () => void;
}>();

const titleDraft = ref("");
const readTitle = () => (props.node as AbstractNode & { title?: string }).title ?? "";
const syncTitle = () => {
  (props.node as AbstractNode & { title?: string }).title = titleDraft.value.trim();
};

watch(
  () => readTitle(),
  (next) => {
    titleDraft.value = next;
  },
  { immediate: true }
);

const PROCESS_LABELS = [
  ["peeling", "Peeling"],
  ["sorting", "Sorting"],
  ["pitting", "Pitting"],
  ["drying", "Drying"],
  ["milling", "Milling"],
  ["blending", "Blending"],
  ["freezedrying", "Freeze-drying"],
  ["distillation", "Distillation"],
  ["pyrolysis", "Pyrolysis"],
  ["printing", "Printing"],
  ["sale", "Sale"],
  ["delivery", "Delivery"],
  ["buying", "Buying"],
  ["processing", "Other"],
] as const;

type ProcessForm = {
  labels: string[];
  durationMinutes: string;
  startedAt: string;
  temperatureMin: string;
  temperatureMax: string;
  gathering: string;
  participants: string;
  method: string;
  location: string;
  tools: string;
  notes: string;
  images: string[];
};

const readForm = (): ProcessForm => {
  const form = (props.node as AbstractNode & { form?: ProcessForm }).form;
  return {
    labels: form?.labels?.length ? [...form.labels] : ["processing"],
    durationMinutes: form?.durationMinutes ?? "",
    startedAt: form?.startedAt ?? "",
    temperatureMin: form?.temperatureMin ?? "",
    temperatureMax: form?.temperatureMax ?? "",
    gathering: form?.gathering ?? "",
    participants: form?.participants ?? "",
    method: form?.method ?? "",
    location: form?.location ?? "",
    tools: form?.tools ?? "",
    notes: form?.notes ?? (props.node as AbstractNode & { details?: string }).details ?? "",
    images: Array.isArray(form?.images) ? form.images : [],
  };
};

const formDraft = ref<ProcessForm>(readForm());
const syncForm = () => {
  const node = props.node as AbstractNode & { form?: ProcessForm; details?: string };
  node.form = { ...formDraft.value, labels: [...formDraft.value.labels] };
  node.details = [formDraft.value.labels.join(", "), formDraft.value.gathering, formDraft.value.notes].filter(Boolean).join(" · ");
};

/* Multiple labels with free-text entry: chips + input + datalist of the
   standard labels, mirroring the Record form's use-chips select. */
const labelInput = ref("");
const addLabel = () => {
  const value = labelInput.value.trim();
  if (!value) return;
  if (!formDraft.value.labels.includes(value)) formDraft.value.labels.push(value);
  labelInput.value = "";
  syncForm();
};
const removeLabel = (index: number) => {
  formDraft.value.labels.splice(index, 1);
  syncForm();
};

/* Reference autocomplete: already-recorded processes for the title field. */
const processRefs = ref<string[]>([]);
const processDlId = `tm-processes-${String(props.node.id).replace(/[^a-zA-Z0-9-]/g, "")}`;
loadReferences().then((refs) => {
  processRefs.value = refs.processes;
});

watch(
  () => props.node.id,
  () => {
    formDraft.value = readForm();
  }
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
const connectionToken = Symbol("Idef0Node.connectionCount");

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

  const allIntfs = [...Object.values(props.node.inputs), ...Object.values(props.node.outputs)] as NodeInterface[];
  allIntfs.forEach((intf) => {
    intf.events.setConnectionCount.unsubscribe(connectionToken);
  });
});

/**
 * In portrait mode, remap process-node port sides so horizontal arrows
 * still run left-to-right:
 *   left (inputs)       → top     (inputs sit above)
 *   right (outputs)     → bottom  (outputs sit below)
 *   bottom (mechanisms) → left    (mechanisms sit on the left and feed in)
 *   top (controls)      → left
 */
const remapSide = (side: Location): Location => {
  if (!isVertical.value) return side;
  const map: Record<Location, Location> = { left: "top", right: "bottom", bottom: "left", top: "left" };
  return map[side] ?? side;
};

const inputPorts = computed(() => Object.values(props.node.inputs).filter((intf) => readLocation(intf) === "left"));
const outputPorts = computed(() => Object.values(props.node.outputs).filter((intf) => readLocation(intf) === "right"));
const mechanismPorts = computed(() => Object.values(props.node.inputs).filter((intf) => readLocation(intf) === "bottom"));

/**
 * Position a port on the given side of the node. Ports on the same side are
 * distributed evenly along that edge (React-Flow-style) instead of stacking
 * on one point, so fanned-out connections stay parallel and don't cross.
 */
const getPortStyle = (side: Location, index = 0, count = 1): CSSProperties => {
  const frac = count > 1 ? (index + 0.5) / count : 0.5;
  const pct = `${frac * 100}%`;
  if (side === "left") {
    return {
      position: "absolute" as const,
      left: "0%",
      top: pct,
      transform: "translate(-50%, -50%)",
    };
  }

  if (side === "right") {
    return {
      position: "absolute" as const,
      left: "100%",
      top: pct,
      transform: "translate(-50%, -50%)",
    };
  }

  if (side === "top") {
    return {
      position: "absolute" as const,
      left: pct,
      top: "0%",
      transform: "translate(-50%, -50%)",
    };
  }

  return {
    position: "absolute" as const,
    left: pct,
    top: "100%",
    transform: "translate(-50%, -50%)",
  };
};

const getAddButtonStyle = (side: Location) => {
  const base = getPortStyle(side);
  if (side === "left") {
    return { ...base, left: "-14px", zIndex: 100 };
  }
  if (side === "right") {
    return { ...base, left: "calc(100% + 14px)", zIndex: 100 };
  }
  if (side === "top") {
    return { ...base, top: "-14px", zIndex: 100 };
  }
  return { ...base, top: "calc(100% + 14px)", zIndex: 100 };
};

const NodeInterfaceView = Components.NodeInterface;
</script>

<template>
  <div class="idef0-node">
    <NodeInterfaceView
      v-for="(intf, index) in inputPorts"
      :key="intf.id"
      :node="node"
      :intf="intf"
      :style="getPortStyle(remapSide('left'), index, inputPorts.length)"
    />
    <button
      class="add-port-btn"
      type="button"
      title="Add input"
      :style="getAddButtonStyle(remapSide('left'))"
      @click.stop="props.onAddInput?.()"
    >
      +
    </button>

    <NodeInterfaceView
      v-for="(intf, index) in outputPorts"
      :key="intf.id"
      :node="node"
      :intf="intf"
      :style="getPortStyle(remapSide('right'), index, outputPorts.length)"
    />
    <button
      class="add-port-btn"
      type="button"
      title="Add output"
      :style="getAddButtonStyle(remapSide('right'))"
      @click.stop="props.onAddOutput?.()"
    >
      +
    </button>

    <div class="node-content">
      <div class="title-row">
        <input
          v-model="titleDraft"
          class="title-input"
          type="text"
          :list="processDlId"
          @input="syncTitle"
          @blur="syncTitle"
        />
        <datalist :id="processDlId">
          <option v-for="process in processRefs" :key="process" :value="process"></option>
        </datalist>
        <button v-show="!hasMultipleConnections" class="delete-btn" type="button" title="Delete" @click.stop="props.onDelete?.()">
          ×
        </button>
      </div>
      <div class="details-row process-fields">
        <label>Process labels
          <div class="label-chips">
            <span v-for="(label, index) in formDraft.labels" :key="label + index" class="label-chip">
              {{ label }}
              <button type="button" class="label-chip-remove" @click.stop="removeLabel(index)">×</button>
            </span>
          </div>
          <input
            v-model="labelInput"
            type="text"
            :list="processDlId + '-labels'"
            placeholder="Add a label and press Enter"
            @keydown.enter.prevent="addLabel"
            @change="addLabel"
          />
          <datalist :id="processDlId + '-labels'">
            <option v-for="[value, label] in PROCESS_LABELS" :key="value" :value="value">{{ label }}</option>
          </datalist>
        </label>
        <label>Duration (min)
          <input v-model="formDraft.durationMinutes" type="number" min="0" @change="syncForm" />
        </label>
        <label>Process date and time
          <input v-model="formDraft.startedAt" type="datetime-local" @change="syncForm" />
        </label>
        <div class="temp-row">
          <label>Minimum °C
            <input v-model="formDraft.temperatureMin" type="number" step="any" @change="syncForm" />
          </label>
          <label>Maximum °C
            <input v-model="formDraft.temperatureMax" type="number" step="any" @change="syncForm" />
          </label>
        </div>
        <label>Method
          <select v-model="formDraft.method" @change="syncForm">
            <option value="">—</option>
            <option v-for="method in ['air', 'sun', 'freeze', 'spray', 'drum', 'conveyor', 'vacuum', 'kiln']" :key="method" :value="method">{{ method }}</option>
          </select>
        </label>
        <label>Processing location
          <input v-model="formDraft.location" type="text" @change="syncForm" />
        </label>
        <label>Linked gathering
          <input v-model="formDraft.gathering" type="text" @change="syncForm" />
        </label>
        <label>Process participants
          <input v-model="formDraft.participants" type="text" @change="syncForm" />
        </label>
        <label>Tools used
          <input v-model="formDraft.tools" type="text" placeholder="Name · quantity · unit" @change="syncForm" />
        </label>
        <label>Notes
          <textarea v-model="formDraft.notes" rows="2" @change="syncForm" />
        </label>
        <label>Photos
          <PhotoAttach :images="formDraft.images" />
        </label>
      </div>
    </div>

    <NodeInterfaceView
      v-for="(intf, index) in mechanismPorts"
      :key="intf.id"
      :node="node"
      :intf="intf"
      :style="getPortStyle(remapSide('bottom'), index, mechanismPorts.length)"
    />
    <button
      class="add-port-btn"
      type="button"
      title="Add mechanism"
      :style="getAddButtonStyle(remapSide('bottom'))"
      @click.stop="props.onAddMechanism?.()"
    >
      +
    </button>

  </div>
</template>

<style scoped>
.idef0-node {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 200px;
  max-width: 200px;
  padding: 10px;
  background: #fff;
  border: 1.5px solid hsl(var(--primary));
  color: hsl(160 30% 12%);
  border-radius: var(--radius);
  position: relative;
  box-shadow: var(--shadow-md);
}

.idef0-node.selected {
  border-color: hsl(var(--accent));
  box-shadow: 0 0 0 3px hsl(var(--accent) / 0.2), var(--shadow-md);
}

.port-area {
  display: flex;
  gap: 6px;
  padding: 6px;
  min-height: 28px;
}

.port-area.top {
  grid-area: top;
  justify-content: center;
  flex-wrap: wrap;
  border-bottom: 1px solid hsl(var(--border));
}

.port-area.bottom {
  grid-area: bottom;
  justify-content: center;
  flex-wrap: wrap;
  border-top: 1px solid hsl(var(--border));
}

.idef0-node :deep(.baklava-node-interface) {
  width: 12px;
  height: 12px;
  padding: 0;
  margin: 0;
  line-height: 0;
  font-size: 0;
}

.idef0-node :deep(.baklava-node-interface > span) {
  display: none;
}

.add-port-btn {
  width: 27px;
  height: 27px;
  border-radius: 50%;
  border: 1px solid hsl(var(--primary));
  background: hsl(var(--primary));
  color: hsl(var(--primary-fg));
  font-size: 20px;
  font-weight: 700;
  line-height: 24px;
  padding: 0;
  cursor: pointer;
  z-index: 100;
  animation: pulse-glow 2s ease-in-out infinite;
}

@keyframes pulse-glow {
  0%, 100% { box-shadow: 0 0 5px hsl(var(--primary) / 1); }
  50% { box-shadow: 0 0 17px hsl(var(--primary) / 1), 0 0 34px hsl(var(--primary) / 1); }
}

@media (max-width: 768px) {
  .add-port-btn {
    width: 34px;
    height: 34px;
    font-size: 24px;
    line-height: 31px;
  }

  .title-input {
    font-size: 13px;
    padding: 6px 8px;
  }

  .details-input {
    min-height: 140px;
    font-size: 12px;
  }
}

.port-area.left,
.port-area.right {
  flex-direction: column;
  justify-content: center;
}

.port-area.left {
  grid-area: left;
  border-right: 1px solid hsl(var(--border));
}

.port-area.right {
  grid-area: right;
  border-left: 1px solid hsl(var(--border));
}

.node-content {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  font-size: 14px;
  user-select: none;
  padding: 4px;
  cursor: move;
  width: 100%;
  min-height: 160px;
}

.node-content:active {
  cursor: grabbing;
}

.port-wrapper {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  line-height: 1.2;
}

.port-wrapper.horizontal {
  flex-direction: row;
}

.label {
  color: hsl(var(--muted-fg));
  white-space: nowrap;
}

.title-row {
  width: 100%;
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 6px;
}

.title-input {
  width: 100%;
  border: 1px solid hsl(var(--border));
  background: hsl(var(--secondary));
  color: hsl(var(--foreground));
  border-radius: calc(var(--radius) - 2px);
  font-size: 14px;
  font-weight: 700;
  font-family: 'Space Grotesk', sans-serif;
  padding: 4px 6px;
  text-align: center;
  transition: border-color 0.15s;
}

.title-input:focus {
  outline: none;
  border-color: hsl(var(--primary));
  box-shadow: 0 0 0 2px hsl(var(--primary) / 0.15);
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
  transition: background 0.15s, border-color 0.15s;
}

.delete-btn:hover {
  background: hsl(var(--destructive) / 0.1);
  border-color: hsl(var(--destructive));
  color: hsl(var(--destructive));
}

.details-row {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  flex: 1;
}

.details-input {
  background: hsl(var(--secondary));
  border: 1px solid hsl(var(--border));
  color: hsl(var(--foreground));
  font-size: 11px;
  padding: 6px 8px;
  border-radius: calc(var(--radius) - 2px);
  width: 100%;
  min-height: 120px;
  flex: 1;
  outline: none;
  resize: vertical;
  transition: border-color 0.15s;
}

.details-input:focus {
  border-color: hsl(var(--primary));
  box-shadow: 0 0 0 2px hsl(var(--primary) / 0.12);
}

.process-fields {
  gap: 6px;
  font-size: 10px;
}

.process-fields label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-weight: 600;
  color: hsl(var(--muted-fg));
}

.process-fields input,
.process-fields select,
.process-fields textarea {
  font-weight: 400;
  color: hsl(var(--foreground));
  background: hsl(var(--secondary));
  border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 2px);
  padding: 4px 6px;
  width: 100%;
  box-sizing: border-box;
}

.temp-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
}

.label-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.label-chips:empty {
  display: none;
}

.label-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 6px;
  border-radius: 999px;
  background: hsl(var(--primary) / 0.14);
  border: 1px solid hsl(var(--primary) / 0.4);
  font-weight: 400;
  color: hsl(var(--foreground));
}

.label-chip-remove {
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  padding: 0;
}

:deep(.__port) {
  transform: scale(0.95);
}
</style>
