import React from "react";
import Alert from "react-bootstrap/esm/Alert";
import { PackageBackupFailedItem } from "@dappnode/types";

/** Items that a backup or restore left out, although it finished */
export function FailedItems({ title, items }: { title: string; items: PackageBackupFailedItem[] }) {
  if (items.length === 0) return null;
  return (
    <Alert variant="warning">
      <div>{title}</div>
      <ul>
        {items.map(({ name, reason }) => (
          <li key={name}>
            {name}: {reason}
          </li>
        ))}
      </ul>
    </Alert>
  );
}
