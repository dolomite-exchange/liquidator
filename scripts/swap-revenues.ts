import { BigNumber, Decimal, Integer } from '@dolomite-exchange/dolomite-margin';
import { INTEGERS } from '@dolomite-exchange/dolomite-margin/dist/src/lib/Constants';
import ModuleDeployments from '@dolomite-exchange/modules-deployments/src/deploy/deployments.json';
import { BigNumber as ZapBigNumber, MinimalApiToken } from '@dolomite-exchange/zap-sdk';
import { ADDRESS_ZERO } from '@dolomite-exchange/zap-sdk/dist/src/lib/Constants';
import { ContractTransaction, ethers } from 'ethers';
import v8 from 'v8';
import DolomiteERC4626Abi from '../src/abis/dolomite-erc-4626.json';
import DolomiteRegistryAbi from '../src/abis/dolomite-registry.json';
import { DolomiteERC4626 } from '../src/abis/DolomiteERC4626';
import { getDolomiteRiskParams, SOLID_ACCOUNT } from '../src/clients/dolomite';
import { getActiveSubgraphUrl } from '../src/clients/subgraph';
import { zap } from '../src/helpers/dolomite-helpers';
import {
  getDefaultGasLimit,
  getTypedGasPriceWeiWithModifications,
  updateGasPrice,
} from '../src/helpers/gas-price-helpers';
import {
  estimateGasSwapViaGenericTraderProxy,
  swapViaGenericTraderProxy,
} from '../src/helpers/generic-trader-proxy-v2-helper';
import { dolomite, loadAccounts } from '../src/helpers/web3';
import { ApiMarket } from '../src/lib/api-types';
import '../src/lib/env';
import { ChainId } from '../src/lib/chain-id';
import Logger from '../src/lib/logger';
import BlockStore from '../src/stores/block-store';
import MarketStore from '../src/stores/market-store';

// const D_USD1_ADDRESS = '0xB973A7DCBfcF27C726F2112A8C8e7fe610691c99';
const D_USDC_ADDRESS = '0x444868B6e8079ac2c55eea115250f92C2b2c4D14';
const TEN = new BigNumber('10');
const MIN_BALANCE_TO_SWAP_USD = new BigNumber('10');
const MIN_BALANCE_TO_SWAP_USD_ETHEREUM = new BigNumber('100');

const USDC_MARKET_ID_MAP = {
  [ChainId.Ethereum]: 2,
};

const USD1_MARKET_ID_MAP = {
  [ChainId.Ethereum]: 1,
};

const provider = new ethers.providers.JsonRpcProvider(process.env.ETHEREUM_NODE_URL!);

async function start() {
  const blockStore = new BlockStore();
  const marketStore = new MarketStore(blockStore, true);

  await blockStore._update();

  const blockNumber = blockStore.getBlockNumber()!;
  const { riskParams } = await getDolomiteRiskParams(blockNumber);
  const networkId = await dolomite.web3.eth.net.getId();
  const minBalanceToSwapUsd = networkId === ChainId.Ethereum
    ? MIN_BALANCE_TO_SWAP_USD_ETHEREUM
    : MIN_BALANCE_TO_SWAP_USD;

  const libraryDolomiteMargin = dolomite.contracts.dolomiteMargin.options.address;
  if (riskParams.dolomiteMargin !== libraryDolomiteMargin) {
    const message = `Invalid dolomite margin address found!\n
    { network: ${riskParams.dolomiteMargin} library: ${libraryDolomiteMargin} }`;
    Logger.error(message);
    return Promise.reject(new Error(message));
  } else if (networkId !== Number(process.env.NETWORK_ID)) {
    const message = `Invalid network ID found!\n
    { network: ${networkId} environment: ${Number(process.env.NETWORK_ID)} }`;
    Logger.error(message);
    return Promise.reject(new Error(message));
  }

  const dolomiteRegistry = new dolomite.web3.eth.Contract(
    DolomiteRegistryAbi,
    ModuleDeployments.DolomiteRegistryProxy[networkId].address,
  )
  const treasury = await dolomite.contracts.callConstantContractFunction(dolomiteRegistry.methods.treasury());
  if (treasury === ADDRESS_ZERO) {
    return Promise.reject(new Error('Treasury address is zero!'));
  }

  await loadAccounts();

  const skippedMarketIds: number[] = process.env.IGNORED_MARKETS?.split(',').map(m => {
    const marketId = parseInt(m, 10);
    if (Number.isNaN(marketId)) {
      throw new Error(`Invalid market ID in IGNORED_MARKETS, found: ${m}`);
    }
    return marketId;
  }) ?? [];

  if (dolomite.networkId === ChainId.Ethereum) {
    skippedMarketIds.push(USD1_MARKET_ID_MAP[dolomite.networkId], USDC_MARKET_ID_MAP[dolomite.networkId]);
  }

  Logger.info({
    message: 'DolomiteMargin data',
    dolomiteMargin: libraryDolomiteMargin,
    ethereumNodeUrl: process.env.ETHEREUM_NODE_URL,
    heapSize: `${v8.getHeapStatistics().heap_size_limit / (1024 * 1024)} MB`,
    ignoredMarkets: process.env.IGNORED_MARKETS?.split(',').map(m => parseInt(m, 10)) ?? [],
    minBalanceToSwapUsd: `$${minBalanceToSwapUsd.toFormat(2)}`,
    networkId,
    skippedMarketIds: skippedMarketIds.join(', '),
    solidAccount: SOLID_ACCOUNT.owner,
    subgraphUrl: getActiveSubgraphUrl(),
    treasuryAddress: treasury,
  });

  await marketStore._update();
  await updateGasPrice(dolomite);

  Logger.info({
    message: 'Finished updating markets',
  });

  const markets = Object.values(marketStore.getMarketMap());
  const dToken = new ethers.Contract(D_USDC_ADDRESS, DolomiteERC4626Abi, provider) as DolomiteERC4626;
  const swapToken: MinimalApiToken = {
    marketId: new ZapBigNumber((await dToken.marketId()).toString()),
    symbol: (await dToken.symbol()).substring(1),
  };

  let transaction: ContractTransaction | undefined;
  let nonce = await dolomite.web3.eth.getTransactionCount(SOLID_ACCOUNT.owner);
  for (let i = 0; i < markets.length; i += 1) {
    const market = markets[i];
    if (
      !market.borrowLiquidity
      || market.borrowLiquidity.eq(INTEGERS.ZERO)
      || market.marketId === swapToken.marketId.toNumber()
      || skippedMarketIds.includes(market.marketId)
    ) {
      // eslint-disable-next-line no-continue
      continue;
    }

    const keepFactor = INTEGERS.ONE;

    const marketId = new BigNumber(market.marketId);
    const rawBalance = await dolomite.getters.getAccountWei(SOLID_ACCOUNT.owner, INTEGERS.ZERO, marketId);
    const balance = rawBalance.times(keepFactor).integerValue();
    const balanceUSD = balance.times(market.oraclePrice).div(TEN.pow(36));
    if (balanceUSD.lt(minBalanceToSwapUsd)) {
      // eslint-disable-next-line no-continue
      continue;
    }

    const result = await swap(market, swapToken, balance, balanceUSD, nonce);
    if (result.transaction) {
      transaction = result.transaction;
    }
    nonce = result.nonce;
  }

  if (transaction) {
    await transaction.wait(2);
  }

  const balance = await dolomite.token.getBalance(
    dToken.address,
    SOLID_ACCOUNT.owner,
  );
  const [totalAssets, totalSupply] = await Promise.all([dToken.totalAssets(), dToken.totalSupply()]);
  if (balance.gt(new BigNumber(100).times(TEN.pow(6))) && networkId !== ChainId.Ethereum) {
    Logger.info({
      message: `Transferring d${swapToken.symbol} to Safe`,
      balance: balance.div(TEN.pow(6)).toFormat(2),
      balanceUSD: `$${balance.times(totalAssets.toString()).div(totalSupply.toString()).div(TEN.pow(6)).toFormat(2)}`,
    });
    const result = await dolomite.token.transfer(
      dToken.address,
      SOLID_ACCOUNT.owner,
      treasury,
      balance,
      {
        gas: getDefaultGasLimit().toFixed(),
        ...getTypedGasPriceWeiWithModifications(),
      },
    );
    Logger.info({
      message: `Transaction hash: ${result.transactionHash}`,
    });
  }

  return true;
}

async function swap(
  market: ApiMarket,
  usdcToken: MinimalApiToken,
  balance: Integer,
  balanceUSD: Decimal,
  nonce: number,
  attemptNumber: number = 0,
): Promise<{ transaction: ContractTransaction | undefined; nonce: number }> {
  if (attemptNumber === 3) {
    return { transaction: undefined, nonce };
  }

  const heldToken: MinimalApiToken = {
    marketId: new ZapBigNumber(market.marketId),
    symbol: market.symbol,
  };
  const zaps = await zap.getSwapExactTokensForTokensParams(
    heldToken,
    new ZapBigNumber(balance.toFixed()),
    usdcToken,
    new ZapBigNumber(1),
    SOLID_ACCOUNT.owner,
    { slippageTolerance: 0.05 },
  );
  if (zaps.length === 0) {
    Logger.warn({
      message: `Could not generate zaps for ${market.symbol} (${market.marketId})`,
    });
    return { transaction: undefined, nonce };
  }

  const minOutputAmount = zaps[0].amountWeisPath[zaps[0].amountWeisPath.length - 1];
  Logger.info({
    message: `Performing swap for ${market.symbol} (${market.marketId})`,
    balance: balance.div(TEN.pow(market.decimals)).toFormat(6),
    balanceUSD: `$${balanceUSD.toFormat(2)}`,
    minOutputAmount: `${minOutputAmount.div(TEN.pow(6)).toFormat(2)} USDC (wei)`,
  });

  const keepFactor = INTEGERS.ONE;
  const inputAmount = keepFactor.eq(INTEGERS.ONE) ? INTEGERS.MAX_UINT : balance;
  const gasLimit = await estimateGasSwapViaGenericTraderProxy(inputAmount, zaps[0]);
  const transaction = await swapViaGenericTraderProxy(inputAmount, zaps[0], gasLimit, { nonce: nonce++ });
  Logger.info({
    message: `Transaction hash: ${transaction.hash}`,
  });

  try {
    const receipt = await transaction.wait();
    if (receipt.status === 0) {
      // noinspection ExceptionCaughtLocallyJS
      throw new Error('Transaction failed!');
    }
  } catch (e) {
    Logger.info({
      message: 'Transaction failed! Trying again...',
    });
    return swap(market, usdcToken, balance, balanceUSD, nonce, attemptNumber + 1);
  }

  return { transaction, nonce };
}

start().catch(error => {
  console.error(`Found error while starting: ${error.toString()}`, error);
  process.exit(1);
});
