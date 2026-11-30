---
applyTo: "packages/types/src/routes.ts,packages/dappmanager/src/calls/**/*.ts,packages/admin-ui/src/**/*.tsx"
---

## Creating a New Frontend-Backend API Call

- **Definition:** A frontend-backend API call is any function that fetches or sends data between the frontend (`admin-ui`) and backend (`dappmanager`), e.g., REST, GraphQL, or RPC endpoints.

### 1. Define API Call Logic
- Create a new file under `packages/dappmanager/src/calls/` with a descriptive, camelCase name (e.g., `getHostUptime.ts`).
- If logic becomes complex or reusable, import code from shared modules instead of implementing all logic in `dappmanager`.

**Example:**
```ts
// packages/dappmanager/src/calls/getHostUptime.ts
import { shellHost } from "@dappnode/utils";

export async function getHostUptime(): Promise<string> {
  return await shellHost("uptime -- -p");
}

```

### 2. Register the API Call
- Add a corresponding route/type/interface to `packages/types/src/routes.ts` so it can be used by the frontend.
- Use camelCase for route names and document the request/response types.

**Example:**
```ts
// packages/types/src/routes.ts
  getHostUptime: () => Promise<string>;
```

### 3. Use the API Call in the Frontend
- In `packages/admin-ui/src/`, import and use the API call according to the route definition.

**Example:**
```tsx
// packages/admin-ui/src/hooks/useHostUptime.tsx
import { useApi } from "api";
import { useEffect } from "react";

/**
 * Fetches the host uptime from api.getHostUptime() and refreshes it every minute
 */
export function useHostUptime(): string | undefined {
  const hostUptime = useApi.getHostUptime();

  useEffect(() => {
    const interval = setInterval(hostUptime.revalidate, 60 * 1000);
    return () => {
      clearInterval(interval);
    };
  }, [hostUptime]);

  return hostUptime.data;
}
```

### 4. Guidelines
- Do not place full API logic inside the dappmanager module; use imports for shared code when code becomes complex.
- Document new APIs in the README or main docs if needed.
- Follow existing naming and file structure conventions.