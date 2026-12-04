-- CreateEnum
CREATE TYPE "HolidayWeekChoice" AS ENUM ('PAY', 'SAVE');

-- AlterTable
ALTER TABLE "SalaryPayment" ADD COLUMN     "holidayExtraPaid" DECIMAL(12,2);

-- AlterTable
ALTER TABLE "Attendance" ADD COLUMN     "savedHolidayId" TEXT;

-- CreateTable
CREATE TABLE "HolidayWeek" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "weekStart" TIMESTAMPTZ(3) NOT NULL,
    "choice" "HolidayWeekChoice" NOT NULL,
    "decidedById" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "HolidayWeek_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "HolidayWeek_employeeId_weekStart_key" ON "HolidayWeek"("employeeId", "weekStart");

-- CreateIndex
CREATE UNIQUE INDEX "Attendance_savedHolidayId_key" ON "Attendance"("savedHolidayId");

-- AddForeignKey
ALTER TABLE "Attendance" ADD CONSTRAINT "Attendance_savedHolidayId_fkey" FOREIGN KEY ("savedHolidayId") REFERENCES "HolidayWeek"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HolidayWeek" ADD CONSTRAINT "HolidayWeek_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "HolidayWeek" ADD CONSTRAINT "HolidayWeek_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

