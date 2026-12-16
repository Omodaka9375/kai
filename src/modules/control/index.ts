/** KAI Control Plane - the webview half. Barrel. */
export {
  CONTROL_ACTIONS,
  CONTROL_MUTATING_ACTIONS,
  CONTROL_AGENT_POWER_ACTIONS,
  type ControlAction,
  type ControlActionInput,
  type ControlRequestPayload,
  type ControlResponsePayload,
} from "./catalog";
export {
  installControlBridge,
  registerAppSeam,
  registerTabReader,
  controlEventEmit,
  __resetControlBridgeForTest,
  __controlHandlersForTest,
  __setAppSeamForTest,
} from "./controlBridge";
