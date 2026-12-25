// Driving forces, torque and basal-drag resistance (spec 5.3,
// M5 stage (1)). Reuses the smoothed boundary segments built by
// boundary.ts in the previous step's classification (the motion
// update runs first in a step, spec 6.1 step 1, so the segments
// and fields are the previous step's final state; the initial
// classification in createSimState covers the first step).
// No allocation: results go to the capacity-sized work buffers
// plateTorqueDrive / plateResistance / plateOmegaEq /
// plateForceByType.

import {
  BOUNDARY_CONVERGENT,
  BOUNDARY_DIVERGENT,
  CONVERGENCE_CONTINENTAL_CONTINENTAL,
  CRUST_CONTINENTAL,
  type SimState,
} from './state.ts';

/** Index of each force kind in work.plateForceByType (stride 9). */
export const FORCE_SLAB_PULL = 0;
export const FORCE_RIDGE_PUSH = 1;
export const FORCE_COLLISION_RESISTANCE = 2;

/**
 * Solves M * x = rhs for a symmetric 3x3 matrix (row-major, at
 * matrixOffset) by the adjugate inverse, writing x at outOffset.
 * Returns false and writes 0 when the matrix is near-singular:
 * |det| <= relativeEpsilon * (largest |entry|)^3, or the matrix
 * is all zero / non-finite. The resistance matrices built here
 * are symmetric positive (semi)definite, so a tiny determinant
 * means a plate too small or too elongated for a meaningful
 * equilibrium omega (spec 5.3e: omega_eq = 0 then).
 */
export function solveSymmetric3x3(
  matrix: Float64Array,
  matrixOffset: number,
  rhs: Float64Array,
  rhsOffset: number,
  out: Float64Array,
  outOffset: number,
  relativeEpsilon: number,
): boolean {
  const a = matrix[matrixOffset]!;
  const b = matrix[matrixOffset + 1]!;
  const c = matrix[matrixOffset + 2]!;
  const d = matrix[matrixOffset + 4]!;
  const e = matrix[matrixOffset + 5]!;
  const f = matrix[matrixOffset + 8]!;
  const scale = Math.max(
    Math.abs(a),
    Math.abs(b),
    Math.abs(c),
    Math.abs(d),
    Math.abs(e),
    Math.abs(f),
  );
  // Cofactors of the symmetric matrix [[a,b,c],[b,d,e],[c,e,f]].
  const c00 = d * f - e * e;
  const c01 = c * e - b * f;
  const c02 = b * e - c * d;
  const determinant = a * c00 + b * c01 + c * c02;
  if (
    !(scale > 0) ||
    !Number.isFinite(determinant) ||
    Math.abs(determinant) <= relativeEpsilon * scale * scale * scale
  ) {
    out[outOffset] = 0;
    out[outOffset + 1] = 0;
    out[outOffset + 2] = 0;
    return false;
  }
  const c11 = a * f - c * c;
  const c12 = b * c - a * e;
  const c22 = a * d - b * b;
  const rx = rhs[rhsOffset]!;
  const ry = rhs[rhsOffset + 1]!;
  const rz = rhs[rhsOffset + 2]!;
  const inverseDet = 1 / determinant;
  out[outOffset] = (c00 * rx + c01 * ry + c02 * rz) * inverseDet;
  out[outOffset + 1] = (c01 * rx + c11 * ry + c12 * rz) * inverseDet;
  out[outOffset + 2] = (c02 * rx + c12 * ry + c22 * rz) * inverseDet;
  return true;
}

/**
 * Initial subduction flags (M5 stage (1) assumption, reported):
 * the oceanic side of every convergent boundary in the initial
 * classification is flagged as subducting under the other
 * plate, regardless of crust age -- the initial world is taken
 * to already have subduction zones wherever oceanic crust
 * converges. Continental-continental boundaries never flag.
 * When config.initialSubductionPairs is set (reference preset,
 * stage (2)), only those ordered pairs are flagged instead.
 * Called by createSimState after the initial classification.
 */
export function initializeSubductionFlags(state: SimState): void {
  const { plates, work, subductionFlags, config } = state;
  subductionFlags.fill(0);
  const capacity = plates.capacity;
  if (config.initialSubductionPairs !== null) {
    // Explicit list (reference preset, stage (2)): only these
    // ordered pairs are flagged. Slab pull still only acts on
    // convergent, non-continental-continental segments, so a
    // pair whose boundary is partly continental-continental
    // only pulls on its oceanic part.
    for (const [subducting, upper] of config.initialSubductionPairs) {
      if (subducting >= plates.count || upper >= plates.count) {
        throw new RangeError(
          `initialSubductionPairs entry [${subducting}, ${upper}] ` +
            'is outside the plate count',
        );
      }
      subductionFlags[subducting * capacity + upper] = 1;
    }
    return;
  }
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    if (work.segmentType[segment] !== BOUNDARY_CONVERGENT) {
      continue;
    }
    if (work.segmentKind[segment] === CONVERGENCE_CONTINENTAL_CONTINENTAL) {
      continue;
    }
    const subducting = work.segmentSubductingPlate[segment]!;
    const upper = work.segmentUpperPlate[segment]!;
    if (subducting >= 0 && upper >= 0 && subducting !== upper) {
      subductionFlags[subducting * capacity + upper] = 1;
    }
  }
}

// Adds one segment force to a plate: forceByType accumulates
// F * segmentLength (F per unit boundary length), torqueDrive
// accumulates R * (midpoint x (F * segmentLength)) (spec 5.3c).
function addSegmentForce(
  state: SimState,
  plate: number,
  kind: number,
  forceX: number,
  forceY: number,
  forceZ: number,
  midpointX: number,
  midpointY: number,
  midpointZ: number,
  segmentLengthKm: number,
): void {
  const { work, config } = state;
  const scaledX = forceX * segmentLengthKm;
  const scaledY = forceY * segmentLengthKm;
  const scaledZ = forceZ * segmentLengthKm;
  const forceOffset = plate * 9 + kind * 3;
  work.plateForceByType[forceOffset] =
    work.plateForceByType[forceOffset]! + scaledX;
  work.plateForceByType[forceOffset + 1] =
    work.plateForceByType[forceOffset + 1]! + scaledY;
  work.plateForceByType[forceOffset + 2] =
    work.plateForceByType[forceOffset + 2]! + scaledZ;
  const torqueOffset = plate * 3;
  const radius = config.radiusKm;
  const torqueX = radius * (midpointY * scaledZ - midpointZ * scaledY);
  const torqueY = radius * (midpointZ * scaledX - midpointX * scaledZ);
  const torqueZ = radius * (midpointX * scaledY - midpointY * scaledX);
  work.plateTorqueDrive[torqueOffset] =
    work.plateTorqueDrive[torqueOffset]! + torqueX;
  work.plateTorqueDrive[torqueOffset + 1] =
    work.plateTorqueDrive[torqueOffset + 1]! + torqueY;
  work.plateTorqueDrive[torqueOffset + 2] =
    work.plateTorqueDrive[torqueOffset + 2]! + torqueZ;
  work.plateTorqueByType[forceOffset] =
    work.plateTorqueByType[forceOffset]! + torqueX;
  work.plateTorqueByType[forceOffset + 1] =
    work.plateTorqueByType[forceOffset + 1]! + torqueY;
  work.plateTorqueByType[forceOffset + 2] =
    work.plateTorqueByType[forceOffset + 2]! + torqueZ;
}

/**
 * Computes, for every plate slot in use, the driving torque
 * tau_drive (slab pull, ridge push, collision resistance;
 * spec 5.3b-c), the basal-drag resistance matrix
 * M = R^3 * sum_i mu_i * A_i * (I - x_i x_i^T) over the plate's
 * cells (5.3d, A_i = cell solid angle), and the equilibrium
 * omega_eq = kappa * M^-1 * tau_drive (5.3e; 0 when M is
 * near-singular, counted in diagnostics). Segment length is
 * the mean cell spacing (5.3a); the segment normal points from
 * plate I's cell to plate J's cell, and the smoothed v_n
 * (convergence positive) decides the type and the collision
 * magnitude.
 */
export function computeForces(state: SimState): void {
  const { grid, fields, plates, work, config, diagnostics } = state;
  work.plateTorqueDrive.fill(0);
  work.plateResistance.fill(0);
  work.plateOmegaEq.fill(0);
  work.plateForceByType.fill(0);
  work.plateTorqueByType.fill(0);

  // Resistance matrices from the current fields (previous
  // step's final ownership / crust / thickness).
  const radiusCubed = config.radiusKm * config.radiusKm * config.radiusKm;
  const resistance = work.plateResistance;
  const plateId = fields.plateId;
  const crustType = fields.crustType;
  const thickness = fields.thickness;
  const areas = grid.areas;
  const positions = grid.positions;
  const plateCount = plates.count;
  const muOceanic = config.resistanceMuOceanic;
  const muContinentalBase = config.resistanceMuContinentalBase;
  const muThicknessCoefficient =
    config.resistanceMuContinentalThicknessCoefficient;
  const muThicknessOffset = config.resistanceMuContinentalThicknessOffsetKm;
  const muThicknessScale = config.resistanceMuContinentalThicknessScaleKm;
  for (let cell = 0; cell < grid.cellCount; cell += 1) {
    const plate = plateId[cell]!;
    if (plate >= plateCount) {
      continue;
    }
    const mu =
      crustType[cell] === CRUST_CONTINENTAL
        ? muContinentalBase +
          (muThicknessCoefficient * (thickness[cell]! - muThicknessOffset)) /
            muThicknessScale
        : muOceanic;
    const weight = radiusCubed * mu * areas[cell]!;
    const offset = cell * 3;
    const x = positions[offset]!;
    const y = positions[offset + 1]!;
    const z = positions[offset + 2]!;
    // Upper triangle only: M is symmetric and the solver reads
    // offsets 0, 1, 2, 4, 5, 8 (the lower entries stay 0).
    const m = plate * 9;
    const weightX = weight * x;
    const weightY = weight * y;
    const weightZ = weight * z;
    resistance[m] = resistance[m]! + weight - weightX * x;
    resistance[m + 1] = resistance[m + 1]! - weightX * y;
    resistance[m + 2] = resistance[m + 2]! - weightX * z;
    resistance[m + 4] = resistance[m + 4]! + weight - weightY * y;
    resistance[m + 5] = resistance[m + 5]! - weightY * z;
    resistance[m + 8] = resistance[m + 8]! + weight - weightZ * z;
  }

  // Driving forces from the boundary segments.
  const segmentLengthKm = grid.meanSpacing * config.radiusKm;
  const capacity = plates.capacity;
  for (let segment = 0; segment < work.segmentCount; segment += 1) {
    const type = work.segmentType[segment]!;
    if (type !== BOUNDARY_CONVERGENT && type !== BOUNDARY_DIVERGENT) {
      continue;
    }
    const plateI = work.segmentPlateI[segment]!;
    const plateJ = work.segmentPlateJ[segment]!;
    const offset = segment * 3;
    const mx = work.segmentMidpoint[offset]!;
    const my = work.segmentMidpoint[offset + 1]!;
    const mz = work.segmentMidpoint[offset + 2]!;
    // Smoothed normal (stage (2)): raw I -> J normals changed
    // reference-configuration torques by 23-44% versus the
    // smoothed normals used for v_n classification.
    const nx = work.segmentSmoothedNormal[offset]!;
    const ny = work.segmentSmoothedNormal[offset + 1]!;
    const nz = work.segmentSmoothedNormal[offset + 2]!;

    if (type === BOUNDARY_DIVERGENT) {
      // Ridge push: both plates away from the boundary. The
      // normal points I -> J, so I is pushed along -n, J +n.
      const magnitude = config.ridgePushCoefficient;
      if (magnitude !== 0) {
        addSegmentForce(
          state,
          plateI,
          FORCE_RIDGE_PUSH,
          -magnitude * nx,
          -magnitude * ny,
          -magnitude * nz,
          mx,
          my,
          mz,
          segmentLengthKm,
        );
        addSegmentForce(
          state,
          plateJ,
          FORCE_RIDGE_PUSH,
          magnitude * nx,
          magnitude * ny,
          magnitude * nz,
          mx,
          my,
          mz,
          segmentLengthKm,
        );
      }
      continue;
    }

    // Convergent.
    if (work.segmentKind[segment] === CONVERGENCE_CONTINENTAL_CONTINENTAL) {
      // Collision resistance: both plates against convergence
      // (I converges along +n, J along -n), magnitude per side
      // from that side's boundary-cell thickness (assumption:
      // the spec's thickness is read per plate).
      const vn = Math.max(0, work.segmentVnCmYr[segment]!);
      const base = config.collisionResistanceCoefficient * vn;
      if (base !== 0) {
        const cellI = work.segmentCellI[segment]!;
        const cellJ = work.segmentCellJ[segment]!;
        const magnitudeI =
          (base * fields.thickness[cellI]!) /
          config.collisionReferenceThicknessKm;
        const magnitudeJ =
          (base * fields.thickness[cellJ]!) /
          config.collisionReferenceThicknessKm;
        addSegmentForce(
          state,
          plateI,
          FORCE_COLLISION_RESISTANCE,
          -magnitudeI * nx,
          -magnitudeI * ny,
          -magnitudeI * nz,
          mx,
          my,
          mz,
          segmentLengthKm,
        );
        addSegmentForce(
          state,
          plateJ,
          FORCE_COLLISION_RESISTANCE,
          magnitudeJ * nx,
          magnitudeJ * ny,
          magnitudeJ * nz,
          mx,
          my,
          mz,
          segmentLengthKm,
        );
      }
      continue;
    }

    // Slab pull: only on the subducting plate, only where the
    // ordered pair is flagged, toward the boundary (from the
    // subducting side to the upper side).
    const subducting = work.segmentSubductingPlate[segment]!;
    const upper = work.segmentUpperPlate[segment]!;
    if (
      subducting < 0 ||
      upper < 0 ||
      state.subductionFlags[subducting * capacity + upper] === 0
    ) {
      continue;
    }
    const subductingCell =
      subducting === plateI
        ? work.segmentCellI[segment]!
        : work.segmentCellJ[segment]!;
    const ageFactor =
      Math.min(fields.age[subductingCell]!, config.slabPullAgeReferenceMyr) /
      config.slabPullAgeReferenceMyr;
    const magnitude = config.slabPullCoefficient * ageFactor;
    if (magnitude === 0) {
      continue;
    }
    const sign = subducting === plateI ? 1 : -1;
    addSegmentForce(
      state,
      subducting,
      FORCE_SLAB_PULL,
      sign * magnitude * nx,
      sign * magnitude * ny,
      sign * magnitude * nz,
      mx,
      my,
      mz,
      segmentLengthKm,
    );
  }

  // Equilibrium omega per plate.
  for (let plate = 0; plate < plates.count; plate += 1) {
    const solved = solveSymmetric3x3(
      work.plateResistance,
      plate * 9,
      work.plateTorqueDrive,
      plate * 3,
      work.plateOmegaEq,
      plate * 3,
      config.forceSingularRelativeEpsilon,
    );
    if (!solved) {
      diagnostics.motionSingularResistanceCount += 1;
      continue;
    }
    const offset = plate * 3;
    work.plateOmegaEq[offset] =
      work.plateOmegaEq[offset]! * config.forceBalanceKappa;
    work.plateOmegaEq[offset + 1] =
      work.plateOmegaEq[offset + 1]! * config.forceBalanceKappa;
    work.plateOmegaEq[offset + 2] =
      work.plateOmegaEq[offset + 2]! * config.forceBalanceKappa;
  }
}
