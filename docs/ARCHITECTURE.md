# terrainsim シミュレーション中核のアーキテクチャ

M6以降を実装するエージェントが最初に読む文書。M4(火山・侵食)と
M5(力のつり合いによるプレート運動の自動変化と離散イベント)は実装済み。
M6(Worker化、フレーム保存、再生、チェックポイントと再計算、イベント
表示、再開と分岐、IndexedDB保存)は実装済みで、M7段階A(プロジェクト
ファイルの保存・読込、自動保存、履歴ファイル、書き出し)と
M7段階B(地殻の手描き、取り消し/やり直し、画像取り込み)と
M7段階C1(消しゴム・塗りつぶし・平滑化、再計算の進捗/キャンセル、
再取り込み用PNG書き出しの試行)と
M7段階C2(プレート手動指定・ロックと再生成・実行前検証・プリセット、
途中ステップ手描きの一筆1再計算)も実装済み。
対象は `src/core/sim/`(旧 `src/core/sim.ts`、M3完了後に動作を変えず分割)。
仕様の正は `docs/spec.md`(主に第3章データモデル、第5章プレート運動、
第6章地学プロセス、第10章非機能要件)、作業ルールの正は `AGENTS.md`。
本書は「どこに何があり、どの順で動き、何を壊してはいけないか」の地図である。

公開APIは従来どおり `src/core/sim.ts` から import する
(`createSimState`、`stepSimulation`、`SimState` などの型、境界・地殻・
隙間分類の定数、`DEFAULT_SIMULATION_CONFIG`、`crustDiffusionAlpha`、
`diffuseContinentalCrust`)。`src/core/sim.ts` は
`export * from './sim/index.ts'` の転送だけであり、実体は
`src/core/sim/index.ts` が再エクスポートする。UI・bench・テストの
import パスは変えないこと。

## モジュール一覧と責務

| ファイル             |     行数 | 責務                                                                                                                  | 主な公開関数(モジュール内)                                                                                           |
| -------------------- | -------: | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `sim/state.ts`       |     1004 | 定数、プロセス設定、型(`SimState`、プレート表、サンプル、フィールド、ワークバッファ)、状態生成、サンプル表の基本操作  | `createSimState`(確保・初期充填)、`addSample`、`deleteSample`、`transferContinentalThickness`                        |
| `sim/diagnostics.ts` |      298 | 診断カウンタの型・生成・ステップごとのリセット                                                                        | `createDiagnostics`、`resetDiagnostics`                                                                              |
| 0                    | `forces` | motion、forces                                                                                                        | `updatePlateMotion`                                                                                                  | 前ステップの境界セグメントから力・トルク・抵抗行列を計算し、omegaを目標へ緩和(α=0では凍結) |
| `sim/rotate.ts`      |       84 | プレート回転(仕様5.1)                                                                                                 | `updateRotationMatrices`、`rotatePlates`                                                                             |
| `sim/assign.ts`      |      316 | セル所属の更新、空間バケット、重なり・隙間の判定(仕様6.2)                                                             | `updateSampleCells`、`buildBuckets`、`assignCells`                                                                   |
| `sim/boundary.ts`    |      689 | 境界セグメント、v_n の計算とPCA平滑化、境界分類、多数決フィルタ(仕様5.3(a))                                           | `classifyBoundary`、`majorityFilter`、`finalizeBoundarySegments`、`recordBoundaryEdge`、`isConvergentPair`           |
| `sim/gaps.ts`        |      801 | 隙間セルの分類(穴と真の発散)と充填、リフト縁の薄化(仕様6.2/6.3)                                                       | `classifyGapCells`、`interpolateGapCrust`、`thinRiftMargins`、`fillGaps`                                             |
| `sim/converge.ts`    |      673 | 収束:重なり敗者の削除(沈み込み・大陸マージ)、弧・衝突の厚化(仕様6.4)                                                  | `deleteOverlapLosers`、`buildConvergenceDistance`、`converge`                                                        |
| `sim/resample.ts`    |      449 | サンプル密度の制御:過密セルの間引きと定期再配分(仕様6.2)                                                              | `thinCrowdedCells`、`densityTargetAliveCount`、`forceThinIfCapacityHigh`、`resample`                                 |
| `sim/fields.ts`      |      181 | ワールドフィールド更新:加齢、大陸地殻厚さの横方向拡散、アイソスタシー標高(仕様6.5/6.8)                                | `ageCrust`、`diffuseContinentalCrust`、`computeElevation`                                                            |
| `sim/volcano.ts`     |      232 | 火山・ホットスポット:ホットスポット生成/手動配置、ガウス重み付加、弧火山(収束距離場の150-300 km帯)、減衰(仕様6.7、M4) | `initializeHotspots`、`applyVolcano`                                                                                 |
| `sim/erosion.ts`     |      701 | 侵食・堆積:Priority-Flood受け手木と集水面積、陰解法(n=1)の削剥、河口堆積とサンプル書き戻し(仕様6.6、M4)               | `buildErosionFlowTree`、`applyErosion`                                                                               |
| `sim/forces.ts`      |          | 力のつり合い:スラブ引き・海嶺押し・衝突抵抗、トルク、抵抗行列、対称3x3ソルバ、沈み込みフラグ初期化(仕様5.2、M5)       | `computeForces`、`solveSymmetric3x3`、`initializeSubductionFlags`                                                    |
| `sim/motion.ts`      |          | omega更新:目標omegaへの緩和、速度上限・変化量制限(仕様5.2、M5)                                                        | `updatePlateMotion`                                                                                                  |
| `sim/events.ts`      |          | 離散イベント:衝突固着、スラブ切断、小プレート統合、沈み込み開始、大陸リフト、統合ガード(仕様5.4、M5)                  | `applyDiscreteEvents`、`mergePlatesCollision`、`mergeSmallPlate`、`splitPlateContinentalRift`、`effectivePlateCount` |
| `sim/checkpoint.ts`  |          | チェックポイント:ステップをまたぐ全状態の捕捉・復元・直列化・全状態ハッシュ(仕様7.3、M6段階B)                         | `captureCheckpoint`、`restoreCheckpoint`、`serializeCheckpoint`、`deserializeCheckpoint`、`hashSimState`             |
| `sim/index.ts`       |      216 | 1ステップの指揮、初期化の仕上げ、公開APIの再エクスポート                                                              | `createSimState`(公開版)、`stepSimulation`                                                                           |

行数は分割直後の値。`state.ts`、`boundary.ts`、`gaps.ts` は約600行の
目安を超えるが、いずれも仕様で割り当てられた責務(型とワークバッファの
定義、セグメント分類一式、隙間分類と充填一式)が一体であり、追加の
モジュールを作らずに分ける場所がないため、そのままにしている。

### 依存の向き(循環なし)

依存は一方向だけである。下層は上層を知らない。

```text
diagnostics            (依存なし)
climate                -> config/defaults (src/core/climate.ts、仕様6.6)
state                  -> diagnostics, climate, config/defaults, grid, perf, rng
rotate                 -> state
assign                 -> state
boundary               -> state
fields                 -> state, isostasy
converge               -> state, boundary
resample               -> state, assign
gaps                   -> state, boundary, resample
volcano                -> state, rng
erosion                -> state
forces                 -> state
motion                 -> state, forces
events                 -> state, forces
checkpoint             -> state, climate
index                  -> 上記すべて
```

判断に迷った関数の置き場所と理由:

- `addSample` / `deleteSample` / `transferContinentalThickness` は
  サンプル表そのものの操作で、assign・gaps・converge・resample の
  全てから使われるため、最下層の `state.ts` に置いた。converge に
  置くと resample・gaps と循環する。
- `thinCrowdedCells` / `densityTargetAliveCount` /
  `forceThinIfCapacityHigh` は密度制御なので `resample.ts`。
  `fillGaps` が容量確保のために呼ぶため gaps -> resample の向きになる。
- `ageCrust` はサンプルとフィールド両方の加齢なので `fields.ts`。
- `deleteOverlapLosers` は境界区間(profiler名 `boundary`)で呼ばれるが、
  処理は収束(沈み込み・マージ)なので `converge.ts`。
- `createSimState` は二段構え。`state.ts` 版が確保と初期充填を行い、
  `index.ts` の公開版が回転行列・境界分類・収束距離・標高の初期計算を
  続けて呼ぶ。state が rotate/boundary/converge/fields を import すると
  循環するためである。外部から呼ぶのは常に公開版だけ。

## 1ステップの処理順序

`stepSimulation`(`index.ts`)が指揮する。冒頭で診断カウンタを全て
リセットし、`step` と `timeMyr` を進めてから、次を順に実行する。
profiler区間名は `bench/run.ts` の区間別計測と対応する。

|  順 | profiler区間            | モジュール         | 関数                                               | 内容                                                                                                    |
| --: | ----------------------- | ------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
|   1 | `rotate`                | rotate             | `rotatePlates`                                     | 各プレートの累積回転Qを更新し、サンプルのワールド位置を求める                                           |
|   2 | `assign`                | assign             | `updateSampleCells`、`buildBuckets`、`assignCells` | 最近傍セルの更新、バケット構築、セル所有の判定(IDW重み多数決)。隙間・重なりセルを記録                   |
|   3 | `filter`                | boundary           | `majorityFilter`                                   | 孤立した小断片の所有を反転(`majorityFilterEnabled` のときだけ。大陸地殻は保持)                          |
|   4 | `boundary`              | boundary、converge | `classifyBoundary`、`deleteOverlapLosers`          | 境界セグメント生成・v_n平滑化・分類。続けて重なり敗者を削除(海洋は沈み込み、大陸-大陸はマージ+厚さ移転) |
|   5 | `diverge`               | gaps               | `thinRiftMargins`、`fillGaps`                      | リフト縁の薄化、隙間分類と充填(真の発散だけ新規地殻、それ以外は補間)                                    |
|   6 | `converge`              | converge           | `converge`                                         | 収束距離場から島弧・衝突帯の厚化を適用                                                                  |
|   7 | `volcano`               | volcano            | `applyVolcano`                                     | ホットスポット・弧火山の付加と火山体減衰(`volcanoEnabled` のときだけ。仕様6.7)                          |
|   8 | `age`                   | fields             | `ageCrust`                                         | 海洋地殻(サンプルとフィールド)に dt を加算。大陸は年齢0のまま                                           |
|   9 | `resample`              | resample           | `resample`                                         | `resampleIntervalSteps` ごと(既定10ステップ)にサンプル密度を再配分                                      |
|  10 | `diffuse`               | fields             | `diffuseContinentalCrust`                          | 大陸地殻の厚さを横方向に拡散(体積保存)                                                                  |
|  11 | `isostasy`              | fields             | `computeElevation`                                 | アイソスタシー基準標高+海溝沈降で標高を確定(遷移平滑化は2026-12-28廃止、棚を消すため)                                                  |
|  12 | `erosion`               | erosion            | `applyErosion`                                     | 流向木の構築、陰解法の削剥、河口への堆積配分と書き戻し(`erosionEnabled` のときだけ。仕様6.6)            |
|  13 | `elevationAfterErosion` | fields             | `computeElevation`                                 | 侵食後の厚さ・火山体・堆積物を反映して標高を再計算(侵食有効時のみ。コストはこの区間で計測)              |
|  14 | `events`                | events、boundary   | `classifyBoundary`、`applyDiscreteEvents`          | 境界再分類後に離散イベントを判定。全イベントOFF時は区間ごと省略(ゴールデン互換のため)                   |

仕様6.1との対応:力によるomega更新は `rotate` の直前(`forces` 区間)、
離散イベントはステップ末尾(`events` 区間)に配線済み。M4の火山(手順6)は
`converge` の後・`age` の前に、侵食(手順9)は `isostasy` の後に
配線済みで、侵食後にもう一度 `computeElevation` を呼ぶ
(`elevationAfterErosion` 区間。全面再計算のコストは bench で
この区間として測る)。堆積物の付加(仕様6.4、30%)は
`deleteOverlapLosers` の沈み込み削除直前に行う。追加位置は
上表の順序を崩さず、
新しい処理は原則として新しいモジュールにし、index の指揮に1行足す形を
守ること。既存モジュールへ処理を混ぜると依存が循環しやすい。

初期化(`createSimState` 公開版)は、状態確保の後
`updateRotationMatrices` -> `classifyBoundary` ->
`buildConvergenceDistance` -> `computeElevation` の順で表示用初期状態を
作る。初期分類はシミュレーションのステップではないので、累積開口量などの
診断には数えない。

## データ構造

全て型付き配列のSoA(項目ごとの配列)。オブジェクトの配列は使わない。
単位は長さkm(標高のみm)、時間Myr、速度km/Myr、角速度rad/Myr。
UI表示だけ cm/yr と °/Myr(1 cm/yr = 10 km/Myr)。座標は単位ベクトル
x=cos(lat)cos(lon)、y=cos(lat)sin(lon)、z=sin(lat)でz軸が北。
Three.js(y軸が上)への変換は描画層だけが行う。クォータニオンは
[x, y, z, w] の順。

### SimState

| フィールド             | 型                          | 意味                                                                         |
| ---------------------- | --------------------------- | ---------------------------------------------------------------------------- |
| `grid`                 | `SphereGrid`                | 正二十面体細分割グリッド(不変)。セル位置・隣接・面積                         |
| `config`               | `SimulationProcessConfig`   | プロセス設定。既定値は `src/config/defaults.ts` 由来、生成時に解決・検証済み |
| `timeMyr` / `step`     | number                      | 経過時間(Myr)とステップ数                                                    |
| `rng`                  | `Rng`                       | seed付きPRNG(`deriveSeed(seed, 'simulation')`)。`Math.random` 禁止           |
| `profiler`             | `Profiler`                  | 区間計測。無効化可能                                                         |
| `fields`               | `WorldFields`               | セルごとのワールドフィールド(下記)                                           |
| `plates`               | `PlateTable`                | プレート表(下記)                                                             |
| `samples`              | `CrustSamples`              | 地殻サンプルSoA(下記)                                                        |
| `work`                 | `SimWorkBuffers`            | 事前確保した作業用バッファ群(下記)                                           |
| `diagnostics`          | `SimDiagnostics`            | 直近1ステップの診断カウンタ(下記)                                            |
| `climate`              | `ClimateProvider`           | 気候プロバイダ(仕様6.6。M4は一様な `UniformClimate` のみ)                    |
| `subductionFlags`      | `Uint8Array`                | 順序対(沈み込む側 x 容量 + 上側)の沈み込みフラグ(M5)                         |
| `collisionAgeMyr` ほか | `Float32Array`/`Uint8Array` | 対ごとの衝突継続時間・固着判定時間・スラブ切断済み(M5)                       |
| `riftStagnationMyr`    | `Float32Array`              | プレートごとのリフト停滞タイマ(M5)                                           |
| `riftQualifiedPairs`   | `Uint8Array`                | リフト分割で生まれたプレート対。長さ条件なしでリフト資格を持つ(M5)           |
| `eventLog`             | `EventLog`                  | 容量固定のイベントログ(時刻・種別・位置・関与プレートID、M5)                 |
| `eventRng`             | `Rng`                       | イベント専用PRNG(`deriveSeed(seed, 'events')`、M5)                           |
| `sectionObserver`      | 関数 or null                | 区間終了時の観測フック(benchの体積収支用。通常null、挙動に影響なし)          |
| `hotspots`             | `HotspotTable`              | ホットスポット(マントル静止系の単位ベクトルと強度、仕様6.7)                  |

### PlateTable(プレートごと、容量 = `capacity`、既定128)

配列は容量分を確保し、`count` は割り当て済みスロット数(IDは再利用しない)、
`activeCount` は現在の有効プレート数、`active`(Uint8)はスロットごとの
有効フラグ。統合で消えたスロットは `active=0` になる。
`id`(Uint16)、`quaternion`(Float64、4/スロット、ローカル->ワールドの累積回転)、
`omega`(Float64、3/スロット、現在の角速度 rad/Myr、ワールド座標)、
`omega0`(Float64、3/スロット、初期角速度。α<1の目標omegaの基準)、
`velocityLocked`(Uint8、速度固定プレート)、
`rotationMatrix`(Float64、9/スロット、行優先の回転行列、作業用派生値)。

### CrustSamples(サンプルごと、容量 = セル数 x `sampleCapacityFactor`)

`local` / `world`(Float32、3個/サンプル、単位ベクトル。world = Q・local)、
`plate`(Uint16)、`crustType`(Uint8、0=海洋 `CRUST_OCEANIC`、
1=大陸 `CRUST_CONTINENTAL`)、`thickness`(Float32、km)、
`age`(Float32、Myr。大陸は0)、`volcanic`(Float32、km。M4で使用)、
`sediment`(Float32、km。M4で使用)、`originTimeMyr`(Float32、生成時刻)、
`cell`(Int32、所有セル。次回最近傍探索のヒントを兼ねる)、
`alive`(Uint8)、`aliveList` / `aliveIndex`(Int32、生存サンプルの
コンパクトなリストと逆引き。削除はswap-remove)、
`freeList` / `freeCount`(空きスロットの再利用)。
`aliveCount` が生存数。密度上限はセルあたり約1.25
(`sampleDensityTarget`)で、容量に迫ると強制間引きが働く。
サンプルの所属プレートが変わる経路(衝突固着・小プレート統合・
大陸リフト)は `sim/events.ts` の `reassignSamplePlate` に集約し、
`local = Q[新プレート]^-1 * world` と変換して world を不変に保つ
(M6診断で未変換による瞬間移動が見つかり修正)。新規スロットの
`quaternion` と `rotationMatrix` は単位で初期化する。

### WorldFields(セルごと)

`elevation`(Float32、m)、`plateId`(Uint16)、`crustType`(Uint8)、
`thickness`(Float32、km)、`age`(Float32、Myr)、`volcanic`(Float32、km)、
`sediment`(Float32、km)、`boundaryType`(Uint8、0=内部
`BOUNDARY_INTERIOR`、1=収束、2=発散、3=すれ違い)。
フィールドは表示と次ステップの判定に使う「セルの代表値」で、正の状態は
サンプル側にある。assign がサンプルからフィールドを毎ステップ再構成する。

### SimWorkBuffers

ステップ中の確保を避けるため全て生成時に確保し再利用する。主な群:
バケット(`bucketCounts`/`bucketOffsets`/`bucketCursor`/`bucketEntries`)、
セル判定(`cellKind` は `CELL_ASSIGNED`/`CELL_GAP`/`CELL_OVERLAP`、
`cellSample`、`gapCells`/`overlapCells` とその数、収束ペア記録、
候補スクラッチと世代スタンプ)、隙間分類(`gapClass` は
`GAP_CLASS_*`、向かい合うプレートA/B、v_n、リフト連結成分サイズ、
最近傍確定セル、プレート別スクラッチ)、境界セグメント
(両端セル・プレート・種別・生v_n・平滑化v_n・速度差、セグメント用
バケット、BFS用キューと世代スタンプ、隣接、中点、法線、沈み込む側/
上側プレート、発散連結成分サイズ、`segmentCount`)、収束距離
(`boundaryDistanceKm`、`nearestConvergentSegment`、候補4件/セル、
厚化デルタとその種別・上側プレート)、標高(`elevationBase`)、多数決フィルタ(連結成分と反転対象)、
再配分スクラッチ(`resampleSums` など)、拡散デルタ
(`diffusionDeltaKm`)。侵食(`flowReceiver` 受け手、`flowOrder` 下流先行の
処理順と `flowOrderCount`、`flowDistanceKm` 受け手までの弦長×R、
`filledElevationM`、`drainageAreaKm2`、`flowHeapCells` 二分ヒープ、
`flowVisitedStamp`/`flowGeneration`、陰解法の `erosionElevationStarM` /
`erosionDepthM`、堆積フラックス `erosionSedimentFluxKm3`、堆積デルタ
`depositionDeltaKm`、河口集約とBFSスクラッチ
`depositionSourceVolumeKm3`/`depositionSources`/`depositionQueue`/
`depositionDistanceKm`/`depositionVisitedStamp`/`depositionGeneration`)。
弧火山デルタ(`arcVolcanicDeltaKm`/`arcVolcanicUpperPlate`)。力・運動
(`plateTorqueDrive`、`plateResistance` 上三角、`plateOmegaEq`、
`plateOmegaTarget`、`plateForceByType`/`plateTorqueByType` は
プレートx力種別x軸、平滑化セグメント法線 `segmentSmoothedNormal`)。
イベント(対ごとの平均v_n集計、プレート面積・セル数・境界セル数、
接触数行列)。世代スタンプ方式のバッファは、値の初期化の
代わりに世代番号の一致で有効判定する。新しい作業領域が要る場合は
ここに足し、`createSimState` で確保すること。ステップ中に
`new` しない。

### 設定

暫定値・係数は全て `src/config/defaults.ts` に集約し、コードに
マジックナンバーを書かない。較正の理由は defaults.ts のコメントにある
(例:`INTEGRITY_MAX_LANDMASS_FRACTION = 0.1`。0.20は面積再均衡が破綻する
ため不採用)。`SimulationProcessConfig` はその解決済みコピーで、
`createSimState` の部分指定で上書きできる。

## 守るべき不変条件

1. 動作の同一性:`tests/sim.golden.test.ts` のハッシュ(n=5、シード1-3、
   continentIntegrity 0と既定、各50ステップ)が一致し続けること。
   一致しない場合はハッシュを更新せず、原因を調べて直す。M4では
   火山・侵食を両方OFFにしたときこのハッシュと一致することを
   守る。ONの挙動は `tests/sim.golden-m4.test.ts` の別ハッシュで
   固定する(既存のOFFハッシュは更新しない)。M5以降の同一性条件は
   α=0かつ全イベントOFFで、両ゴールデンテストがその設定を固定する。
2. 性能(仕様10.3):ステップ中のメモリ確保禁止、O(N^2)近傍探索禁止
   (プレート数PとのO(N・P)は可)、ホットループで sin/cos/acos 禁止、
   距離比較は内積か弦長の2乗、クォータニオン・行列演算で小さな
   オブジェクトを作らない。`src/core` はDOM非依存(Nodeでテストと
   ベンチが回る)。
3. 乱数は seed付きPRNGのみ。モジュールごとに
   `deriveSeed(seed, 名前)` でサブシードを作る。
4. 大陸地殻は沈み込まない。海洋-大陸では海洋側が削除され、
   大陸-大陸ではマージして厚さの一部を移転する
   (`continentalThicknessTransferFraction`、上限 `maxThicknessKm`)。
   大陸の年齢は常に0。
5. 新規地殻は真の発散でのみ生まれる。隙間分類で、単一プレート内の
   密度ホール(`GAP_CLASS_HOLE`)と収束・すれ違い境界の隙間
   (`GAP_CLASS_BOUNDARY_INTERPOLATION`)は補間で埋め、新規生成に
   数えない。真の発散は海洋(`GAP_CLASS_TRUE_DIVERGENCE_OCEANIC`)と
   大陸リフト(`GAP_CLASS_TRUE_DIVERGENCE_RIFT`)の2種。
6. リフトの海洋化には発散境界の長さ条件
   (`riftMinDivergentBoundaryLengthKm`、既定3000km)が付く。M5段階(4)の
   比較でも外すと陸地がほぼ半減したため条件は残し、リフト分割で
   生まれた境界(`riftQualifiedPairs`)だけが条件を迂回する。
7. 診断カウンタはステップ冒頭で全てリセットされ、直近1ステップ分だけを
   表す。累積が要る場合は呼び出し側(bench/diagnose.ts)で積算する。
8. 依存の向きは上記のDAGを守る。下層モジュールが上層を import しない。
   共有の基本操作は state、共有の判定は boundary のように、置き場所は
   呼び出し関係から決める。
9. 侵食と拡散の役割分担(M4):斜面拡散は実装しない(仕様6.6、係数既定0)。
   既存の大陸地殻拡散(`diffuseContinentalCrust`)は衝突移転の厚さノイズを
   抑える同一プレート内の体積保存的な横方向平滑化であり、流域とは無関係。
   侵食は流向木に沿う陸から海への質量移動で、収支は
   削剥 = 堆積(純 = 総堆積 − 固結) + 固結 + 遠洋流出
   (診断カウンタで1%以内。M4最終修正)。堆積の収容容量は海面までの容量と
   堆積物厚さ上限6 kmの小さい方で、標高寄与300 m/km
   (`SEDIMENT_ELEVATION_M_PER_KM`)を6.8の合成と共有する。容量超過分は
   河口から1000 km以内の海セルへ容量比でバイパスし、残りは遠洋流出として
   捨てる(旧来の全海洋への配分は毎ステップ全セルの約8割に届いていた)。
   海面より上のセルの堆積物は毎ステップ固結する:大陸は厚さへ(上限70 km)、
   海洋は厚さ7 kmまで、超過分は隣接海セルへ、渡す先がなければ固結厚さへ。
   assign・隙間補間・再配分補間の volcanic/sediment IDW は地殻種別を
   一致させる(海洋サンプルの海底堆積物が大陸セルへ混入するのが厚い大陸
   堆積物の主因だった実測による)。削剥は堆積物層を先に削り、次に大陸は
   厚さ(下限20 km)、海洋陸セルは火山体(下限0)を削る。詳細は
   erosion.ts のコメント。
10. 既知の未達・保留:plateIdの分断(最大成分以外の断片)はM5後も残り、
    シードによっては1000 Myrで10%を超える。大陸体積は長期的に増える
    傾向があり、区間別収支は `bench/m5-volume-balance.ts` で測る。
    棚の最小厚さなど spec との小さな逸脱は defaults.ts のコメントに
    理由がある。
11. 衝突固着の接触長下限(`collisionLockMinContactKm`、既定1000 km、
    M6で2026-12-26に有効化):大陸-大陸収束セグメント数×平均間隔×半径が
    下限未満の間、固着タイマーは進まず0にリセットされる。0/1000/2000/
    3000 kmの比較(診断5ラン320ステップ、基準配置300ステップ、超大陸
    10シード1000 Myr)で、0 kmでは診断固着15回中7回が1000 km以下
    (最小112 km)の短接触固着であり、基準配置は早期の短接触固着で
    8→3プレートに崩壊した。1000 kmでは短接触固着が消え(固着8回、
    最小1674 km)、診断の最終プレート数は平均7.2→8.8、基準配置は
    固着1回・8→6プレートに解消する(2000/3000 kmは基準配置で同一、
    3000 kmは固着を抑えすぎる)。代償として超大陸サイクル(初期集合を
    除く集合→分裂)は1/10→0/10になる。唯一集合していたシードが
    集合しなくなるためであり、短接触固着の抑制と集合の促進は
    トレードオフである。陸地減少と海面クランプはどの値でも残り、
    この下限はその対策ではない。0に戻すと従来挙動になる。

## 時間管理と再生(M6段階A/B/C)

計算と再生は分離されている(仕様7.1/7.4)。シミュレーション状態は
計算Workerだけが持ち、メインスレッドは表示用フレーム列と描画用
バッファだけを持つ。

| ファイル                          | 責務                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/worker/protocol.ts`          | 判別可能ユニオンのメッセージ型(仕様10.4)。命令は `init` / `run` / `pause` / `cancel` / `edit` / `seek` / `cancelSeek` / `exportState` / `cancelExport` / `loadCheckpoint` / `resumeFrom` / `loadHistory` / `exportCheckpoints`、イベントは `ready` / `metadata` / `progress` / `frameReady` / `seekFrame` / `seekProgress` / `seekCancelled` / `exportProgress` / `exportReady` / `exportCancelled` / `editApplied` / `eventLog` / `historyReplaced` / `checkpointReady` / `checkpointsExported` / `error`。`seek` は未保存ステップの再計算(進捗・キャンセル付き)、`resumeFrom` は途中からの再開、`loadHistory` は履歴全体(チェックポイント列+編集ログ)の復元(段階C) |
| `src/worker/engine.ts`            | Workerの中核。グリッド生成・初期状態生成・`createSimState`・ステップ実行を所有し、短いチャンクごとにメッセージループへ譲るので、`pause` / `cancel` / `edit` はステップ境界で受け付けられる。転送手段に依存しないため、テストが直接駆動して直接実行との完全一致を検証できる                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/worker/simulation.worker.ts` | Workerエントリ。エンジンを `postMessage` に配線し、フレームのバッファは transferable で渡す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `src/playback/frame.ts`           | フレーム形式、捕捉、メモリ予算と間隔決定、メインスレッド側の `FrameStore`、表示バッファへのデコード                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/playback/checkpoint.ts`      | チェックポイント保持:サイズ見積もり、予算(既定200 MB)に収まる間隔決定(50→100→…)、Worker側の `CheckpointStore`(予算超過時は間引き)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `src/playback/clock.ts`           | 再生位置の純粋な計算(速度、逆再生、計算先端での待機、ループ/停止)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `src/ui/PlaybackBar.tsx`          | 再生バー(再生/一時停止、方向、速度プリセットと対数スライダー、時間スライダーと数値シーク、フレーム送り、ループ、計算進捗と一時停止/キャンセル)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `src/ui/App.tsx`                  | Workerの所有、フレーム列の保持、再生クロック(rAF、表示更新は約30fpsに間引き)、設定変更の `edit` 送信、履歴スナップショット/分岐/IndexedDB保存のUI(段階C)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/playback/history.ts`         | 履歴スナップショット型(フレーム列・チェックポイント列・編集ログ・イベントログ・設定)。分岐と永続化の単位(段階C)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `src/io/history.ts`               | IndexedDBへの履歴保存・復元・削除。形式バージョン付き、保存前に間引き、復元前に全検証し、容量不足・破損はエラー表示で実行中状態を壊さない(段階C)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### フレーム形式(仕様7.2)

1セル4バイト:標高 `Int16`(m、丸めとクランプ)、プレート添字
`Uint8`(フレームごとの対応表 `plateIds` で plateId へ変換、最大255枚)、
地殻タイプと境界タイプを詰めた `Uint8`(bit0=地殻、bit1-2=境界)。
加えてフレームごとに海面の高さ(m)と、対応表に並ぶ各プレートの
ω・Q・力の種別別ベクトル(Float32)を保存し、速度矢印と力の矢印を
過去フレームでも表示できる。地殻厚さ・年齢・火山体・堆積物は
フレームに保存されないため、それらのレイヤーは段階Aでは表示できない。

メモリ予算は既定400 MB(`PLAYBACK_DEFAULTS.frameMemoryBudgetBytes`、
UIで変更可)。Workerは開始時に、最大プレート数で見積もった履歴が
予算に収まる最小の2の冪の保存間隔(1、2、4、…)を選ぶ
(n=7・500 Myrでは1ステップ、n=8では4ステップ)。最終ステップの
フレームは間隔によらず常に保存する。メインスレッドの `FrameStore`
も実バイト数を監視し、予算を超えたら保持フレームを1つおきに
間引いて(先頭と最新は残す)、Workerへ新しい保存間隔を `edit` で
通知する。

### 再生

1倍=10 Myr/秒、速度は0.1〜50倍(プリセットと対数スライダー)。
再生位置は実時間で進み、表示は保持フレーム列から読むだけである。
フレーム間では標高だけを線形補間し、プレート・地殻・境界・海面は
直前フレームの値を使う。順再生が計算済み先端に追いついたら
「計算待ち」で止まり、新しいフレームが届くと自動で再開する。
再生の一時停止は計算を止めない。計算の一時停止/キャンセルは
再生バーから別に操作でき、キャンセル後も保持フレームは再生でき、
計算はそのステップから再開できる。設定変更(α、イベントON/OFF、
海面モード、火山・侵食、ホットスポット)は `edit` でWorkerへ送られ、
次に計算されるステップから反映される。保存済みフレームは変わらない。
適用された編集はステップ番号つきで編集ログに記録される(段階C)。

Worker化で結果は変わらないこと:`tests/worker-engine.test.ts` が
Worker経由と直接実行の最終状態ハッシュと最終フレームの完全一致を
検証し、既存ゴールデンハッシュ13件も不変である。

### チェックポイントと再計算(仕様7.3、M6段階B)

Workerはステップ0・`checkpointIntervalSteps`(既定50)ごと・最終ステップで
全状態チェックポイントを捕捉し、予算
`PLAYBACK_DEFAULTS.checkpointMemoryBudgetBytes`(既定200 MB)内に保持する。
開始時に1件のサイズを見積もり、保持列が予算を超えるなら間隔を2倍ずつ
広げる(50→100→200…)。実バイトが見積もりを超えた場合も
`CheckpointStore` が保持列を1つおきに間引いて予算を守る(先頭と最新は残す)。
捕捉のたびに直列化コピーを `checkpointReady` でメインスレッドへ転送し、
メインは分岐・永続化用に全件保持する(段階C)。保持列そのものはWorker側に
あるため、予算の対象はWorker側の列で、メイン側のコピー列は別枠。

`seek(timeMyr)` は、計算済みステップのフレームを返す。未保存ステップは
直近の保持チェックポイントを別途のスクラッチ状態へ復元して前進計算する
ので、メインの計算状態は壊れない。1ステップ送り(+1/-1ボタン)はこの
経路を使い、連続する前進ではスクラッチ状態を再利用する(1回1ステップ)。
再計算は編集ログ(下記)を区間内で再適用するため、途中で編集した実行も
正確に再現する(段階C)。未計算ステップへの `seek` はエラーになる。
再計算はチャンク実行で `seekProgress` を出し、`cancelSeek` で止められる。
`loadCheckpoint(buffer)` はメインの計算状態を置き換え、それより後の
チェックポイントを捨て、`ready` を返してメイン側のフレーム履歴を
そのステップから作り直させる。

直列化形式:マジック `TSIMCKPT` + ヘッダ長 + JSONヘッダ(スカラ・設定・
乱数状態・各配列の長さ)+ 8バイト境界に整列した型付き配列列。
`hashSimState` はヘッダと全配列区間に対するFNV-1a 64bitで、
途中再開と通し実行の完全一致の判定に使う(仕様7.8b)。

### 編集ログ・イベント・再開と分岐・保存(仕様7.6/7.7、M6段階C)

編集ログ:Workerが適用した全ての `edit`(プロセス設定=α・τ・海面モード・
イベントON/OFF・火山/侵食・K・ホットスポット、プレートω、フレーム間隔)を、
適用ステップ番号つきで記録し `editApplied` でメインへ返す。編集は
「そのステップから次ステップへの遷移」から効く。再計算・再開・履歴復元は
スクラッチ/メイン状態が編集ステップに到達するたびに同じ `applyEdit` で
再適用するので、途中編集した実行も通し実行とハッシュ一致する
(`tests/worker-stage-c.test.ts`)。ホットスポット再生成の要否は初期設定と
ログから「そのステップ直前のプロセス設定」を復元して判定する。

イベント表示:離散イベント(固着・スラブ切断・小統合・沈み込み開始・
大陸リフト)を `eventLog` 差分でメインへ送り、時間スライダー上に種別色の
目印を出す。クリックでその時刻へシークし、カメラ(3D)または地図中心(2D)を
発生地点へ移動する。

再開と分岐:「ここから再開」は確認のうえ `resumeFrom(step)` で以降の
チェックポイント・イベント・フレームを破棄し、再計算した状態から続ける。
編集ログのそのステップ以降は未適用の未来として残り、再び前進すると
再適用される(再開+再計算で編集済み実行を再現)。新規編集を入れると
その未来は切り捨てられる。「分岐して保存」は現在の履歴をIndexedDBへ
退避して(下記メモリ)現在位置から再開する。分岐は互いに独立で、切り替えは
現在の履歴を同様に退避してから対象を読み込み、`loadHistory`
(チェックポイント列+編集ログを渡し、先端まで再計算)で行う
(仕様7.8e)。分岐した履歴は別のシード系列(branchId)を使うという仕様7.7の
記述は、乱数列がチェックポイントに保存され編集で分岐するため、追加の
シード系列なしで再現性を満たす形で実装した。

履歴メモリ(M6-C仕上げ):保持分はアクティブ履歴のフレーム列
(予算400 MB)とWorkerのチェックポイント列(予算200 MB)のみで、合計上限は
`PLAYBACK_DEFAULTS.historyMemoryBudgetBytes`(600 MB)。メイン側は
チェックポイントのコピーを常時保持しない(`checkpointReady` はメタデータ
のみ。分岐・保存時に `exportCheckpoints` で、保持分と合わせて上限に収まる
よう間引いた列を一時的に受け取り、IndexedDBへ書いて解放する)。
非表示の分岐はIndexedDBに置き、メモリには要約だけ残すので、分岐が
何本あっても保持メモリは増えない。退避した分岐は保存予算まで間引かれる
(フレーム間隔が広がる。チェックポイント間引きは再計算+編集ログ再適用で
結果不変)。実測は `bench/m6-history-memory.ts`。

保存:IndexedDB(`src/io/history.ts`、形式 `tectosim-history` バージョン1)に
履歴スナップショットを保存・復元・削除する。保存内容はフレーム列と
チェックポイント列の両方で、各々保存予算
(`PLAYBACK_DEFAULTS.historyFrameStorageBudgetBytes` /
`historyCheckpointStorageBudgetBytes`、各128 MB)まで間引く。根拠は
`bench/m6-persistence.ts` の実測(段階Cレポート):フレームだけでは計算を
再開できず、チェックポイントだけでは再生履歴が失われる(500ステップ再計算は
n=7で分単位)。復元時は形式・バージョン・配列・チェックポイント内容を
全て検証してから適用し、容量不足・破損はエラー表示にして実行中の状態を
壊さない。再読み込み後の続きの計算は中断なしの実行と一致する。

#### ステップをまたぐ状態の一覧(保存するもの)

結果に影響するものは全て保存する。監査の詳細は
`src/core/sim/checkpoint.ts` 冒頭のコメントが正。

- ステップ・時刻、解決済み設定全体、海面の高さと陸地目標割合。
- 乱数列2本(メインとホットスポット用。内部状態とガウス予備値)。
- プレート表:割り当て済みスロット全て(無効化済み含む。IDは再利用
  されない)。Q・ω・ω0・速度固定フラグ・回転行列・ID・有効フラグと
  個数。力の作業配列(駆動/抵抗トルク、ω_eq、種別別力/トルク、目標ω。
  フレームの矢印と固着統合の抵抗に使う)。
- 生存サンプル全てを `aliveList` の順序で(反復順序が結果に影響する)、
  `aliveList` と `freeList` の列そのもの(スロット再利用順序)。
  死んだスロットは保存しない(`addSample` が全フィールドを上書きする)。
- ワールドフィールド全て(ステップ冒頭の力計算が前ステップ最終
  フィールドを読む。イベントが最後のassign後に plateId を書き換える)。
- ホットスポットと事前計算済み付加量・近傍フラグ(初期化時のみ書かれる)。
- 沈み込みフラグ、衝突固着タイマーと必要継続時間、スラブ切断済み
  フラグ、リフト停滞タイマー、リフト資格ペア、イベントログ
  (個数・あふれフラグ・全エントリ)。
- 前ステップの境界セグメント(力計算が再分類前に読む)。下記の古い値が
  参照しうる範囲まで、セグメント末尾(kind/上盤/v_n/中点)を延長して保存。
- 収束距離バッファ一式を古い値ごと保存する(既知の不具合を直さず状態と
  して保存する):BFSキューは重複と容量あふれで一部のスタンプ済みセルが
  キューから落ち、そのセルは前ステップの収束デルタ/種別/上盤と候補集合を
  引き継いで読まれる。デルタ/種別/上盤/候補/候補距離は全セル分、
  距離/最近傍セグメント/親はスタンプ済みセル分と、世代カウンタと
  スタンプ済みセル列を保存する。
- セグメント隣接表を疎に保存する(件数>0の添字のみ。セグメント数より
  後ろに残る古いエントリも含む)。隙間縁セグメントの部分確定
  (`finalizeBoundarySegments(state, fromSegment>0)`)が、前回の全面確定で
  書かれた隣接表をそのまま歩いて v_n を平滑化するため、隣接表も
  ステップをまたぐ状態である(M6段階Bのスモークで発見)。

保存しないもの(毎ステップ、読まれる前に全面上書きされるスクラッチ):
バケット、assign候補、セル種別/サンプル対応、隙間・重なりリスト、
多数決フィルタの成分、隙間分類、セグメントのバケット/BFS/キュー/距離、
標高の基礎/平滑化、再配分の集計、拡散デルタ、弧火山デルタ、侵食の
流れ/堆積/書き戻しバッファ、イベントのペア/プレート集計、海面
ヒストグラム、収束以外の世代スタンプ対(使うたびに世代を進めるので、
カウンタとスタンプを一緒に0へ戻すのと等価)。復元時はこれらを全て
0で埋めてから保存値を書く。診断カウンタは毎ステップリセットされる
表示専用、プロファイラは結果に影響しない。グリッドは不変で共有し、
気候は保存した設定から再構築、`cellAreaKm2` はグリッド面積と半径から
再計算する。

実測(2026-12-26、`bench/m6-checkpoint.ts`):チェックポイント1件は
n=5で約1.9 MB、n=6で約6.6 MB、n=7で約25 MB。500ステップ・予算200 MB
では n=5/n=6 は間隔50(11件、約21/73 MB)、n=7 は間隔100に広がり
6件で約152 MBに収まる。途中再開は n=5(seed3、260ステップ、再開点
0/1/7/50/51/100/137/200/259、固着・小プレート統合・リフトを含む区間)と
n=7(seed2、160ステップ、再開点50/100)で通し実行と全状態ハッシュが
一致した(`tests/sim.checkpoint.test.ts`、`tests/worker-checkpoint.test.ts`)。

## 入出力(M7段階A)

プロジェクトファイル `.tectosim.json`(仕様9.2)は設定と編集ログだけで
実行を再現する正本で、履歴スナップショット(フレーム+チェックポイント)
とは別物である。重なりは再利用で解消した:編集ログはWorkerの
ステップ番号つきログそのままを保存し、読込時は `init` に渡して
計算前進に合わせて同じ `applyEdit` 経路で再適用する(seek/再開/
loadHistoryの再計算と同一機構)。履歴ファイル `.tectohist` は
M6-Cのスナップショット間引き(`snapshotToRecord`)と検証
(`recordToSnapshot`)をそのまま使い、zip内に manifest.json
(プロジェクト+スナップショットメタデータ+フレームのプレート表)、
frames/_.bin(標高Int16+プレート添字+詰めた種別)、
checkpoints/_.bin(直列化チェックポイントそのまま)を持つ。

| ファイル                         | 責務                                                                                                                                                        |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/config/types.ts`            | プロジェクト形式の型。未知フィールド保持のため全て `JsonRecord` 拡張                                                                                        |
| `src/config/validate.ts`         | 検証:未知フィールド保持、範囲外クランプ/型違い既定値+JSONパス警告、欠落は既定値補完。致命的エラーは非オブジェクト・format違い・schemaVersion不正/未来版のみ |
| `src/config/migrations/index.ts` | schemaVersion移行。現行2、版1(仕様9.2の例の形:continents/countRange/sigma/speedRangeCmYr、editLog {timeMyr,type,content})から変換                           |
| `src/config/project-schema.ts`   | JSON Schema(draft 2020-12)。外部ツール向けで、アプリ内検証は上記自前実装(クランプ/保持の意味論のため)                                                       |
| `src/io/project.ts`              | 構築・直列化・解析・ランタイム設定抽出、layersのdeflate+base64符号化(fflate)。構築は読込済みプロジェクトを土台に既知フィールドだけ上書きし未知を保持        |
| `src/io/autosave.ts`             | 自動保存:編集後2秒デバウンス、直近10版。履歴DBとは別DB(`tectosim-autosave`)で版管理と間引きを分離                                                           |
| `src/io/historyFile.ts`          | `.tectohist` zip書き出し・読込(fflate非同期zip/unzip)。読込は全検証後にのみ適用                                                                             |
| `src/io/export.ts`               | 書き出し符号化:16bit PNG(自前エンコーダ)、RAW、カラー画像、GLB/OBJ、セルCSV/JSON、プレート情報JSON。全てチャンク実行+進捗+中止でUI操作可能を保つ            |
| `src/io/download.ts`             | ダウンロードとFile System Access API上書き保存                                                                                                              |

書き出しは再生位置の任意ステップが対象。フレームにない厚さ・年齢・
火山体・堆積物は、Workerが `exportState` で直近チェックポイントから
編集ログ再適用つきで再計算した全フィールド(`ExportSnapshot`)を
転送して得る(seekと同じスクラッチ再計算で、メイン計算は壊れない。
書き出しステップ自体への編集は含めず、そのステップのフレームと
一致させる)。グリッド→画像は仕様9.4どおり近傍3セルの逆距離加重
(冪4。n=7・4096×2048実測で16bit PNG往復誤差は滑らかな地形で
最大0.15 m、生成初期地形で最大3.3 m、目標50 m以内)。カラー画像の
色と図法逆変換は2D地図(`render/map2d.ts`)と共有する。GLB/OBJは
頂点数=セル数、単位球・y上向き(内部座標の (x,z,-y))、標高変位と
頂点色つき。

`layers` にはステップ0フレームから初期標高(Int16)・初期プレートID
(Uint16)・初期地殻タイプ(Uint8)を deflate+base64 で入れる。
読込→無計算保存では editLog(未知種別含む)・layers(カスタム含む)・
地殻モードをそのまま保持する。密度上書きと非uniform気候は
保持+警告で未適用。動画と時系列画像セットはM7-A対象外(仕様9.4)。

## 手描き・取り消し/やり直し・画像取り込み(M7段階B)

地殻編集はワールドグリッドではなく**サンプル**に反映する
(`src/core/sim/edit.ts`)。グリッドは毎ステップ assign で作り直される
ため、フィールドだけ塗っても消える。サンプルはプレートに属して
移動するので、塗った地形は残り、プレートと一緒に動く。標高から
地殻への変換は仕様4.3どおり(標高 > -1000 m で大陸・厚さは
アイソスタシー逆算 20–70 km、以下で海洋・厚さ7 km・年齢は深度から
逆算)。ブラシは測地半径+コサイン減衰、強さで目標標高へブレンドし
火山体・堆積物も同率で消す。地殻タイプブラシと陸海マスクは
大陸+500 m / 海洋-4000 m を目標にする。編集後は assign・境界分類・
収束距離・標高・力を再計算してフィールドを更新し、陸地目標
(`targetLandFraction`)を編集後の陸地割合に合わせ直す(開始時も
途中も。旧目標のままだと海面が±500 mクランプまで動いて塗装を
打ち消すため)。

編集ログの地殻編集(`kind: 'crust'`、ブラシは中心・半径・強さ・
目標、画像はセル値レイヤー deflate+base64)は、ステップ S の
**状態の一部**である(フレーム・チェックポイント S に含まれる)。
プロセス編集は S→S+1 遷移に効く点が異なる。再計算では S 到達時に
適用し、同じ S で地殻編集より前に記録されたプロセス編集も
到達時に適用する。途中ステップの編集はそれ以降のチェックポイント・
フレーム・編集ログ未来分を破棄する。取り消し/やり直しは地殻編集
グループ(同一 strokeId のブラシ一筆、または画像取り込み1回)単位で、
ログから外して再計算する方式のため、状態コピーを保持せず
600 MB予算(フレーム400+チェックポイント200)を消費しない。
深さは直近100グループ、やり直しスタックは100グループ/16 MB上限。
プロセス編集が最上位にあると取り消しは不可(黙って捨てない)。

layers と生成パラメータの優先:地殻モード `manual` で使える
`initialElevationM`(なければ `initialCrustType`)レイヤーがあれば
初期地殻はレイヤーが正で、パラメータはプレート・運動を供給する。
`auto` ではパラメータが正で layers は保存スナップショットとして
保持のみ(適用すると Int16 丸めで保存→読込→実行のハッシュが
変わる)。ステップ0の塗装は編集ログが正で、manual では layers を
塗装前ベースのままにする(二重適用防止)。auto ではステップ0塗装後に
スナップショットを更新する。

画像取り込み(`src/io/importImage.ts`、仕様9.5):正距円筒2:1必須。
16/8bit PNG(自前デコーダ、非インターレース)、JPEG等はブラウザ
経由(8bit)、RAW Int16/Float32。線形変換(既定 -11000–9000 m)か
陸海マスクしきい値。セル中心で双線形サンプリングし経度は巻き戻す。
保存値は絶対標高(編集ステップの海面を加算)。生成地形の16bit PNG
書き出し→取り込み誤差(n=7、4096×2048、生成初期地形seed 1)は
画像自体で最大3.75 m、サンプル適用後は最大1839.5 m・平均12.3 m・
50 m超2618/163842セル(2026-12-28の遷移平滑化廃止後の再実測。
廃止前は最大2174.2 m・平均50.8 m・15887セルで、海岸セルの
平滑化済み標高を基底標高として取り込み再度平滑化される二重適用が
主因だった)。滑らかな地形(地殻遷移なし)では最大0.5 m未満。
プレート手動指定は段階C2。

## 残りの道具・再計算の進捗/キャンセル・再取り込みPNG(M7段階C1)

消しゴム・塗りつぶし・平滑化(仕様4.3、`src/core/sim/edit.ts`)は
ブラシと同じくサンプルへ反映し、編集ログ種別 `eraser` / `fill` /
`smooth` として記録されるので、再計算・再開・分岐・保存→読込で
再現する。意味論はSimejiのC1決定どおり:消しゴムは海洋(未塗装の
状態)へ戻す(塗る前に戻すのは取り消しの役割)。塗りつぶしは
クリック点と連結した同じ地殻タイプのセル領域(隣接グラフ上の
連結成分)を塗る。平滑化は各サンプルの表面標高を、そのセルと
隣接セルのフィールド標高平均へ強さ×コサイン減衰で寄せ、地殻を
再導出する(目標は編集前フィールドから読むので訪問順に依らない)。

取り消し/やり直しと途中ステップ編集の再計算は、Worker内で
スケジュール分割して進捗(`recomputeProgress`)を出し、
`cancelRecompute` でキャンセルできる。再計算はスクラッチ状態で
操作後の編集ログを再適用し、メイン状態・チェックポイント・
やり直しスタックは完了時にだけ置き換える。キャンセル(とエラー)
では編集ログも状態も操作前に正確に戻り、再計算中にキューされた
コマンド(同じ一筆の後続スタンプ等)は破棄される。コマンドは
再計算中も順序を保ってキューされる。先端ステップでの地殻編集は
従来どおり即時適用で、再計算は発生しない。

再取り込み用16bit PNGは既定の標高PNGとは別の書き出し種別で、
ファイル名(`-heightmap-reimport.png`)とメタデータ
(`format: tectosim-heightmap-png16-reimport`、`elevationSource`)で
区別する。内容は海溝・火山体/堆積物の合成前の基底
標高 `e_base`(`ExportSnapshot.elevationBaseM`、Workerが
`computeElevation` 再実行で得る)。n=7・4096×2048・生成初期地形
seed 1の往復誤差は画像自体で最大3.31 m、サンプル適用後は
最大1839.5 m・平均4.6 m・50 m超315/163842セルで、既定書き出し
(最大1839.5 m・平均12.3 m・2618セル)より改善するが、50 m目標には
届かない(2026-12-28の遷移平滑化廃止後の再実測。廃止前は
平均8.4 m・1097セル)。
主因は海溝の深さが地殻再導出後に同じセルへ再適用されないこと
(沈み込む側の判定が変わる)と、薄い大陸・浅いセルの地殻タイプ
反転。採用は保留とし、種別は「試行」表示で残す(既定PNGは不変)。

## プレート手動指定・ロック・再生成・検証・プリセット(M7段階C2)

手動初期状態は `ManualInitialSpec`(`src/core/init/types.ts`)として
生成パラメータと並行に運ばれる:Workerの `init`/`loadHistory`、
履歴スナップショット、プロジェクトファイル(`layers.initialPlateId`
uint16が正、`initial.*.locks` にロックID、`layers.crustLockMask` /
`crustLockElevationM` が地殻ロックのマスク+標高)。シード点
(`params.manualSeeds`)と手動運動(`params.manualMotion`、プレートごとの
omega0)はパラメータ側にあり、シード点はIDレイヤーを作る補助にすぎない
(IDレイヤーがあれば形状はそれが正で、シード点は上書きしない)。
`generateInitialState(grid, config, seed, manual?)` は手動指定が無いとき
従来と完全一致する(ゴールデン不変)。IDレイヤーと形状ロック上書きでは
大陸一体性(4.4手順7)を適用しない(手動形状を黙って書き換えるため)。
連結性補正 `correctPlateConnectivity` はロックセルを決して再割り当て
しない。運動ロックは既存の `velocityLocked` 核そのままで、
`omega = omega0` を力のつり合いに対して固定する。離散イベントへの
免疫ではない:衝突固着で合体したプレートは両親ともロックされていた
場合のみロックを継ぎ(合体omegaが新しいomega0)、リフト分裂の子は
親のロックを継ぎ omega0 は親omega±分離速度になる。小プレート吸収では
吸収側のロックが残る。

再生成(「ロックした要素以外を再生成」)は新しいシードで再抽選し、
形状ロックしたプレートのセル・運動ロックしたプレートのomega0・
地殻ロック領域の標高(4.3推定で地殻化)を保持する。ロックされていない
手動要素(シード点、未ロックプレートの手動運動、ロック外の手動地殻
レイヤー)は再抽選される。プリセット4種の数値は
`src/config/defaults.ts` の `PRESET_DEFAULTS` 一箇所にあり、UIは
生成フォームへ値を写すだけ(実行時モードではない)。実行前検証は
`validateGenerationSettings`(`src/config/validate.ts`)の純関数で、
矛盾を生成前に警告表示する。

途中ステップの手描きは一筆分のスタンプをUIで蓄積し、筆の終わりに
`editBatch` コマンド1回で送る。Workerは全スタンプを編集ログへ入れて
から再計算を1回だけ開始する(進捗・キャンセルはC1の仕組みのまま)。
先端ステップの手描きは従来どおり即時適用。

## 診断カウンタ一覧

全て1ステップ分。個数はサンプル数、厚さ系はサンプルあたりkmの合計
(1サンプル≒1セル面積なので、平均セル面積を掛けると体積になる)。
詳細な定義は `diagnostics.ts` のコメントが正。

- 隙間・重なり:`gapCells`、`overlapCells`、`deletedOverlapSamples`、
  `addedGapSamples`、`addedYoungGapSamples`(若い海洋地殻の部分集合)、
  `addedDivergentBandSamples`、`skippedCapacitySamples`(容量不足で
  見送った追加)、`majorityFilteredCells`、`protectedContinentalSamples`
  (削除から守られた大陸サンプル)。
- 間引き・再配分:`thinnedSamples`、`thinnedContinentalSamples`、
  `thinnedOceanicSamples`、`resampleAddedSamples`、
  `resampleSkippedCells`、`resampleAddedContinentalSamples`、
  `resampleAddedOceanicSamples`、`resampleAddedCrustMismatchSamples`、
  `resampleAddedOceanicOnContinentalFieldSamples`。
- 大陸収支(削除):`deletedContinentalContContSamples`(大陸-大陸)、
  `deletedContinentalContOceanSamples`(大陸-海洋)、
  `deletedContinentalOtherSamples`、`deletedOceanicOverlapSamples`、
  および厚さ版 `deletedContinentalContContThicknessKm`、
  `thinnedContinentalThicknessKm`。
- リフト:`riftOceanizedGapSamples`、`riftMarginOceanizedSamples`、
  `riftOceanizedDivergentSamples`、`riftOceanizedFallbackSamples`、
  `riftOceanizedThicknessKm`。
- 大陸の増加:`addedContinentalGapSamples`、
  `addedContinentalGapThicknessKm`、`resampleAddedContinentalThicknessKm`、
  `islandArcContinentalizedSamples`、
  `islandArcContinentalizedThicknessKm`、`arcThickeningContinentalKm`。
- 厚さ移転:`continentalThicknessTransferredKm` と内訳
  `continentalThicknessTransferredMergeKm` /
  `continentalThicknessTransferredThinningKm`、上限で失われた分
  `continentalThicknessCapLostKm` と内訳
  `continentalThicknessCapTruncationKm`(真の上限切り捨て)/
  `continentalThicknessTransferLossKm`(移転率の残り・受け手なし)。
- 隙間分類:`gapClassCells`、`gapClassSamples`、
  `gapClassContinentalSamples`、`gapClassContinentalThicknessKm`
  (いずれも `GAP_CLASS_*` で添字付け。真の発散による大陸生成は
  リフトの添字だけを見る)。
- 大陸隙間充填の内訳:`continentalGapByBoundaryType`(5分類)、
  `continentalGapCategoryDetail`(8分類)、
  `continentalGapThicknessHistogram`(5km刻み15ビン)、
  `continentalGapPlatePairs`(プレートペア別)。
- 拡散:`diffusionVolumeDeltaKm3`(フィールド大陸体積の変化、km^3)。
- 火山(M4):`hotspotVolcanicAddedKm`、`arcVolcanicAddedKm`
  (サンプルへ実際に適用された上限適用後の付加量の合計、km)、
  `maxVolcanicKm`(減衰後のサンプル火山体の最大値)。
- 侵食(M4):`erosionLandCells`(海出口へ配線された陸セル数)、
  `erosionMaxDrainageAreaKm2`(最大集水面積、km^2)、
  `erosionErodedVolumeKm3`/`erosionDepositedVolumeKm3`(削剥・純堆積の
  フィールド体積、km^3)、`erosionDepositedGrossVolumeKm3`(総堆積)、
  `sedimentConsolidatedVolumeKm3`/`sedimentConsolidatedCells`(固結)、
  `sedimentConsolidationTransferredVolumeKm3`(隣接海セルへの移送)、
  `depositionOutflowVolumeKm3`(遠洋流出)、
  `depositionBypassVolumeKm3`/`depositionBypassCells`(バイパス)、
  書き戻し量 `erosionSampleMeanErodedVolumeKm3` /
  `erosionSampleMeanDepositedVolumeKm3`(セルごとに所有サンプル変化量の
  平均×セル面積。重複所有を二重に数えない定義)と所有者なし分
  `erosionWritebackNoOwner*`、`erosionMaxDepthM`、`erosionMouthCells`、
  `maxSedimentKm`。侵食OFF時は全て0。
- 運動(M5):`motionVelocityChangeLimitedCount`(変化量制限)、
  `motionVelocityTargetCappedCount`(15 cm/yr上限)、
  `motionSingularResistanceCount`(抵抗行列の特異)。
- イベント(M5):`eventCollisionLockCount`、`eventSlabBreakoffCount`、
  `eventSmallPlateMergeCount`、`eventSubductionInitiationCount`、
  `eventRiftCount`、ガード見送り `eventMergeGuardSkippedCount` と
  種別内訳 `eventCollisionGuardSkippedCount` /
  `eventSmallPlateGuardSkippedCount`、容量見送り
  `eventCapacitySkippedCount` / `eventRiftCapacitySkippedCount`、
  分割で生まれた極小プレート `eventTinyPlateCreatedCount`。
- 堆積物付加(M4):`sedimentAccretedKm`/`sedimentAccretionLostKm`
  (沈み込む海洋サンプルの堆積物の30%のうち、上盤大陸サンプルへ
  実際に加わった分と、受け手なし・上限で失われた分。km合計)。

## 検証コマンド

```sh
npm test                  # 全テスト(ゴールデンを含む)
npm run lint
npm run build
npm run typecheck:core    # src/core のみ、DOMなしで型検査
npm run bench -- --n 7 --steps 100 --seed 1 --warmup 3
npm run bench:playback   # M6段階A: フレーム捕捉・シークデコード・メモリ見積り
npx tsx bench/m5-events-diagnostics.ts   # M5イベント診断(--compare-rift-gate / --long)
npx tsx bench/m5-volume-balance.ts       # 区間別大陸体積収支
npx tsx bench/m5-acceptance.ts           # 基準配置の速度表(5.6a)
npx tsx bench/m5-supercontinent.ts       # 超大陸サイクル(5.6d、10シード1000 Myr)
npm run diagnose -- --help  # 長期診断(CSV)。引数は bench/diagnose.ts 参照
```

性能の目安は仕様10.2(n=7の区間別予算)。分割前後の比較は
warmup 3、100ステップを3回平均し、+5%以内を基準とする。
M4の区間目標は火山5 ms・侵食60 ms(n=7、`PERFORMANCE_BUDGET`)。
bench/diagnose.ts には火山体最大値・削剥/堆積量合計・侵食区間時間の
列があり、`--volcano off --erosion off` でM3相当の比較ができる。
