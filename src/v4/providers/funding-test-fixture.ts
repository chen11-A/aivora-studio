import type {VerifyFunding} from "./runtime-store";
// Import only from isolated tests. The desktop does not install a verifier.
export const fixtureGrant:VerifyFunding=(scope,now)=>({
  scope,tier:"tier2_isolated_grant",proofId:"offline-fixture",ceilingMicrosUsd:1_000_000_000,
  expiresAt:Math.floor(now/3600000)*3600000+7200000
});
