"use client";

import { Button, Group, Modal, Textarea } from "@mantine/core";
import type { NotePrompt } from "./trustedAdults";

export function NotePromptModal({ prompt, value, onChange, onClose }: {
    prompt: NotePrompt | null;
    value: string;
    onChange: (value: string) => void;
    onClose: () => void;
}) {
    return (
        <Modal opened={!!prompt} onClose={onClose} title={prompt?.title} centered>
            <Textarea
                data-autofocus
                autosize
                minRows={3}
                value={value}
                onChange={(e) => onChange(e.currentTarget.value)}
            />
            <Group justify="flex-end" mt="md">
                <Button variant="default" onClick={onClose}>Cancel</Button>
                <Button
                    disabled={!value.trim()}
                    onClick={() => { prompt?.onSubmit(value); onClose(); }}
                >
                    Submit
                </Button>
            </Group>
        </Modal>
    );
}
