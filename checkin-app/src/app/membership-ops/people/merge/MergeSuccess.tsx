import { Button, Card, Group, Text, Title } from "@mantine/core";
import type { HouseholdArchive } from "./mergeView";

export function MergeSuccess({ householdArchive, onMergeMore, onBack }: {
  householdArchive: HouseholdArchive | null;
  onMergeMore: () => void;
  onBack: () => void;
}) {
  return (
    <Card withBorder radius="md" padding="xl" ta="center" style={{ borderColor: "var(--mantine-color-green-6)" }} maw={1000} mx="auto">
      <Title order={2} c="green" mb="md">Merge Successful!</Title>
      <Text mb="lg">The two people have been successfully merged.</Text>
      {householdArchive && (
        <Text mb="lg">
          {householdArchive.archived
            ? `${householdArchive.name} is archived.`
            : `Someone joined ${householdArchive.name} during the merge, so it was not archived.`}
        </Text>
      )}
      <Group justify="center">
        <Button variant="default" onClick={onMergeMore}>Merge More</Button>
        <Button onClick={onBack}>Back to People</Button>
      </Group>
    </Card>
  );
}
