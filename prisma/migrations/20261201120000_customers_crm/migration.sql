-- CreateEnum
CREATE TYPE "LeadSource" AS ENUM ('WHATSAPP_AD', 'WHATSAPP_ORGANIC', 'WALK_IN', 'PHONE_CALL', 'JUSTDIAL', 'INSTAGRAM', 'FACEBOOK', 'GOOGLE', 'REFERRAL', 'OTHER');

-- AlterEnum
ALTER TYPE "CallResult" ADD VALUE 'WHATSAPP_SENT';

-- AlterTable
ALTER TABLE "BusinessSettings" ADD COLUMN     "missYouMessage" TEXT,
ADD COLUMN     "paymentMessage" TEXT,
ADD COLUMN     "replaceMessage" TEXT,
ADD COLUMN     "serviceMessage" TEXT;

-- AlterTable
ALTER TABLE "Expense" ADD COLUMN     "forAds" BOOLEAN NOT NULL DEFAULT false;

-- DropTable
DROP TABLE "CustomerInfo";

-- DropEnum
DROP TYPE "CustomerSource";

-- CreateTable
CREATE TABLE "Customer" (
    "id" TEXT NOT NULL,
    "phoneKey" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "name" TEXT,
    "source" "LeadSource" NOT NULL DEFAULT 'OTHER',
    "firstContactAt" TIMESTAMPTZ(3) NOT NULL,
    "adId" TEXT,
    "adHeadline" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "notes" TEXT,
    "birthday" TIMESTAMPTZ(3),
    "lastMessageAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Customer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomerContact" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "channel" "LeadSource" NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL,
    "waMessageId" TEXT,
    "text" TEXT,
    "adId" TEXT,
    "adHeadline" TEXT,
    "adUrl" TEXT,
    "ctwaClid" TEXT,

    CONSTRAINT "CustomerContact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Customer_phoneKey_key" ON "Customer"("phoneKey");

-- CreateIndex
CREATE INDEX "Customer_source_firstContactAt_idx" ON "Customer"("source", "firstContactAt");

-- CreateIndex
CREATE INDEX "Customer_firstContactAt_idx" ON "Customer"("firstContactAt");

-- CreateIndex
CREATE UNIQUE INDEX "CustomerContact_waMessageId_key" ON "CustomerContact"("waMessageId");

-- CreateIndex
CREATE INDEX "CustomerContact_customerId_receivedAt_idx" ON "CustomerContact"("customerId", "receivedAt");

-- CreateIndex
CREATE INDEX "CustomerContact_receivedAt_idx" ON "CustomerContact"("receivedAt");

-- AddForeignKey
ALTER TABLE "CustomerContact" ADD CONSTRAINT "CustomerContact_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: one customer per phone number already on a bill or in the Calls list.
-- The earliest contact decides the source: a bill = walked in; a lead from the Calls list
-- (where it came from was never written down) = not known. The newest name and number win.
WITH touches AS (
    SELECT "customerPhoneKey" AS key, "customerPhone" AS phone, "customerName" AS name, "createdAt" AS at, 'WALK_IN'::"LeadSource" AS src
    FROM "Bill" WHERE "customerPhoneKey" IS NOT NULL AND "customerPhone" IS NOT NULL
    UNION ALL
    SELECT "phoneKey", "phone", "name", "createdAt", 'OTHER'::"LeadSource"
    FROM "Enquiry" WHERE "kind" = 'LEAD'
),
first_touch AS (SELECT DISTINCT ON (key) key, src, at FROM touches ORDER BY key, at ASC),
latest AS (SELECT DISTINCT ON (key) key, phone FROM touches ORDER BY key, at DESC),
named AS (SELECT DISTINCT ON (key) key, name FROM touches WHERE name IS NOT NULL AND name <> '' ORDER BY key, at DESC)
INSERT INTO "Customer" ("id", "phoneKey", "phone", "name", "source", "firstContactAt", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, f.key, l.phone, n.name, f.src, f.at, f.at, CURRENT_TIMESTAMP
FROM first_touch f
JOIN latest l ON l.key = f.key
LEFT JOIN named n ON n.key = f.key;

