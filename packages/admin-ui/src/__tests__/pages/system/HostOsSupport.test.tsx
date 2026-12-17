import React from "react";
import { act, create, type ReactTestRenderer, type ReactTestRendererJSON } from "react-test-renderer";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostOsSupport as HostOsSupportData } from "@dappnode/types";
import { HostOsSupport, HostOsSupportView } from "../../../pages/system/components/Host/HostOsSupport";

const { hostOsSupportGet } = vi.hoisted(() => ({ hostOsSupportGet: vi.fn() }));
vi.mock("api", () => ({ useApi: { hostOsSupportGet } }));

const endOfLife: HostOsSupportData = {
  status: "end-of-life",
  os: "debian",
  versionCodename: "bullseye",
  kernel: "5.10.0-46-amd64",
  releaseName: "Debian 11 (bullseye)",
  endOfLifeDate: "2026-08-31"
};

const supported: HostOsSupportData = {
  status: "supported",
  os: "debian",
  versionCodename: "bookworm",
  kernel: "6.1.0-50-amd64",
  releaseName: "Debian 12 (bookworm)",
  endOfLifeDate: "2028-06-30"
};

const unknown: HostOsSupportData = {
  status: "unknown",
  os: "debian",
  versionCodename: "forky",
  kernel: "6.17.10+deb14-amd64"
};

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
    renderer = create(<MemoryRouter initialEntries={["/system/host"]}>{element}</MemoryRouter>);
  });
  return renderer!;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  hostOsSupportGet.mockReset();
});

describe("System > Host > HostOsSupportView", () => {
  it("warns in red on an end-of-life release and points to the backup and the installation guide", () => {
    const view = render(<HostOsSupportView support={endOfLife} />);
    const content = text(view.toJSON());

    expect(content).toContain("No longer receives security updates");
    expect(content).toContain("Debian 11 (bullseye) stopped receiving security updates in August 2026.");
    expect(content).toContain("This puts this Dappnode and any validator keys on it at risk.");
    expect(content).toContain("Reinstalling erases the disk, so first create a full backup in System > Backup");
    expect(content).toContain("Operating system: Debian 11 (bullseye)");
    expect(content).toContain("Kernel: 5.10.0-46-amd64");
    expect(content).not.toContain("Receives security updates until");
    expect(content).not.toContain("cannot tell");

    const alert = view.root.findByProps({ role: "alert" });
    expect(alert.props.className).toContain("alert-danger");

    const [backupLink, guideLink] = view.root.findAllByType("a");
    expect(view.root.findAllByType("a")).toHaveLength(2);
    expect(backupLink.props.href).toBe("/system/backup");
    expect(text(backupLink.children as unknown as ReactTestRendererJSON[])).toBe("System > Backup");
    expect(guideLink.props.href).toBe("https://docs.dappnode.io/docs/user/install/overview");
    expect(guideLink.props.target).toBe("_blank");
    expect(guideLink.props.rel).toBe("noopener noreferrer");
  });

  it("shows until when a supported release receives updates, without a warning", () => {
    const view = render(<HostOsSupportView support={supported} />);
    const content = text(view.toJSON());

    expect(content).toContain("Operating system: Debian 12 (bookworm)");
    expect(content).toContain("Kernel: 6.1.0-50-amd64");
    expect(content).toContain("Receives security updates until June 2028");
    expect(content).not.toContain("No longer receives security updates");
    expect(view.root.findAllByType("a")).toHaveLength(0);
  });

  it("makes no claim about an unknown release", () => {
    const view = render(<HostOsSupportView support={unknown} />);
    const content = text(view.toJSON());

    expect(content).toContain("Operating system: debian forky");
    expect(content).toContain("Kernel: 6.17.10+deb14-amd64");
    expect(content).toContain("Dappnode cannot tell whether this release still receives security updates");
    expect(content).not.toContain("No longer receives security updates");
    expect(content).not.toContain("Receives security updates until");
  });
});

describe("System > Host > HostOsSupport", () => {
  it("shows a loading state until the host answers", () => {
    hostOsSupportGet.mockReturnValue({ data: undefined, error: undefined, isValidating: true });

    expect(text(render(<HostOsSupport />).toJSON())).toContain("Checking operating system support...");
  });

  it("shows the error when the host info cannot be read", () => {
    hostOsSupportGet.mockReturnValue({ data: undefined, error: new Error("host scripts unavailable") });
    const content = text(render(<HostOsSupport />).toJSON());

    expect(content).toContain("host scripts unavailable");
    expect(content).not.toContain("Operating system:");
  });

  it("renders the support data once loaded", () => {
    hostOsSupportGet.mockReturnValue({ data: endOfLife, error: undefined });

    expect(text(render(<HostOsSupport />).toJSON())).toContain("No longer receives security updates");
  });
});
