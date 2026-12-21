-- A commit may not leave a household with members but no lead. The check runs at commit,
-- so one transaction may drop a lead and name the next. "Lead" is Person."isHouseholdLead",
-- counted over every Person row of the household, as the System Status count reads it.
BEGIN;

CREATE FUNCTION "household_keeps_a_lead"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    h integer;
BEGIN
    FOREACH h IN ARRAY CASE TG_OP
        WHEN 'INSERT' THEN ARRAY[NEW."householdId"]
        WHEN 'DELETE' THEN ARRAY[OLD."householdId"]
        ELSE ARRAY[OLD."householdId", NEW."householdId"]
    END LOOP
        IF EXISTS (SELECT 1 FROM "Person" WHERE "householdId" = h)
           AND NOT EXISTS (SELECT 1 FROM "Person" WHERE "householdId" = h AND "isHouseholdLead") THEN
            RAISE EXCEPTION 'Household % has members but no lead.', h
                USING ERRCODE = 'check_violation',
                      HINT = 'Make another member its lead in the same transaction.';
        END IF;
    END LOOP;
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "Person_household_keeps_a_lead"
    AFTER INSERT OR DELETE OR UPDATE OF "householdId", "isHouseholdLead" ON "Person"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION "household_keeps_a_lead"();

COMMIT;
