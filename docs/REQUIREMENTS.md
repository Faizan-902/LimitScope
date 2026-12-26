# Requirements

## Problem

A developer who sees HTTP 429 responses needs to choose a retry interval. A single burst can fit several rate limiters, so choosing one explanation too early can produce poor pacing.

## Functional requirements

| ID | Developer goal | Acceptance example | Failure case |
| --- | --- | --- | --- |
| F01 | Reproduce throttling | Six simultaneous requests against a fixed window with limit five yield five accepts and one rejection. | Reject a negative request count. |
| F02 | Compare explanations | Replay that burst against fixed window and sliding log with the same limit and window. Return both perfect fits. | Reject an empty candidate grid. |
| F03 | Choose a follow-up | Rank simulated schedules by how many candidate pairs they separate. | Reject requests containing both a grid and a prior ranking. |
| F04 | Evaluate pacing | Compare rejection counts for the same workload and flag regressions. | Reject a nonpositive pacing interval. |
| F05 | Reuse evidence | Import an authorized trace and associate a saved inference with its matching import. | Reject mismatched evidence and deny access across accounts. |

## Quality and access

Bound inference to 500 candidates, 5,000 observations and 100,000 candidate-request evaluations. Test the boundaries in [inference tests](../tests/inference.test.js). Verify owner-only access with [isolation tests](../tests/data-isolation.test.js).

## Scope

The first release covers F01–F05. Hosted active inspection remains disabled. All demonstration traffic uses virtual time or authorized imports.
