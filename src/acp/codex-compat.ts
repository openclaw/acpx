import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
} from "@agentclientprotocol/sdk/unstable";

export function isLegacyZedCodexAcpInvocation(agentCommand: string): boolean {
  return /@zed-industries\/codex-acp\b/u.test(agentCommand);
}

export function preferCodexPermissionRefusal(
  request: RequestPermissionRequest,
  agentName: string | undefined,
): RequestPermissionRequest {
  if (agentName !== "@agentclientprotocol/codex-acp") {
    return request;
  }
  const preferred = request.options.find(
    (option) =>
      option.kind === "reject_once" && ["decline", "reject_permissions"].includes(option.optionId),
  );
  return preferred
    ? {
        ...request,
        options: [preferred, ...request.options.filter((option) => option !== preferred)],
      }
    : request;
}

export function codexPermissionNotice(
  request: RequestPermissionRequest,
  response: RequestPermissionResponse,
  agentName: string | undefined,
): string | undefined {
  if (agentName !== "@agentclientprotocol/codex-acp") {
    return undefined;
  }
  if (response.outcome.outcome === "cancelled") {
    return "No matching permission option was available. The request was safely cancelled; Codex may end the current turn.";
  }
  const selectedId = response.outcome.optionId;
  const option = request.options.find((option) => option.optionId === selectedId);
  return option?.kind === "reject_once" && selectedId === "cancel"
    ? "Permission refused using Codex's cancellation option; this can end the current turn. The operation was not approved."
    : undefined;
}

type ReplayOptions = {
  desired: Record<string, string>;
  deferred?: Record<string, string>;
  retireSpeedToggle?: boolean;
  pendingFastDisable?: boolean;
};

function speedChoices(options: SessionConfigOption[]) {
  const speed = options.find(
    (option) =>
      (option.id === "fast-mode" || option.id === "ultrafast-mode") &&
      (option.category === "speed" || option.category === "model_config"),
  );
  if (speed?.type !== "select") {
    return { current: "off", values: new Set<string>() };
  }
  const choices = speed.options.flatMap((item) => ("options" in item ? item.options : [item]));
  return { current: speed.currentValue, values: new Set(choices.map((item) => item.value)) };
}

export function hasLegacyCodexSpeedOptions(options: SessionConfigOption[] = []): boolean {
  return speedChoices(options).values.has("on");
}

function replayCatalogForSpeed(options: SessionConfigOption[], replacing?: boolean) {
  // The two old toggles are independent. Replacing the combined selector supersedes both.
  return replacing && !hasLegacyCodexSpeedOptions(options) ? [] : options;
}

function disabledLegacyTier(fast: string | undefined, ultra: string | undefined, legacy: boolean) {
  if (ultra === "off" && fast === undefined) {
    return "ultrafast";
  }
  if (fast === "off" && ultra === undefined && legacy) {
    return "fast";
  }
  return undefined;
}

function selectedSpeed(fast: string | undefined, ultra: string | undefined) {
  if (ultra === "on") {
    return "ultrafast";
  }
  if (fast === "on") {
    return "fast";
  }
  return fast ?? "off";
}

// Codex replaced two mutually exclusive on/off controls with one speed selector.
export function codexSpeedForReplay(
  agentName: string | undefined,
  options: SessionConfigOption[] | undefined,
  desired: Record<string, string>,
  {
    previous,
    pending,
    previousAgent,
    currentVersion,
    replacingSpeed,
    modelAcknowledged,
  }: {
    previous?: SessionConfigOption[];
    pending?: "fast-mode" | "ultrafast-mode" | "selector";
    previousAgent?: { name: string; version: string };
    currentVersion?: string;
    replacingSpeed?: boolean;
    modelAcknowledged?: boolean;
  } = {},
): ReplayOptions {
  if (agentName !== "@agentclientprotocol/codex-acp") {
    return { desired };
  }
  const legacy =
    pending === undefined ? legacyCatalog(previous, previousAgent) : pending !== "selector";
  const live = options ?? [];
  if (!pending) {
    const combined = combinedChoice(desired["fast-mode"], desired["ultrafast-mode"], legacy);
    if (combined) {
      return replayCombinedChoice(options, desired, modelAcknowledged, currentVersion);
    }
    // With no migration in progress a legacy peer owns its original toggle acknowledgements.
    if (usesLegacyToggles(live, currentVersion)) {
      return { desired };
    }
  }
  return replayAvailableSpeed(replayCatalogForSpeed(live, replacingSpeed), desired, legacy);
}

function usesLegacyToggles(options: SessionConfigOption[], version?: string) {
  const speed = speedChoices(options);
  return speed.values.has("on") || (speed.values.size === 0 && isToggleRelease(version));
}

function replayCombinedChoice(
  options: SessionConfigOption[] | undefined,
  desired: Record<string, string>,
  modelAcknowledged?: boolean,
  currentVersion?: string,
): ReplayOptions {
  const { "fast-mode": value, ...rest } = desired;
  const live = options ?? [];
  if (usesLegacyToggles(live, currentVersion)) {
    return combinedOnLegacy(live, desired, rest);
  }
  if (options === undefined) {
    return { desired };
  }
  const speed = speedChoices(options);
  // A startup snapshot alone cannot erase an accepted value. A subsequent control
  // acknowledgement still reconciles it, just like other saved selections.
  return { desired: modelAcknowledged || speed.values.has(value) ? desired : rest };
}

function isToggleRelease(version?: string): boolean {
  // Before 2.16, a saved Fast setting could only describe the independent toggle.
  const parts = /^(\d+)\.(\d+)\.\d+/u.exec(version ?? "");
  return (
    parts !== null && (Number(parts[1]) < 2 || (Number(parts[1]) === 2 && Number(parts[2]) < 16))
  );
}

function legacyCatalog(
  previous: SessionConfigOption[] | undefined,
  agent: { name: string; version: string } | undefined,
): boolean {
  const { values } = speedChoices(previous ?? []);
  if (values.size > 0) {
    return values.has("on");
  }
  // A refresh can omit both toggles before the last release's record is saved.
  return agent?.name === "@agentclientprotocol/codex-acp" && isToggleRelease(agent.version);
}

function deferredSpeed(
  desired: Record<string, string>,
  rest: Record<string, string>,
  pendingFastDisable: boolean,
): ReplayOptions {
  // Two independent disables have the same meaning as the combined Off choice.
  if (desired["fast-mode"] === "off" && desired["ultrafast-mode"] === "off") {
    return { desired: rest, deferred: { "fast-mode": "off" } };
  }
  const deferred = Object.fromEntries(
    Object.entries(desired).filter(([key]) => key === "fast-mode" || key === "ultrafast-mode"),
  );
  return { desired: rest, deferred, ...(pendingFastDisable ? { pendingFastDisable: true } : {}) };
}

function combinedChoice(fast: string | undefined, ultra: string | undefined, legacy: boolean) {
  return (
    fast === "fast" || fast === "ultrafast" || (fast === "off" && ultra === undefined && !legacy)
  );
}

function shouldDisableSpeed(speed: ReturnType<typeof speedChoices>, disabled: string): boolean {
  // Codex can report Off for a retained tier hidden by the current model.
  return speed.current === disabled || (speed.current === "off" && !speed.values.has(disabled));
}

function replayAvailableSpeed(
  options: SessionConfigOption[],
  desired: Record<string, string>,
  legacy: boolean,
): ReplayOptions {
  const { "fast-mode": fast, "ultrafast-mode": ultra, ...rest } = desired;
  if (fast === undefined && ultra === undefined) {
    return { desired };
  }
  const speed = speedChoices(options);
  if (speed.values.has("on")) {
    return legacyReplay(options, desired, rest, legacy);
  }
  const disabled = disabledLegacyTier(fast, ultra, legacy);
  if (disabled && speed.values.size > 0) {
    // Apply the old disable once. A saved combined Off would also disable the other tier later.
    return {
      desired: shouldDisableSpeed(speed, disabled) ? { "fast-mode": "off", ...rest } : rest,
      retireSpeedToggle: true,
    };
  }
  const value = selectedSpeed(fast, ultra);
  if (!speed.values.has(value)) {
    return deferredSpeed(desired, rest, disabled === "fast");
  }
  // Set the migration before sibling responses can retire the selected tier.
  return { desired: { "fast-mode": value, ...rest } };
}

function legacyReplay(
  options: SessionConfigOption[],
  desired: Record<string, string>,
  rest: Record<string, string>,
  legacy: boolean,
): ReplayOptions {
  const fast = desired["fast-mode"];
  const ultra = desired["ultrafast-mode"];
  if (combinedChoice(fast, ultra, legacy) || (fast === "off" && ultra === "off")) {
    return combinedOnLegacy(options, desired, rest);
  }
  const requested = ultra === "on" || fast === undefined ? "ultrafast-mode" : "fast-mode";
  const available = options.filter(
    (option) => option.id === "fast-mode" || option.id === "ultrafast-mode",
  );
  const replay = {
    ...rest,
    ...Object.fromEntries(
      available
        .filter((option) => Object.hasOwn(desired, option.id))
        .map((option) => [option.id, desired[option.id]]),
    ),
  };
  return Object.hasOwn(replay, requested)
    ? { desired: replay }
    : deferredSpeed(desired, replay, disabledLegacyTier(fast, ultra, legacy) === "fast");
}

// Combined Off disables each advertised legacy tier, even on an adapter that exposes only one.
// Keep its combined meaning for the next upgrade.
function combinedOnLegacy(
  options: SessionConfigOption[],
  desired: Record<string, string>,
  rest: Record<string, string>,
): ReplayOptions {
  if (desired["fast-mode"] !== "off") {
    return deferredSpeed(desired, rest, false);
  }
  const toggles = options.filter(
    (option) => option.id === "fast-mode" || option.id === "ultrafast-mode",
  );
  const controls = Object.fromEntries(toggles.map((option) => [option.id, "off"]));
  const replay = { ...controls, ...rest };
  if (Object.hasOwn(controls, "fast-mode") && Object.hasOwn(controls, "ultrafast-mode")) {
    return { desired: replay };
  }
  return { desired: replay, deferred: { "fast-mode": "off" } };
}
