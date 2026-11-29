# BookGuard Transaction & Saga Orchestration Engine

Owner Module: `backend/src/transactions/` (Saga, state machine, reservation locks, payment, idempotency) and `backend/src/ai/` (transaction risk, recovery advisor).

This document details the multi-provider transaction model, the distributed Saga lifecycle, the reservation lock mechanism, idempotency handling, deterministic risk assessment, and human-in-the-loop recovery advisories implemented in BookGuard.

---

## 1. System Motivation & Architectural Distinction

Traditional travel booking platforms frequently suffer from the **Distributed Commitment Problem**:
- A travel booking typically spans heterogeneous third-party service providers (hotels, airlines, train operators, vehicle transfers, and activity venues).
- These external providers **cannot participate in distributed ACID transactions** (e.g., Two-Phase Commit / 2PC) due to autonomy, long execution latencies, and lack of transaction coordinator hooks.
- Naive sequential bookings leave travellers or suppliers stranded when downstream legs fail after upstream legs have already succeeded.

BookGuard resolves this by pairing **PostgreSQL database-backed reservation locks** with a **backward-compensating Saga execution engine**, an **idempotent HTTP API layer**, and **rule-based risk and recovery intelligence**.

---

## 2. Transaction State Machine

The transaction lifecycle is governed by a strict, deterministic state machine (`backend/src/transactions/stateMachine.ts`). Any attempt to perform an undeclared state transition throws an immediate error and aborts the database write.

```
                   ┌──────────┐
                   │ PENDING  │─────────────────────────┐
                   └────┬─────┘                         │ pre-lock failure
                        │ acquire locks                 ▼
                        ▼                         ┌──────────┐
                 ┌─────────────┐                  │  FAILED  │
                 │  RESERVING  │──────────────────┴──────────┘
                 └──────┬──────┘  (or lock expiry)      ▲
                        │ all providers reserved        │
                        ▼                               │
                 ┌─────────────┐                        │
                 │ PROCESSING  │────────────────────────┘
                 └──────┬──────┘  (authorize / confirm / capture)
                        │                               │
                        ▼                               │
                 ┌─────────────┐                        │
                 │  COMPLETED  │                        │
                 └──────┬──────┘                        │
                        │ cancel / rollback             │
                        ▼                               │
                 ┌─────────────┐◀───────────────────────┘
                 │ROLLING_BACK │   (forward / confirm / payment failure)
                 └──────┬──────┘
                        │
           ┌────────────┴────────────┐
           │ All compensated         │ Compensation or refund fails
           ▼                         ▼
    ┌─────────────┐           ┌─────────────────┐
    │ ROLLED_BACK │           │ ROLLBACK_FAILED │
    └─────────────┘           └─────────────────┘
                              (Unreleased CONFIRMED Locks +
                               Recovery Advisory)
```

### Transition Matrix

| Current State | Permitted Next States | Description |
|:---|:---|:---|
| `PENDING` | `RESERVING`, `FAILED` | Transaction initialized; validating items and acquiring provisional resource locks. |
| `RESERVING` | `PROCESSING`, `ROLLING_BACK`, `FAILED` | Provisional locks active; forward provider reservations in progress. |
| `PROCESSING` | `COMPLETED`, `ROLLING_BACK`, `FAILED` | All providers reserved; payment authorization, provider confirmation, and payment capture in progress. |
| `COMPLETED` | `ROLLING_BACK` | All providers confirmed, payment captured, and locks promoted to `CONFIRMED`. Explicit cancellation enters `ROLLING_BACK`. |
| `ROLLING_BACK` | `ROLLED_BACK`, `ROLLBACK_FAILED` | Compensating previously secured reservations in reverse LIFO order and voiding/refunding payment. |
| `ROLLED_BACK` | *(Terminal)* | All providers compensated, locks `RELEASED`, and payment `VOIDED` or `REFUNDED`. |
| `FAILED` | *(Terminal)* | Failed prior to provider commitments (e.g., lock contention, invalid resource, or provisional lock expiry). |
| `ROLLBACK_FAILED` | *(Terminal - Requires Operator)* | One or more provider compensations or payment reversals failed. Quarantined for manual review. |

---

## 3. Database-Backed Reservation Locks

Resource locks are tracked in the `booking_resource_locks` table. They prevent double-allocation across concurrent transactions while respecting inventory limits.

### Lock States

1. **`ACTIVE`**: A provisional lock acquired during transaction initialization with a configurable 10-minute default TTL.
2. **`CONFIRMED`**: Acquired once the entire booking transaction reaches `COMPLETED`. Holds inventory permanently until user cancellation.
3. **`RELEASED`**: Marked when a transaction successfully rolls back. The lock no longer consumes capacity.

### Capacity Invariant Check

When reserving a resource of type $T$ with requested quantity $Q$, the engine enforces:

$$\sum (\text{available capacity}) - \sum_{L \in \text{Locks}} L.\text{quantity} \ge Q$$

where $\text{Locks}$ includes all locks where:
$$\text{status} = \text{'CONFIRMED'} \quad \lor \quad (\text{status} = \text{'ACTIVE'} \land \text{expires\_at} > \text{CURRENT\_TIMESTAMP})$$

### The `ROLLBACK_FAILED` Quarantine Principle

If a transaction fails and a subsequent provider compensation operation fails (e.g. flight cancellation rejected by airline), **BookGuard does NOT release that resource's lock**. The lock remains `CONFIRMED`.

*Why?* Releasing the lock when the external airline still holds the reservation would cause BookGuard to treat that seat as available in the internal catalog, leading to catastrophic double-selling. The unreleased lock intentionally quarantines the resource until a human operator reconciles the supplier state.

---

## 4. Saga Orchestration & Execution Flow

The Saga coordinator (`backend/src/transactions/saga.ts`) executes the following sequential pipeline:

```
[Client Request]
       │
       ▼ (1. Idempotency Check & Pre-Lock Validation)
[Database Transaction]
       │
       ▼ (2. Acquire ACTIVE Reservation Locks in DB)
[Risk Intelligence Layer]
       │
       ▼ (3. Deterministic Transaction Risk Assessment)
[Provider Reservation Phase (Sequential)]
       ├── 3.1 Reserve Provider 1 (Hotel)
       ├── 3.2 Reserve Provider 2 (Flight)
       └── 3.3 Reserve Provider 3 (Transport)
       │
       ▼ (4. Payment Authorization Phase)
[MockPaymentService.authorize() -> booking_transaction_payments]
       │
       ▼ (5. Provider Confirmation Phase (Sequential))
       ├── 5.1 Confirm Provider 1
       ├── 5.2 Confirm Provider 2
       └── 5.3 Confirm Provider 3
       │
       ▼ (6. Payment Capture Phase)
[MockPaymentService.capture() -> booking_transaction_payments]
       │
       ▼ (7. Finalization)
[Promote Locks to CONFIRMED · State -> COMPLETED]
```

### Backward Compensation (Rollback Flow)

If an error occurs during reservation, authorization, confirmation, or capture:
1. Transaction state transitions to `ROLLING_BACK`.
2. The Saga engine inspects all items whose provider state is `RESERVED` or `CONFIRMED`.
3. Compensations are executed in **strict Last-In-First-Out (LIFO) reverse order**.
4. If payment was authorized (including after capture failure) or captured, `MockPaymentService.refund()` atomically transitions `CAPTURED -> REFUNDED` or uncaptured `AUTHORIZED` / capture-failed `FAILED -> VOIDED` in `booking_transaction_payments`.
5. If all compensations succeed:
   - Locks transition to `RELEASED`.
   - Transaction state transitions to `ROLLED_BACK`.
6. If any compensation fails:
   - Successfully compensated items have their locks `RELEASED`.
   - Uncompensated items retain their `CONFIRMED` locks.
   - Transaction state transitions to `ROLLBACK_FAILED`.
   - The **Recovery Advisor** generates and persists an emergency `MANUAL_OPERATOR_REVIEW` advisory.

---

## 5. API-Level Idempotency Interceptor

Every mutating request (`POST /api/transactions`) requires an `Idempotency-Key` header:

The request hash uses canonical JSON serialization: object keys are sorted recursively while array order is preserved. Completed idempotency records expire 24 hours after completion.

1. **First Arrival**:
   - A lock is placed on the key within the database.
   - A SHA-256 hash of the normalized request body is stored.
   - The transaction executes normally.
   - Upon completion, the HTTP status code and response payload are persisted.
2. **Duplicate Replay (Identical Payload)**:
   - Hash matches the stored record.
   - Cached response payload and HTTP status code are returned immediately without re-invoking providers or creating duplicate transactions.
3. **Payload Mismatch (Conflicting Payload)**:
   - Hash does not match the stored record.
   - Request is immediately rejected with HTTP 422 Unprocessable Entity (`IDEMPOTENCY_KEY_REUSED`), preventing unintended state mutations.

---

## 6. Deterministic Transaction Risk Assessment (Phase 6A)

Before initiating provider reservations, BookGuard computes an explainable risk score ($0 \le S \le 100$) starting from a neutral baseline of `10`, using deterministic heuristics (`backend/src/ai/transactionRisk.ts`):

- **Provider Reliability Penalties**: Reliability $< 0.90$ adds $+25$; $0.90$–$0.949$ adds $+15$; $0.95$–$0.979$ adds $+5$; $\ge 0.98$ adds $0$.
- **Operational Status Penalty**: Provider in `maintenance` adds $+30$; other non-active (`suspended` / inactive) status adds $+35$.
- **Unsupported Rollback Penalty**: Provider with `supports_rollback = false` adds $+20$.
- **Provider Latency Degradation**: Average latency $> 2000\text{ ms}$ adds $+10$; $1001$–$2000\text{ ms}$ adds $+5$.
- **Historical Event Failures**: Historical rollback failures $> 0$ adds $+20$; operational failure count $\ge 2$ adds $+15$; isolated failure (`1`) adds $+8$.
- **Multi-Provider Bundling**: 2 distinct providers adds $+10$; 3 distinct providers adds $+20$; 4+ distinct providers adds $+30$.
- **Resource Contention**: Available capacity $\le$ requested quantity adds $+15$.

### Risk Bands & Actions

| Score Range | Risk Level | Decision | Operational Behavior |
|:---:|:---:|:---:|:---|
| $0 \le S \le 39$ | `LOW` | `PROCEED` | Standard transaction execution. |
| $40 \le S \le 69$ | `MEDIUM` | `PROCEED` | Enhanced audit logging and telemetry tracking. |
| $70 \le S \le 100$ | `HIGH` | `REVIEW` | Flagged for operator visibility; execution continues without blocking. |

*Crucial Design Rule*: Risk assessment is **strictly non-blocking and advisory**. It does not mutate inventory or reject customer requests autonomously.

---

## 7. Human-in-the-Loop Recovery Advisor (Phase 6B)

When a transaction terminates in `ROLLBACK_FAILED` or `ROLLED_BACK` (normal `COMPLETED` transactions always return `null`), the Recovery Advisor (`backend/src/ai/recoveryAdvisor.ts`) classifies the root cause and generates an actionable advisory across three deterministic strategies:

```
[Failed Transaction & Evidence]
                   │
                   ▼
       [Rule-Based Expert Engine]
       ├── Transient Failure + Active & Idempotent Provider ──▶ AUTOMATIC_RETRY
       ├── Maintenance / Outage + Active Alternative ─────────▶ ALTERNATIVE_PROVIDER
       └── Compensation / Payment Reversal / Unresolved Lock
           or Suspended / Non-Idempotent Provider ────────────▶ MANUAL_OPERATOR_REVIEW
                   │
                   ▼
  [booking_transaction_recovery_advisories]
                   │
                   ▼
      [Operations Dashboard UI]
  (Explicit Warning: "Do Not Release Lock Until Confirmed")
```

---

## 8. Persisted Relational Schema

```
idempotency_keys (key, scope, request_hash, state, status_code, response_body, transaction_id, expires_at, created_at, updated_at)

booking_transactions (id, customer_id, status, currency, total_amount, created_at, updated_at)
       ├── booking_transaction_payments (payment_id, transaction_id, amount, currency, status, payment_method, error_message, created_at, updated_at)
       ├── booking_transaction_items (id, transaction_id, position, resource_type, resource_id, quantity, status, provider_name, unit_price, currency, created_at)
       ├── booking_resource_locks (id, transaction_id, item_id, resource_type, resource_id, quantity, status, expires_at, created_at)
       ├── booking_transaction_providers (id, transaction_id, item_id, provider_name, operation_type, status, provider_reference, error_message, updated_at)
       ├── booking_transaction_events (id, transaction_id, item_id, from_state, to_state, detail, created_at)
       ├── booking_transaction_risk_assessments (id, transaction_id, risk_score, risk_level, decision, factors, provider_assessments, calculated_at, created_at)
       └── booking_transaction_recovery_advisories (id, transaction_id, recommendation, severity, confidence, reasons, suggested_actions, affected_items, generated_at, created_at)
```
