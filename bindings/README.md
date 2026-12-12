# Candidate bindings

A binding tells the adapter where a reviewed candidate keeps the few facts that only the application
knows. It is written by the operator **after** independently reviewing the candidate diff, pinned by
SHA-256 in the scope file, and never taken from the candidate repository, its docs or the implementing
agent.

What a binding can and cannot influence:

- It supplies setting names, the webhook route, the DDC handoff parameter, any extra modules and the
  model/fields where the candidate persists review, decision-source, unresolved-write, conflict and
  Kount order ID state. Values are mapped onto the suite's enums.
- It cannot change how payments, captures, refunds, authorization attempts, evaluation/token request
  counts, payloads, reporting acknowledgment or fulfillment release are observed. Those come from the
  Demo provider ledger, the Kount double ledger and a real `button_validate` probe.
- `persistedKountId` from the binding is checked against the Kount ID the double actually issued and the
  lookup the double actually served.
- For operation-failure scenarios the observation ledgers are reset after provisioning and the binding is
  not read, so earlier decisions cannot leak into the operation result.

`baseline.json` is `null`: the unmodified store has nothing to bind. `TEMPLATE.json` lists every key.
