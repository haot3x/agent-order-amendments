// Runs the ERC-8001 Core timing, cancellation and signature rules that ERC-8448 relies on against three contracts:
// the ERC-8448 reference, the second implementation, and the ERC-8001 reference implementation. Only Core fields are
// compared: whether each transaction was accepted and the status `getCoordinationStatus` then reports. The ERC-8001
// reference executes by echoing the payload, so application outcomes are not compared.
import { readFileSync } from 'node:fs';
import { Contract, ContractFactory, MaxUint256, id } from 'ethers';
import { COMMON_ABI, STATUS, compact, hashTerms, prepareAmendment } from './client.mjs';
import { IMPLEMENTATIONS, startChain } from './scenarios.mjs';
import { compile } from '../../scripts/compile.mjs';

const send = async (p) => (await p).wait();
const attempt = async (fn) => { try { await fn(); return 'ok'; } catch { return 'revert'; } };
const CORE_ABI = [...COMMON_ABI, 'function getIntentHash(tuple(bytes32 payloadHash,uint64 expiry,uint64 nonce,address agentId,bytes32 coordinationType,uint256 coordinationValue,address[] participants) intent) view returns (bytes32)'];

/** `erc8001` is the ERC-8001 reference, compiled by the caller from the file given in ERC8001_ARTIFACT. */
const TARGETS = {
  reference: { ...IMPLEMENTATIONS.reference },
  second: { ...IMPLEMENTATIONS.second },
  erc8001: {
    artifact: () => { const a = JSON.parse(readFileSync(process.env.ERC8001_ARTIFACT, 'utf8')); return { abi: a.abi, bytecode: a.bytecode.object ?? a.bytecode }; },
    constructorArgs: () => [],
  },
};

export async function runCore(name) {
  const impl = TARGETS[name];
  const chain = await startChain();
  try {
    const { rpc, keys, signers } = chain;
    const [buyer, provider, relayer] = signers;
    const B = { address: buyer.address, key: keys[0] };
    const P = { address: provider.address, key: keys[1] };
    let n = 0;
    let token;
    const built = impl.artifact();
    const full = await (await new ContractFactory(built.abi, built.bytecode, buyer).deploy(...impl.constructorArgs(await tokenFor()))).waitForDeployment();
    const c = new Contract(full.target, CORE_ABI, buyer);
    const now = async () => BigInt((await rpc.getBlock('latest')).timestamp);
    const at = async (t) => rpc.send('evm_setNextBlockTimestamp', [Number(t)]);
    const mineAt = async (t) => rpc.send('evm_mine', [Number(t)]);
    const status = async (h) => STATUS[Number((await c.getCoordinationStatus(h)).status)];

    // The ERC-8448 coordinators need a live order; the ERC-8001 reference checks only the signed hashes.
    async function tokenFor() {
      if (name === 'erc8001') return null;
      const t = compile()['TestToken'];
      token = await (await new ContractFactory(t.abi, t.bytecode, buyer).deploy()).waitForDeployment();
      await send(token.mint(buyer.address, 100000n));
      return token.target;
    }
    if (token) await send(token.approve(full.target, MaxUint256));
    const terms0 = (tag) => ({ scopeHash: id(`${tag}/scope`), acceptanceHash: id(`${tag}/criteria`), totalPrice: 100n, deadline: 2000100000n });
    const fakeState = (tag) => ({ buyer: B.address, provider: P.address, revision: 0n, termsHash: hashTerms(terms0(tag)), amendmentNonce: 0n, terms: terms0(tag) });
    async function prepare({ expiry, buyerExpiry, compactBuyer = false }) {
      const tag = `core/${++n}`;
      const orderId = id(tag);
      let view = c;
      if (name === 'erc8001') view = { target: c.target, getAmendmentState: async () => fakeState(tag), getAgentNonce: (a) => c.getAgentNonce(a) };
      else await impl.open(full, orderId, provider, token.target, terms0(tag));
      return prepareAmendment(view, 31337n, orderId, (t) => ({ ...t, totalPrice: t.totalPrice + 10n }), {
        initiator: B, signers: [{ ...B, expiry: buyerExpiry ?? expiry, compact: compactBuyer }, P], expiry, validUntil: expiry + 100000n, timestamp: 2000000000n });
    }
    const propose = (p) => attempt(() => send(c.proposeCoordination(p.intent, p.intentSignature, p.payload)));
    const accept = (p, i) => attempt(() => send(c.connect(i === 0 ? buyer : provider).acceptCoordination(p.intentHash, p.acceptances[i])));
    const execute = (p) => attempt(() => send(c.connect(relayer).executeCoordination(p.intentHash, p.payload, '0x', { gasLimit: 2000000 })));
    const cancel = (p, who) => attempt(() => send(c.connect(who).cancelCoordination(p.intentHash, 'core')));

    const out = {};
    { // getIntentHash returns the struct hash the client computed.
      const p = await prepare({ expiry: (await now()) + 1000n });
      out.intentHash = { matches: (await c.getIntentHash(p.intent)) === p.intentHash };
    }
    { // Execution at the intent's own expiry fails; one second earlier it runs.
      const t = await now();
      const a = await prepare({ expiry: t + 1000n });
      const pa = await propose(a);
      const b = await prepare({ expiry: t + 1000n });
      out.executeAtExpiry = { propose: [pa, await propose(b)], accept: [await accept(a, 0), await accept(a, 1), await accept(b, 0), await accept(b, 1)] };
      await at(t + 999n); out.executeAtExpiry.oneBefore = await execute(b); out.executeAtExpiry.statusB = await status(b.intentHash);
      await at(t + 1000n); out.executeAtExpiry.atExpiry = await execute(a); out.executeAtExpiry.statusAfter = await status(a.intentHash);
    }
    { // A Ready intent whose earliest acceptance has lapsed reports Expired and cannot execute.
      const t = await now();
      const p = await prepare({ expiry: t + 1000n, buyerExpiry: t + 500n });
      out.lapsedAcceptance = { propose: await propose(p), accept: [await accept(p, 0), await accept(p, 1)], ready: await status(p.intentHash) };
      await mineAt(t + 499n); out.lapsedAcceptance.before = await status(p.intentHash);
      await mineAt(t + 500n); out.lapsedAcceptance.atCutoff = await status(p.intentHash);
      out.lapsedAcceptance.execute = await execute(p);
    }
    { // A Proposed intent with one lapsed acceptance; the second acceptance then lands.
      const t = await now();
      const p = await prepare({ expiry: t + 1000n, buyerExpiry: t + 300n });
      out.proposedLapsed = { propose: await propose(p), first: await accept(p, 0) };
      await mineAt(t + 300n); out.proposedLapsed.status = await status(p.intentHash);
      out.proposedLapsed.second = await accept(p, 1); out.proposedLapsed.after = await status(p.intentHash);
    }
    { // Accepting at the acceptance's own expiry fails.
      const t = await now();
      const p = await prepare({ expiry: t + 1000n, buyerExpiry: t + 200n });
      out.acceptAtOwnExpiry = { propose: await propose(p) };
      await at(t + 200n); out.acceptAtOwnExpiry.accept = await accept(p, 0);
    }
    { // Before expiry only the proposer cancels; after expiry anyone may, and the status is Cancelled.
      const t = await now();
      const a = await prepare({ expiry: t + 1000n });
      const pa = await propose(a);
      const b = await prepare({ expiry: t + 1000n });
      out.cancel = { propose: [pa, await propose(b)] };
      out.cancel.byOtherBefore = await cancel(a, relayer);
      out.cancel.byProposerBefore = await cancel(a, buyer); out.cancel.statusA = await status(a.intentHash);
      await at(t + 1000n); out.cancel.byOtherAfter = await cancel(b, relayer); out.cancel.statusB = await status(b.intentHash);
      out.cancel.again = await cancel(b, relayer);
    }
    { // A Ready intent executes once; a 64-byte ERC-2098 acceptance is accepted.
      const t = await now();
      const p = await prepare({ expiry: t + 1000n, compactBuyer: true });
      out.compactAndOnce = { propose: await propose(p), compactAccept: await accept(p, 0), accept: await accept(p, 1) };
      out.compactAndOnce.execute = await execute(p); out.compactAndOnce.status = await status(p.intentHash);
      out.compactAndOnce.again = await execute(p);
    }
    { // Only a listed participant may submit an acceptance, and it may submit another participant's.
      const t = await now();
      const p = await prepare({ expiry: t + 1000n });
      const by = (who, i) => attempt(() => send(c.connect(who).acceptCoordination(p.intentHash, p.acceptances[i])));
      out.acceptCaller = { propose: await propose(p), byOutsider: await by(relayer, 0) };
      out.acceptCaller.buyersByProvider = await by(provider, 0);
      out.acceptCaller.providersByBuyer = await by(buyer, 1);
      out.acceptCaller.status = await status(p.intentHash);
    }
    return out;
  } finally { await chain.close(); }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const results = {};
  for (const name of Object.keys(TARGETS)) results[name] = await runCore(name);
  const rows = Object.keys(results.reference);
  let diff = 0;
  for (const r of rows) {
    const same = JSON.stringify(results.reference[r]) === JSON.stringify(results.second[r]) && JSON.stringify(results.reference[r]) === JSON.stringify(results.erc8001[r]);
    if (!same) diff++;
    console.log(`${same ? 'same' : 'DIFF'}  ${r}`);
    for (const name of Object.keys(results)) console.log(`      ${name.padEnd(9)} ${JSON.stringify(results[name][r])}`);
  }
  console.log(`${rows.length - diff}/${rows.length} Core scenarios agree`);
}
