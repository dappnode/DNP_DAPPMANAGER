import "mocha";
import { expect } from "chai";
import { parseUpnpErrors, UPnPErrors } from "../../src/upnpError.js";

describe("upnpc: parseUpnpErrors", () => {
  const command =
    "Command failed: docker run --rm --net=host --entrypoint=/usr/bin/upnpc dappmanager.dnp.dappnode.eth:0.2.130 -l";

  const testCases: { name: string; output: string; type: UPnPErrors }[] = [
    {
      name: "no UPnP device in the network",
      output: `${command}\nNo IGD UPnP Device found on the network !\n`,
      type: UPnPErrors.UPNP_NOT_AVAILABLE
    },
    {
      name: "UPnP devices but no valid gateway",
      output: `${command}\nNo valid UPNP Internet Gateway Device found.\n`,
      type: UPnPErrors.UPNP_NOT_AVAILABLE
    },
    {
      name: "closing a port that is not open",
      output: "UPNP_DeletePortMapping() failed with code : 714",
      type: UPnPErrors.UPNP_NOT_PORT
    },
    {
      name: "docker error not related to UPnP",
      output: `${command}\nCannot connect to the Docker daemon at unix:///var/run/docker.sock.`,
      type: UPnPErrors.UNKNOWN
    }
  ];

  for (const { name, output, type } of testCases) {
    it(`Classifies: ${name}`, () => {
      const error = parseUpnpErrors(output);
      expect(UPnPErrors[error.typeUpnpError]).to.equal(UPnPErrors[type]);
      // list() parses the error of upnpcCommand() again, the type must not change
      expect(UPnPErrors[parseUpnpErrors(error.message).typeUpnpError]).to.equal(UPnPErrors[type]);
    });
  }
});
