-- AlterEnum
ALTER TYPE "EnquiryStatus" ADD VALUE 'FINISHED';

-- AlterTable
ALTER TABLE "BusinessSettings" ADD COLUMN     "replaceAgainMessage" TEXT;

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "missYouMsgAt" TIMESTAMPTZ(3),
ADD COLUMN     "paymentMsgAt" TIMESTAMPTZ(3),
ADD COLUMN     "servicesElsewhere" BOOLEAN NOT NULL DEFAULT false;

-- Replacement now comes 9 months after buying (was 7): open replacement reminders
-- for purchases less than 9 months old move to the 9-month date.
UPDATE "Enquiry" e
SET "nextCallOn" = b."createdAt" + INTERVAL '9 months', "comingOn" = NULL
FROM "Bill" b
WHERE e."sourceBillId" = b."id"
  AND e."kind" = 'REPLACE'
  AND e."status" IN ('NEW', 'NO_ANSWER', 'CALL_BACK', 'COMING')
  AND b."createdAt" + INTERVAL '9 months' > CURRENT_TIMESTAMP;
