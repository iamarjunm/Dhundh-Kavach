export { HighwaySimulator } from "./HighwaySimulator";
export { ComparisonView } from "./ComparisonView";
export { WSS_URL } from "./config";
export {
  playClipAudio,
  playSynthWarningTone,
  stopActiveAlertAudio,
  unlockBrowserAudio,
} from "./audioPlayer";
export type { PlayClipAudioOptions } from "./audioPlayer";
export type {
  AlertUrgency,
  AlertWaveState,
  ComparisonActiveCue,
  ComparisonCompletionSummary,
  ComparisonLaneMetrics,
  ComparisonLaneState,
  ComparisonPhase,
  ComparisonVehicleState,
  ComparisonViewProps,
  HazardKind,
  HighwaySimulatorProps,
  ManualKind,
  SharedSimWsProps,
  SimAlertEntry,
  SimAlertsFrame,
  SimHazardInput,
  SimLogEntry,
  SimTickFrame,
  SimVehicle,
  SimVehicleState,
  VehicleRole,
  VehicleStatus,
  WsConnectionState,
} from "./types";
