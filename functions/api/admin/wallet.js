/**
 * GET /api/admin/wallet -> live balances of the SPBC receive wallet on Solana.
 *
 * READ-ONLY. This reads the public blockchain for the PUBLIC wallet address and never holds a
 * key or moves money. Shows the stablecoins customers pay in (USDC / USDT / PYUSD) plus the SOL
 * balance (gas). The same mints as functions/lib/smsCryptoPay.js and spbc-orders solanaPay.ts.
 */
import { json, requireAdminOrToken } from '../../lib/auth.js';
import { TOKENS, isSolanaAddress, rpcClient, DEFAULT_RPC } from '../../lib/smsCryptoPay.js';

/** Remy's Phantom receive wallet (public, receive-only). Matches SOLANA_RECEIVE_ADDRESS. */
const DEFAULT_RECEIVE_WALLET = 'BjVNkUAw5eckQ5wuh4GaayYa7unceQYPWhnzGX5vuLXE';

export async function onRequestGet({ request, env }) {
  const denied = await requireAdminOrToken(request, env);
  if (denied) return denied;

  const wallet = String(env.SOLANA_RECEIVE_ADDRESS || DEFAULT_RECEIVE_WALLET).trim();
  if (!isSolanaAddress(wallet)) {
    return json({ ok: false, error: 'wallet_not_configured' });
  }

  const rpcUrl = String(env.SOLANA_RPC_URL || DEFAULT_RPC).trim();
  const rpc = rpcClient(rpcUrl);
  const keys = Object.keys(TOKENS); // usdc, usdt, pyusd

  // One round of RPC calls, in parallel; a single failure can't take the whole card down.
  const settled = await Promise.allSettled([
    rpc('getBalance', [wallet, { commitment: 'confirmed' }]),
    ...keys.map((k) =>
      rpc('getTokenAccountsByOwner', [wallet, { mint: TOKENS[k].mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }])
    ),
  ]);

  const [solRes, ...tokRes] = settled;
  const sol = solRes.status === 'fulfilled' ? Number(solRes.value?.value || 0) / 1e9 : null;

  const tokens = keys.map((k, i) => {
    const r = tokRes[i];
    if (r.status !== 'fulfilled') return { key: k, label: TOKENS[k].label, amount: null };
    let units = 0n;
    let decimals = 6;
    for (const acc of r.value?.value || []) {
      const amt = acc?.account?.data?.parsed?.info?.tokenAmount;
      if (amt && amt.amount != null) {
        units += BigInt(amt.amount);
        if (typeof amt.decimals === 'number') decimals = amt.decimals;
      }
    }
    return { key: k, label: TOKENS[k].label, amount: Number(units) / 10 ** decimals };
  });

  const stable_total = tokens.reduce((s, t) => s + (typeof t.amount === 'number' ? t.amount : 0), 0);

  return json({
    ok: true,
    wallet,
    explorer: `https://solscan.io/account/${wallet}`,
    sol,
    tokens,
    stable_total,
    checked_at: new Date().toISOString(),
  });
}
