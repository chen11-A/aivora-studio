import * as THREE from "three";
import type { SceneSpatialWorld } from "@shared/types/spatial-stage";

function loadImageCrossOrigin(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("无法加载场景图像纹理"));
    img.src = url;
  });
}

function parseBinarySplatToGeometry(buffer: ArrayBuffer): THREE.BufferGeometry {
  // Standard 32-byte .splat format:
  // float32 x, y, z (12B) + float32 sx, sy, sz (12B) + uint8 r, g, b, a (4B) + uint8 qx, qy, qz, qw (4B)
  const stride = 32;
  const count = Math.min(250_000, Math.floor(buffer.byteLength / stride));
  const f32 = new Float32Array(buffer);
  const u8 = new Uint8Array(buffer);
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);

  for (let i = 0; i < count; i += 1) {
    const fBase = i * 8;
    const bBase = i * 32 + 24;
    positions[i * 3] = f32[fBase] ?? 0;
    // Flip Y for standard vision-to-Three.js Y-up convention in .splat captures
    positions[i * 3 + 1] = -(f32[fBase + 1] ?? 0);
    positions[i * 3 + 2] = -(f32[fBase + 2] ?? 0);
    colors[i * 3] = (u8[bBase] ?? 200) / 255;
    colors[i * 3 + 1] = (u8[bBase + 1] ?? 210) / 255;
    colors[i * 3 + 2] = (u8[bBase + 2] ?? 225) / 255;
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geom.computeBoundingBox();
  return geom;
}

function normalizeObjectOntoStageFloor(obj: THREE.Object3D, targetSpan = 12): void {
  const box = new THREE.Box3().setFromObject(obj);
  if (box.isEmpty()) return;
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);
  const maxDim = Math.max(0.5, size.x, size.z, size.y);
  const scale = targetSpan / maxDim;
  obj.scale.multiplyScalar(scale);
  const scaledBox = new THREE.Box3().setFromObject(obj);
  const scaledCenter = new THREE.Vector3();
  scaledBox.getCenter(scaledCenter);
  obj.position.x -= scaledCenter.x;
  obj.position.z -= scaledCenter.z;
  obj.position.y -= scaledBox.min.y;
}

function disposeMaterial(mat: THREE.Material): void {
  const rec = mat as unknown as Record<string, unknown>;
  for (const val of Object.values(rec)) {
    if (val instanceof THREE.Texture) val.dispose();
  }
  mat.dispose();
}

export function disposeObject3DTree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const geom = (obj as { geometry?: unknown }).geometry;
    if (geom instanceof THREE.BufferGeometry) geom.dispose();
    const mat = (obj as { material?: unknown }).material;
    if (Array.isArray(mat)) {
      for (const m of mat) {
        if (m instanceof THREE.Material) disposeMaterial(m);
      }
    } else if (mat instanceof THREE.Material) {
      disposeMaterial(mat);
    }
  });
}

/**
 * Loads the scene's 2.5D curved backdrop, depth-displaced relief mesh, `.glb` 3D mesh,
 * or `.ply` / `.splat` 3D Gaussian Splatting point cloud into `targetGroup`.
 */
export async function populateSceneWorldLayer(input: {
  targetGroup: THREE.Group;
  sceneImageUrl: string | null;
  worldAssetUrl: string | null;
  spatialWorld: SceneSpatialWorld | null | undefined;
  isDisposed: () => boolean;
  onLoaded: () => void;
  onError?: (message: string) => void;
}): Promise<void> {
  const { targetGroup, sceneImageUrl, worldAssetUrl, spatialWorld, isDisposed, onLoaded, onError } = input;
  disposeObject3DTree(targetGroup);
  targetGroup.clear();
  const mode = spatialWorld?.backdropMode ?? "card_25d";

  try {
    if (mode === "glb_model" && worldAssetUrl) {
      const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
      const loader = new GLTFLoader();
      loader.setCrossOrigin("anonymous");
      const gltf = await loader.loadAsync(worldAssetUrl);
      if (isDisposed()) {
        disposeObject3DTree(gltf.scene);
        return;
      }
      normalizeObjectOntoStageFloor(gltf.scene, 13);
      targetGroup.add(gltf.scene);
      onLoaded();
      return;
    }

    if (mode === "gaussian_splat" && worldAssetUrl) {
      const lower = worldAssetUrl.toLowerCase();
      let geom: THREE.BufferGeometry;
      if (lower.endsWith(".splat")) {
        const res = await fetch(worldAssetUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        geom = parseBinarySplatToGeometry(await res.arrayBuffer());
      } else {
        const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
        const loader = new PLYLoader();
        loader.setCrossOrigin("anonymous");
        geom = await loader.loadAsync(worldAssetUrl);
      }
      if (isDisposed()) {
        geom.dispose();
        return;
      }
      const hasColor = Boolean(geom.getAttribute("color"));
      const mat = new THREE.PointsMaterial({
        size: 0.065,
        vertexColors: hasColor,
        color: hasColor ? 0xffffff : 0x93c5fd,
        sizeAttenuation: true,
      });
      const points = new THREE.Points(geom, mat);
      normalizeObjectOntoStageFloor(points, 13);
      targetGroup.add(points);
      onLoaded();
      return;
    }

    if (mode === "depth_mesh" && (worldAssetUrl || sceneImageUrl)) {
      const colorUrl = sceneImageUrl ?? worldAssetUrl!;
      const depthUrl = worldAssetUrl ?? sceneImageUrl!;
      const [colorImg, depthImg] = await Promise.all([
        loadImageCrossOrigin(colorUrl),
        loadImageCrossOrigin(depthUrl),
      ]);
      if (isDisposed()) return;

      const segW = 96;
      const segH = 54;
      const sampleCanvas = document.createElement("canvas");
      sampleCanvas.width = segW + 1;
      sampleCanvas.height = segH + 1;
      const sctx = sampleCanvas.getContext("2d");
      const geom = new THREE.PlaneGeometry(15, 8.5, segW, segH);

      if (sctx) {
        sctx.drawImage(depthImg, 0, 0, segW + 1, segH + 1);
        const pixels = sctx.getImageData(0, 0, segW + 1, segH + 1).data;
        const pos = geom.attributes.position as THREE.BufferAttribute;
        const relief = spatialWorld?.depthReliefScale ?? 1.4;
        for (let i = 0; i < pos.count; i += 1) {
          const r = pixels[i * 4] ?? 128;
          const g = pixels[i * 4 + 1] ?? 128;
          const b = pixels[i * 4 + 2] ?? 128;
          const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          pos.setZ(i, (lum - 0.35) * relief * 2.2);
        }
        geom.computeVertexNormals();
      }

      const tex = new THREE.Texture(colorImg);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      const mesh = new THREE.Mesh(
        geom,
        new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }),
      );
      mesh.position.set(0, 3.6, -6.2);
      targetGroup.add(mesh);
      onLoaded();
      return;
    }

    if (sceneImageUrl) {
      const img = await loadImageCrossOrigin(sceneImageUrl);
      if (isDisposed()) return;
      const tex = new THREE.Texture(img);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.needsUpdate = true;
      // Curved 2.5D cyclorama backdrop arc behind the stage
      const arcGeom = new THREE.CylinderGeometry(
        10.5,
        10.5,
        8.2,
        48,
        1,
        true,
        Math.PI * 0.65,
        Math.PI * 0.7,
      );
      arcGeom.scale(-1, 1, 1);
      const backdrop = new THREE.Mesh(
        arcGeom,
        new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }),
      );
      backdrop.position.set(0, 3.5, 1.5);
      targetGroup.add(backdrop);
      onLoaded();
    }
  } catch (err) {
    if (!isDisposed()) {
      const detail = err instanceof Error ? err.message : String(err);
      onError?.(`3D 场景空间加载失败，已退回白盒舞台：${detail}`);
    }
  }
}
