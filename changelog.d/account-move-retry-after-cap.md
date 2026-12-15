### Fixed
- Account-move retries now cap `Retry-After` waits (both integer seconds and HTTP dates) at 60 seconds (`SERVICE_RETRY_MAX_MS`), preventing 32-bit timer overflow and multi-hour stalls when the account service or a proxy answers 429/503 with a large delay.
