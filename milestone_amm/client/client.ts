
import { BN } from "@anchor-lang/core";

import {
  createMint,
  mintTo,
  getMint,
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

import {
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  LAMPORTS_PER_SOL,
  ComputeBudgetProgram,
} from "@solana/web3.js";

// ======================================================
// MILESTONE AMM — SOLANA PLAYGROUND CLIENT
// ======================================================

// Available actions:
// setup
// status
// seed
// buy-hit
// buy-miss
// sell-hit
// sell-miss
// settle-hit
// settle-miss
// redeem
// pause
// unpause
// update

type Action =
  | "setup"
  | "status"
  | "seed"
  | "buy-hit"
  | "buy-miss"
  | "sell-hit"
  | "sell-miss"
  | "settle-hit"
  | "settle-miss"
  | "redeem"
  | "pause"
  | "unpause"
  | "update";

type SideName = "hit" | "miss";

// CHANGE THIS TO SELECT AN OPERATION
const ACTION: Action = "setup";

// ======================================================
// CONFIGURATION
// ======================================================

const CONFIG = {
  milestoneId: "milestone-demo-01",

  decimals: 6,

  initialMockUsdc: 10000,

  seedLiquidity: 1000,

  liquidityParameter: 100,

  feeBps: 50,

  marketDurationSeconds: 600,

  gracePeriodSeconds: 0,

  maxTradeUsdc: 200,

  maxPositionShares: 10000,

  buyAmountUsdc: 5,

  minBuyShares: 1,

  sellShares: 1,

  minSellUsdc: 0.01,

  updatedFeeBps: 75,

  computeUnitLimit: 1400000,
};

const ONE = 1_000_000;

const connection = pg.connection;
const program = pg.program;
const wallet = pg.wallet;
const user = wallet.publicKey;

const SEED_MARKET = Buffer.from("market");
const SEED_POSITION = Buffer.from("position");

const milestoneId = Buffer.from(
  CONFIG.milestoneId,
  "utf8"
);

if (
  milestoneId.length === 0 ||
  milestoneId.length > 32
) {
  throw new Error(
    "Milestone ID must contain between 1 and 32 bytes."
  );
}

// ======================================================
// FIXED-POINT HELPERS
// ======================================================

function toFp(value: number): BN {
  const scaled = Math.round(value * ONE);

  if (
    value < 0 ||
    !Number.isFinite(value) ||
    !Number.isSafeInteger(scaled)
  ) {
    throw new Error("Invalid fixed-point amount.");
  }

  return new BN(scaled);
}

function formatFp(
  value: BN | bigint | number
): string {
  const raw = new BN(value.toString());

  const negative = raw.isNeg();
  const absolute = raw.abs();

  const whole = absolute.div(new BN(ONE));

  const fraction = absolute
    .mod(new BN(ONE))
    .toString()
    .padStart(6, "0");

  return (
    (negative ? "-" : "") +
    whole.toString() +
    "." +
    fraction
  );
}

function sideArgument(side: SideName) {
  return side === "hit"
    ? { hit: {} }
    : { miss: {} };
}

function enumName(value: object): string {
  return Object.keys(value)[0] || "unknown";
}

function formatTimestamp(value: BN): string {
  return new Date(
    value.toNumber() * 1000
  ).toISOString();
}

// ======================================================
// NETWORK AND TRANSACTION HELPERS
// ======================================================

async function verifyDevnet(): Promise<void> {
  const genesisHash =
    await connection.getGenesisHash();

  const DEVNET_GENESIS_HASH =
    "EtWTRABZaYq6iMfeYKouRu166VU2xqa1";

  if (genesisHash !== DEVNET_GENESIS_HASH) {
    throw new Error(
      "This client is Devnet-only. Switch your " +
        "Playground network to Devnet."
    );
  }
}

async function chainTime(): Promise<number> {
  const slot = await connection.getSlot(
    "confirmed"
  );

  const timestamp =
    await connection.getBlockTime(slot);

  if (timestamp === null) {
    throw new Error(
      "Unable to determine blockchain time. Retry."
    );
  }

  return timestamp;
}

function computeBudget() {
  return ComputeBudgetProgram.setComputeUnitLimit({
    units: CONFIG.computeUnitLimit,
  });
}

function printTransaction(
  name: string,
  signature: string
): void {
  console.log(`${name}: SUCCESS`);
  console.log("Signature:", signature);

  console.log(
    "Explorer:",
    `https://explorer.solana.com/tx/${signature}?cluster=devnet`
  );
}

// ======================================================
// PDA DERIVATION
// ======================================================

const [marketPda, marketBump] =
  PublicKey.findProgramAddressSync(
    [
      SEED_MARKET,
      user.toBuffer(),
      milestoneId,
    ],
    program.programId
  );

const [positionPda] =
  PublicKey.findProgramAddressSync(
    [
      SEED_POSITION,
      marketPda.toBuffer(),
      user.toBuffer(),
    ],
    program.programId
  );

function deriveAta(
  mint: PublicKey,
  owner: PublicKey,
  allowOwnerOffCurve = false
): PublicKey {
  return getAssociatedTokenAddressSync(
    mint,
    owner,
    allowOwnerOffCurve,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
}

// ======================================================
// MARKET AND POSITION HELPERS
// ======================================================

async function fetchMarket() {
  return await program.account.market.fetchNullable(
    marketPda
  );
}

async function requireMarket() {
  const market = await fetchMarket();

  if (!market) {
    throw new Error(
      'Market not initialized. Run ACTION = "setup".'
    );
  }

  return market;
}

async function fetchPosition() {
  return await program.account.position.fetchNullable(
    positionPda
  );
}

async function requireAuthority(): Promise<void> {
  const market = await requireMarket();

  if (!market.authority.equals(user)) {
    throw new Error(
      "Connected wallet is not market authority."
    );
  }
}

async function ensureTradingOpen(): Promise<void> {
  const market = await requireMarket();

  if (market.paused) {
    throw new Error("Market is paused.");
  }

  if (enumName(market.outcome) !== "unresolved") {
    throw new Error("Market is already settled.");
  }

  const now = await chainTime();

  if (now >= market.deadlineTs.toNumber()) {
    throw new Error("Market deadline has passed.");
  }
}

// ======================================================
// MOCK USDC CREATION
// ======================================================

async function createMockUsdc() {
  console.log("Creating mock USDC mint...");

  const mint = await createMint(
    connection,
    wallet.keypair,
    user,
    null,
    CONFIG.decimals
  );

  const userTokenAccount =
    await getOrCreateAssociatedTokenAccount(
      connection,
      wallet.keypair,
      mint,
      user
    );

  const amount =
    toFp(CONFIG.initialMockUsdc).toNumber();

  const signature = await mintTo(
    connection,
    wallet.keypair,
    mint,
    userTokenAccount.address,
    wallet.keypair,
    amount
  );

  printTransaction(
    "Mock USDC minting",
    signature
  );

  console.log("Mock USDC mint:", mint.toBase58());

  console.log(
    "User USDC ATA:",
    userTokenAccount.address.toBase58()
  );

  console.log(
    "Mock USDC minted:",
    CONFIG.initialMockUsdc
  );

  return {
    mint,
    userUsdcAta: userTokenAccount.address,
  };
}

// ======================================================
// MARKET INITIALIZATION
// ======================================================

async function initializeMarket(): Promise<void> {
  const existing = await fetchMarket();

  if (existing) {
    console.log("Market already initialized.");

    console.log(
      "Existing market:",
      marketPda.toBase58()
    );

    return;
  }

  const { mint } = await createMockUsdc();

  const vaultUsdcAta = deriveAta(
    mint,
    marketPda,
    true
  );

  const now = await chainTime();

  const params = {
    bFp: toFp(CONFIG.liquidityParameter),

    feeBps: CONFIG.feeBps,

    deadlineTs: new BN(
      now + CONFIG.marketDurationSeconds
    ),

    gracePeriodSecs: new BN(
      CONFIG.gracePeriodSeconds
    ),

    maxTradeUsdcFp: toFp(
      CONFIG.maxTradeUsdc
    ),

    maxPositionSharesFp: toFp(
      CONFIG.maxPositionShares
    ),

    // Treasury disabled for initial testing.
    treasury: null,
  };

  console.log("Initializing milestone market...");

  const signature = await program.methods
    .initMarket(params, milestoneId)
    .accountsStrict({
      authority: user,
      usdcMint: mint,
      vaultUsdc: vaultUsdcAta,
      market: marketPda,
      systemProgram: SystemProgram.programId,
      associatedTokenProgram:
        ASSOCIATED_TOKEN_PROGRAM_ID,
      tokenProgram: TOKEN_PROGRAM_ID,
      rent: SYSVAR_RENT_PUBKEY,
    })
    .rpc();

  printTransaction(
    "Market initialization",
    signature
  );

  console.log(
    "Market PDA:",
    marketPda.toBase58()
  );

  console.log("Market bump:", marketBump);

  console.log(
    "Vault:",
    vaultUsdcAta.toBase58()
  );

  console.log(
    "Market deadline:",
    formatTimestamp(params.deadlineTs)
  );
}

// ======================================================
// TOKEN ACCOUNT RESOLUTION
// ======================================================

async function resolveTokenAccounts() {
  const market = await requireMarket();

  const mint = market.usdcMint;

  const mintAccount = await getMint(
    connection,
    mint
  );

  if (
    mintAccount.decimals !== CONFIG.decimals
  ) {
    throw new Error(
      "Market mint must have six decimals."
    );
  }

  const userUsdcAta = deriveAta(
    mint,
    user
  );

  const vaultUsdcAta = market.vaultUsdc;

  const expectedVault = deriveAta(
    mint,
    marketPda,
    true
  );

  if (!vaultUsdcAta.equals(expectedVault)) {
    throw new Error(
      "Market vault address mismatch."
    );
  }

  const vaultAccount = await getAccount(
    connection,
    vaultUsdcAta
  );

  if (
    !vaultAccount.owner.equals(marketPda) ||
    !vaultAccount.mint.equals(mint)
  ) {
    throw new Error("Invalid vault account.");
  }

  return {
    market,
    mint,
    userUsdcAta,
    vaultUsdcAta,
  };
}

// ======================================================
// TREASURY ACCOUNT RESOLUTION
// ======================================================

async function resolveTreasury(): Promise<PublicKey> {
  const {
    market,
    mint,
    userUsdcAta,
    vaultUsdcAta,
  } = await resolveTokenAccounts();

  if (market.treasury) {
    const treasury = market.treasury;

    const account = await getAccount(
      connection,
      treasury
    );

    if (!account.mint.equals(mint)) {
      throw new Error(
        "Treasury token mint mismatch."
      );
    }

    if (
      treasury.equals(vaultUsdcAta) ||
      treasury.equals(userUsdcAta)
    ) {
      throw new Error(
        "Treasury must be a distinct token account."
      );
    }

    return treasury;
  }

  // Trade requires a treasury token account even
  // when no treasury is configured.
  //
  // Use a separate placeholder ATA instead of
  // passing the same writable vault twice.
  //
  // No funds should ever be sent here.

  const [placeholderOwner] =
    PublicKey.findProgramAddressSync(
      [
        Buffer.from("client-treasury"),
        marketPda.toBuffer(),
      ],
      program.programId
    );

  const placeholder =
    await getOrCreateAssociatedTokenAccount(
      connection,
      wallet.keypair,
      mint,
      placeholderOwner,
      true
    );

  return placeholder.address;
}

// ======================================================
// SEED LIQUIDITY
// ======================================================

async function seedLiquidity(
  amountUsdc: number
): Promise<void> {
  await requireAuthority();

  const {
    market,
    userUsdcAta,
    vaultUsdcAta,
  } = await resolveTokenAccounts();

  if (market.paused) {
    throw new Error("Market is paused.");
  }

  if (enumName(market.outcome) !== "unresolved") {
    throw new Error("Market is settled.");
  }

  const amount = toFp(amountUsdc);

  if (amount.isZero()) {
    throw new Error(
      "Liquidity amount must be positive."
    );
  }

  const balance = await getAccount(
    connection,
    userUsdcAta
  );

  if (
    new BN(balance.amount.toString()).lt(amount)
  ) {
    throw new Error(
      "Insufficient mock USDC balance."
    );
  }

  const signature = await program.methods
    .seedLiquidity(amount)
    .accountsStrict({
      authority: user,
      market: marketPda,
      authorityUsdc: userUsdcAta,
      vaultUsdc: vaultUsdcAta,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .rpc();

  printTransaction(
    "Liquidity deposit",
    signature
  );

  console.log(
    "USDC deposited:",
    formatFp(amount)
  );
}

// ======================================================
// COMMON TRADE ACCOUNTS
// ======================================================

async function tradeAccounts() {
  const {
    userUsdcAta,
    vaultUsdcAta,
  } = await resolveTokenAccounts();

  const treasuryUsdc =
    await resolveTreasury();

  return {
    user,
    market: marketPda,
    userUsdc: userUsdcAta,
    vaultUsdc: vaultUsdcAta,
    position: positionPda,
    treasuryUsdc,
    tokenProgram: TOKEN_PROGRAM_ID,
    systemProgram: SystemProgram.programId,
  };
}

// ======================================================
// BUY HIT OR MISS SHARES
// ======================================================

async function buyShares(
  side: SideName,
  amountUsdc: number,
  minimumShares: number
): Promise<void> {
  await ensureTradingOpen();

  const {
    market,
    userUsdcAta,
    vaultUsdcAta,
  } = await resolveTokenAccounts();

  const amount = toFp(amountUsdc);
  const minShares = toFp(minimumShares);

  if (
    amount.isZero() ||
    minShares.isZero()
  ) {
    throw new Error(
      "Trade amount and minimum shares must be positive."
    );
  }

  if (amount.gt(market.maxTradeUsdcFp)) {
    throw new Error(
      "Trade exceeds market maximum."
    );
  }

  const balance = await getAccount(
    connection,
    userUsdcAta
  );

  if (
    new BN(balance.amount.toString()).lt(amount)
  ) {
    throw new Error(
      "Insufficient mock USDC balance."
    );
  }

  // Conservative initial collateral check.
  const vault = await getAccount(
    connection,
    vaultUsdcAta
  );

  const minimumSeed = Math.ceil(
    Number(market.bFp.toString()) *
      Math.log(2)
  );

  if (
    new BN(vault.amount.toString()).lt(
      new BN(minimumSeed)
    )
  ) {
    throw new Error(
      "Vault collateral is below the initial " +
        "LMSR loss bound. Seed liquidity first."
    );
  }

  const accounts = await tradeAccounts();

  console.log(
    `Buying ${side.toUpperCase()} shares...`
  );

  console.log(
    "USDC input:",
    formatFp(amount)
  );

  const signature = await program.methods
    .buy(
      sideArgument(side),
      amount,
      minShares
    )
    .accountsStrict(accounts)
    .preInstructions([
      computeBudget(),
    ])
    .rpc();

  printTransaction(
    `BUY ${side.toUpperCase()}`,
    signature
  );

  await showPosition();
}

// ======================================================
// SELL HIT OR MISS SHARES
// ======================================================

async function sellShares(
  side: SideName,
  shares: number,
  minimumUsdc: number
): Promise<void> {
  await ensureTradingOpen();

  const position = await fetchPosition();

  if (!position) {
    throw new Error("Position does not exist.");
  }

  const amount = toFp(shares);
  const minUsdc = toFp(minimumUsdc);

  if (
    amount.isZero() ||
    minUsdc.isZero()
  ) {
    throw new Error(
      "Sell amount and minimum payout must be positive."
    );
  }

  const available =
    side === "hit"
      ? position.hitSharesFp
      : position.missSharesFp;

  if (available.lt(amount)) {
    throw new Error(
      "Insufficient position shares."
    );
  }

  console.warn(
    "The current Rust sell instruction has a " +
      "known LMSR sign issue. This transaction " +
      "may fail with Slippage."
  );

  // Do not set minUsdc to zero to bypass
  // the on-chain sell calculation issue.

  const accounts = await tradeAccounts();

  const signature = await program.methods
    .sell(
      sideArgument(side),
      amount,
      minUsdc
    )
    .accountsStrict(accounts)
    .preInstructions([
      computeBudget(),
    ])
    .rpc();

  printTransaction(
    `SELL ${side.toUpperCase()}`,
    signature
  );

  await showPosition();
}

// ======================================================
// MARKET SETTLEMENT
// ======================================================

async function settleMarket(
  outcome: SideName
): Promise<void> {
  const market = await requireMarket();

  const isAuthority =
    market.authority.equals(user);

  const isOracle =
    market.oracleSigner !== null &&
    market.oracleSigner.equals(user);

  if (!isAuthority && !isOracle) {
    throw new Error(
      "Wallet is not authorized to settle."
    );
  }

  if (enumName(market.outcome) !== "unresolved") {
    throw new Error("Market already settled.");
  }

  const settlementTime = market.deadlineTs
    .add(market.gracePeriodSecs)
    .toNumber();

  const now = await chainTime();

  if (now < settlementTime) {
    const remaining = settlementTime - now;

    throw new Error(
      `Settlement available in ${remaining} seconds.`
    );
  }

  const signature = await program.methods
    .settleMarket(sideArgument(outcome))
    .accountsStrict({
      market: marketPda,

      authority: isAuthority
        ? user
        : null,

      oracleSigner: !isAuthority && isOracle
        ? user
        : null,
    })
    .rpc();

  printTransaction(
    `Market settled: ${outcome.toUpperCase()}`,
    signature
  );
}

// ======================================================
// REDEEM WINNING SHARES
// ======================================================

async function redeem(): Promise<void> {
  const {
    market,
    userUsdcAta,
    vaultUsdcAta,
  } = await resolveTokenAccounts();

  const outcome = enumName(market.outcome);

  if (outcome === "unresolved") {
    throw new Error(
      "Market must be settled before redemption."
    );
  }

  const position = await fetchPosition();

  if (!position) {
    throw new Error("No position to redeem.");
  }

  if (
    position.hitSharesFp.isZero() &&
    position.missSharesFp.isZero()
  ) {
    console.log(
      "Position already empty or redeemed."
    );
    return;
  }

  const winningShares =
    outcome === "hit"
      ? position.hitSharesFp
      : position.missSharesFp;

  const vault = await getAccount(
    connection,
    vaultUsdcAta
  );

  if (
    new BN(vault.amount.toString()).lt(
      winningShares
    )
  ) {
    throw new Error(
      "Insufficient vault funds for redemption."
    );
  }

  console.log(
    "Expected redemption:",
    formatFp(winningShares),
    "mock USDC"
  );

  const signature = await program.methods
    .redeem()
    .accountsStrict({
      user,
      market: marketPda,
      position: positionPda,
      userUsdc: userUsdcAta,
      vaultUsdc: vaultUsdcAta,
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .rpc();

  printTransaction(
    "Position redemption",
    signature
  );

  await showPosition();
}

// ======================================================
// ADMIN — PAUSE OR UNPAUSE
// ======================================================

async function setPaused(
  paused: boolean
): Promise<void> {
  await requireAuthority();

  const market = await requireMarket();

  if (
    !paused &&
    enumName(market.outcome) !== "unresolved"
  ) {
    throw new Error(
      "Cannot reopen a settled market."
    );
  }

  if (market.paused === paused) {
    console.log(
      "Market already has requested pause state."
    );
    return;
  }

  const signature = await program.methods
    .adminSetPaused(paused)
    .accountsStrict({
      authority: user,
      market: marketPda,
    })
    .rpc();

  printTransaction(
    paused ? "Market paused" : "Market unpaused",
    signature
  );
}

// ======================================================
// ADMIN — UPDATE MARKET PARAMETERS
// ======================================================

async function updateMarketParams(): Promise<void> {
  await requireAuthority();

  const market = await requireMarket();

  if (enumName(market.outcome) !== "unresolved") {
    throw new Error(
      "Do not modify settled markets."
    );
  }

  // Null means leave the parameter unchanged.
  //
  // Default action changes only the trading fee.

  const updates = {
    bFp: null,

    feeBps: CONFIG.updatedFeeBps,

    deadlineTs: null,

    gracePeriodSecs: null,

    maxTradeUsdcFp: null,

    maxPositionSharesFp: null,

    treasury: null,

    oracleSigner: null,
  };

  const signature = await program.methods
    .adminUpdateParams(updates)
    .accountsStrict({
      authority: user,
      market: marketPda,
    })
    .rpc();

  printTransaction(
    "Market parameters updated",
    signature
  );
}

// ======================================================
// LMSR PRICE ESTIMATION
// ======================================================

function estimatePrices(
  bFp: BN,
  qHitFp: BN,
  qMissFp: BN
) {
  const b = Number(bFp.toString());

  const qHit = Number(qHitFp.toString());

  const qMiss = Number(qMissFp.toString());

  if (!Number.isFinite(b) || b <= 0) {
    throw new Error(
      "Invalid liquidity parameter."
    );
  }

  const x = qHit / b;
  const y = qMiss / b;

  // Numerically stabilized softmax.
  const max = Math.max(x, y);

  const ex = Math.exp(x - max);
  const ey = Math.exp(y - max);

  const denominator = ex + ey;

  return {
    hit: ex / denominator,
    miss: ey / denominator,
  };
}

// ======================================================
// VIEW USER POSITION
// ======================================================

async function showPosition(): Promise<void> {
  console.log("");
  console.log("==============================");
  console.log("USER POSITION");
  console.log("==============================");

  const position = await fetchPosition();

  if (!position) {
    console.log(
      "Position has not been initialized."
    );
    return;
  }

  console.log(
    "Position PDA:",
    positionPda.toBase58()
  );

  console.log(
    "Owner:",
    position.owner.toBase58()
  );

  console.log(
    "HIT shares:",
    formatFp(position.hitSharesFp)
  );

  console.log(
    "MISS shares:",
    formatFp(position.missSharesFp)
  );
}

// ======================================================
// VIEW MARKET STATUS
// ======================================================

async function showMarket(): Promise<void> {
  console.log("");
  console.log("==============================");
  console.log("MILESTONE AMM — MARKET STATUS");
  console.log("==============================");

  const market = await fetchMarket();

  if (!market) {
    console.log("Market not initialized.");
    return;
  }

  const prices = estimatePrices(
    market.bFp,
    market.qHitFp,
    market.qMissFp
  );

  const outcome = enumName(market.outcome);

  console.log(
    "Program:",
    program.programId.toBase58()
  );

  console.log(
    "Market:",
    marketPda.toBase58()
  );

  console.log(
    "Milestone:",
    Buffer.from(
      market.milestoneId
    ).toString("utf8")
  );

  console.log(
    "Authority:",
    market.authority.toBase58()
  );

  console.log(
    "USDC mint:",
    market.usdcMint.toBase58()
  );

  console.log(
    "Vault:",
    market.vaultUsdc.toBase58()
  );

  console.log(
    "Outcome:",
    outcome.toUpperCase()
  );

  console.log(
    "Paused:",
    market.paused
  );

  console.log(
    "Liquidity parameter:",
    formatFp(market.bFp)
  );

  console.log(
    "Trading fee:",
    `${market.feeBps / 100}%`
  );

  console.log(
    "Deadline:",
    formatTimestamp(market.deadlineTs)
  );

  console.log(
    "Grace period:",
    market.gracePeriodSecs.toString(),
    "seconds"
  );

  console.log(
    "Maximum trade:",
    formatFp(market.maxTradeUsdcFp)
  );

  console.log(
    "Maximum position:",
    formatFp(market.maxPositionSharesFp)
  );

  console.log(
    "HIT issued:",
    formatFp(market.qHitFp)
  );

  console.log(
    "MISS issued:",
    formatFp(market.qMissFp)
  );

  console.log(
    "Total seeded liquidity:",
    formatFp(market.liquidityUsdcFp)
  );

  console.log(
    "Treasury:",
    market.treasury
      ? market.treasury.toBase58()
      : "Disabled"
  );

  console.log(
    "Oracle:",
    market.oracleSigner
      ? market.oracleSigner.toBase58()
      : "Not configured"
  );

  if (outcome === "unresolved") {
    console.log(
      "Estimated HIT price:",
      `$${prices.hit.toFixed(6)}`
    );

    console.log(
      "Estimated MISS price:",
      `$${prices.miss.toFixed(6)}`
    );

    console.log(
      "HIT implied probability:",
      `${(prices.hit * 100).toFixed(2)}%`
    );

    console.log(
      "MISS implied probability:",
      `${(prices.miss * 100).toFixed(2)}%`
    );
  } else {
    console.log(
      "Winning share redemption value: 1 USDC"
    );

    console.log(
      "Losing share redemption value: 0 USDC"
    );
  }
}

// ======================================================
// VIEW TOKEN AND SOL BALANCES
// ======================================================

async function showBalances(): Promise<void> {
  console.log("");
  console.log("==============================");
  console.log("WALLET AND VAULT BALANCES");
  console.log("==============================");

  const sol = await connection.getBalance(
    user
  );

  console.log(
    "Wallet:",
    user.toBase58()
  );

  console.log(
    "SOL:",
    (sol / LAMPORTS_PER_SOL).toFixed(6)
  );

  const market = await fetchMarket();

  if (!market) {
    return;
  }

  const userAta = deriveAta(
    market.usdcMint,
    user
  );

  const userAccountInfo =
    await connection.getAccountInfo(
      userAta
    );

  if (userAccountInfo) {
    const userAccount = await getAccount(
      connection,
      userAta
    );

    console.log(
      "User mock USDC:",
      formatFp(userAccount.amount)
    );
  } else {
    console.log(
      "User mock USDC ATA: Not initialized"
    );
  }

  const vault = await getAccount(
    connection,
    market.vaultUsdc
  );

  console.log(
    "Vault mock USDC:",
    formatFp(vault.amount)
  );
}

// ======================================================
// COMPLETE STATUS
// ======================================================

async function showStatus(): Promise<void> {
  await showMarket();
  await showPosition();
  await showBalances();
}

// ======================================================
// INITIAL SETUP
// ======================================================

async function setup(): Promise<void> {
  await initializeMarket();

  const market = await requireMarket();

  // Avoid accidentally seeding twice
  // when running setup repeatedly.

  if (market.liquidityUsdcFp.isZero()) {
    await seedLiquidity(
      CONFIG.seedLiquidity
    );
  } else {
    console.log(
      "Market has already received initial liquidity."
    );
  }

  console.log("");
  console.log("SETUP COMPLETE");

  await showStatus();
}

// ======================================================
// ACTION ROUTER
// ======================================================

async function main(
  action: Action
): Promise<void> {
  console.log("");
  console.log("==============================");
  console.log("MILESTONE AMM CLIENT");
  console.log("==============================");

  await verifyDevnet();

  const deployedProgram =
    await connection.getAccountInfo(
      program.programId,
      "confirmed"
    );

  if (
    !deployedProgram ||
    !deployedProgram.executable
  ) {
    throw new Error(
      "Program is not deployed on Devnet. " +
        "Build and deploy it first."
    );
  }

  console.log("Network: Devnet");

  console.log(
    "Wallet:",
    user.toBase58()
  );

  console.log(
    "Program:",
    program.programId.toBase58()
  );

  console.log(
    "Market:",
    marketPda.toBase58()
  );

  console.log("Action:", action);

  switch (action) {
    case "setup":
      await setup();
      break;

    case "status":
      await showStatus();
      break;

    case "seed":
      await seedLiquidity(
        CONFIG.seedLiquidity
      );
      await showStatus();
      break;

    case "buy-hit":
      await buyShares(
        "hit",
        CONFIG.buyAmountUsdc,
        CONFIG.minBuyShares
      );
      await showMarket();
      break;

    case "buy-miss":
      await buyShares(
        "miss",
        CONFIG.buyAmountUsdc,
        CONFIG.minBuyShares
      );
      await showMarket();
      break;

    case "sell-hit":
      await sellShares(
        "hit",
        CONFIG.sellShares,
        CONFIG.minSellUsdc
      );
      await showMarket();
      break;

    case "sell-miss":
      await sellShares(
        "miss",
        CONFIG.sellShares,
        CONFIG.minSellUsdc
      );
      await showMarket();
      break;

    case "settle-hit":
      await settleMarket("hit");
      await showMarket();
      break;

    case "settle-miss":
      await settleMarket("miss");
      await showMarket();
      break;

    case "redeem":
      await redeem();
      await showBalances();
      break;

    case "pause":
      await setPaused(true);
      await showMarket();
      break;

    case "unpause":
      await setPaused(false);
      await showMarket();
      break;

    case "update":
      await updateMarketParams();
      await showMarket();
      break;

    default:
      throw new Error(
        `Unknown action: ${action}`
      );
  }

  console.log("");
  console.log("CLIENT EXECUTION COMPLETE");
}

// ======================================================
// EXECUTE
// ======================================================

try {
  await main(ACTION);
} catch (error) {
  console.error("");
  console.error("==============================");
  console.error("CLIENT EXECUTION FAILED");
  console.error("==============================");

  console.error(error);

  throw error;
}
