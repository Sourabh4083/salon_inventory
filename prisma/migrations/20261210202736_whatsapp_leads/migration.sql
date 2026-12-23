-- AlterTable
ALTER TABLE "BusinessSettings" ADD COLUMN     "replyTargetMinutes" INTEGER NOT NULL DEFAULT 15,
ADD COLUMN     "shopClosesAt" TEXT NOT NULL DEFAULT '20:00',
ADD COLUMN     "shopOpensAt" TEXT NOT NULL DEFAULT '10:00',
ADD COLUMN     "summaryPhones" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "Chat" ADD COLUMN     "awaitingSince" TIMESTAMPTZ(3),
ADD COLUMN     "lastAdHeadline" TEXT,
ADD COLUMN     "lastAdId" TEXT,
ADD COLUMN     "replyDueAt" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "EnquiryCall" ADD COLUMN     "viaChat" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "MetaAd" (
    "adId" TEXT NOT NULL,
    "adName" TEXT,
    "adsetName" TEXT,
    "campaignId" TEXT,
    "campaignName" TEXT,
    "fetchedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "MetaAd_pkey" PRIMARY KEY ("adId")
);

-- CreateIndex
CREATE INDEX "MetaAd_campaignId_idx" ON "MetaAd"("campaignId");

-- CreateIndex
CREATE INDEX "Chat_replyDueAt_idx" ON "Chat"("replyDueAt");

-- Backfill: open chats where the customer wrote after our last reply are waiting since that
-- first unanswered message (due 15 minutes later; new messages use shop hours).
UPDATE "Chat" c SET "awaitingSince" = w.first_in, "replyDueAt" = w.first_in + INTERVAL '15 minutes'
FROM (
  SELECT m."chatId", MIN(m."at") AS first_in
  FROM "ChatMessage" m
  WHERE m."direction" = 'IN' AND m."fromHistory" = false
    AND m."at" > COALESCE((SELECT MAX(o."at") FROM "ChatMessage" o WHERE o."chatId" = m."chatId" AND o."direction" = 'OUT'), '-infinity')
  GROUP BY m."chatId"
) w
WHERE c."id" = w."chatId" AND c."status" = 'OPEN';

-- The latest ad each customer messaged from.
UPDATE "Chat" c SET "lastAdId" = a."adId", "lastAdHeadline" = a."adHeadline"
FROM (
  SELECT DISTINCT ON ("customerId") "customerId", "adId", "adHeadline"
  FROM "CustomerContact" WHERE "adId" IS NOT NULL
  ORDER BY "customerId", "receivedAt" DESC
) a
WHERE c."customerId" = a."customerId";
