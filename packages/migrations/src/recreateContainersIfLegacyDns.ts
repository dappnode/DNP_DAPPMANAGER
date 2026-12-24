import { logs } from "@dappnode/logger";
import { listPackages, docker, dockerComposeUpPackage, getContainersStatus } from "@dappnode/dockerapi";
import { getDockerComposePath } from "@dappnode/utils";
import { params } from "@dappnode/params";
import { PackageContainer } from "@dappnode/types";

/**
 * Recreate docker containers if legacy dns is still set in runtime.
 * The dns is removed from the compose files by the docker network configs daemon,
 * so a package may need one more dappmanager restart to be recreated without it.
 * The services that are stopped stay stopped.
 * Skip for dappmanager container to avoid dangerous restart loops
 */
export async function recreateContainersIfLegacyDns(): Promise<void> {
  const pkgs = await listPackages();

  await Promise.all(
    pkgs.map(async (pkg) => {
      if (pkg.dnpName === params.dappmanagerDnpName) return;

      const hasLegacyDns = await pkgHasLegacyDns(pkg.containers);

      if (hasLegacyDns) {
        // containers must be recreated
        logs.info(`pkg ${pkg.dnpName} has legacy dns, recreating it...`);
        await dockerComposeUpPackage({
          composeArgs: { dnpName: pkg.dnpName, composePath: getDockerComposePath(pkg.dnpName, pkg.isCore) },
          upAll: false,
          containersStatus: () => getContainersStatus({ dnpName: pkg.dnpName })
        });
      }
    })
  );
}

async function pkgHasLegacyDns(containers: PackageContainer[]): Promise<boolean> {
  for (const c of containers) {
    try {
      const dns = (await docker.getContainer(c.containerName).inspect()).HostConfig.Dns;
      if (dns && dns.includes(params.DOCKER_LEGACY_DNS)) return true;

      return false;
    } catch (e) {
      // continue with migration on error
      logs.error(`Error inspecting container ${c.containerName}: ${e}`);
      return false;
    }
  }
  return false;
}
