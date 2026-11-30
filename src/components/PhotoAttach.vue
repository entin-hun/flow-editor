<template>
  <div class="photo-attach">
    <div class="photo-actions">
      <button
        type="button"
        class="photo-btn"
        :disabled="images.length >= 3 || capturing"
        @click.stop="cameraInput?.click()"
      >
        📷 Attach photo ({{ images.length }}/3)
      </button>
      <button
        v-if="images.length"
        type="button"
        class="photo-btn"
        :disabled="images.length >= 3 || capturing"
        @click.stop="galleryInput?.click()"
      >
        🖼 From gallery
      </button>
    </div>
    <input
      ref="cameraInput"
      type="file"
      accept="image/*"
      capture="environment"
      class="hidden-input"
      @change="onPick"
    />
    <input
      ref="galleryInput"
      type="file"
      accept="image/*"
      multiple
      class="hidden-input"
      @change="onPick"
    />
    <div v-if="images.length" class="photo-thumbs">
      <div v-for="(image, index) in images" :key="index" class="photo-thumb">
        <img :src="image" alt="" />
        <button
          type="button"
          class="photo-remove"
          title="Remove photo"
          @click.stop="removeImage(index)"
        >
          ×
        </button>
      </div>
    </div>
    <div v-if="error" class="photo-error">{{ error }}</div>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";

const props = defineProps<{
  /** Data URL array, mutated in place (kept on the node fields/form). */
  images: string[];
}>();

const MAX_IMAGES = 3;
// Same display/upload budget as the Record form's CameraAttach.
const MAX_EDGE = 1600;
const PHOTO_QUALITY = 0.82;

const cameraInput = ref<HTMLInputElement | null>(null);
const galleryInput = ref<HTMLInputElement | null>(null);
const capturing = ref(false);
const error = ref("");

const removeImage = (index: number) => {
  props.images.splice(index, 1);
};

const onPick = async (event: Event) => {
  const target = event.target as HTMLInputElement;
  const files = Array.from(target.files ?? []);
  target.value = "";
  error.value = "";
  for (const file of files.slice(0, MAX_IMAGES - props.images.length)) {
    await addFile(file);
  }
};

const addFile = async (file: File) => {
  if (props.images.length >= MAX_IMAGES) {
    error.value = "Maximum 3 photos per item";
    return;
  }
  capturing.value = true;
  try {
    const dataUrl = await downscale(file);
    props.images.push(dataUrl);
  } catch (err) {
    error.value = `Could not attach photo: ${(err as Error).message}`;
  } finally {
    capturing.value = false;
  }
};

const downscale = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("canvas unavailable");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", PHOTO_QUALITY));
      } catch (err) {
        reject(err as Error);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("not an image"));
    };
    img.src = url;
  });
</script>

<style scoped>
.photo-attach {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.photo-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.photo-btn {
  border: 1px solid hsl(var(--border));
  border-radius: calc(var(--radius) - 2px);
  background: hsl(var(--secondary));
  color: hsl(var(--foreground));
  font-size: 10px;
  padding: 4px 8px;
  cursor: pointer;
}

.photo-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.hidden-input {
  display: none;
}

.photo-thumbs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.photo-thumb {
  position: relative;
  width: 56px;
  height: 56px;
}

.photo-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: 6px;
  display: block;
}

.photo-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 18px;
  height: 18px;
  border: 0;
  border-radius: 50%;
  background: hsl(var(--destructive));
  color: #fff;
  font-size: 11px;
  line-height: 18px;
  padding: 0;
  cursor: pointer;
}

.photo-error {
  font-size: 10px;
  color: hsl(var(--destructive));
}
</style>
