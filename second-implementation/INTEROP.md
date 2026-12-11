# Cross-implementation results

Run on 28 November 2026 with the reference implementation at the repository root and the second implementation in
[`impl/`](impl/), both built from the same commit.

## Method

[`interop/client.mjs`](interop/client.mjs) is a client whose ABI is transcribed from ERC-8448 and ERC-8001. It reads
`getAmendmentState`, builds and signs an amendment, and uses `proposeCoordination`, `acceptCoordination`,
`executeCoordination`, `cancelCoordination`, `invalidateAmendments` and the status getters. It never sees either
implementation's own ABI.

[`interop/scenarios.mjs`](interop/scenarios.mjs) runs the same 23 scenarios against each implementation on a fresh
local chain and records what an outside observer sees: whether each transaction was accepted, the decoded events in
real receipts, the common view, token balances and coordination status. A 24th scenario places each implementation's
code at the published vector's verifying contract address and submits the vector's published signatures.

[`interop/interop.test.mjs`](interop/interop.test.mjs) checks each scenario against the specification on both
implementations, then compares the two sets of observations field by field.

## Shared surface

Every function, event and error the two specifications name has the same selector or topic in both builds:
`getAmendmentState`, `invalidateAmendments`, the four coordination functions, `getCoordinationStatus`,
`getRequiredAcceptances`, `getAgentNonce`, `getIntentHash`, `getAcceptanceHash`, `UnknownOrder`,
`AmendmentsInvalidated`, `OrderAmendmentApplied` and the four coordination events. Order creation, submission and
settlement differ, as the specification allows.

## Scenarios

| Scenario | Specification test-table row | Both implementations |
| --- | --- | --- |
| Unknown order and zero id | Unknown order or unused zero ID queried | Revert with identical `UnknownOrder(orderId)` data |
| Offered order | Known offered order queried | Readable, `eligible=false` |
| 100 to 180, then 180 to 220, from the common view only | Client uses only the common view; total 100 to 180; total 180 to 220 | Supplements 80 and 40; revision and nonce 1 then 2; identical event fields and return encoding |
| Two amendments on one base | Two amendments share one base revision | First applies, second is `Executed, success=false`, state unchanged |
| Provider invalidates | Either party invalidates before application | Nonce advances, terms and funds intact, pending amendment fails, a stranger cannot invalidate |
| Funding fails, then retry | Funding fails; capacity restored | Rolled back with no application or token log in the receipt; old intent terminal; fresh intent and acceptances apply |
| Token returns false after moving funds | Failure and retry section | Rolled back |
| Nonempty execution data | Nonempty unsigned execution data | Outer revert, intent still Ready, then applies |
| Work submitted | Work already submitted | View `eligible=false`, amendment and invalidation fail |
| Lower price, shorter deadline, unchanged terms | Price decreases or deadline shortens | Accepted by both parties, then fail at application |
| Same price, new criteria | (not in the table) | Applies with supplement 0 and no token call |
| Time equals `validUntil`; time equals the deadline | Current time equals the deadline or validity limit | Fail; view `eligible=false` at the deadline |
| Deadline extension | Query exactly at the current deadline, second half | View and later amendments use the new deadline |
| ERC-2098 compact signature, cross-submission | Submission and signatures section | Accepted; forged and outsider-submitted attestations rejected |
| ERC-1271 buyer | Submission and signatures section | Accepted at acceptance; not revalidated at execution after the wallet starts rejecting |
| Intent, payload and acceptance rules | Signed representation table | Seven violations rejected |
| Cancellation | Consent and application section | Proposer only before expiry, anyone after; cancelled and expired intents do not execute |
| Non-canonical payload | Complete replacement data is not canonical ABI, or its terms hash differs | Never applied |
| Acceptance expires before the intent | (not in the table) | Reported Expired; execution reverts without consuming |
| Published vector on a live chain | Test Cases, deterministic vector | Published signatures accepted; revision 1, supplement 80, expected terms hash |

## The one difference

When an application fails, `CoordinationExecuted.result` and the returned `result` hold different bytes: the reference
returns a string revert reason, the second implementation a custom error. The specification says only that `result`
is returned. A client that decodes it to explain a failure would work against one implementation and not the other.

## Agreement the text does not guarantee

[`impl/SPEC-NOTES.md`](impl/SPEC-NOTES.md) lists twelve places where two conforming implementations could diverge.
The two implementations here happened to choose the same reading for most of them. That is evidence the reading is the
natural one, not that the text requires it.

| Note | Open point | Observed |
| --- | --- | --- |
| A1 | Where a non-canonical payload is rejected | Both reject trailing bytes, a wrong terms hash, a wrong order contract and a wrong payload version at proposal. Both reject a zero scope hash at application |
| A2 | Where "participants are the buyer and provider" is enforced | Both at proposal |
| A3 | `result` on a failed application | **Differs**, as above. `gasUsed` was not compared |
| A4 | "revision" in the event and return value | Both use the new revision |
| A5 | `CoordinationAccepted.acceptanceHash` | Same value from both |
| A6 | EOA or contract signer dispatch | Not observed; needs an EIP-7702 account |
| A7 | Token call on a zero supplement | Neither calls the token |
| A8 | How the supplement is collected | Both pull from the buyer's allowance to the coordinator |
| A9 | Status when an acceptance expired before the intent | Both report Expired and revert execution without consuming |
| A10 | `finalStatus` when cancelling an expired intent | Both emit Cancelled |
| A11 | `getIntentHash` missing from the required interface | Both expose the same selector |
| A12 | Gas-limited execution consuming an intent | Both now give the application exactly `getApplicationGas()`; see below |

Each row except A6 and A12 was a candidate for one clarifying sentence in the specification, so that a third
implementation does not have to guess.

## Gas chosen by the relayer

KBryan pointed out on ethereum/ERCs#2356 that, since anyone may execute and a failed application consumes the intent,
a relayer can pick a gas limit at which only the application runs out and so burn valid consent. Checking after the
call whether less than 1/63 of the gas was left does not stop this: when the gas runs out inside the token, the
application frame gets its own 1/64 back and reverts normally. Against a token whose transfer spends several hundred thousand gas,
both implementations without a fix recorded a failed application at every gas limit from the estimate to twice it.

Both now forward exactly `getApplicationGas()` (500,000 here) to the isolated call, and revert the whole execution,
leaving the intent Ready, with `InsufficientExecutionGas()` when the gas left cannot forward that amount under
EIP-150. The scenario "a relayer chooses the gas limit" sweeps the relayer's limit from half the estimate to three times
it, 51 limits, for two tokens:

| Token transfer needs | Applied | Failed application | Reverted, intent Ready |
| --- | --- | --- | --- |
| about 200k gas, within the application gas | 41 | 0 | 10 |
| more than the application gas | 0 | 41 | 10 |

Both implementations record the same counts. Whether an application fits is now a property of the order's token and
the coordinator, visible before signing, rather than of the relayer's gas limit.

`getExecutionDeadline(bytes32)` answers Revinand's question in the thread: it returns the first timestamp at which
execution reverts as expired, the earlier of the intent's expiry and the earliest recorded acceptance expiry, or zero for
an unknown intent. Both implementations agree on it before any acceptance, after one and when Ready.

The work-record vectors' transactions now carry fixed gas limits and fees, so their hashes no longer move when a contract
change shifts a gas estimate; the `gasUsed` field of `CoordinationExecuted` still does, as the profile leaves it
implementation-defined.

## ERC-8001 Core rules against the ERC-8001 reference

[`interop/core8001.mjs`](interop/core8001.mjs) runs the Core rules this profile relies on against three contracts:
the two implementations here and the ERC-8001 reference implementation. It compares only whether each transaction was
accepted and the status `getCoordinationStatus` then reports, since the ERC-8001 reference executes by echoing the
payload. The seven scenarios are `getIntentHash`, execution at and one second before the intent's expiry, a Ready intent
whose earliest acceptance lapses, a Proposed intent with a lapsed acceptance, acceptance at its own expiry, cancellation
before and after expiry, and a 64-byte ERC-2098 acceptance with a single execution.

Run on 11 December 2026 against the reference from ethereum/ERCs#2357 (commit `2f3288c` of KBryan/ERCs), with the
domain-name erratum from ethereum/ERCs#2258 applied, all seven agree
([output](../evidence/2026-12-11-erc8001-core-2357.txt)). The same scenarios against the reference on ethereum/ERCs
master, with only that erratum applied, agree on three: it executes at the expiry second, keeps a Ready intent Ready
after an acceptance lapses, and refuses a third party's cleanup of an expired intent
([negative control](../evidence/2026-12-11-erc8001-core-master-control.txt)).

To reproduce, build `assets/erc-8001/contracts/AgentCoordination.sol` from that branch with `DOMAIN_NAME = "ERC-8001"`
and pass the Foundry artifact as `ERC8001_ARTIFACT`:

```sh
ERC8001_ARTIFACT=path/to/out/AgentCoordination.sol/AgentCoordination.json npm run core:erc8001
```
