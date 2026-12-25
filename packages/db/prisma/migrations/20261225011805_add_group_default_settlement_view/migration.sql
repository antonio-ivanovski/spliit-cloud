-- CreateEnum
CREATE TYPE "SettlementView" AS ENUM ('SIMPLIFIED', 'DIRECT');

-- AlterTable
ALTER TABLE "Group" ADD COLUMN     "defaultSettlementView" "SettlementView" NOT NULL DEFAULT 'SIMPLIFIED';
