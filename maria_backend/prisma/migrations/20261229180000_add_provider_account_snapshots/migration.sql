CREATE TABLE "ProviderAccountSnapshot" (
  "providerAccount" TEXT NOT NULL,
  "balance" DOUBLE PRECISION,
  "fundingDetails" JSONB,
  "subscriptionPlan" JSONB,
  "subscriptionCheckout" JSONB,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ProviderAccountSnapshot_pkey" PRIMARY KEY ("providerAccount")
);
