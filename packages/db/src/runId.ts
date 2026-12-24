import crypto from "crypto";

/** Changes every time the dappmanager starts */
export const currentRunId = crypto.randomUUID();
