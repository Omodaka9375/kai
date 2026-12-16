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
  registerTabReader,
  __resetControlBridgeForTest,
  __controlHandlersForTest,
  __KNOWN_ACTIONS,
} from "./controlBridge";
