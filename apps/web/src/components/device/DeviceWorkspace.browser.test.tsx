import { EnvironmentId, type DeviceSummary } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  captureDeviceScreenshot: vi.fn(),
  renewDeviceHubAccess: vi.fn(),
}));

vi.mock("@t3tools/client-runtime/device/screenshot", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@t3tools/client-runtime/device/screenshot")>();
  return {
    ...actual,
    captureDeviceScreenshot: mocks.captureDeviceScreenshot,
  };
});

vi.mock("~/state/device", () => ({
  useDeviceHubAccess: () => ({
    httpBase: "http://t3.test/api/device-hub",
    wsBase: "ws://t3.test/api/device-hub",
    query: { wsTicket: "stale-ticket", hostId: "local" },
    credentials: false,
  }),
  renewDeviceHubAccess: mocks.renewDeviceHubAccess,
}));

vi.mock("./useDeviceControls", () => ({
  useDeviceControls: () => ({
    detail: null,
    pending: false,
    error: null,
    foregroundApp: null,
    disabled: false,
    act: vi.fn(async () => true),
  }),
}));

vi.mock("./DeviceStreamView", () => ({
  DeviceStreamView: (props: {
    renderControls?: (view: {
      streaming: boolean;
      canRotate: boolean;
      rotating: boolean;
      isDuo: boolean;
      presentation: "device";
      setPresentation: () => void;
      showControls: boolean;
      handle: null;
    }) => ReactNode;
  }) => (
    <div>
      {props.renderControls?.({
        streaming: true,
        canRotate: false,
        rotating: false,
        isDuo: false,
        presentation: "device",
        setPresentation: () => {},
        showControls: true,
        handle: null,
      })}
    </div>
  ),
}));

import { DeviceScreenshotError } from "@t3tools/client-runtime/device/screenshot";
import { DeviceWorkspace } from "./DeviceWorkspace";

const environmentId = EnvironmentId.make("env-1");
const device: DeviceSummary = {
  hostId: "local",
  id: "IOS-SIM-1",
  name: "iPhone 17e",
  platform: "ios",
  version: "iOS 26.5",
  booted: true,
  physical: false,
};

describe("DeviceWorkspace screenshot 401 retry", () => {
  it("renews device hub ticket once on HTTP 401 and retries screenshot capture", async () => {
    mocks.captureDeviceScreenshot.mockReset();
    mocks.renewDeviceHubAccess.mockReset();
    const freshAccess = {
      httpBase: "http://t3.test/api/device-hub",
      wsBase: "ws://t3.test/api/device-hub",
      query: { wsTicket: "fresh-ticket", hostId: "local" },
      credentials: false,
    };
    mocks.captureDeviceScreenshot
      .mockRejectedValueOnce(new DeviceScreenshotError({ status: 401 }))
      .mockResolvedValueOnce(new Blob(["png"], { type: "image/png" }));
    mocks.renewDeviceHubAccess.mockResolvedValueOnce(freshAccess);

    await using screen = await render(
      <DeviceWorkspace
        environmentId={environmentId}
        device={device}
        hostLabel="Local"
        hostKind="local"
        hostDiagnostics={undefined}
        visible
        onFloat={vi.fn()}
        onClose={vi.fn()}
        onPowerOff={vi.fn()}
      />,
    );

    await screen.getByRole("button", { name: "Save screenshot" }).click();

    await vi.waitFor(() => {
      expect(mocks.captureDeviceScreenshot).toHaveBeenCalledTimes(2);
    });
    expect(mocks.renewDeviceHubAccess).toHaveBeenCalledWith(environmentId, "local");
    expect(mocks.captureDeviceScreenshot.mock.calls[0]?.[0].access.query.wsTicket).toBe(
      "stale-ticket",
    );
    expect(mocks.captureDeviceScreenshot.mock.calls[1]?.[0].access.query.wsTicket).toBe(
      "fresh-ticket",
    );
    expect(screen.getByRole("alert").query()).toBeNull();
  });

  it("does not renew ticket and shows alert on non-401 screenshot errors", async () => {
    mocks.captureDeviceScreenshot.mockReset();
    mocks.renewDeviceHubAccess.mockReset();
    mocks.captureDeviceScreenshot.mockRejectedValueOnce(new DeviceScreenshotError({ status: 500 }));

    await using screen = await render(
      <DeviceWorkspace
        environmentId={environmentId}
        device={device}
        hostLabel="Local"
        hostKind="local"
        hostDiagnostics={undefined}
        visible
        onFloat={vi.fn()}
        onClose={vi.fn()}
        onPowerOff={vi.fn()}
      />,
    );

    await screen.getByRole("button", { name: "Save screenshot" }).click();

    await vi.waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(mocks.renewDeviceHubAccess).not.toHaveBeenCalled();
    expect(mocks.captureDeviceScreenshot).toHaveBeenCalledOnce();
  });
});
