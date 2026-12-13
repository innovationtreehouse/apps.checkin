import { useState } from "react";
import { Alert, Button, Card, Group, Text, Title } from "@mantine/core";
import { api } from "@/lib/api";
import { errorMessage } from "@checkin/component-ui";

type ArchiveState = "offered" | "archiving" | "archived" | "declined" | { refused: string };

export function MergeSuccess({ emptied, onMergeMore, onBack }: {
  emptied: { id: number; name: string } | null;
  onMergeMore: () => void;
  onBack: () => void;
}) {
  const [archive, setArchive] = useState<ArchiveState>("offered");

  const archiveEmptied = async (id: number) => {
    setArchive("archiving");
    try {
      await api(`/api/membership-ops/households/${id}/archive`, { method: "POST" });
      setArchive("archived");
    } catch (e) {
      setArchive({ refused: errorMessage(e) });
    }
  };

  return (
    <Card withBorder radius="md" padding="xl" ta="center" style={{ borderColor: "var(--mantine-color-green-6)" }} maw={1000} mx="auto">
      <Title order={2} c="green" mb="md">Merge Successful!</Title>
      <Text mb="lg">The two people have been successfully merged.</Text>
      {emptied && (archive === "offered" || archive === "archiving") && (
        <Alert color="yellow" variant="light" mb="lg" ta="left" title={`${emptied.name} has nobody in it now. Archive it?`}>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setArchive("declined")} disabled={archive === "archiving"}>Keep it</Button>
            <Button onClick={() => archiveEmptied(emptied.id)} loading={archive === "archiving"}>Archive</Button>
          </Group>
        </Alert>
      )}
      {emptied && archive === "archived" && <Text mb="lg">{emptied.name} is archived.</Text>}
      {emptied && typeof archive === "object" && (
        <Alert color="red" variant="light" mb="lg" ta="left" title={`${emptied.name} was not archived`}>
          {archive.refused} The merge is done.
        </Alert>
      )}
      <Group justify="center">
        <Button variant="default" onClick={onMergeMore}>Merge More</Button>
        <Button onClick={onBack}>Back to People</Button>
      </Group>
    </Card>
  );
}
