"use client";

import { useState } from "react";
import { Button, Group, Modal, Textarea } from "@mantine/core";
import type { NotePrompt } from "./trustedAdults";

export function NotePromptModal({ prompt, value, onChange, onClose }: {
    prompt: NotePrompt | null;
    value: string;
    onChange: (value: string) => void;
    onClose: () => void;
}) {
    const [saving, setSaving] = useState(false);
    const close = () => { if (!saving) onClose(); };
    const submit = async () => {
        if (!prompt) return;
        setSaving(true);
        try {
            if (await prompt.onSubmit(value)) onClose();
        } finally {
            setSaving(false);
        }
    };
    return (
        <Modal opened={!!prompt} onClose={close} title={prompt?.title} centered>
            <Textarea
                data-autofocus
                autosize
                minRows={3}
                value={value}
                onChange={(e) => onChange(e.currentTarget.value)}
            />
            <Group justify="flex-end" mt="md">
                <Button variant="default" disabled={saving} onClick={close}>Cancel</Button>
                <Button
                    loading={saving}
                    disabled={!value.trim()}
                    onClick={() => void submit()}
                >
                    Submit
                </Button>
            </Group>
        </Modal>
    );
}
