import { Text } from "@mantine/core";

/** A text's length against its limit, shown from 90% of the limit so that a paste cut by `maxLength` is noticed. */
export function LengthCount({ value, max }: { value: string; max: number }) {
  if (value.length < max * 0.9) return null;
  return (
    <Text size="xs" c="dimmed" mt={4}>
      {value.length.toLocaleString()} of {max.toLocaleString()} characters
    </Text>
  );
}
