export function maxConnectAttempts(config) {
  return Math.max(1, Number(config?.minecraft?.maxConnectAttempts) || 3);
}

export function nextConnectionAction(state, config) {
  if (state.attemptLoggedIn) state.connectAttempts = 0;
  else state.connectAttempts = (state.connectAttempts ?? 0) + 1;
  return state.connectAttempts >= maxConnectAttempts(config) ? "silence" : "retry";
}
