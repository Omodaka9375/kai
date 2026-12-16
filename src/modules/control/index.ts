/** KAI Control Plane - the webview half. Barrel. */
export {
  CONTROL_ACTIONS,
  type ControlAction,
  type ControlActionInput,
  type ControlRequestPayload,
  type ControlResponsePayload,
} from "./catalog";
export {
  installControlBridge,
  registerAppSeam,
  registerTabReader,
  __resetControlBridgeForTest,
  __controlHandlersForTest,
  __setAppSeamForTest,
} from "./controlBridge";
