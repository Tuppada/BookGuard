# BookGuard Safety Model

## Guardrails enforced in code

- Real payment gateways are not called. Package checkout is a local demo sandbox.
- Payment confirmation requires a completed customer details step and an explicit Pay action.
- Prepared bookings require `userApproved === true` before execution.
- Transaction creation requires authenticated customer or operator identity.
- Customers cannot create or inspect another customer's transaction.
- Fault-injection fields are disabled by default and prohibited in production.
- Production startup requires a strong `AUTH_SECRET`.
- Inventory mutations use PostgreSQL transactions and row locks.
- Idempotency keys prevent duplicate hold, confirm and transaction operations.
- Compensation failures quarantine inventory rather than releasing it.

## Kill switch

`POST /api/control/stop` sets the process-wide agent stopped state immediately. Chat and UI action requests are rejected until `POST /api/control/resume` is called. The frontend exposes the stop and resume controls.

The kill switch is intended to stop new agent runs and pending chat/tool dispatch; it does not claim to interrupt an already committed database transaction.

## Audit trail

Booking events, hold transitions, provider operations, compensation events, payment lifecycle events and chat turns are persisted or returned as structured data. The dashboard and SSE stream expose live state.

## Failure behavior

- Missing or unavailable PostgreSQL falls back to PGlite.
- Missing Redis falls back to an in-memory Redis store.
- Missing AI credentials fall back to deterministic demo planning.
- Compensation failure preserves capacity and produces operator recovery guidance.
- Unknown resources and providers do not receive fabricated fallback telemetry.
- Raw database exceptions are not returned to clients.
