CREATE TABLE "DiscoverySettings" (
    "id" TEXT NOT NULL,
    "apifyEnabled" BOOLEAN NOT NULL DEFAULT false,
    "unofficialEnabled" BOOLEAN NOT NULL DEFAULT false,
    "researchApiEnabled" BOOLEAN NOT NULL DEFAULT false,
    "instagramSessionReady" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DiscoverySettings_pkey" PRIMARY KEY ("id")
);
