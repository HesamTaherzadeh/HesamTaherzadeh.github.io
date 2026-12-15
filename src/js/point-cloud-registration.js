import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { PCDLoader } from "three/addons/loaders/PCDLoader.js";

const stage = document.querySelector("#registration-stage");
const loading = document.querySelector("#registration-loading");
const rmseOutput = document.querySelector("#registration-rmse-value");
const iterationsOutput = document.querySelector("#registration-iterations-value");

if (stage) initializeViewer();

async function initializeViewer() {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(42, 1, 0.01, 100);
  camera.position.set(0, 0, 3.8);
  const isCoarsePointer = window.matchMedia?.("(pointer: coarse)").matches ?? false;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ alpha: true, antialias: !isCoarsePointer });
  } catch (error) {
    console.error("WebGL is unavailable for the point-cloud viewer.", error);
    showLoadError("WebGL is unavailable in this browser.");
    return;
  }

  renderer.setPixelRatio(isCoarsePointer ? 1 : Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.setAttribute("aria-label", "Drag the orange rabbit away, then release it.");
  renderer.domElement.style.cursor = "grab";
  stage.appendChild(renderer.domElement);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, 0);
  controls.enableDamping = false;
  controls.minDistance = 1.4;
  controls.maxDistance = 8;

  const raycaster = new THREE.Raycaster();
  const dragPlane = new THREE.Plane();
  const dragStart = new THREE.Vector3();
  const dragObjectStart = new THREE.Vector3();
  let referencePoints;
  let sourceObject;
  let sourceGeometry;
  let correspondenceLines;
  let correspondenceGeometry;
  let outlierLines;
  let outlierGeometry;
  let activeIteration = 0;
  let correspondenceTimer;
  let dragging = false;
  let settling = false;

  const render = () => renderer.render(scene, camera);
  controls.addEventListener("change", render);

  const resizeObserver = new ResizeObserver(() => {
    const { width, height } = stage.getBoundingClientRect();
    if (!width || !height) return;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    render();
  });
  resizeObserver.observe(stage);

  try {
    const loader = new PCDLoader();
    const [referenceCloud, sourceCloud] = await Promise.all([
      loader.loadAsync(new URL("../pcd/bunny-target.pcd", import.meta.url).href),
      loader.loadAsync(new URL("../pcd/bunny-source.pcd", import.meta.url).href),
    ]);
    const referenceRaw = copyPositions(referenceCloud);
    const sourceRaw = copyPositions(sourceCloud);
    referenceCloud.geometry.dispose();
    sourceCloud.geometry.dispose();
    referenceCloud.material.dispose();
    sourceCloud.material.dispose();

    const bounds = getBounds(referenceRaw);
    const scale = 2.2 / bounds.maxDimension;
    referencePoints = normalizePoints(referenceRaw, bounds.center, scale);
    const initialSourcePoints = normalizePoints(sourceRaw, bounds.center, scale);
    updateRmse(robustRmse(initialSourcePoints, referencePoints));

    const referenceGeometry = makeGeometry(referencePoints);
    sourceGeometry = makeGeometry(initialSourcePoints);
    const pointSprite = makePointSprite();
    scene.add(new THREE.Points(referenceGeometry, new THREE.PointsMaterial({
      color: 0x69e5d2,
      map: pointSprite,
      size: 4.5,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0.88,
      alphaTest: 0.12,
      depthWrite: false,
    })));
    sourceObject = new THREE.Points(sourceGeometry, new THREE.PointsMaterial({
      color: 0xffb36b,
      map: pointSprite,
      size: 5.2,
      sizeAttenuation: false,
      transparent: true,
      opacity: 0.94,
      alphaTest: 0.12,
      depthWrite: false,
    }));
    scene.add(sourceObject);

    correspondenceGeometry = makeGeometry(new Float32Array(24 * 2 * 3));
    correspondenceLines = new THREE.LineSegments(
      correspondenceGeometry,
      new THREE.LineBasicMaterial({
        color: 0xbda7ff,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        depthTest: false,
      }),
    );
    correspondenceLines.renderOrder = 2;
    correspondenceLines.visible = false;
    scene.add(correspondenceLines);

    outlierGeometry = makeGeometry(new Float32Array(24 * 2 * 3));
    outlierLines = new THREE.LineSegments(
      outlierGeometry,
      new THREE.LineBasicMaterial({
        color: 0xff6b7a,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
        depthTest: false,
      }),
    );
    outlierLines.renderOrder = 3;
    outlierLines.visible = false;
    scene.add(outlierLines);

    raycaster.params.Points.threshold = 0.09;
    renderer.domElement.addEventListener("pointerdown", onPointerDown, true);
    renderer.domElement.addEventListener("pointermove", onPointerMove, true);
    renderer.domElement.addEventListener("pointerup", onPointerUp, true);
    renderer.domElement.addEventListener("pointercancel", onPointerUp, true);

    if (loading) loading.hidden = true;
    render();
  } catch (error) {
    console.error("Could not load the Bunny point clouds.", error);
    showLoadError("The 3D scene could not load.");
  }

  function onPointerDown(event) {
    if (!sourceObject || settling) return;
    updateRay(event);
    const hit = raycaster.intersectObject(sourceObject)[0];
    if (!hit) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    dragging = true;
    controls.enabled = false;
    window.clearTimeout(correspondenceTimer);
    correspondenceLines.visible = false;
    outlierLines.visible = false;
    renderer.domElement.style.cursor = "grabbing";
    renderer.domElement.setPointerCapture(event.pointerId);
    dragPlane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()), hit.point);
    dragStart.copy(hit.point);
    dragObjectStart.copy(sourceObject.position);
  }

  function onPointerMove(event) {
    if (!sourceObject) return;
    updateRay(event);

    if (dragging) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const point = new THREE.Vector3();
      if (raycaster.ray.intersectPlane(dragPlane, point)) {
        sourceObject.position.copy(dragObjectStart).add(point.sub(dragStart));
        render();
      }
      return;
    }

    renderer.domElement.style.cursor = raycaster.intersectObject(sourceObject).length ? "grab" : "default";
  }

  function onPointerUp(event) {
    if (!dragging) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    dragging = false;
    controls.enabled = true;
    renderer.domElement.style.cursor = "grab";
    if (renderer.domElement.hasPointerCapture(event.pointerId)) {
      renderer.domElement.releasePointerCapture(event.pointerId);
    }
    settleRabbit();
  }

  function updateRay(event) {
    const rect = renderer.domElement.getBoundingClientRect();
    const pointer = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    raycaster.setFromCamera(pointer, camera);
  }

  function settleRabbit() {
    const startPoints = getWorldSourcePoints();
    updateIterations("—");
    window.clearTimeout(correspondenceTimer);
    let process;
    try {
      updateRmse(robustRmse(startPoints, referencePoints));
      process = createIcpProcess(startPoints, referencePoints);
    } catch (error) {
      console.error("The rabbit could not settle into the reference shape.", error);
      return;
    }

    settling = true;
    sourceObject.position.set(0, 0, 0);
    sourceGeometry.attributes.position.array.set(startPoints);
    sourceGeometry.attributes.position.needsUpdate = true;
    correspondenceLines.visible = true;
    outlierLines.visible = true;
    runNextIcpStep(process);
  }

  function getWorldSourcePoints() {
    const local = sourceGeometry.attributes.position.array;
    const points = new Float32Array(local.length);
    for (let i = 0; i < local.length; i += 3) {
      points[i] = local[i] + sourceObject.position.x;
      points[i + 1] = local[i + 1] + sourceObject.position.y;
      points[i + 2] = local[i + 2] + sourceObject.position.z;
    }
    return points;
  }

  function runNextIcpStep(process) {
    let result;
    try {
      result = process.step();
    } catch (error) {
      console.error("The rabbit could not refine its point matches.", error);
      settling = false;
      correspondenceLines.visible = false;
      outlierLines.visible = false;
      render();
      return;
    }

    activeIteration = result.iterations;
    updateIterations(result.iterations);
    animateStep(result.points, result.rmse, result.iterations, () => {
      if (result.done) {
        settling = false;
        correspondenceTimer = window.setTimeout(() => {
          correspondenceLines.visible = false;
          outlierLines.visible = false;
          render();
        }, 3000);
        return;
      }
      window.setTimeout(() => runNextIcpStep(process), 180);
    });
  }

  function animateStep(targetPoints, finalRmse, iteration, onComplete) {
    const positions = sourceGeometry.attributes.position;
    const startPoints = new Float32Array(positions.array);
    const duration = Math.max(1800, 3600 - (iteration - 1) * 500);
    let startTime;
    let lastMetricTime = -Infinity;

    function frame(time) {
      if (startTime === undefined) startTime = time;
      const progress = Math.min((time - startTime) / duration, 1);
      const eased = progress * progress * progress * (progress * (progress * 6 - 15) + 10);
      for (let i = 0; i < positions.array.length; i += 1) {
        positions.array[i] = startPoints[i] + (targetPoints[i] - startPoints[i]) * eased;
      }
      positions.needsUpdate = true;
      sourceGeometry.computeBoundingSphere();
      updateCorrespondences();
      render();

      if (time - lastMetricTime >= 140 || progress === 1) {
        updateRmse(progress === 1 ? finalRmse : robustRmse(positions.array, referencePoints));
        lastMetricTime = time;
      }

      if (progress < 1) {
        requestAnimationFrame(frame);
      } else {
        onComplete();
      }
    }

    requestAnimationFrame(frame);
  }

  function updateRmse(value) {
    if (rmseOutput) rmseOutput.textContent = value.toFixed(4);
  }

  function updateIterations(value) {
    if (iterationsOutput) iterationsOutput.textContent = value;
  }

  function updateCorrespondences() {
    if (!sourceGeometry || !sourceObject || !correspondenceGeometry || !outlierGeometry) return;
    const source = sourceGeometry.attributes.position.array;
    const pointCount = source.length / 3;
    const matchesBySource = new Array(pointCount);
    const inlierPositions = correspondenceGeometry.attributes.position.array;
    const outlierPositions = outlierGeometry.attributes.position.array;
    const lineCapacity = inlierPositions.length / 6;
    let inlierCount = 0;
    let outlierCount = 0;
    const sampledMatches = [];

    for (let i = 0; i < lineCapacity; i += 1) {
      const sourceIndex = Math.floor(i * pointCount / lineCapacity);
      const pointIndex = sourceIndex * 3;
      let targetIndex = -1;
      let closestDistance = Infinity;
      for (let j = 0; j < referencePoints.length; j += 3) {
        const dx = source[pointIndex] - referencePoints[j];
        const dy = source[pointIndex + 1] - referencePoints[j + 1];
        const dz = source[pointIndex + 2] - referencePoints[j + 2];
        const distance = dx * dx + dy * dy + dz * dz;
        if (distance < closestDistance) {
          closestDistance = distance;
          targetIndex = j / 3;
        }
      }
      if (targetIndex >= 0) {
        sampledMatches.push({ sourceIndex, targetIndex, distanceSquared: closestDistance });
      }
    }

    const classifiedMatches = classifyCorrespondences(
      injectOutlierCorrespondences(sampledMatches, source, referencePoints, activeIteration),
    );
    for (const match of classifiedMatches) matchesBySource[match.sourceIndex] = match;

    for (let i = 0; i < lineCapacity; i += 1) {
      const sourceIndex = Math.floor(i * pointCount / lineCapacity);
      const match = matchesBySource[sourceIndex];
      if (!match) continue;
      const pointIndex = sourceIndex * 3;
      const targetIndex = match.targetIndex * 3;
      const positions = match.inlier ? inlierPositions : outlierPositions;
      const lineIndex = (match.inlier ? inlierCount++ : outlierCount++) * 6;
      positions[lineIndex] = source[pointIndex] + sourceObject.position.x;
      positions[lineIndex + 1] = source[pointIndex + 1] + sourceObject.position.y;
      positions[lineIndex + 2] = source[pointIndex + 2] + sourceObject.position.z;
      positions[lineIndex + 3] = referencePoints[targetIndex];
      positions[lineIndex + 4] = referencePoints[targetIndex + 1];
      positions[lineIndex + 5] = referencePoints[targetIndex + 2];
    }

    correspondenceGeometry.attributes.position.needsUpdate = true;
    correspondenceGeometry.setDrawRange(0, inlierCount * 2);
    correspondenceGeometry.computeBoundingSphere();
    outlierGeometry.attributes.position.needsUpdate = true;
    outlierGeometry.setDrawRange(0, outlierCount * 2);
    outlierGeometry.computeBoundingSphere();
  }

}

function copyPositions(cloud) {
  const attribute = cloud.geometry.getAttribute("position");
  if (!attribute || attribute.count < 3) throw new Error("A Bunny scan contains too few points.");
  return new Float32Array(attribute.array);
}

function getBounds(points) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i += 3) {
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = Math.min(min[axis], points[i + axis]);
      max[axis] = Math.max(max[axis], points[i + axis]);
    }
  }
  const center = min.map((value, axis) => (value + max[axis]) / 2);
  const maxDimension = Math.max(...max.map((value, axis) => value - min[axis]));
  return { center, maxDimension };
}

function normalizePoints(points, center, scale) {
  const normalized = new Float32Array(points.length);
  for (let i = 0; i < points.length; i += 3) {
    normalized[i] = (points[i] - center[0]) * scale;
    normalized[i + 1] = (points[i + 1] - center[1]) * scale;
    normalized[i + 2] = (points[i + 2] - center[2]) * scale;
  }
  return normalized;
}

function makeGeometry(points) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(points), 3));
  geometry.computeBoundingSphere();
  return geometry;
}

function makePointSprite() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d");
  const gradient = context.createRadialGradient(16, 16, 2, 16, 16, 15);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.7, "rgba(255,255,255,0.95)");
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, 32, 32);
  return new THREE.CanvasTexture(canvas);
}

function createIcpProcess(sourceStart, target) {
  const points = new Float32Array(sourceStart);
  const sourceCenter = centroidFlat(points);
  const targetCenter = centroidFlat(target);
  for (let i = 0; i < points.length; i += 3) {
    points[i] += targetCenter[0] - sourceCenter[0];
    points[i + 1] += targetCenter[1] - sourceCenter[1];
    points[i + 2] += targetCenter[2] - sourceCenter[2];
  }

  const maxCorrespondenceDistanceSquared = 0.75 ** 2;
  let previousRmse = Infinity;
  let iterations = 0;
  let done = false;

  return {
    step() {
      if (done) throw new Error("The point-cloud alignment has already converged.");
      const correspondences = classifyCorrespondences(
        injectOutlierCorrespondences(
          findCorrespondences(points, target, maxCorrespondenceDistanceSquared),
          points,
          target,
          iterations,
        ),
      );
      const inliers = correspondences.filter((match) => match.inlier);
      if (inliers.length < Math.max(12, (points.length / 3) * 0.45)) {
        throw new Error("Too few inlier correspondences to refine the pose.");
      }

      const sourceMatches = inliers.map(({ sourceIndex }) => [
        points[sourceIndex * 3],
        points[sourceIndex * 3 + 1],
        points[sourceIndex * 3 + 2],
      ]);
      const targetMatches = inliers.map(({ targetIndex }) => [
        target[targetIndex * 3],
        target[targetIndex * 3 + 1],
        target[targetIndex * 3 + 2],
      ]);

      applyTransform(points, estimateRigidTransform(sourceMatches, targetMatches));
      iterations += 1;
      const refinedCorrespondences = classifyCorrespondences(
        injectOutlierCorrespondences(
          findCorrespondences(points, target, maxCorrespondenceDistanceSquared),
          points,
          target,
          iterations,
        ),
      );
      const rmse = calculateInlierRmse(refinedCorrespondences);
      done = (iterations >= 4 && Math.abs(previousRmse - rmse) < 1e-7) || iterations >= 30;
      previousRmse = rmse;

      return {
        points: new Float32Array(points),
        rmse,
        iterations,
        correspondences: refinedCorrespondences,
        done,
      };
    },
  };
}

function estimateRigidTransform(source, target) {
  const sourceCenter = centroid(source);
  const targetCenter = centroid(target);
  const covariance = Array.from({ length: 3 }, () => [0, 0, 0]);

  for (let i = 0; i < source.length; i += 1) {
    for (let row = 0; row < 3; row += 1) {
      for (let column = 0; column < 3; column += 1) {
        covariance[row][column] +=
          (source[i][row] - sourceCenter[row]) * (target[i][column] - targetCenter[column]);
      }
    }
  }

  const [[sxx, sxy, sxz], [syx, syy, syz], [szx, szy, szz]] = covariance;
  const horn = [
    [sxx + syy + szz, syz - szy, szx - sxz, sxy - syx],
    [syz - szy, sxx - syy - szz, sxy + syx, szx + sxz],
    [szx - sxz, sxy + syx, syy - sxx - szz, syz + szy],
    [sxy - syx, szx + sxz, syz + szy, szz - sxx - syy],
  ];
  const [w, x, y, z] = largestEigenvector(horn);
  const rotation = [
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w),
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w),
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y),
  ];
  const rotatedCenter = rotate(sourceCenter, rotation);
  const translation = targetCenter.map((value, axis) => value - rotatedCenter[axis]);
  return { rotation, translation };
}

function centroid(points) {
  const center = [0, 0, 0];
  for (const point of points) {
    center[0] += point[0];
    center[1] += point[1];
    center[2] += point[2];
  }
  return center.map((value) => value / points.length);
}

function centroidFlat(points) {
  const center = [0, 0, 0];
  for (let i = 0; i < points.length; i += 3) {
    center[0] += points[i];
    center[1] += points[i + 1];
    center[2] += points[i + 2];
  }
  const count = points.length / 3;
  return center.map((value) => value / count);
}

function robustRmse(source, target) {
  return calculateInlierRmse(classifyCorrespondences(findCorrespondences(source, target, Infinity)));
}

function findCorrespondences(source, target, maxDistanceSquared) {
  const correspondences = [];
  for (let i = 0; i < source.length; i += 3) {
    let targetIndex = -1;
    let closestDistance = maxDistanceSquared;
    for (let j = 0; j < target.length; j += 3) {
      const dx = source[i] - target[j];
      const dy = source[i + 1] - target[j + 1];
      const dz = source[i + 2] - target[j + 2];
      const distance = dx * dx + dy * dy + dz * dz;
      if (distance < closestDistance) {
        closestDistance = distance;
        targetIndex = j / 3;
      }
    }
    if (targetIndex >= 0) {
      correspondences.push({
        sourceIndex: i / 3,
        targetIndex,
        distanceSquared: closestDistance,
      });
    }
  }
  return correspondences;
}

function injectOutlierCorrespondences(correspondences, source, target, iteration) {
  const outlierPeriod = 13;
  for (const match of correspondences) {
    if ((match.sourceIndex + iteration * 5) % outlierPeriod !== 0) continue;

    const sourceIndex = match.sourceIndex * 3;
    let farthestIndex = -1;
    let farthestDistance = -Infinity;
    for (let i = 0; i < target.length; i += 3) {
      const dx = source[sourceIndex] - target[i];
      const dy = source[sourceIndex + 1] - target[i + 1];
      const dz = source[sourceIndex + 2] - target[i + 2];
      const distance = dx * dx + dy * dy + dz * dz;
      if (distance > farthestDistance) {
        farthestDistance = distance;
        farthestIndex = i / 3;
      }
    }

    if (farthestIndex >= 0) {
      match.targetIndex = farthestIndex;
      match.distanceSquared = farthestDistance;
    }
  }
  return correspondences;
}

function classifyCorrespondences(correspondences) {
  if (!correspondences.length) throw new Error("No matching point pairs were found.");
  const distances = correspondences.map((match) => Math.sqrt(match.distanceSquared));
  const medianDistance = median(distances);
  const medianDeviation = median(distances.map((distance) => Math.abs(distance - medianDistance)));
  const threshold = Math.max(0.035, medianDistance + 2.5 * 1.4826 * medianDeviation);
  return correspondences.map((match, index) => ({
    ...match,
    inlier: distances[index] <= threshold,
  }));
}

function calculateInlierRmse(correspondences) {
  let sum = 0;
  let count = 0;
  for (const match of correspondences) {
    if (!match.inlier) continue;
    sum += match.distanceSquared;
    count += 1;
  }
  if (!count) throw new Error("No inlier correspondences remain after outlier rejection.");
  return Math.sqrt(sum / count);
}

function median(values) {
  const sorted = values.slice().sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function largestEigenvector(matrix) {
  const diagonalized = matrix.map((row) => row.slice());
  const vectors = Array.from({ length: 4 }, (_, row) =>
    Array.from({ length: 4 }, (_, column) => Number(row === column)),
  );

  for (let sweep = 0; sweep < 48; sweep += 1) {
    let p = 0;
    let q = 1;
    let largest = 0;
    for (let row = 0; row < 4; row += 1) {
      for (let column = row + 1; column < 4; column += 1) {
        if (Math.abs(diagonalized[row][column]) > largest) {
          largest = Math.abs(diagonalized[row][column]);
          p = row;
          q = column;
        }
      }
    }
    if (largest < 1e-12) break;

    const app = diagonalized[p][p];
    const aqq = diagonalized[q][q];
    const apq = diagonalized[p][q];
    const tau = (aqq - app) / (2 * apq);
    const tangent = (tau >= 0 ? 1 : -1) / (Math.abs(tau) + Math.sqrt(1 + tau * tau));
    const cosine = 1 / Math.sqrt(1 + tangent * tangent);
    const sine = tangent * cosine;

    for (let index = 0; index < 4; index += 1) {
      if (index === p || index === q) continue;
      const aip = diagonalized[index][p];
      const aiq = diagonalized[index][q];
      diagonalized[index][p] = diagonalized[p][index] = cosine * aip - sine * aiq;
      diagonalized[index][q] = diagonalized[q][index] = sine * aip + cosine * aiq;
    }
    diagonalized[p][p] = app - tangent * apq;
    diagonalized[q][q] = aqq + tangent * apq;
    diagonalized[p][q] = diagonalized[q][p] = 0;

    for (let row = 0; row < 4; row += 1) {
      const vip = vectors[row][p];
      const viq = vectors[row][q];
      vectors[row][p] = cosine * vip - sine * viq;
      vectors[row][q] = sine * vip + cosine * viq;
    }
  }

  let largestIndex = 0;
  for (let index = 1; index < 4; index += 1) {
    if (diagonalized[index][index] > diagonalized[largestIndex][largestIndex]) largestIndex = index;
  }
  const result = vectors.map((row) => row[largestIndex]);
  const length = Math.hypot(...result);
  return result.map((value) => value / length);
}

function rotate(point, matrix) {
  return [
    matrix[0] * point[0] + matrix[1] * point[1] + matrix[2] * point[2],
    matrix[3] * point[0] + matrix[4] * point[1] + matrix[5] * point[2],
    matrix[6] * point[0] + matrix[7] * point[1] + matrix[8] * point[2],
  ];
}

function applyTransform(points, transform) {
  for (let i = 0; i < points.length; i += 3) {
    const rotated = rotate([points[i], points[i + 1], points[i + 2]], transform.rotation);
    points[i] = rotated[0] + transform.translation[0];
    points[i + 1] = rotated[1] + transform.translation[1];
    points[i + 2] = rotated[2] + transform.translation[2];
  }
}

function showLoadError(message) {
  if (!loading) return;
  loading.textContent = message;
  loading.hidden = false;
}
