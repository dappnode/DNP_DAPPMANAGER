import React from "react";
import {
  act,
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
  type ReactTestRendererJSON
} from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OsUpgradeInfo } from "@dappnode/types";
import { OsUpgrade, OsUpgradeWizard } from "../../../pages/system/components/Host/OsUpgrade";

const { osUpgradeInfoGet, osUpgradeStart, confirmPromise } = vi.hoisted(() => ({
  osUpgradeInfoGet: vi.fn(),
  osUpgradeStart: vi.fn(async () => {}),
  // Resolves like a user who confirms the popup
  confirmPromise: vi.fn(async (_props: { title: string; text: string; label: string }) => {})
}));
vi.mock("api", () => ({ useApi: { osUpgradeInfoGet }, api: { osUpgradeStart } }));
vi.mock("pages/system/components/Backup", () => ({ FullBackupCreate: () => <p>Full backup form</p> }));
vi.mock("components/ConfirmDialog", () => ({ confirmPromise }));
vi.mock("components/toast/Toast", () => ({ withToastNoThrow: async (fn: () => Promise<void>) => await fn() }));

const backupMissing = {
  title: "Full backup downloaded",
  ok: false,
  message: "Create and download a full backup first. It is your way back if the upgrade fails"
};
const backupDone = {
  title: "Full backup downloaded",
  ok: true,
  message: "A full backup was downloaded in the last 24 hours"
};
const otherRequirements = [
  { title: "Free disk space", ok: true, message: "48.4 GB free" },
  { title: "Package manager healthy", ok: true, message: "No broken or held packages" }
];

const notReady: OsUpgradeInfo = {
  currentRelease: "Debian 11 (bullseye)",
  targetRelease: "Debian 12 (bookworm)",
  isResume: false,
  requirements: [backupMissing, ...otherRequirements],
  warnings: [],
  canStart: false,
  status: { state: "none" }
};
const ready: OsUpgradeInfo = { ...notReady, requirements: [backupDone, ...otherRequirements], canStart: true };

type Node = ReactTestRendererJSON | ReactTestRendererJSON[] | string | null;

function text(node: Node): string {
  if (node === null) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(text).join("");
  return (node.children ?? []).map(text).join("");
}

let renderer: ReactTestRenderer | undefined;
function render(element: React.ReactElement): ReactTestRenderer {
  act(() => {
    renderer = create(element);
  });
  return renderer!;
}
function content(): string {
  return text(renderer!.toJSON());
}
function instanceText(node: ReactTestInstance | string): string {
  return typeof node === "string" ? node : node.children.map(instanceText).join("");
}
function buttons(label: string): ReactTestInstance[] {
  return renderer!.root.findAllByType("button").filter((b) => instanceText(b) === label);
}
function button(label: string): ReactTestInstance {
  const found = buttons(label)[0];
  if (!found) throw Error(`Button "${label}" not found`);
  return found;
}
function hasButton(label: string): boolean {
  return buttons(label).length > 0;
}
async function click(label: string): Promise<void> {
  await act(async () => {
    await button(label).props.onClick();
  });
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  osUpgradeInfoGet.mockReset();
  osUpgradeStart.mockClear();
  confirmPromise.mockClear();
});

describe("System > Host > OsUpgrade", () => {
  it("renders nothing while loading", () => {
    osUpgradeInfoGet.mockReturnValue({ data: undefined, revalidate: vi.fn() });
    expect(render(<OsUpgrade />).toJSON()).toBe(null);
  });

  it("renders nothing on a supported release, where no upgrade is offered", () => {
    osUpgradeInfoGet.mockReturnValue({
      data: { ...notReady, currentRelease: "Debian 12 (bookworm)", targetRelease: undefined },
      revalidate: vi.fn()
    });
    expect(render(<OsUpgrade />).toJSON()).toBe(null);
  });

  it("shows the wizard on an end-of-life release", () => {
    osUpgradeInfoGet.mockReturnValue({ data: notReady, revalidate: vi.fn() });
    render(<OsUpgrade />);
    expect(content()).toContain("OPERATING SYSTEM UPGRADE");
    expect(content()).toContain("Debian 11 (bullseye) no longer receives security updates.");
  });

  it("shows the result of a finished upgrade for a week, then nothing", () => {
    const upgraded = (finishedAt: string): OsUpgradeInfo => ({
      ...notReady,
      currentRelease: "Debian 12 (bookworm)",
      targetRelease: undefined,
      requirements: [],
      status: { state: "success", step: "done", message: "Upgraded to Debian 12 (bookworm)", finishedAt }
    });
    const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

    osUpgradeInfoGet.mockReturnValue({ data: upgraded(daysAgo(1)), revalidate: vi.fn() });
    render(<OsUpgrade />);
    expect(content()).toContain("Upgraded to Debian 12 (bookworm).");
    act(() => renderer?.unmount());

    osUpgradeInfoGet.mockReturnValue({ data: upgraded(daysAgo(8)), revalidate: vi.fn() });
    expect(render(<OsUpgrade />).toJSON()).toBe(null);
  });

  it("keeps showing a failed upgrade even when no upgrade is offered", () => {
    osUpgradeInfoGet.mockReturnValue({
      data: {
        ...notReady,
        targetRelease: undefined,
        requirements: [],
        status: {
          state: "failed",
          step: "switching-sources",
          to: "Debian 12 (bookworm)",
          finishedAt: "2026-01-01T00:00:00Z",
          message: "Could not reach the repositories of bookworm. Nothing was changed"
        }
      },
      revalidate: vi.fn()
    });
    render(<OsUpgrade />);
    expect(content()).toContain("The upgrade to Debian 12 (bookworm) failed.");
  });
});

describe("System > Host > OsUpgradeWizard", () => {
  it("starts by explaining the upgrade and recommending a reinstall", () => {
    render(<OsUpgradeWizard info={notReady} onRefresh={vi.fn()} />);

    expect(content()).toContain("Debian 11 (bullseye) no longer receives security updates.");
    expect(content()).toContain("underneath Dappnode to Debian 12 (bookworm), without reinstalling.");
    expect(content()).toContain("Reinstalling Dappnode from scratch is the safer way to update.");
    expect(content()).toContain("It cannot be undone.");
    expect(renderer!.root.findByProps({ role: "alert" }).props.className).toContain("alert-warning");
    expect(hasButton("Upgrade to Debian 12 (bookworm)")).toBe(false);
  });

  it("does not let the user pass the backup step until a backup was downloaded", async () => {
    render(<OsUpgradeWizard info={notReady} onRefresh={vi.fn()} />);
    await click("Continue");

    expect(content()).toContain("Full backup form");
    expect(content()).toContain("choose Pause and copy");
    expect(content()).toContain("Create and download a full backup first");
    expect(button("Continue").props.disabled).toBe(true);
    expect(hasButton("Upgrade to Debian 12 (bookworm)")).toBe(false);
  });

  it("re-checks the backup when asked", async () => {
    const onRefresh = vi.fn();
    render(<OsUpgradeWizard info={notReady} onRefresh={onRefresh} />);
    await click("Continue");
    await click("Check again");

    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("starts the upgrade only from the last step, after confirming", async () => {
    const onRefresh = vi.fn();
    render(<OsUpgradeWizard info={ready} onRefresh={onRefresh} />);
    await click("Continue");
    expect(button("Continue").props.disabled).toBe(false);
    await click("Continue");

    expect(content()).toContain("Free disk space: 48.4 GB free");
    expect(osUpgradeStart).not.toHaveBeenCalled();
    await click("Upgrade to Debian 12 (bookworm)");

    expect(osUpgradeStart).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("opens a popup by itself when the last requirement passes on the backup step", async () => {
    // A user who does not answer the popup
    confirmPromise.mockImplementationOnce(() => new Promise<void>(() => {}));
    const onRefresh = vi.fn();
    render(<OsUpgradeWizard info={notReady} onRefresh={onRefresh} />);
    await click("Continue");
    expect(confirmPromise).not.toHaveBeenCalled();

    // The backup download is noticed
    await act(async () => {
      renderer!.update(<OsUpgradeWizard info={ready} onRefresh={onRefresh} />);
    });

    expect(confirmPromise).toHaveBeenCalledTimes(1);
    const popup = confirmPromise.mock.calls[0][0];
    expect(popup.title).toBe("Everything is ready to upgrade to Debian 12 (bookworm)");
    expect(popup.text).toContain("The full backup has been downloaded and every check passes.");
    expect(popup.text).toContain("This cannot be undone.");
    expect(popup.label).toBe("Upgrade now");
    // Nothing starts until the user confirms, and the wizard waits on the last step
    expect(osUpgradeStart).not.toHaveBeenCalled();
    expect(hasButton("Upgrade to Debian 12 (bookworm)")).toBe(true);
  });

  it("starts the upgrade when that popup is confirmed", async () => {
    const onRefresh = vi.fn();
    render(<OsUpgradeWizard info={notReady} onRefresh={onRefresh} />);
    await click("Continue");
    await act(async () => {
      renderer!.update(<OsUpgradeWizard info={ready} onRefresh={onRefresh} />);
    });

    expect(osUpgradeStart).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("does not open the popup when everything was already ready on arrival", async () => {
    render(<OsUpgradeWizard info={ready} onRefresh={vi.fn()} />);
    await click("Continue");

    expect(confirmPromise).not.toHaveBeenCalled();
    expect(osUpgradeStart).not.toHaveBeenCalled();
  });

  it("does not open the popup while the user is still on the first step", async () => {
    render(<OsUpgradeWizard info={notReady} onRefresh={vi.fn()} />);
    await act(async () => {
      renderer!.update(<OsUpgradeWizard info={ready} onRefresh={vi.fn()} />);
    });

    expect(confirmPromise).not.toHaveBeenCalled();
    expect(content()).toContain("Reinstalling Dappnode from scratch is the safer way to update.");
  });

  it("disables the upgrade button while a requirement is missing", async () => {
    const blocked: OsUpgradeInfo = {
      ...ready,
      canStart: false,
      requirements: [
        backupDone,
        { title: "Free disk space", ok: false, message: "1.2 GB free and 80 MB free in /boot" }
      ],
      warnings: ["This host has 1 software source(s) that Dappnode did not add."]
    };
    render(<OsUpgradeWizard info={blocked} onRefresh={vi.fn()} />);
    await click("Continue");
    await click("Continue");

    expect(button("Upgrade to Debian 12 (bookworm)").props.disabled).toBe(true);
    expect(content()).toContain("1.2 GB free and 80 MB free in /boot");
    expect(content()).toContain("This host has 1 software source(s) that Dappnode did not add.");
  });

  it("shows progress and no buttons while the upgrade runs", () => {
    const running: OsUpgradeInfo = {
      ...ready,
      canStart: false,
      status: {
        state: "running",
        step: "installing",
        from: "Debian 11 (bullseye)",
        to: "Debian 12 (bookworm)",
        startedAt: "2026-12-17T10:00:00Z"
      }
    };
    const view = render(<OsUpgradeWizard info={running} onRefresh={vi.fn()} />);

    expect(content()).toContain("Upgrading Debian 11 (bullseye) to Debian 12 (bookworm)");
    expect(content()).toContain("Installing the new packages. Do not power off the Dappnode");
    expect(view.root.findAllByType("button")).toHaveLength(0);
  });

  it("goes straight to resuming an upgrade that failed half way", async () => {
    const halfUpgraded: OsUpgradeInfo = {
      ...notReady,
      isResume: true,
      requirements: [],
      canStart: true,
      status: {
        state: "failed",
        step: "installing",
        from: "Debian 11 (bullseye)",
        to: "Debian 12 (bookworm)",
        message: "The upgrade stopped while installing"
      }
    };
    render(<OsUpgradeWizard info={halfUpgraded} onRefresh={vi.fn()} />);

    expect(content()).toContain("The upgrade to Debian 12 (bookworm) failed.");
    expect(content()).toContain("The operating system is half upgraded: resume the upgrade now.");
    expect(hasButton("Back")).toBe(false);
    await click("Resume the upgrade to Debian 12 (bookworm)");

    expect(osUpgradeStart).toHaveBeenCalledTimes(1);
  });

  it("tells the user to resume after the host went down in the middle", () => {
    const interrupted: OsUpgradeInfo = {
      ...notReady,
      isResume: true,
      requirements: [],
      canStart: true,
      status: { state: "interrupted", step: "installing", to: "Debian 12 (bookworm)" }
    };
    render(<OsUpgradeWizard info={interrupted} onRefresh={vi.fn()} />);

    expect(content()).toContain("The upgrade to Debian 12 (bookworm) was interrupted");
    expect(hasButton("Resume the upgrade to Debian 12 (bookworm)")).toBe(true);
  });

  it("reports a finished upgrade without offering another on a supported release", () => {
    const upgraded: OsUpgradeInfo = {
      ...notReady,
      currentRelease: "Debian 12 (bookworm)",
      targetRelease: undefined,
      requirements: [],
      status: { state: "success", step: "done", message: "Upgraded to Debian 12 (bookworm)" }
    };
    const view = render(<OsUpgradeWizard info={upgraded} onRefresh={vi.fn()} />);

    expect(content()).toBe("Upgraded to Debian 12 (bookworm).");
    expect(view.root.findAllByType("button")).toHaveLength(0);
  });
});
