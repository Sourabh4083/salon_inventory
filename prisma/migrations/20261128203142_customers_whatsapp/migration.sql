-- CreateEnum
CREATE TYPE "CustomerSource" AS ENUM ('META_AD', 'WHATSAPP', 'JUSTDIAL', 'WALK_IN', 'OTHER');

-- DropForeignKey
ALTER TABLE "Enquiry" DROP CONSTRAINT "Enquiry_createdById_fkey";

-- AlterTable
ALTER TABLE "Enquiry" ALTER COLUMN "createdById" DROP NOT NULL;

-- CreateTable
CREATE TABLE "CustomerInfo" (
    "phoneKey" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "name" TEXT,
    "source" "CustomerSource",
    "adHeadline" TEXT,
    "firstMessage" TEXT,
    "firstMessageAt" TIMESTAMPTZ(3),
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "CustomerInfo_pkey" PRIMARY KEY ("phoneKey")
);

-- CreateIndex
CREATE INDEX "CustomerInfo_source_createdAt_idx" ON "CustomerInfo"("source", "createdAt");

-- CreateIndex
CREATE INDEX "CustomerInfo_createdAt_idx" ON "CustomerInfo"("createdAt");

-- AddForeignKey
ALTER TABLE "Enquiry" ADD CONSTRAINT "Enquiry_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
