import type { AgeToCome } from "@/generated/prisma/client";

/** The age groups the Board may record for someone whose exact age is still owed. */
export const AGE_GROUP_CHOICES: readonly { group: AgeToCome; label: string }[] = [
  { group: "ADULT", label: "Adult, exact age to come" },
  { group: "CHILD", label: "Child, birthdate to come" },
];

export const AGE_GROUP_DESCRIPTION = "A lead of their household gives it at their next sign-in, before they can use the app.";

export type HouseholdRef = {
  id: number;
  name: string | null;
  householdMembers: { id: number; name: string | null; email: string | null; isHouseholdLead?: boolean }[];
};

export type PersonRow = {
  id: number;
  name: string | null;
  email: string | null;
  phone: string | null;
  dateOfBirth?: string | null;
  isDeclaredAdult?: boolean;
  ageToCome?: AgeToCome | null;
  lastBackgroundCheck?: string | null;
  household?: HouseholdRef | null;
  isSysadmin?: boolean;
  isBoardMember?: boolean;
  isKeyholder?: boolean;
  isBackgroundCheckReviewer?: boolean;
  isOperations?: boolean;
  isInventoryManager?: boolean;
  isFinance?: boolean;
  isKeyVolunteer?: boolean;
};

export type SortColumn = "id" | "name" | "email" | "household";

export type EditForm = { name: string; email: string; phone: string; isDeclaredAdult: boolean; ageToCome: AgeToCome | null; emailChangeReason: string };
