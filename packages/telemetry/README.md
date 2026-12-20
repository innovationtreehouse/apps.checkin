# @checkin/telemetry

Shared structured logging. Stateless and dependency-light (no DB, no AWS SDK), so any
function or package can import it and log the same *shape*.

## What's here

- **`logger`** — minimal structured-JSON logger + `newCorrelationId()`. The fleet-wide
  canonical version; `@checkin/s-ingest-core` re-exports it. An `Error` in the fields
  is logged with its message and stack passed through `redactSecrets` from `@checkin/utils`.

```ts
import { logger, newCorrelationId } from "@checkin/telemetry";

logger.warn("stale sync run reaped", { storeId, correlationId: newCorrelationId() });
```
