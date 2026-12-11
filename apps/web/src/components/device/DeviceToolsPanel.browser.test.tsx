import type { DeviceDetail, DeviceSummary } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DeviceToolsPanel } from "./DeviceToolsPanel";
import type { DeviceControls } from "./useDeviceControls";

const makeDevice = (platform: "ios" | "android"): DeviceSummary => ({
  hostId: "local",
  id: platform === "ios" ? "IOS-SIM-1" : "emulator-5554",
  name: platform === "ios" ? "iPhone 17e" : "Pixel",
  platform,
  version: platform === "ios" ? "iOS 26.5" : "Android 16",
  booted: true,
  physical: false,
});

const makeDetail = (
  platform: "ios" | "android",
  capabilities?: DeviceDetail["capabilities"],
): DeviceDetail => ({
  hostId: "local",
  deviceId: platform === "ios" ? "IOS-SIM-1" : "emulator-5554",
  settings: {
    appearance: "light",
    textSize: "default",
    increaseContrast: false,
    reduceMotion: false,
  },
  foregroundApp: { id: "com.example.App" },
  ...(capabilities ? { capabilities } : {}),
  readAt: "2026-01-01T00:00:00.000Z",
});

const makeControls = (detail: DeviceDetail): DeviceControls => ({
  detail,
  pending: false,
  error: null,
  foregroundApp: detail.foregroundApp,
  disabled: false,
  act: vi.fn(async () => true),
});

describe("DeviceToolsPanel capabilities", () => {
  it("hides macOS-only axSettings controls and notifications permission when capabilities are false on iOS", async () => {
    const device = makeDevice("ios");
    const controls = makeControls(
      makeDetail("ios", { axSettings: false, notificationsPermission: false }),
    );
    await using screen = await render(
      <DeviceToolsPanel
        device={device}
        controls={controls}
        hostDiagnostics={undefined}
        access={{
          httpBase: "http://t3.test/api/device-hub",
          wsBase: "ws://t3.test/api/device-hub",
          query: {},
          credentials: true,
        }}
        axOverlay={false}
        onAxOverlayChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("Appearance")).toBeInTheDocument();
    expect(screen.getByText("Text size")).toBeInTheDocument();
    expect(screen.getByText("Increase Contrast")).toBeInTheDocument();

    expect(screen.getByText("Liquid Glass").query()).toBeNull();
    expect(screen.getByText("Color filter").query()).toBeNull();
    expect(screen.getByText("Reduce Motion").query()).toBeNull();
    expect(screen.getByText("Reduce Transparency").query()).toBeNull();
    expect(screen.getByText("Show Borders").query()).toBeNull();
    expect(screen.getByText("VoiceOver").query()).toBeNull();

    await screen.getByRole("combobox", { name: "Permission" }).click();
    await expect.element(page.getByRole("option", { name: "Camera" })).toBeVisible();
    expect(page.getByRole("option", { name: "Notifications" }).query()).toBeNull();
  });

  it("shows full iOS accessibility settings and notifications permission when supported", async () => {
    const device = makeDevice("ios");
    const controls = makeControls(
      makeDetail("ios", { axSettings: true, notificationsPermission: true }),
    );
    await using screen = await render(
      <DeviceToolsPanel
        device={device}
        controls={controls}
        hostDiagnostics={undefined}
        access={null}
        axOverlay={false}
        onAxOverlayChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("Liquid Glass")).toBeInTheDocument();
    expect(screen.getByText("Color filter")).toBeInTheDocument();
    expect(screen.getByText("Reduce Motion")).toBeInTheDocument();
    expect(screen.getByText("Reduce Transparency")).toBeInTheDocument();
    expect(screen.getByText("Show Borders")).toBeInTheDocument();
    expect(screen.getByText("VoiceOver")).toBeInTheDocument();

    await screen.getByRole("combobox", { name: "Permission" }).click();
    await expect.element(page.getByRole("option", { name: "Notifications" })).toBeVisible();
  });

  it("keeps Reduce Motion visible on Android", async () => {
    const device = makeDevice("android");
    const controls = makeControls(makeDetail("android"));
    await using screen = await render(
      <DeviceToolsPanel
        device={device}
        controls={controls}
        hostDiagnostics={undefined}
        access={null}
        axOverlay={false}
        onAxOverlayChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("Reduce Motion")).toBeInTheDocument();
    expect(screen.getByText("Network")).toBeInTheDocument();
  });
});
