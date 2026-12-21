import { describe, it, expect } from "vitest";
import { getWarningToShow } from "pages/installer/components/Steps/Warnings";

const warnings = {
  onInstall: "install text",
  onPatchUpdate: "patch text",
  onMinorUpdate: "minor text",
  onMajorUpdate: "major text"
};

describe("installer > getWarningToShow", () => {
  it("shows the install warning before a first install", () => {
    expect(getWarningToShow({ warnings, isInstalled: false, updateType: null })).toEqual({
      title: "Installation Warning",
      text: "install text"
    });
  });

  it("shows the warning of the update type before an update, never the install one", () => {
    expect(getWarningToShow({ warnings, isInstalled: true, updateType: "patch" })?.text).toBe("patch text");
    expect(getWarningToShow({ warnings, isInstalled: true, updateType: "minor" })?.text).toBe("minor text");
    expect(getWarningToShow({ warnings, isInstalled: true, updateType: "major" })?.text).toBe("major text");
  });

  it("shows nothing when no warning applies, so the step is skipped", () => {
    expect(getWarningToShow({ warnings: undefined, isInstalled: false, updateType: null })).toBeNull();
    expect(getWarningToShow({ warnings: { onMajorUpdate: "major text" }, isInstalled: false })).toBeNull();
    expect(
      getWarningToShow({ warnings: { onMajorUpdate: "major text" }, isInstalled: true, updateType: "patch" })
    ).toBeNull();
    expect(
      getWarningToShow({ warnings: { onInstall: "install text" }, isInstalled: true, updateType: "minor" })
    ).toBeNull();
    // Reinstalling the same version: there is no update type
    expect(getWarningToShow({ warnings, isInstalled: true, updateType: null })).toBeNull();
  });
});
