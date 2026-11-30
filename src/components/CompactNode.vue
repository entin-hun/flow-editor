<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import type { CSSProperties } from "vue";
import { Components } from "@baklavajs/renderer-vue";
import type { IBaklavaViewModel } from "@baklavajs/renderer-vue";
import type { AbstractNode, NodeInterface } from "@baklavajs/core";

type Location = "left" | "right" | "top" | "bottom";
type PortMeta = { location?: Location };

const props = defineProps<{
  node: AbstractNode;
  selected: boolean;
  viewModel: IBaklavaViewModel;
}>();

const NodeInterfaceView = Components.NodeInterface;

const readLocation = (intf: NodeInterface<unknown>): Location =>
  (intf as NodeInterface<unknown> & { data?: PortMeta }).data?.location ?? "left";

/* Portrait / landscape detection — mirrors Idef0Node.vue */
const isVertical = ref(false);
const updateOrientation = () => {
  isVertical.value = typeof window !== "undefined" && window.innerHeight > window.innerWidth;
};

onMounted(() => {
  updateOrientation();
  window.addEventListener("resize", updateOrientation);
});

onUnmounted(() => {
  window.removeEventListener("resize", updateOrientation);
});

/** In portrait mode remap SEMANTIC port sides like Idef0Node does.
 *  Only used for ports without a connection; connected ports pick their
 *  side geometrically (see portAnchors). */
const remapSide = (side: Location): Location => {
  if (!isVertical.value) return side;
  const map: Record<Location, Location> = { left: "top", right: "bottom", bottom: "right", top: "right" };
  return map[side] ?? side;
};

/** Node size in graph space. offsetWidth/offsetHeight are layout sizes and
 *  are NOT affected by the pan/zoom CSS transform, so no scale math needed. */
const nodeGraphSize = (n: any) => {
  const el = document.getElementById(n.id);
  if (el) return { w: el.offsetWidth, h: el.offsetHeight };
  return { w: n.width ?? 200, h: 120 };
};

interface PortAnchor {
  intf: NodeInterface<unknown>;
  side: Location;
  frac: number;
}

/**
 * Dynamic anchoring, two passes:
 *   1. SIDE: each connected port picks the side of the node closest to its
 *      partner (averaged over several partners); unconnected ports fall
 *      back to their semantic IDEF0 side (portrait-remapped).
 *   2. FRACTION: ports sharing a side are spread ORDINALLY along that edge
 *      (evenly, in port order — which matches the port-sorted partner
 *      placement). A partner-projection fraction would clamp many dots onto
 *      the same spot (0.15 / 0.85), which made fan lines overlap; ordinal
 *      spread keeps every line's origin distinct and fans parallel.
 */
const portAnchors = computed<PortAnchor[]>(() => {
  const graph = props.viewModel.displayedGraph;
  const all = [
    ...Object.values(props.node.inputs),
    ...Object.values(props.node.outputs),
  ] as NodeInterface<unknown>[];

  /* Average center of a port's partner nodes (null when unconnected) */
  const partnerCenterOf = (intf: NodeInterface<unknown>) => {
    const conns = intf.isInput
      ? graph.connections.filter((c: any) => c.to === intf)
      : graph.connections.filter((c: any) => c.from === intf);
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    conns.forEach((c: any) => {
      const partner = graph.findNodeById(intf.isInput ? c.from.nodeId : c.to.nodeId);
      if (!partner) return;
      const size = nodeGraphSize(partner);
      sumX += partner.position.x + size.w / 2;
      sumY += partner.position.y + size.h / 2;
      count += 1;
    });
    return count > 0 ? { x: sumX / count, y: sumY / count } : null;
  };

  const selfSize = nodeGraphSize(props.node);
  const selfCx = props.node.position.x + selfSize.w / 2;
  const selfCy = props.node.position.y + selfSize.h / 2;

  /* Pass 1 — side per port */
  const sideOf = new Map<NodeInterface<unknown>, Location>();
  all.forEach((intf) => {
    const partner = partnerCenterOf(intf);
    if (!partner) {
      sideOf.set(intf, remapSide(readLocation(intf)));
      return;
    }
    const dx = partner.x - selfCx;
    const dy = partner.y - selfCy;
    /* Prefer a left/right side whenever the partner is clearly beside us,
       so a horizontal arrow stays left-to-right instead of hooking over the top. */
    const beside = Math.abs(dx) > selfSize.w * 0.45;
    if (beside || Math.abs(dx) >= Math.abs(dy)) {
      sideOf.set(intf, dx > 0 ? "right" : "left");
    } else {
      sideOf.set(intf, dy > 0 ? "bottom" : "top");
    }
  });

  /* Pass 2 — ordinal fraction per side bucket */
  const buckets = new Map<Location, NodeInterface<unknown>[]>();
  all.forEach((intf) => {
    const side = sideOf.get(intf)!;
    if (!buckets.has(side)) buckets.set(side, []);
    buckets.get(side)!.push(intf);
  });

  const anchors: PortAnchor[] = [];
  buckets.forEach((intfs, side) => {
    const along = (intf: NodeInterface<unknown>) => {
      const partner = partnerCenterOf(intf);
      if (!partner) return 0.5;
      return side === "left" || side === "right" ? partner.y : partner.x;
    };
    const ordered = [...intfs].sort((a, b) => along(a) - along(b));
    ordered.forEach((intf, index) => {
      const frac = ordered.length > 1 ? (index + 0.5) / ordered.length : 0.5;
      anchors.push({ intf, side, frac });
    });
  });

  return anchors;
});

/* Half of the 14px interface box: offsets (offsetLeft/offsetTop) ignore
   transforms, so placing the box with calc(<edge>% - 7px) makes the dot
   center land exactly on the node edge AND keeps Baklava's offset-based
   connection anchor math exact. */
const PORT_BOX_HALF = 7;

const anchorStyle = (anchor: PortAnchor): CSSProperties => {
  const pct = `${anchor.frac * 100}%`;
  const off = (value: string) => `calc(${value} - ${PORT_BOX_HALF}px)`;
  if (anchor.side === "left") return { left: off("0%"), top: off(pct) };
  if (anchor.side === "right") return { left: off("100%"), top: off(pct) };
  if (anchor.side === "top") return { left: off(pct), top: off("0%") };
  return { left: off(pct), top: off("100%") };
};

const typeClass = computed(() => {
  if (props.node.type === "ProcessNode") return "compact-process";
  const resourceType = (props.node as AbstractNode & { resourceType?: string }).resourceType ?? "input";
  return `compact-${resourceType}`;
});

/**
 * Condensed value line under the chip title. Always present (zeros and
 * empty fields included) so collapsed nodes stay identifiable.
 */
const valueSummary = computed(() => {
  const node: any = props.node;
  if (node.type === "ProcessNode") {
    const label = Array.isArray(node.form?.labels) && node.form.labels.length ? node.form.labels.join(", ") : "";
    const duration = node.form?.durationMinutes ? `${node.form.durationMinutes} min` : "";
    const gathering = String(node.form?.gathering ?? "").trim();
    const composed = [label, duration, gathering].filter(Boolean).join(" · ");
    const photoCount = Array.isArray(node.form?.images) && node.form.images.length ? `📷${node.form.images.length}` : "";
    if (composed) return photoCount ? `${composed} · ${photoCount}` : composed;
    const details = String(node.details ?? "").replace(/\s+/g, " ").trim();
    if (details) return photoCount ? `${details} · ${photoCount}` : details;
    const inputs = Object.keys(node.inputs || {}).length;
    const outputs = Object.keys(node.outputs || {}).length;
    return `${inputs} in · ${outputs} out`;
  }

  const fields = node.fields ?? {};
  const num = (value: unknown, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? String(parsed) : String(fallback);
  };
  const text = (value: unknown) => {
    const trimmed = String(value ?? "").trim();
    return trimmed || "—";
  };

  const photoTag = Array.isArray(fields.images) && fields.images.length ? ` · 📷${fields.images.length}` : "";
  let summary = "";
  switch (node.resourceType) {
    case "input":
      summary = `${num(fields.inputQuantity)} ${text(fields.unit)} · ${num(fields.unitPriceFt)} ${text(fields.currency || "HUF")} · ${text(fields.buyer)}${photoTag}`;
      break;
    case "output":
      summary = `${num(fields.outputQuantity ?? fields.outputKg)} ${text(fields.outputUnit || "g")} · ${num(fields.outputPercent)}%${photoTag}`;
      break;
    case "tool":
      summary = `${num(fields.quantity, 1)} ${text(fields.unit || "db")}`;
      break;
    case "machine":
    case "service":
    case "property":
      summary = `${text(fields.duration)} · ${text(fields.parameters)}`;
      break;
    case "energy":
    case "gas":
    case "water":
      summary = num(fields.quantity);
      break;
    default:
      summary = text(fields.details);
      break;
  }
  return summary;
});
</script>

<template>
  <div class="compact-node" :class="[typeClass, { selected }]">
    <NodeInterfaceView
      v-for="anchor in portAnchors"
      :key="anchor.intf.id"
      :node="node"
      :intf="anchor.intf"
      :style="anchorStyle(anchor)"
    />
    <div class="compact-text">
      <span class="compact-title">{{ node.title }}</span>
      <span v-if="valueSummary" class="compact-values">{{ valueSummary }}</span>
    </div>
  </div>
</template>

<style scoped>
.compact-node {
  position: relative;
  width: 100%;
  min-height: 48px;
  height: auto;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 6px 10px;
  box-sizing: border-box;
  background: #fff;
  border: 1.5px solid hsl(var(--border));
  color: hsl(160 30% 12%);
  cursor: grab;
  user-select: none;
  box-shadow: var(--shadow-md);
}

.compact-node:active {
  cursor: grabbing;
}

.compact-node.selected {
  border-color: hsl(var(--primary));
  box-shadow: 0 0 0 2px hsl(var(--primary) / 0.25), var(--shadow-md);
}

.compact-text {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  width: 100%;
  pointer-events: none;
}

.compact-title,
.compact-values {
  max-width: 100%;
  white-space: normal;
  overflow-wrap: break-word;
  word-break: normal;
  text-align: center;
  line-height: 1.25;
}

.compact-title {
  font-size: 11px;
  font-weight: 700;
  font-family: 'Space Grotesk', sans-serif;
}

.compact-values {
  font-size: 9.5px;
  color: hsl(160 18% 28%);
}

/* Port interfaces: small boxes centered exactly on the node edges.
   The drag/collapse tap handler skips these via .baklava-node-interface. */
.compact-node :deep(.baklava-node-interface) {
  position: absolute;
  width: 14px;
  height: 14px;
  padding: 0;
  margin: 0;
  line-height: 0;
  font-size: 0;
}

.compact-node :deep(.__port) {
  left: 2px !important;
  right: auto !important;
  top: 2px !important;
}

/* Bright opaque tints so dark text stays readable on the dark canvas */
.compact-process {
  border-color: hsl(158 64% 32%);
  background: hsl(158 70% 94%);
}
.compact-input {
  border-color: hsl(152 55% 32%);
  background: hsl(152 60% 94%);
}
.compact-output {
  border-color: hsl(38 70% 38%);
  background: hsl(42 90% 94%);
}
.compact-machine {
  border-color: hsl(280 40% 42%);
  background: hsl(280 45% 95%);
}
.compact-energy {
  border-color: hsl(20 70% 40%);
  background: hsl(24 90% 94%);
}
.compact-gas {
  border-color: hsl(200 55% 38%);
  background: hsl(200 70% 94%);
}
.compact-water {
  border-color: hsl(190 60% 36%);
  background: hsl(190 75% 94%);
}
.compact-tool,
.compact-service {
  border-color: hsl(260 30% 46%);
  background: hsl(260 40% 95%);
}
.compact-property {
  border-color: hsl(340 40% 42%);
  background: hsl(340 55% 95%);
}
</style>
