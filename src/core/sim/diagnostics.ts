// Diagnostics counters for one simulation step (spec 10.5):
// the SimDiagnostics shape, its creation and per-step reset.

export interface SimDiagnostics {
  gapCells: number;
  overlapCells: number;
  /** Samples deleted by subduction (overlap-loser deletion), per step. */
  deletedOverlapSamples: number;
  /** Samples added by gap filling, per step. */
  addedGapSamples: number;
  /**
   * Subset of addedGapSamples created as young oceanic crust
   * (age in [0, dt) at creation, i.e. age < 2*dt at step end).
   */
  addedYoungGapSamples: number;
  /** Samples added by divergent-band generation (fix B), per step. */
  addedDivergentBandSamples: number;
  /** Gap/divergent additions skipped for lack of capacity, per step. */
  skippedCapacitySamples: number;
  thinnedSamples: number;
  resampleAddedSamples: number;
  resampleSkippedCells: number;
  // Continental-crust balance counters (M3 repair 2 diagnosis), per
  // step. Loss causes: (a) continental-continental overlap deletion,
  // (b) continental sample deleted at a continental-oceanic
  // convergence (owner cell oceanic), (c) rift oceanization of a gap
  // cell facing continental crust, (d) resample thinning / capacity
  // thinning of continental samples, (e) other overlap deletion of a
  // continental sample. Gains are counted alongside so the balance
  // can be read: gap-fill continental additions, resample continental
  // additions and island-arc continentalization.
  deletedContinentalContContSamples: number;
  deletedContinentalContOceanSamples: number;
  deletedContinentalOtherSamples: number;
  deletedOceanicOverlapSamples: number;
  riftOceanizedGapSamples: number;
  /** Continental margin samples oceanized by rift thinning (6.3). */
  riftMarginOceanizedSamples: number;
  /** Rift oceanizations with an adjacent divergent segment opening. */
  riftOceanizedDivergentSamples: number;
  /** Rift oceanizations using the fallback opening width. */
  riftOceanizedFallbackSamples: number;
  addedContinentalGapSamples: number;
  thinnedContinentalSamples: number;
  thinnedOceanicSamples: number;
  resampleAddedContinentalSamples: number;
  resampleAddedOceanicSamples: number;
  /** Resample additions whose crustType differs from the cell field. */
  resampleAddedCrustMismatchSamples: number;
  islandArcContinentalizedSamples: number;
  /** Continental samples protected from overlap deletion (owner oceanic). */
  protectedContinentalSamples: number;
  /** Cells reassigned by the majority filter. */
  majorityFilteredCells: number;
  /**
   * Continental thickness transferred to surviving continental
   * samples on continental-continental overlap merge / thinning,
   * in km summed over samples (one sample ~ one cell area).
   */
  continentalThicknessTransferredKm: number;
  /** Transferred thickness lost to the 70 km cap, same units. */
  continentalThicknessCapLostKm: number;
  // Volume-breakdown counters (M3 final repair diagnosis), per step,
  // in km summed over samples (one sample ~ one mean cell area, so
  // multiply by 4*pi*radiusKm^2/cellCount for km^3). The transfer
  // counters are split by source (continental-continental merge vs
  // thinning) and the cap loss is split into true 70 km cap
  // truncation versus the non-transferred fraction / no-recipient
  // loss, so "volume plus cap truncation added back" can be read.
  deletedContinentalContContThicknessKm: number;
  thinnedContinentalThicknessKm: number;
  addedContinentalGapThicknessKm: number;
  resampleAddedContinentalThicknessKm: number;
  islandArcContinentalizedThicknessKm: number;
  /** Arc thickening actually applied to continental samples. */
  arcThickeningContinentalKm: number;
  continentalThicknessTransferredMergeKm: number;
  continentalThicknessTransferredThinningKm: number;
  /** Thickness lost purely to the 70 km cap (transfer + arc). */
  continentalThicknessCapTruncationKm: number;
  /** Non-cap transfer loss: (1 - transferFraction) + no recipient. */
  continentalThicknessTransferLossKm: number;
  /** Stretched thickness of rift-oceanized gap crust (memo flow). */
  riftOceanizedThicknessKm: number;
  /**
   * Resample additions created oceanic on a continental field cell
   * (crustType rewrite in effect; existing samples are never
   * rewritten continental -> oceanic).
   */
  resampleAddedOceanicOnContinentalFieldSamples: number;
  // Continental gap-fill source breakdown (M3 finishing diagnosis),
  // per step. Boundary categories, judged only from segments of
  // the facing plate pair (chosen/other) incident to assigned
  // neighbours of the gap cell: 0 interior/single facing plate,
  // 1 qualifying rift (long divergent boundary), 2 divergent but
  // not qualifying, 3 convergent, 4 other multi-plate boundary
  // (transform same-pair segments, or no same-pair segment at
  // all). Before the M3 final finishing the category used segments
  // of ANY plate pair incident to the neighbours, so a convergent
  // segment on the far side of a neighbour cell labelled the gap
  // "convergent" even when the facing pair was diverging or
  // transform; continentalGapCategoryDetail records that
  // distinction: 0 interior, 1 qualifying rift, 2 divergent
  // same-pair, 3 convergent same-pair, 4 transform same-pair,
  // 5 no same-pair segment but another pair divergent/convergent
  // segment incident to a neighbour (the old mislabelling),
  // 6 no segment incident to any neighbour, 7 both divergent and
  // convergent same-pair segments (curved boundary; counted as
  // divergent in continentalGapByBoundaryType).
  // Thickness histogram: 5 km bins at creation, bin k = [5k, 5k+5)
  // km for k < 14, bin 14 = >= 70 km.
  // Plate pairs are chosenPlate * plateCount + otherFacingPlate
  // (other = the facing plate with most assigned neighbours besides
  // the chosen one, or the chosen plate itself when single).
  continentalGapByBoundaryType: Uint32Array;
  continentalGapCategoryDetail: Uint32Array;
  continentalGapThicknessHistogram: Uint32Array;
  continentalGapPlatePairs: Uint32Array;
  /**
   * Gap classification counters (M3 final fix), per step, indexed
   * by GAP_CLASS_*: gap cells by class, samples actually added
   * by class, the continental subset of those samples and their
   * thickness sum (km over samples). True-divergence continental
   * generation is index GAP_CLASS_TRUE_DIVERGENCE_RIFT; hole and
   * boundary interpolation (indices 0 and 3) recreate existing
   * crust and are not new-crust generation.
   */
  gapClassCells: Uint32Array;
  gapClassSamples: Uint32Array;
  gapClassContinentalSamples: Uint32Array;
  gapClassContinentalThicknessKm: Float64Array;
  /** Field continental volume change from diffusion, km^3, per step. */
  diffusionVolumeDeltaKm3: number;
  // Volcano counters (M4, spec 6.7), per step. Additions are the
  // capped increments actually applied to samples, in km summed
  // over samples; maxVolcanicKm is the largest sample volcanic
  // body after decay. All stay 0 when volcano is disabled.
  hotspotVolcanicAddedKm: number;
  arcVolcanicAddedKm: number;
  maxVolcanicKm: number;
  // Erosion routing counters (M4, spec 6.6), set by
  // buildErosionFlowTree: land cells routed to a sea outlet and
  // the largest drainage area (km^2, at a river mouth).
  erosionLandCells: number;
  erosionMaxDrainageAreaKm2: number;
  // Implicit erosion / deposition counters (M4 step 3, spec
  // 6.6), per step. Volumes are field volumes in km^3 (applied
  // depth x cell area, summed over cells). Since the M4 final
  // fix the balance is eroded = deposited (net) + consolidated
  // + far-ocean outflow, where gross deposition is what was
  // actually laid down this step and net = gross - consolidated
  // (consolidation converts sediment stock, including earlier
  // steps' deposits, into crust thickness, so net can be
  // negative in a step that mostly consolidates old stock).
  // All stay 0 when erosion is off.
  erosionErodedVolumeKm3: number;
  /** Net deposition: gross deposited minus consolidated. */
  erosionDepositedVolumeKm3: number;
  /** Gross sediment laid down this step, km^3. */
  erosionDepositedGrossVolumeKm3: number;
  /** Sediment converted to crust thickness this step, km^3. */
  sedimentConsolidatedVolumeKm3: number;
  /**
   * Oceanic-land sediment excess moved to adjacent sea cells
   * instead of consolidating, km^3 (internal relocation; not
   * part of the eroded/deposited balance).
   */
  sedimentConsolidationTransferredVolumeKm3: number;
  /** Cells whose sediment consolidated this step. */
  sedimentConsolidatedCells: number;
  /** Overflow discarded beyond the bypass radius, km^3. */
  depositionOutflowVolumeKm3: number;
  /** Largest applied erosion depth this step, m. */
  erosionMaxDepthM: number;
  /** Land cells whose receiver is a sea cell (river mouths). */
  erosionMouthCells: number;
  /** Largest field sediment thickness after deposition, km. */
  maxSedimentKm: number;
  // Write-back accounting (M4 confirmation diagnosis), per step,
  // km^3. Sample volumes convert each sample's actual delta
  // (km) with its cell's area, so a cell with two owning-plate
  // samples counts its delta twice (amplification) and a cell
  // with none counts zero (loss); floors/crust mismatch also
  // reduce the erosion figure. The no-owner figures are the
  // field volumes in cells holding no owning-plate sample.
  // Diagnostic only: these counters do not feed back into the
  // simulation.
  erosionSampleErodedVolumeKm3: number;
  erosionSampleDepositedVolumeKm3: number;
  // Mean-per-cell write-back volumes (M4 final-fix diagnosis):
  // sum over cells of (mean actual delta of owning-plate
  // samples in the cell) * cell area. Unlike the sample sums
  // above, duplicate owners do not double-count, so this is
  // the definition comparable with the field volumes; the
  // remaining gap is owner-less cells plus floors/mismatch.
  erosionSampleMeanErodedVolumeKm3: number;
  erosionSampleMeanDepositedVolumeKm3: number;
  erosionWritebackNoOwnerErodedVolumeKm3: number;
  erosionWritebackNoOwnerDepositedVolumeKm3: number;
  // Deposition overflow that did not fit within the river-mouth
  // radius accommodation, km^3 per step, and the distinct cells
  // that received a positive bypass delta. Since the M4 final
  // fix bypass reaches only sea cells within
  // sedimentBypassRadiusKm of an overflowing river mouth
  // (capacity-proportional); the rest is far-ocean outflow.
  depositionBypassVolumeKm3: number;
  depositionBypassCells: number;
  // Sediment accretion on subduction (spec 6.4), per step, in
  // km of sediment thickness summed over deleted oceanic
  // samples: the part actually added to an upper-plate
  // continental sample, and the part lost (no recipient within
  // the search radius, or the thickness cap).
  sedimentAccretedKm: number;
  sedimentAccretionLostKm: number;
  // Plate-motion counters (M5 stage (1), spec 5.2-5.3), per
  // step: plates whose omega change was scaled down by the
  // per-step maximum-surface-speed-change limit, and plates
  // whose resistance matrix was near-singular (omega_eq = 0).
  motionVelocityChangeLimitedCount: number;
  motionSingularResistanceCount: number;
  /** Plates whose omega_target was scaled by the speed cap. */
  motionVelocityTargetCappedCount: number;
  // Discrete-event counters (M5 stage (3), spec 5.4), per step.
  eventCollisionLockCount: number;
  eventSlabBreakoffCount: number;
  eventSmallPlateMergeCount: number;
  eventSubductionInitiationCount: number;
  /** Merges skipped by the MIN_PLATE_COUNT guard, per step. */
  eventMergeGuardSkippedCount: number;
  /** Guard-skipped merges by type (stage (4) guard fix). */
  eventCollisionGuardSkippedCount: number;
  eventSmallPlateGuardSkippedCount: number;
  eventRiftCount: number;
  /** Steps where keepLandFraction sea level hit its limit. */
  seaLevelClampedCount: number;
  eventRiftCapacitySkippedCount: number;
  /** Plates created by a split below 0.1% globe area. */
  eventTinyPlateCreatedCount: number;
  /** Merges/splits skipped for plate-table capacity. */
  eventCapacitySkippedCount: number;
}
export function createDiagnostics(plateCount: number): SimDiagnostics {
  return {
    gapCells: 0,
    overlapCells: 0,
    deletedOverlapSamples: 0,
    addedGapSamples: 0,
    addedYoungGapSamples: 0,
    addedDivergentBandSamples: 0,
    skippedCapacitySamples: 0,
    thinnedSamples: 0,
    resampleAddedSamples: 0,
    resampleSkippedCells: 0,
    deletedContinentalContContSamples: 0,
    deletedContinentalContOceanSamples: 0,
    deletedContinentalOtherSamples: 0,
    deletedOceanicOverlapSamples: 0,
    riftOceanizedGapSamples: 0,
    riftMarginOceanizedSamples: 0,
    riftOceanizedDivergentSamples: 0,
    riftOceanizedFallbackSamples: 0,
    addedContinentalGapSamples: 0,
    thinnedContinentalSamples: 0,
    thinnedOceanicSamples: 0,
    resampleAddedContinentalSamples: 0,
    resampleAddedOceanicSamples: 0,
    resampleAddedCrustMismatchSamples: 0,
    islandArcContinentalizedSamples: 0,
    protectedContinentalSamples: 0,
    majorityFilteredCells: 0,
    continentalThicknessTransferredKm: 0,
    continentalThicknessCapLostKm: 0,
    deletedContinentalContContThicknessKm: 0,
    thinnedContinentalThicknessKm: 0,
    addedContinentalGapThicknessKm: 0,
    resampleAddedContinentalThicknessKm: 0,
    islandArcContinentalizedThicknessKm: 0,
    arcThickeningContinentalKm: 0,
    continentalThicknessTransferredMergeKm: 0,
    continentalThicknessTransferredThinningKm: 0,
    continentalThicknessCapTruncationKm: 0,
    continentalThicknessTransferLossKm: 0,
    riftOceanizedThicknessKm: 0,
    resampleAddedOceanicOnContinentalFieldSamples: 0,
    continentalGapByBoundaryType: new Uint32Array(5),
    continentalGapCategoryDetail: new Uint32Array(8),
    continentalGapThicknessHistogram: new Uint32Array(15),
    continentalGapPlatePairs: new Uint32Array(plateCount * plateCount),
    gapClassCells: new Uint32Array(4),
    gapClassSamples: new Uint32Array(4),
    gapClassContinentalSamples: new Uint32Array(4),
    gapClassContinentalThicknessKm: new Float64Array(4),
    diffusionVolumeDeltaKm3: 0,
    hotspotVolcanicAddedKm: 0,
    arcVolcanicAddedKm: 0,
    maxVolcanicKm: 0,
    erosionLandCells: 0,
    erosionMaxDrainageAreaKm2: 0,
    erosionErodedVolumeKm3: 0,
    erosionDepositedVolumeKm3: 0,
    erosionDepositedGrossVolumeKm3: 0,
    sedimentConsolidatedVolumeKm3: 0,
    sedimentConsolidationTransferredVolumeKm3: 0,
    sedimentConsolidatedCells: 0,
    depositionOutflowVolumeKm3: 0,
    erosionMaxDepthM: 0,
    erosionMouthCells: 0,
    maxSedimentKm: 0,
    erosionSampleErodedVolumeKm3: 0,
    erosionSampleDepositedVolumeKm3: 0,
    erosionSampleMeanErodedVolumeKm3: 0,
    erosionSampleMeanDepositedVolumeKm3: 0,
    erosionWritebackNoOwnerErodedVolumeKm3: 0,
    erosionWritebackNoOwnerDepositedVolumeKm3: 0,
    depositionBypassVolumeKm3: 0,
    depositionBypassCells: 0,
    sedimentAccretedKm: 0,
    sedimentAccretionLostKm: 0,
    motionVelocityChangeLimitedCount: 0,
    motionSingularResistanceCount: 0,
    motionVelocityTargetCappedCount: 0,
    eventCollisionLockCount: 0,
    eventSlabBreakoffCount: 0,
    eventSmallPlateMergeCount: 0,
    eventSubductionInitiationCount: 0,
    eventMergeGuardSkippedCount: 0,
    eventCollisionGuardSkippedCount: 0,
    eventSmallPlateGuardSkippedCount: 0,
    eventRiftCount: 0,
    seaLevelClampedCount: 0,
    eventRiftCapacitySkippedCount: 0,
    eventTinyPlateCreatedCount: 0,
    eventCapacitySkippedCount: 0,
  };
}

export function resetDiagnostics(diagnostics: SimDiagnostics): void {
  diagnostics.gapCells = 0;
  diagnostics.overlapCells = 0;
  diagnostics.deletedOverlapSamples = 0;
  diagnostics.addedGapSamples = 0;
  diagnostics.addedYoungGapSamples = 0;
  diagnostics.addedDivergentBandSamples = 0;
  diagnostics.skippedCapacitySamples = 0;
  diagnostics.thinnedSamples = 0;
  diagnostics.resampleAddedSamples = 0;
  diagnostics.resampleSkippedCells = 0;
  diagnostics.deletedContinentalContContSamples = 0;
  diagnostics.deletedContinentalContOceanSamples = 0;
  diagnostics.deletedContinentalOtherSamples = 0;
  diagnostics.deletedOceanicOverlapSamples = 0;
  diagnostics.riftOceanizedGapSamples = 0;
  diagnostics.riftMarginOceanizedSamples = 0;
  diagnostics.riftOceanizedDivergentSamples = 0;
  diagnostics.riftOceanizedFallbackSamples = 0;
  diagnostics.addedContinentalGapSamples = 0;
  diagnostics.thinnedContinentalSamples = 0;
  diagnostics.thinnedOceanicSamples = 0;
  diagnostics.resampleAddedContinentalSamples = 0;
  diagnostics.resampleAddedOceanicSamples = 0;
  diagnostics.resampleAddedCrustMismatchSamples = 0;
  diagnostics.islandArcContinentalizedSamples = 0;
  diagnostics.protectedContinentalSamples = 0;
  diagnostics.majorityFilteredCells = 0;
  diagnostics.continentalThicknessTransferredKm = 0;
  diagnostics.continentalThicknessCapLostKm = 0;
  diagnostics.deletedContinentalContContThicknessKm = 0;
  diagnostics.thinnedContinentalThicknessKm = 0;
  diagnostics.addedContinentalGapThicknessKm = 0;
  diagnostics.resampleAddedContinentalThicknessKm = 0;
  diagnostics.islandArcContinentalizedThicknessKm = 0;
  diagnostics.arcThickeningContinentalKm = 0;
  diagnostics.continentalThicknessTransferredMergeKm = 0;
  diagnostics.continentalThicknessTransferredThinningKm = 0;
  diagnostics.continentalThicknessCapTruncationKm = 0;
  diagnostics.continentalThicknessTransferLossKm = 0;
  diagnostics.riftOceanizedThicknessKm = 0;
  diagnostics.resampleAddedOceanicOnContinentalFieldSamples = 0;
  diagnostics.continentalGapByBoundaryType.fill(0);
  diagnostics.continentalGapCategoryDetail.fill(0);
  diagnostics.continentalGapThicknessHistogram.fill(0);
  diagnostics.continentalGapPlatePairs.fill(0);
  diagnostics.gapClassCells.fill(0);
  diagnostics.gapClassSamples.fill(0);
  diagnostics.gapClassContinentalSamples.fill(0);
  diagnostics.gapClassContinentalThicknessKm.fill(0);
  diagnostics.diffusionVolumeDeltaKm3 = 0;
  diagnostics.hotspotVolcanicAddedKm = 0;
  diagnostics.arcVolcanicAddedKm = 0;
  diagnostics.maxVolcanicKm = 0;
  diagnostics.erosionLandCells = 0;
  diagnostics.erosionMaxDrainageAreaKm2 = 0;
  diagnostics.erosionErodedVolumeKm3 = 0;
  diagnostics.erosionDepositedVolumeKm3 = 0;
  diagnostics.erosionDepositedGrossVolumeKm3 = 0;
  diagnostics.sedimentConsolidatedVolumeKm3 = 0;
  diagnostics.sedimentConsolidationTransferredVolumeKm3 = 0;
  diagnostics.sedimentConsolidatedCells = 0;
  diagnostics.depositionOutflowVolumeKm3 = 0;
  diagnostics.erosionMaxDepthM = 0;
  diagnostics.erosionMouthCells = 0;
  diagnostics.maxSedimentKm = 0;
  diagnostics.erosionSampleErodedVolumeKm3 = 0;
  diagnostics.erosionSampleDepositedVolumeKm3 = 0;
  diagnostics.erosionSampleMeanErodedVolumeKm3 = 0;
  diagnostics.erosionSampleMeanDepositedVolumeKm3 = 0;
  diagnostics.erosionWritebackNoOwnerErodedVolumeKm3 = 0;
  diagnostics.erosionWritebackNoOwnerDepositedVolumeKm3 = 0;
  diagnostics.depositionBypassVolumeKm3 = 0;
  diagnostics.depositionBypassCells = 0;
  diagnostics.sedimentAccretedKm = 0;
  diagnostics.sedimentAccretionLostKm = 0;
  diagnostics.motionVelocityChangeLimitedCount = 0;
  diagnostics.motionSingularResistanceCount = 0;
  diagnostics.motionVelocityTargetCappedCount = 0;
  diagnostics.eventCollisionLockCount = 0;
  diagnostics.eventSlabBreakoffCount = 0;
  diagnostics.eventSmallPlateMergeCount = 0;
  diagnostics.eventSubductionInitiationCount = 0;
  diagnostics.eventMergeGuardSkippedCount = 0;
  diagnostics.eventCollisionGuardSkippedCount = 0;
  diagnostics.eventSmallPlateGuardSkippedCount = 0;
  diagnostics.eventRiftCount = 0;
  diagnostics.eventRiftCapacitySkippedCount = 0;
  diagnostics.eventTinyPlateCreatedCount = 0;
  diagnostics.eventCapacitySkippedCount = 0;
}
