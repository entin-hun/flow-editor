<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { NodeInterface } from "@baklavajs/core";

/**
 * Screen-space preview line while dragging a new connection.
 * The default TemporaryConnection draws in graph coordinates inside the
 * untransformed connections svg (misplaced whenever the camera is panned or
 * zoomed). This one tracks the pointer directly and anchors to the live
 * port DOM, so the preview always runs from the dot to the finger.
 */
const props = defineProps<{
  temporaryConnection: {
    from: NodeInterface<unknown>;
    to?: NodeInterface<unknown>;
    status: number; // 0 none, 1 allowed, 2 forbidden
    mx?: number;
    my?: number;
  };
}>();

type Pt = { x: number; y: number };

const mouse = ref<Pt | null>(null);

const onPointerMove = (ev: PointerEvent) => {
  const editorEl = document.querySelector(".baklava-editor");
  if (!editorEl) return;
  const er = (editorEl as HTMLElement).getBoundingClientRect();
  mouse.value = { x: ev.clientX - er.left, y: ev.clientY - er.top };
};

onMounted(() => {
  window.addEventListener("pointermove", onPointerMove);
});

onBeforeUnmount(() => {
  window.removeEventListener("pointermove", onPointerMove);
});

const portCenter = (intf: NodeInterface<unknown>): Pt | null => {
  const el = document.getElementById(intf.id);
  if (!el) return null;
  const editorEl = document.querySelector(".baklava-editor");
  if (!editorEl) return null;
  const portEl = (el.querySelector(".__port") as HTMLElement | null) ?? el;
  const er = (editorEl as HTMLElement).getBoundingClientRect();
  const pr = portEl.getBoundingClientRect();
  return { x: pr.left + pr.width / 2 - er.left, y: pr.top + pr.height / 2 - er.top };
};

const d = computed(() => {
  void props.temporaryConnection.status;
  const p1 = portCenter(props.temporaryConnection.from);
  const p2 = props.temporaryConnection.to
    ? portCenter(props.temporaryConnection.to)
    : mouse.value ?? p1;
  if (!p1 || !p2) return "";
  const sx = p2.x >= p1.x ? 1 : -1;
  const dx = Math.min(140, Math.max(24, 0.45 * Math.abs(p2.x - p1.x)));
  return `M ${p1.x} ${p1.y} C ${p1.x + sx * dx} ${p1.y}, ${p2.x - sx * dx} ${p2.y}, ${p2.x} ${p2.y}`;
});

const stateClass = computed(() =>
  props.temporaryConnection.status === 1
    ? "--allowed"
    : props.temporaryConnection.status === 2
      ? "--forbidden"
      : ""
);
</script>

<template>
  <path v-if="d" class="tm-temp-connection" :class="stateClass" :d="d" />
</template>
