import { docker, listPackageNoThrow, withComposeLock } from "@dappnode/dockerapi";
import { ComposeFileEditor } from "@dappnode/dockercompose";
import { logs } from "@dappnode/logger";
import { ConsensusClientHoodi, ConsensusClientLukso, ConsensusClientMainnet } from "@dappnode/types";
import { getDockerComposePath } from "@dappnode/utils";

// Prysm on Sepolia is left out: its validator service exits right away on purpose,
// so it would be restarted forever
const prysmDnpNames = [ConsensusClientMainnet.Prysm, ConsensusClientHoodi.Prysm, ConsensusClientLukso.Prysm];

const validatorServiceName = "validator";
const previousPolicy = "on-failure";
const newPolicy = "unless-stopped";

/**
 * Prysm releases may set the restart policy "on-failure" for the validator, so docker does not start it
 * again after a host or docker restart if it exited cleanly. Set the policy of the other clients.
 *
 * The policy is changed in the existing container, which neither restarts a running container nor starts
 * a stopped one, and in the compose file, so it's kept when the container is recreated.
 */
export async function setPrysmValidatorRestartPolicy(): Promise<void> {
  for (const dnpName of prysmDnpNames) {
    try {
      // An operation in progress could recreate the container from the previous compose file
      await withComposeLock(getDockerComposePath(dnpName, false), async () => {
        const validator = (await listPackageNoThrow({ dnpName }))?.containers.find(
          ({ serviceName }) => serviceName === validatorServiceName
        );
        if (!validator) return;

        await updateContainer(validator.containerName);
        updateComposeFile(dnpName);
      });
    } catch (e) {
      // continue with the other packages on error
      logs.error(`Error setting the restart policy of the ${dnpName} validator`, e);
    }
  }
}

async function updateContainer(containerName: string): Promise<void> {
  const container = docker.getContainer(containerName);
  const { HostConfig } = await container.inspect();
  if (HostConfig.RestartPolicy?.Name !== previousPolicy) return;

  logs.info(`Setting the restart policy of the container ${containerName} to ${newPolicy}`);
  await container.update({ RestartPolicy: { Name: newPolicy } });
}

function updateComposeFile(dnpName: string): void {
  const compose = new ComposeFileEditor(dnpName, false);
  const service = compose.compose.services[validatorServiceName];
  if (service?.restart !== previousPolicy) return;

  logs.info(`Setting the restart policy of the ${dnpName} validator to ${newPolicy} in the compose file`);
  service.restart = newPolicy;
  compose.write();
}
