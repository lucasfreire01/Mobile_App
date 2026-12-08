export type EthernetConfig = {
  id: number;
  mode: "dhcp" | "static";
  dhcpFallbackEnabled: boolean;
  staticIpAddress: string | null;
  staticPrefixLength: number | null;
  staticGateway: string | null;
  primaryDns: string | null;
  secondaryDns: string | null;
};

export type EthernetDraft = {
  mode: "dhcp" | "static";
  dhcpFallbackEnabled: boolean;
  staticIpAddress: string;
  staticPrefixLength: string;
  staticGateway: string;
  primaryDns: string;
  secondaryDns: string;
};

export function createEmptyEthernetDraft(): EthernetDraft {
  return {
    mode: "dhcp",
    dhcpFallbackEnabled: false,
    staticIpAddress: "",
    staticPrefixLength: "24",
    staticGateway: "",
    primaryDns: "",
    secondaryDns: "",
  };
}

export function toEthernetDraft(config: EthernetConfig): EthernetDraft {
  return {
    mode: config.mode,
    dhcpFallbackEnabled: config.dhcpFallbackEnabled,
    staticIpAddress: config.staticIpAddress ?? "",
    staticPrefixLength: config.staticPrefixLength?.toString() ?? "",
    staticGateway: config.staticGateway ?? "",
    primaryDns: config.primaryDns ?? "",
    secondaryDns: config.secondaryDns ?? "",
  };
}

export function buildEthernetPayload(draft: EthernetDraft) {
  const requiresStaticProfile =
    draft.mode === "static" || draft.dhcpFallbackEnabled;
  const prefixLength = Number(draft.staticPrefixLength);

  if (
    requiresStaticProfile &&
    (!draft.staticIpAddress ||
      !draft.staticGateway ||
      !draft.primaryDns ||
      !Number.isInteger(prefixLength) ||
      prefixLength < 1 ||
      prefixLength > 32)
  ) {
    throw new Error("Informe IP, prefixo entre 1 e 32, gateway e DNS primário.");
  }
  return {
    mode: draft.mode,
    dhcpFallbackEnabled: draft.dhcpFallbackEnabled,
    ...(requiresStaticProfile && draft.staticIpAddress
      ? { staticIpAddress: draft.staticIpAddress }
      : {}),
    ...(draft.staticPrefixLength
      ? { staticPrefixLength: prefixLength }
      : {}),
    ...(requiresStaticProfile && draft.staticGateway
      ? { staticGateway: draft.staticGateway }
      : {}),
    ...(draft.primaryDns
      ? { primaryDns: draft.primaryDns }
      : {}),
    secondaryDns: draft.secondaryDns.trim() || null,
  };
}
