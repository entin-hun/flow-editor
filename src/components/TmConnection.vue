<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import type { Connection, NodeInterface } from "@baklavajs/core";

/**
 * Custom connection edge (rendered via BaklavaEditor's #connection slot).
 *
 * Replaces the default renderer whose bezier control points always push
 * RIGHTWARD (it assumes left-to-right flow). For IDEF0's multi-directional
 * flow that made leftward connections bulge the wrong way, overlapping
 * other lines and nodes. Here the curve is side-aware, React-Flow style:
 * it leaves the source along the source port's own side and enters the
 * target along the target port's side — no wrong-way loops, ever.
 *
 * Endpoints are read from the live port DOM (getBoundingClientRect), which
 * is exact regardless of how components position their ports, and is
 * recomputed reactively (position watch via `version`, ResizeObserver for
 * expand/collapse size changes, pan/zoom-invariant math).
 */
const props = defineProps<{
  connection: Connection;
  scaling: number;
  panX: number;
  panY: number;
  version: number;
}>();

type Pt = { x: number; y: number };
type Side = "left" | "right" | "top" | "bottom";

const sizeTick = ref(0);
let observer: ResizeObserver | null = null;

/** Which side of its node a point lies on (screen-space comparison). */
const nearestSide = (nodeId: string, pt: Pt): Side => {
  const nodeEl = document.getElementById(nodeId);
  if (!nodeEl) return "right";
  const nr = nodeEl.getBoundingClientRect();
  const ndx = (pt.x - (nr.left + nr.width / 2)) / Math.max(1, nr.width);
  const ndy = (pt.y - (nr.top + nr.height / 2)) / Math.max(1, nr.height);
  if (Math.abs(ndx) >= Math.abs(ndy)) return ndx > 0 ? "right" : "left";
  return ndy > 0 ? "bottom" : "top";
};

/** Port dot center in the connections SVG's coordinate space (screen /
 *  editor-local — the svg is NOT inside the pan/zoom-transformed layer,
 *  only .node-container is) + the side the dot sits on. */
const portCenter = (intf: NodeInterface<unknown>, sideOut: { side: Side }): Pt | null => {
  const el = document.getElementById(intf.id);
  if (!el) return null;
  const editorEl = document.querySelector(".baklava-editor");
  if (!editorEl) return null;
  const portEl = (el.querySelector(".__port") as HTMLElement | null) ?? el;
  const er = (editorEl as HTMLElement).getBoundingClientRect();
  const pr = portEl.getBoundingClientRect();
  const screen = { x: pr.left + pr.width / 2, y: pr.top + pr.height / 2 };
  const pt = {
    x: screen.x - er.left,
    y: screen.y - er.top,
  };
  sideOut.side = nearestSide(intf.nodeId, screen);
  return pt;
};

const curve = computed(() => {
  /* Recompute triggers: layout version bumps + node size changes.
     pan/zoom don't move nodes, so the pan/scale props are read explicitly
     to re-anchor endpoints whenever the camera changes. */
  void props.version;
  void sizeTick.value;
  void props.scaling;
  void props.panX;
  void props.panY;

  const fromMeta: { side: Side } = { side: "right" };
  const toMeta: { side: Side } = { side: "left" };
  const p1 = portCenter(props.connection.from, fromMeta);
  const p2 = portCenter(props.connection.to, toMeta);
  if (!p1 || !p2) return null;

  const normal = (side: Side): Pt =>
    side === "right" ? { x: 1, y: 0 }
    : side === "left" ? { x: -1, y: 0 }
    : side === "bottom" ? { x: 0, y: 1 }
    : { x: 0, y: -1 };

  const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
  /* Short stems keep neighbouring curves parallel instead of bowing across each other. */
  const stem = Math.min(72, Math.max(18, 0.28 * dist));

  const n1 = normal(fromMeta.side);
  const n2 = normal(toMeta.side);
  const c1 = { x: p1.x + n1.x * stem, y: p1.y + n1.y * stem };
  const c2 = { x: p2.x + n2.x * stem, y: p2.y + n2.y * stem };
  return { p1, c1, c2, p2 };
});

const d = computed(() => {
  const cv = curve.value;
  if (!cv) return "";
  return `M ${cv.p1.x} ${cv.p1.y} C ${cv.c1.x} ${cv.c1.y}, ${cv.c2.x} ${cv.c2.y}, ${cv.p2.x} ${cv.p2.y}`;
});

const bezierAt = (t: number): Pt | null => {
  const cv = curve.value;
  if (!cv) return null;
  const mt = 1 - t;
  return {
    x: mt * mt * mt * cv.p1.x + 3 * mt * mt * t * cv.c1.x + 3 * mt * t * t * cv.c2.x + t * t * t * cv.p2.x,
    y: mt * mt * mt * cv.p1.y + 3 * mt * mt * t * cv.c1.y + 3 * mt * t * t * cv.c2.y + t * t * t * cv.p2.y,
  };
};

const nodeCaption = (nodeId: string) => {
  const el = document.getElementById(nodeId);
  if (!el) return "";
  const titleEl = el.querySelector(".compact-title, .title-input");
  const title = titleEl instanceof HTMLInputElement ? titleEl.value : titleEl?.textContent || "";
  const values = el.querySelector(".compact-values")?.textContent || "";
  return [title.trim(), values.trim()].filter(Boolean).join(" · ");
};

/**
 * When an endpoint node sits outside the editor, label the visible part of
 * the line instead of leaving a trail to a cut-off card.
 */
const offscreenLabels = computed(() => {
  void props.version;
  void sizeTick.value;
  const cv = curve.value;
  if (!cv) return [];
  const editor = document.querySelector(".baklava-editor");
  if (!editor) return [];
  const er = (editor as HTMLElement).getBoundingClientRect();
  const pad = 28;
  const topInset = 70;
  const bounds = {
    left: pad,
    top: topInset,
    right: er.width - pad,
    bottom: er.height - pad,
  };
  const inside = (p: Pt) => p.x >= bounds.left && p.x <= bounds.right && p.y >= bounds.top && p.y <= bounds.bottom;
  const nodeOutside = (nodeId: string) => {
    const el = document.getElementById(nodeId);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.right < er.left + 12 || r.left > er.right - 12 || r.bottom < er.top + 12 || r.top > er.bottom - 12;
  };

  const place = (fromStart: boolean, nodeId: string) => {
    if (!nodeOutside(nodeId)) return null;
    for (let i = 1; i <= 28; i += 1) {
      const t = fromStart ? i / 28 : 1 - i / 28;
      const pt = bezierAt(t);
      if (pt && inside(pt)) {
        const text = nodeCaption(nodeId);
        if (!text) return null;
        return {
          nodeId,
          text,
          x: Math.min(bounds.right - 8, Math.max(bounds.left + 8, pt.x)),
          y: Math.min(bounds.bottom - 8, Math.max(bounds.top + 8, pt.y)),
          width: Math.min(168, Math.max(56, text.length * 6.2 + 16)),
        };
      }
    }
    return null;
  };

  return [place(true, props.connection.from.nodeId), place(false, props.connection.to.nodeId)].filter(
    (item): item is { nodeId: string; text: string; x: number; y: number; width: number } => Boolean(item)
  );
});

const openLabeledNode = (nodeId: string) => {
  window.dispatchEvent(new CustomEvent("tm-open-node", { detail: nodeId }));
};

/** Direction arrow at the curve's midpoint (t = 0.5 on the cubic). */
const arrow = computed(() => {
  const cv = curve.value;
  if (!cv) return "";
  const { p1, c1, c2, p2 } = cv;
  const mx = (p1.x + 3 * c1.x + 3 * c2.x + p2.x) / 8;
  const my = (p1.y + 3 * c1.y + 3 * c2.y + p2.y) / 8;
  let tx = 0.75 * (c1.x - p1.x) + 1.5 * (c2.x - c1.x) + 0.75 * (p2.x - c2.x);
  let ty = 0.75 * (c1.y - p1.y) + 1.5 * (c2.y - c1.y) + 0.75 * (p2.y - c2.y);
  const len = Math.hypot(tx, ty) || 1;
  tx /= len;
  ty /= len;
  const size = 8;
  const tipX = mx + tx * size * 0.7;
  const tipY = my + ty * size * 0.7;
  const b1X = mx - tx * size * 0.5 + ty * size * 0.45;
  const b1Y = my - ty * size * 0.5 - tx * size * 0.45;
  const b2X = mx - tx * size * 0.5 - ty * size * 0.45;
  const b2Y = my - ty * size * 0.5 + tx * size * 0.45;
  return `${tipX},${tipY} ${b1X},${b1Y} ${b2X},${b2Y}`;
});

onMounted(() => {
  const fromEl = document.getElementById(props.connection.from.nodeId);
  const toEl = document.getElementById(props.connection.to.nodeId);
  observer = new ResizeObserver(() => {
    sizeTick.value += 1;
  });
  if (fromEl) observer.observe(fromEl);
  if (toEl) observer.observe(toEl);
  /* Nodes render before the connections svg in the same patch, but give the
     layout one extra tick to settle (initial mount, saved-flow loads). */
  void nextTick().then(() => {
    sizeTick.value += 1;
  });
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
});
</script>

<template>
  <path v-if="d" class="tm-connection" :class="{ '--danger': connection.isInDanger }" :d="d" />
  <polygon v-if="arrow" class="tm-connection-arrow" :points="arrow" />
  <g
    v-for="label in offscreenLabels"
    :key="label.nodeId"
    class="tm-line-label"
    :transform="`translate(${label.x}, ${label.y})`"
    @pointerdown.stop.prevent="openLabeledNode(label.nodeId)"
  >
    <rect
      :x="-label.width / 2"
      y="-11"
      :width="label.width"
      height="20"
      rx="8"
    />
    <text text-anchor="middle" y="3">{{ label.text }}</text>
  </g>
</template>
