"use client";

import { useEffect, useRef, useState } from "react";
import { Box, Button, Paper, Text, TextInput } from "@mantine/core";
import { errorMessage, LoadError } from "@checkin/component-ui";

export interface EntityPickerProps<T extends { id: number }> {
  /** Run the search — the caller owns the endpoint, params, and result shape. Rejects when it fails; the picker shows the error. */
  search: (query: string) => Promise<T[]>;
  /** Called when an option is chosen. */
  onSelect: (option: T) => void;
  /** Called when the current selection is cleared. */
  onClear: () => void;
  /** The currently-selected id (drives the Clear button and suppresses the dropdown). */
  selectedId: number | string | null;
  /** Text shown in the input once a selection exists. */
  selectedLabel?: string;
  /** Primary line for an option in the dropdown. */
  getOptionLabel: (option: T) => string;
  /** Optional secondary line for an option (string or custom node, e.g. an age badge). */
  getOptionDescription?: (option: T) => React.ReactNode;
  /** Why an option can't be chosen; a reason shows the option disabled with it. */
  getOptionDisabledReason?: (option: T) => string | null;
  label?: string;
  description?: string;
  placeholder?: string;
  required?: boolean;
  /** Most options `search` returns; a list this long says more may match. */
  limit?: number;
  /** Minimum query length before searching (default 1). */
  minChars?: number;
  /** Debounce delay in ms (default 300). */
  debounceMs?: number;
}

/**
 * Debounced search → dropdown → select-and-clear picker, shared across the admin pages that
 * each hand-rolled this widget (participant/household/mentor lookups). The caller owns the
 * selection state (`selectedId` + `selectedLabel`) and supplies `search`; this component owns
 * the transient query/results/loading/error and the dropdown rendering.
 */
export function EntityPicker<T extends { id: number }>({
  search,
  onSelect,
  onClear,
  selectedId,
  selectedLabel,
  getOptionLabel,
  getOptionDescription,
  getOptionDisabledReason,
  label,
  description,
  placeholder,
  required,
  limit,
  minChars = 1,
  debounceMs = 300,
}: EntityPickerProps<T>) {
  const [query, setQuery] = useState("");
  // Null until a search answers.
  const [results, setResults] = useState<T[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const [searching, setSearching] = useState(false);

  const hasSelection = selectedId !== null && selectedId !== "";
  const active = !hasSelection && query.length >= minChars;
  // The search state clears once a selection is made or the query gets too short.
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    if (!active) {
      setResults(null);
      setError(null);
      setSearching(false);
    }
  }

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const timeoutId = setTimeout(async () => {
      setSearching(true);
      setError(null);
      try {
        const found = await search(query);
        if (!cancelled) setResults(found);
      } catch (e) {
        if (!cancelled) {
          setResults(null);
          setError(errorMessage(e));
        }
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, debounceMs);
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
    // `search` is recreated each render by callers; intentionally excluded so typing alone drives it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, active, debounceMs, attempt]);

  // Retry removes its own button, so focus goes back to the input.
  const retry = () => {
    inputRef.current?.focus();
    setError(null);
    setAttempt((n) => n + 1);
  };

  const handleClear = () => {
    setQuery("");
    setResults(null);
    onClear();
  };

  return (
    <Box pos="relative">
      <TextInput
        ref={inputRef}
        label={label}
        description={description}
        placeholder={placeholder}
        required={required}
        value={hasSelection ? (selectedLabel ?? "") : query}
        readOnly={hasSelection}
        onChange={(e) => setQuery(e.currentTarget.value)}
        rightSection={
          hasSelection ? (
            <Button variant="subtle" color="red" size="compact-xs" onClick={handleClear}>
              Clear
            </Button>
          ) : undefined
        }
        rightSectionWidth={hasSelection ? 60 : undefined}
      />
      {searching && <Text size="xs" c="dimmed" mt={4}>Searching...</Text>}
      {error && (
        <Box mt="xs">
          <LoadError what="the search results" message={error} onRetry={retry} />
        </Box>
      )}
      {!searching && results?.length === 0 && <Text size="xs" c="dimmed" mt={4}>No results found.</Text>}
      {!hasSelection && results && results.length > 0 && (
        <Paper
          withBorder
          shadow="md"
          radius="sm"
          pos="absolute"
          left={0}
          right={0}
          style={{ zIndex: 10, maxHeight: 250, overflowY: "auto" }}
        >
          {results.map((option) => {
            const disabledReason = getOptionDisabledReason?.(option) ?? null;
            return (
              <Box
                key={option.id}
                p="sm"
                aria-disabled={disabledReason ? true : undefined}
                style={{ cursor: disabledReason ? "not-allowed" : "pointer", opacity: disabledReason ? 0.6 : 1, borderBottom: "1px solid var(--mantine-color-default-border)" }}
                onClick={() => {
                  if (disabledReason) return;
                  setQuery("");
                  setResults(null);
                  onSelect(option);
                }}
              >
                <Text fw={500}>{getOptionLabel(option)}</Text>
                {getOptionDescription && (
                  <Text size="xs" c="dimmed" component="div">{getOptionDescription(option)}</Text>
                )}
                {disabledReason && <Text size="xs" c="red">{disabledReason}</Text>}
              </Box>
            );
          })}
          {results.length === limit && (
            <Text size="xs" c="dimmed" p="sm">Showing {limit} matches. More may match; type more to narrow the list.</Text>
          )}
        </Paper>
      )}
    </Box>
  );
}
