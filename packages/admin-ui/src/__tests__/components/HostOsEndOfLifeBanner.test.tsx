import React from "react";
import { act, create, type ReactTestRenderer, type ReactTestRendererJSON } from "react-test-renderer";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostOsEndOfLifeBanner } from "../../components/HostOsEndOfLifeBanner";

const { hostOsEndOfLifeGet } = vi.hoisted(() => ({ hostOsEndOfLifeGet: vi.fn() }));
vi.mock("api", () => ({ useApi: { hostOsEndOfLifeGet } }));

type Node = ReactTestRendererJSON | ReactTestRendererJSON[] | string | null;

function text(node: Node): string {
  if (node === null) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(text).join("");
  return (node.children ?? []).map(text).join("");
}

let renderer: ReactTestRenderer | undefined;
function render(): ReactTestRenderer {
  act(() => {
    renderer = create(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <HostOsEndOfLifeBanner />
      </MemoryRouter>
    );
  });
  return renderer!;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  hostOsEndOfLifeGet.mockReset();
});

describe("HostOsEndOfLifeBanner", () => {
  it("shows a red banner with the backup and installation links on an end-of-life release", () => {
    hostOsEndOfLifeGet.mockReturnValue({
      data: {
        releaseName: "Debian 11 (bullseye)",
        endOfLifeMonth: "August 2026",
        kernel: "5.10.0-46-amd64",
        canUpgradeInPlace: true
      }
    });
    const view = render();
    const content = text(view.toJSON());

    expect(content).toContain("Debian 11 (bullseye) no longer receives security updates");
    expect(content).toContain(
      "Your Dappnode is based on Debian 11 (bullseye), the Linux operating system that runs underneath it."
    );
    expect(content).toContain("Its security updates stopped in August 2026, so the Linux kernel (5.10.0-46-amd64)");
    expect(content).toContain("This puts this Dappnode and any validator keys on it at risk.");
    expect(content).toContain(
      "The best way to update is to reinstall Dappnode from scratch: create a full backup in System > Backup, install the latest Dappnode from the ISO (this erases the disk), and restore the backup."
    );

    expect(view.root.findByProps({ role: "alert" }).props.className).toContain("alert-danger");

    expect(content).toContain(
      "If you cannot reinstall, you can upgrade the operating system without reinstalling in System > Host."
    );

    const links = view.root.findAllByType("a");
    expect(links).toHaveLength(3);
    expect(links[0].props.href).toBe("/system/backup");
    expect(links[1].props.href).toBe("https://docs.dappnode.io/docs/user/install/overview");
    expect(links[1].props.target).toBe("_blank");
    expect(links[1].props.rel).toBe("noopener noreferrer");
    expect(links[2].props.href).toBe("/system/host");
  });

  it("does not mention the in-place upgrade where it is not available", () => {
    hostOsEndOfLifeGet.mockReturnValue({
      data: {
        releaseName: "Ubuntu 20.04 LTS (focal)",
        endOfLifeMonth: "May 2025",
        kernel: "5.4.0-216-generic",
        canUpgradeInPlace: false
      }
    });
    const view = render();

    expect(text(view.toJSON())).not.toContain("without reinstalling");
    expect(view.root.findAllByType("a")).toHaveLength(2);
  });

  it("cannot be dismissed", () => {
    hostOsEndOfLifeGet.mockReturnValue({
      data: {
        releaseName: "Debian 11 (bullseye)",
        endOfLifeMonth: "August 2026",
        kernel: "5.10.0-46-amd64",
        canUpgradeInPlace: true
      }
    });

    expect(render().root.findAllByType("button")).toHaveLength(0);
  });

  it("renders nothing when the release is supported or unknown", () => {
    hostOsEndOfLifeGet.mockReturnValue({ data: null });

    expect(render().toJSON()).toBe(null);
  });

  it("renders nothing while loading or when the host info cannot be read", () => {
    hostOsEndOfLifeGet.mockReturnValue({ data: undefined, error: new Error("host scripts unavailable") });

    expect(render().toJSON()).toBe(null);
  });
});
