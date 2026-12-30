ALTER TABLE "PricingSettings"
  ADD COLUMN IF NOT EXISTS "nimcServiceAccount" TEXT NOT NULL DEFAULT 'nimc_aggregator_api';
