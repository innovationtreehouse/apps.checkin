<!-- GENERATED — do not edit by hand.
     Source: packages/receipt/src/workflows/receipt.artifacts.ts.
     Regenerate: npm run generate:lifecycle-artifacts -w @checkin/receipt
     Drift-checked by packages/receipt/src/__tests__/unit/lifecycleArtifacts.test.ts. -->

# Receipt (ReceiptDetail.state) — lifecycle artifacts

Generated from the machine’s `TRANSITIONS`. Do not hand-edit.

## State diagram

```mermaid
stateDiagram-v2
    state RUN_PIPELINE_detailsMissing <<choice>>
    state RUN_PIPELINE_isDuplicate <<choice>>
    state RUN_PIPELINE_mathInvalid <<choice>>
    state RUN_PIPELINE_needsSubmitterReview <<choice>>
    state RUN_PIPELINE_needsFinancialReview <<choice>>
    RUN_PIPELINE_detailsMissing --> RUN_PIPELINE_isDuplicate: [else]
    RUN_PIPELINE_detailsMissing --> submitter_review: [detailsMissing] routeToSubmitter
    RUN_PIPELINE_isDuplicate --> RUN_PIPELINE_mathInvalid: [else]
    RUN_PIPELINE_isDuplicate --> duplicate_flagged: [isDuplicate] flagDuplicate
    RUN_PIPELINE_mathInvalid --> RUN_PIPELINE_needsSubmitterReview: [else]
    RUN_PIPELINE_mathInvalid --> validation_failed: [mathInvalid] failValidation
    RUN_PIPELINE_needsFinancialReview --> financial_review: [needsFinancialReview] routeToFinance
    RUN_PIPELINE_needsFinancialReview --> receipt_finalized: [else] finalize
    RUN_PIPELINE_needsSubmitterReview --> RUN_PIPELINE_needsFinancialReview: [else]
    RUN_PIPELINE_needsSubmitterReview --> submitter_review: [needsSubmitterReview] routeToSubmitter
    [*] --> ocr_queued: create
    [*] --> uploaded: create
    auto_upload --> discarded: discard
    auto_upload --> ocr_failed: ocrFailed
    auto_upload --> ocr_failed: ocrInterrupted
    auto_upload --> ocr_queued: delayOcr
    auto_upload --> rejected: reject
    auto_upload --> uploaded: ocrSucceeded
    duplicate_flagged --> discarded: discard
    duplicate_flagged --> rejected: reject
    duplicate_flagged --> uploaded: clearDuplicate
    financial_review --> discarded: discard
    financial_review --> rejected: reject
    financial_review --> uploaded: approveFinancial
    flow_error --> RUN_PIPELINE_detailsMissing: RUN_PIPELINE
    flow_error --> discarded: discard
    flow_error --> rejected: reject
    ocr_failed --> discarded: discard
    ocr_failed --> ocr_queued: retryOcr
    ocr_failed --> rejected: reject
    ocr_failed --> uploaded: resubmit
    ocr_queued --> auto_upload: startOcr
    ocr_queued --> discarded: discard
    ocr_queued --> rejected: reject
    submitter_review --> discarded: discard
    submitter_review --> discarded: discardBySubmitter
    submitter_review --> rejected: reject
    submitter_review --> uploaded: confirmBySubmitter
    uploaded --> RUN_PIPELINE_detailsMissing: RUN_PIPELINE
    uploaded --> discarded: discard
    uploaded --> flow_error: failFlow
    uploaded --> flow_error: uploadStalled
    uploaded --> rejected: reject
    validation_failed --> discarded: discard
    validation_failed --> rejected: reject
    validation_failed --> uploaded: resubmit
    discarded --> [*]
    receipt_finalized --> [*]
    rejected --> [*]
```

## Coverage matrix (state × event → target)

A blank (`—`) cell is a **deliberate** absent edge — a decision to ratify, not an oversight.

| state ╲ event | approveFinancial | clearDuplicate | confirmBySubmitter | create | delayOcr | discard | discardBySubmitter | failFlow | ocrFailed | ocrInterrupted | ocrSucceeded | reject | resubmit | retryOcr | startOcr | uploadStalled | RUN_PIPELINE |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ∅ | — | — | — | ocr_queued, uploaded | — | — | — | — | — | — | — | — | — | — | — | — | — |
| uploaded | — | — | — | — | — | discarded | — | flow_error | — | — | — | rejected | — | — | — | flow_error | duplicate_flagged, financial_review, receipt_finalized, submitter_review, validation_failed |
| ocr_queued | — | — | — | — | — | discarded | — | — | — | — | — | rejected | — | — | auto_upload | — | — |
| auto_upload | — | — | — | — | ocr_queued | discarded | — | — | ocr_failed | ocr_failed | uploaded | rejected | — | — | — | — | — |
| ocr_failed | — | — | — | — | — | discarded | — | — | — | — | — | rejected | uploaded | ocr_queued | — | — | — |
| duplicate_flagged | — | uploaded | — | — | — | discarded | — | — | — | — | — | rejected | — | — | — | — | — |
| validation_failed | — | — | — | — | — | discarded | — | — | — | — | — | rejected | uploaded | — | — | — | — |
| submitter_review | — | — | uploaded | — | — | discarded | discarded | — | — | — | — | rejected | — | — | — | — | — |
| financial_review | uploaded | — | — | — | — | discarded | — | — | — | — | — | rejected | — | — | — | — | — |
| flow_error | — | — | — | — | — | discarded | — | — | — | — | — | rejected | — | — | — | — | duplicate_flagged, financial_review, receipt_finalized, submitter_review, validation_failed |
| receipt_finalized | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| discarded | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
| rejected | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |

## Reachability

- **Initial:** ∅
- **Reachable (13):** auto_upload, discarded, duplicate_flagged, financial_review, flow_error, ocr_failed, ocr_queued, receipt_finalized, rejected, submitter_review, uploaded, validation_failed, ∅
- **Terminal (no outbound edge):** discarded, receipt_finalized, rejected
- **Accepting (designated resting states):** discarded, receipt_finalized, rejected
- **Dead-ends (reachable terminal, not accepting):** (none)
- **Unreachable (declared but no legal path from ∅):** (none)
