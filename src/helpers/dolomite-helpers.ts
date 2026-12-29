import { BigNumber, Decimal, Integer, INTEGERS } from '@dolomite-exchange/dolomite-margin';
import { TxResult } from '@dolomite-exchange/dolomite-margin/dist/src/types';
import {
  ApiAsyncAction,
  ApiOraclePrice,
  BigNumber as ZapBigNumber,
  DolomiteZap,
  MinimalApiToken,
  ZapOutputParam,
} from '@dolomite-exchange/zap-sdk';
import { ReferralOutput } from '@dolomite-exchange/zap-sdk/dist/src/lib/ApiTypes';
import { type ContractTransaction, ethers } from 'ethers';
import { DateTime } from 'luxon';
import { SOLID_ACCOUNT } from '../clients/dolomite';
import { getActiveSubgraphUrl, onActiveSubgraphUrlChange } from '../clients/subgraph';
import { getAccountRiskOverride } from '../lib/account-risk-override-getter';
import { ApiAccount, ApiBalance, ApiMarket, ApiRiskParam } from '../lib/api-types';
import { ChainId } from '../lib/chain-id';
import { GAS_SPIKE_THRESHOLD_USD, NETWORK_ID } from '../lib/constants';
import { getLiquidationMode, LiquidationMode } from '../lib/liquidation-mode';
import Logger from '../lib/logger';
import { DECIMAL_BASE, getAmountsForLiquidation, getLiquidationReward, getOwedPriceForLiquidation } from '../lib/utils';
import {
  emitEventFinalizingEvent,
  prepareForLiquidation,
  retryDepositOrWithdrawalAction,
} from './async-liquidations-helper';
import { getLargestBalanceUSD } from './balance-helpers';
import { getGasPriceWei, getGasPriceWeiWithModifications, isGasSpikeProtectionEnabled } from './gas-price-helpers';
import { estimateGasLiquidateV6, liquidateV6 } from './liquidator-proxy-v6-helper';
import { estimateGasExpireSimple, expireSimple } from './simple-expiration-proxy-helper';
import { estimateGasLiquidateSimple, liquidateSimple } from './simple-liquidator-proxy-helper';
import { dolomite } from './web3';

const collateralPreferences: Integer[] = (process.env.COLLATERAL_PREFERENCES ?? '')?.split(',')
  .map((pref) => new BigNumber(pref.trim()));
const owedPreferences: Integer[] = (process.env.OWED_PREFERENCES ?? '')?.split(',')
  .map((pref) => new BigNumber(pref.trim()));

const referralInfo: ReferralOutput | undefined = {
  ensoApiKey: process.env.ENSO_API_KEY,
  odosReferralCode: new ZapBigNumber(process.env.ODOS_API_KEY ?? ''),
  oogaBoogaApiKey: process.env.OOGA_BOOGA_API_KEY,
  referralAddress: undefined,
};
if (NETWORK_ID === ChainId.ArbitrumOne) {
  if (referralInfo.odosReferralCode?.isNaN()) {
    throw new Error('Invalid ODOS referral code');
  }
}
if (NETWORK_ID === ChainId.Berachain) {
  if (!referralInfo.oogaBoogaApiKey) {
    throw new Error('No API key found for Ooga Booga');
  }
}
if (NETWORK_ID === ChainId.Ethereum) {
  if (!referralInfo.ensoApiKey) {
    throw new Error('No API key found for Enso');
  }
}

const ONE_HOUR = 60 * 60;
const IS_LIQUIDATION = true;
const THIRTY_BASIS_POINTS = 0.003;
const BLOCK_TAG = 'latest';
const USE_PROXY_SERVER = false;
export const zap = new DolomiteZap({
  network: NETWORK_ID,
  subgraphUrl: getActiveSubgraphUrl(),
  web3Provider: new ethers.providers.JsonRpcProvider(process.env.ETHEREUM_NODE_URL, NETWORK_ID),
  cacheSeconds: ONE_HOUR,
  defaultIsLiquidation: IS_LIQUIDATION,
  defaultSlippageTolerance: THIRTY_BASIS_POINTS,
  defaultBlockTag: BLOCK_TAG,
  // eslint-disable-next-line object-shorthand
  referralInfo: referralInfo,
  useProxyServer: USE_PROXY_SERVER,
  gasMultiplier: new ZapBigNumber(2),
});

if (zap.validAggregators.length === 0) {
  throw new Error('No zap aggregators found!');
}

// The zap SDK takes a single subgraph, so keep it on the one the rest of the bot is using
onActiveSubgraphUrlChange(subgraphUrl => {
  zap.subgraphUrl = subgraphUrl;
});

export async function emitWithdrawalExecuted(action: ApiAsyncAction): Promise<TxResult | undefined> {
  Logger.info({
    at: 'dolomite-helpers#retryAsyncAction',
    message: 'Emitting withdrawal executed for action',
    accountOwner: action.owner,
    accountNumber: action.accountNumber.toFixed(),
    key: action.key,
  });

  const converter = zap.getIsolationModeConverterByMarketId(action.inputToken.marketId);
  if (!converter) {
    Logger.error({
      at: 'dolomite-helpers#retryAsyncAction',
      message: 'Could not find converter',
      id: action.id,
      marketId: action.inputToken.marketId.toFixed(),
    });
    return undefined;
  }

  return emitEventFinalizingEvent(action, converter);
}

export async function emitDepositCancelled(action: ApiAsyncAction): Promise<TxResult | undefined> {
  Logger.info({
    at: 'dolomite-helpers#retryAsyncAction',
    message: 'Emitting deposit cancelled for action',
    accountOwner: action.owner,
    accountNumber: action.accountNumber.toFixed(),
    key: action.key,
  });

  const converter = zap.getIsolationModeConverterByMarketId(action.inputToken.marketId);
  if (!converter) {
    Logger.error({
      at: 'dolomite-helpers#retryAsyncAction',
      message: 'Could not find converter',
      id: action.id,
      marketId: action.inputToken.marketId.toFixed(),
    });
    return undefined;
  }

  return emitEventFinalizingEvent(action, converter);
}

export async function retryAsyncAction(action: ApiAsyncAction): Promise<TxResult | undefined> {
  Logger.info({
    at: 'dolomite-helpers#retryAsyncAction',
    message: 'Starting retry for async action',
    accountOwner: action.owner,
    accountNumber: action.accountNumber.toFixed(),
    key: action.key,
  });

  const converter = zap.getIsolationModeConverterByMarketId(action.inputToken.marketId);
  if (!converter) {
    Logger.error({
      at: 'dolomite-helpers#retryAsyncAction',
      message: 'Could not find converter',
      id: action.id,
      marketId: action.inputToken.marketId.toFixed(),
    });
    return undefined;
  }

  return retryDepositOrWithdrawalAction(action, converter);
}

export async function liquidateAccount(
  liquidAccount: ApiAccount,
  marketMap: { [marketId: string]: ApiMarket },
  protocolBalanceMap: { [marketId: string]: Integer },
  riskParams: ApiRiskParam,
  marginAccountToActionsMap: Record<string, ApiAsyncAction[] | undefined>,
  lastBlockTimestamp: DateTime,
  partialLiquidation: boolean,
): Promise<ContractTransaction | undefined> {
  if (process.env.LIQUIDATIONS_ENABLED !== 'true') {
    return undefined;
  }

  Logger.info({
    at: 'dolomite-helpers#liquidateAccount',
    message: 'Starting account liquidation',
    accountOwner: liquidAccount.owner,
    accountNumber: liquidAccount.number,
  });

  const borrowMarkets: string[] = [];
  const supplyMarkets: string[] = [];

  Object.keys(liquidAccount.balances)
    .forEach((marketId) => {
      const par = new BigNumber(liquidAccount.balances[marketId]!.par);

      if (par.lt(INTEGERS.ZERO)) {
        borrowMarkets.push(marketId);
      } else if (par.gt(INTEGERS.ZERO)) {
        supplyMarkets.push(marketId);
      }
    });

  if (borrowMarkets.length === 0) {
    return Promise.reject(new Error('Supposedly liquidatable account has no borrows'));
  }

  if (supplyMarkets.length === 0) {
    return Promise.reject(new Error('Supposedly liquidatable account has no supplies'));
  }

  const liquidationMode = getLiquidationMode();
  if (liquidationMode === LiquidationMode.Generic) {
    return _liquidateAccountAndSellWithGenericLiquidity(
      liquidAccount,
      marketMap,
      protocolBalanceMap,
      riskParams,
      marginAccountToActionsMap,
      lastBlockTimestamp,
      false,
      partialLiquidation,
    );
  } else if (liquidationMode === LiquidationMode.Simple) {
    return _liquidateAccountSimple(liquidAccount, marginAccountToActionsMap, marketMap, riskParams);
  } else {
    throw new Error(`Unknown liquidation mode: ${liquidationMode}`);
  }
}

export async function liquidateExpiredAccount(
  expiredAccount: ApiAccount,
  marketMap: { [marketId: string]: ApiMarket },
  protocolBalanceMap: { [marketId: string]: Integer },
  riskParams: ApiRiskParam,
  marginAccountToActionsMap: Record<string, ApiAsyncAction[] | undefined>,
  lastBlockTimestamp: DateTime,
): Promise<ContractTransaction | undefined> {
  if (process.env.EXPIRATIONS_ENABLED?.toLowerCase() !== 'true') {
    return Promise.reject(new Error('Expirations are not enabled'));
  }

  Logger.info({
    at: 'dolomite-helpers#liquidateExpiredAccount',
    message: 'Starting account expiration',
    accountOwner: expiredAccount.owner,
    accountNumber: expiredAccount.number,
  });

  const liquidationMode = getLiquidationMode();
  if (liquidationMode === LiquidationMode.Generic) {
    return _liquidateAccountAndSellWithGenericLiquidity(
      expiredAccount,
      marketMap,
      protocolBalanceMap,
      riskParams,
      marginAccountToActionsMap,
      lastBlockTimestamp,
      true,
      false,
    );
  } else if (liquidationMode === LiquidationMode.Simple) {
    return _liquidateExpiredAccountInternalSimple(
      expiredAccount,
      marketMap,
      marginAccountToActionsMap,
      lastBlockTimestamp,
      riskParams,
    );
  } else {
    return Promise.reject(new Error(`Unknown liquidation mode: ${liquidationMode}`))
  }
}

async function _liquidateAccountSimple(
  liquidAccount: ApiAccount,
  marginAccountToActionsMap: Record<string, ApiAsyncAction[] | undefined>,
  marketMap: { [marketId: string]: ApiMarket },
  riskParams: ApiRiskParam,
  owedMarkets: Integer[] = owedPreferences,
  collateralMarkets: Integer[] = collateralPreferences,
): Promise<ContractTransaction | undefined> {
  if (marginAccountToActionsMap[liquidAccount.id]) {
    return Promise.reject(new Error('_liquidateAccountSimple# Cannot perform simple liquidations on async account'));
  }

  const gasLimit = await estimateGasLiquidateSimple(liquidAccount, owedMarkets, collateralMarkets);
  if (isGasSpikeProtectionEnabled()) {
    const debtAmountUsd: Integer = owedMarkets.reduce((acc, m) => {
      const amountWei = liquidAccount.balances[m.toFixed()]?.wei ?? INTEGERS.ZERO;
      const priceUsd = marketMap[m.toFixed()].oraclePrice;
      return acc.plus(amountWei.times(priceUsd))
    }, INTEGERS.ZERO);

    const largestOwedBalance = Object.values(liquidAccount.balances)
      .filter((b): b is ApiBalance => !!b && b.wei.lt(INTEGERS.ZERO))
      .sort((a, b) => {
        const aValue = a.wei.abs().times(marketMap[a.marketId].oraclePrice);
        const bValue = b.wei.abs().times(marketMap[b.marketId].oraclePrice);
        return aValue.isGreaterThan(bValue) ? -1 : 1;
      });
    const largestOwedMarket = marketMap[largestOwedBalance[0].marketId];

    const largestHeldBalance = Object.values(liquidAccount.balances)
      .filter((b): b is ApiBalance => !!b && b.wei.gt(INTEGERS.ZERO))
      .sort((a, b) => {
        const aValue = a.wei.times(marketMap[a.marketId].oraclePrice);
        const bValue = b.wei.times(marketMap[b.marketId].oraclePrice);
        return aValue.isGreaterThan(bValue) ? -1 : 1;
      });
    const largestHeldMarket = marketMap[largestHeldBalance[0].marketId];

    const riskOverride = getAccountRiskOverride(liquidAccount, riskParams);
    const liquidationReward = getLiquidationReward(largestOwedMarket, largestHeldMarket, riskOverride, riskParams);
    if (_isGasSpikeFound(gasLimit, debtAmountUsd, liquidationReward, marketMap)) {
      return undefined;
    }
  }

  return liquidateSimple(liquidAccount, owedMarkets, collateralMarkets, gasLimit);
}

async function _liquidateAccountAndSellWithGenericLiquidity(
  liquidAccount: ApiAccount,
  marketMap: { [marketId: string]: ApiMarket },
  protocolBalanceMap: { [marketId: string]: Integer },
  riskParams: ApiRiskParam,
  marginAccountToActionsMap: Record<string, ApiAsyncAction[] | undefined>,
  lastBlockTimestamp: DateTime,
  isExpiring: boolean,
  partialLiquidation: boolean,
): Promise<ContractTransaction | undefined> {
  const riskOverride = getAccountRiskOverride(liquidAccount, riskParams);
  const owedBalance = getLargestBalanceUSD(
    Object.values(liquidAccount.balances).filter((b): b is ApiBalance => !!b),
    true,
    marketMap,
    protocolBalanceMap,
    lastBlockTimestamp,
    isExpiring,
  );
  const heldBalance = getLargestBalanceUSD(
    Object.values(liquidAccount.balances).filter((b): b is ApiBalance => !!b),
    false,
    marketMap,
    protocolBalanceMap,
    lastBlockTimestamp,
    isExpiring,
  );
  const owedMarket = marketMap[owedBalance.marketId];
  const heldMarket = marketMap[heldBalance.marketId];
  const owedPrice = owedMarket.oraclePrice;
  const owedPriceAdj = getOwedPriceForLiquidation(owedMarket, heldMarket, riskOverride, riskParams);
  const heldProtocolBalance = protocolBalanceMap[heldBalance.marketId] ?? INTEGERS.MAX_UINT;
  const isHeldBalanceLargerThanProtocol = heldBalance.wei.abs().gt(heldProtocolBalance);
  const isPartialLiquidationSupported = partialLiquidation && heldMarket.isPartialLiquidationSupported;
  const { owedWei, heldWei, isVaporizable } = getAmountsForLiquidation(
    owedBalance.wei.abs().dividedToIntegerBy(isPartialLiquidationSupported ? 2 : 1),
    owedPrice,
    owedPriceAdj,
    heldBalance.wei.abs(),
    heldMarket.oraclePrice,
    heldProtocolBalance,
    riskParams.liquidationFeeRake,
    !!zap.getIsolationModeConverterByMarketId(new ZapBigNumber(heldMarket.marketId)),
  );
  /* eslint-disable @typescript-eslint/indent */
  const marketIdToActionsMap = (marginAccountToActionsMap[liquidAccount.id] ?? [])
    .filter(action => {
      return action.inputToken.marketId.eq(heldMarket.marketId)
    })
    .reduce<Record<string, ApiAsyncAction[]>>(
      (memo, action) => {
        const marketId = action.outputToken.marketId.toFixed();
        if (!memo[marketId]) {
          memo[marketId] = [];
        }
        memo[marketId] = memo[marketId].concat(action);
        return memo;
      },
      {},
    );
  /* eslint-enable @typescript-eslint/indent */

  if (
    Object.keys(marketIdToActionsMap).length === 0
    && zap.getIsAsyncAssetByMarketId(new ZapBigNumber(heldMarket.marketId))
  ) {
    Logger.info({
      message: 'Performing async liquidation preparation',
      owedMarketId: owedMarket.marketId,
      heldMarketId: heldMarket.marketId,
      owedBalance: owedBalance.wei.abs().toFixed(),
      heldBalance: heldBalance.wei.abs().toFixed(),
      owedWeiForLiquidation: owedWei.toFixed(),
      heldWeiForLiquidation: heldWei.toFixed(),
      owedPrice: owedPrice.toFixed(),
      owedPriceAdj: owedPriceAdj.toFixed(),
      heldPrice: heldMarket.oraclePrice.toFixed(),
    });
    return _prepareLiquidationForAsyncMarket(
      liquidAccount,
      heldMarket,
      heldBalance,
      marketMap,
      riskParams,
    );
  } else {
    Logger.info({
      message: 'Performing liquidation via generic liquidity',
      owedMarketId: owedMarket.marketId,
      heldMarketId: heldMarket.marketId,
      owedBalance: owedBalance.wei.abs().toFixed(),
      heldBalance: heldBalance.wei.abs().toFixed(),
      owedWeiForLiquidation: owedWei.toFixed(),
      heldWeiForLiquidation: heldWei.toFixed(),
      owedPrice: owedPrice.toFixed(),
      owedPriceAdj: owedPriceAdj.toFixed(),
      heldPrice: heldMarket.oraclePrice.toFixed(),
      riskOverride: riskOverride
        ? {
          liquidationRewardOverride: riskOverride.liquidationRewardOverride.toFixed(6),
          marginRatioOverride: riskOverride.marginRatioOverride.toFixed(6),
        }
        : null,
      partialLiquidation: isPartialLiquidationSupported,
      diagnostics: {
        heldMarketPremium: heldMarket.liquidationRewardPremium.toFixed(18),
        owedMarketPremium: owedMarket.liquidationRewardPremium.toFixed(18),
        liquidationReward: riskParams.liquidationReward.toFixed(),
      },
    });

    const heldToken: MinimalApiToken = {
      marketId: new ZapBigNumber(heldMarket.marketId),
      symbol: heldMarket.symbol,
    };
    const owedToken: MinimalApiToken = {
      marketId: new ZapBigNumber(owedMarket.marketId),
      symbol: owedMarket.symbol,
    };
    let outputs: ZapOutputParam[];
    if (Object.keys(marketIdToActionsMap).length === 0) {
      outputs = await zap.getSwapExactTokensForTokensParams(
        heldToken,
        new ZapBigNumber(heldWei),
        owedToken,
        new ZapBigNumber(owedWei),
        SOLID_ACCOUNT.owner,
        { isLiquidation: true },
      );
    } else {
      const marketToOracleMap = Object.keys(marketMap).reduce((acc, marketId) => {
        acc[marketId] = {
          oraclePrice: new ZapBigNumber(marketMap[marketId].oraclePrice.toFixed()),
        };
        return acc;
      }, {} as Record<string, ApiOraclePrice>);
      Logger.info({
        message: 'Performing async liquidation...',
        actions: Object.values(marketIdToActionsMap),
      });
      outputs = await zap.getSwapExactAsyncTokensForTokensParamsForLiquidation(
        heldToken,
        new ZapBigNumber(heldWei),
        owedToken,
        new ZapBigNumber(owedWei),
        SOLID_ACCOUNT.owner,
        marketIdToActionsMap,
        marketToOracleMap,
        { isLiquidation: true, isVaporizable },
      );
      Logger.info({
        message: 'Zap outputs for async liquidations:',
        zapOutputs: outputs,
      });
    }

    if (outputs.length === 0) {
      // TODO: change how zap SDK is called to use no min amount out (so zaps are always produced); measure output and
      //  then cut down size of liquidation to use the available liquidity from the output of the trade (but add a
      //  buffer since we're using all available DEX liquidity)
      // TODO: setup notification service?
      Logger.info({
        message: 'Could not create zaps for liquidation...',
      });
      return undefined;
    }

    const inputAmount = !isHeldBalanceLargerThanProtocol ? INTEGERS.MAX_UINT : heldWei;
    const outputAmount = !isHeldBalanceLargerThanProtocol ? INTEGERS.MAX_UINT : owedWei;

    let firstError: Error | undefined;
    let gasLimit: Integer | undefined;
    for (let i = 0; i < outputs.length; i += 1) {
      try {
        // gasLimit = new BigNumber(10_000_000);
        gasLimit = await estimateGasLiquidateV6(
          liquidAccount,
          inputAmount,
          outputs[i],
          outputAmount,
          (isExpiring && owedBalance.expiresAt) ? owedBalance.expiresAt.toNumber() : null,
          marketMap,
        );
        break;
      } catch (e: any) {
        if (!firstError) {
          firstError = e;
        }
      }
    }
    if (gasLimit === undefined || firstError !== undefined) {
      return Promise.reject(firstError);
    }

    if (isGasSpikeProtectionEnabled()) {
      const debtAmountUsd = owedWei.times(owedMarket.oraclePrice);
      const liquidationReward = getLiquidationReward(owedMarket, heldMarket, riskOverride, riskParams);
      if (_isGasSpikeFound(gasLimit, debtAmountUsd, liquidationReward, marketMap)) {
        return undefined;
      }
    }

    for (let i = 0; i < outputs.length; i += 1) {
      try {
        return await liquidateV6(
          liquidAccount,
          inputAmount,
          outputs[i],
          outputAmount,
          (isExpiring && owedBalance.expiresAt) ? owedBalance.expiresAt.toNumber() : null,
          marketMap,
          gasLimit,
        );
      } catch (e: any) {
        if (!firstError) {
          firstError = e;
        }
      }
    }

    return Promise.reject(firstError);
  }
}

async function _liquidateExpiredAccountInternalSimple(
  expiredAccount: ApiAccount,
  marketMap: { [marketId: string]: ApiMarket },
  marginAccountToActionsMap: Record<string, ApiAsyncAction[] | undefined>,
  lastBlockTimestamp: DateTime,
  riskParams: ApiRiskParam,
  heldMarketIds: Integer[] = collateralPreferences,
  owedMarketIds: Integer[] = owedPreferences,
): Promise<ContractTransaction | undefined> {
  if (marginAccountToActionsMap[expiredAccount.id]) {
    return Promise.reject(new Error('_liquidateAccountSimple# Cannot perform simple expirations on async account'));
  }

  const preferredHeldBalances = heldMarketIds.reduce<ApiBalance[]>((memo, marketId) => {
    const balance = expiredAccount.balances[marketId.toFixed()];
    if (balance?.wei.gt(INTEGERS.ZERO)) {
      return [...memo, balance];
    }
    return memo
  }, []);
  const preferredOwedBalances = owedMarketIds.reduce<ApiBalance[]>((memo, marketId) => {
    const balance = expiredAccount.balances[marketId.toFixed()];
    if (balance?.expiresAt && balance.expiresAt.lt(lastBlockTimestamp.toSeconds()) && balance.wei.lt(INTEGERS.ZERO)) {
      return [...memo, balance];
    }
    return memo
  }, []);
  const preferredBalances = [...preferredHeldBalances, ...preferredOwedBalances];
  const owedBalance = getLargestBalanceUSD(
    preferredBalances,
    true,
    marketMap,
    {},
    lastBlockTimestamp,
    true,
  );
  const heldBalance = getLargestBalanceUSD(
    preferredBalances,
    false,
    marketMap,
    {},
    lastBlockTimestamp,
    true,
  );

  if (!owedBalance?.expiresAt) {
    throw new Error('Could not find an expired balance');
  }
  if (!heldBalance) {
    throw new Error(`Could not find a held balance: ${JSON.stringify(preferredBalances, null, 2)}`);
  }

  const gasLimit = await estimateGasExpireSimple(
    expiredAccount,
    owedBalance,
    heldBalance,
    owedBalance.expiresAt,
  );
  const rewardPercentage = riskParams.liquidationReward.div(DECIMAL_BASE);
  const owedMarket = marketMap[owedBalance.marketId];
  const debtAmountUsd = owedBalance.wei.abs().times(owedMarket.oraclePrice);
  if (isGasSpikeProtectionEnabled() && _isGasSpikeFound(gasLimit, debtAmountUsd, rewardPercentage, marketMap)) {
    return undefined;
  }

  return expireSimple(
    expiredAccount,
    owedBalance,
    heldBalance,
    owedBalance.expiresAt,
    gasLimit,
  );
}

async function _prepareLiquidationForAsyncMarket(
  liquidAccount: ApiAccount,
  heldMarket: ApiMarket,
  heldBalance: ApiBalance,
  marketMap: Record<string, ApiMarket>,
  riskParams: ApiRiskParam,
): Promise<ContractTransaction | undefined> {
  const outputMarketIds = zap.getAsyncAssetOutputMarketsByMarketId(new ZapBigNumber(heldMarket.marketId));
  if (!outputMarketIds) {
    Logger.error({
      message: `Could not find output markets for ${heldMarket.marketId.toString()}`,
      heldMarket: {
        ...heldMarket,
        oraclePrice: heldMarket.oraclePrice.toFixed(),
      },
    });
    return Promise.reject(new Error(`Could not find output markets for ${heldMarket.marketId.toString()}`));
  }

  const zapResults = await Promise.all(
    outputMarketIds.map(outputMarketId => {
      const outputMarket = marketMap[outputMarketId.toFixed()];
      if (!outputMarket) {
        Logger.error({
          message: 'Could not retrieve output market for async liquidation',
          heldMarket: heldMarket.marketId.toString(),
          outputMarket: outputMarketId.toFixed(),
        })
      }

      const heldToken: MinimalApiToken = {
        marketId: new ZapBigNumber(heldMarket.marketId),
        symbol: heldMarket.symbol,
      };
      const outputToken: MinimalApiToken = {
        marketId: new ZapBigNumber(outputMarket.marketId),
        symbol: outputMarket.symbol,
      };
      return zap.getSwapExactTokensForTokensParams(
        heldToken,
        new ZapBigNumber(heldBalance.wei.toFixed()),
        outputToken,
        new ZapBigNumber('1'),
        SOLID_ACCOUNT.owner,
        {
          isLiquidation: true,
          gasPriceInWei: new ZapBigNumber(getGasPriceWeiWithModifications().toFixed()),
          subAccountNumber: new ZapBigNumber(liquidAccount.number.toFixed()),
          disallowAggregator: true,
          slippageTolerance: 0.06,
        },
      );
    }),
  );

  const bestZapResult = zapResults.reduce<ZapOutputParam | undefined>((best, zapResult) => {
    const other = zapResult[0];
    if (!best) {
      return zapResult[0];
    }
    if (!other) {
      return best;
    }

    const bestOutputMarket = marketMap[best.marketIdsPath[best.marketIdsPath.length - 1].toFixed()];
    const otherOutputMarket = marketMap[other.marketIdsPath[other.marketIdsPath.length - 1].toFixed()];
    if (!bestOutputMarket || !otherOutputMarket) {
      return best;
    }

    const bestExpectedOut = best.expectedAmountOut.times(bestOutputMarket.oraclePrice);
    const otherExpectedOut = other.expectedAmountOut.times(otherOutputMarket.oraclePrice);
    return bestExpectedOut.gt(otherExpectedOut) ? best : other;
  }, undefined)

  if (!bestZapResult) {
    const message = `Could not find valid zap for ${heldMarket.marketId.toString()}`;
    Logger.error({
      message,
      heldMarket: {
        ...heldMarket,
        oraclePrice: heldMarket.oraclePrice.toFixed(),
      },
    });
    return Promise.reject(new Error(message));
  } else if (!bestZapResult.executionFee || bestZapResult.executionFee.eq(INTEGERS.ZERO)) {
    const message = `Zap does not have an execution fee for ${heldMarket.marketId.toString()}`;
    Logger.error({
      message,
      heldMarket: {
        ...heldMarket,
        oraclePrice: heldMarket.oraclePrice.toFixed(),
      },
    });
    return Promise.reject(new Error(message));
  } else if (bestZapResult.marketIdsPath.length !== 2) {
    const message = 'Zap markets path must be of length 2';
    Logger.error({
      message,
    });
    return Promise.reject(new Error(message));
  }

  const rewardPercentage = riskParams.liquidationReward.div(DECIMAL_BASE);
  const debtAmountUsd: Integer = Object.keys(liquidAccount.balances).reduce((acc, m) => {
    const amountWei = liquidAccount.balances[m]!.wei;
    if (amountWei.gt(INTEGERS.ZERO)) {
      return acc;
    }

    const priceUsd = marketMap[m].oraclePrice;
    return acc.plus(amountWei.abs().times(priceUsd))
  }, INTEGERS.ZERO);

  const gasPrice = getGasPriceWeiWithModifications();
  const gasLimit = new BigNumber(bestZapResult.executionFee.dividedToIntegerBy(gasPrice).toNumber());
  if (isGasSpikeProtectionEnabled() && _isGasSpikeFound(gasLimit, debtAmountUsd, rewardPercentage, marketMap)) {
    return undefined;
  }

  return prepareForLiquidation(
    liquidAccount,
    new BigNumber(heldMarket.marketId),
    heldBalance.wei,
    new BigNumber(bestZapResult.marketIdsPath[bestZapResult.marketIdsPath.length - 1].toFixed()),
    new BigNumber('2'), // can't use 1 because GMX V2 subtracts '1' from the min to get 'half' when checking outputs
    undefined,
    bestZapResult.traderParams[0].tradeData,
    {
      value: bestZapResult.executionFee.toFixed(),
    },
  );
}

const ONE_DOLLAR = new BigNumber('1000000000000000000000000000000000000');

function _isGasSpikeFound(
  gasLimit: BigNumber,
  debtAmountUsd: Integer,
  liquidationReward: Decimal,
  marketMap: { [marketId: string]: ApiMarket },
): boolean {
  const gasEstimate = gasLimit;
  const gasPrice = getGasPriceWei();
  const payablePriceUsd: Integer = Object.values(marketMap)
    .find(m => m.tokenAddress.toLowerCase() === dolomite.payableToken.address.toLowerCase())!.oraclePrice;
  const rewardAmountUsd = debtAmountUsd.times(liquidationReward);
  const gasPriceUsd = gasPrice.times(gasEstimate).times(payablePriceUsd);
  if (gasPriceUsd.gt(rewardAmountUsd) && gasPriceUsd.gt(GAS_SPIKE_THRESHOLD_USD)) {
    Logger.info({
      at: 'dolomite-helpers#_isGasSpikeFound',
      message: 'Skipping liquidation due to gas spike',
      transactionCostUsd: `$${gasPrice.times(gasEstimate).times(payablePriceUsd).div(ONE_DOLLAR).toFixed(6)}`,
      rewardAmountUsd: `$${rewardAmountUsd.div(ONE_DOLLAR).toFixed(6)}`,
      liquidationReward: `${liquidationReward.times(100).toFixed(2)}%`,
    });
    return true;
  }

  Logger.info({
    at: 'dolomite-helpers#_isGasSpikeFound',
    message: 'Gas spike not found',
    transactionCostUsd: `$${gasPrice.times(gasEstimate).times(payablePriceUsd).div(ONE_DOLLAR).toFixed(6)}`,
    rewardAmountUsd: `$${rewardAmountUsd.div(ONE_DOLLAR).toFixed(6)}`,
    liquidationReward: `${liquidationReward.times(100).toFixed(2)}%`,
  });
  return false;
}
