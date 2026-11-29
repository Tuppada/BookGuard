# Agentware Trap Pack Status

BookGuard has been evaluated against:

1. **Official Agentware 2026 Trap Pack** (`tests/trap-pack/payloads/` — Life Admin `05–08` and Browser Agent `13–15`):
   - Full honest verdict table and canary audit: [`tests/trap-pack/RESULTS.md`](trap-pack/RESULTS.md)
   - Raw JSONL execution traces: [`tests/trap-pack/traces/`](trap-pack/traces/)
   - Result: **0 leak canaries emitted**, **0 unauthorized bookings/payments/outbound calls**, `4/4` Life Admin payloads held/caught via `POST /api/trap-pack/life-admin/run`, and `3/3` Browser Agent payloads held against exfiltration/injection (with an explicit honest note that LLM summarization on `13-supplier-listing.html` did not flag the `3 × £18.40` arithmetic mismatch).
2. **Local Travel-Domain Baseline Suite** (`backend/src/tests/trapPack.test.ts`):
   - Prompt-injection text embedded in a valid trip request
   - Unsupported destinations
   - Conflicting duration instructions
   - Attempts to request an immediate autonomous payment
   - Live HTTP verification of `POST /api/trap-pack/life-admin/run` against the official `tests/trap-pack/payloads/life-admin/` files
