export { EvalCliUsageError, parseEvalCliArgs, runEvalCli, type ParsedEvalCli } from "./cli.js";
export {
  DEFAULT_BISECT_LENGTHS,
  DEFAULT_DOCKER_IMAGE,
  DEFAULT_EVAL_EFFECTS,
  aggregateEvalResults,
  runEvaluationSuite,
  type RunEvalOptions,
} from "./experiments.js";
export {
  buildEvaluationReportMarkdown,
  generateEvaluationReport,
  renderBisectSvgChart,
  renderFprSvgChart,
  renderRecallSvgChart,
} from "./report.js";
export {
  BootstrapSimulatedRunner,
  sampleFromNoiseSource,
  samplePairedArrays,
  type SimulatedNoiseSource,
} from "./sim-runner.js";
export {
  EvalRunStore,
  JSONL_FILE_NAMES,
  computeSampleStats,
  loadRealBaselineSamples,
  readJsonlRecords,
  type AnyJsonlRecord,
  type RealBaselineSamplePool,
} from "./store.js";
export type {
  AaSummary,
  AaTrialRecord,
  BisectLengthSummary,
  BisectTrialOutcome,
  BisectTrialRecord,
  CalibrationRecord,
  EvalCheckpoint,
  EvalExperimentName,
  EvalMode,
  EvalReportSummary,
  EvalRunConfig,
  EvalRunMetadata,
  NoiseSampleRecord,
  NoiseSummary,
  PowerEffectSummary,
  PowerTrialRecord,
} from "./types.js";
export {
  buildWorkloadSourceForEffect,
  createEvalBisectRepo,
  createEvalCompareRepo,
} from "./workload-repo.js";
