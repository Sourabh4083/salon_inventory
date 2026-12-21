-- CreateEnum
CREATE TYPE "ChatStatus" AS ENUM ('OPEN', 'DONE');

-- CreateEnum
CREATE TYPE "ChatDirection" AS ENUM ('IN', 'OUT');

-- CreateEnum
CREATE TYPE "ChatOrigin" AS ENUM ('CUSTOMER', 'APP', 'PHONE');

-- CreateEnum
CREATE TYPE "ChatMessageStatus" AS ENUM ('PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'RECEIVED');

-- AlterTable
ALTER TABLE "BusinessSettings" ADD COLUMN     "quickReplies" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "Chat" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "status" "ChatStatus" NOT NULL DEFAULT 'OPEN',
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "lastMessageAt" TIMESTAMPTZ(3) NOT NULL,
    "lastMessagePreview" TEXT,
    "lastIncomingAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Chat_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChatMessage" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "direction" "ChatDirection" NOT NULL,
    "origin" "ChatOrigin" NOT NULL,
    "waMessageId" TEXT,
    "type" TEXT NOT NULL,
    "text" TEXT,
    "mediaId" TEXT,
    "mediaMime" TEXT,
    "templateName" TEXT,
    "status" "ChatMessageStatus" NOT NULL,
    "error" TEXT,
    "fromHistory" BOOLEAN NOT NULL DEFAULT false,
    "sentById" TEXT,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ChatMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_ChatEmployees" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_ChatEmployees_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE UNIQUE INDEX "Chat_customerId_key" ON "Chat"("customerId");

-- CreateIndex
CREATE INDEX "Chat_status_lastMessageAt_idx" ON "Chat"("status", "lastMessageAt");

-- CreateIndex
CREATE INDEX "Chat_lastMessageAt_idx" ON "Chat"("lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "ChatMessage_waMessageId_key" ON "ChatMessage"("waMessageId");

-- CreateIndex
CREATE INDEX "ChatMessage_chatId_at_idx" ON "ChatMessage"("chatId", "at");

-- CreateIndex
CREATE INDEX "_ChatEmployees_B_index" ON "_ChatEmployees"("B");

-- AddForeignKey
ALTER TABLE "Chat" ADD CONSTRAINT "Chat_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatMessage" ADD CONSTRAINT "ChatMessage_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "Chat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChatMessage" ADD CONSTRAINT "ChatMessage_sentById_fkey" FOREIGN KEY ("sentById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ChatEmployees" ADD CONSTRAINT "_ChatEmployees_A_fkey" FOREIGN KEY ("A") REFERENCES "Chat"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_ChatEmployees" ADD CONSTRAINT "_ChatEmployees_B_fkey" FOREIGN KEY ("B") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: every customer who already messaged us gets a chat holding those messages.
INSERT INTO "Chat" ("id", "customerId", "status", "unreadCount", "lastMessageAt", "lastMessagePreview", "lastIncomingAt", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, c."customerId", 'OPEN', 0, c.last_at, left(c.last_text, 120), c.last_at, c.first_at, CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON ("customerId") "customerId", "receivedAt" AS last_at, "text" AS last_text,
         min("receivedAt") OVER (PARTITION BY "customerId") AS first_at
  FROM "CustomerContact"
  ORDER BY "customerId", "receivedAt" DESC
) c;

INSERT INTO "ChatMessage" ("id", "chatId", "direction", "origin", "waMessageId", "type", "text", "status", "at", "createdAt")
SELECT gen_random_uuid()::text, ch."id", 'IN', 'CUSTOMER', cc."waMessageId", 'text', cc."text", 'RECEIVED', cc."receivedAt", cc."receivedAt"
FROM "CustomerContact" cc
JOIN "Chat" ch ON ch."customerId" = cc."customerId";
