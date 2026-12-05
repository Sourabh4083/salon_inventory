-- Owner rules of 2026-12-04: paid Holidays per month = Sundays in the month, no Leave,
-- no weekly Pay extra / Save Holiday choice, and days the whole shop is closed.

-- Leave is no longer used: every old Leave day becomes Absent.
UPDATE "Attendance" SET "status" = 'ABSENT' WHERE "status" = 'LEAVE';

-- Drop the weekly Pay extra / Save Holiday feature.
ALTER TABLE "Attendance" DROP CONSTRAINT "Attendance_savedHolidayId_fkey";
DROP INDEX "Attendance_savedHolidayId_key";
ALTER TABLE "Attendance" DROP COLUMN "leavePaid", DROP COLUMN "savedHolidayId";
DROP TABLE "HolidayWeek";
DROP TYPE "HolidayWeekChoice";

-- AttendanceStatus without LEAVE.
ALTER TYPE "AttendanceStatus" RENAME TO "AttendanceStatus_old";
CREATE TYPE "AttendanceStatus" AS ENUM ('PRESENT', 'HALF_DAY', 'HOLIDAY', 'ABSENT');
ALTER TABLE "Attendance" ALTER COLUMN "status" TYPE "AttendanceStatus" USING ("status"::text::"AttendanceStatus");
DROP TYPE "AttendanceStatus_old";

-- Days the whole shop is closed (paid for everyone).
CREATE TABLE "ShopClosedDay" (
    "id" TEXT NOT NULL,
    "date" TIMESTAMPTZ(3) NOT NULL,
    "note" TEXT,
    "markedById" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShopClosedDay_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ShopClosedDay_date_key" ON "ShopClosedDay"("date");

ALTER TABLE "ShopClosedDay" ADD CONSTRAINT "ShopClosedDay_markedById_fkey" FOREIGN KEY ("markedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
