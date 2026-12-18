import React, { useState } from "react";
import { api, useApi } from "api";
import { EthRpcEndpointStatus } from "@dappnode/types";
import Card from "components/Card";
import SubTitle from "components/SubTitle";
import Input from "components/Input";
import Button from "components/Button";
import Ok from "components/Ok";
import ErrorView from "components/ErrorView";
import { withToastNoThrow } from "components/toast/Toast";
import { confirm } from "components/ConfirmDialog";
import "./ethereum.scss";

/**
 * Ethereum mainnet nodes used to find and verify Dappnode packages.
 * The user can add their own nodes; Dappnode's own node is never listed.
 */
const Ethereum: React.FC = () => {
  const endpoints = useApi.ethRpcEndpointsGet();
  const [url, setUrl] = useState("");
  const [adding, setAdding] = useState(false);

  const data = endpoints.data;
  const listIsFull = data ? data.userEndpoints.length >= data.maxUserEndpoints : false;

  async function addEndpoint() {
    if (!url.trim() || adding) return;
    setAdding(true);
    await withToastNoThrow(
      async () => {
        await api.ethRpcEndpointAdd({ secretUrl: url.trim() });
        setUrl("");
        await endpoints.revalidate();
      },
      { message: "Checking the node...", onSuccess: "Node added" }
    );
    setAdding(false);
  }

  function removeEndpoint(id: string, host: string) {
    confirm({
      title: `Remove ${host}?`,
      text: "Dappnode will stop using this node to find packages.",
      label: "Remove",
      variant: "danger",
      onClick: () =>
        withToastNoThrow(
          async () => {
            await api.ethRpcEndpointRemove({ id });
            await endpoints.revalidate();
          },
          { message: "Removing node...", onSuccess: "Node removed" }
        )
    });
  }

  return (
    <>
      <SubTitle>Ethereum nodes</SubTitle>
      <div className="section-spacing">
        <Card>
          <div>
            Dappnode reads the list of packages and their versions from Ethereum mainnet. It uses your own Ethereum node
            when it is installed and synced. You can add other mainnet nodes here, for example a node on another machine
            or a third-party RPC service.
          </div>
          <div>
            Nodes are tried from top to bottom, after your own node. If none is available, Dappnode&apos;s own node is
            used.
          </div>
        </Card>

        {data ? (
          <Card spacing>
            <div className="eth-node-list">
              <div className="eth-node">
                <NodeName name="Your Dappnode's Ethereum node" status={data.localNode} />
                <NodeStatus status={data.localNode} notUsableText="Not installed or not synced" />
              </div>

              {data.userEndpoints.map(({ id, host, ...status }) => (
                <div className="eth-node" key={id}>
                  <NodeName name={host} status={status} />
                  <NodeStatus status={status} notUsableText="Not usable" />
                  <Button variant="outline-danger" onClick={() => removeEndpoint(id, host)}>
                    Remove
                  </Button>
                </div>
              ))}
            </div>

            <hr />

            <Input
              placeholder="https://my-node.example.com:8545"
              value={url}
              onValueChange={setUrl}
              onEnterPress={addEndpoint}
              lock={listIsFull}
              autoComplete="off"
              append={
                <Button variant="dappnode" onClick={addEndpoint} disabled={!url.trim() || adding || listIsFull}>
                  Add node
                </Button>
              }
            />
            <div className="eth-node-help">
              {listIsFull
                ? `You can add up to ${data.maxUserEndpoints} nodes. Remove one to add another.`
                : "Enter the HTTP URL of an Ethereum mainnet node. It must be synced. Only the host name is shown after you add it."}
            </div>
          </Card>
        ) : endpoints.error ? (
          <ErrorView error={endpoints.error} hideIcon red />
        ) : (
          <Ok loading msg="Checking Ethereum nodes..." />
        )}
      </div>
    </>
  );
};

function NodeName({ name, status }: { name: string; status: EthRpcEndpointStatus }) {
  return (
    <div>
      <div className="eth-node-name">{name}</div>
      {!status.ok && status.error ? <div className="eth-node-help">{status.error}</div> : null}
    </div>
  );
}

function NodeStatus({ status, notUsableText }: { status: EthRpcEndpointStatus; notUsableText: string }) {
  return status.ok ? <Ok ok msg="Working" /> : <Ok warning msg={notUsableText} />;
}

export default Ethereum;
