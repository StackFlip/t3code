import type { DeviceServiceState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { deviceHubReadiness, platformSetupStatus } from "./DeviceSetup";

const deviceState = (overrides: Partial<DeviceServiceState> = {}): DeviceServiceState => ({
  hosts: [
    {
      id: "local",
      kind: "local",
      label: "This machine",
      hubInstalled: false,
      agentDeviceInstalled: false,
      platforms: [
        { platform: "ios", available: true },
        { platform: "android", available: true },
      ],
    },
  ],
  hostStatus: "ready",
  hostStatuses: {},
  devices: [],
  sessions: [],
  onboardingCompleted: false,
  agentAccessEnabled: false,
  hubBasePath: "/api/device-hub",
  revision: 0,
  ...overrides,
});

describe("device setup guidance", () => {
  it("counts a remote device host when this machine has no simulator tooling", () => {
    const state = deviceState({
      hostStatus: "idle",
      hostStatuses: { macmini: { status: "ready" } },
      hosts: [
        {
          ...deviceState().hosts[0]!,
          platforms: [
            { platform: "ios", available: false, reason: "Xcode was not found." },
            { platform: "android", available: false, reason: "Android SDK was not found." },
          ],
        },
        {
          id: "macmini",
          kind: "ssh",
          label: "Mac Mini",
          hubInstalled: true,
          agentDeviceInstalled: true,
          platforms: [
            { platform: "ios", available: true },
            { platform: "android", available: false, reason: "Android SDK was not found." },
          ],
        },
      ],
      devices: [
        {
          hostId: "macmini",
          id: "iphone",
          platform: "ios",
          name: "iPhone 16 Pro",
          version: "iOS 27.0",
          booted: true,
          physical: false,
        },
      ],
    });
    expect(deviceHubReadiness(state).ready).toBe(true);
    expect(platformSetupStatus(state, "ios")).toEqual({
      ready: true,
      message: "Xcode and iOS Simulator are available on Mac Mini.",
    });
    expect(platformSetupStatus(state, "android").ready).toBe(false);
  });

  it("reports Linux xsim instead of Xcode when iOS uses xsim with zero or ready devices", () => {
    const emptyXsim = deviceState({
      hosts: [
        {
          id: "local",
          kind: "local",
          label: "This machine",
          hubInstalled: true,
          agentDeviceInstalled: false,
          platforms: [
            { platform: "ios", available: true, runtime: "xsim" },
            { platform: "android", available: true },
          ],
        },
      ],
      devices: [],
    });
    expect(platformSetupStatus(emptyXsim, "ios")).toEqual({
      ready: false,
      message:
        "xsim is installed, but no iOS Simulator device was found. Create one with xsim simctl create, or check XSIM_STATE_DIR / xtoolbox.",
    });

    const readyXsim = deviceState({
      ...emptyXsim,
      devices: [
        {
          hostId: "local",
          id: "sim-1",
          platform: "ios",
          name: "iPhone 16 Pro",
          version: "iOS 27.0",
          booted: true,
          physical: false,
        },
      ],
    });
    expect(platformSetupStatus(readyXsim, "ios")).toEqual({
      ready: true,
      message: "xsim and iOS Simulator are available.",
    });

    const remoteXsim = deviceState({
      hostStatus: "idle",
      hostStatuses: { linuxbox: { status: "ready" } },
      hosts: [
        {
          id: "linuxbox",
          kind: "ssh",
          label: "Linux Build Box",
          hubInstalled: false,
          agentDeviceInstalled: false,
          platforms: [{ platform: "ios", available: true, runtime: "xsim" }],
        },
      ],
      devices: [
        {
          hostId: "linuxbox",
          id: "sim-1",
          platform: "ios",
          name: "iPhone 16 Pro",
          version: "iOS 27.0",
          booted: false,
          physical: false,
        },
      ],
    });
    expect(platformSetupStatus(remoteXsim, "ios")).toEqual({
      ready: true,
      message: "xsim and iOS Simulator are available on Linux Build Box.",
    });
  });
});
