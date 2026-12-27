-- Message templates made in Settings, bulk messages, and numbers that want no offers.
CREATE TYPE "BroadcastStatus" AS ENUM ('SENDING', 'PAUSED', 'DONE', 'STOPPED');
CREATE TYPE "BroadcastState" AS ENUM ('QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'UNSURE', 'SKIPPED');

CREATE TABLE "WhatsappTemplate" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "photo" BYTEA,
    "photoMime" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WhatsappTemplate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WhatsappTemplate_name_key" ON "WhatsappTemplate"("name");

CREATE TABLE "Broadcast" (
    "id" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "templateName" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "blanks" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "mediaId" TEXT,
    "mediaMime" TEXT,
    "audience" TEXT NOT NULL,
    "status" "BroadcastStatus" NOT NULL DEFAULT 'SENDING',
    "pauseReason" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Broadcast_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Broadcast_requestKey_key" ON "Broadcast"("requestKey");
CREATE INDEX "Broadcast_createdAt_idx" ON "Broadcast"("createdAt");

CREATE TABLE "BroadcastRecipient" (
    "id" TEXT NOT NULL,
    "broadcastId" TEXT NOT NULL,
    "phoneKey" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "name" TEXT,
    "state" "BroadcastState" NOT NULL DEFAULT 'QUEUED',
    "waMessageId" TEXT,
    "error" TEXT,
    "sentAt" TIMESTAMPTZ(3),
    CONSTRAINT "BroadcastRecipient_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BroadcastRecipient_waMessageId_key" ON "BroadcastRecipient"("waMessageId");
CREATE UNIQUE INDEX "BroadcastRecipient_broadcastId_phoneKey_key" ON "BroadcastRecipient"("broadcastId", "phoneKey");
CREATE INDEX "BroadcastRecipient_broadcastId_state_idx" ON "BroadcastRecipient"("broadcastId", "state");
CREATE INDEX "BroadcastRecipient_phoneKey_idx" ON "BroadcastRecipient"("phoneKey");

CREATE TABLE "OffersOff" (
    "phoneKey" TEXT NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "broadcastId" TEXT,
    CONSTRAINT "OffersOff_pkey" PRIMARY KEY ("phoneKey")
);

ALTER TABLE "ChatMessage" ADD COLUMN "broadcastId" TEXT;

ALTER TABLE "Broadcast" ADD CONSTRAINT "Broadcast_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BroadcastRecipient" ADD CONSTRAINT "BroadcastRecipient_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "Broadcast"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OffersOff" ADD CONSTRAINT "OffersOff_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "Broadcast"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ChatMessage" ADD CONSTRAINT "ChatMessage_broadcastId_fkey" FOREIGN KEY ("broadcastId") REFERENCES "Broadcast"("id") ON DELETE SET NULL ON UPDATE CASCADE;
