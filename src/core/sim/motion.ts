// Plate-motion automatic change (spec 5.2, M5 stage (1)):
// relaxes each plate's omega toward
// omega_target = (1 - alpha) * omega0 + alpha * omega_eq with
// time constant tau, capping omega_target's maximum surface
// speed at velocityMaxCmYr (stage (2)) and the per-step change
// of maximum surface speed. Runs first in a step (spec 6.1 step 1), using
// the previous step's boundary segments via computeForces.

import { computeForces } from './forces.ts';
import { type SimState } from './state.ts';

/**
 * One motion update. Forces and omega_eq are always computed
 * (diagnostics and the stage (5) force arrows read them), but
 * omega itself only changes when motionAlpha > 0: alpha = 0
 * freezes omega exactly (the M4 golden baseline), and
 * velocityLocked plates are reset to omega0 every step
 * regardless of alpha. The relaxation factor dt/tau is capped
 * at 1 so a step longer than tau lands on the target instead
 * of overshooting (assumption; dt <= tau in normal use).
 */
export function updatePlateMotion(state: SimState): void {
  const { plates, work, config, diagnostics } = state;
  computeForces(state);

  for (let plate = 0; plate < plates.count; plate += 1) {
    if (plates.velocityLocked[plate] === 1) {
      const offset = plate * 3;
      plates.omega[offset] = plates.omega0[offset]!;
      plates.omega[offset + 1] = plates.omega0[offset + 1]!;
      plates.omega[offset + 2] = plates.omega0[offset + 2]!;
    }
  }
  const alpha = config.motionAlpha;
  if (alpha === 0) {
    return;
  }
  const factor = Math.min(1, config.dtMyr / config.motionRelaxationTauMyr);
  // |delta omega| * R is the maximum surface-speed change
  // (km/Myr); cap it at the configured cm/yr per step.
  const maxDeltaOmega =
    (config.motionMaxSurfaceSpeedChangeCmYr * config.kmPerMyrPerCmYr) /
    config.radiusKm;
  // Physical speed cap on omega_target (stage (2)):
  // |omega_target| * R <= velocityMaxCmYr.
  const maxTargetOmega =
    (config.velocityMaxCmYr * config.kmPerMyrPerCmYr) / config.radiusKm;
  for (let plate = 0; plate < plates.count; plate += 1) {
    const offset = plate * 3;
    let targetX =
      (1 - alpha) * plates.omega0[offset]! + alpha * work.plateOmegaEq[offset]!;
    let targetY =
      (1 - alpha) * plates.omega0[offset + 1]! +
      alpha * work.plateOmegaEq[offset + 1]!;
    let targetZ =
      (1 - alpha) * plates.omega0[offset + 2]! +
      alpha * work.plateOmegaEq[offset + 2]!;
    const targetNorm = Math.sqrt(
      targetX * targetX + targetY * targetY + targetZ * targetZ,
    );
    if (targetNorm > maxTargetOmega) {
      const scale = maxTargetOmega / targetNorm;
      targetX *= scale;
      targetY *= scale;
      targetZ *= scale;
      diagnostics.motionVelocityTargetCappedCount += 1;
    }
    work.plateOmegaTarget[offset] = targetX;
    work.plateOmegaTarget[offset + 1] = targetY;
    work.plateOmegaTarget[offset + 2] = targetZ;
    if (plates.velocityLocked[plate] === 1) {
      continue;
    }
    let deltaX = factor * (targetX - plates.omega[offset]!);
    let deltaY = factor * (targetY - plates.omega[offset + 1]!);
    let deltaZ = factor * (targetZ - plates.omega[offset + 2]!);
    const deltaNorm = Math.sqrt(
      deltaX * deltaX + deltaY * deltaY + deltaZ * deltaZ,
    );
    if (deltaNorm > maxDeltaOmega) {
      const scale = maxDeltaOmega / deltaNorm;
      deltaX *= scale;
      deltaY *= scale;
      deltaZ *= scale;
      diagnostics.motionVelocityChangeLimitedCount += 1;
    }
    plates.omega[offset] = plates.omega[offset]! + deltaX;
    plates.omega[offset + 1] = plates.omega[offset + 1]! + deltaY;
    plates.omega[offset + 2] = plates.omega[offset + 2]! + deltaZ;
  }
}
