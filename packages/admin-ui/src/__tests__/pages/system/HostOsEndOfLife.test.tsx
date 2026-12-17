import React from "react";
import { act, create, type ReactTestRenderer, type ReactTestRendererJSON } from "react-test-renderer";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostOsEndOfLife } from "../../../pages/system/components/Host/HostOsEndOfLife";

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
      <MemoryRouter initialEntries={["/system/host"]}>
        <HostOsEndOfLife />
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

describe("System > Host > HostOsEndOfLife", () => {
  it("shows a red warning with the backup and installation links on an end-of-life release", () => {
    hostOsEndOfLifeGet.mockReturnValue({
      data: { releaseName: "Debian 11 (bullseye)", endOfLifeMonth: "August 2026", kernel: "5.10.0-46-amd64" }
    });
    const view = render();
    const content = text(view.toJSON());

    expect(content).toContain("OPERATING SYSTEM");
    expect(content).toContain("Debian 11 (bullseye) no longer receives security updates. They stopped in August 2026.");
    expect(content).toContain("Its Linux kernel (5.10.0-46-amd64) and system packages no longer get fixes");
    expect(content).toContain("This puts this Dappnode and any validator keys on it at risk.");
    expect(content).toContain("Reinstalling erases the disk, so first create a full backup in System > Backup");

    expect(view.root.findByProps({ role: "alert" }).props.className).toContain("alert-danger");

    const links = view.root.findAllByType("a");
    expect(links).toHaveLength(2);
    expect(links[0].props.href).toBe("/system/backup");
    expect(links[1].props.href).toBe("https://docs.dappnode.io/docs/user/install/overview");
    expect(links[1].props.target).toBe("_blank");
    expect(links[1].props.rel).toBe("noopener noreferrer");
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
