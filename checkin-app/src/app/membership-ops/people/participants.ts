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

export type EditForm = { name: string; email: string; phone: string; isDeclaredAdult: boolean; emailChangeReason: string };
