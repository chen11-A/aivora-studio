import * as THREE from "three";
import type { SpatialTerrainPreset } from "@shared/types/spatial-stage";

function makeTerrainMats() {
  return {
    floor: new THREE.MeshStandardMaterial({ color: 0x263142, roughness: 0.85, metalness: 0.08 }),
    stone: new THREE.MeshStandardMaterial({ color: 0x3b495e, roughness: 0.78, metalness: 0.1 }),
    rock: new THREE.MeshStandardMaterial({ color: 0x2b3342, roughness: 0.92, metalness: 0.04 }),
    water: new THREE.MeshStandardMaterial({ color: 0x0f1d2e, roughness: 0.35, metalness: 0.25 }),
    pine: new THREE.MeshStandardMaterial({ color: 0x16302a, roughness: 0.88, metalness: 0.02 }),
  };
}

export function buildTerrainGeometry(preset: SpatialTerrainPreset): THREE.Group {
  const g = new THREE.Group();
  const mats = makeTerrainMats();
  const grid = new THREE.GridHelper(18, 18, 0x475569, 0x1e293b);
  grid.position.y = 0.005;
  g.add(grid);

  if (preset === "bridge") {
    const water = new THREE.Mesh(new THREE.PlaneGeometry(24, 24), mats.water);
    water.rotation.x = -Math.PI / 2;
    water.position.y = -1.15;
    g.add(water);

    const leftSpan = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.36, 2.8), mats.stone);
    leftSpan.position.set(-2.95, -0.18, 0);
    const rightSpan = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.36, 2.8), mats.stone);
    rightSpan.position.set(2.95, -0.18, 0);
    const centerStep = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.24, 2.3), mats.stone);
    centerStep.position.set(0, -0.15, 0);
    g.add(leftSpan, rightSpan, centerStep);

    for (const sideZ of [-1.28, 1.28]) {
      for (const px of [-4.8, -3.2, -1.6, 1.6, 3.2, 4.8]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.78, 0.18), mats.stone);
        post.position.set(px, 0.39, sideZ);
        g.add(post);
      }
      const railL = new THREE.Mesh(new THREE.BoxGeometry(3.6, 0.1, 0.12), mats.stone);
      railL.position.set(-3.2, 0.68, sideZ);
      const railR = new THREE.Mesh(new THREE.BoxGeometry(3.6, 0.1, 0.12), mats.stone);
      railR.position.set(3.2, 0.68, sideZ);
      g.add(railL, railR);
    }
    return g;
  }

  if (preset === "pier") {
    const water = new THREE.Mesh(new THREE.PlaneGeometry(26, 26), mats.water);
    water.rotation.x = -Math.PI / 2;
    water.position.y = -0.85;
    g.add(water);

    const pierDeck = new THREE.Mesh(new THREE.BoxGeometry(7.2, 0.32, 3.6), mats.stone);
    pierDeck.position.set(-1.2, -0.16, 0);
    g.add(pierDeck);

    for (const [bx, bz] of [[-4.2, -1.5], [-1.2, -1.5], [1.8, -1.5], [1.8, 1.5]]) {
      const bollard = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.16, 0.65, 12), mats.floor);
      bollard.position.set(bx!, 0.32, bz!);
      g.add(bollard);
    }
    const boatHull = new THREE.Mesh(new THREE.BoxGeometry(3.8, 0.55, 1.85), mats.floor);
    boatHull.position.set(4.5, -0.42, -0.4);
    const boatCabin = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.95, 1.35), mats.stone);
    boatCabin.position.set(4.6, 0.3, -0.4);
    g.add(boatHull, boatCabin);
    return g;
  }

  if (preset === "indoor_room") {
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(14, 10), mats.floor);
    floor.rotation.x = -Math.PI / 2;
    g.add(floor);
    const wallLeft = new THREE.Mesh(new THREE.BoxGeometry(4.5, 3.6, 0.22), mats.stone);
    wallLeft.position.set(-4.2, 1.8, -3.6);
    const wallRight = new THREE.Mesh(new THREE.BoxGeometry(4.5, 3.6, 0.22), mats.stone);
    wallRight.position.set(4.2, 1.8, -3.6);
    const wallBottom = new THREE.Mesh(new THREE.BoxGeometry(3.9, 1.0, 0.22), mats.stone);
    wallBottom.position.set(0, 0.5, -3.6);
    const wallTop = new THREE.Mesh(new THREE.BoxGeometry(3.9, 0.8, 0.22), mats.stone);
    wallTop.position.set(0, 3.2, -3.6);
    const table = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.78, 0.9), mats.stone);
    table.position.set(0, 0.39, -0.6);
    g.add(wallLeft, wallRight, wallBottom, wallTop, table);
    return g;
  }

  if (preset === "alley") {
    const street = new THREE.Mesh(new THREE.PlaneGeometry(9, 20), mats.floor);
    street.rotation.x = -Math.PI / 2;
    g.add(street);
    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.35, 3.4, 16), mats.stone);
    leftWall.position.set(-3.6, 1.7, -1);
    const rightWall = new THREE.Mesh(new THREE.BoxGeometry(0.35, 3.4, 16), mats.stone);
    rightWall.position.set(3.6, 1.7, -1);
    g.add(leftWall, rightWall);
    return g;
  }

  if (preset === "cave") {
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), mats.rock);
    floor.rotation.x = -Math.PI / 2;
    g.add(floor);
    const vault = new THREE.Mesh(
      new THREE.CylinderGeometry(6.8, 7.2, 14, 18, 1, true, 0, Math.PI),
      new THREE.MeshStandardMaterial({ color: 0x1e2533, roughness: 0.95, side: THREE.BackSide }),
    );
    vault.rotation.z = Math.PI / 2;
    vault.rotation.y = Math.PI / 2;
    vault.position.set(0, 0.2, -1);
    g.add(vault);
    for (const [px, py, pz, r, h] of [
      [-4.2, 1.5, -3.8, 0.7, 3.2],
      [4.0, 1.8, -4.2, 0.85, 3.8],
      [-2.8, 0.5, -2.5, 0.45, 1.1],
      [2.6, 0.7, -2.2, 0.55, 1.4],
    ]) {
      const pillar = new THREE.Mesh(new THREE.ConeGeometry(r!, h!, 7), mats.stone);
      pillar.position.set(px!, py!, pz!);
      g.add(pillar);
    }
    const altar = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 1.8, 0.45, 12), mats.stone);
    altar.position.set(0, 0.22, -2.2);
    g.add(altar);
    return g;
  }

  if (preset === "ridge") {
    const valley = new THREE.Mesh(new THREE.PlaneGeometry(28, 28), mats.water);
    valley.rotation.x = -Math.PI / 2;
    valley.position.y = -2.2;
    g.add(valley);
    const mainRidge = new THREE.Mesh(new THREE.BoxGeometry(10.5, 0.6, 4.4), mats.rock);
    mainRidge.position.set(0, -0.3, 0);
    const upperLedge = new THREE.Mesh(new THREE.BoxGeometry(4.2, 1.6, 3.2), mats.stone);
    upperLedge.position.set(-4.2, 0.8, -2.4);
    const farPeak = new THREE.Mesh(new THREE.ConeGeometry(3.2, 4.8, 6), mats.rock);
    farPeak.position.set(5.4, 1.2, -5.5);
    g.add(mainRidge, upperLedge, farPeak);
    for (const [tx, ty, tz] of [[-5.2, 2.3, -3.2], [-3.1, 2.1, -3.4], [3.6, 1.1, -2.4], [5.2, 1.0, -1.8]]) {
      const tree = new THREE.Mesh(new THREE.ConeGeometry(0.65, 2.2, 7), mats.pine);
      tree.position.set(tx!, ty!, tz!);
      g.add(tree);
    }
    return g;
  }

  if (preset === "riverbank") {
    const river = new THREE.Mesh(new THREE.PlaneGeometry(26, 26), mats.water);
    river.rotation.x = -Math.PI / 2;
    river.position.y = -0.38;
    g.add(river);
    const bank = new THREE.Mesh(new THREE.BoxGeometry(15, 0.5, 6.2), mats.stone);
    bank.position.set(0, -0.25, 1.8);
    bank.rotation.x = 0.06;
    g.add(bank);
    for (const [bx, by, bz, r] of [
      [-3.8, 0.2, 0.6, 0.65],
      [3.5, 0.25, 0.9, 0.78],
      [-1.5, 0.12, -0.7, 0.42],
      [2.2, 0.1, -0.9, 0.48],
    ]) {
      const boulder = new THREE.Mesh(new THREE.DodecahedronGeometry(r!, 0), mats.rock);
      boulder.scale.set(1.2, 0.65, 1.0);
      boulder.position.set(bx!, by!, bz!);
      g.add(boulder);
    }
    return g;
  }

  const floor = new THREE.Mesh(new THREE.PlaneGeometry(18, 18), mats.floor);
  floor.rotation.x = -Math.PI / 2;
  g.add(floor);
  return g;
}
