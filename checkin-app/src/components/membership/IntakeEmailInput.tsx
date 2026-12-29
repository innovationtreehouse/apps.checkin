import { TextInput } from "@mantine/core";

/** One person's email box on an intake form. Read-only for someone already saved: the intake save takes an email only for a new person. */
export default function IntakeEmailInput({ saved, value, onChange }: {
  saved: boolean;
  value: string;
  onChange: (email: string) => void;
}) {
  return (
    <TextInput
      type="email"
      label="Email (optional)"
      description={saved ? "To change this email, go to My Household." : undefined}
      inputWrapperOrder={["label", "input", "description", "error"]}
      readOnly={saved}
      value={value}
      onChange={(e) => onChange(e.currentTarget.value)}
    />
  );
}
