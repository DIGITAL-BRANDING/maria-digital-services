-- Keeps the Providers admin page's JSONB account and legacy service lookups
-- indexed as transaction history grows. Status is included so the grouped
-- counts can be served from the indexes where PostgreSQL's visibility map
-- allows an index-only scan.
-- Drop a possible partial result from a previous interrupted attempt before
-- recreating the indexes. CONCURRENTLY keeps traffic flowing during the build.
DROP INDEX CONCURRENTLY IF EXISTS "Transaction_providerAccount_status_idx";
DROP INDEX CONCURRENTLY IF EXISTS "Transaction_provider_service_status_idx";

CREATE INDEX CONCURRENTLY "Transaction_providerAccount_status_idx"
ON "Transaction" (("metadata" ->> 'provider_account'), "status");

CREATE INDEX CONCURRENTLY "Transaction_provider_service_status_idx"
ON "Transaction" ("provider", ("metadata" ->> 'service'), "status");
